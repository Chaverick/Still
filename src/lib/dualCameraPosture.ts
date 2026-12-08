export interface PersonMaskHint {
  headCenter: { x: number; y: number } | null;
  eyeSpan: number;
  leftShoulder?: { x: number; y: number } | null;
  rightShoulder?: { x: number; y: number } | null;
}

export interface SecondaryCameraSample {
  edgeHash: number[];
  upperMassY: number; // 0..1 vertical center-of-contrast for upper torso / head shift
}

/**
 * Number of vertical bands sampled on each room edge strip (left & right).
 * 12 bands on a 32x24 frame gives ~8.3% height resolution per band — crisp enough to capture
 * ceiling lines, doorframes, shelves, windows, and chair backrests shifting when a standing desk rises.
 */
export const BG_VERTICAL_BANDS = 12;
export const BG_TOP_BANDS = 8;
/** Total signature length: left (12 lum + 12 grad) + right (12 lum + 12 grad) + top (8 lum + 8 grad) = 64 */
export const BG_SIGNATURE_LEN = BG_VERTICAL_BANDS * 4 + BG_TOP_BANDS * 2;

function normalizeVector(vals: number[]): number[] {
  let mean = 0;
  for (let i = 0; i < vals.length; i++) mean += vals[i];
  mean /= Math.max(1, vals.length);

  let varSum = 0;
  for (let i = 0; i < vals.length; i++) {
    const d = vals[i] - mean;
    varSum += d * d;
  }
  const std = Math.max(0.035, Math.sqrt(varSum / Math.max(1, vals.length)));
  return vals.map((v) => Math.round(((v - mean) / std) * 100) / 100);
}

/**
 * Computes a lighting-resistant, person-masked 64-number background signature from a 32x24 frame.
 * Masks out the user's head/shoulders/torso so leaning or changing clothes doesn't pollute
 * the room fingerprint, while preserving crisp vertical wall/horizon structure for standing desks.
 */
