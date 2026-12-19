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
  boutSeconds,
  sitWindowMinutes,
  standWindowMinutes,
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
        const targetW = Math.max(pipWindow.outerWidth, 356);
        const targetH = Math.min(720, Math.max(pipWindow.outerHeight + 255, 565));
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

  const boutMins = Math.floor(boutSeconds / 60);
  const targetMins = postureState === 'sitting' ? sitWindowMinutes : standWindowMinutes;
  const boutPct = Math.min(100, Math.round((boutMins / Math.max(5, targetMins)) * 100));
  const readyToSwitch = postureState === 'sitting' && boutMins >= Math.max(5, targetMins - 3);

  const confirmText = !isRunning
    ? 'Paused'
    : !cameraOn
      ? 'Cam off'
      : camBroken
        ? 'Cam paused'
        : camActivelyDetecting
          ? `Live · ${fps.toFixed(0)} FPS`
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
                  Check view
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

          {showHeadlineBlock && (
            <div>
              <h2 className="pip-headline">
                {camBroken
                  ? 'Detection paused'
                  : isGlowing
                    ? cleanName
                      ? `${cleanName}, hand near zone · ${dwellSec.toFixed(1)}s`
                      : `Hand near zone · ${dwellSec.toFixed(1)}s`
                    : !isRunning
                      ? 'Session paused'
                      : !cameraOn
                        ? 'Camera off'
                        : faceState === 'away'
                          ? 'Waiting until you return'
                          : restlessnessLevel === 'restless' && !inMeetingMode && !isSpeaking
                            ? 'A quick sigh could help.'
                            : 'Hands at ease.'}
              </h2>
              <div className="dwell-track" style={{ marginTop: 6 }}>
                <div className="dwell-fill" style={{ width: `${dwellPct}%` }} />
              </div>
            </div>
          )}

          {/* On-Demand Expandable Silhouette View + Camera Controls (closed by default) */}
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
                  className={`pip-sensor-chip ${cameraOn ? 'pip-sensor-chip--on' : ''}`}
                  onClick={onToggleCamera}
                >
                  <span className="pip-sensor-dot" aria-hidden="true" />
                  {cameraOn ? 'Cam on' : 'Cam off'}
                </button>
                {isRunning && cameraOn && availableCameras.length >= 2 && (
                  <button type="button" className="btn btn-ghost btn-xs" onClick={onRescanBestCamera}>
                    Rescan
                  </button>
                )}
                {isRunning && cameraOn && frameGeometry?.facePresent && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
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

          {compactMode && !cameraDrawerOpen && (
            <div className="pip-compact-stats tabular">
              <span>
                Calm <strong>{formatDuration(calmSeconds)}</strong>
              </span>
              <span className="pip-compact-dot" aria-hidden="true">
                ·
              </span>
              <span>
                Redirected <strong>{urgesRedirected}</strong>
              </span>
            </div>
          )}

          {!cameraDrawerOpen && workContext === 'desk' && sitStandGuidanceEnabled && (
            <div className="pip-posture-strip">
              <div className="pip-posture-head">
                <div className="segmented segmented--mini posture-segmented" role="group" aria-label="Desk position">
                  <button
                    type="button"
                    className={`segmented-btn ${postureState === 'sitting' ? 'segmented-btn--active segmented-btn--sit' : ''}`}
                    onClick={() => onTogglePosture('sitting')}
                  >
                    Sit
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn ${postureState === 'standing' ? 'segmented-btn--active segmented-btn--stand' : ''}`}
                    onClick={() => onTogglePosture('standing')}
                  >
                    Stand
                  </button>
                </div>
                <span className={readyToSwitch ? 'pip-posture-ready tabular' : 'pip-posture-calm tabular'}>
                  {postureState === 'standing'
                    ? `Standing · ${boutMins}m`
                    : readyToSwitch
                      ? `${boutMins}m · Stand soon`
                      : `Sitting · ${boutMins}m / ${targetMins}m`}
                </span>
              </div>

              {isRunning && pendingPosturePrompt ? (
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
              ) : (
                <div className="rhythm-bar-track rhythm-bar-track--visible">
                  <div
                    className={`rhythm-bar-fill ${readyToSwitch ? 'rhythm-bar-fill--warm' : ''}`}
                    style={{ width: `${boutMins === 0 ? 0 : Math.max(6, boutPct)}%` }}
                  />
                </div>
              )}
            </div>
          )}

          {!compactMode && !cameraDrawerOpen && (
            <div className="pip-metrics">
              <div>
                <span className="pip-metric-label">Calm</span>
                <span className="pip-metric-val tabular">{formatDuration(calmSeconds)}</span>
              </div>
              <div>
                <span className="pip-metric-label">Redirected</span>
                <span className="pip-metric-val tabular">{urgesRedirected}</span>
              </div>
            </div>
          )}

          {/* Unified Mini Control Dock (Camera-only: Camera + Silhouette · Desk/Away · Pause · Meeting · 60s Sigh) */}
          <div className="pip-control-dock" role="region" aria-label="Mini-window controls">
            <div className="pip-dock-row pip-dock-row--sensors">
              <button
                type="button"
                className={`pip-sensor-chip pip-sensor-chip--cam ${cameraOn ? 'pip-sensor-chip--on' : ''} ${cameraDrawerOpen ? 'pip-sensor-chip--open' : ''}`}
                aria-expanded={cameraDrawerOpen}
                title="Open live silhouette view & camera controls"
                onClick={toggleCameraDrawer}
              >
                <span className="pip-sensor-dot" aria-hidden="true" />
                <span className="pip-sensor-name">{shortCameraName}</span>
                <span className="pip-sensor-caret" aria-hidden="true">
                  {cameraDrawerOpen ? '▴' : '▾'}
                </span>
              </button>

              <button
                type="button"
                className={`pip-sensor-chip ${workContext === 'portable' ? 'pip-sensor-chip--warm' : ''}`}
                title={workContext === 'desk' ? 'Switch to Away mode' : 'Switch to At desk mode'}
                onClick={() => onUpdateWorkContext(workContext === 'desk' ? 'portable' : 'desk')}
              >
                <span>{workContext === 'desk' ? 'Desk' : 'Away'}</span>
              </button>
            </div>

            <div className="pip-controls pip-controls--triple">
              {isRunning ? (
                <button type="button" className="btn btn-subtle btn-xs pip-action-btn" onClick={onStop}>
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-xs pip-action-btn"
                  disabled={isBusy}
                  onClick={onStart}
                >
                  Begin
                </button>
              )}
              {isRunning && isSpeaking && !inMeetingMode ? (
                <button
                  type="button"
                  className="btn btn-xs pip-action-btn btn-subtle"
                  title="Auto-detected speaking — click if you're not talking"
                  onClick={onClearSpeaking}
                >
                  Speaking ✕
                </button>
              ) : (
                <button
                  type="button"
                  className={`btn btn-xs pip-action-btn ${inMeetingMode ? 'btn-subtle' : 'btn-ghost'}`}
                  aria-pressed={inMeetingMode}
                  onClick={onToggleMeetingMode}
                >
                  {inMeetingMode ? 'In meeting' : 'Meeting'}
                </button>
              )}
              <button
                type="button"
                className={`btn btn-xs pip-action-btn ${
                  restlessnessLevel === 'restless' && !inMeetingMode && !isSpeaking
                    ? 'btn-primary'
                    : 'btn-ghost'
                }`}
                onClick={() => setPacerOpen(true)}
              >
                60s Sigh
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
