"""Tests of what the public site shows: translations, the published data, and that the data
is exactly what the code produces from the committed history.

  uv run pytest                      everything except the live site
  SITE_URL=https://… uv run pytest -k live   also checks the deployed site (CI does after deploy)
"""

import hashlib
import json
import math
import os
import re
import sys
from datetime import date, datetime, timezone
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))
WEB = ROOT / "web"
CFG = yaml.safe_load((ROOT / "config/rivers.yaml").read_text())
RIVERS = [r["id"] for r in CFG["rivers"] if not r.get("draft")]

# Every value the pipeline can put in a field the page turns into text with t(`prefix_${value}`).
DYNAMIC_KEYS = {
    "cause_": ["removal", "rain", "river_wide", "drift", "unknown"],
    "conf_": ["high", "medium", "low"],
    "flood_": ["rooted", "floating", "mixed", "unclear"],
    "flood_why_": ["rooted", "floating", "mixed", "unclear"],
    "tt_flood_": ["rooted", "floating", "mixed", "unclear"],
    "rejected_": ["haze", "cloud"],
    "why_": ["small", "edges", "outline", "stale", "green_channel", "green_all_year", "narrow", "no_clear_view"],
    "alert_": ["above", "spread", "cleanup"],
}


def strings():
    """The en and mr dictionaries of web/i18n.js, as {key: text}."""
    src = (WEB / "i18n.js").read_text()
    en_start, mr_start = src.index("\n  en: {"), src.index("\n  mr: {")
    out = {}
    for lang, block in (("en", src[en_start:mr_start]), ("mr", src[mr_start:])):
        out[lang] = {k: json.loads(f'"{v}"') for k, v in re.findall(r'^    (\w+): "((?:[^"\\]|\\.)*)",?$', block, re.M)}
    return out


def used_keys():
    keys = set()
    for js in ("app.js", "report.js", "roadside.js", "city.js", "ward.js", "method.js", "embed.js"):
        keys |= set(re.findall(r'\bt\("(\w+)"', (WEB / js).read_text()))
    for html in WEB.glob("*.html"):
        keys |= set(re.findall(r'data-i18n(?:-html)?="(\w+)"', html.read_text()))
    for prefix, values in DYNAMIC_KEYS.items():
        keys |= {prefix + v for v in values}
    return keys


def test_every_text_the_page_uses_exists_in_english_and_marathi():
    s = strings()
    missing = {lang: sorted(used_keys() - set(d)) for lang, d in s.items()}
    assert missing == {"en": [], "mr": []}


def test_marathi_has_every_english_string_with_the_same_placeholders():
    s = strings()
    assert set(s["en"]) == set(s["mr"]), set(s["en"]) ^ set(s["mr"])
    for k, en in s["en"].items():
        assert set(re.findall(r"\{(\w+)\}", en)) == set(re.findall(r"\{(\w+)\}", s["mr"][k])), k


def test_dynamic_text_keys_cover_every_value_the_pipeline_writes():
    """A new cause or verdict in the pipeline must get a translation before it ships."""
    for r in RIVERS:
        d = json.loads((WEB / f"data/{r}.json").read_text())
        feats = [f["properties"] for f in d["segments"]["features"]]
        seen = {
            "cause_": {e["cause"] for e in d["cleanup_events"]},
            "conf_": {p["confidence"] for p in feats if p["measurable"]},
            "flood_": {p["flood_test"]["verdict"] for p in feats if p.get("flood_test")},
            "rejected_": {x["reason"] for x in d["rejected_dates"]},
            "alert_": {a["type"] for a in d["alerts"]},
            "why_": {w for p in feats for w in p.get("confidence_why", [])} | {p["why"] for p in feats if not p["measurable"]},
        }
        for prefix, values in seen.items():
            assert values <= set(DYNAMIC_KEYS[prefix]), (r, prefix, values - set(DYNAMIC_KEYS[prefix]))


def test_index_lists_the_configured_rivers_in_config_order():
    index = json.loads((WEB / "data/index.json").read_text())
    assert [r["id"] for r in index["rivers"]] == RIVERS  # the first one is what the site opens on
    # Open dashboards reload a river when its version changes.
    for r in index["rivers"]:
        text = (WEB / f"data/{r['id']}.json").read_text()
        assert r["version"] == hashlib.sha1(text.encode()).hexdigest()[:12], r["id"]


