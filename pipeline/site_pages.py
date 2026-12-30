"""Everything the site serves that is made from the published data and not kept in git:

  web/download/<id>.zip   every date, stretch and event of a water body, with a column guide
  web/preview/<id>.png    the picture WhatsApp, X and others show beside a link (all.png: every water body)
  web/places/<slug>.html  a plain page per water body and per ward, so searches can find them
  web/sitemap.xml         all pages, for search engines

Reads only web/data/ and config/, so it needs no satellite access. The scheduled workflow runs it after the
data is committed and before the site is uploaded; run it locally to see the pages:

  uv run --group site python pipeline/site_pages.py
"""

import csv
import io
import json
import re
import shutil
import zipfile
from datetime import date, timedelta
from html import escape
from pathlib import Path

import yaml
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
SITE = "https://rig-consultancy.github.io/river-watch/"
DOI = "10.5281/zenodo.24490437"
GENERATED = ("download", "preview", "places")

GUIDE = """River Watch data: {name}
Figures up to {latest}. {site}

FILES
dates.csv           one row per satellite image: the whole water body
stretches.csv       one row per image and stretch (500 m of river, or a square zone of a lake)
stretch-list.csv    where each stretch is and how far its figures can be trusted
events.csv          sharp drops in weed, with the likely cause
landsat-check.csv   the same day seen by Landsat 8/9, an independent satellite
stretches.geojson   the map of the stretches (WGS 84)

COLUMNS
dates.csv
  date              day of the image (YYYY-MM-DD)
  weed_pct          share of the water surface covered by floating weed, %
  weed_low, weed_high  likely range of weed_pct
  weed_km2          the covered area, square kilometres
  open_water_pct    share that is open water, %
  muddiness_ndti    mean (red - green) / (red + green) over open water; higher is muddier
  clear_share       share of the water seen without cloud, 0-1
  sentinel2_image   ESA product name of the image
stretches.csv
  date, stretch     stretch numbers are those of stretch-list.csv
  weed_pct          share of the stretch covered, %; empty when cloud hid it
  one_off_jump      1 when the reading jumps away from both neighbouring images: treat with care
stretch-list.csv
  stretch, place, km_from_place, wards
  confidence        high, medium, low; empty when the stretch can't be measured
events.csv
  from, to          the images before and after the drop
  before_pct, after_pct
  likely_cause      removal (probable clean-up), rain, river_wide, drift, unknown. Worked out from the
                    images and rainfall. It is not a record of work done.
  days_to_half      days until weed was back at half its earlier level; empty if not seen
  rain_mm           rain between the two images, mm (NASA POWER, a cell about 50 km wide)
landsat-check.csv
  date, sentinel2_pct, landsat_pct   both over the same inner water pixels, so sentinel2_pct can differ
                    from weed_pct in dates.csv

READ THIS FIRST
Weed cover is estimated from 10 m satellite pixels and has not been checked by measurements on the water.
Green floating cover is counted whatever the plant. Method, accuracy and limits: {site}method.html

CITE AS
RIG Consultancy ({year}). River Watch: automated Sentinel-2 monitoring of water hyacinth and muddy water
on Pune's rivers. https://doi.org/{doi}. {name}, figures up to {latest}.

TERMS
dates.csv, stretches.csv, events.csv, landsat-check.csv: (c) RIG Consultancy, Creative Commons Attribution
4.0 (CC BY 4.0), https://creativecommons.org/licenses/by/4.0/
You may share and adapt them, also commercially, if you give credit, link the licence and say what you
changed. Credit: "River Watch, RIG Consultancy, https://doi.org/{doi}".
stretches.geojson, stretch-list.csv: built on OpenStreetMap outlines and place names, so available under the
Open Database License (ODbL) 1.0, https://opendatacommons.org/licenses/odbl/1-0/
Credit also "(c) OpenStreetMap contributors".
Contains modified Copernicus Sentinel data. Landsat: USGS/NASA. Ward boundaries: DataMeet (PMC 2022: SeerMaps for Nikhil VJ, MIT; PCMC: CC BY-SA 2.5 India).
"""


