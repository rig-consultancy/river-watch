"""Weather beside the weed: does growth go with warmth, and does the monsoon set up the season?

Daily mean air temperature (T2M) and rainfall (PRECTOTCORR) come from NASA POWER (public domain, no
key) at the water body's centre; rainfall is stored by run.py, temperature here. NASA's grid cells
are about 50 km wide, so this is the district's weather, not the river's own. What comes out are
associations over a few seasons. They don't prove a cause: river flow, sewage and clean-ups act at the
same time and aren't measured here.
"""

import json
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import requests

MIN_PAIRS = 30     # growth intervals needed before a correlation is given
MIN_SEASONS = 6    # complete seasons needed for the season comparison
BLOCKS = 2000      # bootstrap draws for the ranges


def temp_path(root: Path, river_id: str) -> Path:
    return root / f"data/rain/{river_id}-temperature.json"


def load_temperature(root: Path, river_id: str) -> dict:
    p = temp_path(root, river_id)
    return json.loads(p.read_text()) if p.exists() else {}


def update_temperature(root: Path, river, start: str, end: str):
    """Add days missing after the last stored one, like run.py's update_rainfall."""
    temp = load_temperature(root, river["id"])
    have = max(temp) if temp else None
    if have is not None and have >= end:
        return
    first = (date.fromisoformat(have) + timedelta(days=1)).isoformat() if have else start
    try:
        r = requests.get("https://power.larc.nasa.gov/api/temporal/daily/point", timeout=60, params={
            "parameters": "T2M", "community": "AG", "format": "JSON",
            "longitude": round((river["bbox"][0] + river["bbox"][2]) / 2, 3),
            "latitude": round((river["bbox"][1] + river["bbox"][3]) / 2, 3),
            "start": first.replace("-", ""), "end": end.replace("-", "")})
        r.raise_for_status()
        for k, v in r.json()["properties"]["parameter"]["T2M"].items():
            if v > -90:  # -999 = not available yet
                temp[f"{k[:4]}-{k[4:6]}-{k[6:]}"] = v
        temp_path(root, river["id"]).write_text(json.dumps(temp, separators=(",", ":"), sort_keys=True))
    except Exception as e:  # weather only explains; the weed figures don't need it
        print(f"  temperature: unavailable ({type(e).__name__})")


def ranks(x):
    """Ranks with ties shared (for Spearman's correlation)."""
    x = np.asarray(x, float)
    _, inv, n = np.unique(x, return_inverse=True, return_counts=True)
    return (np.cumsum(n) - (n - 1) / 2)[inv]


def spearman(x, y):
    a, b = ranks(x), ranks(y)
    return float(np.corrcoef(a, b)[0, 1]) if a.std() > 0 and b.std() > 0 else None


def between(daily, d1, d2, min_share=0.9):
    """The daily values from d1 to d2 (inclusive), or None when too many days are missing."""
    n = (d2 - d1).days + 1
    v = [daily[k] for i in range(n) if (k := (d1 + timedelta(days=i)).isoformat()) in daily]
    return v if n > 0 and len(v) >= min_share * n else None


def growth_pairs(dates, pct, temp, rain):
    """Weed change per week between images 10-40 days apart, 1 Oct - 15 Jun, with the weather in between."""
    d = [date.fromisoformat(x) for x in dates]
    out, i = [], 0
    while i < len(d) - 1:
        j = next((k for k in range(i + 1, len(d)) if (d[k] - d[i]).days >= 10), None)
        if j is None:
            break
        gap = (d[j] - d[i]).days
        season = [(6, 15) < (x.month, x.day) < (10, 1) for x in (d[i], d[j])]
        t, r = between(temp, d[i], d[j]), between(rain, d[i], d[j])
        if gap <= 40 and not any(season) and t and r:
            out.append({"season": d[i].year - (d[i].month < 10), "date": dates[j], "temp_c": round(float(np.mean(t)), 1),
                        "rain_mm": round(float(np.sum(r)), 1), "change_pts_week": round((pct[j] - pct[i]) / gap * 7, 2)})
        i = j
    return out


def summary(dates, pct, rain, temp, seasons):
    """What the dashboard shows, or None without enough data. seasons: season_forecast's list."""
    pairs = growth_pairs(dates, pct, temp, rain)
    if len(pairs) < MIN_PAIRS:
        return None
    r = spearman([p["temp_c"] for p in pairs], [p["change_pts_week"] for p in pairs])
    # Intervals of one season are alike, so whole seasons are redrawn, not single intervals.
    rng, by = np.random.default_rng(0), {}
    for p in pairs:
        by.setdefault(p["season"], []).append(p)
    keys, draws = sorted(by), []
    for _ in range(BLOCKS):
        s = [p for k in rng.choice(keys, len(keys)) for p in by[k]]
        v = spearman([p["temp_c"] for p in s], [p["change_pts_week"] for p in s])
        if v is not None:
            draws.append(v)
    rows = []
    for s in seasons or []:
        y = s["season"]
        mon = between(rain, date(y, 6, 1), date(y, 9, 30))
        win = between(temp, date(y, 11, 1), date(y + 1, 2, 28))
        rows.append({"season": y, "complete": s["complete"], "peak_pct": s["peak_pct"], "start_day": s["start_day"],
                     "monsoon_mm": round(float(np.sum(mon))) if mon else None,
                     "winter_c": round(float(np.mean(win)), 1) if win else None})
    full = [x for x in rows if x["complete"] and x["peak_pct"] is not None and x["monsoon_mm"] is not None]
    return {"pairs": pairs, "temp_correlation": None if r is None else round(r, 2),
            "temp_correlation_range": [round(float(np.percentile(draws, q)), 2) for q in (2.5, 97.5)] if draws else None,
            "seasons": rows, "rain_seasons": len(full),
            "rain_peak_correlation": round(spearman([x["monsoon_mm"] for x in full], [x["peak_pct"] for x in full]) or 0, 2)
            if len(full) >= MIN_SEASONS else None}
