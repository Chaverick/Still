import { useEffect, useRef, useState } from 'react';
import { COMPETING_RESPONSES, formatCameraLabel, formatDuration } from '../lib/storage';
import type {
  CalmingTechniqueId,
  CameraAngleWarning,
  CameraDeviceOption,
  EngineStatus,
  FalseAlarmReason,
  FrameGeometry,
  PostureChangePrompt,
  PostureState,
  RestlessnessLevel,
  WorkContext,
} from '../types';
import { CameraAngleMiniPreview } from './CameraAngleMiniPreview';
import { CyclicSighPacer } from './CyclicSighPacer';

interface PipWindowContentProps {
  userName?: string;
  status: EngineStatus;
  calmSeconds: number;
  urgesRedirected: number;
  handInZone: boolean;
  stage1Glow: boolean;
  stage2AlertOpen: boolean;
  faceState: 'detected' | 'cached' | 'away';
  sideAngle: boolean;
  cameraState: 'live' | 'muted' | 'ended';
  cameraStalled: boolean;
  cameraOn: boolean;
  cameraLabel: string;
  selectedCameraId: string;
  availableCameras: CameraDeviceOption[];
  frameGeometry: FrameGeometry | null;
  pipWindow: Window | null;
  detectCount: number;
  handsCount: number;
  fps: number;
  dwellSec: number;
  stage2DwellSec: number;
  pinnedResponses: string[];
  workContext: WorkContext;
  sitStandGuidanceEnabled: boolean;
  postureState: PostureState;
  boutSeconds: number;
  sitWindowMinutes: number;
  standWindowMinutes: number;
  restlessnessLevel: RestlessnessLevel;
  isSpeaking: boolean;
  inMeetingMode: boolean;
  pendingPosturePrompt: PostureChangePrompt | null;
  cameraAngleWarning: CameraAngleWarning | null;
  onAcknowledgeCameraAngle: () => void;
  onToggleCamera: () => void;
  onSelectCamera: (deviceId: string) => void;
  onRescanBestCamera: () => void;
  onUpdateWorkContext: (next: WorkContext) => void;
  onTogglePosture: (next: PostureState) => void;
  onConfirmPosturePrompt: (accepted: boolean) => void;
  onToggleMeetingMode: () => void;
  onClearSpeaking: () => void;
  onCompleteCalmingReset: (id: CalmingTechniqueId) => void;
  onStart: () => void;
  onStop: () => void;
  onAutoCatch: (responseId: string) => void;
  onGraceRecovery: () => void;
  onFalseAlarm: () => void;
  onTagFalseAlarm: (reason: FalseAlarmReason) => void;
  onClosePiP: () => void;
}