def finite(x):
    return x is None or (isinstance(x, (int, float)) and math.isfinite(x))


@pytest.mark.parametrize("river", RIVERS)
def test_published_river_data_is_consistent(river):
    d = json.loads((WEB / f"data/{river}.json").read_text())
    series, dates = d["series"], [s["date"] for s in d["series"]]
    assert dates == sorted(dates) and len(set(dates)) == len(dates)
    assert d["latest_date"] == dates[-1]
    assert not {r["date"] for r in d["rejected_dates"]} & set(dates), "a rejected image is still in the figures"
    for s in series:
        assert 0 <= s["hyacinth_pct"] <= 100 and finite(s["turbid_pct"]) and finite(s["open_water_pct"])
        assert s["range"][0] - 0.05 <= s["hyacinth_pct"] <= s["range"][1] + 0.05
        assert re.fullmatch(r"S2[ABC]_MSIL2A_\d{8}T\d{6}_\w+", s["scene"]), s["scene"]
        assert s["scene"][11:19] == s["date"].replace("-", ""), "photo link points at another day"

    sh = d["segment_history"]
    n = len(d["segments"]["features"])
    assert sh["dates"] == dates and all(len(row) == n for row in sh["hyacinth_pct"])
    assert all(v is None or 0 <= v <= 100 for row in sh["hyacinth_pct"] for v in row)
    assert all(0 <= i < len(dates) and 0 <= k < n for i, k in sh["one_off"])

    for f in d["segments"]["features"]:
        p = f["properties"]
        assert p["place"] or p["nearest"], f"stretch {p['id']} has no location"
        # The ward picker pairs p.wards[i] with p.regions[i].
        assert len(p["wards"]) == len(p["regions"]) and all(p["wards"]), p["id"]
        g = f["geometry"]  # a river stretch is a line; a lake zone a polygon (its outline ring)
        assert len(g["coordinates"]) >= 2 if g["type"] == "LineString" else \
            all(len(ring) >= 4 for part in (g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]) for ring in part)
        if p["measurable"]:
            assert p["range"][0] <= p["hyacinth_pct"] <= p["range"][1] + 0.05
            assert p["date"] in dates and p["confidence"] in DYNAMIC_KEYS["conf_"]
            if p["outlook"]:
                assert 0 <= p["outlook"]["pct"] <= 100 and 0 <= p["outlook"]["p_alert"] <= 1
        else:
            assert p["why"] in DYNAMIC_KEYS["why_"]

    for r in d["regions"]:
        assert r["series"] and all(x["date"] in dates for x in r["series"])
        assert all(0 <= x["hyacinth_pct"] <= 100 and finite(x["turbid_pct"]) for x in r["series"])
    # A clean-up operation is one set of neighbouring stretches; drift is never counted as one.
    for e in d["cleanup_events"]:
        assert (e["operation"] is not None) == (e["cause"] == "removal")
    for e in d["cleanup_events"]:
        assert e["from"] < e["to"] and e["from"] in dates and e["to"] in dates and 0 <= e["segment"] < n
        assert e["after"] <= e["before"] / 2 + 0.05

    lc = d["landsat_check"]
    assert lc and lc["pairs"] == len(lc["series"]) and lc["checked"]
    for x in (lc["direction"], d["radar"]["direction"]):
        assert x is None or (0 <= x["share"] <= 1 and x["changes"] >= 5)
    assert all(0 <= x["landsat_pct"] <= 100 and 0 <= x["sentinel2_pct"] <= 100 for x in lc["series"])

    for a in d["alerts"]:
        assert a["from_date"] < a["date"] and a["date"] in dates and 0 <= a["segment"] < n
        assert d["segments"]["features"][a["segment"]]["properties"]["confidence"] != "low" or a["type"] == "cleanup"
    syn = d["synthetic_test"]
    assert syn and all(r["trials"] >= 100 and r["seen_share"] >= 0.9 for r in syn["by_size"])
    # Every planted mat size is measured near its true area (the old count read 100 m² as ~200%).
    assert all(0.8 <= r["found_share"] <= 1.25 for r in syn["by_size"]), [r["found_share"] for r in syn["by_size"]]
    assert syn["mat_ndvi"] == next(r["mat_ndvi"] for r in CFG["rivers"] if r["id"] == river)
    flagged = [f["properties"] for f in d["segments"]["features"] if f["properties"].get("muddier")]
    assert all(p["confidence"] != "low" and p["dry_muddy"]["n"] >= 30 for p in flagged)

    for w in d["wards"]:
        assert w["segments"] and all(0 <= k < n for k in w["segments"])
        assert all(v is None or 0 <= v <= 100 for v in (w["now"], w["last_year"], w["avg_12m"]))
        assert not w["ranked"] or (w["reliable"] >= 0.5 and w["now"] is not None)
        assert w["cleanups_12m"] <= w["cleanups"]
        props = d["segments"]["features"]
        assert all(w["ward"] in props[k]["properties"]["wards"] for k in w["segments"])

    st = d["landsat_standin"]
    assert st is None or st["used"] == (st["correlation"] >= 0.7)
    for g in d["gap_fill"]:  # Landsat only after the newest Sentinel-2 image, only where it tracks well
        assert st["used"] and g["date"] > d["latest_date"] and g["range"][0] <= g["hyacinth_pct"] <= g["range"][1]

    u = d["uncertainty"]
    assert u["river_noise_pts"] > 0 and u["one_off_jumps"] < 0.05 * u["readings"]
    look = d["outlook"]
    assert look["monsoon"] or (look["mae_river"] > 0 and look["backtests"] > 50)


