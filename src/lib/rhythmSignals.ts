import type {
  CalmingTechniqueId,
  CameraPostureBank,
  FaceTouchRegion,
  FrameGeometry,
  LiveRhythmState,
  PostureCalibration,
  PostureChangePrompt,
  PostureState,
  ReliefMoveKind,
  StillSettings,
} from '../types';
import {
  BG_SIGNATURE_LEN,
  bgSignatureDistance,
  estimateVerticalBgShift,
  type SecondaryCameraSample,
} from './dualCameraPosture';
import { loadPostureStretch, savePostureStretch } from './storage';

export interface RhythmStepCallbacks {
  onFaceTouch: (region: FaceTouchRegion) => void;
  onReliefMove: (kind: ReliefMoveKind) => void;
  onPostureAutoSwitched: (next: PostureState, prev: PostureState) => void;
  onLearnPostureCalibration: (patch: Partial<PostureCalibration>) => void;
}

export interface RhythmStepContext {
  secondaryCam: SecondaryCameraSample | null;
  dualCameraActive: boolean;
  primaryCameraLabel: string;
  secondaryCameraLabel: string;
  inMeetingMode: boolean;
}

interface MotionSample {
  t: number;
  headSpeed: number;
  shoulderSpeed: number;
  handFidgeting: boolean;
  tension: number;
  dampened: boolean;
}

const MOTION_WINDOW_MS = 45_000;
const SUGGEST_SUSTAIN_SEC = 28;
const POSTURE_TRANSITION_GRACE_MS = 20_000;
const SUGGEST_COOLDOWN_MS = 12 * 60 * 1000;
const FACE_TOUCH_MIN_MS = 450;
const FACE_TOUCH_COOLDOWN_MS = 3200;
const NECK_RUB_MIN_MS = 650;
const RELIEF_COOLDOWN_MS = 7500;

// Talking grace window (camera-only lip articulation, resets briskly after speaking)
const VISUAL_ONLY_SPEAK_GRACE_MS = 5_500;

// Hands-free per-camera sit/stand detection guardrails
const POSTURE_CANDIDATE_CONFIRM_MS = 4500; // must hold new posture steadily for ~4.5s
const POSTURE_PROMPT_AUTO_DISMISS_MS = 22_000; // quietly disappears if ignored
const POSTURE_COOLDOWN_AFTER_AUTO_MS = 90_000; // 90s settle cooldown after an automatic switch
const POSTURE_COOLDOWN_AFTER_MANUAL_MS = 45_000; // 45s settle after manual toggle
const POSTURE_COOLDOWN_AFTER_NO_MS = 5 * 60 * 1000; // 5m cooldown after Undo / "Still sitting/standing"
const PASSIVE_LIGHTING_REFRESH_MS = 12 * 60 * 1000; // gently adapt to daylight shifts every ~12m
const MAX_BANK_SAMPLES = 6;

function validSamples(list: number[][] | undefined): number[][] {
  if (!Array.isArray(list)) return [];
  return list.filter((s) => Array.isArray(s) && s.length === BG_SIGNATURE_LEN);
}

function addSampleToBank(
  existing: number[][] | undefined,
  sample: number[] | null | undefined,
  minDiffToAppend = 0.08
): number[][] {
  const list = validSamples(existing);
  if (!sample || sample.length !== BG_SIGNATURE_LEN) return list;

  // Replace near-duplicate sample so the rolling bank stays diverse across lighting conditions
  let closestIdx = -1;
  let closestDist = Infinity;
  for (let i = 0; i < list.length; i++) {
    const d = bgSignatureDistance(list[i], sample);
    if (d < closestDist) {
      closestDist = d;
      closestIdx = i;
    }
  }
  if (closestIdx >= 0 && closestDist < minDiffToAppend) {
    const next = [...list];
    next[closestIdx] = sample;
    return next;
  }
  const next = [...list, sample];
  return next.length > MAX_BANK_SAMPLES ? next.slice(next.length - MAX_BANK_SAMPLES) : next;
}

function pruneConflictingSamples(
  existing: number[][] | undefined,
  rejectSample: number[] | null | undefined,
  minKeepDist = 0.22
): number[][] {
  const list = validSamples(existing);
  if (!rejectSample || rejectSample.length !== BG_SIGNATURE_LEN) return list;
  return list.filter((s) => bgSignatureDistance(s, rejectSample) >= minKeepDist);
}

function minDistToBank(sample: number[] | null | undefined, bank: number[][]): { dist: number; closest: number[] | null } {
  if (!sample || sample.length !== BG_SIGNATURE_LEN || bank.length === 0) {
    return { dist: Infinity, closest: null };
  }
  let best = Infinity;
  let closest: number[] | null = null;
  for (const s of bank) {
    const d = bgSignatureDistance(sample, s);
    if (d < best) {
      best = d;
      closest = s;
    }
  }
  return { dist: best, closest };
}

function clusterSeparation(sitBank: number[][], standBank: number[][]): number {
  if (sitBank.length === 0 || standBank.length === 0) return 0;
  let minSep = Infinity;
  for (const a of sitBank) {
    for (const b of standBank) {
      const d = bgSignatureDistance(a, b);
      if (d < minSep) minSep = d;
    }
  }
  return Number.isFinite(minSep) ? minSep : 0;
}

function normalizeCamKey(label: string | undefined): string {
  const cleaned = (label || '').trim();
  return cleaned || 'default';
}

/**
 * Transforms 4-FPS FrameGeometry + optional SecondaryCameraSample into smooth, human-friendly live signals:
 * - Restlessness score (0-100) that pauses during talking/meetings & ignores smiles/open gestures
 * - Camera-only visual lip-motion talking detection (zero microphone ever accessed)
 * - Hands-Free Per-Camera Background Sit vs. Stand Detection (person-masked rolling bank + vertical desk shift)
 * - Silent neck/shoulder comfort-adjustment & face-touch logging (zero alerts)
 */
export class RhythmSignalProcessor {
  private samples: MotionSample[] = [];
  private prevHead: { x: number; y: number } | null = null;
  private prevShoulderY: number | null = null;
  private prevShoulderSpan: number | null = null;

  // Auto-calibrated neutral baseline
  private neutralSamples = 0;
  private baseEyeSpan = 0;
  private baseShoulderSpan = 0;
  private baseNeckGap = 0;
  private baseShoulderTilt = 0;
  private baseHeadRoll = 0;
  private baseTension = 0.08;

  // Smooth EMA states
  private restlessnessEma = 24;
  private aboveThresholdSec = 0;
  private cooldownUntilMs = 0;
  private forwardLeanEma = 0;
  private shoulderGuardEma = 0;

  // Camera-only Visual Talking Detection state
  private mouthWindow: Array<{ t: number; open: number }> = [];
  private lastVisualSpeakMs = 0;
  private suppressSpeakingUntilMs = 0;
  private lastLipTransitions = 0;

