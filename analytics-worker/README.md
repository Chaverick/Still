# Still Pulse — Privacy-First Analytics Worker & Daily Email Report

Lightweight, cookieless analytics for **Still** and **Still Rhythm** hosted on your own Cloudflare account (\$0 on the Free tier) with a conditional daily Gmail digest via GitHub Actions.

## What gets tracked (4-tier funnel)
- **Visits** — every page open, including bounces.
- **Explorers** — visitors who click through ≥2 features/tabs/controls.
- **Good visits** — visitors who stay active for **≥2 minutes** (tab visible or camera session running).
- **Retained** — visitors who return at least 30 minutes later for a **2nd+ session of ≥2 minutes** (tracked via a local browser integer — zero cookies, zero user IDs, zero IP storage).

No video, audio, notes, urge counts, or personal data ever leave the user's browser.

---

## 5-Minute One-Time Setup

### Step 1 — Deploy the Cloudflare Worker & D1 database
Run these commands from `analytics-worker/`:

```bash
cd analytics-worker
npm install
npx wrangler login
npx wrangler d1 create still-pulse-db
```

Copy the `database_id` printed by that command into `wrangler.toml` (replacing `REPLACE_WITH_YOUR_D1_DATABASE_ID`), then run:

```bash
npm run db:init
npx wrangler secret put REPORT_SECRET   # enter any strong random passphrase
npm run deploy
```

Wrangler will print your live Worker URL, e.g.:
`https://still-pulse.<your-subdomain>.workers.dev`

### Step 2 — Point Still & Still Rhythm at your Worker URL
Set your Worker URL in both repos (in `src/lib/analytics.ts` → `DEFAULT_ANALYTICS_ENDPOINT`, or as `VITE_ANALYTICS_ENDPOINT`), rebuild, and deploy — or simply paste your Worker URL back to your coding assistant and ask it to plug it in and deploy both apps!

### Step 3 — Enable the daily Gmail report (only sent on days with ≥1 good visit)
1. Create a Google App Password at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords) (requires 2-Step Verification on Gmail).
2. In your GitHub repo **Chaverick/Still → Settings → Secrets and variables → Actions → New repository secret**, add:
   - `PULSE_WORKER_URL` → `https://still-pulse.<your-subdomain>.workers.dev`
   - `PULSE_REPORT_SECRET` → the same passphrase you set in `wrangler secret put REPORT_SECRET`
   - `GMAIL_ADDRESS` → your Gmail address
   - `GMAIL_APP_PASSWORD` → the 16-character Gmail App Password
3. Go to **Actions → Daily Analytics Report (Still & Still Rhythm) → Run workflow** (with `force_send` checked) to verify the email lands in your inbox right away!

### Step 4 — Exclude your own Mac / phone
Open your apps once with `?me=1` (e.g., `https://chaverick.github.io/Still/?me=1` and `https://chaverick.github.io/Still-Rhythm/?me=1`) or flip **"Don't count my visits on this device"** in **Settings → Data & Theme**.

### Live Private Dashboard
Bookmark `https://still-pulse.<your-subdomain>.workers.dev/?key=<YOUR_REPORT_SECRET>` to view today's and the last 7 days' funnel anytime.
