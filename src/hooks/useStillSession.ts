import { useCallback, useEffect, useRef, useState } from 'react';
import { playSingingBowl, unlockAudio } from '../lib/audio';
import { DualCameraMonitor } from '../lib/dualCameraPosture';
import { RhythmSignalProcessor } from '../lib/rhythmSignals';
import {
  appendPoseSample,
  appendTelemetry,
  formatCameraLabel,
  saveSessionWasActive,
  updatePoseSampleOutcome,
} from '../lib/storage';
import { checkModelsCached, LocalVisionEngine } from '../lib/vision';
import { fireSessionPromptBanner, fireVisualDesktopBanner } from '../lib/visualAlerts';
import { WakeLockController } from '../lib/wakeLock';
import type {
  CameraAngleWarning,
  CameraDeviceOption,
  EngineStatus,
  FaceTouchRegion,
  FalseAlarmReason,
  FrameGeometry,
  HandPoseSnapshot,
  LiveRhythmState,
  PostureCalibration,
  PostureState,
  ReliefMoveKind,
  SampleOutcome,
  Stage1AutoCatch,
  StillSettings,
  VisionDiagnostics,
  WelcomeBackPrompt,
} from '../types';

const TARGET_INTERVAL_MS = 250; // 4 FPS loop
const HAND_FLICKER_HOLD_MS = 380;
const CAMERA_STALL_MS = 2600;
const STAGE1_AUTOCATCH_MS = 5000;
const AWAY_PAUSE_CALM_MS = 120_000;
const MAX_THROTTLE_CATCHUP_SEC = 180;
const WELCOME_BACK_THRESHOLD_MS = 5 * 60 * 1000;
const WELCOME_BACK_MAX_MS = 3 * 60 * 60 * 1000;
const WELCOME_BACK_TOAST_MS = 20_000;
const BAD_ANGLE_HOLD_MS = 22_000;
const GOOD_ANGLE_CLEAR_MS = 2200;
const ANGLE_WARN_COOLDOWN_MS = 15 * 60 * 1000;
const AUTO_RESCAN_COOLDOWN_MS = 45_000;
const RETURN_RESCAN_AWAY_MS = 20_000;
const POST_START_CAM_PICK_MS = 6500;
const BLUR_CAM_PICK_DELAY_MS = 1800;
const UI_INTERACTION_QUIET_MS = 4500;
const MANUAL_RESCAN_SETTLE_MS = 4000;

function isVirtualOrDeskCamera(label: string): boolean {
  return /desk view|virtual|obs|snap camera|ndi|mmhmm|loom/i.test(label);
}

function isBuiltInLaptopCamera(label: string): boolean {
  return /macbook|facetime|built-in|integrated|isight|truedepth/i.test(label);
}

function isExternalPhysicalCamera(label: string): boolean {
  return Boolean(label.trim()) && !isVirtualOrDeskCamera(label) && !isBuiltInLaptopCamera(label);
}

async function findPreferredExternalCameraId(): Promise<string> {
  if (!navigator.mediaDevices?.enumerateDevices) return '';
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const external = devices.find(
      (d) => d.kind === 'videoinput' && d.deviceId && isExternalPhysicalCamera(d.label || '')
    );
    return external?.deviceId || '';
  } catch {
    return '';
  }
}

export interface WhisperToast {
  id: number;
  message: string;
  undoEventId?: string;
  falseAlarmEventId?: string;
  undoPostureTarget?: PostureState;
}

export interface RhythmTickSample {
  elapsedSec?: number;
  postureState: PostureState;
  trackPosture: boolean;
  restlessnessScore: number;
  isRestless: boolean;
  isForwardLean: boolean;
  shoulderGuardPct: number;
}

interface UseStillSessionOptions {
  settings: StillSettings;
  calibration: PostureCalibration;
  onUpdateCalibration: (patch: Partial<PostureCalibration>) => void;
  onRhythmSecond: (sample: RhythmTickSample) => void;
  onFaceTouchDetected: (region: FaceTouchRegion) => void;
  onReliefMoveDetected: (kind: ReliefMoveKind) => void;
  onPostureSwitched: (next: PostureState, source: 'auto' | 'manual') => void;
  onStage1AutoCaught: () => string;
  onStage2Triggered: () => void;
  pauseSheetOpen: boolean;
  pipActive: boolean;
  pipWindow: Window | null;
}