export function PipWindowContent({
  userName = '',
  status,
  calmSeconds,
  urgesRedirected,
  handInZone,
  stage1Glow,
  stage2AlertOpen,
  faceState,
  cameraState,
  cameraStalled,
  cameraOn,
  cameraLabel,
  selectedCameraId,
  availableCameras,
  frameGeometry,
  pipWindow,
  detectCount,
  handsCount,
  fps,
  dwellSec,
  stage2DwellSec,
  pinnedResponses,
  workContext,
  sitStandGuidanceEnabled,
  postureState,
  restlessnessLevel,
  isSpeaking,
  inMeetingMode,
  pendingPosturePrompt,
  cameraAngleWarning,
  onAcknowledgeCameraAngle,
  onToggleCamera,
  onSelectCamera,
  onRescanBestCamera,
  onUpdateWorkContext,
  onTogglePosture,
  onConfirmPosturePrompt,
  onToggleMeetingMode,
  onClearSpeaking,
  onCompleteCalmingReset,
  onStart,
  onStop,
  onAutoCatch,
  onGraceRecovery,
  onFalseAlarm,
  onTagFalseAlarm,
  onClosePiP,
}: PipWindowContentProps) {
  const [pacerOpen, setPacerOpen] = useState(false);
  const [compactMode, setCompactMode] = useState(false);
  const [cameraDrawerOpen, setCameraDrawerOpen] = useState(false);
  const [showFalseTagRow, setShowFalseTagRow] = useState(false);
  const savedPipSizeRef = useRef<{ width: number; height: number } | null>(null);

  useEffect(() => {
    if (!showFalseTagRow) return;
    const t = window.setTimeout(() => setShowFalseTagRow(false), 6500);
    return () => window.clearTimeout(t);
  }, [showFalseTagRow]);

  const setCameraDrawerWithResize = (nextOpen: boolean) => {
    setCameraDrawerOpen(nextOpen);
    if (nextOpen && compactMode) {
      setCompactMode(false);
    }
    if (!pipWindow || pipWindow.closed) return;
    try {
      if (nextOpen) {
        if (!savedPipSizeRef.current) {
          savedPipSizeRef.current = {
            width: pipWindow.outerWidth,
            height: pipWindow.outerHeight,
          };
        }
        const targetW = Math.max(pipWindow.outerWidth, 336);
        const targetH = Math.min(620, Math.max(pipWindow.outerHeight + 245, 485));
        pipWindow.resizeTo(targetW, targetH);
      } else if (savedPipSizeRef.current) {
        const { width, height } = savedPipSizeRef.current;
        savedPipSizeRef.current = null;
        pipWindow.resizeTo(width, height);
      }
    } catch {
      // Container scrolls cleanly as fallback
    }
  };

  const toggleCameraDrawer = () => {
    setCameraDrawerWithResize(!cameraDrawerOpen);
  };

  const isRunning = status === 'running';
  const isBusy =
    status === 'requesting-camera' ||
    status === 'loading-models' ||
    status === 'choosing-camera';
  const camBroken = isRunning && cameraOn && (cameraState !== 'live' || cameraStalled);
  const camActivelyDetecting = isRunning && cameraOn && !camBroken && detectCount > 0;
  const isGlowing = !camBroken && cameraOn && (stage2AlertOpen || stage1Glow || handInZone);
  const dwellPct = Math.min(100, Math.round((dwellSec / Math.max(0.5, stage2DwellSec)) * 100));
  const cleanName = userName.trim();

  const shortCameraName = formatCameraLabel(
    cameraLabel ||
      availableCameras.find((c) => c.deviceId === selectedCameraId)?.label ||
      availableCameras[0]?.label
  );

  const topResponse =
    COMPETING_RESPONSES.find((r) => pinnedResponses.includes(r.id)) ?? COMPETING_RESPONSES[0];

  const confirmText = !isRunning
    ? 'Paused'
    : !cameraOn
      ? 'Cam off'
      : camBroken
        ? 'Cam paused'
        : camActivelyDetecting
          ? `${fps.toFixed(0)} FPS`
          : 'Starting…';

  const statusChip = !isRunning
    ? 'Idle'
    : !cameraOn
      ? 'Off'
      : faceState === 'away'
        ? 'Away'
        : inMeetingMode
          ? 'Meeting'
          : isSpeaking
            ? 'Speaking'
            : restlessnessLevel === 'restless'
              ? 'Restless'
              : restlessnessLevel === 'stirring'
                ? 'Stirring'
                : 'Settled';

  const dwellRatio = Math.min(1, Math.max(0, dwellSec / Math.max(0.5, stage2DwellSec)));
  const pipGlowLevel =
    camBroken || !cameraOn
      ? 0
      : stage2AlertOpen
        ? 1
        : stage1Glow
          ? Math.max(0.48, Math.min(0.88, dwellRatio))
          : handInZone
            ? Math.max(0.14, dwellRatio * 0.72)
            : 0;

  const pipGlowStyle: React.CSSProperties | undefined =
    pipGlowLevel > 0.02
      ? {
          boxShadow: `inset 0 0 ${Math.round(24 + pipGlowLevel * 44)}px ${Math.round(
            6 + pipGlowLevel * 14
          )}px rgba(214, 126, 76, ${(0.14 + pipGlowLevel * 0.34).toFixed(3)})`,
        }
      : undefined;

  const showHeadlineBlock = !compactMode || isGlowing || camBroken;

  const handlePipFalseAlarm = () => {
    onFalseAlarm();
    setShowFalseTagRow(true);
  };

  const handlePickFalseTag = (reason: FalseAlarmReason) => {
    onTagFalseAlarm(reason);
    setShowFalseTagRow(false);
  };

  return (
    <div
      className={`pip-shell ${compactMode && !stage2AlertOpen && !pacerOpen && !cameraDrawerOpen ? 'pip-shell--compact' : ''} ${
        stage2AlertOpen ? 'pip-shell--alert' : isGlowing ? 'pip-shell--stage1' : ''
      }`}
      style={pipGlowStyle}
    >
      <div className="pip-top-row pip-top-row--slim">
        <div className="pip-brand">
          <span
            className={`pip-orb ${
              camBroken
                ? 'pip-orb--warn'
                : isGlowing
                  ? 'pip-orb--glow'
                  : camActivelyDetecting
                    ? 'pip-orb--live'
                    : ''
            }`}
          />
          <span className="pip-mini-status tabular">
            {confirmText} · <strong>{statusChip}</strong>
          </span>
        </div>
        <div className="pip-top-actions">
          {!isRunning && !stage2AlertOpen && !pacerOpen && (
            <button
              type="button"
              className="btn btn-primary btn-xs pip-top-begin-btn"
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
          )}
          {isRunning && !stage2AlertOpen && !pacerOpen && (
            <button
              type="button"
              className="text-link-btn text-link-btn--muted pip-tab-btn"
              title={compactMode ? 'Show full mini-window' : 'Switch to compact strip'}
              onClick={() => {
                if (!compactMode && cameraDrawerOpen) {
                  setCameraDrawerWithResize(false);
                }
                setCompactMode((c) => !c);
              }}
            >
              {compactMode ? 'Expand' : 'Compact'}
            </button>
          )}
          <button type="button" className="text-link-btn text-link-btn--muted pip-tab-btn" onClick={onClosePiP}>
            Tab ↗
          </button>
        </div>
      </div>

      {stage2AlertOpen ? (
        <div className="pip-alert-body">
          <h2 className="pip-headline">
            {cleanName ? `${cleanName} — hands down.` : 'Hands down · let it pass.'}
          </h2>
          <p className="pip-prompt">{topResponse.instruction}</p>
          <div className="pip-alert-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => onAutoCatch(topResponse.id)}
            >
              Caught it
            </button>
            <button type="button" className="btn btn-subtle btn-sm" onClick={onGraceRecovery}>
              Grace
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={handlePipFalseAlarm}>
              False alarm
            </button>
          </div>
        </div>
      ) : pacerOpen ? (
        <div className="pip-pacer-wrap">
          <CyclicSighPacer
            compact
            totalCycles={5}
            onComplete={() => {
              setPacerOpen(false);
              onCompleteCalmingReset('cyclic-sigh');
            }}
            onCancel={() => setPacerOpen(false)}
          />
        </div>
      ) : (
        <div className="pip-calm-body">
          {isRunning && cameraOn && cameraAngleWarning && (
            <div className="pip-angle-bar" role="status">
              <span className="pip-angle-text">Angle off · still watching</span>
              <div className="pip-confirm-btns">
                <button
                  type="button"
                  className="btn btn-subtle btn-xs"
                  onClick={() => setCameraDrawerWithResize(true)}
                >
                  View
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={onAcknowledgeCameraAngle}
                >
                  Fine
                </button>
              </div>
            </div>
          )}

          {showFalseTagRow && (
            <div className="pip-angle-bar" role="status">
              <span className="pip-angle-text">Was it:</span>
              <div className="pip-confirm-btns">
                <button
                  type="button"
                  className="btn btn-subtle btn-xs"
                  onClick={() => handlePickFalseTag('hands-on-desk')}
                >
                  Hands on desk
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => handlePickFalseTag('eye-scratch')}
                >
                  Eye scratch
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => handlePickFalseTag('drinking')}
                >
                  Drink
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => handlePickFalseTag('ear')}
                >
                  Ear
                </button>
              </div>
            </div>
          )}

          {isRunning && !cameraDrawerOpen && pendingPosturePrompt && (
            <div className="pip-confirm-row">
              <span>
                {pendingPosturePrompt.candidate === 'standing' ? 'Stood up?' : 'Sat down?'}
              </span>
              <div className="pip-confirm-btns">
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
                  No
                </button>
              </div>
            </div>
          )}

          {showHeadlineBlock && (
            <div>
              <div className="pip-headline-row">
                <h2 className="pip-headline pip-headline--slim">
                  {camBroken
                    ? 'Detection paused'
                    : isGlowing
                      ? cleanName
                        ? `${cleanName}, hand near brow · ${dwellSec.toFixed(1)}s`
                        : `Hand near brow · ${dwellSec.toFixed(1)}s`
                      : !isRunning
                        ? 'Paused'
                        : !cameraOn
                          ? 'Camera off'
                          : faceState === 'away'
                            ? 'Waiting…'
                            : restlessnessLevel === 'restless' && !inMeetingMode && !isSpeaking
                              ? 'A quick sigh could help.'
                              : 'Hands at ease.'}
                </h2>
                <span className="pip-inline-stats tabular">
                  {formatDuration(calmSeconds)} · {urgesRedirected}
                </span>
              </div>
              <div className="dwell-track" style={{ marginTop: 5 }}>
                <div className="dwell-fill" style={{ width: `${dwellPct}%` }} />
              </div>
            </div>
          )}

          {compactMode && !showHeadlineBlock && (
            <div className="pip-compact-stats tabular">
              <span>
                Calm <strong>{formatDuration(calmSeconds)}</strong>
              </span>
              <span className="pip-compact-dot" aria-hidden="true">
                ·
              </span>
              <span>
                Caught <strong>{urgesRedirected}</strong>
              </span>
            </div>
          )}

          {cameraDrawerOpen && (
            <div className="pip-camera-drawer" role="region" aria-label="Silhouette view and camera switcher">
              <CameraAngleMiniPreview
                compact
                frameGeometry={frameGeometry}
                warningReason={cameraAngleWarning?.reason ?? null}
                isRunning={isRunning}
                cameraOn={cameraOn}
                fps={fps}
                handsCount={handsCount}
              />

              <div className="pip-cam-chips" role="group" aria-label="Switch camera">
                <button
                  type="button"
                  className={`camera-chip camera-chip--xs ${selectedCameraId === '' ? 'camera-chip--active' : ''}`}
                  onClick={() => onSelectCamera('')}
                >
                  Auto
                </button>
                {availableCameras.map((cam) => (
                  <button
                    key={cam.deviceId}
                    type="button"
                    className={`camera-chip camera-chip--xs ${selectedCameraId === cam.deviceId ? 'camera-chip--active' : ''}`}
                    onClick={() => onSelectCamera(cam.deviceId)}
                  >
                    {formatCameraLabel(cam.label)}
                  </button>
                ))}
              </div>

              <div className="pip-drawer-footer">
                <button
                  type="button"
                  role="switch"
                  aria-checked={cameraOn}
                  disabled={isBusy}
                  className={`micro-chip ${cameraOn ? 'micro-chip--on' : ''}`}
                  onClick={onToggleCamera}
                >
                  <span className="micro-dot" aria-hidden="true" />
                  {cameraOn ? 'Cam on' : 'Cam off'}
                </button>
                {isRunning && cameraOn && availableCameras.length >= 2 && (
                  <button type="button" className="micro-chip" onClick={onRescanBestCamera}>
                    Rescan
                  </button>
                )}
                {isRunning && cameraOn && frameGeometry?.facePresent && (
                  <button
                    type="button"
                    className="micro-chip"
                    onClick={onAcknowledgeCameraAngle}
                  >
                    Save angle
                  </button>
                )}
                <button
                  type="button"
                  className="text-link-btn text-link-btn--muted pip-drawer-done"
                  onClick={() => setCameraDrawerWithResize(false)}
                >
                  Done ▴
                </button>
              </div>
            </div>
          )}

          {/* Tiny, Boxless Power-User Toggle Strip (Camera-only: Cam · Sit/Stand · Desk/Away + Pause · Meeting · Sigh) */}
          <div className="pip-cmd-strip" role="region" aria-label="Quick toggles">
            <div className="pip-cmd-row">
              <button
                type="button"
                className={`micro-chip ${cameraOn ? 'micro-chip--on' : ''} ${cameraDrawerOpen ? 'micro-chip--open' : ''}`}
                aria-expanded={cameraDrawerOpen}
                title={`${shortCameraName} — click for live silhouette & camera switcher`}
                onClick={toggleCameraDrawer}
              >
                <span className="micro-dot" aria-hidden="true" />
                <span>Cam</span>
                <span className="micro-caret" aria-hidden="true">
                  {cameraDrawerOpen ? '▴' : '▾'}
                </span>
              </button>

              {workContext === 'desk' && sitStandGuidanceEnabled && (
                <button
                  type="button"
                  className={`micro-chip ${postureState === 'standing' ? 'micro-chip--on' : ''}`}
                  title={postureState === 'sitting' ? 'Switch to Standing' : 'Switch to Sitting'}
                  onClick={() =>
                    onTogglePosture(postureState === 'sitting' ? 'standing' : 'sitting')
                  }
                >
                  <span>{postureState === 'standing' ? 'Stand' : 'Sit'}</span>
                </button>
              )}

              <button
                type="button"
                className={`micro-chip ${workContext === 'portable' ? 'micro-chip--warm' : ''}`}
                title={workContext === 'desk' ? 'Switch to Away' : 'Switch to Desk'}
                onClick={() => onUpdateWorkContext(workContext === 'desk' ? 'portable' : 'desk')}
              >
                <span>{workContext === 'desk' ? 'Desk' : 'Away'}</span>
              </button>
            </div>

            <div className="pip-cmd-row pip-cmd-row--actions">
              {isRunning ? (
                <button type="button" className="micro-chip micro-chip--action" onClick={onStop}>
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  className="micro-chip micro-chip--action micro-chip--primary"
                  disabled={isBusy}
                  onClick={onStart}
                >
                  Begin
                </button>
              )}
              {isRunning && isSpeaking && !inMeetingMode ? (
                <button
                  type="button"
                  className="micro-chip micro-chip--action micro-chip--on"
                  title="Auto-detected speaking — click to clear"
                  onClick={onClearSpeaking}
                >
                  Speaking ✕
                </button>
              ) : (
                <button
                  type="button"
                  className={`micro-chip micro-chip--action ${inMeetingMode ? 'micro-chip--warm' : ''}`}
                  aria-pressed={inMeetingMode}
                  onClick={onToggleMeetingMode}
                >
                  {inMeetingMode ? 'In meeting' : 'Meeting'}
                </button>
              )}
              <button
                type="button"
                className={`micro-chip micro-chip--action ${
                  restlessnessLevel === 'restless' && !inMeetingMode && !isSpeaking
                    ? 'micro-chip--primary'
                    : ''
                }`}
                onClick={() => setPacerOpen(true)}
              >
                Sigh
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