@pytest.mark.parametrize("river", RIVERS)
def test_published_data_is_what_the_code_makes_from_the_committed_history(river, tmp_path, monkeypatch):
    """Regenerate the dashboard file from data/history with the current code; it must match the
    published one exactly (apart from the timestamp). Catches stale data and non-determinism."""
    sys.path.insert(0, str(ROOT / "pipeline"))
    import run

    river_cfg = next(r for r in CFG["rivers"] if r["id"] == river)
    lay = run.river_layout(river_cfg, CFG)
    segments, area = lay["segments"], lay["area"]

    # Write into a scratch web/ (inputs still come from the real data/).
    (tmp_path / "web/data").mkdir(parents=True)
    (tmp_path / "data").symlink_to(ROOT / "data")
    monkeypatch.setattr(run, "ROOT", tmp_path)
    history = json.loads((ROOT / f"data/history/{river}.json").read_text())
    run.write_web(river_cfg, CFG, segments, history, area)

    def comparable(o):
        return {**o, "updated": None, "segments": [f["properties"] for f in o["segments"]["features"]]}
    fresh = json.loads((tmp_path / f"web/data/{river}.json").read_text())
    published = json.loads((WEB / f"data/{river}.json").read_text())
    assert comparable(fresh) == comparable(published)


@pytest.mark.skipif(not os.environ.get("SITE_URL"), reason="set SITE_URL to check the deployed site")
def test_live_site_serves_this_commit():
    """After a deploy: every page, script and data file is served, and the data is this commit's."""
    import requests
    base = os.environ["SITE_URL"].rstrip("/") + "/"
    for page in ("", "method.html", "method.js", "plots.js", "sitemap.xml", "preview/all.png", "places/", *(f"places/{r}.html" for r in RIVERS), *(f"download/{r}.zip" for r in RIVERS), "report.html", "roadside.html", "city.html", "clearing-check.html", "ward.html", "app.js", "report.js", "roadside.js", "city.js", "ward.js", "i18n.js", "style.css", "report.css", "roadside.css", "city.css"):
        r = requests.get(base + page, timeout=30)
        assert r.status_code == 200, (page, r.status_code)
        if page.endswith(".js"):
            assert r.text == (WEB / page).read_text(), f"{page} on the site differs from this commit"
    index = requests.get(base + "data/index.json", timeout=30).json()
    assert [r["id"] for r in index["rivers"]] == RIVERS
    # The update checks for new images at least twice a day; open pages show when it last did.
    status = requests.get(base + "status.json", timeout=30).json()
    hours = (datetime.now(timezone.utc) - datetime.fromisoformat(status["checked"])).total_seconds() / 3600
    assert hours <= 36, f"the automatic update last checked {hours:.0f} hours ago"
    for river in RIVERS:
        live = requests.get(base + f"data/{river}.json", timeout=60).json()
        local = json.loads((WEB / f"data/{river}.json").read_text())
        assert live["latest_date"] == local["latest_date"] and live["series"] == local["series"], river
        # A newer image may simply not be published yet (ESA had none of Pune for 10+ days in Nov 2026),
        # so a stalled update is judged by status.json below; a month without one outside the monsoon
        # is still worth a failure.
        days_old = (date.today() - date.fromisoformat(live["latest_date"])).days
        assert days_old <= 30 or date.today().month in (6, 7, 8, 9), f"{river}: newest image is {days_old} days old"
        checked = (date.today() - date.fromisoformat(live["landsat_check"]["checked"])).days
        assert checked <= 40, f"{river}: Landsat cross-check last ran {checked} days ago (monthly run failing?)"


