"""Where the weed starts each season, and which stretch to clear first.

Both read only the published cover per stretch, and both are tested on past seasons every time they
run. A water body where the test fails gets no list, only the reason.

- starts: the stretches that are among the first to fill, season after season.
- plan: stretches with weed now, ordered by how much the water around them is likely to gain in the
  next month. Weed spreads to the stretches beside it, so the biggest patch is often the wrong first
  target: it sits where there is little open water left to fill.
"""

from datetime import date

import numpy as np

NEVER = 999


def _ranks(a):
    """Average ranks (ties share one)."""
    _, inv, n = np.unique(a, return_inverse=True, return_counts=True)
    return (np.cumsum(n) - (n - 1) / 2)[inv]


def _corr(a, b):
    return float(np.corrcoef(_ranks(a), _ranks(b))[0, 1]) if np.ptp(a) and np.ptp(b) else None


def seasons_of(dates):
    """(season, days after 1 October) of every date; a season is named after the year it starts in."""
    d = [date.fromisoformat(x) for x in dates]
    s = np.array([x.year - (x.month < 10) for x in d])
    return s, np.array([(x - date(int(y), 10, 1)).days for x, y in zip(d, s)])


def _mean(rows):
    """Column mean over the rows that have a value; NaN where none has."""
    rows = np.asarray(rows, float)
    n = np.isfinite(rows).sum(0)
    return np.where(n > 0, np.nansum(rows, axis=0) / np.maximum(n, 1), np.nan)


def starts(dates, hy, usable, cfg):
    """Which stretches fill first. A stretch "starts" on the first of two readings in a row, at most
    45 days apart, at cfg start_pct or more; the early ones are the first cfg early_share of all."""
    season, day = seasons_of(dates)
    cols = np.nonzero(usable)[0]
    if len(cols) < cfg["min_stretches"]:
        return {"ok": False, "why": "few"}

    def onset(y):
        on = np.full(len(cols), NEVER)
        rows = np.nonzero((season == y) & (day <= 257))[0]  # to 15 June
        for c, k in enumerate(cols):
            v = [(int(day[i]), hy[i, k]) for i in rows if np.isfinite(hy[i, k])]
            on[c] = next((a for (a, x), (b, z) in zip(v, v[1:])
                          if x >= cfg["start_pct"] and z >= cfg["start_pct"] and b - a <= 45), NEVER)
        return on

    now = int(season[-1])
    past = [int(y) for y in np.unique(season)
            if (y < now or day[-1] > 257) and ((season == y) & (day <= 257)).sum() >= cfg["min_images"]]
    if len(past) < cfg["min_seasons"]:
        return {"ok": False, "why": "few"}
    on = np.array([onset(y) for y in past])
    n_early = max(3, int(cfg["early_share"] * len(cols)))
    early = np.array([(o <= np.sort(o)[n_early - 1]) & (o < NEVER) for o in on])
    # The test: predict each season's early stretches from all the other seasons.
    rho, lift = [], []
    for i in range(len(past)):
        usual = np.mean([_ranks(o) for j, o in enumerate(on) if j != i], axis=0)
        r = _corr(usual, on[i])
        if r is not None and early[i].any():
            rho.append(r)
            lift.append(early[i][np.argsort(usual, kind="stable")[:n_early]].mean() / early[i].mean())
    if len(rho) < cfg["min_seasons"]:
        return {"ok": False, "why": "few"}
    out = {"seasons": len(past), "start_pct": cfg["start_pct"], "correlation": round(float(np.mean(rho)), 2),
           "times_chance": round(float(np.mean(lift)), 1)}
    if np.mean(rho) < cfg["min_correlation"] or np.mean(lift) < cfg["min_times_chance"]:
        return {**out, "ok": False, "why": "weak"}
    this = onset(now) if now not in past else np.full(len(cols), NEVER)
    rows = []
    for c, k in enumerate(cols):
        n = int(early[:, c].sum())
        if n >= max(3, len(past) / 3):
            reached = on[:, c][on[:, c] < NEVER]
            rows.append({"segment": int(k), "early": n, "day": int(np.median(reached)),
                         "this_season": int(this[c]) if this[c] < NEVER else None})
    rows.sort(key=lambda r: (-r["early"], r["day"], r["segment"]))
    return {**out, "ok": bool(rows), "why": None if rows else "weak", "season": now, "stretches": rows[:cfg["show"]]}


