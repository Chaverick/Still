export interface Env {
  DB: D1Database;
  REPORT_SECRET: string;
  ALLOWED_ORIGINS?: string;
  REPORT_TIMEZONE?: string;
}

type AppId = 'still' | 'still-rhythm';
type EventKind = 'visit' | 'explorer' | 'session_started' | 'good_visit' | 'retained';

interface IncomingEvent {
  app?: string;
  vid?: string;
  event?: string;
  referrer?: string;
  device?: string;
  activeSec?: number;
}

interface AppDayStats {
  visits: number;
  explorers: number;
  sessions_started: number;
  good_visits: number;
  retained: number;
  top_referrers: Array<{ name: string; count: number }>;
  top_countries: Array<{ name: string; count: number }>;
}

interface DailyReportPayload {
  date: string;
  timezone: string;
  still: AppDayStats;
  still_rhythm: AppDayStats;
  totals: {
    visits: number;
    explorers: number;
    sessions_started: number;
    good_visits: number;
    retained: number;
  };
  last_7_days: {
    still: { visits: number; explorers: number; good_visits: number; retained: number };
    still_rhythm: { visits: number; explorers: number; good_visits: number; retained: number };
  };
  daily_series: Array<{
    date: string;
    still_visits: number;
    still_good: number;
    rhythm_visits: number;
    rhythm_good: number;
  }>;
}

const VALID_APPS = new Set<AppId>(['still', 'still-rhythm']);
const VALID_EVENTS = new Set<EventKind>([
  'visit',
  'explorer',
  'session_started',
  'good_visit',
  'retained',
]);

const BOT_UA_RE =
  /bot|crawler|spider|slurp|bingpreview|facebookexternalhit|whatsapp|telegrambot|discordbot|headlesschrome|lighthouse|pagespeed|curl|wget|python-requests|go-http-client|uptime|pingdom|datadog/i;