def test_alert_feed_matches_the_published_alerts():
    import xml.etree.ElementTree as ET
    ns = {"a": "http://www.w3.org/2005/Atom"}
    feed = ET.parse(WEB / "feed.xml").getroot()
    ids = {e.find("a:id", ns).text for e in feed.findall("a:entry", ns)}
    for r in RIVERS:
        alerts = json.loads((WEB / f"data/{r}.json").read_text())["alerts"]
        want = {f"tag:rig-consultancy.github.io,2026:river-watch/{r}/{a['type']}/{a['segment']}/{a['date']}": a["date"]
                for a in alerts}
        got = {i for i in ids if f"river-watch/{r}/" in i}
        assert got <= set(want) and len(got) == min(len(want), 40)  # run.py FEED_PER_BODY
        left_out = [d for i, d in want.items() if i not in got]
        assert not left_out or max(left_out) <= min(want[i] for i in got)  # only the oldest


def test_installable_app_files():
    """manifest, icons and the offline cache list point at files that exist."""
    m = json.loads((WEB / "manifest.webmanifest").read_text())
    assert m["start_url"] == "./" and m["display"] == "standalone"
    for icon in m["icons"]:
        assert (WEB / icon["src"]).exists(), icon["src"]
    shell = re.search(r"const SHELL = \[(.*?)\];", (WEB / "sw.js").read_text(), re.S).group(1)
    for f in re.findall(r'"([^"]+)"', shell):
        assert f == "./" or (WEB / f).exists(), f


@pytest.mark.parametrize("river", RIVERS)
def test_published_weather_comparison(river):
    w = json.loads((WEB / f"data/{river}.json").read_text())["weather"]
    lo, hi = w["temp_correlation_range"]
    assert -1 <= lo <= w["temp_correlation"] <= hi <= 1 and len(w["pairs"]) >= 30
    # Only the weed season: a monsoon flood clears the river whatever the temperature.
    assert not any("06-15" < p["date"][5:] < "10-01" for p in w["pairs"])


@pytest.mark.parametrize("river", RIVERS)
def test_published_clearing_order_and_early_stretches(river):
    """No list is published where its test on past seasons failed, and none names a low-confidence stretch."""
    d, cfg = json.loads((WEB / f"data/{river}.json").read_text()), CFG["planner"]
    segs = d["segments"]["features"]
    plan, starts = d["plan"], d["starts"]
    if d["river"].get("reservoir"):
        assert plan is None and starts is None
        return
    for x in (plan, starts):
        assert x["ok"] == (x["why"] is None) and x["why"] in (None, "few", "weak")
        assert x["ok"] or "stretches" not in x
        rows = [r["segment"] for r in x.get("stretches", [])]
        assert len(set(rows)) == len(rows) and all(segs[k]["properties"]["confidence"] != "low" for k in rows)
    if plan["ok"]:
        assert plan["replays"] >= cfg["plan"]["min_replays"] and plan["times_average_low"] >= cfg["plan"]["min_times_average"]
        assert plan["times_average"] > plan["biggest_times_average"]
        assert plan["active"] or not plan["stretches"]
        for r in plan["stretches"]:
            assert r["pct"] >= cfg["plan"]["min_pct"] - 0.05 and not segs[r["segment"]]["properties"]["unconfirmed"]
            assert 0 < r["ha"] <= segs[r["segment"]]["properties"]["area_ha"] + 0.1
    if starts["ok"]:
        assert starts["correlation"] >= cfg["starts"]["min_correlation"] and starts["times_chance"] >= cfg["starts"]["min_times_chance"]
        assert all(3 <= r["early"] <= starts["seasons"] for r in starts["stretches"])


