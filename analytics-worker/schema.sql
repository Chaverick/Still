-- Privacy-first anonymous funnel counts for Still & Still Rhythm.
-- Zero IP addresses, zero cookies, zero user IDs, zero personal or camera data.

CREATE TABLE IF NOT EXISTS visits (
  app TEXT NOT NULL,                 -- 'still' | 'still-rhythm'
  visit_id TEXT NOT NULL,            -- random per-tab ephemeral UUID
  day_key TEXT NOT NULL,             -- 'YYYY-MM-DD' in REPORT_TIMEZONE
  started_at INTEGER NOT NULL,       -- unix epoch ms
  referrer TEXT NOT NULL DEFAULT 'direct',
  country TEXT NOT NULL DEFAULT 'unknown',
  device TEXT NOT NULL DEFAULT 'desktop',
  is_explorer INTEGER NOT NULL DEFAULT 0,
  started_session INTEGER NOT NULL DEFAULT 0,
  is_good INTEGER NOT NULL DEFAULT 0,
  is_retained INTEGER NOT NULL DEFAULT 0,
  active_sec INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (app, visit_id)
);

CREATE INDEX IF NOT EXISTS idx_visits_day_app ON visits(day_key, app);
CREATE INDEX IF NOT EXISTS idx_visits_started_at ON visits(started_at);