def table(header, rows):
    f = io.StringIO()
    w = csv.writer(f, lineterminator="\n")
    w.writerow(header)
    w.writerows(rows)
    return f.getvalue()


def stretch_label(p, kind):
    if kind == "lake":
        return f"Zone {p['id'] + 1}" + (f", near {p['place']}" if p.get("place") else "")
    n = p.get("nearest")
    return f"Near {p['place']}" if p.get("place") else f"{n['km']} km from {n['name']}" if n else f"Stretch {p['id'] + 1}"


def dataset(d):
    """The files of one water body's download, as {name: text}."""
    sh, props = d["segment_history"], [f["properties"] for f in d["segments"]["features"]]
    jumps = {tuple(x) for x in sh["one_off"]}
    return {
        "README.txt": GUIDE.format(name=d["river"]["name"], latest=d["latest_date"], site=SITE, doi=DOI,
                                   year=d["latest_date"][:4]),
        "dates.csv": table(["date", "weed_pct", "weed_low", "weed_high", "weed_km2", "open_water_pct", "muddiness_ndti",
                            "clear_share", "sentinel2_image"],
                           [[s["date"], s["hyacinth_pct"], *s["range"], s["hyacinth_km2"], s["open_water_pct"],
                             s["mean_ndti"], s["valid_fraction"], s["scene"]] for s in d["series"]]),
        "stretches.csv": table(["date", "stretch", "weed_pct", "one_off_jump"],
                               [[day, k + 1, v, int((i, k) in jumps)] for i, day in enumerate(sh["dates"])
                                for k, v in enumerate(sh["hyacinth_pct"][i])]),
        "stretch-list.csv": table(["stretch", "place", "km_from_place", "wards", "confidence"],
                                  [[p["id"] + 1, p.get("place") or (p.get("nearest") or {}).get("name"),
                                    None if p.get("place") else (p.get("nearest") or {}).get("km"), " / ".join(p["wards"]),
                                    p.get("confidence") if p["measurable"] else None] for p in props]),
        "events.csv": table(["stretch", "from", "to", "before_pct", "after_pct", "likely_cause", "days_to_half", "rain_mm"],
                            [[e["segment"] + 1, e["from"], e["to"], e["before"], e["after"], e["cause"],
                              e.get("regrowth_days"), e.get("rain_mm")] for e in d["cleanup_events"]]),
        "landsat-check.csv": table(["date", "sentinel2_pct", "landsat_pct"],
                                   [[x["date"], x["sentinel2_pct"], x["landsat_pct"]] for x in d["landsat_check"]["series"]]),
        "stretches.geojson": json.dumps(d["segments"], ensure_ascii=False, separators=(",", ":")),
    }


# ---------- pictures ----------
INK, SOFT, PAPER, BLUE = "#0f1c24", "#5b6870", "#f6f4ee", "#2a78d6"
COVER = [(5, "#4b9bc8"), (15, "#ec8a5e"), (30, "#e0602c"), (50, "#b8451a"), (101, "#7f2c0e")]  # the map's colours


def cover_color(v):
    return next(c for top, c in COVER if v < top)


def font(size):
    return ImageFont.load_default(size)


def nice_date(d):
    x = date.fromisoformat(d)
    return f"{x.day} {x:%b %Y}"


MONTHS_MR = "जाने फेब्रु मार्च एप्रिल मे जून जुलै ऑग सप्टें ऑक्टो नोव्हें डिसें".split()


def date_mr(d):
    x = date.fromisoformat(d)
    return f"{x.day} {MONTHS_MR[x.month - 1]} {x.year}"


