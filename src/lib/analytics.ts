/**
 * Privacy-first anonymous visit funnel for Still.
 * - Zero cookies, zero IP storage, zero user IDs, zero habit/video/note data.
 * - Tracks 4 tiers:
 *   1. visit       — all page opens (including bounces)
 *   2. explorer    — clicked through ≥2 features/tabs/controls
 *   3. good_visit  — stayed active ≥2 minutes (visible tab or running session)
 *   4. retained    — came back ≥30 min later for a 2nd+ session of ≥2 minutes
 * - Safely no-ops until DEFAULT_ANALYTICS_ENDPOINT or VITE_ANALYTICS_ENDPOINT is set.
 */

export type AnalyticsAppId = 'still' | 'still-rhythm';
type EventKind = 'visit' | 'explorer' | 'session_started' | 'good_visit' | 'retained';

// Paste your deployed Cloudflare Worker URL here (e.g. 'https://still-pulse.yourname.workers.dev')
// or pass VITE_ANALYTICS_ENDPOINT at build time.
export const DEFAULT_ANALYTICS_ENDPOINT = 'https://still-pulse.armaan-shahanshah.workers.dev';

const IGNORE_KEY = 'still:analytics-ignore:v1';
const GOOD_SESSIONS_KEY = 'still:analytics-good-sessions:v1';
const GOOD_VISIT_THRESHOLD_SEC = 120; // 2 minutes
const RETENTION_GAP_MS = 30 * 60 * 1000; // 30 minutes between distinct good sessions

interface GoodSessionsRecord {
  count: number;
  lastAt: number;
}

let initialized = false;
let appIdRef: AnalyticsAppId = 'still';
let visitId = '';
let activeSec = 0;
let sessionRunning = false;
let sentExplorer = false;
let sentSessionStarted = false;
let sentGoodVisit = false;
let tickerId: number | null = null;
const exploredFeatures = new Set<string>();

function getEndpoint(): string {
  const envUrl =
    (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env
      ?.VITE_ANALYTICS_ENDPOINT || '';
  return (envUrl.trim() || DEFAULT_ANALYTICS_ENDPOINT.trim()).replace(/\/+$/, '');
}

function isLocalhost(): boolean {
  try {
    const h = window.location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h.endsWith('.local');
  } catch {
    return false;
  }
}

export function isAnalyticsExcluded(): boolean {
  try {
    return localStorage.getItem(IGNORE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setAnalyticsExcluded(excluded: boolean): void {
  try {
    if (excluded) {
      localStorage.setItem(IGNORE_KEY, '1');
    } else {
      localStorage.removeItem(IGNORE_KEY);
    }
  } catch {
    // ignore
  }
}

function handleQueryOverrides(): void {
  try {
    const url = new URL(window.location.href);
    const me = url.searchParams.get('me') ?? url.searchParams.get('notrack');
    if (me === '1' || me === 'true') {
      setAnalyticsExcluded(true);
      url.searchParams.delete('me');
      url.searchParams.delete('notrack');
      window.history.replaceState({}, '', url.toString());
    } else if (me === '0' || me === 'false') {
      setAnalyticsExcluded(false);
      url.searchParams.delete('me');
      url.searchParams.delete('notrack');
      window.history.replaceState({}, '', url.toString());
    }
  } catch {
    // ignore
  }
}

function generateVisitId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // fallback
  }
  return `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function getReferrerHost(): string {
  try {
    if (!document.referrer) return 'direct';
    const host = new URL(document.referrer).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || host === window.location.hostname.toLowerCase()) return 'direct';
    return host;
  } catch {
    return 'direct';
  }
}

function getDeviceType(): 'desktop' | 'mobile' {
  try {
    const ua = navigator.userAgent || '';
    if (/Mobi|Android|iPhone|iPad|iPod/i.test(ua)) return 'mobile';
    return window.innerWidth <= 720 ? 'mobile' : 'desktop';
  } catch {
    return 'desktop';
  }
}

function readGoodSessions(): GoodSessionsRecord {
  try {
    const raw = localStorage.getItem(GOOD_SESSIONS_KEY);
    if (!raw) return { count: 0, lastAt: 0 };
    const parsed = JSON.parse(raw) as Partial<GoodSessionsRecord>;
    return {
      count: typeof parsed.count === 'number' && parsed.count >= 0 ? parsed.count : 0,
      lastAt: typeof parsed.lastAt === 'number' && parsed.lastAt >= 0 ? parsed.lastAt : 0,
    };
  } catch {
    return { count: 0, lastAt: 0 };
  }
}

function writeGoodSessions(rec: GoodSessionsRecord): void {
  try {
    localStorage.setItem(GOOD_SESSIONS_KEY, JSON.stringify(rec));
  } catch {
    // ignore
  }
}

function sendEvent(event: EventKind): void {
  const endpoint = getEndpoint();
  if (!endpoint || !visitId || isLocalhost() || isAnalyticsExcluded()) return;

  const payload = JSON.stringify({
    app: appIdRef,
    vid: visitId,
    event,
    referrer: getReferrerHost(),
    device: getDeviceType(),
    activeSec,
  });

  const url = `${endpoint}/e`;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([payload], { type: 'text/plain;charset=UTF-8' });
      const ok = navigator.sendBeacon(url, blob);
      if (ok) return;
    }
  } catch {
    // fall through to fetch
  }

  try {
    void fetch(url, {
      method: 'POST',
      mode: 'cors',
      keepalive: true,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: payload,
    }).catch(() => {
      // silent by design
    });
  } catch {
    // silent by design
  }
}

export function initAnalytics(appId: AnalyticsAppId): () => void {
  handleQueryOverrides();
  if (initialized) return () => {};
  initialized = true;
  appIdRef = appId;
  visitId = generateVisitId();

  // Tier 1: All visits (including bounces)
  sendEvent('visit');

  // Active engagement ticker for Tiers 3 & 4 (Good visit >= 2m, Retained = 2nd+ good session)
  tickerId = window.setInterval(() => {
    if (sentGoodVisit) return;
    const isVisible = typeof document !== 'undefined' && document.visibilityState === 'visible';
    if (!isVisible && !sessionRunning) return;

    activeSec += 1;
    if (activeSec >= GOOD_VISIT_THRESHOLD_SEC) {
      sentGoodVisit = true;
      const now = Date.now();
      const prev = readGoodSessions();
      const isReturning = prev.count >= 1 && now - prev.lastAt >= RETENTION_GAP_MS;
      const shouldIncrement = prev.count === 0 || now - prev.lastAt >= RETENTION_GAP_MS;

      if (shouldIncrement) {
        writeGoodSessions({ count: prev.count + 1, lastAt: now });
      }
      sendEvent(isReturning ? 'retained' : 'good_visit');
    }
  }, 1000);

  return () => {
    if (tickerId !== null) {
      window.clearInterval(tickerId);
      tickerId = null;
    }
    initialized = false;
  };
}

/**
 * Tier 2: Explorers — visitors who interact with ≥2 distinct app features/tabs/controls.
 */
export function trackFeatureExplore(featureKey: string): void {
  if (!featureKey) return;
  exploredFeatures.add(featureKey);
  if (!sentExplorer && exploredFeatures.size >= 2) {
    sentExplorer = true;
    sendEvent('explorer');
  }
}

export function setAnalyticsSessionRunning(running: boolean): void {
  sessionRunning = running;
  if (running) {
    trackFeatureExplore('session:start');
    if (!sentSessionStarted) {
      sentSessionStarted = true;
      sendEvent('session_started');
    }
  }
}
