import { useState } from 'react';
import type { DailyStoryReport } from '../lib/patterns';
import {
  CALMING_TECHNIQUES,
  CONTEXT_TAGS,
  formatCameraLabel,
  formatDuration,
  formatShortDuration,
  totalFaceTouches,
  totalReliefMoves,
} from '../lib/storage';
import type {
  CalmingTechniqueId,
  CameraAngleWarning,
  CameraDeviceOption,
  DaySummary,
  EngineStatus,
  FrameGeometry,
  LiveRhythmState,
  PiPKind,
  PostureState,
  Stage1AutoCatch,
  StillSettings,
  VisionDiagnostics,
} from '../types';
import { CameraAngleMiniPreview } from './CameraAngleMiniPreview';
import { CyclicSighPacer } from './CyclicSighPacer';
import { MorningSummaryCard } from './MorningSummaryCard';
import { TypewriterHeadline } from './TypewriterHeadline';

interface TodayViewProps {
  status: EngineStatus;
  errorMessage: string | null;
  today: DaySummary;
  totalCalmSeconds: number;
  settings: StillSettings;
  rhythm: LiveRhythmState;
  inMeetingMode: boolean;
  cameraOn: boolean;
  availableCameras: CameraDeviceOption[];
  cameraAngleWarning: CameraAngleWarning | null;
  morningStory: DailyStoryReport | null;
  showIntro: boolean;
  todayNotesCount: number;
  onDismissIntro: () => void;
  onAddQuickNote: (text: string, tags: string[]) => void;
  onDismissMorningStory: () => void;
  onOpenPatterns: () => void;
  onOpenCalmTools: () => void;
  onOpenCameraSetup: () => void;
  onUpdateSettings: (patch: Partial<StillSettings>) => void;
  onSelectCamera: (deviceId: string) => void;
  onToggleCamera: () => void;
  onToggleMeetingMode: () => void;
  onClearSpeaking: () => void;
  onSetPostureManual: (next: PostureState) => void;
  onConfirmPosturePrompt: (accepted: boolean) => void;
  onAcknowledgeCameraAngle: () => void;
  onRescanBestCamera: () => void;
  onSnoozeCalming: () => void;
  onCompleteCalmingReset: (techniqueId: CalmingTechniqueId) => void;
  onStart: () => void;
  onStop: () => void;
  pipSupported: boolean;
  autoPipSupported: boolean;
  autoPipPermission: 'granted' | 'prompt' | 'denied' | 'unknown';
  pipKind: PiPKind;
  pipError: string | null;
  onTogglePiP: () => void;
  recentFalseAlarms: number;
  onTuneAddDwell: () => void;
  onTuneTightenZone: () => void;
  onTuneEnablePinch: () => void;
  onDismissFalseAlarmNudge: () => void;
  stage1AutoCatch: Stage1AutoCatch | null;
  onCancelStage1FalseAlarm: () => void;
  frameGeometry: FrameGeometry | null;
  diagnostics: VisionDiagnostics;
}

