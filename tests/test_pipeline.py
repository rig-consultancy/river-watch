"""Tests for the pipeline's calculations, on small made-up inputs with known answers.

Run with: uv run pytest
"""

import json
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pytest
import yaml

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "pipeline"))
import planner  # noqa: E402
import run  # noqa: E402

DET = {"hyacinth_ndvi": 0.3, "water_ndwi": 0.0, "turbid_ndti": 0.05, "min_valid_fraction": 0.6,
       "mat_ndvi": 0.8, "mat_brightness": 0.35, "water_brightness": 0.10, "brightness_range": [0.5, 2.0],
       "subpixel_floor": 0.1, "water_ndvi_default": 0.02}
QUALITY = {"max_aot": 0.8, "cloud_share": 0.1, "max_z": 3, "spike_pts": 15}


def pixels(ndvi, ndwi, ndti):
    return {"ndvi": np.array(ndvi, "float32"), "ndwi": np.array(ndwi, "float32"), "ndti": np.array(ndti, "float32")}


def test_classify_separates_weed_water_and_unusable():
    px = pixels([0.6, -0.2, 0.1, np.nan], [-0.4, 0.3, -0.1, 0.2], [-0.1, 0.1, 0.0, 0.0])
    ok, hy, water = run.classify(px, DET)
    assert ok.tolist() == [True, True, True, False]
    assert hy.tolist() == [True, False, False, False]
    # Bare/mud pixel (NDWI below 0, not green) is neither weed nor open water.
    assert water.tolist() == [False, True, False, False]


def test_cover_fraction_inverts_the_mixing():
    import synthetic_test as st
    f = np.array([0.0, 0.05, 0.25, 0.5, 0.9, 1.0])
    nd = st.mixed_ndvi(f, 0.8, 0.0, 0.35, 0.10)  # pixels part-covered by a mat of NDVI 0.8 on water at 0
    got = run.cover_fraction(nd, 0.0, DET)
    assert got.tolist() == pytest.approx([0.0, 0.0, 0.25, 0.5, 0.9, 1.0], abs=1e-6)  # 5% is under the floor
    assert run.cover_fraction(np.array([0.95, -0.3, np.nan]), 0.0, DET)[:2].tolist() == [1.0, 0.0]
    assert np.isnan(run.cover_fraction(np.array([np.nan]), 0.0, DET)[0])


def test_process_day_counts_cover_per_segment_and_ranges():
    import synthetic_test as st
    half = float(st.mixed_ndvi(0.5, 0.8, 0.0, 0.35, 0.10))  # a pixel half covered
    # Segment 0: a full mat pixel, a half-covered one, 4 water pixels. Segment 1: 6 water pixels.
    ndvi = [0.85, half, 0.0, 0.0, 0.0, 0.0] + [0.0] * 6
    ndwi = [-0.4, -0.1, 0.3, 0.3, 0.3, 0.3] + [0.3] * 6
    ndti = [0.0, 0.0, 0.1, 0.0, 0.0, 0.0] + [-0.1] * 6
    px = pixels(ndvi, ndwi, ndti)
    # Under 50 open-water pixels: the day's water NDVI is the configured default (0 here).
    res = run.process_day(px, np.ones(12, bool), np.r_[np.zeros(6, int), np.ones(6, int)], 2,
                          DET | {"water_ndvi_default": 0.0})
    hy0, _, strict0, loose0, muddy0, water0, old0 = res["segments"][0]
    assert hy0 == pytest.approx(1.5 / 6, abs=1e-3)      # 1 + 0.5 covered pixels of 6
    assert old0 == pytest.approx(2 / 6, abs=1e-3)       # the old rule counted both as all weed
    assert strict0 < hy0 < loose0                       # brighter mat: less cover needed to look green
    assert water0 == 4 and muddy0 is None               # too little open water to judge muddiness
    assert res["segments"][1][0] == 0 and res["segments"][1][4:6] == [0.0, 6]
    assert res["hyacinth_pct"] == pytest.approx(1.5 / 12 * 100, abs=0.01)
    assert res["hyacinth_pct_strict"] <= res["hyacinth_pct"] <= res["hyacinth_pct_loose"]
    assert res["water_ndvi"] == 0.0