  // Posture state & Per-Camera Auto-Learning state
  private postureState: PostureState = 'sitting';
  private postureSource: 'auto' | 'manual' = 'manual';
  private boutStartWallMs = Date.now();
  private lastPosturePersistWallMs = 0;
  private pendingCandidate: { candidate: PostureState; reason: string; sinceMs: number } | null = null;
  private pendingPrompt: PostureChangePrompt | null = null;
  private posturePromptCooldownUntilWallMs = 0;
  private postureTransitionGraceUntilWallMs = 0;
  private lastPassiveRefreshWallMs = 0;
  private autoSitStandReady = false;
  private lastAutoSwitchUndo: {
    from: PostureState;
    to: PostureState;
    prevBoutStartWallMs: number;
    switchedAtWallMs: number;
  } | null = null;

  // Anchor snapshots of the CURRENT posture so zero-calibration transitions & safe 1-click seeding work
  private currentAnchorBgHash: number[] | null = null;
  private currentAnchorSecHash: number[] | null = null;
  private anchorCapturedAtWallMs = 0;
  private lastPrimaryFaceY: number | null = null;
  private lastPrimaryBgHash: number[] | null = null;
  private lastSecondarySample: SecondaryCameraSample | null = null;
  private primaryCameraKey = 'default';
  private dualCameraActive = false;
  private secondaryCameraLabel = '';

  // Debounced silent face-touch episode state (unified across regions so slight finger shifts never reset or double-count)
  private faceTouchActive = false;
  private faceTouchStartMs = 0;
  private faceTouchLastSeenMs = 0;
  private faceTouchLogged = false;
  private lastFaceTouchEndMs = 0;
  private faceTouchVotes: Record<FaceTouchRegion, number> = {
    chin: 0,
    cheek: 0,
    noseMouth: 0,
    forehead: 0,
  };
  private neckRubStartMs: number | null = null;
  private neckRubLogged = false;
  private recentFaceTouchRegion: FaceTouchRegion | null = null;
  private recentFaceTouchUntilMs = 0;

  // Debounced silent cervical relief-movement detectors
  private shoulderPeakWindow: Array<{ t: number; y: number }> = [];
  private neckTiltSinceMs: number | null = null;
  private lastReliefMs: Record<ReliefMoveKind, number> = {
    shoulderRoll: 0,
    neckTilt: 0,
    backShift: 0,
    neckRub: 0,
  };
  private recentReliefLabel: string | null = null;
  private recentReliefUntilMs = 0;

  private recentFaceTouchTimes: number[] = [];
  private recentReliefTimes: number[] = [];

  constructor(calibration: PostureCalibration) {
    this.applyCalibration(calibration);
    const savedStretch = loadPostureStretch();
    if (savedStretch) {
      this.postureState = savedStretch.postureState;
      this.boutStartWallMs = savedStretch.boutStartWallMs;
      this.lastPosturePersistWallMs = savedStretch.updatedAt;
    }
  }

  applyCalibration(cal: PostureCalibration): void {
    if (cal.neutralEyeSpan && cal.neutralEyeSpan > 0.04) {
      this.baseEyeSpan = cal.neutralEyeSpan;
      this.neutralSamples = 20;
    }
    if (cal.neutralShoulderSpan && cal.neutralShoulderSpan > 0.05) {
      this.baseShoulderSpan = cal.neutralShoulderSpan;
    }
    if (cal.neutralNeckGap !== null && cal.neutralNeckGap !== undefined) {
      this.baseNeckGap = cal.neutralNeckGap;
    }
    if (cal.neutralShoulderTilt !== null && cal.neutralShoulderTilt !== undefined) {
      this.baseShoulderTilt = cal.neutralShoulderTilt;
    }
    if (cal.neutralHeadRollDeg !== null && cal.neutralHeadRollDeg !== undefined) {
      this.baseHeadRoll = cal.neutralHeadRollDeg;
    }
  }

  private captureCurrentAnchors(nowWallMs: number = Date.now()): void {
    if (this.lastPrimaryBgHash) {
      this.currentAnchorBgHash = this.lastPrimaryBgHash;
    }
    if (this.lastSecondarySample) {
      this.currentAnchorSecHash = this.lastSecondarySample.edgeHash;
    }
    this.anchorCapturedAtWallMs = nowWallMs;
  }

  private buildBankPatch(
    calibration: PostureCalibration,
    target: PostureState,
    primaryBg: number[] | null | undefined,
    secBg: number[] | null | undefined,
    nowWallMs: number,
    options?: {
      pruneOpposite?: boolean;
      pruneRadius?: number;
      allowEmptyOpposite?: boolean;
      alsoSeedOpposite?: { primaryBg: number[] | null; secBg: number[] | null };
      incrementConfirmed?: boolean;
    }
  ): Partial<PostureCalibration> {
    const camKey = normalizeCamKey(this.primaryCameraKey);
    const existingBanks = calibration.cameraBanks ?? {};
    const curBank: CameraPostureBank = existingBanks[camKey] ?? {
      sitSamples: [],
      standSamples: [],
      sitSecondarySamples: [],
      standSecondarySamples: [],
      updatedAt: nowWallMs,
    };

    let sitSamples = validSamples(curBank.sitSamples);
    let standSamples = validSamples(curBank.standSamples);
    let sitSec = validSamples(curBank.sitSecondarySamples);
    let standSec = validSamples(curBank.standSecondarySamples);

    const safePrune = (list: number[][], reject: number[] | null | undefined, radius: number): number[][] => {
      if (list.length === 0) return list;
      const pruned = pruneConflictingSamples(list, reject, radius);
      if (pruned.length > 0 || options?.allowEmptyOpposite) return pruned;
      // Never wipe the last opposite sample during a normal switch — otherwise rooms with subtle
      // walls ping-pong between 1/0 and 0/1 samples and never unlock hands-free auto-switching!
      return list;
    };

    const pruneRadius = options?.pruneRadius ?? 0.08;

    if (target === 'sitting') {
      sitSamples = addSampleToBank(sitSamples, primaryBg);
      if (secBg) sitSec = addSampleToBank(sitSec, secBg);
      if (options?.pruneOpposite) {
        standSamples = safePrune(standSamples, primaryBg, pruneRadius);
        if (secBg) standSec = safePrune(standSec, secBg, pruneRadius);
      }
      if (options?.alsoSeedOpposite?.primaryBg && standSamples.length === 0) {
        standSamples = addSampleToBank(standSamples, options.alsoSeedOpposite.primaryBg);
        if (options.alsoSeedOpposite.secBg) {
          standSec = addSampleToBank(standSec, options.alsoSeedOpposite.secBg);
        }
      }
    } else {
      standSamples = addSampleToBank(standSamples, primaryBg);
      if (secBg) standSec = addSampleToBank(standSec, secBg);
      if (options?.pruneOpposite) {
        sitSamples = safePrune(sitSamples, primaryBg, pruneRadius);
        if (secBg) sitSec = safePrune(sitSec, secBg, pruneRadius);
      }
      if (options?.alsoSeedOpposite?.primaryBg && sitSamples.length === 0) {
        sitSamples = addSampleToBank(sitSamples, options.alsoSeedOpposite.primaryBg);
        if (options.alsoSeedOpposite.secBg) {
          sitSec = addSampleToBank(sitSec, options.alsoSeedOpposite.secBg);
        }
      }
    }

    const nextBank: CameraPostureBank = {
      sitSamples,
      standSamples,
      sitSecondarySamples: sitSec,
      standSecondarySamples: standSec,
      updatedAt: nowWallMs,
    };
    this.autoSitStandReady = sitSamples.length >= 1 && standSamples.length >= 1;

    const patch: Partial<PostureCalibration> = {
      cameraBanks: {
        ...existingBanks,
        [camKey]: nextBank,
      },
      updatedAt: nowWallMs,
    };
    if (options?.incrementConfirmed) {
      patch.confirmedSwitches = (calibration.confirmedSwitches || 0) + 1;
    }
    if (target === 'sitting') {
      if (this.lastPrimaryFaceY !== null) patch.sitFaceY = this.lastPrimaryFaceY;
      if (primaryBg) patch.sitBgHash = primaryBg;
      if (secBg) patch.sitSecondaryHash = secBg;
    } else {
      if (this.lastPrimaryFaceY !== null) patch.standFaceY = this.lastPrimaryFaceY;
      if (primaryBg) patch.standBgHash = primaryBg;
      if (secBg) patch.standSecondaryHash = secBg;
    }
    return patch;
  }