def picture_all(bodies):
    """Every water body's latest cover as a bar, 1200 x 630."""
    im = Image.new("RGB", (1200, 630), PAPER)
    g = ImageDraw.Draw(im)
    g.text((60, 44), "River Watch", font=font(58), fill=INK)
    g.text((60, 118), "Weed cover on Pune's rivers and lakes, from satellite images", font=font(29), fill=SOFT)
    top, bottom = 182, 566
    row = (bottom - top) / len(bodies)
    for i, d in enumerate(bodies):
        y, s = top + row * i, d["series"][-1]
        h = min(30, row * 0.6)
        g.text((60, y + row / 2), d["river"]["name"], font=font(27), fill=INK, anchor="lm")
        x0, full = 500, 520
        g.rounded_rectangle((x0, y + row / 2 - h / 2, x0 + full, y + row / 2 + h / 2), 5, fill="#e6e3da")
        w = full * s["hyacinth_pct"] / 100
        if w >= 1:
            g.rounded_rectangle((x0, y + row / 2 - h / 2, x0 + max(w, 6), y + row / 2 + h / 2), min(5, max(w, 6) / 2), fill=cover_color(s["hyacinth_pct"]))
        g.text((x0 + full + 20, y + row / 2), f"{s['hyacinth_pct']:.1f}%", font=font(29), fill=INK, anchor="lm")
    g.text((60, 598), f"Latest image {nice_date(max(d['latest_date'] for d in bodies))}. Sentinel-2 (Copernicus).", font=font(21), fill=SOFT, anchor="lm")
    return im


def picture_one(d):
    """One water body: the latest figure and its last 12 months, 1200 x 630."""
    s, last = d["series"], d["series"][-1]
    im = Image.new("RGB", (1200, 630), PAPER)
    g = ImageDraw.Draw(im)
    g.text((60, 48), "River Watch", font=font(28), fill=BLUE)
    g.text((60, 92), d["river"]["name"], font=font(54), fill=INK)
    g.text((60, 172), f"{last['hyacinth_pct']:.1f}%", font=font(118), fill=INK)
    wide = g.textlength(f"{last['hyacinth_pct']:.1f}%", font=font(118))
    g.text((60 + wide + 28, 222), "of the water covered by weed", font=font(30), fill=INK)
    g.text((60 + wide + 28, 262), f"satellite image of {nice_date(last['date'])}", font=font(26), fill=SOFT)
    since = (date.fromisoformat(last["date"]) - timedelta(days=365)).isoformat()
    pts = [(date.fromisoformat(p["date"]).toordinal(), p["hyacinth_pct"]) for p in s if p["date"] >= since]
    x0, x1, y0, y1 = 60, 1080, 556, 356
    t0, t1 = pts[0][0], pts[-1][0]
    top = next(v for v in (5, 10, 20, 40, 60, 80, 100) if v >= max(v for _, v in pts))
    at = lambda p: (x0 + (p[0] - t0) / max(1, t1 - t0) * (x1 - x0), y0 - p[1] / top * (y0 - y1))
    for v in (0, top):
        g.line((x0, at((t0, v))[1], x1, at((t0, v))[1]), fill="#d9d5ca", width=2)
        g.text((x1 + 14, at((t0, v))[1]), f"{v}%", font=font(22), fill=SOFT, anchor="lm")
    for a, b in zip(pts, pts[1:]):
        if b[0] - a[0] <= 45:  # no line across the monsoon's gap
            g.line((*at(a), *at(b)), fill=BLUE, width=5)
    x, y = at(pts[-1])
    g.ellipse((x - 9, y - 9, x + 9, y + 9), fill=BLUE, outline=PAPER, width=3)
    g.text((x0, 594), nice_date(date.fromordinal(t0).isoformat()), font=font(22), fill=SOFT, anchor="lm")
    g.text((x1, 594), nice_date(last["date"]), font=font(22), fill=SOFT, anchor="rm")
    return im


# ---------- pages ----------
def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def pct(v):
    return "no clear view" if v is None else f"{v:.1f}%"


