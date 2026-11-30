#!/usr/bin/env python3
"""
Fetches yesterday's anonymous funnel counts from the Still Pulse Cloudflare Worker
and sends a concise daily Gmail report ONLY if at least 1 visitor had a good visit
(2+ minutes active) across Still or Still Rhythm (or when FORCE_SEND=true).
"""

import json
import os
import smtplib
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta
from email.message import EmailMessage
from zoneinfo import ZoneInfo


def get_target_date(tz_name: str) -> str:
    override = os.environ.get("REPORT_DATE", "").strip()
    if override:
        return override
    now_local = datetime.now(ZoneInfo(tz_name))
    return (now_local - timedelta(days=1)).strftime("%Y-%m-%d")


def fetch_report(worker_url: str, secret: str, date_key: str) -> dict:
    base = worker_url.rstrip("/")
    url = f"{base}/report?date={urllib.parse.quote(date_key)}"
    req = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {secret}",
            "Accept": "application/json",
            "User-Agent": "Still-Daily-Report/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fmt_list(items: list) -> str:
    if not items:
        return "None"
    return ", ".join(f"{item['name']} ({item['count']})" for item in items)


def build_plain_text(report: dict, dashboard_url: str) -> str:
    s = report["still"]
    r = report["still_rhythm"]
    t = report["totals"]
    l7_s = report["last_7_days"]["still"]
    l7_r = report["last_7_days"]["still_rhythm"]

    lines = [
        f"Still & Still Rhythm — Daily Report ({report['date']})",
        "=" * 54,
        f"Combined: {t['visits']} visits · {t['explorers']} explorers · {t['good_visits']} good (2m+) · {t['retained']} retained",
        "",
        "STILL (Camera-only)",
        f"  Visits (all):     {s['visits']}",
        f"  Explorers:        {s['explorers']}",
        f"  Good visits 2m+:  {s['good_visits']} (camera sessions started: {s['sessions_started']})",
        f"  Retained (2m+x2): {s['retained']}",
        f"  Referrers:        {fmt_list(s['top_referrers'])}",
        f"  Countries:        {fmt_list(s['top_countries'])}",
        "",
        "STILL RHYTHM (Camera + Voice)",
        f"  Visits (all):     {r['visits']}",
        f"  Explorers:        {r['explorers']}",
        f"  Good visits 2m+:  {r['good_visits']} (camera sessions started: {r['sessions_started']})",
        f"  Retained (2m+x2): {r['retained']}",
        f"  Referrers:        {fmt_list(r['top_referrers'])}",
        f"  Countries:        {fmt_list(r['top_countries'])}",
        "",
        "LAST 7 DAYS",
        f"  Still:        {l7_s['visits']} visits · {l7_s['explorers']} explorers · {l7_s['good_visits']} good · {l7_s['retained']} retained",
        f"  Still Rhythm: {l7_r['visits']} visits · {l7_r['explorers']} explorers · {l7_r['good_visits']} good · {l7_r['retained']} retained",
    ]
    if dashboard_url:
        lines.extend(["", f"Live dashboard: {dashboard_url}"])
    return "\n".join(lines)


