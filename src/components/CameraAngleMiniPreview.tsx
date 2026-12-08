import { useEffect, useRef } from 'react';
import type { CameraAngleWarning, FrameGeometry, Point2D } from '../types';

interface CameraAngleMiniPreviewProps {
  frameGeometry: FrameGeometry | null;
  warningReason: CameraAngleWarning['reason'];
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
  warningReason,
}: CameraAngleMiniPreviewProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const liveAligned = Boolean(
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

    const styles = getComputedStyle(document.documentElement);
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

    if (!frameGeometry || !frameGeometry.facePresent) {
      // Gentle placeholder wireframe when face is momentarily away
      ctx.save();
      ctx.strokeStyle = inkMuted;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.ellipse(w / 2, h * 0.45, 58, 72, 0, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.45;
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
    ctx.globalAlpha = frameGeometry.usingOcclusionCache ? 0.3 : 0.62;
    ctx.lineWidth = 2.25;
    if (frameGeometry.usingOcclusionCache) ctx.setLineDash([5, 5]);
    ctx.stroke();
    ctx.restore();

    // Eye outlines
    ctx.save();
    ctx.strokeStyle = inkMuted;
    ctx.globalAlpha = 0.42;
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
      ctx.globalAlpha = frameGeometry.handInZone ? 0.25 : 0.16;
      ctx.stroke();

      ctx.lineWidth = 2.5;
      ctx.globalAlpha = frameGeometry.handInZone ? 0.92 : 0.72;
      ctx.stroke();
      ctx.restore();
    }

    // Fingertip dots
    for (const tip of frameGeometry.fingertips) {
      const fx = (1 - tip.x) * w;
      const fy = tip.y * h;
      ctx.save();
      ctx.fillStyle = tip.inZone ? accent : inkMuted;
      ctx.globalAlpha = tip.inZone ? 0.95 : 0.65;
      ctx.beginPath();
      ctx.arc(fx, fy, tip.inZone ? 6 : 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }, [frameGeometry, liveAligned]);

  const statusText = !frameGeometry || !frameGeometry.facePresent
    ? 'Move into view to see your outline'
    : liveAligned
      ? 'Centered · angle looks great'
      : warningReason === 'edge' || frameGeometry.faceEdgeClipped
        ? 'Outline is near the edge — shift slightly toward center'
        : warningReason === 'top-down' || frameGeometry.topDownAngle
          ? 'Camera is angled from above — tilt slightly lower if you can'
          : 'Outline looks turned off to the side — angle slightly straighter';

  return (
    <div
      className="angle-mini-preview"
      onClick={(e) => e.stopPropagation()}
      role="region"
      aria-label="Live outline alignment view"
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
            liveAligned ? 'angle-mini-badge--ok' : 'angle-mini-badge--warn'
          }`}
        >
          {liveAligned ? 'Aligned' : 'Live outline'}
        </span>
      </div>
      <div className="angle-mini-meta">
        <p className="angle-mini-status">{statusText}</p>
        <p className="angle-mini-hint">
          Abstract outline only — no camera video shown. Center inside the dashed guide, or tap{' '}
          <strong>My camera is fine</strong> to keep this desk view.
        </p>
      </div>
    </div>
  );
}