  /**
   * Zero-poisoning manual posture signal:
   * - ALWAYS saves the live background into the posture the user tapped (even if already selected,
   *   so tapping the active state teaches a new lighting/desk angle!).
   * - Only seeds the previous posture if it had 0 samples AND the user was settled >= 45s
   *   AND the background genuinely shifted (>= 0.16) — so fixing a wrong startup label NEVER poisons the opposite state.
   */
  setPostureManual(
    next: PostureState,
    calibration: PostureCalibration,
    onLearn?: (patch: Partial<PostureCalibration>) => void,
    nowWallMs: number = Date.now()
  ): { autoReady: boolean; savedSample: boolean } {
    const prev = this.postureState;
    const switched = prev !== next;

    const settledPrevLongEnough =
      switched &&
      this.anchorCapturedAtWallMs > 0 &&
      nowWallMs - this.anchorCapturedAtWallMs >= 45_000 &&
      this.currentAnchorBgHash !== null &&
      this.lastPrimaryBgHash !== null &&
      bgSignatureDistance(this.currentAnchorBgHash, this.lastPrimaryBgHash) >= 0.16;

    let savedSample = false;
    if (onLearn && this.lastPrimaryBgHash) {
      const patch = this.buildBankPatch(
        calibration,
        next,
        this.lastPrimaryBgHash,
        this.lastSecondarySample?.edgeHash ?? null,
        nowWallMs,
        {
          pruneOpposite: true,
          pruneRadius: 0.06,
          allowEmptyOpposite: false,
          incrementConfirmed: switched,
          alsoSeedOpposite: settledPrevLongEnough
            ? {
                primaryBg: this.currentAnchorBgHash,
                secBg: this.currentAnchorSecHash,
              }
            : undefined,
        }
      );
      onLearn(patch);
      savedSample = true;
    }

    if (switched) {
      this.postureState = next;
      this.boutStartWallMs = nowWallMs;
      this.postureTransitionGraceUntilWallMs = nowWallMs + POSTURE_TRANSITION_GRACE_MS;
      this.aboveThresholdSec = 0;
      this.lastAutoSwitchUndo = null;
    }
    this.captureCurrentAnchors(nowWallMs);
    this.postureSource = 'manual';
    this.pendingCandidate = null;
    this.pendingPrompt = null;
    this.posturePromptCooldownUntilWallMs = nowWallMs + POSTURE_COOLDOWN_AFTER_MANUAL_MS;
    savePostureStretch(this.postureState, this.boutStartWallMs, nowWallMs);
    this.lastPosturePersistWallMs = nowWallMs;
    return { autoReady: this.autoSitStandReady, savedSample };
  }

  /**
   * 1-tap Undo for a quiet automatic posture switch:
   * Reverts posture + restores the previous stretch duration, learns the current view as the
   * true posture in this camera's bank, and prunes any conflicting bad sample from the wrong bank.
   */
  undoAutoPostureSwitch(
    calibration: PostureCalibration,
    onLearn: (patch: Partial<PostureCalibration>) => void,
    nowWallMs: number = Date.now()
  ): PostureState | null {
    const undo = this.lastAutoSwitchUndo;
    this.lastAutoSwitchUndo = null;
    if (!undo) return null;

    this.postureState = undo.from;
    this.postureSource = 'manual';
    this.boutStartWallMs = undo.prevBoutStartWallMs;
    this.pendingCandidate = null;
    this.pendingPrompt = null;
    this.captureCurrentAnchors(nowWallMs);
    this.posturePromptCooldownUntilWallMs = nowWallMs + POSTURE_COOLDOWN_AFTER_NO_MS;
    savePostureStretch(this.postureState, this.boutStartWallMs, nowWallMs);
    this.lastPosturePersistWallMs = nowWallMs;

    if (this.lastPrimaryBgHash) {
      const patch = this.buildBankPatch(
        calibration,
        undo.from,
        this.lastPrimaryBgHash,
        this.lastSecondarySample?.edgeHash ?? null,
        nowWallMs,
        { pruneOpposite: true }
      );
      onLearn(patch);
    }
    return undo.from;
  }

  /**
   * Handles the user's answer to the one-time zero-calibration confirmation bar,
   * cleanly seeding the active camera's bank so hands-free auto-switching unlocks immediately.
   */
  resolvePosturePrompt(
    accepted: boolean,
    calibration: PostureCalibration,
    onLearn: (patch: Partial<PostureCalibration>) => void,
    onSwitched: (next: PostureState) => void,
    nowWallMs: number = Date.now()
  ): void {
    const prompt = this.pendingPrompt;
    this.pendingPrompt = null;
    this.pendingCandidate = null;

    if (!prompt) return;

    if (accepted) {
      const next = prompt.candidate;
      const bgMoved =
        this.currentAnchorBgHash !== null &&
        this.lastPrimaryBgHash !== null &&
        bgSignatureDistance(this.currentAnchorBgHash, this.lastPrimaryBgHash) >= 0.2;

      const patch = this.buildBankPatch(
        calibration,
        next,
        this.lastPrimaryBgHash,
        this.lastSecondarySample?.edgeHash ?? null,
        nowWallMs,
        {
          pruneOpposite: true,
          incrementConfirmed: true,
          alsoSeedOpposite: bgMoved
            ? {
                primaryBg: this.currentAnchorBgHash,
                secBg: this.currentAnchorSecHash,
              }
            : undefined,
        }
      );

      this.postureState = next;
      this.postureSource = 'auto';
      this.boutStartWallMs = nowWallMs;
      this.postureTransitionGraceUntilWallMs = nowWallMs + POSTURE_TRANSITION_GRACE_MS;
      this.aboveThresholdSec = 0;
      this.captureCurrentAnchors(nowWallMs);
      this.posturePromptCooldownUntilWallMs = nowWallMs + POSTURE_COOLDOWN_AFTER_AUTO_MS;
      savePostureStretch(this.postureState, this.boutStartWallMs, nowWallMs);
      this.lastPosturePersistWallMs = nowWallMs;
      onLearn(patch);
      onSwitched(next);
    } else {
      // User said "No, still sitting/standing" -> learn this view as the current posture & back off 5 min
      const cur = this.postureState;
      const patch = this.buildBankPatch(
        calibration,
        cur,
        this.lastPrimaryBgHash,
        this.lastSecondarySample?.edgeHash ?? null,
        nowWallMs,
        { pruneOpposite: true }
      );
      this.captureCurrentAnchors(nowWallMs);
      this.posturePromptCooldownUntilWallMs = nowWallMs + POSTURE_COOLDOWN_AFTER_NO_MS;
      onLearn(patch);
    }
  }