def test_process_day_skips_mostly_cloudy_dates():
    px = pixels([np.nan] * 8 + [0.1, 0.1], [0.2] * 10, [0.0] * 10)
    assert run.process_day(px, np.ones(10, bool), np.zeros(10, int), 1, DET) is None


def history(values, aot=None, cloud=None):
    dates = [f"2026-01-{d:02d}" for d in range(1, 3 * len(values) + 1, 3)]
    h = {"dates": {}}
    for i, (d, v) in enumerate(zip(dates, values)):
        h["dates"][d] = {"hyacinth_pct": v, "open_water_pct": 80 - v, "aot": (aot or {}).get(i, 0.3),
                         "cloud_share": (cloud or {}).get(i, 0.0)}
    return h, dates


def test_reject_dates_haze_alone_and_cloud_only_with_mismatch():
    values = [10, 11, 10, 12, 40, 11, 10, 12, 11]
    h, dates = history(values, aot={2: 1.1}, cloud={4: 0.2, 6: 0.3})
    rejected = run.reject_dates(h, dates, QUALITY)
    assert rejected[dates[2]] == "haze"          # heavy haze, even though the value looks normal
    assert rejected[dates[4]] == "cloud"         # cloud and far out of line with its neighbours
    assert dates[6] not in rejected              # cloud but in line with neighbours: kept


def test_one_off_jumps_and_unconfirmed_latest():
    dates = [f"2026-02-{d:02d}" for d in (1, 5, 9, 13, 17, 21)]
    hy = np.array([[2.0, 10.0], [3.0, 11.0], [30.0, 12.0], [4.0, 11.0], [3.0, 10.0], [5.0, 40.0]])
    spike, unconfirmed = run.one_off_jumps(dates, hy, QUALITY)
    assert spike[:, 0].tolist() == [False, False, True, False, False, False]
    assert not spike[:, 1].any()
    assert unconfirmed.tolist() == [False, True]  # stretch 1 jumped in the latest image only


def test_repeat_noise_matches_known_spread():
    rng = np.random.default_rng(1)
    dates = [f"2026-03-{d:02d}" for d in range(1, 29, 2)]  # every 2 days: all pairs count
    values = [np.array([20 + rng.normal(0, 2)]) for _ in dates]
    sigma, pairs = run.repeat_noise(dates, values)
    assert pairs == len(dates) - 1
    assert 1.0 < sigma < 3.5


def test_flood_verdict_thresholds():
    assert run.flood_verdict({"survived": 80, "cleared": 5, "unclear": 15})["verdict"] == "rooted"
    assert run.flood_verdict({"survived": 10, "cleared": 60, "unclear": 30})["verdict"] == "floating"
    assert run.flood_verdict({"survived": 10, "cleared": 10, "unclear": 80})["verdict"] == "unclear"
    assert run.flood_verdict({"survived": 40, "cleared": 30, "unclear": 30})["verdict"] == "mixed"
    assert run.flood_verdict({"survived": 5, "cleared": 5, "unclear": 5}) is None  # too small


PLANNER = yaml.safe_load((ROOT / "config/rivers.yaml").read_text())["planner"]


def season_dates(years, step=10):
    return [(date(y, 10, 1) + timedelta(days=d)).isoformat() for y in years for d in range(0, 250, step)]