export function useStillSession({
  settings,
  calibration,
  onUpdateCalibration,
  onRhythmSecond,
  onFaceTouchDetected,
  onReliefMoveDetected,
  onPostureSwitched,
  onStage1AutoCaught,
  onStage2Triggered,
  pauseSheetOpen,
  pipActive,
  pipWindow,
}: UseStillSessionOptions) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const secondaryVideoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const engineRef = useRef<LocalVisionEngine | null>(null);
  const wakeLockRef = useRef<WakeLockController | null>(null);
  const dualCamRef = useRef<DualCameraMonitor | null>(null);
  if (!dualCamRef.current) {
    dualCamRef.current = new DualCameraMonitor();
  }
  const processorRef = useRef<RhythmSignalProcessor | null>(null);
  if (!processorRef.current) {
    processorRef.current = new RhythmSignalProcessor(calibration);
  }

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const calibrationRef = useRef(calibration);
  calibrationRef.current = calibration;
  const onUpdateCalibrationRef = useRef(onUpdateCalibration);
  onUpdateCalibrationRef.current = onUpdateCalibration;
  const pauseSheetOpenRef = useRef(pauseSheetOpen);
  pauseSheetOpenRef.current = pauseSheetOpen;
  const pipActiveRef = useRef(pipActive);
  pipActiveRef.current = pipActive;

  const onRhythmSecondRef = useRef(onRhythmSecond);
  onRhythmSecondRef.current = onRhythmSecond;
  const onFaceTouchRef = useRef(onFaceTouchDetected);
  onFaceTouchRef.current = onFaceTouchDetected;
  const onReliefMoveRef = useRef(onReliefMoveDetected);
  onReliefMoveRef.current = onReliefMoveDetected;
  const onPostureSwitchedRef = useRef(onPostureSwitched);
  onPostureSwitchedRef.current = onPostureSwitched;
  const onStage1AutoCaughtRef = useRef(onStage1AutoCaught);
  onStage1AutoCaughtRef.current = onStage1AutoCaught;
  const onStage2TriggeredRef = useRef(onStage2Triggered);
  onStage2TriggeredRef.current = onStage2Triggered;

  // Sync calibration changes into processor
  useEffect(() => {
    processorRef.current?.applyCalibration(calibration);
  }, [calibration]);

  const [status, setStatus] = useState<EngineStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [edgeGlowActive, setEdgeGlowActive] = useState(false);
  const [dwellSec, setDwellSec] = useState(0);
  const [stage1AutoCatch, setStage1AutoCatch] = useState<Stage1AutoCatch | null>(null);
  const [welcomeBack, setWelcomeBack] = useState<WelcomeBackPrompt | null>(null);
  const [cameraAngleWarning, setCameraAngleWarning] = useState<CameraAngleWarning | null>(null);
  const [whisper, setWhisper] = useState<WhisperToast | null>(null);
  const [frameGeometry, setFrameGeometry] = useState<FrameGeometry | null>(null);
  const [availableCameras, setAvailableCameras] = useState<CameraDeviceOption[]>([]);
  const [inMeetingMode, setInMeetingMode] = useState(false);
  const inMeetingModeRef = useRef(inMeetingMode);
  inMeetingModeRef.current = inMeetingMode;
  const [cameraOn, setCameraOn] = useState(false);
  const cameraOnRef = useRef(cameraOn);
  cameraOnRef.current = cameraOn;
  const [rhythm, setRhythm] = useState<LiveRhythmState>(() =>
    processorRef.current!.getState(settings)
  );
  const rhythmRef = useRef(rhythm);
  rhythmRef.current = rhythm;
  const lastFrameRef = useRef<FrameGeometry | null>(null);

  const [diagnostics, setDiagnostics] = useState<VisionDiagnostics>({
    delegate: null,
    fps: 0,
    faceState: 'away',
    poseActive: false,
    sideAngle: false,
    topDownAngle: false,
    cameraState: 'ended',
    cameraStalled: false,
    cameraLabel: '',
    detectCount: 0,
    handsCount: 0,
    modelsCached: false,
    wakeLockActive: false,
  });

  // Mutable loop state refs
  const runningRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const rvfcRef = useRef<number | null>(null);
  const lastDetectMsRef = useRef(0);
  const lastHandInZoneMsRef = useRef(0);
  const lastVideoTimeRef = useRef(-1);
  const lastFrameAdvanceMsRef = useRef(0);
  const lastVideoElAdvanceMsRef = useRef(0);
  const bgImageCaptureRef = useRef<{
    track: MediaStreamTrack;
    capture: { grabFrame: () => Promise<ImageBitmap> };
  } | null>(null);
  const bgGrabInFlightRef = useRef(false);
  const bgBitmapRef = useRef<ImageBitmap | null>(null);
  const detectCountRef = useRef(0);
  const dwellRef = useRef(0);
  const stage1FiredRef = useRef(false);
  const stage1StartedAtRef = useRef(0);
  const stage1ClearedAtRef = useRef<number | null>(null);
  const lastFaceSeenMsRef = useRef<number>(0);
  const lastRhythmTickMsRef = useRef<number>(0);
  const awaySinceMsRef = useRef<number | null>(null);
  const hiddenAtMsRef = useRef<number | null>(null);
  const fpsSamplesRef = useRef<number[]>([]);
  const testGlowTimerRef = useRef<number | null>(null);
  const whisperTimerRef = useRef<number | null>(null);
  const welcomeBackTimerRef = useRef<number | null>(null);
  const welcomeBackRef = useRef<WelcomeBackPrompt | null>(null);
  welcomeBackRef.current = welcomeBack;

  // Camera angle guard & lightweight telemetry refs
  const cameraAngleWarningRef = useRef<CameraAngleWarning | null>(null);
  cameraAngleWarningRef.current = cameraAngleWarning;
  const badAngleSinceMsRef = useRef<number | null>(null);
  const goodAngleSinceMsRef = useRef<number | null>(null);
  const angleWarningAckedRef = useRef(false);
  const lastAngleWarnMsRef = useRef(0);
  const wasSpeakingRef = useRef(false);
  const lastPosturePromptCreatedAtRef = useRef(0);
  const lastZonePoseRef = useRef<HandPoseSnapshot | null>(null);

  const triggerWelcomeBackToast = useCallback((prompt: WelcomeBackPrompt) => {
    if (welcomeBackTimerRef.current) {
      window.clearTimeout(welcomeBackTimerRef.current);
    }
    setWelcomeBack(prompt);
    welcomeBackTimerRef.current = window.setTimeout(() => {
      setWelcomeBack(null);
      welcomeBackTimerRef.current = null;
    }, WELCOME_BACK_TOAST_MS);
  }, []);

  const showWhisper = useCallback(
    (
      message: string,
      undoEventId?: string,
      durationMs = 5500,
      falseAlarmEventId?: string,
      undoPostureTarget?: PostureState
    ) => {
      if (whisperTimerRef.current) {
        window.clearTimeout(whisperTimerRef.current);
      }
      setWhisper({ id: Date.now(), message, undoEventId, falseAlarmEventId, undoPostureTarget });
      whisperTimerRef.current = window.setTimeout(() => {
        setWhisper(null);
        whisperTimerRef.current = null;
      }, durationMs);
    },
    []
  );

  const dismissWhisper = useCallback(() => {
    if (whisperTimerRef.current) {
      window.clearTimeout(whisperTimerRef.current);
      whisperTimerRef.current = null;
    }
    setWhisper(null);
  }, []);

  const rescanInFlightRef = useRef(false);
  const lastAutoRescanMsRef = useRef(0);
  const lastUiInteractionMsRef = useRef(0);
  const knownPhysicalCamIdsRef = useRef<Set<string>>(new Set());
  const deviceRescanTimerRef = useRef<number | null>(null);
  const postStartRescanTimerRef = useRef<number | null>(null);
  const pendingPostStartRescanRef = useRef(false);
  const postStartDeferCountRef = useRef(0);
  const rescanBestCameraRef = useRef<
    (reason: 'post-start' | 'return' | 'device-added' | 'angle-warning' | 'manual') => Promise<void>
  >(async () => {});

  const clearPostStartCameraPick = useCallback(() => {
    pendingPostStartRescanRef.current = false;
    postStartDeferCountRef.current = 0;
    if (postStartRescanTimerRef.current !== null) {
      window.clearTimeout(postStartRescanTimerRef.current);
      postStartRescanTimerRef.current = null;
    }
  }, []);

  const schedulePostStartCameraPick = useCallback(
    (delayMs: number) => {
      if (postStartRescanTimerRef.current !== null) {
        window.clearTimeout(postStartRescanTimerRef.current);
      }
      pendingPostStartRescanRef.current = true;
      postStartRescanTimerRef.current = window.setTimeout(() => {
        postStartRescanTimerRef.current = null;
        if (!pendingPostStartRescanRef.current || !runningRef.current || !cameraOnRef.current) {
          pendingPostStartRescanRef.current = false;
          return;
        }
        // If the user is still clicking/typing inside Still (e.g. on a side MacBook screen),
        // wait until they finish interacting and look back at their main monitor!
        const sinceInteract = Date.now() - lastUiInteractionMsRef.current;
        if (
          document.hasFocus() &&
          sinceInteract < UI_INTERACTION_QUIET_MS &&
          postStartDeferCountRef.current < 3
        ) {
          postStartDeferCountRef.current += 1;
          schedulePostStartCameraPick(UI_INTERACTION_QUIET_MS);
          return;
        }
        pendingPostStartRescanRef.current = false;
        postStartDeferCountRef.current = 0;
        void rescanBestCameraRef.current('post-start');
      }, delayMs);
    },
    []
  );

  // Track clicks/keys & window blur on the Still tab so camera scoring waits until
  // the user looks back at their real work monitor (not while interacting with Still!).
  useEffect(() => {
    const markInteract = () => {
      lastUiInteractionMsRef.current = Date.now();
    };
    const onBlur = () => {
      // Switching focus away from Still onto the user's main work window is the exact moment
      // they look back at their primary monitor — pick the best camera ~1.8s later!
      if (pendingPostStartRescanRef.current && runningRef.current && cameraOnRef.current) {
        schedulePostStartCameraPick(BLUR_CAM_PICK_DELAY_MS);
      }
    };
    window.addEventListener('pointerdown', markInteract, { passive: true });
    window.addEventListener('keydown', markInteract, { passive: true });
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', markInteract);
      window.removeEventListener('keydown', markInteract);
      window.removeEventListener('blur', onBlur);
      clearPostStartCameraPick();
    };
  }, [clearPostStartCameraPick, schedulePostStartCameraPick]);

  const wakeReconnectInFlightRef = useRef(false);
  const wakeReconnectTimerRef = useRef<number | null>(null);
  const wakeRetryCountRef = useRef(0);
  const lastHeartbeatWallMsRef = useRef(0);
  const reconnectCameraAfterWakeRef = useRef<
    (reason: 'wake' | 'track-ended' | 'visible' | 'device-added' | 'manual') => void
  >(() => {});

  const clearWakeReconnect = useCallback(() => {
    wakeRetryCountRef.current = 0;
    if (wakeReconnectTimerRef.current !== null) {
      window.clearTimeout(wakeReconnectTimerRef.current);
      wakeReconnectTimerRef.current = null;
    }
  }, []);

  const refreshCameras = useCallback(async (fromDeviceChange = false) => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices
        .filter((d) => d.kind === 'videoinput')
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label || `Camera ${idx + 1}`,
        }));
      setAvailableCameras(cams);

      const physicalIds = cams
        .filter((c) => c.deviceId && !isVirtualOrDeskCamera(c.label))
        .map((c) => c.deviceId);
      const prevKnown = knownPhysicalCamIdsRef.current;
      const addedNewCam =
        fromDeviceChange &&
        prevKnown.size > 0 &&
        physicalIds.some((id) => !prevKnown.has(id));
      knownPhysicalCamIdsRef.current = new Set(physicalIds);

      if (fromDeviceChange && runningRef.current && cameraOnRef.current) {
        const curTrack = streamRef.current?.getVideoTracks()[0];
        if ((!curTrack || curTrack.readyState !== 'live') && settingsRef.current.autoResumeOnWake) {
          wakeRetryCountRef.current = 0;
          reconnectCameraAfterWakeRef.current('device-added');
          return;
        }
      }

      if (addedNewCam && runningRef.current && cameraOnRef.current && physicalIds.length >= 2) {
        if (deviceRescanTimerRef.current) {
          window.clearTimeout(deviceRescanTimerRef.current);
        }
        // Give external USB webcams (e.g. Logitech C930e) ~1.6s to initialize on dock before scoring
        deviceRescanTimerRef.current = window.setTimeout(() => {
          deviceRescanTimerRef.current = null;
          void rescanBestCameraRef.current('device-added');
        }, 1600);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshCameras(false);
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const onChange = () => void refreshCameras(true);
    md.addEventListener('devicechange', onChange);
    return () => {
      md.removeEventListener('devicechange', onChange);
      if (deviceRescanTimerRef.current) {
        window.clearTimeout(deviceRescanTimerRef.current);
        deviceRescanTimerRef.current = null;
      }
    };
  }, [refreshCameras]);

  // Check offline cache status on mount
  useEffect(() => {
    let active = true;
    const refreshCache = async () => {
      const cached = await checkModelsCached();
      if (active) {
        setDiagnostics((d) => ({ ...d, modelsCached: cached }));
      }
    };
    void refreshCache();
    const timer = window.setTimeout(refreshCache, 4000);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const controller = new WakeLockController((wakeLockActive) => {
      setDiagnostics((d) => ({ ...d, wakeLockActive }));
    });
    wakeLockRef.current = controller;
    return () => {
      controller.dispose();
      wakeLockRef.current = null;
    };
  }, []);

  const stopCameraTracks = useCallback(() => {
    const video = videoRef.current;
    if (video && rvfcRef.current !== null && video.cancelVideoFrameCallback) {
      try {
        video.cancelVideoFrameCallback(rvfcRef.current);
      } catch {
        // ignore
      }
      rvfcRef.current = null;
    }
    bgImageCaptureRef.current = null;
    bgGrabInFlightRef.current = false;
    if (bgBitmapRef.current) {
      try {
        bgBitmapRef.current.close();
      } catch {
        // ignore
      }
      bgBitmapRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.onpause = null;
      videoRef.current.srcObject = null;
    }
  }, []);

  const falseAlarmCooldownUntilMsRef = useRef(0);

  const resetDwellState = useCallback((cooldownMs = 0) => {
    dwellRef.current = 0;
    stage1FiredRef.current = false;
    stage1StartedAtRef.current = 0;
    stage1ClearedAtRef.current = null;
    setDwellSec(0);
    setStage1AutoCatch(null);
    setEdgeGlowActive(false);
    if (cooldownMs > 0) {
      falseAlarmCooldownUntilMsRef.current = performance.now() + cooldownMs;
      engineRef.current?.resetCache();
    }
  }, []);

  const stopSession = useCallback(() => {
    runningRef.current = false;
    cameraOnRef.current = false;
    lastRhythmTickMsRef.current = 0;
    lastHeartbeatWallMsRef.current = 0;
    clearPostStartCameraPick();
    clearWakeReconnect();
    saveSessionWasActive(false);
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    stopCameraTracks();
    dualCamRef.current?.stop();
    engineRef.current?.resetCache();
    void wakeLockRef.current?.disable();
    resetDwellState();
    setFrameGeometry(null);
    lastFrameRef.current = null;
    setCameraAngleWarning(null);
    badAngleSinceMsRef.current = null;
    goodAngleSinceMsRef.current = null;
    angleWarningAckedRef.current = false;
    setInMeetingMode(false);
    setCameraOn(false);
    setStatus('idle');
    setErrorMessage(null);
    setRhythm((prev) => ({ ...prev, isSpeaking: false }));
    setDiagnostics((d) => ({
      ...d,
      fps: 0,
      faceState: 'away',
      poseActive: false,
      sideAngle: false,
      topDownAngle: false,
      cameraState: 'ended',
      cameraStalled: false,
      handsCount: 0,
    }));
  }, [resetDwellState, stopCameraTracks]);

  const stepDetection = useCallback(() => {
    if (!runningRef.current || !cameraOnRef.current) return;

    const now = performance.now();
    const wallNow = Date.now();

    if (now - lastDetectMsRef.current < TARGET_INTERVAL_MS) {
      return;
    }

    const prevDetect = lastDetectMsRef.current || now - TARGET_INTERVAL_MS;
    const dt = Math.min(Math.max((now - prevDetect) / 1000, 0.05), 1.2);
    lastDetectMsRef.current = now;

    const track = streamRef.current?.getVideoTracks()[0];
    const liveCamState: 'live' | 'muted' | 'ended' =
      !track || track.readyState !== 'live'
        ? 'ended'
        : track.muted
          ? 'muted'
          : 'live';

    if (liveCamState !== 'live') {
      setDiagnostics((d) => ({
        ...d,
        fps: 0,
        cameraState: liveCamState,
        cameraStalled: true,
      }));
      return;
    }

    const video = videoRef.current;
    const engine = engineRef.current;
    const s = settingsRef.current;

    if (!video || !engine || !engine.isReady) return;

    if (video.paused && runningRef.current) {
      video.play().catch(() => {});
    }

    let frameSource: HTMLVideoElement | ImageBitmap = video;
    let ownsBitmap = false;

    if (video.currentTime !== lastVideoTimeRef.current) {
      lastVideoTimeRef.current = video.currentTime;
      lastVideoElAdvanceMsRef.current = now;
      lastFrameAdvanceMsRef.current = now;
      if (bgBitmapRef.current) {
        try {
          bgBitmapRef.current.close();
        } catch {
          // ignore
        }
        bgBitmapRef.current = null;
      }
    } else if (
      track &&
      (document.visibilityState === 'hidden' ||
        (lastVideoElAdvanceMsRef.current > 0 && now - lastVideoElAdvanceMsRef.current >= 300))
    ) {
      // Chrome pauses <video> paint advancement when the tab is hidden or covered by another Chrome window
      // without Picture-in-Picture open. Pull live frames directly from the active camera track via ImageCapture.
      const ImageCaptureCtor = (
        window as unknown as {
          ImageCapture?: new (t: MediaStreamTrack) => { grabFrame: () => Promise<ImageBitmap> };
        }
      ).ImageCapture;

      const scheduleBgGrab = () => {
        if (bgGrabInFlightRef.current || !ImageCaptureCtor || track.readyState !== 'live') return;
        try {
          if (!bgImageCaptureRef.current || bgImageCaptureRef.current.track !== track) {
            bgImageCaptureRef.current = { track, capture: new ImageCaptureCtor(track) };
          }
          bgGrabInFlightRef.current = true;
          bgImageCaptureRef.current.capture
            .grabFrame()
            .then((bmp) => {
              if (!runningRef.current || !cameraOnRef.current) {
                bmp.close();
                return;
              }
              if (bgBitmapRef.current) {
                try {
                  bgBitmapRef.current.close();
                } catch {
                  // ignore
                }
              }
              bgBitmapRef.current = bmp;
            })
            .catch(() => {
              // ignore transient grab failures while track switches or recovers
            })
            .finally(() => {
              bgGrabInFlightRef.current = false;
            });
        } catch {
          bgGrabInFlightRef.current = false;
        }
      };

      if (bgBitmapRef.current) {
        frameSource = bgBitmapRef.current;
        bgBitmapRef.current = null;
        ownsBitmap = true;
        lastFrameAdvanceMsRef.current = now;
        scheduleBgGrab();
      } else {
        scheduleBgGrab();
        if (
          lastFrameAdvanceMsRef.current > 0 &&
          now - lastFrameAdvanceMsRef.current > CAMERA_STALL_MS
        ) {
          setDiagnostics((d) => ({
            ...d,
            fps: 0,
            cameraState: 'live',
            cameraStalled: true,
          }));
        }
        return;
      }
    }

    const cameraStalled =
      lastFrameAdvanceMsRef.current > 0 &&
      now - lastFrameAdvanceMsRef.current > CAMERA_STALL_MS;

    if (cameraStalled) {
      if (ownsBitmap && frameSource instanceof ImageBitmap) {
        try {
          frameSource.close();
        } catch {
          // ignore
        }
      }
      setDiagnostics((d) => ({
        ...d,
        fps: 0,
        cameraState: 'live',
        cameraStalled: true,
      }));
      return;
    }

    let frame: FrameGeometry | null = null;
    try {
      frame = engine.detectFrame(
        frameSource,
        {
          zoneScale: s.zoneScale,
          activeZones: s.activeZones,
          pinchFilterEnabled: s.pinchFilterEnabled,
          smartFalseAlarmGuard: s.smartFalseAlarmGuard,
        },
        now
      );
    } finally {
      if (ownsBitmap && frameSource instanceof ImageBitmap) {
        try {
          frameSource.close();
        } catch {
          // ignore
        }
      }
    }

    if (!frame) return;

    detectCountRef.current += 1;
    lastFrameRef.current = frame;

    fpsSamplesRef.current.push(now);
    while (
      fpsSamplesRef.current.length > 0 &&
      now - fpsSamplesRef.current[0] > 2000
    ) {
      fpsSamplesRef.current.shift();
    }
    const measuredFps =
      fpsSamplesRef.current.length > 1
        ? ((fpsSamplesRef.current.length - 1) * 1000) /
          Math.max(1, now - fpsSamplesRef.current[0])
        : 4.0;

    setFrameGeometry(frame);

    const faceState = frame.facePresent
      ? frame.usingOcclusionCache
        ? 'cached'
        : 'detected'
      : 'away';
    const handsCount = new Set(frame.fingertips.map((f) => f.handIndex)).size;

    setDiagnostics((d) => ({
      ...d,
      delegate: engine.activeDelegate,
      fps: Math.round(measuredFps * 10) / 10,
      faceState,
      poseActive: frame.upperBody.posePresent,
      sideAngle: frame.sideAngle,
      topDownAngle: frame.topDownAngle,
      cameraState: 'live',
      cameraStalled: false,
      detectCount: detectCountRef.current,
      handsCount,
    }));

    // Step Still signal processor (visual talking, dual-camera sit/stand, neck comfort, silent face touches)
    if (processorRef.current) {
      const secondaryCam =
        s.workContext === 'desk' && s.dualCameraSitStand && dualCamRef.current
          ? dualCamRef.current.sample(now)
          : null;

      const nextRhythm = processorRef.current.step(
        frame,
        dt,
        s,
        calibrationRef.current,
        {
          secondaryCam,
          dualCameraActive: Boolean(dualCamRef.current?.isActive),
          primaryCameraLabel: formatCameraLabel(streamRef.current?.getVideoTracks()[0]?.label),
          secondaryCameraLabel: dualCamRef.current?.label || '',
          inMeetingMode: inMeetingModeRef.current,
        },
        {
          onFaceTouch: (region) => onFaceTouchRef.current(region),
          onReliefMove: (kind) => onReliefMoveRef.current(kind),
          onPostureAutoSwitched: (next, prev) => {
            onPostureSwitchedRef.current(next, 'auto');
            showWhisper(
              next === 'standing'
                ? 'Switched to Standing automatically'
                : 'Switched to Sitting automatically',
              undefined,
              6500,
              undefined,
              prev
            );
          },
          onLearnPostureCalibration: (patch) => onUpdateCalibrationRef.current(patch),
        },
        now,
        wallNow
      );
      rhythmRef.current = nextRhythm;
      setRhythm(nextRhythm);

      // Lightweight diagnostic telemetry for visual speaking & posture prompts
      if (nextRhythm.isSpeaking && !wasSpeakingRef.current) {
        wasSpeakingRef.current = true;
        appendTelemetry('speaking-start', `Speaking (${nextRhythm.speakingSource})`, {
          lips: nextRhythm.lipTransitions,
          src: nextRhythm.speakingSource,
        });
      } else if (!nextRhythm.isSpeaking) {
        wasSpeakingRef.current = false;
      }

      if (
        nextRhythm.pendingPosturePrompt &&
        nextRhythm.pendingPosturePrompt.createdAt !== lastPosturePromptCreatedAtRef.current
      ) {
        lastPosturePromptCreatedAtRef.current = nextRhythm.pendingPosturePrompt.createdAt;
        appendTelemetry(
          'posture-prompt',
          `Suggested ${nextRhythm.pendingPosturePrompt.candidate}`,
          {
            reason: nextRhythm.pendingPosturePrompt.reason,
            dualCam: nextRhythm.dualCameraActive,
          }
        );
      }
    }

    // Track stepping away >= 5 minutes -> non-blocking 20-second Welcome Back whisper on return
    // Also auto-rescan cameras when returning to the desk (>= 20s away) so external webcams take over cleanly
    if (frame.facePresent) {
      if (awaySinceMsRef.current !== null) {
        const awayMs = wallNow - awaySinceMsRef.current;
        if (awayMs >= WELCOME_BACK_THRESHOLD_MS && awayMs <= WELCOME_BACK_MAX_MS) {
          triggerWelcomeBackToast({
            awayMinutes: Math.max(5, Math.round(awayMs / 60_000)),
            reason: 'stepped-away',
          });
        }
        const activeCamLabel = streamRef.current?.getVideoTracks()[0]?.label || '';
        if (awayMs >= RETURN_RESCAN_AWAY_MS && !isExternalPhysicalCamera(activeCamLabel)) {
          window.setTimeout(() => {
            void rescanBestCameraRef.current('return');
          }, 2200);
        }
        awaySinceMsRef.current = null;
      }
      lastFaceSeenMsRef.current = wallNow;
    } else {
      if (awaySinceMsRef.current === null) {
        awaySinceMsRef.current = wallNow;
      }
    }

    // Proactive camera-angle tip: NEVER pauses brow tracking or alerts — just gently notifies if the angle stays steeply off for 22s+
    if (frame.facePresent && !frame.usingOcclusionCache && !angleWarningAckedRef.current) {
      const cal = calibrationRef.current;
      const DEFAULT_SIDE_LIMIT = 0.44;
      const DEFAULT_TOPDOWN_LIMIT = 0.84;
      // Saving your normal view can ONLY relax the threshold — never make it stricter than default!
      const sideLimit =
        cal.acceptedYawSymmetry !== null && cal.acceptedYawSymmetry !== undefined
          ? Math.min(DEFAULT_SIDE_LIMIT, Math.max(0.28, cal.acceptedYawSymmetry - 0.14))
          : DEFAULT_SIDE_LIMIT;
      const topDownLimit =
        cal.acceptedTopDownStrength !== null && cal.acceptedTopDownStrength !== undefined
          ? Math.max(DEFAULT_TOPDOWN_LIMIT, Math.min(0.92, cal.acceptedTopDownStrength + 0.16))
          : DEFAULT_TOPDOWN_LIMIT;

      const badReason: CameraAngleWarning['reason'] | null = frame.faceEdgeClipped
        ? 'edge'
        : frame.yawSymmetry < sideLimit
          ? 'side'
          : frame.topDownStrength >= topDownLimit
            ? 'top-down'
            : null;

      if (badReason) {
        goodAngleSinceMsRef.current = null;
        if (badAngleSinceMsRef.current === null) {
          badAngleSinceMsRef.current = now;
        } else if (
          !cameraAngleWarningRef.current &&
          now - badAngleSinceMsRef.current >= BAD_ANGLE_HOLD_MS &&
          wallNow - lastAngleWarnMsRef.current >= ANGLE_WARN_COOLDOWN_MS
        ) {
          lastAngleWarnMsRef.current = wallNow;
          const label =
            badReason === 'top-down'
              ? 'Camera looks angled steeply from above'
              : badReason === 'edge'
                ? 'Your face is near the edge of the camera frame'
                : 'Camera looks angled off to the side';
          const warn: CameraAngleWarning = {
            reason: badReason,
            label,
            sinceMs: wallNow,
          };
          setCameraAngleWarning(warn);
          appendTelemetry('camera-angle-warn', label, {
            reason: badReason,
            yawSym: Number(frame.yawSymmetry.toFixed(2)),
            sideLimit: Number(sideLimit.toFixed(2)),
            topDown: Number(frame.topDownStrength.toFixed(2)),
          });
          // Only auto-rescan on steep side angles (never bounce off a front-facing monitor webcam!)
          if (badReason === 'side') {
            void rescanBestCameraRef.current('angle-warning');
          }
        }
      } else {
        badAngleSinceMsRef.current = null;
        if (cameraAngleWarningRef.current) {
          if (goodAngleSinceMsRef.current === null) {
            goodAngleSinceMsRef.current = now;
          } else if (now - goodAngleSinceMsRef.current >= GOOD_ANGLE_CLEAR_MS) {
            setCameraAngleWarning(null);
            goodAngleSinceMsRef.current = null;
          }
        }
      }
    } else if (!frame.facePresent) {
      badAngleSinceMsRef.current = null;
    }

    // Classic Still two-stage gentle brow awareness alerting logic (never paused by camera-angle tip or welcomeBack toast!)
    if (!pauseSheetOpenRef.current && now >= falseAlarmCooldownUntilMsRef.current) {
      if (frame.handInZone) {
        lastHandInZoneMsRef.current = now;
        const nextDwell = Math.min(s.stage2DwellSec + 1.5, dwellRef.current + dt);
        dwellRef.current = nextDwell;
        setDwellSec(nextDwell);
        if (frame.poseSnapshot) {
          lastZonePoseRef.current = {
            ...frame.poseSnapshot,
            dwellSec: Number(nextDwell.toFixed(2)),
          };
        }

        if (stage1FiredRef.current) {
          stage1ClearedAtRef.current = null;
          setEdgeGlowActive(true);
          setStage1AutoCatch({
            startedAt: stage1StartedAtRef.current,
            handClearedAt: null,
            remainingSec: 5,
          });
        }

        if (
          s.stage1Enabled &&
          !stage1FiredRef.current &&
          nextDwell >= s.stage1DwellSec
        ) {
          stage1FiredRef.current = true;
          stage1StartedAtRef.current = wallNow;
          stage1ClearedAtRef.current = null;
          setEdgeGlowActive(true);
          if (s.soundEnabled) {
            playSingingBowl('gentle');
          }
          if (s.desktopVisualBanner) {
            fireVisualDesktopBanner('stage1', s.userName);
          }
          appendTelemetry('stage1', 'Stage 1 gentle cue', {
            dwell: Number(nextDwell.toFixed(2)),
            ratio: frame.closestRatio !== null ? Number(frame.closestRatio.toFixed(2)) : null,
            side: frame.sideAngle,
            topDown: Number(frame.topDownStrength.toFixed(2)),
          });
          setStage1AutoCatch({
            startedAt: wallNow,
            handClearedAt: null,
            remainingSec: 5,
          });
        }

        const effectiveStage2 = Math.max(s.stage2DwellSec, s.stage1DwellSec + 0.5);
        if (s.stage2Enabled && nextDwell >= effectiveStage2) {
          dwellRef.current = 0;
          stage1FiredRef.current = false;
          stage1ClearedAtRef.current = null;
          setDwellSec(0);
          setStage1AutoCatch(null);
          setEdgeGlowActive(false);
          if (s.desktopVisualBanner) {
            fireVisualDesktopBanner('stage2', s.userName);
          }
          appendTelemetry('stage2', 'Stage 2 pause sheet opened', {
            dwell: Number(nextDwell.toFixed(2)),
            ratio: frame.closestRatio !== null ? Number(frame.closestRatio.toFixed(2)) : null,
            side: frame.sideAngle,
            topDown: Number(frame.topDownStrength.toFixed(2)),
          });
          onStage2TriggeredRef.current();
        }
      } else {
        const sinceInZone = now - lastHandInZoneMsRef.current;
        if (dwellRef.current > 0 && sinceInZone >= HAND_FLICKER_HOLD_MS) {
          const nextDwell = Math.max(0, dwellRef.current - dt * 1.1);
          dwellRef.current = nextDwell;
          setDwellSec(nextDwell);
        }

        if (stage1FiredRef.current && sinceInZone >= HAND_FLICKER_HOLD_MS) {
          if (stage1ClearedAtRef.current === null) {
            stage1ClearedAtRef.current = wallNow;
          }
          const elapsedClearMs = wallNow - stage1ClearedAtRef.current;

          const glowHoldMs = pipActiveRef.current ? 2500 : 1000;
          if (elapsedClearMs >= glowHoldMs) {
            setEdgeGlowActive(false);
          }

          const remainingMs = Math.max(0, STAGE1_AUTOCATCH_MS - elapsedClearMs);
          if (remainingMs <= 0) {
            stage1FiredRef.current = false;
            stage1ClearedAtRef.current = null;
            dwellRef.current = 0;
            setDwellSec(0);
            setStage1AutoCatch(null);
            setEdgeGlowActive(false);
            const eventId = onStage1AutoCaughtRef.current();
            if (lastZonePoseRef.current) {
              appendPoseSample({
                eventId,
                outcome: 'real-autocatch',
                cameraLabel: streamRef.current?.getVideoTracks()[0]?.label || '',
                pose: lastZonePoseRef.current,
              });
            }
            appendTelemetry('auto-catch', 'Stage 1 auto-caught redirect');
            showWhisper('Hand lowered · urge redirected', eventId, 6500);
          } else {
            setStage1AutoCatch({
              startedAt: stage1StartedAtRef.current,
              handClearedAt: stage1ClearedAtRef.current,
              remainingSec: Math.ceil(remainingMs / 1000),
            });
          }
        }
      }
    }
  }, [showWhisper]);

  const runLoop = useCallback(() => {
    if (!runningRef.current) return;
    stepDetection();
    rafRef.current = requestAnimationFrame(runLoop);
  }, [stepDetection]);

  // Wall-clock rhythm-second flusher driven by both the unthrottled Web Worker heartbeat and
  // the 1-second backup timer so Chrome background-tab timer throttling never drops recorded minutes,
  // while strictly requiring a live camera track, advancing video frames, and a real detected face.
  const flushRhythmSeconds = useCallback(() => {
    const wallNow = Date.now();
    if (!runningRef.current || !cameraOnRef.current || pauseSheetOpenRef.current) {
      lastRhythmTickMsRef.current = wallNow;
      return;
    }

    const track = streamRef.current?.getVideoTracks()[0];
    const nowPerf = performance.now();
    const framesLive =
      Boolean(track && track.readyState === 'live' && !track.muted) &&
      lastFrameAdvanceMsRef.current > 0 &&
      nowPerf - lastFrameAdvanceMsRef.current <= 15_000;

    if (!framesLive || lastFaceSeenMsRef.current === 0) {
      // Never credit desk time while camera is asleep/stalled or before a real face has been seen
      lastRhythmTickMsRef.current = wallNow;
      return;
    }

    if (lastRhythmTickMsRef.current === 0) {
      lastRhythmTickMsRef.current = wallNow;
      return;
    }
    const elapsedMs = wallNow - lastRhythmTickMsRef.current;
    if (elapsedMs < 1000) return;

    // Giant gap (> 3m) means laptop sleep/lid closed — reset clock without crediting sleep time
    if (elapsedMs > MAX_THROTTLE_CATCHUP_SEC * 1000) {
      lastRhythmTickMsRef.current = wallNow;
      return;
    }

    const sinceFace = wallNow - lastFaceSeenMsRef.current;
    if (sinceFace > AWAY_PAUSE_CALM_MS) {
      // Genuine empty chair: stop counting and always advance clock so nothing accumulates on return
      lastRhythmTickMsRef.current = wallNow;
      return;
    }

    const cur = rhythmRef.current;
    const wholeSec = Math.floor(elapsedMs / 1000);
    const deltaSec = Math.min(MAX_THROTTLE_CATCHUP_SEC, wholeSec);
    lastRhythmTickMsRef.current = lastRhythmTickMsRef.current + wholeSec * 1000;

    const s = settingsRef.current;
    const talkingOrMeeting = cur.isSpeaking || inMeetingModeRef.current;
    onRhythmSecondRef.current({
      elapsedSec: deltaSec,
      postureState: cur.postureState,
      trackPosture: s.workContext === 'desk' && s.sitStandGuidanceEnabled,
      restlessnessScore: cur.restlessnessScore,
      isRestless: !talkingOrMeeting && cur.restlessnessScore >= s.restlessnessThreshold,
      isForwardLean: cur.forwardLeanPct >= 14,
      shoulderGuardPct: cur.shoulderGuardPct,
    });
  }, []);

  // Always-on Web Worker heartbeat so detection and time recording keep running (~4 FPS) even when the
  // mini-window is closed and another Chrome window or tab covers this page.
  useEffect(() => {
    if (status !== 'running' || !cameraOn) return;

    lastHeartbeatWallMsRef.current = Date.now();
    const tick = () => {
      const wallNow = Date.now();
      const prevWall = lastHeartbeatWallMsRef.current;
      lastHeartbeatWallMsRef.current = wallNow;
      const wokeFromSleep = prevWall > 0 && wallNow - prevWall >= 45_000;

      const curTrack = streamRef.current?.getVideoTracks()[0];
      const trackDead = !curTrack || curTrack.readyState !== 'live';
      if (
        runningRef.current &&
        cameraOnRef.current &&
        settingsRef.current.autoResumeOnWake &&
        (trackDead || (wokeFromSleep && performance.now() - lastFrameAdvanceMsRef.current > 3500))
      ) {
        reconnectCameraAfterWakeRef.current(wokeFromSleep ? 'wake' : 'track-ended');
        return;
      }

      const v = videoRef.current;
      if (v && v.paused && runningRef.current) {
        v.play().catch(() => {});
      }
      stepDetection();
      flushRhythmSeconds();
    };

    let worker: Worker | null = null;
    let blobUrl: string | null = null;
    let fallbackInterval: number | null = null;

    try {
      const code = `const id = setInterval(() => self.postMessage(0), ${TARGET_INTERVAL_MS}); self.onmessage = () => clearInterval(id);`;
      blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
      worker = new Worker(blobUrl);
      worker.onmessage = tick;
      worker.onerror = () => {
        if (fallbackInterval === null) {
          fallbackInterval = window.setInterval(tick, TARGET_INTERVAL_MS);
        }
      };
    } catch {
      fallbackInterval = window.setInterval(tick, TARGET_INTERVAL_MS);
    }

    return () => {
      if (worker) {
        try {
          worker.terminate();
        } catch {
          // ignore
        }
      }
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
      }
      if (fallbackInterval !== null) {
        window.clearInterval(fallbackInterval);
      }
    };
  }, [status, cameraOn, stepDetection, flushRhythmSeconds]);

  // Resume video immediately across mini-window open/close transitions and boost rAF while PiP is open
  useEffect(() => {
    if (status !== 'running' || !cameraOn) return;

    const resumeCam = () => {
      const v = videoRef.current;
      if (v && v.paused && runningRef.current) {
        v.play().catch(() => {});
      }
    };
    resumeCam();
    const t1 = window.setTimeout(resumeCam, 100);
    const t2 = window.setTimeout(resumeCam, 400);

    let pipRafId: number | null = null;
    if (pipActive && pipWindow && !pipWindow.closed) {
      const tickPipRaf = () => {
        if (!runningRef.current || pipWindow.closed) return;
        stepDetection();
        pipRafId = pipWindow.requestAnimationFrame(tickPipRaf);
      };
      pipRafId = pipWindow.requestAnimationFrame(tickPipRaf);
    }

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      if (pipRafId !== null && pipWindow && !pipWindow.closed) {
        pipWindow.cancelAnimationFrame(pipRafId);
      }
    };
  }, [status, cameraOn, pipActive, pipWindow, stepDetection]);

  const startSession = useCallback(
    async (overrideCameraId?: string) => {
      if (
        (runningRef.current && cameraOnRef.current) ||
        status === 'requesting-camera' ||
        status === 'loading-models' ||
        status === 'choosing-camera'
      ) {
        return;
      }

      unlockAudio();
      setErrorMessage(null);
      setStatus('requesting-camera');

      if (!navigator.mediaDevices?.getUserMedia) {
        setStatus('error');
        setErrorMessage(
          'Camera access is unavailable in this browser. Open Still over HTTPS in Chrome, Edge, or Safari.'
        );
        return;
      }

      const desiredDeviceId =
        overrideCameraId !== undefined
          ? overrideCameraId
          : settingsRef.current.selectedCameraId;

      const buildConstraints = (deviceId: string): MediaStreamConstraints => ({
        video: deviceId
          ? {
              deviceId: { exact: deviceId },
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30 },
            }
          : {
              facingMode: { ideal: 'user' },
              width: { ideal: 1280 },
              height: { ideal: 720 },
              frameRate: { ideal: 30 },
            },
        audio: false,
      });

      const stopStreamQuietly = (s: MediaStream | null) => {
        if (!s) return;
        for (const t of s.getTracks()) {
          try {
            t.stop();
          } catch {
            // ignore
          }
        }
      };

      const attachAndWaitForFrame = async (
        vid: HTMLVideoElement,
        s: MediaStream,
        timeoutMs = 1000
      ): Promise<boolean> => {
        vid.srcObject = s;
        vid.muted = true;
        vid.playsInline = true;
        try {
          await vid.play();
        } catch {
          // ignore autoplay race; check readyState loop below
        }
        const start = performance.now();
        while (performance.now() - start < timeoutMs) {
          if (vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0) {
            return true;
          }
          await new Promise((r) => window.setTimeout(r, 60));
        }
        return vid.readyState >= 2 && vid.videoWidth > 0;
      };

      const preferredExternalId = !desiredDeviceId ? await findPreferredExternalCameraId() : '';
      const initialDeviceId = desiredDeviceId || preferredExternalId;

      let stream: MediaStream;
      let fellBackFromPinned = false;
      try {
        stream = await navigator.mediaDevices.getUserMedia(buildConstraints(initialDeviceId));
      } catch (err) {
        // If their external Logitech camera is unplugged or busy, fall back smoothly to laptop webcam
        if (initialDeviceId) {
          try {
            stream = await navigator.mediaDevices.getUserMedia(buildConstraints(''));
            fellBackFromPinned = Boolean(desiredDeviceId);
          } catch (fallbackErr) {
            const msg =
              fallbackErr instanceof DOMException && fallbackErr.name === 'NotAllowedError'
                ? 'Camera permission was declined. Enable camera access in your browser settings to watch locally.'
                : 'Could not open your camera. Make sure no other app is holding it exclusively.';
            setStatus('error');
            setErrorMessage(msg);
            return;
          }
        } else {
          const msg =
            err instanceof DOMException && err.name === 'NotAllowedError'
              ? 'Camera permission was declined. Enable camera access in your browser settings to watch locally.'
              : 'Could not open your camera. Make sure no other app is holding it exclusively.';
          setStatus('error');
          setErrorMessage(msg);
          return;
        }
      }

      // Now that permission is granted, refresh labeled camera list (e.g. Logitech vs MacBook FaceTime)
      void refreshCameras(false);

      const video = videoRef.current;
      if (video) {
        await attachAndWaitForFrame(video, stream, 1800);
      }

      void wakeLockRef.current?.enable();

      setStatus('loading-models');
      try {
        if (!engineRef.current) {
          engineRef.current = new LocalVisionEngine();
        }
        const delegate = await engineRef.current.init();
        const cached = await checkModelsCached();
        setDiagnostics((d) => ({
          ...d,
          delegate,
          modelsCached: cached,
        }));
      } catch (err) {
        stopStreamQuietly(stream);
        stopCameraTracks();
        void wakeLockRef.current?.disable();
        setStatus('error');
        setErrorMessage(
          err instanceof Error
            ? `Local vision models could not initialize: ${err.message}`
            : 'Local vision models could not initialize in this browser.'
        );
        return;
      }

      // Deferred front-facing camera selection:
      // If we already opened an external desk webcam (e.g. Logitech C930e/C925e), stay put unless
      // there are multiple external webcams. Only auto-pick from built-in laptop camera -> external!
      let autoPickedNotice: string | null = null;
      let shouldSchedulePostStartPick = false;
      const openedLabel = stream.getVideoTracks()[0]?.label || '';
      const openedExternal = isExternalPhysicalCamera(openedLabel);
      if (
        (!desiredDeviceId || fellBackFromPinned) &&
        video &&
        engineRef.current &&
        navigator.mediaDevices?.enumerateDevices
      ) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const allCams = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
          const physicalCams = allCams.filter((c) => !isVirtualOrDeskCamera(c.label || ''));
          const externalCams = physicalCams.filter((c) => isExternalPhysicalCamera(c.label || ''));
          if ((!openedExternal && externalCams.length >= 1) || externalCams.length >= 2) {
            shouldSchedulePostStartPick = true;
            autoPickedNotice =
              'Watching · will switch to your external camera once you look at your main screen';
          }
        } catch {
          // ignore
        }
      }

      streamRef.current = stream;
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        setDiagnostics((d) => ({
          ...d,
          cameraState: videoTrack.muted ? 'muted' : 'live',
          cameraStalled: false,
          cameraLabel: videoTrack.label || 'Front camera',
        }));
        videoTrack.onmute = () => {
          setDiagnostics((d) => ({ ...d, cameraState: 'muted', cameraStalled: true, fps: 0 }));
        };
        videoTrack.onunmute = () => {
          const nowMs = performance.now();
          lastVideoElAdvanceMsRef.current = nowMs;
          lastFrameAdvanceMsRef.current = nowMs;
          setDiagnostics((d) => ({ ...d, cameraState: 'live', cameraStalled: false }));
        };
        videoTrack.onended = () => {
          setDiagnostics((d) => ({ ...d, cameraState: 'ended', cameraStalled: true, fps: 0 }));
          if (
            runningRef.current &&
            cameraOnRef.current &&
            settingsRef.current.autoResumeOnWake &&
            streamRef.current?.getVideoTracks()[0] === videoTrack
          ) {
            reconnectCameraAfterWakeRef.current('track-ended');
          }
        };
      }

      if (video) {
        video.onpause = () => {
          if (runningRef.current && cameraOnRef.current) {
            window.setTimeout(() => {
              if (runningRef.current && cameraOnRef.current && video.paused) {
                video.play().catch(() => {});
              }
            }, 60);
          }
        };
      }

      engineRef.current?.resetCache();
      runningRef.current = true;
      cameraOnRef.current = true;
      setCameraOn(true);
      saveSessionWasActive(true);
      clearWakeReconnect();
      lastDetectMsRef.current = 0;
      lastVideoTimeRef.current = -1;
      const startNow = performance.now();
      lastVideoElAdvanceMsRef.current = startNow;
      lastFrameAdvanceMsRef.current = startNow;
      detectCountRef.current = 0;
      // Require an actual detected face before counting desk time (prevents phantom hours on empty chair)
      lastFaceSeenMsRef.current = 0;
      lastRhythmTickMsRef.current = Date.now();
      awaySinceMsRef.current = null;
      fpsSamplesRef.current = [];
      rhythmRef.current = { ...rhythmRef.current, isSpeaking: false };
      processorRef.current?.resetSession(calibrationRef.current);
      resetDwellState();
      setCameraAngleWarning(null);
      badAngleSinceMsRef.current = null;
      goodAngleSinceMsRef.current = null;
      angleWarningAckedRef.current = false;
      if (welcomeBackTimerRef.current) {
        window.clearTimeout(welcomeBackTimerRef.current);
        welcomeBackTimerRef.current = null;
      }
      setWelcomeBack(null);
      appendTelemetry('session-start', 'Session started', {
        cam: formatCameraLabel(videoTrack?.label),
        desk: settingsRef.current.workContext,
      });

      setStatus('running');
      rafRef.current = requestAnimationFrame(runLoop);

      // Start lightweight secondary physical camera (320x240 @ 2 FPS) at desk for dual-camera sit/stand
      if (
        settingsRef.current.workContext === 'desk' &&
        settingsRef.current.dualCameraSitStand &&
        secondaryVideoRef.current &&
        dualCamRef.current &&
        navigator.mediaDevices?.enumerateDevices
      ) {
        const primaryDeviceId = videoTrack?.getSettings?.().deviceId || '';
        void navigator.mediaDevices
          .enumerateDevices()
          .then((devices) => {
            if (
              !runningRef.current ||
              !cameraOnRef.current ||
              !secondaryVideoRef.current ||
              !dualCamRef.current
            ) {
              return;
            }
            const isVirtualOrDesk = (label: string) =>
              /desk view|virtual|obs|snap camera|ndi|mmhmm|loom/i.test(label);
            const otherCam = devices.find(
              (d) =>
                d.kind === 'videoinput' &&
                d.deviceId &&
                d.deviceId !== primaryDeviceId &&
                !isVirtualOrDesk(d.label || '')
            );
            if (otherCam) {
              void dualCamRef.current.start(
                otherCam.deviceId,
                otherCam.label || 'Second camera',
                secondaryVideoRef.current
              );
            }
          })
          .catch(() => {});
      }

      if (autoPickedNotice) {
        showWhisper(autoPickedNotice, undefined, 5000);
      }
      if (shouldSchedulePostStartPick) {
        lastUiInteractionMsRef.current = Date.now();
        schedulePostStartCameraPick(POST_START_CAM_PICK_MS);
      }

      if (video && typeof video.requestVideoFrameCallback === 'function') {
        const onVideoFrame = () => {
          if (!runningRef.current || !cameraOnRef.current) return;
          const nowMs = performance.now();
          lastVideoElAdvanceMsRef.current = nowMs;
          lastFrameAdvanceMsRef.current = nowMs;
          stepDetection();
          rvfcRef.current = video.requestVideoFrameCallback?.(onVideoFrame) ?? null;
        };
        rvfcRef.current = video.requestVideoFrameCallback(onVideoFrame);
      }
    },
    [
      refreshCameras,
      resetDwellState,
      runLoop,
      schedulePostStartCameraPick,
      showWhisper,
      status,
      stepDetection,
      stopCameraTracks,
    ]
  );

  // Camera on/off switch
  const toggleCamera = useCallback(() => {
    if (cameraOnRef.current) {
      stopSession();
    } else {
      void startSession();
    }
  }, [startSession, stopSession]);

  // Dynamically react when user toggles dualCameraSitStand or switches Desk vs Away while running
  useEffect(() => {
    if (status !== 'running' || !cameraOn) return;
    if (settings.workContext !== 'desk' || !settings.dualCameraSitStand) {
      dualCamRef.current?.stop();
      return;
    }
    if (dualCamRef.current?.isActive || !secondaryVideoRef.current) return;
    const primaryDeviceId = streamRef.current?.getVideoTracks()[0]?.getSettings?.().deviceId || '';
    if (!navigator.mediaDevices?.enumerateDevices) return;
    void navigator.mediaDevices
      .enumerateDevices()
      .then((devices) => {
        if (!runningRef.current || !cameraOnRef.current || !secondaryVideoRef.current || !dualCamRef.current) return;
        const isVirtualOrDesk = (label: string) =>
          /desk view|virtual|obs|snap camera|ndi|mmhmm|loom/i.test(label);
        const otherCam = devices.find(
          (d) =>
            d.kind === 'videoinput' &&
            d.deviceId &&
            d.deviceId !== primaryDeviceId &&
            !isVirtualOrDesk(d.label || '')
        );
        if (otherCam) {
          void dualCamRef.current.start(
            otherCam.deviceId,
            otherCam.label || 'Second camera',
            secondaryVideoRef.current
          );
        }
      })
      .catch(() => {});
  }, [status, cameraOn, settings.workContext, settings.dualCameraSitStand]);

  // Seamless live camera rescan: probes other connected physical cameras on a hidden offscreen video
  // without stopping the session or mini-window, and swaps smoothly if another camera has a straighter front view.
  const rescanBestCamera = useCallback(
    async (
      reason: 'post-start' | 'return' | 'device-added' | 'angle-warning' | 'manual' = 'manual'
    ) => {
      const engine = engineRef.current;
      const video = videoRef.current;
      if (!runningRef.current || !cameraOnRef.current || !engine?.isReady || !video) return;
      if (rescanInFlightRef.current) return;
      if (!navigator.mediaDevices?.enumerateDevices || !navigator.mediaDevices?.getUserMedia) return;

      const currentTrack = streamRef.current?.getVideoTracks()[0];
      const activeDeviceId = currentTrack?.getSettings?.().deviceId || '';
      const activeLabel = currentTrack?.label || 'Current camera';

      if (reason !== 'manual') {
        if (
          inMeetingModeRef.current ||
          pauseSheetOpenRef.current ||
          stage1FiredRef.current ||
          dwellRef.current > 0.2
        ) {
          return;
        }
        if (reason !== 'post-start') {
          if (Date.now() - lastAutoRescanMsRef.current < AUTO_RESCAN_COOLDOWN_MS) return;
          // Don't switch cameras while the user is actively interacting with the Still tab
          // (often open on a secondary MacBook screen!)
          if (
            document.hasFocus() &&
            Date.now() - lastUiInteractionMsRef.current < UI_INTERACTION_QUIET_MS
          ) {
            return;
          }
        }
        // Respect explicit manual camera choice in Settings IF that pinned camera is currently active
        const pinnedId = settingsRef.current.selectedCameraId;
        if (pinnedId && pinnedId === activeDeviceId) return;
      }

      const stopQuietly = (s: MediaStream | null) => {
        if (!s) return;
        for (const t of s.getTracks()) {
          try {
            t.stop();
          } catch {
            // ignore
          }
        }
      };

      const waitFrame = async (vid: HTMLVideoElement, s: MediaStream, timeoutMs = 1800) => {
        vid.srcObject = s;
        vid.muted = true;
        vid.playsInline = true;
        try {
          await vid.play();
        } catch {
          // ignore
        }
        const t0 = performance.now();
        while (performance.now() - t0 < timeoutMs) {
          if (vid.readyState >= 2 && vid.videoWidth > 0 && vid.videoHeight > 0) return true;
          await new Promise((r) => window.setTimeout(r, 60));
        }
        return vid.readyState >= 2 && vid.videoWidth > 0;
      };

      const scoreCam = async (vid: HTMLVideoElement, warmupMs = 0) => {
        if (warmupMs > 0) {
          await new Promise((r) => window.setTimeout(r, warmupMs));
        }
        let bestScore = -1;
        for (let i = 0; i < 4; i++) {
          const res = engine.evaluateFrontFacingScore(vid, performance.now());
          if (res.faceFound && res.frontScore > bestScore) {
            bestScore = res.frontScore;
          }
          if (i < 3) {
            await new Promise((r) => window.setTimeout(r, 110));
          }
        }
        return bestScore;
      };

      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const physicalCams = devices
          .filter((d) => d.kind === 'videoinput' && d.deviceId && !isVirtualOrDeskCamera(d.label || ''))
          .slice(0, 4);

        if (physicalCams.length < 2) {
          if (reason === 'manual') {
            showWhisper('Only one camera detected right now', undefined, 3200);
          }
          return;
        }

        rescanInFlightRef.current = true;
        clearPostStartCameraPick();
        if (reason !== 'manual') {
          lastAutoRescanMsRef.current = Date.now();
        } else {
          showWhisper('Look at your main screen — picking best camera in 4s…', undefined, 4200);
          await new Promise((r) => window.setTimeout(r, MANUAL_RESCAN_SETTLE_MS));
          if (!runningRef.current || !cameraOnRef.current) return;
        }

        // Briefly release secondary dual-camera stream so USB webcams aren't busy during probe
        const wasDualActive = Boolean(dualCamRef.current?.isActive);
        if (wasDualActive) {
          dualCamRef.current?.stop();
          await new Promise((r) => window.setTimeout(r, 140));
        }

        const activeIsExternal = isExternalPhysicalCamera(activeLabel);
        const currentScore =
          video.readyState >= 2 && video.videoWidth > 0 ? await scoreCam(video, 0) : -1;

        // If we're already on an external desk webcam (e.g. Logitech C930e/C925e) and it sees your face,
        // never auto-switch back to the built-in MacBook camera (which often scores higher only because
        // you briefly glanced at the laptop screen to check Still).
        const otherExternalExists = physicalCams.some(
          (c) => c.deviceId !== activeDeviceId && isExternalPhysicalCamera(c.label || '')
        );
        if (reason !== 'manual' && activeIsExternal && currentScore >= 20 && !otherExternalExists) {
          return;
        }

        const probeVideo = document.createElement('video');
        probeVideo.muted = true;
        probeVideo.playsInline = true;

        let winningStream: MediaStream | null = null;
        let winningScore = currentScore;
        let winningLabel = activeLabel;
        let winningIsExternal = activeIsExternal;
        const requiredLead = reason === 'post-start' ? 2 : 5;

        try {
          for (const cam of physicalCams) {
            if (!runningRef.current || !cameraOnRef.current) break;
            if (cam.deviceId === activeDeviceId) continue;

            const candidateIsBuiltIn = isBuiltInLaptopCamera(cam.label || '');
            // Never auto-downgrade from a working external webcam to the built-in laptop camera
            if (reason !== 'manual' && activeIsExternal && currentScore >= 20 && candidateIsBuiltIn) {
              continue;
            }

            let probeStream: MediaStream | null = null;
            try {
              probeStream = await navigator.mediaDevices.getUserMedia({
                video: {
                  deviceId: { exact: cam.deviceId },
                  width: { ideal: 1280 },
                  height: { ideal: 720 },
                  frameRate: { ideal: 30 },
                },
                audio: false,
              });
              const ready = await waitFrame(probeVideo, probeStream, 1800);
              if (ready) {
                const score = await scoreCam(probeVideo, 220);
                const probeLabel =
                  probeStream.getVideoTracks()[0]?.label || cam.label || 'Front camera';
                const probeIsExternal = isExternalPhysicalCamera(probeLabel);

                // Strongly prefer upgrading from built-in laptop camera -> external desk webcam
                // whenever the external webcam sees a face, and never let a built-in laptop camera
                // beat an external webcam that sees a face.
                let clearlyBetter = false;
                if (reason !== 'manual' && !winningIsExternal && probeIsExternal && score >= 30) {
                  clearlyBetter = true;
                } else if (
                  reason !== 'manual' &&
                  winningIsExternal &&
                  winningScore >= 20 &&
                  !probeIsExternal
                ) {
                  clearlyBetter = false;
                } else {
                  clearlyBetter =
                    (currentScore < 0 && score >= 0) ||
                    (score >= 0 && score > winningScore + requiredLead);
                }

                if (clearlyBetter) {
                  stopQuietly(winningStream);
                  winningStream = probeStream;
                  winningScore = score;
                  winningLabel = probeLabel;
                  winningIsExternal = probeIsExternal;
                  probeStream = null;
                }
              }
            } catch {
              // Skip busy or sleeping camera
            } finally {
              if (probeStream) {
                stopQuietly(probeStream);
              }
            }
          }
        } finally {
          probeVideo.srcObject = null;
        }

        if (winningStream && runningRef.current && cameraOnRef.current) {
          // Seamlessly swap the live primary stream without stopping the session or mini-window
          if (rvfcRef.current !== null && video.cancelVideoFrameCallback) {
            try {
              video.cancelVideoFrameCallback(rvfcRef.current);
            } catch {
              // ignore
            }
            rvfcRef.current = null;
          }
          bgImageCaptureRef.current = null;
          bgGrabInFlightRef.current = false;
          if (bgBitmapRef.current) {
            try {
              bgBitmapRef.current.close();
            } catch {
              // ignore
            }
            bgBitmapRef.current = null;
          }

          const oldStream = streamRef.current;
          streamRef.current = winningStream;
          stopQuietly(oldStream);

          await waitFrame(video, winningStream, 1200);
          const newTrack = winningStream.getVideoTracks()[0];
          if (newTrack) {
            setDiagnostics((d) => ({
              ...d,
              cameraState: newTrack.muted ? 'muted' : 'live',
              cameraStalled: false,
              cameraLabel: newTrack.label || winningLabel,
            }));
            newTrack.onmute = () => {
              setDiagnostics((d) => ({ ...d, cameraState: 'muted', cameraStalled: true, fps: 0 }));
            };
            newTrack.onunmute = () => {
              const nowMs = performance.now();
              lastVideoElAdvanceMsRef.current = nowMs;
              lastFrameAdvanceMsRef.current = nowMs;
              setDiagnostics((d) => ({ ...d, cameraState: 'live', cameraStalled: false }));
            };
            newTrack.onended = () => {
              setDiagnostics((d) => ({ ...d, cameraState: 'ended', cameraStalled: true, fps: 0 }));
              if (
                runningRef.current &&
                cameraOnRef.current &&
                settingsRef.current.autoResumeOnWake &&
                streamRef.current?.getVideoTracks()[0] === newTrack
              ) {
                reconnectCameraAfterWakeRef.current('track-ended');
              }
            };
          }

          const swapNow = performance.now();
          lastVideoTimeRef.current = -1;
          lastVideoElAdvanceMsRef.current = swapNow;
          lastFrameAdvanceMsRef.current = swapNow;
          engine.resetCache();
          setCameraAngleWarning(null);
          badAngleSinceMsRef.current = null;
          goodAngleSinceMsRef.current = null;
          angleWarningAckedRef.current = false;

          if (typeof video.requestVideoFrameCallback === 'function') {
            const onVideoFrame = () => {
              if (!runningRef.current || !cameraOnRef.current) return;
              const nowMs = performance.now();
              lastVideoElAdvanceMsRef.current = nowMs;
              lastFrameAdvanceMsRef.current = nowMs;
              stepDetection();
              rvfcRef.current = video.requestVideoFrameCallback?.(onVideoFrame) ?? null;
            };
            rvfcRef.current = video.requestVideoFrameCallback(onVideoFrame);
          }

          appendTelemetry('camera-rescan', `Auto-switched to ${formatCameraLabel(winningLabel)}`, {
            reason,
            prevScore: currentScore,
            nextScore: winningScore,
          });
          showWhisper(
            `Switched to ${formatCameraLabel(winningLabel)} · better front view`,
            undefined,
            4500
          );
        } else {
          stopQuietly(winningStream);
          if (reason === 'manual') {
            showWhisper(
              `Staying on ${formatCameraLabel(activeLabel)} · already best angle`,
              undefined,
              3400
            );
          }
        }

        // Restart lightweight secondary dual-camera sit/stand monitor on the non-primary physical camera
        if (
          runningRef.current &&
          cameraOnRef.current &&
          settingsRef.current.workContext === 'desk' &&
          settingsRef.current.dualCameraSitStand &&
          secondaryVideoRef.current &&
          dualCamRef.current
        ) {
          const newPrimaryId =
            streamRef.current?.getVideoTracks()[0]?.getSettings?.().deviceId || '';
          const otherCam = physicalCams.find((c) => c.deviceId !== newPrimaryId);
          if (otherCam) {
            void dualCamRef.current.start(
              otherCam.deviceId,
              otherCam.label || 'Second camera',
              secondaryVideoRef.current
            );
          }
        }
      } catch {
        // ignore probe errors gracefully
      } finally {
        rescanInFlightRef.current = false;
      }
    },
    [clearPostStartCameraPick, showWhisper, stepDetection]
  );

  rescanBestCameraRef.current = rescanBestCamera;

  // Automatic camera recovery after Mac sleep/wake or USB webcam disconnect/reconnect.
  // Keeps the active session alive without dropping minutes or requiring a manual Begin click.
  const reconnectCameraAfterWake = useCallback(
    (reason: 'wake' | 'track-ended' | 'visible' | 'device-added' | 'manual') => {
      if (!runningRef.current || !cameraOnRef.current) return;
      if (wakeReconnectInFlightRef.current) return;
      if (wakeReconnectTimerRef.current !== null) {
        if (reason !== 'manual' && reason !== 'device-added') return;
        window.clearTimeout(wakeReconnectTimerRef.current);
        wakeReconnectTimerRef.current = null;
      }

      const retryDelaysMs = [2200, 8000, 20_000];
      const attemptIdx = wakeRetryCountRef.current;
      const delayMs =
        reason === 'manual' ? 100 : retryDelaysMs[Math.min(attemptIdx, retryDelaysMs.length - 1)];

      wakeReconnectTimerRef.current = window.setTimeout(async () => {
        wakeReconnectTimerRef.current = null;
        if (!runningRef.current || !cameraOnRef.current) return;
        if (wakeReconnectInFlightRef.current) return;
        if (!navigator.mediaDevices?.getUserMedia) return;

        const existingTrack = streamRef.current?.getVideoTracks()[0];
        if (
          existingTrack &&
          existingTrack.readyState === 'live' &&
          !existingTrack.muted &&
          performance.now() - lastFrameAdvanceMsRef.current < 2500
        ) {
          wakeRetryCountRef.current = 0;
          return;
        }

        wakeReconnectInFlightRef.current = true;
        try {
          const desiredId = settingsRef.current.selectedCameraId;
          const preferredExternalId = !desiredId ? await findPreferredExternalCameraId() : '';
          const targetId = desiredId || preferredExternalId;
          const makeConstraints = (deviceId: string): MediaStreamConstraints => ({
            video: deviceId
              ? {
                  deviceId: { exact: deviceId },
                  width: { ideal: 1280 },
                  height: { ideal: 720 },
                  frameRate: { ideal: 30 },
                }
              : {
                  facingMode: { ideal: 'user' },
                  width: { ideal: 1280 },
                  height: { ideal: 720 },
                  frameRate: { ideal: 30 },
                },
            audio: false,
          });

          let newStream: MediaStream | null = null;
          try {
            newStream = await navigator.mediaDevices.getUserMedia(makeConstraints(targetId));
          } catch {
            if (targetId) {
              newStream = await navigator.mediaDevices.getUserMedia(makeConstraints(''));
            }
          }

          if (!newStream || !runningRef.current || !cameraOnRef.current) {
            if (newStream) {
              for (const t of newStream.getTracks()) {
                try {
                  t.stop();
                } catch {
                  // ignore
                }
              }
            }
            return;
          }

          const video = videoRef.current;
          if (video && rvfcRef.current !== null && video.cancelVideoFrameCallback) {
            try {
              video.cancelVideoFrameCallback(rvfcRef.current);
            } catch {
              // ignore
            }
            rvfcRef.current = null;
          }
          bgImageCaptureRef.current = null;
          bgGrabInFlightRef.current = false;
          if (bgBitmapRef.current) {
            try {
              bgBitmapRef.current.close();
            } catch {
              // ignore
            }
            bgBitmapRef.current = null;
          }

          const oldStream = streamRef.current;
          streamRef.current = newStream;
          if (oldStream) {
            for (const t of oldStream.getTracks()) {
              try {
                t.stop();
              } catch {
                // ignore
              }
            }
          }

          const newTrack = newStream.getVideoTracks()[0];
          if (video) {
            video.srcObject = newStream;
            video.muted = true;
            video.playsInline = true;
            await video.play().catch(() => {});
          }

          if (newTrack) {
            setDiagnostics((d) => ({
              ...d,
              cameraState: newTrack.muted ? 'muted' : 'live',
              cameraStalled: false,
              cameraLabel: newTrack.label || 'Front camera',
            }));
            newTrack.onmute = () => {
              setDiagnostics((d) => ({ ...d, cameraState: 'muted', cameraStalled: true, fps: 0 }));
            };
            newTrack.onunmute = () => {
              const nowMs = performance.now();
              lastVideoElAdvanceMsRef.current = nowMs;
              lastFrameAdvanceMsRef.current = nowMs;
              setDiagnostics((d) => ({ ...d, cameraState: 'live', cameraStalled: false }));
            };
            newTrack.onended = () => {
              setDiagnostics((d) => ({ ...d, cameraState: 'ended', cameraStalled: true, fps: 0 }));
              if (
                runningRef.current &&
                cameraOnRef.current &&
                settingsRef.current.autoResumeOnWake &&
                streamRef.current?.getVideoTracks()[0] === newTrack
              ) {
                reconnectCameraAfterWakeRef.current('track-ended');
              }
            };
          }

          const wakeNow = performance.now();
          const wallNow = Date.now();
          lastVideoTimeRef.current = -1;
          lastVideoElAdvanceMsRef.current = wakeNow;
          lastFrameAdvanceMsRef.current = wakeNow;
          // Do NOT credit desk time after sleep/wake until an actual face is detected in live frames
          lastFaceSeenMsRef.current = 0;
          lastRhythmTickMsRef.current = wallNow;
          lastHeartbeatWallMsRef.current = wallNow;
          awaySinceMsRef.current = null;
          wakeRetryCountRef.current = 0;
          rhythmRef.current = { ...rhythmRef.current, isSpeaking: false };
          engineRef.current?.resetCache();
          void wakeLockRef.current?.enable();

          if (video && typeof video.requestVideoFrameCallback === 'function') {
            const onVideoFrame = () => {
              if (!runningRef.current || !cameraOnRef.current) return;
              const nowMs = performance.now();
              lastVideoElAdvanceMsRef.current = nowMs;
              lastFrameAdvanceMsRef.current = nowMs;
              stepDetection();
              rvfcRef.current = video.requestVideoFrameCallback?.(onVideoFrame) ?? null;
            };
            rvfcRef.current = video.requestVideoFrameCallback(onVideoFrame);
          }

          void refreshCameras(false);
          if (
            !settingsRef.current.selectedCameraId &&
            !isExternalPhysicalCamera(newTrack?.label || '')
          ) {
            schedulePostStartCameraPick(POST_START_CAM_PICK_MS);
          }

          const camName = formatCameraLabel(newTrack?.label);
          appendTelemetry('camera-wake-resume', `Camera reconnected automatically (${camName})`, {
            reason,
          });
          showWhisper(`Welcome back — reconnected ${camName} automatically`, undefined, 4600);
          fireSessionPromptBanner({
            title: 'Still resumed automatically',
            body: `Watching with ${camName}. Click anytime to open.`,
            tag: 'still-wake-resumed',
            durationMs: 6500,
            onClick: () => unlockAudio(),
          });
        } catch {
          wakeRetryCountRef.current += 1;
          if (wakeRetryCountRef.current < retryDelaysMs.length && runningRef.current && cameraOnRef.current) {
            reconnectCameraAfterWakeRef.current(reason);
          } else {
            fireSessionPromptBanner({
              title: 'Still paused after sleep',
              body: 'Click this notification to reconnect your camera and resume watching.',
              tag: 'still-wake-prompt',
              requireInteraction: true,
              onClick: () => {
                unlockAudio();
                wakeRetryCountRef.current = 0;
                reconnectCameraAfterWakeRef.current('manual');
              },
            });
          }
        } finally {
          wakeReconnectInFlightRef.current = false;
        }
      }, delayMs);
    },
    [refreshCameras, schedulePostStartCameraPick, showWhisper, stepDetection]
  );

  reconnectCameraAfterWakeRef.current = reconnectCameraAfterWake;

  // Switch cameras seamlessly (or pass '' to re-scan all cameras and pick the front-facing one)
  const switchCamera = useCallback(
    async (deviceId: string) => {
      if (!runningRef.current) return;
      stopSession();
      window.setTimeout(() => {
        void startSession(deviceId);
      }, 120);
    },
    [startSession, stopSession]
  );

  // 1-second backup tick (shares wall-clock anchor with the Web Worker heartbeat so zero seconds are lost or double-counted)
  useEffect(() => {
    if (status !== 'running') return;
    const interval = window.setInterval(flushRhythmSeconds, 1000);
    return () => window.clearInterval(interval);
  }, [status, flushRhythmSeconds]);

  // Visibility change handler for non-blocking 20-second Welcome Back whisper + automatic wake camera recovery
  useEffect(() => {
    const onVisibility = () => {
      if (!runningRef.current) return;
      if (document.visibilityState === 'hidden') {
        if (!pipActiveRef.current) {
          hiddenAtMsRef.current = Date.now();
        }
      } else if (document.visibilityState === 'visible') {
        const hiddenAt = hiddenAtMsRef.current;
        hiddenAtMsRef.current = null;
        if (hiddenAt && !pipActiveRef.current && cameraOnRef.current) {
          const awayMs = Date.now() - hiddenAt;
          const sinceFaceMs =
            lastFaceSeenMsRef.current > 0 ? Date.now() - lastFaceSeenMsRef.current : 0;
          if (
            awayMs >= WELCOME_BACK_THRESHOLD_MS &&
            awayMs <= WELCOME_BACK_MAX_MS &&
            sinceFaceMs >= WELCOME_BACK_THRESHOLD_MS &&
            sinceFaceMs <= WELCOME_BACK_MAX_MS
          ) {
            triggerWelcomeBackToast({
              awayMinutes: Math.max(5, Math.round(awayMs / 60_000)),
              reason: 'tab-returned',
            });
          }
          const activeCamLabel = streamRef.current?.getVideoTracks()[0]?.label || '';
          if (awayMs >= RETURN_RESCAN_AWAY_MS && !isExternalPhysicalCamera(activeCamLabel)) {
            window.setTimeout(() => {
              void rescanBestCameraRef.current('return');
            }, 2200);
          }
        }

        if (cameraOnRef.current) {
          const track = streamRef.current?.getVideoTracks()[0];
          if (!track || track.readyState !== 'live') {
            if (settingsRef.current.autoResumeOnWake) {
              wakeRetryCountRef.current = 0;
              reconnectCameraAfterWakeRef.current('visible');
            } else {
              stopSession();
              showWhisper('Camera paused while away · tap Begin to resume', undefined, 6000);
            }
          } else if (videoRef.current && videoRef.current.paused) {
            videoRef.current.play().catch(() => {});
          }
        }
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [showWhisper, stopSession, triggerWelcomeBackToast]);

  useEffect(() => {
    return () => {
      runningRef.current = false;
      clearPostStartCameraPick();
      clearWakeReconnect();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (testGlowTimerRef.current) window.clearTimeout(testGlowTimerRef.current);
      if (whisperTimerRef.current) window.clearTimeout(whisperTimerRef.current);
      if (welcomeBackTimerRef.current) window.clearTimeout(welcomeBackTimerRef.current);
      stopCameraTracks();
      dualCamRef.current?.stop();
      engineRef.current?.dispose();
    };
  }, [stopCameraTracks]);

  const toggleMeetingMode = useCallback(() => {
    setInMeetingMode((prev) => {
      const next = !prev;
      showWhisper(
        next
          ? 'Meeting mode on · restlessness paused (eyebrow & posture still active)'
          : 'Meeting mode off · full restlessness rhythm active',
        undefined,
        3600
      );
      return next;
    });
  }, [showWhisper]);

  const clearSpeaking = useCallback(() => {
    const cur = rhythmRef.current;
    processorRef.current?.clearSpeakingOverride(20_000);
    const updated = processorRef.current?.getState(
      settingsRef.current,
      Date.now(),
      performance.now(),
      inMeetingModeRef.current
    );
    if (updated) {
      rhythmRef.current = updated;
      setRhythm(updated);
    }
    wasSpeakingRef.current = false;
    appendTelemetry('speaking-cleared', 'User dismissed false Speaking state', {
      lips: cur.lipTransitions,
      src: cur.speakingSource,
    });
    showWhisper('Cleared · paused speaking detection for 20s', undefined, 3200);
  }, [showWhisper]);

  // Manual controls for posture, calming resets, and 1-tap calibration
  const setPostureManual = useCallback(
    (next: PostureState) => {
      const prev = rhythmRef.current.postureState;
      const res = processorRef.current?.setPostureManual(
        next,
        calibrationRef.current,
        onUpdateCalibrationRef.current
      );
      const updated = processorRef.current?.getState(
        settingsRef.current,
        Date.now(),
        performance.now(),
        inMeetingModeRef.current
      );
      if (updated) {
        rhythmRef.current = updated;
        setRhythm(updated);
      }
      const label = next === 'standing' ? 'Standing' : 'Sitting';
      const otherLabel = next === 'standing' ? 'Sitting' : 'Standing';
      if (prev !== next) {
        onPostureSwitchedRef.current(next, 'manual');
        showWhisper(
          !res?.savedSample
            ? `Switched to ${label}`
            : res.autoReady
              ? `Switched to ${label} · hands-free Sit/Stand active`
              : `Switched to ${label} · tap ${otherLabel} once next time to unlock auto-switch`,
          undefined,
          3800
        );
      } else if (runningRef.current && res?.savedSample) {
        showWhisper(
          res.autoReady
            ? `Refreshed ${label} background · hands-free auto-switch active`
            : `Saved ${label} background · tap ${otherLabel} once when you switch to unlock auto`,
          undefined,
          3600
        );
      }
    },
    [showWhisper]
  );

  const undoAutoPostureSwitch = useCallback(() => {
    const revertedTo = processorRef.current?.undoAutoPostureSwitch(
      calibrationRef.current,
      onUpdateCalibrationRef.current
    );
    const updated = processorRef.current?.getState(
      settingsRef.current,
      Date.now(),
      performance.now(),
      inMeetingModeRef.current
    );
    if (updated) {
      rhythmRef.current = updated;
      setRhythm(updated);
    }
    if (revertedTo) {
      showWhisper(
        `Reverted to ${revertedTo === 'standing' ? 'Standing' : 'Sitting'} · learned this view for next time`,
        undefined,
        3800
      );
    } else {
      dismissWhisper();
    }
  }, [dismissWhisper, showWhisper]);

  const confirmPosturePrompt = useCallback(
    (accepted: boolean) => {
      const candidate = rhythmRef.current.pendingPosturePrompt?.candidate ?? null;
      processorRef.current?.resolvePosturePrompt(
        accepted,
        calibrationRef.current,
        onUpdateCalibrationRef.current,
        (next) => {
          onPostureSwitchedRef.current(next, 'auto');
        }
      );
      appendTelemetry(
        'posture-confirm',
        accepted ? `Accepted posture switch to ${candidate}` : `Rejected posture switch to ${candidate}`,
        { accepted, candidate }
      );
      const updated = processorRef.current?.getState(
        settingsRef.current,
        Date.now(),
        performance.now(),
        inMeetingModeRef.current
      );
      if (updated) {
        rhythmRef.current = updated;
        setRhythm(updated);
      }
      showWhisper(
        accepted
          ? 'Updated & learned your desk view for next time'
          : 'Got it — staying put and backing off for 10 min',
        undefined,
        3400
      );
    },
    [showWhisper]
  );

  const snoozeCalmingSuggestion = useCallback(() => {
    processorRef.current?.snoozeSuggestion(15);
    const updated = processorRef.current?.getState(
      settingsRef.current,
      Date.now(),
      performance.now(),
      inMeetingModeRef.current
    );
    if (updated) {
      rhythmRef.current = updated;
      setRhythm(updated);
    }
  }, []);

  const markCalmingCompleted = useCallback(() => {
    processorRef.current?.markCalmingCompleted();
    const updated = processorRef.current?.getState(
      settingsRef.current,
      Date.now(),
      performance.now(),
      inMeetingModeRef.current
    );
    if (updated) {
      rhythmRef.current = updated;
      setRhythm(updated);
    }
  }, []);

  const captureNeutralPosture = useCallback(() => {
    const f = lastFrameRef.current;
    if (!f || !f.facePresent) {
      showWhisper('Start your session and face the camera first to save your comfortable posture', undefined, 4000);
      return;
    }
    onUpdateCalibration({
      neutralEyeSpan: f.eyeSpan,
      neutralShoulderSpan: f.upperBody.shoulderSpan,
      neutralNeckGap: f.upperBody.neckGap,
      neutralShoulderTilt: f.upperBody.shoulderTilt,
      neutralHeadRollDeg: f.upperBody.headRollDeg,
      updatedAt: Date.now(),
    });
    showWhisper('Comfortable neutral posture saved for this desk', undefined, 3600);
  }, [onUpdateCalibration, showWhisper]);

  const capturePostureReference = useCallback(
    (which: PostureState) => {
      const f = lastFrameRef.current;
      if (!f || !f.facePresent || !f.upperBody.headCenter) {
        showWhisper('Start your session first so we can capture this position', undefined, 4000);
        return;
      }
      const res = processorRef.current?.setPostureManual(
        which,
        calibrationRef.current,
        onUpdateCalibrationRef.current
      );
      if (which === 'sitting') {
        showWhisper(
          res?.autoReady
            ? 'Sitting view saved · hands-free Sit/Stand active'
            : 'Sitting view saved · now stand up and tap "Save standing"',
          undefined,
          4500
        );
      } else {
        showWhisper(
          res?.autoReady
            ? 'Standing view saved · hands-free Sit/Stand active'
            : 'Standing view saved · now sit down and tap "Save sitting"',
          undefined,
          4500
        );
      }
      const updated = processorRef.current?.getState(
        settingsRef.current,
        Date.now(),
        performance.now(),
        inMeetingModeRef.current
      );
      if (updated) {
        rhythmRef.current = updated;
        setRhythm(updated);
      }
    },
    [showWhisper]
  );

  const triggerTestCue = useCallback(() => {
    unlockAudio();
    if (settingsRef.current.soundEnabled) {
      playSingingBowl('gentle');
    }
    if (settingsRef.current.desktopVisualBanner) {
      fireVisualDesktopBanner('stage1', settingsRef.current.userName);
    }
    setEdgeGlowActive(true);
    if (testGlowTimerRef.current) {
      window.clearTimeout(testGlowTimerRef.current);
    }
    testGlowTimerRef.current = window.setTimeout(() => {
      if (!stage1FiredRef.current) {
        setEdgeGlowActive(false);
      }
      testGlowTimerRef.current = null;
    }, 2800);
    showWhisper(
      settingsRef.current.soundEnabled
        ? 'Gentle cue test · warm edge glow & singing bowl'
        : 'Gentle cue test · warm edge glow (chime muted)',
      undefined,
      3600
    );
  }, [showWhisper]);

  const acknowledgeCameraAngle = useCallback(() => {
    const f = lastFrameRef.current;
    angleWarningAckedRef.current = true;
    badAngleSinceMsRef.current = null;
    goodAngleSinceMsRef.current = null;
    setCameraAngleWarning(null);
    if (f && f.facePresent) {
      onUpdateCalibrationRef.current({
        acceptedYawSymmetry: Number(f.yawSymmetry.toFixed(3)),
        acceptedTopDownStrength: Number(f.topDownStrength.toFixed(3)),
        updatedAt: Date.now(),
      });
    }
    appendTelemetry('camera-angle-ack', 'Saved current camera angle as user normal view', {
      yawSym: f ? Number(f.yawSymmetry.toFixed(2)) : null,
      topDown: f ? Number(f.topDownStrength.toFixed(2)) : null,
    });
    showWhisper('Saved this as your normal camera view', undefined, 3400);
  }, [showWhisper]);

  const logFalseAlarmTelemetry = useCallback(
    (source: string, reason?: FalseAlarmReason) => {
      const f = lastFrameRef.current;
      appendTelemetry(
        reason ? 'false-alarm-tag' : 'false-alarm',
        reason ? `Tagged false alarm: ${reason}` : `False alarm (${source})`,
        {
          source,
          ...(reason ? { reason } : {}),
          side: f ? f.sideAngle : null,
          topDown: f ? Number(f.topDownStrength.toFixed(2)) : null,
          ratio: f?.closestRatio !== null && f?.closestRatio !== undefined ? Number(f.closestRatio.toFixed(2)) : null,
          cam: diagnostics.cameraLabel || null,
        }
      );
    },
    [diagnostics.cameraLabel]
  );

  const recordPoseSample = useCallback(
    (outcome: SampleOutcome, eventId?: string) => {
      const snap =
        lastZonePoseRef.current ??
        (lastFrameRef.current?.poseSnapshot
          ? { ...lastFrameRef.current.poseSnapshot, dwellSec: Number(dwellRef.current.toFixed(2)) }
          : null);
      if (!snap) return;
      appendPoseSample({
        eventId,
        outcome,
        cameraLabel: diagnostics.cameraLabel || '',
        pose: snap,
      });
    },
    [diagnostics.cameraLabel]
  );

  const relabelPoseSample = useCallback(
    (eventId: string | undefined, nextOutcome: SampleOutcome) => {
      const updated = updatePoseSampleOutcome(eventId, nextOutcome);
      if (!updated) {
        recordPoseSample(nextOutcome, eventId);
      }
    },
    [recordPoseSample]
  );

  const cancelStage1FalseAlarm = useCallback(
    (falseAlarmEventId?: string) => {
      resetDwellState(10_000);
      showWhisper('False alarm noted', undefined, 6800, falseAlarmEventId);
    },
    [resetDwellState, showWhisper]
  );

  const dismissWelcomeBack = useCallback(() => {
    if (welcomeBackTimerRef.current) {
      window.clearTimeout(welcomeBackTimerRef.current);
      welcomeBackTimerRef.current = null;
    }
    setWelcomeBack(null);
    lastFaceSeenMsRef.current = Date.now();
    awaySinceMsRef.current = null;
  }, []);

  return {
    videoRef,
    secondaryVideoRef,
    status,
    errorMessage,
    edgeGlowActive,
    dwellSec,
    stage1AutoCatch,
    welcomeBack,
    cameraAngleWarning,
    whisper,
    frameGeometry,
    diagnostics,
    rhythm,
    availableCameras,
    inMeetingMode,
    cameraOn,
    startSession,
    stopSession,
    switchCamera,
    rescanBestCamera,
    toggleCamera,
    toggleMeetingMode,
    clearSpeaking,
    setPostureManual,
    undoAutoPostureSwitch,
    confirmPosturePrompt,
    snoozeCalmingSuggestion,
    markCalmingCompleted,
    captureNeutralPosture,
    capturePostureReference,
    triggerTestCue,
    acknowledgeCameraAngle,
    logFalseAlarmTelemetry,
    recordPoseSample,
    relabelPoseSample,
    cancelStage1FalseAlarm,
    dismissWelcomeBack,
    dismissWhisper,
    showWhisper,
    resetDwellState,
  };
}