  snoozeSuggestion(minutes = 12, nowWallMs: number = Date.now()): void {
    this.cooldownUntilMs = nowWallMs + minutes * 60 * 1000;
    this.aboveThresholdSec = 0;
  }

  markCalmingCompleted(nowWallMs: number = Date.now()): void {
    this.cooldownUntilMs = nowWallMs + SUGGEST_COOLDOWN_MS;
    this.aboveThresholdSec = 0;
    this.restlessnessEma = Math.max(22, this.restlessnessEma - 24);
  }

  /**
   * Lets the user 1-click dismiss a false "Speaking" detection and pauses
   * auto-speaking for 20 seconds so it doesn't immediately flicker back on.
   */
  clearSpeakingOverride(durationMs = 20_000, nowPerfMs: number = performance.now()): void {
    this.lastVisualSpeakMs = 0;
    this.mouthWindow = [];
    this.lastLipTransitions = 0;
    this.suppressSpeakingUntilMs = nowPerfMs + durationMs;
  }

  resetSession(calibration: PostureCalibration): void {
    this.samples = [];
    this.mouthWindow = [];
    this.prevHead = null;
    this.prevShoulderY = null;
    this.prevShoulderSpan = null;
    this.aboveThresholdSec = 0;
    this.restlessnessEma = 24;
    this.forwardLeanEma = 0;
    this.shoulderGuardEma = 0;
    this.boutStartWallMs = Date.now();
    this.pendingCandidate = null;
    this.pendingPrompt = null;
    this.posturePromptCooldownUntilWallMs = Date.now() + 20_000; // give 20s to settle after pressing Begin
    this.currentAnchorBgHash = null;
    this.currentAnchorSecHash = null;
    this.anchorCapturedAtWallMs = 0;
    this.lastAutoSwitchUndo = null;
    this.lastPrimaryFaceY = null;
    this.lastPrimaryBgHash = null;
    this.lastSecondarySample = null;
    this.faceTouchActive = false;
    this.faceTouchStartMs = 0;
    this.faceTouchLastSeenMs = 0;
    this.faceTouchLogged = false;
    this.faceTouchVotes = { chin: 0, cheek: 0, noseMouth: 0, forehead: 0 };
    this.neckRubStartMs = null;
    this.neckRubLogged = false;
    this.shoulderPeakWindow = [];
    this.neckTiltSinceMs = null;
    this.neutralSamples = 0;
    this.lastVisualSpeakMs = 0;
    this.suppressSpeakingUntilMs = 0;
    this.applyCalibration(calibration);
  }

  getState(
    settings: StillSettings,
    nowWallMs: number = Date.now(),
    nowPerfMs: number = performance.now(),
    inMeetingMode = false
  ): LiveRhythmState {
    const score = Math.round(Math.max(0, Math.min(100, this.restlessnessEma)));
    const level =
      score >= settings.restlessnessThreshold
        ? 'restless'
        : score >= Math.max(42, settings.restlessnessThreshold - 16)
          ? 'stirring'
          : 'settled';

    const speakingSuppressed = nowPerfMs < this.suppressSpeakingUntilMs;
    const visualActive =
      !speakingSuppressed &&
      this.lastVisualSpeakMs > 0 &&
      nowPerfMs - this.lastVisualSpeakMs <= VISUAL_ONLY_SPEAK_GRACE_MS;
    const isSpeaking = visualActive;
    const speakingSource: 'visual' | 'none' = visualActive ? 'visual' : 'none';

    const boutSeconds = Math.max(0, Math.floor((nowWallMs - this.boutStartWallMs) / 1000));
    const suggestCalming =
      !inMeetingMode &&
      !isSpeaking &&
      settings.restlessnessSuggestionsEnabled &&
      this.aboveThresholdSec >= SUGGEST_SUSTAIN_SEC &&
      nowWallMs >= this.cooldownUntilMs;

    const match = this.pickBestTechnique(settings, boutSeconds, nowWallMs);

    // Auto-expire ignored posture confirmation prompt after 22s
    if (
      this.pendingPrompt &&
      nowWallMs - this.pendingPrompt.createdAt >= POSTURE_PROMPT_AUTO_DISMISS_MS
    ) {
      this.pendingPrompt = null;
      this.posturePromptCooldownUntilWallMs = nowWallMs + POSTURE_COOLDOWN_AFTER_AUTO_MS;
    }

    return {
      restlessnessScore: score,
      restlessnessLevel: level,
      restlessnessAboveThresholdSec: Math.round(this.aboveThresholdSec),
      suggestCalming,
      recommendedTechniqueId: match.id,
      recommendationReason: match.reason,
      postureState: this.postureState,
      postureSource: this.postureSource,
      boutSeconds,
      forwardLeanPct: Math.round(this.forwardLeanEma),
      shoulderGuardPct: Math.round(this.shoulderGuardEma),
      baselineReady: this.neutralSamples >= 10,
      recentReliefLabel: nowWallMs < this.recentReliefUntilMs ? this.recentReliefLabel : null,
      recentFaceTouchRegion:
        nowWallMs < this.recentFaceTouchUntilMs ? this.recentFaceTouchRegion : null,
      isSpeaking,
      speakingSource,
      lipTransitions: this.lastLipTransitions,
      dualCameraActive: this.dualCameraActive,
      secondaryCameraLabel: this.secondaryCameraLabel,
      pendingPosturePrompt: this.pendingPrompt,
      autoSitStandReady: this.autoSitStandReady,
    };
  }