def test_starts_finds_the_stretches_that_fill_first_every_year():
    dates, n = season_dates(range(2016, 2024)), 30
    day = planner.seasons_of(dates)[1]
    rng = np.random.default_rng(3)
    lag = np.where(np.isin(np.arange(n), [4, 5, 6]), 30, 120) + rng.integers(0, 60, n) * ~np.isin(np.arange(n), [4, 5, 6])
    hy = np.clip((day[:, None] - lag) * 1.0, 0, 90)
    out = planner.starts(dates, hy, np.ones(n, bool), PLANNER["starts"])
    assert out["ok"] and {4, 5, 6} <= {r["segment"] for r in out["stretches"]}
    assert all(r["early"] <= out["seasons"] for r in out["stretches"])


def test_starts_names_nothing_when_the_order_is_random():
    dates, n = season_dates(range(2016, 2024)), 30
    season, day = planner.seasons_of(dates)
    rng = np.random.default_rng(3)
    lag = {y: rng.integers(30, 200, n) for y in set(season.tolist())}
    hy = np.array([np.clip(d - lag[int(y)], 0, 90) for y, d in zip(season, day)], float)
    out = planner.starts(dates, hy, np.ones(n, bool), PLANNER["starts"])
    assert not out["ok"] and out["why"] == "weak" and "stretches" not in out


def spreading_river(years, spread):
    """Weed at two sites: a full, closed-in mat (2-9, no open water) and young patches (30-39) beside open water."""
    dates, n = season_dates(years), 60
    day = planner.seasons_of(dates)[1]
    hy = np.zeros((len(dates), n))
    hy[:, 2:10] = 97
    for k in range(30, 40, 2):
        hy[:, k] = 25
        hy[:, k + 1] = np.clip(day * 0.3, 0, 90) if spread else 0
    touch = np.abs(np.subtract.outer(np.arange(n), np.arange(n))) == 1
    return dates, hy, np.full(n, 4.0), touch


def test_plan_puts_spreading_patches_before_the_biggest_and_needs_the_test_to_pass():
    n, none = 60, lambda i: np.zeros(60, bool)
    dates, hy, area, touch = spreading_river(range(2016, 2024), True)
    k = next(i for i, d in enumerate(dates) if d > "2023-12-15")  # look on a day inside the season
    dates, hy = dates[:k], hy[:k]
    out = planner.plan(dates, hy, hy, area, touch, np.ones(n, bool), none, PLANNER["plan"])
    assert out["ok"] and out["active"] and out["times_average_low"] > 1 > out["biggest_times_average"]
    assert all(30 <= r["segment"] < 40 for r in out["stretches"][:5])
    # Same answer every time, and a stretch with an unconfirmed jump or low confidence is never listed.
    assert out == planner.plan(dates, hy, hy, area, touch, np.ones(n, bool), none, PLANNER["plan"])
    usable = np.arange(n) != 30
    less = planner.plan(dates, hy, hy, area, touch, usable, lambda i: np.arange(n) == 32, PLANNER["plan"])
    assert less["ok"] and not {30, 32} & {r["segment"] for r in less["stretches"]}
    # Nothing ever spreads: there is nothing to test the order on, so no list.
    dates, hy, area, touch = spreading_river(range(2016, 2024), False)
    flat = planner.plan(dates, hy, hy, area, touch, np.ones(n, bool), none, PLANNER["plan"])
    assert not flat["ok"] and "stretches" not in flat


def test_outlook_gives_no_number_when_monsoon_is_due():
    dates = [f"2026-05-{d:02d}" for d in range(1, 31, 3)] + ["2026-06-02"]
    hy = np.full((len(dates), 2), 20.0)
    look, segs = run.outlook(dates, hy, [20.0] * len(dates), {"horizon_days": 14, "alert_pct": 30})
    assert look["monsoon"] is True and "river" not in look
    assert segs == [None, None]


@pytest.mark.parametrize("path", sorted(p for p in (ROOT / "web/data").glob("*.json") if not p.name.startswith(("roadside", "city"))),
                         ids=lambda p: p.name)
