"""Post new weed alerts to a Telegram channel or group.

Does nothing until two GitHub secrets exist:
  TELEGRAM_BOT_TOKEN   from @BotFather (/newbot)
  TELEGRAM_CHAT_ID     the channel's @name, with the bot added as an administrator; or a group's number

Alerts are the dashboard's own (a stretch above the alert level, or a fast spread), in English and
Marathi. Alerts already posted are remembered in data/telegram-sent.json. The first run remembers the
current ones and posts only a "switched on" message, so nobody gets months of old alerts.

  uv run python pipeline/telegram.py            post what is new
  uv run python pipeline/telegram.py --dry-run  print it instead; needs no bot
"""

import json
import os
import sys
from datetime import date, timedelta
from pathlib import Path

import requests
import yaml

from run import ALERT_WORDS, ROOT, SITE, stretch_name

SENT = ROOT / "data/telegram-sent.json"
TYPES = ("above", "spread")  # weed increasing; probable clean-ups stay on the dashboard and feed
MAX_AGE_DAYS = 21            # an older alert turning up after a rebuild is history, not news
PER_BODY = 8                 # stretches listed per water body; the rest are counted


def current_alerts(cfg, web: Path):
    """[(id, water body, its data, alert)] for every published increase, newest first."""
    out = []
    for river in cfg["rivers"]:
        path = web / f"data/{river['id']}.json"
        if river.get("draft") or not path.exists():
            continue
        d = json.loads(path.read_text())
        for a in d.get("alerts", []):
            if a["type"] in TYPES:
                out.append((f"{river['id']}/{a['type']}/{a['segment']}/{a['date']}", river, d, a))
    return sorted(out, key=lambda x: x[3]["date"], reverse=True)


def message(river, d, alerts):
    """One message per water body: its new alerts in both languages, with a link."""
    props = {f["properties"]["id"]: f["properties"] for f in d["segments"]["features"]}
    level = (d.get("outlook") or {}).get("alert_pct", 15)
    # A stretch can cross the alert level and spread fast at once: say it once.
    first = {}
    for a in alerts:
        first.setdefault(a["segment"], a)
    show = sorted(first.values(), key=lambda a: -a["to_pct"])
    lines = {}
    for i, lang in enumerate(("en", "mr")):
        name = river["name"] if lang == "en" else river.get("name_mr") or river["name"]
        names = {a["segment"]: stretch_name(props[a["segment"]], lang) for a in show}
        twice = {n for n in names.values() if list(names.values()).count(n) > 1}  # number stretches that share a place
        label = lambda k: names[k] + (f" ({'stretch' if lang == 'en' else 'भाग'} {k + 1})" if names[k] in twice else "")
        rows = [f"• {label(a['segment'])}: {ALERT_WORDS[a['type']][i].format(a=level, **a)}" for a in show[:PER_BODY]]
        if len(show) > PER_BODY:
            n = len(show) - PER_BODY
            rows.append(f"• and {n} more" if lang == "en" else f"• आणखी {n}")
        lines[lang] = "\n".join([name, *rows])
    return f"{lines['en']}\n\n{lines['mr']}\n\n{SITE}?river={river['id']}"


def send(token, chat, text):
    r = requests.post(f"https://api.telegram.org/bot{token}/sendMessage", timeout=30,
                      json={"chat_id": chat, "text": text, "disable_web_page_preview": True})
    if not r.ok:  # never print the address: it holds the token
        raise RuntimeError(f"Telegram refused the message (HTTP {r.status_code}: {r.json().get('description', '')})")


def run(cfg, web, sent_path, post, today):
    """Post what is new and remember it. Returns the number of messages posted."""
    alerts = current_alerts(cfg, web)
    ids = {i for i, *_ in alerts}
    save = lambda s: sent_path.write_text(json.dumps(sorted(s), indent=0) + "\n")
    if not sent_path.exists():
        post("River Watch alerts are switched on. New weed on Pune's rivers and lakes will be posted here.\n\n"
             f"नदी निरीक्षणाच्या सूचना सुरू झाल्या आहेत. पुण्यातील नद्या आणि तलावांवरील नवीन जलपर्णीची माहिती येथे मिळेल.\n\n{SITE}")
        save(ids)
        return 1
    sent = set(json.loads(sent_path.read_text()))
    oldest = (today - timedelta(days=MAX_AGE_DAYS)).isoformat()
    new, posted = {}, 0
    for i, river, d, a in alerts:
        if i not in sent and a["date"] >= oldest:
            new.setdefault(river["id"], (river, d, []))[2].append((i, a))
    done = sent & ids  # forget alerts the dashboard no longer lists
    try:
        for river, d, items in new.values():
            post(message(river, d, [a for _, a in items]))
            done |= {i for i, _ in items}
            posted += 1
        done |= ids - {i for _, _, items in new.values() for i, _ in items}
    finally:  # a failure part-way must not repeat what did go out
        if done != sent:
            save(done)
    return posted


def main():
    cfg = yaml.safe_load((ROOT / "config/rivers.yaml").read_text())
    if "--dry-run" in sys.argv:
        by = {}
        for _, river, d, a in current_alerts(cfg, ROOT / "web"):
            by.setdefault(river["id"], (river, d, []))[2].append(a)
        for river, d, alerts in by.values():
            print(message(river, d, alerts), end="\n\n----\n")
        return
    token, chat = os.environ.get("TELEGRAM_BOT_TOKEN"), os.environ.get("TELEGRAM_CHAT_ID")
    if not (token and chat):
        print("Telegram: no bot set up, nothing posted")
        return
    try:
        n = run(cfg, ROOT / "web", SENT, lambda text: send(token, chat, text), date.today())
    except requests.RequestException as e:
        sys.exit(f"Telegram: could not be reached ({type(e).__name__})")
    except RuntimeError as e:
        sys.exit(str(e))
    print(f"Telegram: {n} message(s) posted")


if __name__ == "__main__":
    main()