def test_place_pages_downloads_and_pictures(tmp_path, monkeypatch):
    """Every water body gets a complete download, and every page links only to files that exist."""
    pytest.importorskip("PIL")
    import csv
    import io
    import zipfile
    import site_pages
    monkeypatch.setattr(site_pages, "WEB", tmp_path)
    for f in WEB.iterdir():
        if f.name not in (*site_pages.GENERATED, "sitemap.xml"):
            (tmp_path / f.name).symlink_to(f)
    site_pages.main()
    for r in RIVERS:
        d = json.loads((WEB / f"data/{r}.json").read_text())
        with zipfile.ZipFile(tmp_path / f"download/{r}.zip") as z:
            files = {n.split("/")[-1]: z.read(n).decode() for n in z.namelist()}
        guide = files.pop("README.txt")
        columns = guide.split("COLUMNS")[1]
        ccby, odbl = guide.split("TERMS")[1].split("Open Database License")[0].rsplit("\n", 2)[0], guide.split("TERMS")[1]
        assert "CC BY 4.0" in ccby and all(f in odbl for f in files)  # every file has its licence stated
        for name, text in files.items():
            assert name in guide
            if name.endswith(".csv"):
                rows = list(csv.reader(io.StringIO(text)))
                assert all(len(x) == len(rows[0]) for x in rows)
                assert all(re.search(rf"\b{c}\b", columns) for c in rows[0]), (name, rows[0])
        assert len(files["dates.csv"].splitlines()) == len(d["series"]) + 1
        assert len(files["stretches.csv"].splitlines()) == len(d["series"]) * len(d["segments"]["features"]) + 1
        assert (tmp_path / f"preview/{r}.png").stat().st_size < 300_000  # WhatsApp drops large previews
    for f in (tmp_path / "places").glob("*.html"):
        for href in re.findall(r'(?:href|src)="([^"#]+)"', f.read_text()):
            if not href.startswith("http"):
                assert (f.parent / href.split("?")[0]).exists(), (f.name, href)
    sitemap = re.findall(r"<loc>(.*?)</loc>", (tmp_path / "sitemap.xml").read_text())
    assert len(sitemap) == len(set(sitemap)) == 4 + len(list((tmp_path / "places").glob("*.html")))


def test_telegram_posts_each_alert_once(tmp_path):
    import telegram
    cfg = {"rivers": [{"id": "r", "name": "River", "name_mr": "नदी"}]}
    (tmp_path / "data").mkdir()

    def publish(*alerts):
        (tmp_path / "data/r.json").write_text(json.dumps({
            "alerts": [{"type": k, "segment": s, "date": d, "from_date": "2026-01-01", "from_pct": 5, "to_pct": 30} for k, s, d in alerts],
            "segments": {"features": [{"properties": {"id": i, "place": f"P{i}"}} for i in range(3)]}}))
    posts, sent, today = [], tmp_path / "sent.json", date(2026, 2, 1)
    go = lambda post=posts.append: telegram.run(cfg, tmp_path, sent, post, today)
    publish(("above", 0, "2026-01-20"))
    assert go() == 1 and "switched on" in posts[0] and "P0" not in posts[0]  # no old alerts on the first run
    assert go() == 0
    # Both kinds on one stretch: said once. A clean-up and an old alert: not posted.
    publish(("above", 0, "2026-01-20"), ("above", 1, "2026-01-30"), ("spread", 1, "2026-01-30"), ("cleanup", 2, "2026-01-30"), ("above", 2, "2025-11-01"))

    def fails(_):
        raise RuntimeError("down")
    with pytest.raises(RuntimeError):
        go(fails)
    assert go() == 1 and posts[-1].count("Near P1") == 1 and "P2" not in posts[-1] and "नदी" in posts[-1]
    assert go() == 0


def test_telegram_is_silent_without_a_bot(monkeypatch, capsys):
    import telegram
    for k in ("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"):
        monkeypatch.delenv(k, raising=False)
    monkeypatch.setattr(sys, "argv", ["telegram.py"])
    monkeypatch.setattr(telegram, "send", lambda *a: pytest.fail("posted without a bot"))
    telegram.main()
    assert "nothing posted" in capsys.readouterr().out
