import { useEffect, useRef } from 'react';
import type { CameraAngleWarning, FrameGeometry, Point2D } from '../types';

interface CameraAngleMiniPreviewProps {
  frameGeometry: FrameGeometry | null;
  warningReason?: CameraAngleWarning['reason'] | null;
  compact?: boolean;
  isRunning?: boolean;
  cameraOn?: boolean;
  fps?: number;
  handsCount?: number;
  onAcknowledgeCameraAngle?: () => void;
}

function drawMirroredPoly(
  ctx: CanvasRenderingContext2D,
  pts: Point2D[],
  w: number,
  h: number,
  closed = true
) {
  if (pts.length < 2) return;
  ctx.beginPath();
  for (let i = 0; i < pts.length; i++) {
    const x = (1 - pts[i].x) * w;
    const y = pts[i].y * h;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  if (closed) ctx.closePath();
}

export function CameraAngleMiniPreview({
  frameGeometry,
  warningReason = null,
  compact = false,
  isRunning = true,
  cameraOn = true,
  fps = 0,
  handsCount = 0,
  onAcknowledgeCameraAngle,
}: CameraAngleMiniPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const liveAligned = Boolean(
    isRunning &&
      cameraOn &&
      frameGeometry &&
      frameGeometry.facePresent &&
      !frameGeometry.faceEdgeClipped &&
      !frameGeometry.sideAngle &&
      !frameGeometry.topDownAngle
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const rootEl = canvas.ownerDocument?.documentElement ?? document.documentElement;
    const styles = getComputedStyle(rootEl);
    const bg = styles.getPropertyValue('--surface-canvas').trim() || '#F4F1EA';
    const inkMuted = styles.getPropertyValue('--ink-muted').trim() || '#8A867E';
    const accent = styles.getPropertyValue('--accent').trim() || '#C96442';
    const sage = styles.getPropertyValue('--sage').trim() || '#5A7D65';

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Clean outline-only editorial canvas (never shows raw face video)
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Subtle calibration center guide oval + center ticks
    ctx.save();
    ctx.strokeStyle = liveAligned ? sage : inkMuted;
    ctx.globalAlpha = liveAligned ? 0.36 : 0.22;
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.ellipse(w / 2, h * 0.46, w * 0.17, h * 0.28, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Subtle vertical center reference ticks (top & bottom)
    ctx.setLineDash([]);
    ctx.globalAlpha = liveAligned ? 0.32 : 0.16;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(w / 2, 12);
    ctx.lineTo(w / 2, 24);
    ctx.moveTo(w / 2, h - 24);
    ctx.lineTo(w / 2, h - 12);
    ctx.stroke();
    ctx.restore();

    if (!isRunning || !cameraOn || !frameGeometry || !frameGeometry.facePresent) {
      // Gentle placeholder wireframe when paused or face is momentarily away
      ctx.save();
      ctx.strokeStyle = inkMuted;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(w / 2, h * 0.45, 58, 72, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.42;
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(w / 2 - 22, h * 0.45 - 12, 16, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(w / 2 + 22, h * 0.45 - 12, 16, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
      ctx.restore();
      return;
    }

    const mapPoint = (p: Point2D): Point2D => ({
      x: (1 - p.x) * w,
      y: p.y * h,
    });

    // Shoulder posture line
    const { leftShoulder, rightShoulder } = frameGeometry.upperBody;
    if (leftShoulder && rightShoulder) {
      const l = mapPoint(leftShoulder);
      const r = mapPoint(rightShoulder);
      ctx.save();
      ctx.strokeStyle = sage;
      ctx.globalAlpha = 0.52;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(l.x, l.y);
      ctx.lineTo(r.x, r.y);
      ctx.stroke();

      ctx.fillStyle = sage;
      ctx.globalAlpha = 0.8;
      for (const pt of [l, r]) {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Face oval outline
    ctx.save();
    drawMirroredPoly(ctx, frameGeometry.faceOval, w, h, true);
    ctx.strokeStyle = liveAligned ? sage : accent;
    ctx.globalAlpha = frameGeometry.usingOcclusionCache ? 0.3 : 0.65;
    ctx.lineWidth = 2.25;
    if (frameGeometry.usingOcclusionCache) ctx.setLineDash([5, 5]);
    ctx.stroke();
    ctx.restore();

    // Eye outlines
    ctx.save();
    ctx.strokeStyle = inkMuted;
    ctx.globalAlpha = 0.44;
    ctx.lineWidth = 1.75;
    drawMirroredPoly(ctx, frameGeometry.leftEye, w, h, true);
    ctx.stroke();
    drawMirroredPoly(ctx, frameGeometry.rightEye, w, h, true);
    ctx.stroke();
    ctx.restore();

    // Active eyebrow / brow zones
    for (const zone of frameGeometry.activeZones) {
      if (zone.points.length < 2) continue;
      const haloPx = zone.radius * h;
      ctx.save();
      drawMirroredPoly(ctx, zone.points, w, h, zone.closed);
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.lineWidth = Math.max(12, haloPx * 2);
      ctx.strokeStyle = frameGeometry.handInZone ? accent : sage;
      ctx.globalAlpha = frameGeometry.handInZone ? 0.28 : 0.16;
      ctx.stroke();

      ctx.lineWidth = 2.5;
      ctx.globalAlpha = frameGeometry.handInZone ? 0.94 : 0.74;
      ctx.stroke();
      ctx.restore();
    }

    // Fingertip dots
    for (const tip of frameGeometry.fingertips) {
      const fx = (1 - tip.x) * w;
      const fy = tip.y * h;
      ctx.save();
      ctx.fillStyle = tip.inZone ? accent : inkMuted;
      ctx.globalAlpha = tip.inZone ? 0.95 : 0.7;
      ctx.beginPath();
      ctx.arc(fx, fy, tip.inZone ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }, [cameraOn, frameGeometry, isRunning, liveAligned]);

  const statusText = !isRunning
    ? 'Start your session to preview live outline tracking'
    : !cameraOn
      ? 'Camera is turned off'
      : !frameGeometry || !frameGeometry.facePresent
        ? 'Move into view to see your outline'
        : frameGeometry.handInZone
          ? 'Hand detected inside watched zone'
          : liveAligned
            ? 'Centered · tracking cleanly'
            : warningReason === 'edge' || frameGeometry.faceEdgeClipped
              ? 'Near the edge — shift slightly toward center'
              : warningReason === 'top-down' || frameGeometry.topDownAngle
                ? 'Angled slightly from above — still tracking'
                : 'Slightly off-center — angle straighter if needed';

  const badgeLabel = !isRunning
    ? 'Paused'
    : !cameraOn
      ? 'Camera off'
      : !frameGeometry || !frameGeometry.facePresent
        ? 'Waiting for face'
        : frameGeometry.handInZone
          ? 'Hand in zone'
          : liveAligned
            ? 'Aligned'
            : 'Live outline';

  const liveReadout =
    isRunning && cameraOn
      ? `${fps > 0 ? `${fps.toFixed(0)} FPS` : 'Live'} · ${handsCount} ${handsCount === 1 ? 'hand' : 'hands'}`
      : 'Outline only';

  if (compact) {
    return (
      <div
        className="angle-mini-preview angle-mini-preview--compact"
        onClick={(e) => e.stopPropagation()}
        role="region"
        aria-label="Live silhouette tracking view"
      >
        <div className="angle-mini-canvas-wrap angle-mini-canvas-wrap--compact">
          <canvas
            ref={canvasRef}
            width={520}
            height={300}
            className="angle-mini-canvas"
          />
          <span
            className={`angle-mini-badge ${
              liveAligned
                ? 'angle-mini-badge--ok'
                : !isRunning || !cameraOn
                  ? 'angle-mini-badge--muted'
                  : 'angle-mini-badge--warn'
            }`}
          >
            {badgeLabel}
          </span>
          <span className="angle-mini-readout tabular">{liveReadout}</span>
        </div>
        <p className="angle-mini-compact-status">{statusText}</p>
      </div>
    );
  }

  return (
    <div
      className="angle-mini-preview"
      onClick={(e) => e.stopPropagation()}
      role="region"
      aria-label="Live silhouette alignment view"
    >
      <div className="angle-mini-canvas-wrap">
        <canvas
          ref={canvasRef}
          width={520}
          height={340}
          className="angle-mini-canvas"
        />
        <span
          className={`angle-mini-badge ${
            liveAligned
              ? 'angle-mini-badge--ok'
              : !isRunning || !cameraOn
                ? 'angle-mini-badge--muted'
                : 'angle-mini-badge--warn'
          }`}
        >
          {badgeLabel}
        </span>
        <span className="angle-mini-readout tabular">{liveReadout}</span>
      </div>
      <div className="angle-mini-meta">
        <p className="angle-mini-status">{statusText}</p>
        <p className="angle-mini-hint">
          Abstract outline only — no raw video shown. Raise a hand near your brow to test live
          detection{onAcknowledgeCameraAngle ? ', or save this as your normal desk view.' : '.'}
        </p>
      </div>
    </div>
  );
}