def page(path, title, desc, body, image, data=None):
    url = SITE + "places/" + ("" if path == "index.html" else path)
    ld = f'<script type="application/ld+json">{json.dumps(data, ensure_ascii=False).replace("<", chr(92) + "u003c")}</script>\n' if data else ""
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)}</title>
<meta name="description" content="{escape(desc)}">
<link rel="canonical" href="{url}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="River Watch">
<meta property="og:title" content="{escape(title)}">
<meta property="og:description" content="{escape(desc)}">
<meta property="og:url" content="{url}">
<meta property="og:image" content="{SITE}preview/{image}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="../icons/icon-192.png">
<link rel="stylesheet" href="../style.css">
<link rel="stylesheet" href="../report.css">
{ld}</head>
<body class="report">
<main class="sheet method">
<p><a href="../">River Watch</a> · <a href="./">All rivers, lakes and wards</a></p>
{body}
<p class="credits">Contains modified Copernicus Sentinel data. River outlines and place names © OpenStreetMap contributors. Ward boundaries: DataMeet. <a href="../method.html">Method and accuracy</a>.</p>
</main>
<script src="../count.js" defer></script>
</body>
</html>
"""


def rows_html(head, rows):
    return ('<div class="table-scroll"><table><thead><tr>' + "".join(f"<th>{escape(h)}</th>" for h in head) + "</tr></thead><tbody>" +
            "".join("<tr>" + "".join(f"<td>{c}</td>" for c in r) + "</tr>" for r in rows) + "</tbody></table></div>")


def year_ago(series, latest):
    """The reading nearest to a year before, within 3 weeks."""
    want = date.fromisoformat(latest) - timedelta(days=365)
    near = min(series, key=lambda s: abs(date.fromisoformat(s["date"]) - want))
    return near if abs(date.fromisoformat(near["date"]) - want).days <= 21 else None


def body_page(d, ward_pages):
    r, s, last = d["river"], d["series"], d["series"][-1]
    name, ago = r["name"], year_ago(d["series"], d["latest_date"])
    kind = "lake" if r.get("kind") == "lake" else "river"
    props = [f["properties"] for f in d["segments"]["features"]]
    worst = sorted((p for p in props if p["measurable"] and p["confidence"] != "low" and p["hyacinth_pct"] is not None),
                   key=lambda p: -p["hyacinth_pct"])[:8]
    desc = (f"{last['hyacinth_pct']:.1f}% of {name} was covered by floating weed (likely water hyacinth) on "
            f"{nice_date(last['date'])}, measured from Sentinel-2 satellite images. Worst places, past seasons and data to download.")
    peaks = [x for x in (d.get("season") or {}).get("seasons", []) if x["complete"] and x["peak_pct"] is not None]
    body = f"""<h1>Water hyacinth on {escape(name)}</h1>
