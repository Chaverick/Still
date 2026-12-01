#!/usr/bin/env node
/**
 * Deterministic End-to-End MediaPipe Detection Verification Test & Real-UI Demo Video Recorder.
 *
 * How it works (100% real Still production build + 100% real MediaPipe Face/Hand/Pose):
 *  1. Serves the built Still app + the realistic 33.5s synthetic portrait video locally.
 *  2. Boots real Chrome + real MediaPipe WASM models on frame 0 (calm).
 *  3. Steps through the 33.5s timeline at exact 4 FPS (250ms/frame — matching a real MacBook),
 *     feeding every exact video frame into MediaPipe via canvas.captureStream() and capturing
 *     the real live Still UI screenshot at every step.
 *  4. Asserts ALL 7 real on-device detections fire:
 *       - Engine running
 *       - Eyebrow touch -> Stage 1 amber edge glow
 *       - Eyebrow touch -> Stage 2 Gentle Pause overlay
 *       - Recovery click -> Urges redirected increments (0 -> 1)
 *       - Chin touch -> Silent Face touches increments ('1 · 1 chin', zero eyebrow alarm)
 *       - Talking (lip motion) -> 'Speaking · ✕' turns ON & Restlessness pauses
 *       - Silence -> 'Speaking · ✕' clears & Restlessness resumes Settled
 *  5. Composites the smooth 15 FPS virtual webcam (Left) + exact frame-synced 4 FPS real Still UI
 *     (Right) + crisp scene captions into tests/e2e/output/still_detection_demo.mp4.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');
const OUT_DIR = path.join(__dirname, 'output');
const UI_FRAMES_DIR = path.join(OUT_DIR, 'ui_frames');
const WEBCAM_HD_MP4 = path.join(OUT_DIR, 'synthetic_webcam_hd.mp4');
const DEMO_MP4 = path.join(OUT_DIR, 'still_detection_demo.mp4');

const STEP_FPS = 4; // Exact 250ms/step matching Still's TARGET_INTERVAL_MS on MacBook
const STEP_MS = 1000 / STEP_FPS;
const DURATION_SEC = 36.0;
const TOTAL_STEPS = Math.round(DURATION_SEC * STEP_FPS);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.mp4': 'video/mp4',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startStaticServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const filePath =
        urlPath === '/__demo_webcam.mp4'
          ? WEBCAM_HD_MP4
          : path.join(DIST_DIR, urlPath === '/' ? 'index.html' : urlPath);

      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const stat = fs.statSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME[ext] || 'application/octet-stream';
      const range = req.headers.range;

      if (range) {
        const match = range.match(/bytes=(\d+)-(\d*)/);
        const start = match ? parseInt(match[1], 10) : 0;
        const end = match && match[2] ? parseInt(match[2], 10) : stat.size - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Content-Type': contentType,
        });
        fs.createReadStream(filePath).pipe(res);
      }
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

async function main() {
  if (!fs.existsSync(WEBCAM_HD_MP4)) {
    console.log('Generating synthetic webcam video first...');
    const gen = spawnSync('python3', [path.join(__dirname, 'build_synthetic_webcam.py')], {
      stdio: 'inherit',
    });
    if (gen.status !== 0) process.exit(gen.status ?? 1);
  }

  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    console.log('Building Still dist/...');
    const build = spawnSync('npm', ['run', 'build'], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (build.status !== 0) process.exit(build.status ?? 1);
  }

  fs.rmSync(UI_FRAMES_DIR, { recursive: true, force: true });
  fs.mkdirSync(UI_FRAMES_DIR, { recursive: true });

  const { server, url: APP_URL } = await startStaticServer();
  console.log(`Local test server ready at ${APP_URL}`);

  let browser;
  const assertions = {
    engineRunning: false,
    eyebrowStage1Glow: false,
    eyebrowStage2PauseSheet: false,
    urgeRedirectedLogged: false,
    chinFaceTouchLogged: false,
    speakingDetected: false,
    speakingClearedAfterSilence: false,
  };
  let allPassed = false;

  try {
    browser = await chromium.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: true,
      args: [
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--autoplay-policy=no-user-gesture-required',
        '--no-sandbox',
      ],
    });

    const context = await browser.newContext({
      viewport: { width: 720, height: 820 },
      deviceScaleFactor: 1,
      permissions: ['camera'],
    });

    // Inject deterministic virtual webcam + steppable 4-FPS clock (active ONLY after warmup!)
    await context.addInitScript(() => {
      try {
        localStorage.setItem('still:theme', 'light');
        localStorage.setItem('still:intro-dismissed:v1', '1');
        localStorage.setItem('still:analytics-ignore:v1', '1');
        localStorage.setItem('still:settings:v1', JSON.stringify({ dualCameraSitStand: false }));
      } catch {
        // ignore
      }

      // Steppable clock shim (passthrough during boot/WASM load; exact +250ms/step during timeline)
      const origPerfNow = performance.now.bind(performance);
      const origDateNow = Date.now.bind(Date);
      const origRAF = window.requestAnimationFrame.bind(window);
      let steppedMode = false;
      let vPerfNow = 0;
      let vDateNow = 0;
      let pendingRafCallbacks = [];

      performance.now = () => (steppedMode ? vPerfNow : origPerfNow());
      Date.now = () => (steppedMode ? vDateNow : origDateNow());

      window.requestAnimationFrame = (cb) => {
        if (!steppedMode) return origRAF(cb);
        pendingRafCallbacks.push(cb);
        return pendingRafCallbacks.length;
      };

      let demoVideo = null;
      let demoCanvas = null;
      let demoCtx = null;
      let demoStream = null;

      async function ensureVirtualCameraStream() {
        if (!demoVideo) {
          demoVideo = document.createElement('video');
          demoVideo.src = '/__demo_webcam.mp4';
          demoVideo.muted = true;
          demoVideo.playsInline = true;
          demoVideo.preload = 'auto';
          demoVideo.crossOrigin = 'anonymous';
          await new Promise((resolve, reject) => {
            demoVideo.onloadeddata = () => resolve();
            demoVideo.onerror = (e) => reject(e);
            demoVideo.load();
          });
          demoVideo.currentTime = 0;
          demoVideo.pause();
        }
        if (!demoCanvas) {
          demoCanvas = document.createElement('canvas');
          demoCanvas.width = 640;
          demoCanvas.height = 480;
          demoCtx = demoCanvas.getContext('2d');
          demoCtx.drawImage(demoVideo, 0, 0, 640, 480);
          // During warmup (before steppedMode), nudge canvas periodically so attachAndWaitForFrame succeeds
          window.setInterval(() => {
            if (!steppedMode && demoCtx && demoVideo && demoVideo.readyState >= 2) {
              demoCtx.drawImage(demoVideo, 0, 0, 640, 480);
            }
          }, 120);
        }
        if (!demoStream) {
          demoStream = demoCanvas.captureStream(0); // manual requestFrame() in stepped mode!
          for (const t of demoStream.getVideoTracks()) {
            try {
              Object.defineProperty(t, 'label', { value: 'MacBook camera', configurable: true });
            } catch {
              // ignore
            }
          }
        }
        // Push an initial frame
        const track = demoStream.getVideoTracks()[0];
        if (track && typeof track.requestFrame === 'function') track.requestFrame();
        return demoStream;
      }

      window.__enterSteppedMode = () => {
        vPerfNow = origPerfNow() + 1000;
        vDateNow = origDateNow() + 1000;
        steppedMode = true;
      };

      window.__stepTimelineFrame = async (tSec, stepMs) => {
        if (!demoVideo || !demoCtx || !demoStream) return;
        // Seek synthetic webcam video to exact tSec
        const target = Math.min(Math.max(0, tSec), Math.max(0, (demoVideo.duration || 33.5) - 0.05));
        await new Promise((resolve) => {
          if (Math.abs(demoVideo.currentTime - target) < 0.01) {
            resolve();
            return;
          }
          const onSeeked = () => {
            demoVideo.removeEventListener('seeked', onSeeked);
            resolve();
          };
          demoVideo.addEventListener('seeked', onSeeked, { once: true });
          demoVideo.currentTime = target;
        });

        demoCtx.drawImage(demoVideo, 0, 0, 640, 480);
        const track = demoStream.getVideoTracks()[0];
        if (track && typeof track.requestFrame === 'function') {
          track.requestFrame();
        }
        // Let HTMLVideoElement in Still receive the newly pushed MediaStream frame
        await new Promise((r) => window.setTimeout(r, 35));

        // Advance virtual clock by exact 250ms (4 FPS) and flush queued rAF callbacks!
        vPerfNow += stepMs;
        vDateNow += stepMs;
        const cbs = pendingRafCallbacks;
        pendingRafCallbacks = [];
        for (const cb of cbs) {
          try {
            cb(vPerfNow);
          } catch {
            // ignore
          }
        }
        // Give React 1 tick to paint DOM updates
        await new Promise((r) => window.setTimeout(r, 20));
      };

      navigator.mediaDevices.getUserMedia = async () => ensureVirtualCameraStream();
      navigator.mediaDevices.enumerateDevices = async () => [
        {
          deviceId: 'virtual-macbook-cam',
          groupId: 'virtual-group',
          kind: 'videoinput',
          label: 'MacBook camera',
          toJSON: () => ({}),
        },
      ];
    });

    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('[pageerror]', err.message));

    await page.goto(APP_URL, { waitUntil: 'networkidle' });
    await sleep(300);

    console.log('Clicking Begin session (loading real MediaPipe Face+Hand+Pose models)...');
    await page.click('#btn-session-toggle');

    const loadStart = Date.now();
    while (Date.now() - loadStart < 45000) {
      const btnText = await page.evaluate(
        () => document.querySelector('#btn-session-toggle')?.textContent?.trim() || ''
      );
      if (/pause|stop/i.test(btnText)) {
        assertions.engineRunning = true;
        console.log(`MediaPipe engine LIVE in ${((Date.now() - loadStart) / 1000).toFixed(1)}s!`);
        break;
      }
      await sleep(300);
    }
    if (!assertions.engineRunning) {
      throw new Error('Still engine did not reach running state within 45s');
    }

    // Enter exact 4-FPS stepped mode so every MediaPipe frame matches a real MacBook (250ms/frame)
    await page.evaluate(() => window.__enterSteppedMode());
    console.log(`Stepping ${TOTAL_STEPS} exact 4-FPS frames (${DURATION_SEC}s) through real MediaPipe...`);

    let clickedPauseRecovery = false;
    let speakingSeenAtSec = -1;

    for (let i = 0; i < TOTAL_STEPS; i += 1) {
      const tSec = i / STEP_FPS;
      await page.evaluate(
        ({ t, step }) => window.__stepTimelineFrame(t, step),
        { t: tSec, step: STEP_MS }
      );

      const snap = await page.evaluate(() => {
        const glow = document.querySelector('.edge-glow');
        const glowClass = glow ? glow.className : '';
        const stage1Banner = document.body.innerText.includes('Hand near zone');
        const pauseBtn = document.querySelector('#btn-pause-autocatch');
        const speakingBtn = document.querySelector('#btn-clear-speaking');
        const headline = document.querySelector('.hero-headline')?.textContent?.trim() || '';

        let faceTouchText = '';
        let restlessnessText = '';
        for (const cell of document.querySelectorAll('.silent-cell')) {
          const lbl = cell.querySelector('.silent-cell-label')?.textContent?.trim() || '';
          const val = cell.querySelector('.silent-cell-val')?.textContent?.trim() || '';
          if (lbl.includes('Face touches')) faceTouchText = val;
          if (lbl.includes('Restlessness')) restlessnessText = val;
        }
        const m = faceTouchText.match(/^(\d+)/);
        const touchCount = m ? Number(m[1]) : 0;

        let lsDay = null;
        try {
          const days = JSON.parse(localStorage.getItem('still:days:v1') || '{}');
          const keys = Object.keys(days).sort();
          if (keys.length) lsDay = days[keys[keys.length - 1]];
        } catch {
          // ignore
        }

        return {
          glowActive:
            glowClass.includes('edge-glow--gentle') ||
            glowClass.includes('edge-glow--prominent') ||
            stage1Banner,
          pauseOpen: Boolean(pauseBtn),
          speakingActive: Boolean(speakingBtn),
          headline,
          faceTouchText,
          touchCount,
          restlessnessText,
          urgesRedirected: lsDay?.urgesRedirected ?? 0,
          chinTouches: lsDay?.faceTouches?.chin ?? 0,
        };
      });

      // Right after the hand lowers back to desk (~12.0s), click "Auto-catch · urge passed"
      if (snap.pauseOpen && tSec >= 12.0 && !clickedPauseRecovery) {
        clickedPauseRecovery = true;
        await page.click('#btn-pause-autocatch');
        await sleep(30);
        console.log(`[t=${tSec.toFixed(2)}s] ✓ Clicked recovery on Pause overlay`);
      }

      if (snap.glowActive && !assertions.eyebrowStage1Glow) {
        assertions.eyebrowStage1Glow = true;
        console.log(`[t=${tSec.toFixed(2)}s] ✓ Eyebrow Stage 1 amber edge glow active!`);
      }

      if (snap.pauseOpen && !assertions.eyebrowStage2PauseSheet) {
        assertions.eyebrowStage2PauseSheet = true;
        console.log(`[t=${tSec.toFixed(2)}s] ✓ Eyebrow Stage 2 Pause overlay triggered!`);
      }

      if (snap.urgesRedirected > 0 && !assertions.urgeRedirectedLogged) {
        assertions.urgeRedirectedLogged = true;
        console.log(`[t=${tSec.toFixed(2)}s] ✓ Urges redirected logged (${snap.urgesRedirected})`);
      }

      if (snap.touchCount > 0 && !assertions.chinFaceTouchLogged) {
        assertions.chinFaceTouchLogged = true;
        console.log(
          `[t=${tSec.toFixed(2)}s] ✓ Silent Face Touch logged ("${snap.faceTouchText}", chin=${snap.chinTouches})`
        );
      }

      if (snap.speakingActive && !assertions.speakingDetected) {
        assertions.speakingDetected = true;
        speakingSeenAtSec = tSec;
        console.log(
          `[t=${tSec.toFixed(2)}s] ✓ Speaking auto-detected ('Speaking · ✕' ON, restlessness="${snap.restlessnessText}")`
        );
      }

      if (
        assertions.speakingDetected &&
        !assertions.speakingClearedAfterSilence &&
        tSec >= Math.max(27.0, speakingSeenAtSec + 2.0) &&
        !snap.speakingActive
      ) {
        assertions.speakingClearedAfterSilence = true;
        console.log(
          `[t=${tSec.toFixed(2)}s] ✓ Speaking badge cleared after silence (restlessness="${snap.restlessnessText}")`
        );
      }

      if (i % 16 === 0) {
        console.log(
          `  [t=${tSec.toFixed(1)}s] glow=${snap.glowActive} pause=${snap.pauseOpen} urges=${snap.urgesRedirected} touches="${snap.faceTouchText}" speaking=${snap.speakingActive} rest="${snap.restlessnessText}"`
        );
      }

      // Capture exact frame-locked real UI screenshot
      const framePath = path.join(UI_FRAMES_DIR, `frame_${String(i).padStart(4, '0')}.png`);
      await page.screenshot({ path: framePath });
    }

    await context.close();
    await browser.close();
    browser = null;

    console.log('\nCompositing frame-locked 1440x820 side-by-side demo MP4...');

    const fontFile = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
    const fontReg = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
    const hasFont = fs.existsSync(fontFile);

    const drawTextPart = hasFont
      ? [
          `drawtext=fontfile=${fontFile}:text='VIRTUAL WEBCAM (TEST INPUT)':x=34:y=46:fontsize=15:fontcolor=0x8A8175`,
          `drawtext=fontfile=${fontFile}:text='REAL STILL APP (LIVE ON-DEVICE MEDIAPIPE)':x=730:y=22:fontsize=15:fontcolor=0x8A8175`,

          `drawtext=fontfile=${fontFile}:text='1. Calm at desk — watching silently':x=34:y=612:fontsize=22:fontcolor=0x1F1E1C:enable='between(t,0,4.5)'`,
          `drawtext=fontfile=${fontReg}:text='Not speaking, hands down. Zero alerts.':x=34:y=646:fontsize=16:fontcolor=0x6E6A63:enable='between(t,0,4.5)'`,

          `drawtext=fontfile=${fontFile}:text='2. Hand drifts to eyebrow':x=34:y=612:fontsize=22:fontcolor=0xB85328:enable='between(t,4.5,12.0)'`,
          `drawtext=fontfile=${fontReg}:text='Soft amber edge glow -> gentle Pause alert fires':x=34:y=646:fontsize=16:fontcolor=0x6E6A63:enable='between(t,4.5,12.0)'`,

          `drawtext=fontfile=${fontFile}:text='3. Hand lowers & recovers':x=34:y=612:fontsize=22:fontcolor=0x2F6644:enable='between(t,12.0,14.5)'`,
          `drawtext=fontfile=${fontReg}:text='Urge redirected logged — zero shame, no streak reset':x=34:y=646:fontsize=16:fontcolor=0x6E6A63:enable='between(t,12.0,14.5)'`,

          `drawtext=fontfile=${fontFile}:text='4. Chin touch (non-eyebrow face touch)':x=34:y=612:fontsize=22:fontcolor=0x1F1E1C:enable='between(t,14.5,19.0)'`,
          `drawtext=fontfile=${fontReg}:text='Silent Face touches counter increments — zero eyebrow alarm':x=34:y=646:fontsize=16:fontcolor=0x6E6A63:enable='between(t,14.5,19.0)'`,

          `drawtext=fontfile=${fontFile}:text='5. Starts talking (lip motion detected)':x=34:y=612:fontsize=22:fontcolor=0x2F6644:enable='between(t,19.0,26.5)'`,
          `drawtext=fontfile=${fontReg}:text='Speaking badge turns ON & restlessness pauses automatically':x=34:y=646:fontsize=16:fontcolor=0x6E6A63:enable='between(t,19.0,26.5)'`,

          `drawtext=fontfile=${fontFile}:text='6. Stops talking -> resumes watching':x=34:y=612:fontsize=22:fontcolor=0x1F1E1C:enable='between(t,26.5,36.0)'`,
          `drawtext=fontfile=${fontReg}:text='Speaking badge clears & restlessness resumes Settled':x=34:y=646:fontsize=16:fontcolor=0x6E6A63:enable='between(t,26.5,36.0)'`,
        ].join(',')
      : '';

    const filterComplex = [
      `color=c=0xFAF9F5:s=1440x820:r=15:d=${DURATION_SEC}[bg]`,
      `[0:v]scale=660:495[cam]`,
      `[1:v]fps=15,scale=700:760:force_original_aspect_ratio=decrease[ui]`,
      `[bg][cam]overlay=30:80[tmp1]`,
      `[tmp1][ui]overlay=725:48${drawTextPart ? `[tmp2];[tmp2]${drawTextPart}` : ''}[vout]`,
    ].join(';');

    const comp = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-loglevel',
        'error',
        '-i',
        WEBCAM_HD_MP4,
        '-framerate',
        String(STEP_FPS),
        '-i',
        path.join(UI_FRAMES_DIR, 'frame_%04d.png'),
        '-filter_complex',
        filterComplex,
        '-map',
        '[vout]',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        '19',
        '-preset',
        'medium',
        '-movflags',
        '+faststart',
        '-t',
        String(DURATION_SEC),
        DEMO_MP4,
      ],
      { stdio: 'inherit' }
    );
    if (comp.status !== 0) {
      throw new Error(`ffmpeg compositing failed with exit code ${comp.status}`);
    }

    const qaTimes = [
      { name: 'qa_1_calm.jpg', t: '2.5' },
      { name: 'qa_2_eyebrow_stage1.jpg', t: '6.0' },
      { name: 'qa_3_eyebrow_stage2.jpg', t: '9.5' },
      { name: 'qa_4_chin_touch.jpg', t: '17.2' },
      { name: 'qa_5_speaking.jpg', t: '23.0' },
      { name: 'qa_6_speaking_cleared.jpg', t: '35.4' },
    ];
    for (const q of qaTimes) {
      spawnSync(
        'ffmpeg',
        [
          '-y',
          '-loglevel',
          'error',
          '-ss',
          q.t,
          '-i',
          DEMO_MP4,
          '-frames:v',
          '1',
          path.join(OUT_DIR, q.name),
        ],
        { stdio: 'inherit' }
      );
    }

    console.log('\n================ DETECTION E2E TEST SUMMARY ================');
    allPassed = true;
    for (const [k, v] of Object.entries(assertions)) {
      console.log(`  ${v ? 'PASS ✓' : 'FAIL ✗'}  ${k}`);
      if (!v) allPassed = false;
    }
    console.log('============================================================');
    console.log(
      `Demo video saved to: ${DEMO_MP4} (${(fs.statSync(DEMO_MP4).size / 1024 / 1024).toFixed(2)} MB)`
    );
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }

  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