  private pickBestTechnique(
    settings: StillSettings,
    boutSeconds: number,
    nowWallMs: number
  ): { id: CalmingTechniqueId; reason: string } {
    const recentTouches = this.recentFaceTouchTimes.filter(
      (t) => nowWallMs - t <= 10 * 60 * 1000
    ).length;
    const recentRelief = this.recentReliefTimes.filter(
      (t) => nowWallMs - t <= 12 * 60 * 1000
    ).length;

    if (
      settings.workContext === 'desk' &&
      this.postureState === 'sitting' &&
      boutSeconds >= Math.max(25, settings.sitWindowMinutes - 5) * 60
    ) {
      return {
        id: 'short-walk',
        reason: `You've been sitting for ${Math.round(boutSeconds / 60)} minutes — rising or taking a 2-minute walk helps settle restlessness and ease neck pressure.`,
      };
    }

    if (recentRelief >= 2 || this.shoulderGuardEma >= 35 || this.forwardLeanEma >= 16) {
      return {
        id: 'hands-jaw-release',
        reason:
          'Your shoulders and posture look a bit tight — releasing tension through your hands and jaw calms your body without straining your neck.',
      };
    }

    if (recentTouches >= 3) {
      return {
        id: 'cyclic-sigh',
        reason:
          'Frequent face touches often show up during heavy mental load — a 60-second double-inhale sigh is the fastest way to settle your nervous system.',
      };
    }

    return {
      id: 'cyclic-sigh',
      reason:
        'A few slow double-inhale sighs with long exhales gently tell your body to downshift.',
    };
  }