export function computeLightingResistantEdgeHash(
  source: HTMLVideoElement | ImageBitmap,
  scratchCanvas: HTMLCanvasElement,
  personMask?: PersonMaskHint
): SecondaryCameraSample | null {
  const isVideo = typeof HTMLVideoElement !== 'undefined' && source instanceof HTMLVideoElement;
  const w = isVideo ? source.videoWidth : source.width;
  const h = isVideo ? source.videoHeight : source.height;
  if ((isVideo && source.readyState < 2) || w === 0 || h === 0) {
    return null;
  }

  try {
    const W = 32;
    const H = 24;
    if (scratchCanvas.width !== W || scratchCanvas.height !== H) {
      scratchCanvas.width = W;
      scratchCanvas.height = H;
    }
    const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;

    ctx.drawImage(source, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;

    const lum = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      const p = i * 4;
      lum[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) / 255;
    }

    // Person bounding box in normalized 0..1 coordinates (excluded from background strips)
    let maskMinX = 0.28;
    let maskMaxX = 0.72;
    let maskMinY = 0.18;
    if (personMask?.headCenter) {
      const halfHead = Math.max(0.14, personMask.eyeSpan * 1.35);
      maskMinX = Math.max(0.12, personMask.headCenter.x - halfHead);
      maskMaxX = Math.min(0.88, personMask.headCenter.x + halfHead);
      maskMinY = Math.max(0.08, personMask.headCenter.y - Math.max(0.12, personMask.eyeSpan * 1.1));
      if (personMask.leftShoulder && personMask.rightShoulder) {
        const sMin = Math.min(personMask.leftShoulder.x, personMask.rightShoulder.x) - 0.06;
        const sMax = Math.max(personMask.leftShoulder.x, personMask.rightShoulder.x) + 0.06;
        maskMinX = Math.max(0.1, Math.min(maskMinX, sMin));
        maskMaxX = Math.min(0.9, Math.max(maskMaxX, sMax));
      }
    }

    const isPersonPixel = (nx: number, ny: number): boolean =>
      nx >= maskMinX && nx <= maskMaxX && ny >= maskMinY;

    // 1. Left & right vertical room strips (12 bands each, x in [0..28%] and [72..100%])
    const leftLum = new Array<number>(BG_VERTICAL_BANDS).fill(0);
    const rightLum = new Array<number>(BG_VERTICAL_BANDS).fill(0);
    const stripCols = 9; // ~28% width on each side

    for (let b = 0; b < BG_VERTICAL_BANDS; b++) {
      const y0 = b * 2;
      const y1 = y0 + 2;

      let lSum = 0;
      let lCnt = 0;
      let rSum = 0;
      let rCnt = 0;

      for (let y = y0; y < y1; y++) {
        const ny = (y + 0.5) / H;
        for (let x = 0; x < stripCols; x++) {
          const nx = (x + 0.5) / W;
          if (!isPersonPixel(nx, ny)) {
            lSum += lum[y * W + x];
            lCnt += 1;
          }
        }
        for (let x = W - stripCols; x < W; x++) {
          const nx = (x + 0.5) / W;
          if (!isPersonPixel(nx, ny)) {
            rSum += lum[y * W + x];
            rCnt += 1;
          }
        }
      }

      // Fallback to outermost 3 columns if person leans very close to one side
      if (lCnt === 0) {
        for (let y = y0; y < y1; y++) {
          for (let x = 0; x < 3; x++) {
            lSum += lum[y * W + x];
            lCnt += 1;
          }
        }
      }
      if (rCnt === 0) {
        for (let y = y0; y < y1; y++) {
          for (let x = W - 3; x < W; x++) {
            rSum += lum[y * W + x];
            rCnt += 1;
          }
        }
      }

      leftLum[b] = lSum / Math.max(1, lCnt);
      rightLum[b] = rSum / Math.max(1, rCnt);
    }

    const leftGrad = leftLum.map((v, i) => (i + 1 < leftLum.length ? leftLum[i + 1] - v : 0));
    const rightGrad = rightLum.map((v, i) => (i + 1 < rightLum.length ? rightLum[i + 1] - v : 0));

    // 2. Top ceiling/horizon strip (8 horizontal bands across top 5 rows, ~21% height)
    const topLum = new Array<number>(BG_TOP_BANDS).fill(0);
    const topGrad = new Array<number>(BG_TOP_BANDS).fill(0);
    const bandW = W / BG_TOP_BANDS; // 4 cols per band
    for (let b = 0; b < BG_TOP_BANDS; b++) {
      const x0 = Math.floor(b * bandW);
      const x1 = Math.floor((b + 1) * bandW);
      let sTop = 0;
      let sBot = 0;
      let cTop = 0;
      let cBot = 0;
      for (let y = 0; y < 5; y++) {
        for (let x = x0; x < x1; x++) {
          const val = lum[y * W + x];
          if (y < 2) {
            sTop += val;
            cTop += 1;
          } else {
            sBot += val;
            cBot += 1;
          }
        }
      }
      const mTop = sTop / Math.max(1, cTop);
      const mBot = sBot / Math.max(1, cBot);
      topLum[b] = (mTop + mBot) * 0.5;
      topGrad[b] = mBot - mTop;
    }

    // Per-region z-normalization makes each strip resistant to global daylight/lamp changes
    const edgeHash = [
      ...normalizeVector(leftLum),
      ...normalizeVector(leftGrad),
      ...normalizeVector(rightLum),
      ...normalizeVector(rightGrad),
      ...normalizeVector(topLum),
      ...normalizeVector(topGrad),
    ];

    // 3. Vertical center-of-contrast in center region (useful backup signal on side cameras)
    let weightedY = 0;
    let totalEnergy = 0;
    for (let y = 2; y < H - 2; y++) {
      for (let x = 7; x < W - 7; x++) {
        const idx = y * W + x;
        const gx = Math.abs(lum[idx + 1] - lum[idx - 1]);
        const gy = Math.abs(lum[idx + W] - lum[idx - W]);
        const e = gx + gy;
        weightedY += (y / (H - 1)) * e;
        totalEnergy += e;
      }
    }
    const upperMassY = totalEnergy > 0.01 ? weightedY / totalEnergy : 0.5;

    return {
      edgeHash,
      upperMassY: Math.round(upperMassY * 1000) / 1000,
    };
  } catch {
    return null;
  }
}

/**
 * Normalized L1 + cosine distance between two 64-element background signatures.
 * Returns ~0 for identical backgrounds, ~0.12..0.24 for minor lighting shifts,
 * and >= 0.45 for a genuine standing-desk height change.
 */
export function bgSignatureDistance(a: number[] | null | undefined, b: number[] | null | undefined): number {
  if (!a || !b || a.length !== BG_SIGNATURE_LEN || b.length !== BG_SIGNATURE_LEN) {
    return 1;
  }
  let l1 = 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < BG_SIGNATURE_LEN; i++) {
    const va = a[i];
    const vb = b[i];
    l1 += Math.abs(va - vb);
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const l1Dist = l1 / (BG_SIGNATURE_LEN * 2.2);
  const cosSim = normA > 0.01 && normB > 0.01 ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
  const cosDist = (1 - cosSim) * 0.5; // 0..1
  return l1Dist * 0.55 + cosDist * 0.45;
}