def plan(dates, hy_seen, hy, area_ha, touch, usable, unconfirmed, cfg):
    """Order the stretches with weed by the growth to expect around each within a month.

    Score: the sum of two ranks. (1) How much weed is there times the open water in the stretch and the
    ones it touches (touch: bool matrix): both are needed for it to spread. (2) How much those same stretches
    gained at this time of year in the other seasons. A stretch whose newest reading is a sudden jump
    waits for the next image, as in the dashboard's "worst now" list (unconfirmed(i): those on date i).
    The test replays every past date (at least two weeks apart) with what could be seen that day
    (hy_seen keeps readings later found to be one-off jumps) and measures what really grew (hy has them
    removed). It passes when the area around the top picks gained clearly more than around the average
    stretch with weed, and more than around the biggest patches, with whole seasons redrawn for the range.
    """
    season, day = seasons_of(dates)
    t = np.array([date.fromisoformat(d).toordinal() for d in dates])
    around = touch | np.eye(len(area_ha), dtype=bool)
    first, final = cfg["from_day"], cfg["to_day"]
    hy_seen, hy = (np.where(usable, m, np.nan) for m in (hy_seen, hy))

    def order(i):
        """(candidates best first, biggest first, cover now, open water around, ha) as seen on date i."""
        cover = np.zeros(len(area_ha))
        for j in np.nonzero((t <= t[i]) & (t > t[i] - 30))[0]:  # oldest first: the newest reading wins
            cover = np.where(np.isfinite(hy_seen[j]), hy_seen[j], cover)
        ha = cover * area_ha / 100
        room = around @ (area_ha * usable - ha)
        gains = []
        for y in np.unique(season[season != season[i]]):
            a = (season == y) & (np.abs(day - day[i]) <= 10)
            b = (season == y) & (np.abs(day - day[i] - 30) <= 10)
            if a.any() and b.any():
                gains.append(_mean(hy[b]) - _mean(hy[a]))
        usual = np.nan_to_num(_mean(gains)) if len(gains) >= 3 else np.zeros(len(area_ha))
        usual = around @ (np.maximum(usual, 0) * area_ha / 100)
        cand = np.nonzero(usable & ~unconfirmed(i) & (cover >= cfg["min_pct"]) & (ha >= cfg["min_ha"]))[0]
        if not len(cand):
            return cand, cand, cover, room, ha
        # Rounded, so that every machine breaks ties the same way.
        score = _ranks(np.round((cover / 100 * room)[cand], 6)) + _ranks(np.round(usual[cand], 6))
        return cand[np.argsort(-score, kind="stable")], cand[np.argsort(-np.round(ha[cand], 6), kind="stable")], cover, room, ha

    top, replays, used = cfg["top"], [], None
    for i in range(len(t)):
        if not first <= day[i] <= final or (used is not None and t[i] - used < 14):
            continue
        near = np.nonzero((t >= t[i] + 20) & (t <= t[i] + 45))[0]
        if not len(near):
            continue
        j = near[np.argmin(np.abs(t[near] - t[i] - 30))]
        ours, biggest, cover, _, _ = order(i)
        if len(ours) < cfg["min_candidates"]:
            continue
        gained = around @ (np.maximum(np.where(np.isfinite(hy[j]), hy[j] - cover, 0), 0) * area_ha / 100)
        usual = gained[ours].mean()
        if usual <= 0:
            continue
        used = t[i]
        replays.append((season[i], gained[ours[:top]].mean() / usual, gained[biggest[:top]].mean() / usual,
                        gained[ours[:top]].mean(), gained[biggest[:top]].mean()))
    r = np.array(replays, float).reshape(-1, 5)
    ys = np.unique(r[:, 0])
    out = {"replays": len(r), "seasons": len(ys), "top": top, "from_day": first, "to_day": final}
    if len(r) < cfg["min_replays"] or len(ys) < cfg["min_seasons"]:
        return {**out, "ok": False, "why": "few"}
    rng = np.random.default_rng(0)
    draws = []
    for _ in range(1000):
        x = np.concatenate([r[r[:, 0] == y] for y in rng.choice(ys, len(ys))])
        draws.append((x[:, 1].mean(), (x[:, 1] - x[:, 2]).mean()))
    low, better = np.percentile(draws, 5, axis=0)
    out |= {"times_average": round(float(r[:, 1].mean()), 2), "times_average_low": round(float(low), 2),
            "biggest_times_average": round(float(r[:, 2].mean()), 2),
            "gain_ha": round(float(r[:, 3].mean()), 1), "biggest_gain_ha": round(float(r[:, 4].mean()), 1)}
    if low < cfg["min_times_average"] or better <= 0:
        return {**out, "ok": False, "why": "weak"}
    active = bool(first <= day[-1] <= final)
    rows = []
    if active:
        ours, _, cover, room, ha = order(len(t) - 1)
        rows = [{"segment": int(k), "pct": round(float(cover[k]), 1), "ha": round(float(ha[k]), 1),
                 "room_ha": round(float(room[k]), 1)} for k in ours]
    return {**out, "ok": True, "why": None, "active": active, "stretches": rows}