def test_published_dashboard_data_is_complete(path):
    """The files the dashboard reads have the fields it relies on."""
    data = json.loads(path.read_text())
    if path.name == "index.json":
        assert data["rivers"] and all({"id", "name", "latest_date"} <= set(r) for r in data["rivers"])
        return
    for key in ("river", "latest_date", "series", "segments", "segment_history", "regions", "uncertainty"):
        assert key in data, key
    assert all(s["range"][0] <= s["hyacinth_pct"] + 0.05 and s["hyacinth_pct"] <= s["range"][1] + 0.05
               for s in data["series"])
    sh = data["segment_history"]
    assert len(sh["dates"]) == len(sh["hyacinth_pct"]) == len(data["series"])
    for f in data["segments"]["features"]:
        p = f["properties"]
        if p["measurable"]:
            assert p["confidence"] in ("high", "medium", "low")
            assert p["range"][0] <= p["hyacinth_pct"] <= p["range"][1] + 0.05


CLEANUP = {"min_before": 20, "drop_pts": 15, "rain_mm": 25, "river_wide_share": 0.3, "drift_stretches": 2,
           "drift_share": 0.5}


def test_cleanup_events_label_cause_and_regrowth():
    dates = [f"2026-02-{d:02d}" for d in (1, 6, 11, 16, 21, 26)]
    hy = np.full((len(dates), 10), 30.0)  # 10 stretches steady at 30%: plenty with weed, none dropping
    hy[:, 0] = [40, 5, 4, 6, 25, 30]      # lasting drop, back to half its level after 15 days
    hy[:, 1] = [40, 5, 38, 39, 40, 41]    # dips and bounces straight back: not lasting
    dry = {f"2026-01-{d:02d}": 0.0 for d in range(25, 32)} | {f"2026-02-{d:02d}": 0.0 for d in range(1, 29)}
    ev = run.cleanup_events(dates, hy, {}, dry, CLEANUP)
    assert [(e["segment"], e["from"], e["to"], e["cause"]) for e in ev] == [(0, "2026-02-01", "2026-02-06", "removal")]
    assert ev[0]["confirmed"] and ev[0]["regrowth_days"] == 15
    assert run.cleanup_events(dates, hy, {}, dry | {"2026-02-03": 40.0}, CLEANUP)[0]["cause"] == "rain"
    # A day with no rainfall figure yet: the cause stays unknown rather than "clean-up".
    assert run.cleanup_events(dates, hy, {}, {k: v for k, v in dry.items() if k != "2026-02-03"}, CLEANUP)[0]["cause"] == "unknown"
    # Drift: the next stretch downstream gains what stretch 0 lost.
    moved = hy.copy()
    moved[:, 1] = [10, 40, 38, 30, 30, 30]
    assert run.cleanup_events(dates, moved, {}, dry, CLEANUP)[0]["cause"] == "drift"
    # Two neighbouring stretches cleared over the same days: one operation.
    both = hy.copy()
    both[:, 1] = [35, 4, 4, 5, 20, 30]
    ev = run.cleanup_events(dates, both, {}, dry, CLEANUP)
    assert [e["cause"] for e in ev] == ["removal", "removal"] and len({e["operation"] for e in ev}) == 1
    assert all(e["confirmed_cleanup"] for e in ev)  # 2 neighbouring stretches, both still low next image
    assert not run.cleanup_events(dates, hy, {}, dry, CLEANUP)[0]["confirmed_cleanup"]  # one stretch only
    hy[:, 2:6] = np.array([40, 5, 5, 5, 5, 5])[:, None]  # 5 of 10 drop together: river-wide
    assert {e["cause"] for e in run.cleanup_events(dates, hy, {}, dry, CLEANUP)} == {"river_wide"}