/**
 * Estimates coherent vertical shift (in bands, where 1 band ≈ 8.3% of frame height) between
 * an older background signature and the live signature on the left & right unmasked room strips.
 *
 * Positive shift (+1..+4): background moved DOWN in frame -> standing desk ROSE (Standing!)
 * Negative shift (-1..-4): background moved UP in frame -> standing desk LOWERED (Sitting!)
 */
export function estimateVerticalBgShift(
  prev: number[] | null | undefined,
  cur: number[] | null | undefined
): { shiftBands: number; confidence: number } {
  if (!prev || !cur || prev.length !== BG_SIGNATURE_LEN || cur.length !== BG_SIGNATURE_LEN) {
    return { shiftBands: 0, confidence: 0 };
  }

  const N = BG_VERTICAL_BANDS;
  // Extract left lum (0..11), left grad (12..23), right lum (24..35), right grad (36..47)
  const channels: Array<[number, number]> = [
    [0, 0.5],
    [N, 0.5],
    [N * 2, 0.5],
    [N * 3, 0.5],
  ];

  const corrAtShift = (shift: number): number => {
    let totalCorr = 0;
    let totalW = 0;
    for (const [offset, weight] of channels) {
      let dot = 0;
      let na = 0;
      let nb = 0;
      let count = 0;
      for (let i = 0; i < N; i++) {
        const j = i + shift; // if background dropped DOWN by +shift, prev[i] matches cur[i + shift]
        if (j < 0 || j >= N) continue;
        const va = prev[offset + i];
        const vb = cur[offset + j];
        dot += va * vb;
        na += va * va;
        nb += vb * vb;
        count += 1;
      }
      if (count >= 6 && na > 0.1 && nb > 0.1) {
        totalCorr += (dot / (Math.sqrt(na) * Math.sqrt(nb))) * weight;
        totalW += weight;
      }
    }
    return totalW > 0 ? totalCorr / totalW : 0;
  };

  const zeroCorr = corrAtShift(0);
  let bestShift = 0;
  let bestCorr = zeroCorr;
  for (let s = -4; s <= 4; s++) {
    if (s === 0) continue;
    const c = corrAtShift(s);
    if (c > bestCorr) {
      bestCorr = c;
      bestShift = s;
    }
  }

  // Require both a strong shifted correlation AND a clear improvement over shift=0
  const improvement = bestCorr - zeroCorr;
  const confidence = bestShift !== 0 && bestCorr >= 0.62 && improvement >= 0.14 ? Math.min(1, bestCorr) : 0;
  return { shiftBands: confidence > 0 ? bestShift : 0, confidence };
}

/**
 * Lightweight secondary-camera monitor (320x240 @ ~2 FPS) that runs alongside the primary desk camera
 * so Sit vs. Stand detection can cross-check BOTH views (e.g. Logitech + MacBook).
 */
export class DualCameraMonitor {
  private stream: MediaStream | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private lastSampleMs = 0;
  private lastSample: SecondaryCameraSample | null = null;
  private activeLabel = '';

  get isActive(): boolean {
    const track = this.stream?.getVideoTracks()[0];
    return Boolean(track && track.readyState === 'live');
  }

  get label(): string {
    return this.activeLabel;
  }

  async start(deviceId: string, label: string, videoEl: HTMLVideoElement): Promise<boolean> {
    this.stop();
    if (!deviceId || !navigator.mediaDevices?.getUserMedia) return false;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: { exact: deviceId },
          width: { ideal: 320, max: 640 },
          height: { ideal: 240, max: 480 },
          frameRate: { ideal: 2, max: 5 },
        },
        audio: false,
      });

      this.stream = stream;
      this.videoEl = videoEl;
      this.activeLabel = stream.getVideoTracks()[0]?.label || label || 'Second camera';
      videoEl.srcObject = stream;
      videoEl.muted = true;
      videoEl.playsInline = true;
      await videoEl.play().catch(() => {});

      const track = stream.getVideoTracks()[0];
      if (track) {
        track.onended = () => {
          this.activeLabel = '';
        };
      }
      return true;
    } catch {
      this.stop();
      return false;
    }
  }

  sample(nowMs: number): SecondaryCameraSample | null {
    if (!this.isActive || !this.videoEl) return null;
    if (nowMs - this.lastSampleMs < 1400 && this.lastSample) {
      return this.lastSample;
    }
    this.lastSampleMs = nowMs;

    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = 32;
      this.canvas.height = 24;
    }
    const next = computeLightingResistantEdgeHash(this.videoEl, this.canvas);
    if (next) {
      this.lastSample = next;
    }
    return this.lastSample;
  }

  stop(): void {
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
      this.videoEl = null;
    }
    this.lastSample = null;
    this.activeLabel = '';
  }
}