<p class="lead"><strong>{last['hyacinth_pct']:.1f}%</strong> of the water was covered by floating weed on {nice_date(last['date'])} (likely between {last['range'][0]:.1f}% and {last['range'][1]:.1f}%).{f" A year earlier it was {ago['hyacinth_pct']:.1f}% ({nice_date(ago['date'])})." if ago else ""}</p>
<p lang="mr">{escape(r.get('name_mr') or name)}: {date_mr(last['date'])} रोजीच्या उपग्रह छायाचित्रानुसार {last['hyacinth_pct']:.1f}% पाण्यावर जलपर्णी. <a href="../?river={r['id']}&amp;lang=mr">मराठीत पाहा</a></p>
<p><a class="btn" href="../?river={r['id']}">Open the live map</a> <a class="btn" href="../download/{r['id']}.zip" download>Download the data (ZIP)</a> <a class="btn" href="../report.html?river={r['id']}">Monthly report</a></p>
<p class="credits">Data: <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>, credit River Watch, RIG Consultancy. The map file and stretch list are ODbL, © OpenStreetMap contributors.</p>
<img src="../preview/{r['id']}.png" alt="Weed cover on {escape(name)} over the last 12 months" width="1200" height="630" style="width:100%;height:auto;border-radius:8px">
<h2>Where it is worst now</h2>
{rows_html(["Place", "Weed cover", "Image"], [[escape(stretch_label(p, kind)), pct(p['hyacinth_pct']), nice_date(p['date'])] for p in worst])}
"""
    if peaks:
        body += "<h2>Past seasons</h2>\n" + rows_html(["Season", "Weed took off", "Peak", "Cover at the peak"],
            [[f"{x['season']}–{(x['season'] + 1) % 100:02d}", nice_date(x["start"]) if x["start"] else "–", nice_date(x["peak_date"]), pct(x["peak_pct"])] for x in reversed(peaks)]) + "\n"
    if ward_pages:
        body += "<h2>Wards along it</h2>\n<ul>" + "".join(f'<li><a href="{f}">{escape(n)}</a></li>' for f, n in ward_pages) + "</ul>\n"
    ld = {"@context": "https://schema.org", "@type": "Dataset", "name": f"Weed cover on {name} from Sentinel-2",
          "description": desc, "url": f"{SITE}places/{r['id']}.html", "identifier": f"https://doi.org/{DOI}",
          "creator": {"@type": "Organization", "name": "RIG Consultancy"}, "dateModified": d["latest_date"],
          "temporalCoverage": f"{s[0]['date']}/{last['date']}", "isAccessibleForFree": True,
          "license": "https://creativecommons.org/licenses/by/4.0/",
          "variableMeasured": "Share of the water surface covered by floating vegetation, %",
          "distribution": {"@type": "DataDownload", "encodingFormat": "application/zip", "contentUrl": f"{SITE}download/{r['id']}.zip"}}
    return page(f"{r['id']}.html", f"Water hyacinth on {name}: {last['hyacinth_pct']:.1f}% covered | River Watch", desc, body, f"{r['id']}.png", ld)


def ward_groups(bodies, regions):
    """{(corporation, ward): [(water body, its ward row), ...]} with each ward's page name."""
    out = {}
    for d in bodies:
        for w in d["wards"]:
            out.setdefault((w["region"], w["ward"]), []).append((d, w))
    names = {}
    for region, ward in out:
        f = f"ward-{region}-{slug(ward)}.html"
        assert f not in names.values(), f"two wards would share {f}"
        names[region, ward] = f
    return out, names


def ward_page(region, ward, rows, fname):
    title = f"Ward {ward}, {region['name']}"
    parts = []
    for d, w in rows:
        r, kind = d["river"], d["river"].get("kind", "river")
        props = {f["properties"]["id"]: f["properties"] for f in d["segments"]["features"]}
        link = f"../ward.html?river={r['id']}&amp;ward={escape(region['id'])}:{escape(ward.replace('&', '%26').replace(' ', '%20'))}"
        parts.append(f"""<h2><a href="{r['id']}.html">{escape(r['name'])}</a></h2>
{rows_html(["Weed in this ward", ""], [["Now", pct(w['now'])], ["A year ago", pct(w['last_year'])], ["Average of the last 12 months", pct(w['avg_12m'])],
                               ["Probable clean-ups, 12 months", w['cleanups_12m']]])}
<p>{"" if w['ranked'] else "Most of this ward's water is too narrow or too close to the banks for reliable figures, so it is not ranked. "}{f"Worst place now: {escape(stretch_label(props[w['worst']], kind))}. " if w['worst'] is not None else ""}<a href="{link}">Full ward report</a></p>""")
    nows = [f"{pct(w['now'])} on {d['river']['name']}" for d, w in rows if w["now"] is not None]
    latest = nice_date(max(d["latest_date"] for d, _ in rows))
    desc = f"Floating weed (likely water hyacinth) in {title}: " + (", ".join(nows) if nows else "no clear view lately") + f". Satellite images up to {latest}."
    body = f"<h1>Water hyacinth in {escape(title)}</h1>\n<p class=\"lead\">{escape(desc)}</p>\n" + "\n".join(parts)
    return page(fname, f"Water hyacinth in {title} | River Watch", desc, body, f"{rows[0][0]['river']['id']}.png")