  step(
    frame: FrameGeometry,
    dtSec: number,
    settings: StillSettings,
    calibration: PostureCalibration,
    context: RhythmStepContext,
    callbacks: RhythmStepCallbacks,
    nowMs: number = performance.now(),
    nowWallMs: number = Date.now()
  ): LiveRhythmState {
    const ub = frame.upperBody;
    this.primaryCameraKey = normalizeCamKey(context.primaryCameraLabel);
    this.dualCameraActive = context.dualCameraActive;
    this.secondaryCameraLabel = context.secondaryCameraLabel;
    if (context.secondaryCam) {
      this.lastSecondarySample = context.secondaryCam;
    }

    const activeBank = calibration.cameraBanks?.[this.primaryCameraKey];
    this.autoSitStandReady = Boolean(
      activeBank &&
        validSamples(activeBank.sitSamples).length >= 1 &&
        validSamples(activeBank.standSamples).length >= 1
    );

    if (ub.bgHash) {
      this.lastPrimaryBgHash = ub.bgHash;
    }

    if (!frame.facePresent || !ub.headCenter) {
      this.aboveThresholdSec = Math.max(0, this.aboveThresholdSec - dtSec * 0.6);
      this.faceTouchActive = false;
      this.faceTouchLogged = false;
      this.neckRubStartMs = null;
      this.neckRubLogged = false;
      this.neckTiltSinceMs = null;
      return this.getState(settings, nowWallMs, nowMs, context.inMeetingMode);
    }

    this.lastPrimaryFaceY = ub.headCenter.y;

    // Capture initial anchors once settled after session start
    if (this.currentAnchorBgHash === null && ub.bgHash && this.neutralSamples >= 4) {
      this.captureCurrentAnchors(nowWallMs);
    }

    // 1. Auto-learn personal neutral posture over the first ~14 calm frames
    if (this.neutralSamples < 14 && !frame.handInZone && !frame.usingOcclusionCache) {
      const n = this.neutralSamples;
      this.baseEyeSpan = (this.baseEyeSpan * n + frame.eyeSpan) / (n + 1);
      this.baseHeadRoll = (this.baseHeadRoll * n + ub.headRollDeg) / (n + 1);
      this.baseTension = (this.baseTension * n + ub.facialTension) / (n + 1);
      if (ub.shoulderSpan !== null && ub.shoulderTilt !== null && ub.neckGap !== null) {
        if (this.baseShoulderSpan === 0) {
          this.baseShoulderSpan = ub.shoulderSpan;
          this.baseShoulderTilt = ub.shoulderTilt;
          this.baseNeckGap = ub.neckGap;
        } else {
          this.baseShoulderSpan = this.baseShoulderSpan * 0.85 + ub.shoulderSpan * 0.15;
          this.baseShoulderTilt = this.baseShoulderTilt * 0.85 + ub.shoulderTilt * 0.15;
          this.baseNeckGap = this.baseNeckGap * 0.85 + ub.neckGap * 0.15;
        }
      }
      this.neutralSamples += 1;
    }

    // 2. Camera-only Visual Lip-Oscillation Talking Detection (zero microphone)
    const speakingSuppressed = nowMs < this.suppressSpeakingUntilMs;
    if (!frame.usingOcclusionCache && !speakingSuppressed) {
      this.mouthWindow.push({ t: nowMs, open: ub.mouthOpenRatio });
      while (this.mouthWindow.length > 0 && nowMs - this.mouthWindow[0].t > 2600) {
        this.mouthWindow.shift();
      }

      // Measure real alternating mouth open & close articulation in the tight 2.6s window
      let articulationSum = 0;
      let transitions = 0;
      let openedCount = 0;
      let closedCount = 0;
      let minOpen = 1;
      let maxOpen = 0;
      for (let i = 0; i < this.mouthWindow.length; i++) {
        const cur = this.mouthWindow[i].open;
        if (cur < minOpen) minOpen = cur;
        if (cur > maxOpen) maxOpen = cur;
        if (i > 0) {
          const signedDelta = cur - this.mouthWindow[i - 1].open;
          const absDelta = Math.abs(signedDelta);
          if (absDelta >= 0.044) {
            articulationSum += absDelta;
            transitions += 1;
            if (signedDelta > 0) openedCount += 1;
            else closedCount += 1;
          }
        }
      }
      this.lastLipTransitions = transitions;
      const mouthRange = maxOpen - minOpen;
      if (
        transitions >= 4 &&
        openedCount >= 2 &&
        closedCount >= 2 &&
        articulationSum >= 0.24 &&
        mouthRange >= 0.07
      ) {
        this.lastVisualSpeakMs = nowMs;
      }
    }

    const isSpeakingNow =
      !speakingSuppressed &&
      this.lastVisualSpeakMs > 0 &&
      nowMs - this.lastVisualSpeakMs <= VISUAL_ONLY_SPEAK_GRACE_MS;

    const conversationalPause = context.inMeetingMode || isSpeakingNow;

    const inTransitionGrace = nowWallMs < this.postureTransitionGraceUntilWallMs;
    const dampenRestlessness = conversationalPause || inTransitionGrace;
    const isStanding = this.postureState === 'standing';

    // 3. Measure micro-fidget kinematics for Restlessness Index
    //    Standing naturally involves gentle foot-to-foot weight shifts and sway, and dimmer
    //    evening light adds minor landmark jitter — use posture-aware deadzones & a standing sway cap
    //    so normal standing movement alone never triggers "you seem a little restless".
    const headDeadzone = isStanding ? 0.135 : 0.065;
    const headBurstFloor = isStanding ? 0.29 : 0.19;
    const shoulderDeadzone = isStanding ? 0.065 : 0.03;

    let headSpeed = 0;
    if (this.prevHead && !frame.usingOcclusionCache) {
      const dx = ub.headCenter.x - this.prevHead.x;
      const dy = ub.headCenter.y - this.prevHead.y;
      const normDist = Math.hypot(dx, dy) / Math.max(0.05, frame.eyeSpan);
      const rawSpeed = normDist / Math.max(0.12, dtSec);
      headSpeed = rawSpeed < headDeadzone ? 0 : Math.min(0.85, rawSpeed - headDeadzone);
    }
    this.prevHead = ub.headCenter;

    let shoulderSpeed = 0;
    if (ub.shoulderMidY !== null && this.prevShoulderY !== null) {
      const dy = Math.abs(ub.shoulderMidY - this.prevShoulderY) / Math.max(0.12, dtSec);
      shoulderSpeed = dy < shoulderDeadzone ? 0 : Math.min(0.4, dy - shoulderDeadzone);
    }

    // Only count hands toward restlessness when drifting near face/neck/brow — NOT open talking gestures!
    const handFidgeting = Boolean(frame.handInZone || ub.handNearFaceRegion !== null);
    const tensionDelta = Math.max(0, ub.facialTension - this.baseTension);

    this.samples.push({
      t: nowMs,
      headSpeed: dampenRestlessness ? 0 : headSpeed,
      shoulderSpeed: dampenRestlessness ? 0 : shoulderSpeed,
      handFidgeting: dampenRestlessness ? false : handFidgeting,
      tension: dampenRestlessness ? 0 : tensionDelta,
      dampened: dampenRestlessness,
    });
    while (this.samples.length > 0 && nowMs - this.samples[0].t > MOTION_WINDOW_MS) {
      this.samples.shift();
    }

    if (dampenRestlessness) {
      // Gently settle restlessness while speaking, in a meeting, or settling after standing up/sitting down
      this.restlessnessEma = this.restlessnessEma * 0.96 + 24 * 0.04;
      this.aboveThresholdSec = Math.max(0, this.aboveThresholdSec - dtSec * 1.5);
    } else if (this.samples.length >= 6) {
      let headSum = 0;
      let headBursts = 0;
      let shoulderSum = 0;
      let handFrames = 0;
      let tensionSum = 0;
      for (const s of this.samples) {
        headSum += s.headSpeed;
        if (s.headSpeed > headBurstFloor) headBursts += 1;
        shoulderSum += s.shoulderSpeed;
        if (s.handFidgeting) handFrames += 1;
        tensionSum += s.tension;
      }
      const n = this.samples.length;
      const headComponent = Math.min(
        isStanding ? 26 : 38,
        (headSum / n) * (isStanding ? 85 : 115) + (headBursts / n) * (isStanding ? 18 : 24)
      );
      const shoulderComponent = Math.min(
        isStanding ? 14 : 20,
        (shoulderSum / n) * (isStanding ? 140 : 200)
      );
      // Cap combined pure body sway while standing so healthy weight-shifting alone never crosses Restless
      const motionComponent = isStanding
        ? Math.min(34, headComponent + shoulderComponent)
        : headComponent + shoulderComponent;
      const handComponent = Math.min(20, (handFrames / n) * 44);
      const tensionComponent = Math.min(18, (tensionSum / n) * 60);

      const rawRestless = Math.min(
        100,
        14 + motionComponent + handComponent + tensionComponent
      );
      this.restlessnessEma = this.restlessnessEma * 0.92 + rawRestless * 0.08;

      if (this.restlessnessEma >= settings.restlessnessThreshold) {
        this.aboveThresholdSec = Math.min(600, this.aboveThresholdSec + dtSec);
      } else {
        this.aboveThresholdSec = Math.max(0, this.aboveThresholdSec - dtSec * 1.4);
      }
    }

    // 4. Silent Cervical Posture Drift & Comfort-Adjustment Detectors (NO alerts!)
    if (this.baseEyeSpan > 0.04) {
      let leanScore = 0;
      if (ub.shoulderSpan && this.baseShoulderSpan > 0.05) {
        const baseRatio = this.baseEyeSpan / this.baseShoulderSpan;
        const curRatio = frame.eyeSpan / ub.shoulderSpan;
        const ratioIncrease = Math.max(0, (curRatio - baseRatio) / Math.max(0.15, baseRatio));
        leanScore += ratioIncrease * 100;
      } else {
        const scaleIncrease = Math.max(0, (frame.eyeSpan - this.baseEyeSpan) / this.baseEyeSpan);
        leanScore += scaleIncrease * 100;
      }

      if (ub.neckGap !== null && this.baseNeckGap > 0.1) {
        const gapDrop = Math.max(0, (this.baseNeckGap - ub.neckGap) / this.baseNeckGap);
        leanScore = leanScore * 0.6 + gapDrop * 55;
      }
      const clampedLean = Math.min(35, Math.max(0, leanScore));
      this.forwardLeanEma = this.forwardLeanEma * 0.9 + clampedLean * 0.1;

      if (ub.shoulderTilt !== null) {
        const tiltDiff = Math.abs(ub.shoulderTilt - this.baseShoulderTilt);
        const gapDrop =
          ub.neckGap !== null && this.baseNeckGap > 0.1
            ? Math.max(0, (this.baseNeckGap - ub.neckGap) / this.baseNeckGap)
            : 0;
        const guardRaw = Math.min(100, tiltDiff * 240 + gapDrop * 90);
        this.shoulderGuardEma = this.shoulderGuardEma * 0.9 + guardRaw * 0.1;
      }
    }

    // 4a. Shoulder roll / shrug comfort adjustment detector
    if (ub.shoulderMidY !== null) {
      this.shoulderPeakWindow.push({ t: nowMs, y: ub.shoulderMidY });
      while (this.shoulderPeakWindow.length > 0 && nowMs - this.shoulderPeakWindow[0].t > 2600) {
        this.shoulderPeakWindow.shift();
      }
      if (
        this.shoulderPeakWindow.length >= 4 &&
        nowMs - this.lastReliefMs.shoulderRoll > RELIEF_COOLDOWN_MS
      ) {
        let minY = 1;
        let maxY = 0;
        for (const p of this.shoulderPeakWindow) {
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        const travel = maxY - minY;
        const endReturned =
          Math.abs(
            this.shoulderPeakWindow[this.shoulderPeakWindow.length - 1].y -
              this.shoulderPeakWindow[0].y
          ) <
          travel * 0.55;
        if (travel > 0.036 && endReturned) {
          this.lastReliefMs.shoulderRoll = nowMs;
          this.recentReliefTimes.push(nowWallMs);
          this.recentReliefLabel = 'Shoulder roll';
          this.recentReliefUntilMs = nowWallMs + 4000;
          callbacks.onReliefMove('shoulderRoll');
        }
      }

      // 4b. Back shift / lean-back adjustment detector
      if (
        ub.shoulderSpan !== null &&
        this.prevShoulderSpan !== null &&
        nowMs - this.lastReliefMs.backShift > RELIEF_COOLDOWN_MS &&
        nowMs - this.lastReliefMs.shoulderRoll > 3000
      ) {
        const spanDelta =
          Math.abs(ub.shoulderSpan - this.prevShoulderSpan) /
          Math.max(0.08, this.prevShoulderSpan);
        if (spanDelta > 0.13) {
          this.lastReliefMs.backShift = nowMs;
          this.recentReliefTimes.push(nowWallMs);
          this.recentReliefLabel = 'Back shift';
          this.recentReliefUntilMs = nowWallMs + 4000;
          callbacks.onReliefMove('backShift');
        }
      }
      this.prevShoulderY = ub.shoulderMidY;
      this.prevShoulderSpan = ub.shoulderSpan;
    }

    // 4c. Sustained lateral neck stretch / tilt hold detector
    const rollOffset = Math.abs(ub.headRollDeg - this.baseHeadRoll);
    if (rollOffset >= 12.5 && !frame.usingOcclusionCache) {
      if (this.neckTiltSinceMs === null) {
        this.neckTiltSinceMs = nowMs;
      } else if (
        nowMs - this.neckTiltSinceMs >= 1800 &&
        nowMs - this.lastReliefMs.neckTilt > RELIEF_COOLDOWN_MS
      ) {
        this.lastReliefMs.neckTilt = nowMs;
        this.recentReliefTimes.push(nowWallMs);
        this.recentReliefLabel = 'Neck tilt';
        this.recentReliefUntilMs = nowWallMs + 4000;
        callbacks.onReliefMove('neckTilt');
      }
    } else {
      this.neckTiltSinceMs = null;
    }

    // 5. Silent debounced Face-Touch & Neck-Rub detection (NO alerts!)
    // Unified episode tracking across chin/cheek/noseMouth/forehead so shifting fingers
    // slightly during one touch never resets the hold timer OR double-counts a single rest!
    const region = ub.handNearFaceRegion;
    const isFaceRegion = region !== null && region !== 'neck';

    if (isFaceRegion) {
      if (!this.faceTouchActive) {
        this.faceTouchActive = true;
        this.faceTouchStartMs = nowMs;
        this.faceTouchLogged = false;
        this.faceTouchVotes = { chin: 0, cheek: 0, noseMouth: 0, forehead: 0 };
      }
      this.faceTouchLastSeenMs = nowMs;
      this.faceTouchVotes[region] += 1;

      if (
        !this.faceTouchLogged &&
        nowMs - this.faceTouchStartMs >= FACE_TOUCH_MIN_MS &&
        nowMs - this.lastFaceTouchEndMs >= FACE_TOUCH_COOLDOWN_MS
      ) {
        // Pick the most-touched region across the hold window
        const regions: FaceTouchRegion[] = ['chin', 'cheek', 'noseMouth', 'forehead'];
        let winner: FaceTouchRegion = region;
        let maxVotes = -1;
        for (const r of regions) {
          if (this.faceTouchVotes[r] > maxVotes) {
            maxVotes = this.faceTouchVotes[r];
            winner = r;
          }
        }
        this.faceTouchLogged = true;
        this.recentFaceTouchTimes.push(nowWallMs);
        this.recentFaceTouchRegion = winner;
        this.recentFaceTouchUntilMs = nowWallMs + 3500;
        callbacks.onFaceTouch(winner);
      }
    } else if (this.faceTouchActive && nowMs - this.faceTouchLastSeenMs > 420) {
      // End episode only after >420ms clear so single-frame hand occlusion flicker doesn't split one touch into two
      this.faceTouchActive = false;
      this.faceTouchLogged = false;
      this.lastFaceTouchEndMs = nowMs;
    }

    // Separate silent neck-rub tracking (only when no facial region is active)
    if (region === 'neck') {
      if (this.neckRubStartMs === null) {
        this.neckRubStartMs = nowMs;
        this.neckRubLogged = false;
      } else if (
        !this.neckRubLogged &&
        nowMs - this.neckRubStartMs >= NECK_RUB_MIN_MS &&
        nowMs - this.lastReliefMs.neckRub > RELIEF_COOLDOWN_MS
      ) {
        this.neckRubLogged = true;
        this.lastReliefMs.neckRub = nowMs;
        this.recentReliefTimes.push(nowWallMs);
        this.recentReliefLabel = 'Neck rub';
        this.recentReliefUntilMs = nowWallMs + 4000;
        callbacks.onReliefMove('neckRub');
      }
    } else {
      this.neckRubStartMs = null;
      this.neckRubLogged = false;
    }

    if (this.recentFaceTouchTimes.length > 40) {
      this.recentFaceTouchTimes = this.recentFaceTouchTimes.filter(
        (t) => nowWallMs - t <= 15 * 60 * 1000
      );
    }
    if (this.recentReliefTimes.length > 40) {
      this.recentReliefTimes = this.recentReliefTimes.filter(
        (t) => nowWallMs - t <= 15 * 60 * 1000
      );
    }

    // 6. Hands-Free Per-Camera Background Sit vs. Stand Detection
    //    Uses person-masked room strips + vertical desk-shift correlation + per-camera rolling memory banks.
    if (
      settings.workContext === 'desk' &&
      settings.sitStandGuidanceEnabled &&
      !this.pendingPrompt &&
      nowWallMs >= this.posturePromptCooldownUntilWallMs &&
      !frame.usingOcclusionCache &&
      ub.bgHash &&
      ub.bgHash.length === BG_SIGNATURE_LEN
    ) {
      const opposite: PostureState = this.postureState === 'sitting' ? 'standing' : 'sitting';
      const camBank = calibration.cameraBanks?.[this.primaryCameraKey];
      const sitBank = validSamples(camBank?.sitSamples);
      const standBank = validSamples(camBank?.standSamples);
      const secSitBank = validSamples(camBank?.sitSecondarySamples);
      const secStandBank = validSamples(camBank?.standSecondarySamples);

      let candidate: PostureState | null = null;
      let reason = '';
      let autoSwitchSilently = false;

      if (sitBank.length >= 1 && standBank.length >= 1) {
        // Mode A: Active camera has learned both Sitting & Standing -> Hands-Free Auto-Switching!
        const sitMatch = minDistToBank(ub.bgHash, sitBank);
        const standMatch = minDistToBank(ub.bgHash, standBank);
        const rawSep = clusterSeparation(sitBank, standBank);
        const sep = Math.max(0.08, rawSep);

        const dCurrent = this.postureState === 'sitting' ? sitMatch.dist : standMatch.dist;
        const dOpposite = this.postureState === 'sitting' ? standMatch.dist : sitMatch.dist;
        const closestCurrent = this.postureState === 'sitting' ? sitMatch.closest : standMatch.closest;
        const primaryMargin = (dCurrent - dOpposite) / sep;

        // Check physical vertical background shift direction from closest current reference
        const vShift = estimateVerticalBgShift(closestCurrent, ub.bgHash);
        const expectedDir = opposite === 'standing' ? 1 : -1;
        const shiftMatchesDir =
          vShift.confidence > 0 && Math.sign(vShift.shiftBands) === expectedDir;
        const shiftBonus = shiftMatchesDir ? 0.14 : 0;

        // Cross-check secondary camera bank if active & seeded
        const hasSecBank = Boolean(
          context.secondaryCam &&
            context.secondaryCam.edgeHash.length === BG_SIGNATURE_LEN &&
            secSitBank.length >= 1 &&
            secStandBank.length >= 1
        );
        let secMargin = 0;
        if (hasSecBank && context.secondaryCam) {
          const secSit = minDistToBank(context.secondaryCam.edgeHash, secSitBank);
          const secStand = minDistToBank(context.secondaryCam.edgeHash, secStandBank);
          const secSep = Math.max(0.08, clusterSeparation(secSitBank, secStandBank));
          const dSecCur = this.postureState === 'sitting' ? secSit.dist : secStand.dist;
          const dSecOpp = this.postureState === 'sitting' ? secStand.dist : secSit.dist;
          secMargin = (dSecCur - dSecOpp) / secSep;
        }

        const minAbsDelta = rawSep < 0.14 ? 0.032 : 0.04;
        const requiredMargin = rawSep < 0.14 ? 0.28 : 0.22;
        const strongSingleMatch =
          dOpposite < dCurrent &&
          dCurrent - dOpposite >= minAbsDelta &&
          dOpposite <= 0.44 &&
          primaryMargin + shiftBonus >= requiredMargin;

        const strongDualMatch =
          hasSecBank &&
          primaryMargin > 0.06 &&
          secMargin > 0.06 &&
          (primaryMargin + secMargin) * 0.5 + shiftBonus >= 0.17;

        if (strongDualMatch || strongSingleMatch) {
          candidate = opposite;
          reason = strongDualMatch ? 'Both cameras matched' : 'Background matched';
          autoSwitchSilently = true;
        } else if (
          // Passive daylight/lamp drift adaptation: quietly add a fresh rolling sample when
          // settled in the current posture for >= 5m and lighting gently drifted
          nowWallMs - this.boutStartWallMs >= 5 * 60 * 1000 &&
          nowWallMs - this.lastPassiveRefreshWallMs >= PASSIVE_LIGHTING_REFRESH_MS &&
          dCurrent < dOpposite - 0.08 &&
          dCurrent >= 0.14 &&
          dCurrent <= 0.28
        ) {
          this.lastPassiveRefreshWallMs = nowWallMs;
          const refreshPatch = this.buildBankPatch(
            calibration,
            this.postureState,
            ub.bgHash,
            context.secondaryCam?.edgeHash ?? null,
            nowWallMs
          );
          callbacks.onLearnPostureCalibration(refreshPatch);
        }
      } else if (this.currentAnchorBgHash && this.currentAnchorBgHash.length === BG_SIGNATURE_LEN) {
        // Mode B: Zero-calibration transition detection using coherent vertical room shift!
        const primaryShift = estimateVerticalBgShift(this.currentAnchorBgHash, ub.bgHash);
        const primaryDist = bgSignatureDistance(this.currentAnchorBgHash, ub.bgHash);
        const expectedDir = opposite === 'standing' ? 1 : -1;
        const primaryVerticalMoved =
          primaryShift.confidence >= 0.62 && Math.sign(primaryShift.shiftBands) === expectedDir;

        const secDist =
          this.currentAnchorSecHash &&
          context.secondaryCam &&
          this.currentAnchorSecHash.length === BG_SIGNATURE_LEN
            ? bgSignatureDistance(this.currentAnchorSecHash, context.secondaryCam.edgeHash)
            : 0;
        const secShift =
          this.currentAnchorSecHash &&
          context.secondaryCam &&
          this.currentAnchorSecHash.length === BG_SIGNATURE_LEN
            ? estimateVerticalBgShift(this.currentAnchorSecHash, context.secondaryCam.edgeHash)
            : { shiftBands: 0, confidence: 0 };
        const secVerticalMoved =
          secShift.confidence >= 0.6 && Math.sign(secShift.shiftBands) === expectedDir;

        const bothCamerasShifted =
          Boolean(this.currentAnchorSecHash && context.secondaryCam) &&
          primaryDist >= 0.34 &&
          secDist >= 0.3;

        if ((primaryVerticalMoved && primaryDist >= 0.22) || (primaryVerticalMoved && secVerticalMoved) || bothCamerasShifted) {
          candidate = opposite;
          reason =
            primaryVerticalMoved && secVerticalMoved
              ? 'Both cameras saw the desk height shift'
              : primaryVerticalMoved
                ? opposite === 'standing'
                  ? 'Background shifted down (desk rose)'
                  : 'Background shifted up (desk lowered)'
                : 'Both cameras saw a height shift';
        }
      }

      if (candidate && candidate !== this.postureState) {
        if (this.pendingCandidate?.candidate === candidate) {
          if (nowMs - this.pendingCandidate.sinceMs >= POSTURE_CANDIDATE_CONFIRM_MS) {
            if (autoSwitchSilently) {
              const prev = this.postureState;
              this.lastAutoSwitchUndo = {
                from: prev,
                to: candidate,
                prevBoutStartWallMs: this.boutStartWallMs,
                switchedAtWallMs: nowWallMs,
              };
              this.postureState = candidate;
              this.postureSource = 'auto';
              this.boutStartWallMs = nowWallMs;
              this.postureTransitionGraceUntilWallMs = nowWallMs + POSTURE_TRANSITION_GRACE_MS;
              this.aboveThresholdSec = 0;
              this.captureCurrentAnchors(nowWallMs);
              this.pendingCandidate = null;
              this.posturePromptCooldownUntilWallMs = nowWallMs + POSTURE_COOLDOWN_AFTER_AUTO_MS;
              savePostureStretch(this.postureState, this.boutStartWallMs, nowWallMs);
              this.lastPosturePersistWallMs = nowWallMs;
              callbacks.onPostureAutoSwitched(candidate, prev);
            } else {
              // One-time quiet confirmation bar before both postures are seeded on this camera
              this.pendingPrompt = {
                candidate,
                reason: this.pendingCandidate.reason,
                createdAt: nowWallMs,
              };
              this.pendingCandidate = null;
            }
          }
        } else {
          this.pendingCandidate = { candidate, reason, sinceMs: nowMs };
        }
      } else {
        this.pendingCandidate = null;
      }
    }

    if (nowWallMs - this.lastPosturePersistWallMs >= 15_000) {
      savePostureStretch(this.postureState, this.boutStartWallMs, nowWallMs);
      this.lastPosturePersistWallMs = nowWallMs;
    }

    return this.getState(settings, nowWallMs, nowMs, context.inMeetingMode);
  }
}