def build_html(report: dict, dashboard_url: str) -> str:
    s = report["still"]
    r = report["still_rhythm"]
    t = report["totals"]
    l7_s = report["last_7_days"]["still"]
    l7_r = report["last_7_days"]["still_rhythm"]

    def app_block(title: str, data: dict) -> str:
        return f"""
        <div style="background:#FFFFFF;border:1px solid #E8E4DC;border-radius:12px;padding:16px 18px;margin-bottom:14px;">
          <div style="font-size:15px;font-weight:600;color:#1F1E1C;margin-bottom:12px;">{title}</div>
          <table style="width:100%;border-collapse:collapse;text-align:center;margin-bottom:12px;">
            <tr>
              <td style="background:#F5F2EB;border-radius:8px;padding:10px 6px;">
                <div style="font-size:20px;font-weight:600;color:#1F1E1C;">{data['visits']}</div>
                <div style="font-size:11px;color:#6E6A63;">Visits</div>
              </td>
              <td style="width:8px;"></td>
              <td style="background:#F5F2EB;border-radius:8px;padding:10px 6px;">
                <div style="font-size:20px;font-weight:600;color:#1F1E1C;">{data['explorers']}</div>
                <div style="font-size:11px;color:#6E6A63;">Explorers</div>
              </td>
              <td style="width:8px;"></td>
              <td style="background:#FDF3EC;border-radius:8px;padding:10px 6px;">
                <div style="font-size:20px;font-weight:600;color:#A6522B;">{data['good_visits']}</div>
                <div style="font-size:11px;color:#8E4A29;">Good (2m+)</div>
              </td>
              <td style="width:8px;"></td>
              <td style="background:#EEF5EF;border-radius:8px;padding:10px 6px;">
                <div style="font-size:20px;font-weight:600;color:#2F6644;">{data['retained']}</div>
                <div style="font-size:11px;color:#2F6644;">Retained</div>
              </td>
            </tr>
          </table>
          <div style="font-size:12.5px;color:#4A4741;line-height:1.55;">
            Camera sessions started: <strong>{data['sessions_started']}</strong><br/>
            Referrers: {fmt_list(data['top_referrers'])}<br/>
            Countries: {fmt_list(data['top_countries'])}
          </div>
        </div>
        """

    dash_html = (
        f'<p style="margin-top:16px;font-size:13px;"><a href="{dashboard_url}" style="color:#A6522B;text-decoration:none;font-weight:500;">Open live pulse dashboard →</a></p>'
        if dashboard_url
        else ""
    )

    return f"""<!doctype html>
<html>
<body style="margin:0;padding:24px 14px;background:#FAF9F5;font-family:-apple-system,BlinkMacSystemFont,'Inter',sans-serif;color:#1F1E1C;">
  <div style="max-width:560px;margin:0 auto;">
    <h1 style="font-family:Georgia,serif;font-weight:500;font-size:22px;margin:0 0 4px;">Still &amp; Still Rhythm</h1>
    <p style="font-size:13px;color:#6E6A63;margin:0 0 18px;">
      Report for <strong>{report['date']}</strong> · {t['good_visits']} good visit{'s' if t['good_visits'] != 1 else ''} · {t['retained']} retained
    </p>
    {app_block('Still (Camera-only)', s)}
    {app_block('Still Rhythm (Camera + Voice)', r)}
    <div style="background:#FFFFFF;border:1px solid #E8E4DC;border-radius:12px;padding:14px 18px;font-size:12.5px;color:#4A4741;line-height:1.6;">
      <div style="font-weight:600;color:#1F1E1C;margin-bottom:4px;">Rolling 7-day totals</div>
      <strong>Still:</strong> {l7_s['visits']} visits · {l7_s['explorers']} explorers · {l7_s['good_visits']} good · {l7_s['retained']} retained<br/>
      <strong>Still Rhythm:</strong> {l7_r['visits']} visits · {l7_r['explorers']} explorers · {l7_r['good_visits']} good · {l7_r['retained']} retained
    </div>
    {dash_html}
    <p style="font-size:11px;color:#9A958C;margin-top:16px;">
      Sent automatically only on days with ≥1 good visit (2+ min active). Cookieless &amp; anonymous.
    </p>
  </div>
</body>
</html>"""


def send_gmail(subject: str, text_body: str, html_body: str) -> None:
    gmail_user = os.environ["GMAIL_ADDRESS"].strip()
    gmail_pass = os.environ["GMAIL_APP_PASSWORD"].replace(" ", "").strip()
    to_addr = os.environ.get("REPORT_TO_EMAIL", "").strip() or gmail_user

    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = f"Still Pulse <{gmail_user}>"
    msg["To"] = to_addr
    msg.set_content(text_body)
    msg.add_alternative(html_body, subtype="html")

    with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=20) as smtp:
        smtp.login(gmail_user, gmail_pass)
        smtp.send_message(msg)


def main() -> int:
    worker_url = os.environ.get("PULSE_WORKER_URL", "").strip()
    secret = os.environ.get("PULSE_REPORT_SECRET", "").strip()
    tz_name = os.environ.get("REPORT_TIMEZONE", "America/Los_Angeles").strip()
    force_send = os.environ.get("FORCE_SEND", "false").lower() == "true"

    if not worker_url or not secret:
        print("PULSE_WORKER_URL or PULSE_REPORT_SECRET is not configured yet — skipping.")
        return 0

    date_key = get_target_date(tz_name)
    try:
        report = fetch_report(worker_url, secret, date_key)
    except urllib.error.URLError as exc:
        print(f"Failed to fetch analytics report for {date_key}: {exc}", file=sys.stderr)
        return 1

    totals = report["totals"]
    print(
        f"[{date_key}] Combined: visits={totals['visits']} explorers={totals['explorers']} "
        f"good_visits={totals['good_visits']} retained={totals['retained']}"
    )

    if totals["good_visits"] < 1 and not force_send:
        print("No good visits (2m+) recorded yesterday — staying quiet.")
        return 0

    if not os.environ.get("GMAIL_ADDRESS") or not os.environ.get("GMAIL_APP_PASSWORD"):
        print("Good visits found, but GMAIL_ADDRESS / GMAIL_APP_PASSWORD secrets are missing.", file=sys.stderr)
        return 1

    good = totals["good_visits"]
    retained = totals["retained"]
    retained_suffix = f" ({retained} retained)" if retained > 0 else ""
    subject = f"Still Pulse ({date_key}): {good} good visit{'s' if good != 1 else ''}{retained_suffix}"

    dashboard_url = f"{worker_url.rstrip('/')}/?date={date_key}&key={urllib.parse.quote(secret)}"
    send_gmail(subject, build_plain_text(report, dashboard_url), build_html(report, dashboard_url))
    print(f"Daily report email sent for {date_key}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