def index_page(bodies, regions, groups, names):
    latest = nice_date(max(d["latest_date"] for d in bodies))
    body = f"<h1>Water hyacinth on Pune's rivers and lakes, place by place</h1>\n<p class=\"lead\">Share of the water covered by floating weed, from satellite images up to {latest}.</p>\n<h2>Rivers and lakes</h2>\n"
    body += rows_html(["Water body", "Weed cover", "Image"], [[f'<a href="{d["river"]["id"]}.html">{escape(d["river"]["name"])}</a>',
                                                               pct(d["series"][-1]["hyacinth_pct"]), nice_date(d["latest_date"])] for d in bodies])
    for region in regions:
        ws = sorted((w for r, w in groups if r == region["id"]), key=lambda w: (int(m.group()) if (m := re.match(r"\d+", w)) else 999, w))
        if ws:
            body += f"\n<h2>Wards: {escape(region['name'])}</h2>\n" + rows_html(["Ward", "Weed now"], [
                [f'<a href="{names[region["id"], w]}">{escape(w)}</a>',
                 "<br>".join(f"{pct(x['now'])} ({escape(d['river']['name'])})" for d, x in groups[region["id"], w])] for w in ws])
    return page("index.html", "Water hyacinth in Pune: every river, lake and ward | River Watch",
                f"Weed cover on {len(bodies)} rivers and lakes and in {len(groups)} wards of Pune and Pimpri-Chinchwad, from satellite images up to {latest}.", body, "all.png")


def main():
    cfg = yaml.safe_load((ROOT / "config/rivers.yaml").read_text())
    bodies = [json.loads((WEB / f"data/{r['id']}.json").read_text()) for r in cfg["rivers"] if not r.get("draft")]
    for name in GENERATED:  # drop pages of wards or water bodies that no longer exist
        shutil.rmtree(WEB / name, ignore_errors=True)
        (WEB / name).mkdir(parents=True)

    for d in bodies:
        rid = d["river"]["id"]
        with zipfile.ZipFile(WEB / f"download/{rid}.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
            for name, text in dataset(d).items():
                z.writestr(f"river-watch-{rid}/{name}", text)
        picture_one(d).save(WEB / f"preview/{rid}.png", optimize=True)
    picture_all(bodies).save(WEB / "preview/all.png", optimize=True)

    groups, names = ward_groups(bodies, cfg["regions"])
    regions = {r["id"]: r for r in cfg["regions"]}
    pages = {"index.html": index_page(bodies, cfg["regions"], groups, names)}
    for d in bodies:
        wards = sorted((names[w["region"], w["ward"]], f"{w['ward']} ({regions[w['region']]['name']})") for w in d["wards"])
        pages[f"{d['river']['id']}.html"] = body_page(d, wards)
    for (region, ward), rows in groups.items():
        pages[names[region, ward]] = ward_page(regions[region], ward, rows, names[region, ward])
    for name, html in pages.items():
        (WEB / "places" / name).write_text(html)

    latest = max(d["latest_date"] for d in bodies)
    urls = ["", "method.html", "city.html", "roadside.html"] + ["places/" + ("" if n == "index.html" else n) for n in pages]
    (WEB / "sitemap.xml").write_text('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
                                     "".join(f"  <url><loc>{SITE}{u}</loc>" + (f"<lastmod>{latest}</lastmod>" if u == "" or u.startswith("places/") else "") + "</url>\n" for u in urls) + "</urlset>\n")
    print(f"{len(bodies)} downloads, {len(bodies) + 1} pictures, {len(pages)} pages")


if __name__ == "__main__":
    main()
