#!/usr/bin/env python3
"""
Builds a crisp 33.5-second synthetic webcam MP4 from the 4 reference-matched
portrait keyframes in tests/e2e/fixtures/.

Timeline (33.5s @ 15 fps):
  0.0s -  4.5s : Calm & quiet at desk (not speaking, hands down)
  4.5s - 12.0s : Hand moves to eyebrow and dwells -> Stage 1 amber glow & Stage 2 Pause alert
 12.0s - 14.5s : Hand lowers back to calm -> Pause alert clears & Urges redirected increments
 14.5s - 19.0s : Hand rests lightly on chin -> silent Face Touch counter increments (zero eyebrow alarm)
 19.0s - 26.5s : Starts talking (oscillating open/closed mouth) -> 'Speaking' badge ON & restlessness paused
 26.5s - 33.5s : Stops talking -> 'Speaking' badge clears & restlessness resumes Settled
"""

import math
import subprocess
import sys
from pathlib import Path
from PIL import Image, ImageChops

ROOT = Path(__file__).resolve().parent
FIXTURES = ROOT / "fixtures"
OUT = ROOT / "output"
OUT.mkdir(parents=True, exist_ok=True)

FPS = 15
DURATION_SEC = 36.0
TOTAL_FRAMES = int(FPS * DURATION_SEC)

W_HD, H_HD = 720, 540


def load_keyframe(name: str, size: tuple[int, int]) -> Image.Image:
    img = Image.open(FIXTURES / name).convert("RGB")
    return img.resize(size, Image.Resampling.LANCZOS)


def smoothstep(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)


def subtle_breathe(img: Image.Image, t: float, amp_px: float = 1.2) -> Image.Image:
    dy = int(round(math.sin(t * 1.4) * amp_px))
    if dy == 0:
        return img
    return ImageChops.offset(img, 0, dy)


def blend_for_time(t: float, imgs: dict[str, Image.Image]) -> Image.Image:
    calm = imgs["calm"]
    eyebrow = imgs["eyebrow"]
    chin = imgs["chin"]
    talking = imgs["talking"]

    # 1. Calm baseline (0.0 -> 4.5s)
    if t < 4.5:
        return subtle_breathe(calm, t, 1.0)

    # 2. Eyebrow touch (4.5 -> 12.0s)
    if t < 4.85:
        return Image.blend(calm, eyebrow, smoothstep((t - 4.5) / 0.35))
    if t < 11.55:
        return subtle_breathe(eyebrow, t, 0.8)
    if t < 12.0:
        return Image.blend(eyebrow, calm, smoothstep((t - 11.55) / 0.45))

    # 3. Calm recovery (12.0 -> 14.5s)
    if t < 14.5:
        return subtle_breathe(calm, t, 1.0)

    # 4. Silent chin face-touch (14.5 -> 19.0s)
    if t < 14.85:
        return Image.blend(calm, chin, smoothstep((t - 14.5) / 0.35))
    if t < 18.6:
        return subtle_breathe(chin, t, 0.8)
    if t < 19.0:
        return Image.blend(chin, calm, smoothstep((t - 18.6) / 0.4))

    # 5. Talking / speaking oscillation (19.0 -> 26.5s)
    # 0.80s syllable cycles holding clear open & closed mouth states so 2-4 FPS MediaPipe registers crisp transitions
    if t < 26.5:
        local = t - 19.0
        phase = (local % 0.80) / 0.80
        if phase < 0.12:
            a = smoothstep(phase / 0.12)
        elif phase < 0.50:
            a = 1.0
        elif phase < 0.62:
            a = 1.0 - smoothstep((phase - 0.50) / 0.12)
        else:
            a = 0.0
        if a <= 0.01:
            return calm
        if a >= 0.99:
            return talking
        return Image.blend(calm, talking, a)

    # 6. Stops speaking -> settles back to calm (26.5 -> 33.5s)
    return subtle_breathe(calm, t, 1.0)


def main() -> int:
    imgs_hd = {
        "calm": load_keyframe("calm.jpg", (W_HD, H_HD)),
        "eyebrow": load_keyframe("eyebrow.jpg", (W_HD, H_HD)),
        "chin": load_keyframe("chin.jpg", (W_HD, H_HD)),
        "talking": load_keyframe("talking.jpg", (W_HD, H_HD)),
    }

    hd_mp4 = OUT / "synthetic_webcam_hd.mp4"
    # Remove any old huge .y4m file if present
    old_y4m = OUT / "synthetic_webcam.y4m"
    if old_y4m.exists():
        old_y4m.unlink()

    print(f"Rendering {TOTAL_FRAMES} frames ({DURATION_SEC}s @ {FPS}fps)...")
    ffmpeg_hd = subprocess.Popen(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-f",
            "rawvideo",
            "-vcodec",
            "rawvideo",
            "-pix_fmt",
            "rgb24",
            "-s",
            f"{W_HD}x{H_HD}",
            "-r",
            str(FPS),
            "-i",
            "-",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "18",
            "-preset",
            "fast",
            "-movflags",
            "+faststart",
            str(hd_mp4),
        ],
        stdin=subprocess.PIPE,
    )

    assert ffmpeg_hd.stdin is not None
    for idx in range(TOTAL_FRAMES):
        t = idx / FPS
        frame = blend_for_time(t, imgs_hd)
        ffmpeg_hd.stdin.write(frame.tobytes())
    ffmpeg_hd.stdin.close()
    rc = ffmpeg_hd.wait()
    if rc != 0:
        print(f"ffmpeg HD render failed with exit code {rc}", file=sys.stderr)
        return rc

    print(f"Created {hd_mp4} ({hd_mp4.stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