export function TodayView({
  status,
  errorMessage,
  today,
  totalCalmSeconds,
  settings,
  rhythm,
  inMeetingMode,
  cameraOn,
  availableCameras,
  cameraAngleWarning,
  morningStory,
  showIntro,
  todayNotesCount,
  onDismissIntro,
  onAddQuickNote,
  onDismissMorningStory,
  onOpenPatterns,
  onOpenCalmTools,
  onOpenCameraSetup,
  onUpdateSettings,
  onSelectCamera,
  onToggleCamera,
  onToggleMeetingMode,
  onClearSpeaking,
  onSetPostureManual,
  onConfirmPosturePrompt,
  onAcknowledgeCameraAngle,
  onRescanBestCamera,
  onSnoozeCalming,
  onCompleteCalmingReset,
  onStart,
  onStop,
  pipSupported,
  autoPipPermission,
  pipKind,
  pipError,
  onTogglePiP,
  recentFalseAlarms,
  onTuneAddDwell,
  onTuneTightenZone,
  onTuneEnablePinch,
  onDismissFalseAlarmNudge,
  stage1AutoCatch,
  onCancelStage1FalseAlarm,
  frameGeometry,
  diagnostics,
}: TodayViewProps) {
  const [inlinePacerOpen, setInlinePacerOpen] = useState(false);
  const [altTechniqueOffset, setAltTechniqueOffset] = useState(0);
  const [noteDraft, setNoteDraft] = useState('');
  const [noteTags, setNoteTags] = useState<string[]>([]);
  const [noteFocused, setNoteFocused] = useState(false);
  const [anglePreviewOpen, setAnglePreviewOpen] = useState(false);
  const [cameraDrawerOpen, setCameraDrawerOpen] = useState(false);

  const toggleNoteTag = (tag: string) => {
    setNoteTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    );
  };

  const handleQuickNoteSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = noteDraft.trim();
    if (!trimmed) return;
    onAddQuickNote(trimmed, noteTags);
    setNoteDraft('');
    setNoteTags([]);
    setNoteFocused(false);
  };

  const isRunning = status === 'running';
  const isBusy =
    status === 'requesting-camera' ||
    status === 'loading-models' ||
    status === 'choosing-camera';
  const pipActive = pipKind !== 'none';
  const name = settings.userName.trim();
  const shortCameraName = formatCameraLabel(
    diagnostics.cameraLabel ||
      availableCameras.find((c) => c.deviceId === settings.selectedCameraId)?.label ||
      availableCameras[0]?.label
  );

  const headline = (() => {
    if (status === 'requesting-camera') return 'Opening your camera locally.';
    if (status === 'loading-models') return 'Preparing on-device awareness.';
    if (status === 'choosing-camera') return 'Finding the camera in front of you.';
    if (status === 'running') {
      if (frameGeometry?.handInZone) {
        return name
          ? `${name}, noticing a hand near your brow.`
          : 'Noticing a hand in your watched zone.';
      }
      if (diagnostics.faceState === 'away') return 'Waiting quietly until you return.';
      if (inMeetingMode) return 'In a meeting. Hands watched gently.';
      if (rhythm.isSpeaking) return 'Speaking · restlessness paused.';
      if (rhythm.suggestCalming) {
        return name
          ? `${name}, you seem a little restless.`
          : 'Noticing a bit of restlessness.';
      }
      return 'You are here. Hands at ease.';
    }
    if (today.calmSeconds > 0) return 'Stillness builds quietly.';
    return 'A quiet companion for your day.';
  })();

  const subline = (() => {
    if (status === 'requesting-camera') {
      return '100% on-device in this tab — zero video is ever recorded or sent.';
    }
    if (status === 'loading-models') {
      return 'Loading local face, hand, and posture models from cache.';
    }
    if (status === 'choosing-camera') {
      return 'Checking connected cameras to pick the straight-on view.';
    }
    if (status === 'running') {
      return '';
    }
    return 'One click starts local camera awareness — eyebrows, restlessness, and sit/stand desk rhythm.';
  })();

  // Sit vs. Stand daily split (kept quiet; bout duration tracked internally for Patterns)

  const totalDeskSec = today.sittingSeconds + today.standingSeconds;
  const standPct = totalDeskSec > 0 ? Math.round((today.standingSeconds / totalDeskSec) * 100) : 0;
  const sitPct = totalDeskSec > 0 ? 100 - standPct : 100;

  // Calming recommendation matching
  const baseIdx = Math.max(
    0,
    CALMING_TECHNIQUES.findIndex((t) => t.id === rhythm.recommendedTechniqueId)
  );
  const shownTechnique =
    CALMING_TECHNIQUES[(baseIdx + altTechniqueOffset) % CALMING_TECHNIQUES.length];

  const touchesToday = totalFaceTouches(today.faceTouches);
  const topFaceTouchSub = (() => {
    if (touchesToday <= 0) return 'today';
    const entries: Array<[string, number]> = [
      ['chin', today.faceTouches.chin],
      ['cheek', today.faceTouches.cheek],
      ['mouth', today.faceTouches.noseMouth],
      ['forehead', today.faceTouches.forehead],
    ];
    entries.sort((a, b) => b[1] - a[1]);
    const [topLabel, topCount] = entries[0];
    return topCount > 0 ? `· ${topCount} ${topLabel}` : 'today';
  })();
  const adjustmentsToday = totalReliefMoves(today);

  const restlessnessLabel = !isRunning
    ? 'Paused'
    : inMeetingMode
      ? 'Meeting · paused'
      : rhythm.isSpeaking
        ? 'Speaking · paused'
        : rhythm.restlessnessLevel === 'restless'
          ? `Restless (${rhythm.restlessnessScore})`
          : rhythm.restlessnessLevel === 'stirring'
            ? `Stirring (${rhythm.restlessnessScore})`
            : `Settled (${rhythm.restlessnessScore})`;

  return (
    <div className="view-stack">
      {/* Dismissible First-Time Welcome / Quick-Start Guide */}
      {showIntro && (
        <section className="intro-welcome-card" aria-label="Welcome to Still">
          <div className="welcome-header">
            <span className="section-label">Quick start</span>
            <button
              type="button"
              id="btn-dismiss-intro-x"
              className="text-link-btn text-link-btn--muted"
              aria-label="Hide welcome guide"
              onClick={onDismissIntro}
            >
              Hide ✕
            </button>
          </div>
          <h2 className="intro-welcome-title">Welcome to Still</h2>
          <p className="intro-welcome-lead">
            A calm, 100% on-device companion for eyebrow awareness, restlessness, and sit/stand
            desk balance — zero video is ever recorded or sent off your laptop.
          </p>
          <div className="intro-steps-grid">
            <div className="intro-step-item">
              <span className="intro-step-num">1 · Start</span>
              <span className="intro-step-title">Tap Begin session</span>
              <p className="intro-step-copy">
                Turns on local camera awareness in this tab — no microphone or account needed.
              </p>
            </div>
            <div className="intro-step-item">
              <span className="intro-step-num">2 · Float</span>
              <span className="intro-step-title">Pop out Mini-window</span>
              <p className="intro-step-copy">
                Keeps a tiny card floating over other tabs and Mac apps so you can work naturally.
              </p>
            </div>
            <div className="intro-step-item">
              <span className="intro-step-num">3 · Notice &amp; reset</span>
              <span className="intro-step-title">Gentle cues, zero shame</span>
              <p className="intro-step-copy">
                A soft glow &amp; chime cue hands near your brows. Use Calm for a 60s guided breath
                and Patterns to see your week.
              </p>
            </div>
          </div>
          <div className="welcome-actions">
            {!isRunning && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isBusy}
                onClick={onStart}
              >
                Begin session
              </button>
            )}
            <button
              type="button"
              id="btn-dismiss-intro"
              className="btn btn-subtle btn-sm"
              onClick={onDismissIntro}
            >
              Got it, hide intro
            </button>
          </div>
        </section>
      )}

      {/* Contextual: Morning Summary Card (only shows starting the next day until dismissed) */}
      {morningStory && (
        <MorningSummaryCard
          story={morningStory}
          userName={name}
          onOpenPatterns={onOpenPatterns}
          onDismiss={onDismissMorningStory}
        />
      )}

      {/* Contextual: Non-blocking Camera-Angle Tip (tracking & brow alerts keep running normally) */}
      {isRunning && cameraAngleWarning && (
        <section
          className="nudge-card nudge-card--interactive"
          role="status"
          aria-live="polite"
          aria-label="Camera angle tip"
          onClick={() => setAnglePreviewOpen((v) => !v)}
        >
          <div className="welcome-header">
            <span className="section-label">Camera angle tip · still watching</span>
            <button
              type="button"
              id="btn-toggle-angle-preview"
              className="text-link-btn"
              aria-expanded={anglePreviewOpen}
              onClick={(e) => {
                e.stopPropagation();
                setAnglePreviewOpen((v) => !v);
              }}
            >
              {anglePreviewOpen ? 'Hide outline ▲' : 'Check outline view ▾'}
            </button>
          </div>
          <p className="nudge-copy">
            <strong>{cameraAngleWarning.label}</strong> — tracking and alerts are still active,
            though a steep angle can occasionally cause false alarms. Adjust if needed, or save this
            as your normal desk view.
          </p>
          {anglePreviewOpen && (
            <CameraAngleMiniPreview
              frameGeometry={frameGeometry}
              warningReason={cameraAngleWarning.reason}
              isRunning={isRunning}
              cameraOn={cameraOn}
              fps={diagnostics.fps}
              handsCount={diagnostics.handsCount}
              onAcknowledgeCameraAngle={onAcknowledgeCameraAngle}
            />
          )}
          <div className="welcome-actions">
            <button
              type="button"
              id="btn-ack-camera-angle"
              className="btn btn-subtle btn-sm"
              onClick={(e) => {
                e.stopPropagation();
                setAnglePreviewOpen(false);
                onAcknowledgeCameraAngle();
              }}
            >
              My camera is fine
            </button>
            {availableCameras.length >= 2 && (
              <button
                type="button"
                id="btn-rescan-best-camera"
                className="btn btn-subtle btn-sm"
                onClick={(e) => {
                  e.stopPropagation();
                  onRescanBestCamera();
                }}
              >
                Rescan best camera
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={(e) => {
                e.stopPropagation();
                setAnglePreviewOpen(false);
                setCameraDrawerOpen(true);
              }}
            >
              Switch camera
            </button>
          </div>
        </section>
      )}

      {/* Contextual: Adaptive False-Alarm Nudge */}
      {recentFalseAlarms >= 2 && (
        <section className="nudge-card" aria-label="Adaptive sensitivity tuning">
          <div className="welcome-header">
            <span className="section-label">Adaptive tuning</span>
            <button
              type="button"
              className="text-link-btn text-link-btn--muted"
              onClick={onDismissFalseAlarmNudge}
            >
              Keep as is
            </button>
          </div>
          <p className="nudge-copy">
            You dismissed {recentFalseAlarms} false alarms recently. Want to soften sensitivity by
            one small step?
          </p>
          <div className="welcome-actions">
            <button
              type="button"
              id="btn-tune-dwell"
              className="btn btn-subtle btn-sm"
              onClick={onTuneAddDwell}
            >
              Add +0.2s dwell ({(settings.stage1DwellSec + 0.2).toFixed(1)}s)
            </button>
            <button
              type="button"
              id="btn-tune-zone"
              className="btn btn-subtle btn-sm"
              onClick={onTuneTightenZone}
            >
              Tighten zone (−10%)
            </button>
            {!settings.pinchFilterEnabled && (
              <button
                type="button"
                id="btn-tune-pinch"
                className="btn btn-subtle btn-sm"
                onClick={onTuneEnablePinch}
              >
                Enable pinch filter
              </button>
            )}
          </div>
        </section>
      )}

      {/* =====================================================================
          LAYER 1: Quiet Hero + Single-Row Boxless Power-User Command Strip
          ===================================================================== */}
      <section className="hero-section" aria-label="Session status">
        <TypewriterHeadline text={headline} />
        {subline && <p className="hero-subline">{subline}</p>}

        <div className="cmd-bar-wrap" role="region" aria-label="Power-user controls">
          <div className="cmd-strip">
            {/* Session & Mini-Window */}
            <div className="cmd-group">
              {!isRunning ? (
                <button
                  type="button"
                  id="btn-session-toggle"
                  className="micro-chip micro-chip--primary micro-chip--md"
                  disabled={isBusy}
                  onClick={onStart}
                >
                  {status === 'requesting-camera'
                    ? 'Starting…'
                    : status === 'loading-models'
                      ? 'Loading…'
                      : status === 'choosing-camera'
                        ? 'Camera…'
                        : 'Begin'}
                </button>
              ) : (
                <button
                  type="button"
                  id="btn-session-toggle"
                  className="micro-chip micro-chip--md"
                  onClick={onStop}
                >
                  Pause
                </button>
              )}

              {pipSupported && (
                <button
                  type="button"
                  id="btn-toggle-pip"
                  className={`micro-chip micro-chip--md ${pipActive ? 'micro-chip--on' : ''}`}
                  title="Float compact Still remote over other apps"
                  onClick={onTogglePiP}
                >
                  {pipActive ? 'Mini on' : 'Mini'}
                </button>
              )}
            </div>

            <span className="cmd-sep" aria-hidden="true" />

            {/* Camera Sensor (on/off + inline silhouette/switcher) */}
            <div className="cmd-group">
              <div className={`micro-split ${cameraOn ? 'micro-split--on' : ''}`}>
                <button
                  type="button"
                  id="btn-switch-camera"
                  role="switch"
                  aria-checked={cameraOn}
                  disabled={isBusy}
                  className="micro-split-main"
                  title={`${shortCameraName} — click to turn ${cameraOn ? 'off' : 'on'}`}
                  onClick={onToggleCamera}
                >
                  <span className="micro-dot" aria-hidden="true" />
                  <span>Cam</span>
                </button>
                <span className="micro-split-div" aria-hidden="true" />
                <button
                  type="button"
                  id="btn-toggle-camera-drawer"
                  className={`micro-split-aux ${cameraDrawerOpen ? 'micro-split-aux--open' : ''}`}
                  aria-expanded={cameraDrawerOpen}
                  title={`Live silhouette & switch camera (${shortCameraName})`}
                  onClick={() => setCameraDrawerOpen((open) => !open)}
                >
                  <svg
                    viewBox="0 0 16 16"
                    width="12"
                    height="12"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M1.5 8s2.4-4 6.5-4 6.5 4 6.5 4-2.4 4-6.5 4-6.5-4-6.5-4Z" />
                    <circle cx="8" cy="8" r="1.9" />
                  </svg>
                  <span className="micro-caret" aria-hidden="true">
                    {cameraDrawerOpen ? '▴' : '▾'}
                  </span>
                </button>
              </div>
            </div>

            <span className="cmd-sep" aria-hidden="true" />

            {/* Modes & Posture: Desk/Away · Sit/Stand · Meeting/Speaking */}
            <div className="cmd-group">
              <button
                type="button"
                className={`micro-chip micro-chip--md ${settings.workContext === 'portable' ? 'micro-chip--warm' : ''}`}
                title={
                  settings.workContext === 'desk'
                    ? 'At desk — click to switch to Away'
                    : 'Away — click to switch to At desk'
                }
                onClick={() =>
                  onUpdateSettings({
                    workContext: settings.workContext === 'desk' ? 'portable' : 'desk',
                  })
                }
              >
                <span>{settings.workContext === 'desk' ? 'Desk' : 'Away'}</span>
              </button>

              {settings.workContext === 'desk' && settings.sitStandGuidanceEnabled && (
                <button
                  type="button"
                  id="btn-posture-toggle"
                  className={`micro-chip micro-chip--md ${rhythm.postureState === 'standing' ? 'micro-chip--on' : ''}`}
                  title={
                    rhythm.postureState === 'sitting'
                      ? `Sitting${rhythm.autoSitStandReady ? ' (Auto active)' : ''} — click to switch to Standing`
                      : `Standing${rhythm.autoSitStandReady ? ' (Auto active)' : ''} — click to switch to Sitting`
                  }
                  onClick={() =>
                    onSetPostureManual(rhythm.postureState === 'sitting' ? 'standing' : 'sitting')
                  }
                >
                  <span>{rhythm.postureState === 'standing' ? 'Stand' : 'Sit'}</span>
                  {isRunning && rhythm.autoSitStandReady && (
                    <span className="micro-auto-badge" aria-hidden="true">
                      A
                    </span>
                  )}
                </button>
              )}

              {isRunning && rhythm.isSpeaking && !inMeetingMode ? (
                <button
                  type="button"
                  id="btn-clear-speaking"
                  className="micro-chip micro-chip--md micro-chip--on"
                  title="Auto-detected speaking — click to clear for 20s"
                  onClick={onClearSpeaking}
                >
                  <span className="micro-dot" aria-hidden="true" />
                  <span>Speaking ✕</span>
                </button>
              ) : (
                <button
                  type="button"
                  id="btn-meeting-toggle"
                  className={`micro-chip micro-chip--md ${inMeetingMode ? 'micro-chip--warm' : ''}`}
                  aria-pressed={inMeetingMode}
                  title="Pauses restlessness during listen-only meetings"
                  onClick={onToggleMeetingMode}
                >
                  <span className="micro-dot" aria-hidden="true" />
                  <span>{inMeetingMode ? 'In meeting' : 'Meeting'}</span>
                </button>
              )}
            </div>

            {isRunning && (
              <div className="cmd-status tabular">
                <span
                  className={`dock-live-dot ${
                    !cameraOn || diagnostics.cameraStalled
                      ? 'dock-live-dot--warn'
                      : diagnostics.faceState === 'away'
                        ? 'dock-live-dot--muted'
                        : 'dock-live-dot--live'
                  }`}
                  aria-hidden="true"
                />
                <span className="cmd-status-cam">{shortCameraName}</span>
                <span>
                  {!cameraOn
                    ? '· Off'
                    : diagnostics.cameraStalled
                      ? '· Paused'
                      : diagnostics.faceState === 'away'
                        ? '· Away'
                        : `· ${diagnostics.fps > 0 ? `${diagnostics.fps.toFixed(0)} FPS` : 'Live'}`}
                </span>
              </div>
            )}
          </div>

          {cameraDrawerOpen && (
            <div className="cmd-drawer" role="region" aria-label="Live silhouette and camera controls">
              <CameraAngleMiniPreview
                frameGeometry={frameGeometry}
                warningReason={cameraAngleWarning?.reason ?? null}
                isRunning={isRunning}
                cameraOn={cameraOn}
                fps={diagnostics.fps}
                handsCount={diagnostics.handsCount}
                onAcknowledgeCameraAngle={isRunning && cameraOn ? onAcknowledgeCameraAngle : undefined}
              />

              <div className="dock-drawer-controls">
                <div className="camera-chip-row" role="group" aria-label="Choose camera">
                  <span className="camera-chip-label">Camera</span>
                  <button
                    type="button"
                    className={`camera-chip ${settings.selectedCameraId === '' ? 'camera-chip--active' : ''}`}
                    onClick={() => onSelectCamera('')}
                  >
                    Auto
                  </button>
                  {availableCameras.map((cam) => (
                    <button
                      key={cam.deviceId}
                      type="button"
                      className={`camera-chip ${settings.selectedCameraId === cam.deviceId ? 'camera-chip--active' : ''}`}
                      onClick={() => onSelectCamera(cam.deviceId)}
                    >
                      {formatCameraLabel(cam.label)}
                    </button>
                  ))}
                </div>

                <div className="dock-drawer-actions">
                  {isRunning && cameraOn && availableCameras.length >= 2 && (
                    <button type="button" className="micro-chip micro-chip--md" onClick={onRescanBestCamera}>
                      Rescan best
                    </button>
                  )}
                  {isRunning && cameraOn && frameGeometry?.facePresent && (
                    <button type="button" className="micro-chip micro-chip--md" onClick={onAcknowledgeCameraAngle}>
                      Save angle
                    </button>
                  )}
                  <button
                    type="button"
                    className="text-link-btn text-link-btn--muted"
                    onClick={onOpenCameraSetup}
                  >
                    Zone settings →
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Only show Auto-PiP tip when Chrome has explicitly blocked it */}
        {pipSupported && autoPipPermission === 'denied' && (
          <p className="pip-helper-line">
            <strong>Auto-float is blocked in Chrome</strong> — click the site icon left of the
            address bar to allow Automatic picture-in-picture, or use{' '}
            <strong>Mini-window</strong> above.
          </p>
        )}

        {(errorMessage || pipError) && (
          <p className="inline-error" role="alert">
            {errorMessage || pipError}
          </p>
        )}

        {/* Stage 1 live 5-second auto-catch status bar */}
        {stage1AutoCatch && (
          <div className="autocatch-bar" role="status" aria-live="polite">
            <span className="autocatch-text">
              {stage1AutoCatch.handClearedAt
                ? `Hand lowered — auto-catching redirect in ${stage1AutoCatch.remainingSec}s`
                : name
                  ? `${name}, hand near zone — lower gently to redirect`
                  : 'Hand near zone — lower gently to redirect'}
            </span>
            <button
              type="button"
              className="text-link-btn"
              onClick={onCancelStage1FalseAlarm}
            >
              False alarm
            </button>
          </div>
        )}
      </section>

      {/* Contextual: Threshold-Triggered Calming Suggestion */}
      {isRunning && rhythm.suggestCalming && (
        <section className="calming-suggestion-card" aria-label="Calming suggestion">
          <div className="welcome-header">
            <span className="section-label">Gentle reset suggestion</span>
            <button
              type="button"
              className="text-link-btn text-link-btn--muted"
              onClick={() => {
                setInlinePacerOpen(false);
                onSnoozeCalming();
              }}
            >
              Not now
            </button>
          </div>

          <h2 className="calming-suggestion-title">{shownTechnique.title}</h2>
          <p className="calming-suggestion-copy">
            {altTechniqueOffset === 0 ? rhythm.recommendationReason : shownTechnique.summary}
          </p>
          <p className="calming-safety-line">{shownTechnique.neckSafetyNote}</p>

          {inlinePacerOpen ? (
            <CyclicSighPacer
              compact
              totalCycles={4}
              onComplete={() => {
                setInlinePacerOpen(false);
                onCompleteCalmingReset('cyclic-sigh');
              }}
              onCancel={() => setInlinePacerOpen(false)}
            />
          ) : (
            <div className="welcome-actions">
              {shownTechnique.id === 'cyclic-sigh' ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => setInlinePacerOpen(true)}
                >
                  Start 60s guided breath
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => onCompleteCalmingReset(shownTechnique.id)}
                >
                  I did this reset
                </button>
              )}
              <button
                type="button"
                className="btn btn-subtle btn-sm"
                onClick={() => setAltTechniqueOffset((n) => n + 1)}
              >
                Another idea
              </button>
              <button
                type="button"
                className="text-link-btn text-link-btn--muted"
                onClick={onOpenCalmTools}
              >
                All calm tools →
              </button>
            </div>
          )}
        </section>
      )}

      {/* =====================================================================
          TOP-LINE SUMMARY: Calm today · Urges redirected · Grace recoveries
          ===================================================================== */}
      <section className="metrics-strip metrics-strip--top" aria-label="Today's stillness summary">
        <div className="metric-item">
          <span className="metric-label">Calm today</span>
          <span className="metric-value tabular">{formatDuration(today.calmSeconds)}</span>
          <span className="metric-footnote">
            {totalCalmSeconds > today.calmSeconds
              ? `${formatDuration(totalCalmSeconds)} all-time`
              : 'Accumulates gently'}
          </span>
        </div>

        <div className="metric-item">
          <span className="metric-label">Urges redirected</span>
          <span className="metric-value tabular">{today.urgesRedirected}</span>
          <span className="metric-footnote">Eyebrow catches today</span>
        </div>

        <div className="metric-item">
          <span className="metric-label">Grace recoveries</span>
          <span className="metric-value tabular">{today.graceRecoveries}</span>
          <span className="metric-footnote">Reset without shame</span>
        </div>
      </section>

      {/* =====================================================================
          UNIFIED LIVE RHYTHM CARD
          (Desk Position + Voice Comfort dB + Quiet Background Signals)
          ===================================================================== */}
      <section className="unified-rhythm-card" aria-label="Live daily rhythm">
        {/* Band 1: Quiet Sit/Stand daily balance (controls live in the top command strip; bout window kept internal) */}
        {settings.workContext === 'desk' && settings.sitStandGuidanceEnabled && (
          <div className="rhythm-band rhythm-band--slim">
            {isRunning && rhythm.pendingPosturePrompt && (
              <div className="posture-confirm-bar" role="status" aria-live="polite">
                <span className="posture-confirm-text">
                  Looks like you{' '}
                  <strong>
                    {rhythm.pendingPosturePrompt.candidate === 'standing'
                      ? 'stood up'
                      : 'sat down'}
                  </strong>{' '}
                  — switch to{' '}
                  {rhythm.pendingPosturePrompt.candidate === 'standing' ? 'Standing' : 'Sitting'}?
                </span>
                <div className="posture-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    onClick={() => onConfirmPosturePrompt(true)}
                  >
                    Yes
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    onClick={() => onConfirmPosturePrompt(false)}
                  >
                    Still {rhythm.postureState}
                  </button>
                </div>
              </div>
            )}

            <div className="rhythm-split-meta tabular">
              <span>
                <span className="section-label" style={{ marginRight: 10 }}>
                  Desk balance
                </span>
                Stand <strong>{formatShortDuration(today.standingSeconds)}</strong>
                {totalDeskSec >= 60 ? ` (${standPct}%)` : ''} · Sit{' '}
                <strong>{formatShortDuration(today.sittingSeconds)}</strong>
              </span>
              <div className="split-bar-track split-bar-track--inline" aria-hidden="true">
                <div className="split-bar-stand" style={{ width: `${standPct}%` }} />
                <div className="split-bar-sit" style={{ width: `${sitPct}%` }} />
              </div>
            </div>
          </div>
        )}

        {/* Band 2: Quiet Background Signals (one clean 3-column row, zero alerts) */}
        <div className="rhythm-band rhythm-band--quiet">
          <div className="silent-strip-grid">
            <div className="silent-cell">
              <span className="silent-cell-label">Restlessness</span>
              <span className="silent-cell-val tabular">{restlessnessLabel}</span>
            </div>
            <div className="silent-cell">
              <span className="silent-cell-label">Neck &amp; shoulder shifts</span>
              <span className="silent-cell-val tabular">
                {adjustmentsToday}{' '}
                <span className="silent-cell-sub">
                  {today.forwardLeanSeconds >= 60
                    ? `· ${formatShortDuration(today.forwardLeanSeconds)} lean`
                    : 'today'}
                </span>
              </span>
            </div>
            <div className="silent-cell">
              <span className="silent-cell-label">Face touches</span>
              <span className="silent-cell-val tabular">
                {touchesToday}{' '}
                <span className="silent-cell-sub">{topFaceTouchSub}</span>
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Quick 1-line note for Today (tags expand gently only while typing) */}
      <form className="today-note-card" onSubmit={handleQuickNoteSubmit} aria-label="Add a quick note for today">
        <div className="today-note-row">
          <input
            type="text"
            id="input-today-quick-note"
            className="today-note-input"
            placeholder="Jot a quick note for today (trigger, meeting, win)…"
            maxLength={280}
            value={noteDraft}
            onFocus={() => setNoteFocused(true)}
            onChange={(e) => setNoteDraft(e.target.value)}
          />
          {noteDraft.trim().length > 0 ? (
            <button type="submit" id="btn-save-today-note" className="btn btn-primary btn-xs">
              Save note
            </button>
          ) : todayNotesCount > 0 ? (
            <button
              type="button"
              className="text-link-btn text-link-btn--muted"
              onClick={onOpenPatterns}
            >
              {todayNotesCount} {todayNotesCount === 1 ? 'note' : 'notes'} today →
            </button>
          ) : null}
        </div>
        {(noteFocused || noteDraft.trim().length > 0) && (
          <div className="today-note-extras">
            <div className="today-note-tags" role="group" aria-label="Optional context tags">
              {CONTEXT_TAGS.map((tag) => {
                const active = noteTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    className={`tag-chip ${active ? 'tag-chip--active' : ''}`}
                    onClick={() => toggleNoteTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>
            <button
              type="button"
              className="text-link-btn text-link-btn--muted"
              onClick={() => {
                setNoteFocused(false);
                if (!noteDraft.trim()) setNoteTags([]);
              }}
            >
              Done
            </button>
          </div>
        )}
      </form>

      <div className="today-quiet-foot">
        <span className="today-quiet-note">
          100% on-device · Zero video saved ·{' '}
          <a
            href="https://github.com/Chaverick/Still"
            target="_blank"
            rel="noopener noreferrer"
            className="text-link-btn"
          >
            GitHub ↗
          </a>
        </span>
        <button
          type="button"
          id="btn-open-camera-setup"
          className="text-link-btn"
          onClick={onOpenCameraSetup}
        >
          Camera &amp; zone preview →
        </button>
      </div>
    </div>
  );
}