@pytest.mark.parametrize("script", sorted((ROOT / "web").glob("*.js")), ids=lambda p: p.name)
def test_dashboard_scripts_parse(script):
    """A stray quote in a translation once broke the whole page; catch that before deploy."""
    import shutil
    import subprocess
    if not shutil.which("node"):
        pytest.skip("node not installed")
    r = subprocess.run(["node", "--check", str(script)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def test_direction_agreement_counts_only_real_changes():
    d = [f"2026-01-{i:02d}" for i in range(1, 30, 4)]  # 8 dates, 4 days apart
    s2 = [10, 20, 10, 20, 21, 10, 20, 10]          # step 20 -> 21 is noise: not counted
    other = [12, 25, 14, 22, 30, 15, 13, 11]       # wrong way only on the 10 -> 20 step before last
    r = run.direction_agreement(list(zip(d, s2, other)))
    assert r == {"share": round(5 / 6, 3), "changes": 6}
    far = [("2026-01-01", 10, 10), ("2026-06-01", 30, 30)] * 3  # months apart: not compared
    assert run.direction_agreement(sorted(far)) is None


def test_planted_mat_mixing_and_area():
    import synthetic_test as st
    # A pixel without mat keeps its value; a fully covered one reads as the mat.
    assert st.mixed_ndvi(0.0, 0.85, -0.2, 0.35, 0.10) == pytest.approx(-0.2)
    assert st.mixed_ndvi(1.0, 0.85, -0.2, 0.35, 0.10) == pytest.approx(0.85)
    # A bright mat weighs more than its share: 20% cover already reaches the 0.3 threshold.
    assert st.mixed_ndvi(0.2, 0.85, -0.2, 0.35, 0.10) == pytest.approx(0.29, abs=0.01)
    river = np.zeros((40, 40), bool)
    river[15:25, :] = True  # a 100 m wide channel
    cover = st.plant(river, np.random.default_rng(0), 1000, (20, 20))
    assert sum(cover.values()) * 100 == pytest.approx(1000, abs=4)  # planted area, to the 2 m grid
    assert all(river[r, c] and 0 < f <= 1 for (r, c), f in cover.items())  # only on the river


def test_alerts_above_spread_cleanup_and_unconfirmed():
    dates = [f"2026-03-{d:02d}" for d in (1, 6, 11, 16, 21, 26)]
    hy = np.full((6, 4), 5.0)
    hy[:, 0] = [5, 10, 35, 36, 35, 34]   # crosses 30% on 11 Mar
    hy[:, 1] = [5, 22, 23, 22, 21, 22]   # jumps 17 points on 6 Mar
    hy[:, 2] = [5, 25, 26, 26, 27, 26]   # same, but a low-confidence stretch
    hy[:, 3] = [5, 5, 5, 5, 5, 40]       # latest jump, not confirmed yet
    conf = {0: ("high", []), 1: ("medium", []), 2: ("low", []), 3: ("high", [])}
    events = [{"segment": 0, "from": "2026-03-21", "to": "2026-03-26", "before": 35, "after": 10, "cause": "removal",
               "operation": 0}]
    got = run.alerts(dates, hy, np.array([False, False, False, True]), conf, events, {"days": 120, "spread_pts": 15}, 30)
    assert [(a["date"], a["type"], a["segment"]) for a in got] == [
        ("2026-03-26", "cleanup", 0), ("2026-03-11", "above", 0), ("2026-03-06", "spread", 1)]


def test_muddier_stretch_and_rain_check():
    dates = [f"2026-01-{d:02d}" for d in range(1, 31)]
    # 12 stretches; stretch 3 is redder (higher NDTI) than the rest every day.
    seg = lambda k: [0.0, -0.10 + (0.06 if k == 3 else 0.001 * k), 0, 0, 0.0, 50]
    history = {"dates": {d: {"segments": [seg(k) for k in range(12)], "mean_ndti": -0.1} for d in dates}}
    for d in ("2026-01-19", "2026-01-20", "2026-01-21"):  # within 3 days of the rain: muddier
        history["dates"][d]["mean_ndti"] = -0.05
    rain = {d: 0.0 for d in dates} | {"2026-01-19": 30.0}
    cfg = {"dry_mm": 1, "dry_days": 7, "min_water_px": 20, "min_readings": 10, "wet_mm": 10, "min_wet": 1}
    dry = run.dry_days(dates, rain, cfg)
    assert "2026-01-20" not in dry and "2026-01-10" in dry
    m = run.muddier_stretches(dates, history, dry, cfg)
    assert m[3]["share_above"] == 1.0 and m[3]["median_diff"] > 0.04
    assert m[0]["share_above"] == 0.0
    rc = run.muddy_rain_check(dates, history, rain, dry, cfg)
    assert rc["share_muddier"] == 1.0 and rc["median_change"] == pytest.approx(0.05)


def test_ward_table_weights_by_area_and_needs_enough_seen():
    dates = ["2025-03-01", "2025-09-20", "2026-02-20", "2026-03-01"]
    hy = np.array([[10.0, 30.0, 5.0],
                   [np.nan, np.nan, np.nan],
                   [20.0, 2.0, 5.0],
                   [20.0, np.nan, 5.0]])
    seg_px = np.array([100, 300, 100])
    regions = [(["pmc"], ["A"]), (["pmc", "pcmc"], ["A", "Z"]), (["pcmc"], ["Z"])]  # stretch 1 on the border
    conf = {0: ("high", []), 1: ("low", []), 2: ("high", [])}
    events = [{"segment": 0, "cause": "removal", "to": "2026-02-20", "regrowth_days": 30, "operation": 0,
               "confirmed_cleanup": False},
              {"segment": 0, "cause": "rain", "to": "2026-02-20", "regrowth_days": 5, "operation": None}]
    cfg = {"min_seen": 0.5, "now_days": 30, "year_window": 21, "min_images": 2, "min_regrowth": 1,
           "ranked_reliable": 0.5, "segment_km": 0.5}
    rows = {(r["region"], r["ward"]): r for r in run.ward_table(dates, hy, seg_px, regions, conf, events, cfg)}
    a, z = rows[("pmc", "A")], rows[("pcmc", "Z")]
    # Now: stretch 0 at 20% (100 px), stretch 1 last seen 2026-02-20 at 2% (300 px), both within 30 days.
    assert a["now"] == pytest.approx((20 * 100 + 2 * 300) / 400, abs=0.05)
    assert a["last_year"] == pytest.approx((10 * 100 + 30 * 300) / 400, abs=0.05)  # 2025-03-01 readings
    assert a["cleanups"] == 1 and a["cleanups_12m"] == 1 and a["regrowth_days"] == 30  # rain drops don't count
    assert a["reliable"] == 0.25 and a["ranked"] is False   # most of its river is the low-confidence stretch
    assert z["segments"] == [1, 2] and z["ranked"] is False
    assert rows[("pmc", "A")]["worst"] == 0


def test_scene_ids_are_the_same_from_either_catalogue():
    from types import SimpleNamespace
    pc = SimpleNamespace(collection_id="sentinel-2-l2a", id="S2A_MSIL2A_20261111T053231_R105_T43QCA_20261111T102104",
                         properties={})
    es = SimpleNamespace(collection_id=run.ES_COLLECTION, id="S2A_T43QCA_20261111T053939_L2A",
                         properties={"s2:product_uri": "S2A_MSIL2A_20261111T053231_N0513_R105_T43QCA_20261111T102104.SAFE"})
    assert run.scene_id(es) == run.scene_id(pc) == pc.id
    assert run.S2_ASSETS["es"].keys() == run.S2_ASSETS["pc"].keys()


def test_inner_pixels_keep_only_20m_inside():
    river = np.zeros((12, 12), bool)
    river[2:10, 2:10] = True  # 80 m square
    inner = run.inner_pixels(river)
    assert inner.sum() == 16 and inner[4:8, 4:8].all()  # 2 pixels (20 m) in from every edge


def test_landsat_standin_line_and_out_of_sample_error(tmp_path, monkeypatch):
    rng = np.random.default_rng(3)
    dates = [f"2026-0{m}-{d:02d}" for m in range(1, 6) for d in (5, 15, 25)] * 2
    dates = sorted(set(f"{d[:8]}{i:02d}" for i, d in enumerate(dates, 1) if i <= 28))
    s2 = rng.uniform(0, 30, len(dates))
    pairs = [{"date": d, "landsat_pct": round(float(v - 3 + rng.normal(0, 1)), 2)} for d, v in zip(dates, s2)]
    (tmp_path / "data/validation").mkdir(parents=True)
    (tmp_path / "data/validation/x-landsat.json").write_text(json.dumps({"pairs": pairs}))
    monkeypatch.setattr(run, "ROOT", tmp_path)
    history = {"dates": {d: {"hyacinth_pct": float(v)} for d, v in zip(dates, s2)}}
    got = run.landsat_standin("x", history, dates, {"min_correlation": 0.7})
    assert got["used"] and got["slope"] == pytest.approx(1, abs=0.05) and got["intercept"] == pytest.approx(3, abs=0.6)
    assert 0.5 < got["error80"] < 2.5  # noise of 1 point, measured out of sample


def test_season_forecast_take_off_peak_and_error():
    dates, pct = [], []
    for y in range(2017, 2024):  # every season takes off on 15 Jan (+/- a week) and peaks mid-April
        for k in range(0, 250, 5):
            d = date(y, 10, 1) + timedelta(days=k)
            take_off = date(y + 1, 1, 15) + timedelta(days=7 * ((y % 3) - 1))
            dates.append(d.isoformat())
            pct.append(0.0 if d < take_off else min(30.0, 2 + (d - take_off).days / 3))
    s = run.season_forecast(dates, pct, {"start_pct": 5, "min_images": 15, "min_seasons": 5})
    assert abs(s["start_day"] - (date(2018, 1, 15) - date(2017, 10, 1)).days) <= 10
    assert s["start_error_days"] <= 10 and s["peak_pct"] == 30.0
    assert s["current"] is None or s["current"]["season"] == 2023


def test_tile_cloud_limit_is_stricter_in_the_monsoon():
    from datetime import date
    from sources import tile_cloud_ok
    det = {"max_scene_cloud": 80, "max_scene_cloud_monsoon": 40}
    assert tile_cloud_ok(date(2026, 11, 29), 47, det)       # dry season: a cloudy tile can be clear over Pune
    assert not tile_cloud_ok(date(2026, 11, 29), 85, det)
    assert not tile_cloud_ok(date(2026, 7, 10), 47, det)    # monsoon: extras proved noisy
    assert tile_cloud_ok(date(2026, 6, 14), 47, det)        # monsoon window starts 15 Jun
    assert tile_cloud_ok(date(2026, 7, 10), 30, {"max_scene_cloud": 40})


def test_weather_summary_finds_a_planted_link_and_no_false_one():
    """Growth that follows temperature is found; growth unrelated to it isn't, and gaps don't count as data."""
    import weather
    rng = np.random.default_rng(1)
    days = [date(2019, 10, 1) + timedelta(days=i) for i in range(365 * 4)]
    temp = {d.isoformat(): 25 + 6 * float(np.sin(i / 20)) for i, d in enumerate(days)}
    rain = {d.isoformat(): 0.0 for d in days}
    seen = [d.isoformat() for d in days[::12]]
    warm = np.cumsum([(temp[d] - 25) * 0.5 for d in seen])
    linked = weather.summary(seen, list(warm), rain, temp, [])
    assert linked["temp_correlation"] > 0.8 and linked["temp_correlation_range"][0] > 0.6
    noise = weather.summary(seen, list(np.cumsum(rng.normal(size=len(seen)))), rain, temp, [])
    assert abs(noise["temp_correlation"]) < 0.3
    assert weather.summary(seen, list(warm), rain, {}, []) is None
    assert weather.spearman([1, 2, 2, 4], [1, 3, 3, 9]) == pytest.approx(1)