function getAllowedOrigins(env: Env): string[] {
  return (env.ALLOWED_ORIGINS || 'https://chaverick.github.io')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildCorsHeaders(origin: string | null, env: Env): Record<string, string> {
  const allowed = getAllowedOrigins(env);
  const allowOrigin = origin && allowed.includes(origin) ? origin : allowed[0] || '*';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function formatDateInTimezone(date: Date, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
    const m = parts.find((p) => p.type === 'month')?.value ?? '01';
    const d = parts.find((p) => p.type === 'day')?.value ?? '01';
    return `${y}-${m}-${d}`;
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function sanitizeReferrer(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return 'direct';
  const cleaned = raw.trim().toLowerCase().replace(/^www\./, '').slice(0, 64);
  if (!cleaned || cleaned === 'chaverick.github.io') return 'direct';
  return /^[a-z0-9.-]+$/.test(cleaned) ? cleaned : 'other';
}

function sanitizeDevice(raw: unknown): 'desktop' | 'mobile' {
  return raw === 'mobile' ? 'mobile' : 'desktop';
}

function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAuthorized(request: Request, url: URL, env: Env): boolean {
  const secret = env.REPORT_SECRET;
  if (!secret || secret.length < 8) return false;
  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (timingSafeEqual(token, secret)) return true;
  }
  const keyParam = url.searchParams.get('key') || '';
  return timingSafeEqual(keyParam, secret);
}

async function handleIngest(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get('Origin');
  const cors = buildCorsHeaders(origin, env);
  const allowed = getAllowedOrigins(env);

  // Enforce allowed origin when Origin header is present
  if (origin && !allowed.includes(origin)) {
    return new Response(JSON.stringify({ ok: false, error: 'origin_not_allowed' }), {
      status: 403,
      headers: { ...cors, 'Content-Type': 'application/json' },
    });
  }

  // Silently ignore obvious bots/crawlers
  const ua = request.headers.get('User-Agent') || '';
  if (!ua || BOT_UA_RE.test(ua)) {
    return new Response(null, { status: 204, headers: cors });
  }

  let body: IncomingEvent;
  try {
    const text = await request.text();
    if (!text || text.length > 2048) {
      return new Response(null, { status: 400, headers: cors });
    }
    body = JSON.parse(text) as IncomingEvent;
  } catch {
    return new Response(null, { status: 400, headers: cors });
  }

  const app = body.app as AppId;
  const event = body.event as EventKind;
  const vid = typeof body.vid === 'string' ? body.vid.trim() : '';

  if (!VALID_APPS.has(app) || !VALID_EVENTS.has(event) || !/^[a-zA-Z0-9_-]{8,64}$/.test(vid)) {
    return new Response(null, { status: 400, headers: cors });
  }

  const tz = env.REPORT_TIMEZONE || 'America/Los_Angeles';
  const nowMs = Date.now();
  const dayKey = formatDateInTimezone(new Date(nowMs), tz);
  const referrer = sanitizeReferrer(body.referrer);
  const device = sanitizeDevice(body.device);
  const cfCountry = (request.cf?.country as string | undefined) || 'unknown';
  const country = /^[A-Z]{2}$/.test(cfCountry) ? cfCountry : 'unknown';

  const isExplorer = event === 'explorer' ? 1 : 0;
  const startedSession = event === 'session_started' ? 1 : 0;
  const isGood = event === 'good_visit' || event === 'retained' ? 1 : 0;
  const isRetained = event === 'retained' ? 1 : 0;
  const activeSec =
    typeof body.activeSec === 'number' && Number.isFinite(body.activeSec)
      ? Math.max(0, Math.min(86400, Math.round(body.activeSec)))
      : 0;

  await env.DB.prepare(
    `INSERT INTO visits (
       app, visit_id, day_key, started_at, referrer, country, device,
       is_explorer, started_session, is_good, is_retained, active_sec
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(app, visit_id) DO UPDATE SET
       is_explorer = MAX(visits.is_explorer, excluded.is_explorer),
       started_session = MAX(visits.started_session, excluded.started_session),
       is_good = MAX(visits.is_good, excluded.is_good),
       is_retained = MAX(visits.is_retained, excluded.is_retained),
       active_sec = MAX(visits.active_sec, excluded.active_sec),
       referrer = CASE WHEN visits.referrer = 'direct' AND excluded.referrer != 'direct' THEN excluded.referrer ELSE visits.referrer END`
  )
    .bind(
      app,
      vid,
      dayKey,
      nowMs,
      referrer,
      country,
      device,
      isExplorer,
      startedSession,
      isGood,
      isRetained,
      activeSec
    )
    .run();

  return new Response(null, { status: 204, headers: cors });
}

async function queryAppDayStats(env: Env, app: AppId, dateKey: string): Promise<AppDayStats> {
  const row = await env.DB.prepare(
    `SELECT
       COUNT(*) AS visits,
       COALESCE(SUM(is_explorer), 0) AS explorers,
       COALESCE(SUM(started_session), 0) AS sessions_started,
       COALESCE(SUM(is_good), 0) AS good_visits,
       COALESCE(SUM(is_retained), 0) AS retained
     FROM visits
     WHERE app = ? AND day_key = ?`
  )
    .bind(app, dateKey)
    .first<Record<string, number>>();

  const refRows = await env.DB.prepare(
    `SELECT referrer AS name, COUNT(*) AS count
     FROM visits
     WHERE app = ? AND day_key = ?
     GROUP BY referrer
     ORDER BY count DESC
     LIMIT 5`
  )
    .bind(app, dateKey)
    .all<{ name: string; count: number }>();

  const countryRows = await env.DB.prepare(
    `SELECT country AS name, COUNT(*) AS count
     FROM visits
     WHERE app = ? AND day_key = ? AND country != 'unknown'
     GROUP BY country
     ORDER BY count DESC
     LIMIT 5`
  )
    .bind(app, dateKey)
    .all<{ name: string; count: number }>();

  return {
    visits: Number(row?.visits ?? 0),
    explorers: Number(row?.explorers ?? 0),
    sessions_started: Number(row?.sessions_started ?? 0),
    good_visits: Number(row?.good_visits ?? 0),
    retained: Number(row?.retained ?? 0),
    top_referrers: (refRows.results || []).map((r) => ({ name: r.name, count: Number(r.count) })),
    top_countries: (countryRows.results || []).map((c) => ({
      name: c.name,
      count: Number(c.count),
    })),
  };
}

async function buildDailyReport(env: Env, dateKey: string): Promise<DailyReportPayload> {
  const tz = env.REPORT_TIMEZONE || 'America/Los_Angeles';
  const [still, stillRhythm] = await Promise.all([
    queryAppDayStats(env, 'still', dateKey),
    queryAppDayStats(env, 'still-rhythm', dateKey),
  ]);

  const start7 = shiftDateKey(dateKey, -6);

  const sevenDayRows = await env.DB.prepare(
    `SELECT
       app,
       COUNT(*) AS visits,
       COALESCE(SUM(is_explorer), 0) AS explorers,
       COALESCE(SUM(is_good), 0) AS good_visits,
       COALESCE(SUM(is_retained), 0) AS retained
     FROM visits
     WHERE day_key >= ? AND day_key <= ?
     GROUP BY app`
  )
    .bind(start7, dateKey)
    .all<{
      app: AppId;
      visits: number;
      explorers: number;
      good_visits: number;
      retained: number;
    }>();

  const empty7 = { visits: 0, explorers: 0, good_visits: 0, retained: 0 };
  const last7 = {
    still: { ...empty7 },
    still_rhythm: { ...empty7 },
  };
  for (const r of sevenDayRows.results || []) {
    const target = r.app === 'still' ? last7.still : last7.still_rhythm;
    target.visits = Number(r.visits);
    target.explorers = Number(r.explorers);
    target.good_visits = Number(r.good_visits);
    target.retained = Number(r.retained);
  }

  const seriesRows = await env.DB.prepare(
    `SELECT
       day_key,
       SUM(CASE WHEN app = 'still' THEN 1 ELSE 0 END) AS still_visits,
       SUM(CASE WHEN app = 'still' THEN is_good ELSE 0 END) AS still_good,
       SUM(CASE WHEN app = 'still-rhythm' THEN 1 ELSE 0 END) AS rhythm_visits,
       SUM(CASE WHEN app = 'still-rhythm' THEN is_good ELSE 0 END) AS rhythm_good
     FROM visits
     WHERE day_key >= ? AND day_key <= ?
     GROUP BY day_key
     ORDER BY day_key DESC`
  )
    .bind(start7, dateKey)
    .all<{
      day_key: string;
      still_visits: number;
      still_good: number;
      rhythm_visits: number;
      rhythm_good: number;
    }>();

  const byDate = new Map(
    (seriesRows.results || []).map((r) => [
      r.day_key,
      {
        date: r.day_key,
        still_visits: Number(r.still_visits),
        still_good: Number(r.still_good),
        rhythm_visits: Number(r.rhythm_visits),
        rhythm_good: Number(r.rhythm_good),
      },
    ])
  );

  const dailySeries = [];
  for (let i = 0; i < 7; i += 1) {
    const d = shiftDateKey(dateKey, -i);
    dailySeries.push(
      byDate.get(d) || {
        date: d,
        still_visits: 0,
        still_good: 0,
        rhythm_visits: 0,
        rhythm_good: 0,
      }
    );
  }

  return {
    date: dateKey,
    timezone: tz,
    still,
    still_rhythm: stillRhythm,
    totals: {
      visits: still.visits + stillRhythm.visits,
      explorers: still.explorers + stillRhythm.explorers,
      sessions_started: still.sessions_started + stillRhythm.sessions_started,
      good_visits: still.good_visits + stillRhythm.good_visits,
      retained: still.retained + stillRhythm.retained,
    },
    last_7_days: last7,
    daily_series: dailySeries,
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderDashboardHtml(report: DailyReportPayload, todayKey: string): string {
  const fmtList = (items: Array<{ name: string; count: number }>) =>
    items.length === 0
      ? '<span class="muted">None yet</span>'
      : items.map((i) => `${escapeHtml(i.name)} (${i.count})`).join(' · ');

  const renderCard = (title: string, stats: AppDayStats) => `
    <section class="card">
      <h2>${title}</h2>
      <div class="grid">
        <div class="stat"><div class="num">${stats.visits}</div><div class="lbl">Visits</div></div>
        <div class="stat"><div class="num">${stats.explorers}</div><div class="lbl">Explorers</div></div>
        <div class="stat accent"><div class="num">${stats.good_visits}</div><div class="lbl">Good (2m+)</div></div>
        <div class="stat sage"><div class="num">${stats.retained}</div><div class="lbl">Retained</div></div>
      </div>
      <p class="meta">Camera sessions started: <strong>${stats.sessions_started}</strong></p>
      <p class="meta">Referrers: ${fmtList(stats.top_referrers)}</p>
      <p class="meta">Countries: ${fmtList(stats.top_countries)}</p>
    </section>
  `;

  const seriesHtml = report.daily_series
    .map(
      (d) => `
      <tr>
        <td>${d.date}</td>
        <td>${d.still_visits}</td>
        <td><strong>${d.still_good}</strong></td>
        <td>${d.rhythm_visits}</td>
        <td><strong>${d.rhythm_good}</strong></td>
      </tr>`
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Still &amp; Still Rhythm — Pulse (${report.date})</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; background: #FAF9F5; color: #1F1E1C; margin: 0; padding: 28px 18px 48px; }
    .wrap { max-width: 760px; margin: 0 auto; }
    h1 { font-family: Georgia, serif; font-weight: 500; margin: 0 0 4px; font-size: 26px; }
    .sub { color: #6E6A63; font-size: 13px; margin: 0 0 22px; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; margin-bottom: 18px; }
    .card { background: #FFFFFF; border: 1px solid #E8E4DC; border-radius: 14px; padding: 18px; }
    h2 { font-size: 15px; margin: 0 0 14px; font-weight: 600; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 14px; }
    .stat { background: #F5F2EB; border-radius: 10px; padding: 10px 6px; text-align: center; }
    .stat.accent { background: #FDF3EC; color: #A6522B; }
    .stat.sage { background: #EEF5EF; color: #2F6644; }
    .num { font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .lbl { font-size: 11px; color: #6E6A63; margin-top: 2px; }
    .meta { font-size: 12.5px; color: #4A4741; margin: 6px 0 0; }
    .muted { color: #9A958C; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid #EFECE5; font-variant-numeric: tabular-nums; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: #6E6A63; }
    .nav { display: flex; gap: 10px; margin-bottom: 18px; font-size: 13px; }
    .nav a { color: #A6522B; text-decoration: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Still &amp; Still Rhythm Pulse</h1>
    <p class="sub">Day: <strong>${report.date}</strong> (${report.timezone}) · Cookieless, anonymous counts only</p>
    <div class="nav">
      <a href="#" onclick="const u=new URL(location.href);u.searchParams.set('date','${todayKey}');location.href=u;return false;">Today (${todayKey})</a>
      <a href="#" onclick="const u=new URL(location.href);u.searchParams.set('date','${shiftDateKey(todayKey, -1)}');location.href=u;return false;">Yesterday</a>
    </div>
    <div class="cards">
      ${renderCard('Still (Camera-only)', report.still)}
      ${renderCard('Still Rhythm (Camera + Voice)', report.still_rhythm)}
    </div>
    <section class="card">
      <h2>Last 7 days</h2>
      <table>
        <thead>
          <tr><th>Date</th><th>Still Visits</th><th>Still Good (2m+)</th><th>Rhythm Visits</th><th>Rhythm Good (2m+)</th></tr>
        </thead>
        <tbody>${seriesHtml}</tbody>
      </table>
    </section>
  </div>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: buildCorsHeaders(origin, env) });
    }

    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.pathname === '/e' && request.method === 'POST') {
      return handleIngest(request, env);
    }

    if ((url.pathname === '/report' || url.pathname === '/') && request.method === 'GET') {
      if (!isAuthorized(request, url, env)) {
        return new Response('Unauthorized', { status: 401 });
      }
      const tz = env.REPORT_TIMEZONE || 'America/Los_Angeles';
      const todayKey = formatDateInTimezone(new Date(), tz);
      const requestedDate = url.searchParams.get('date');
      const dateKey =
        requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : todayKey;

      const report = await buildDailyReport(env, dateKey);

      if (url.pathname === '/report') {
        return new Response(JSON.stringify(report, null, 2), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      }

      return new Response(renderDashboardHtml(report, todayKey), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    return new Response('Not Found', { status: 404 });
  },
};
