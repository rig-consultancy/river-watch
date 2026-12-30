# River Watch

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.24490437.svg)](https://doi.org/10.5281/zenodo.24490437)

Automatic satellite monitoring of water hyacinth (floating vegetation) and muddy water on Pune's
rivers and lakes from 2017: the Mula-Mutha, Pawana, Indrayani, the Mula upstream of the city, the
Bhima near Daund, Khadakwasla Reservoir, Pashan Lake and the Katraj Lakes. No manual steps: a
scheduled job downloads new Sentinel-2 images, analyses them, and republishes the dashboard and monthly reports.

Copyright RIG Consultancy. Code: all rights reserved. Downloadable datasets: CC BY 4.0, their map files ODbL
(see LICENSE).

## How it works

```
config/rivers.yaml          which rivers to watch + detection thresholds
pipeline/sources.py         the image catalogues (Planetary Computer, Earth Search), Landsat and the pixel cache
pipeline/fetch_rivers.py    one-off: river outline + place names (English, Marathi) from OpenStreetMap -> data/rivers/
pipeline/run.py             scheduled: Sentinel-2 -> per-500 m stats -> data/history/ + web/data/
pipeline/build_river_mask.py after each monsoon (CI runs it on 15 Oct): river area + flood test -> data/masks/
pipeline/crosscheck_landsat.py monthly (CI, 1st of the month, --new): independent Landsat 8/9 check -> data/validation/
pipeline/synthetic_test.py   yearly (CI, 15 Oct): planted-weed test on real clear images -> data/validation/
data/regions/               PMC and PCMC ward boundaries (see its README for sources)
pipeline/weather.py          daily temperature beside the weed: does growth go with the weather?
pipeline/planner.py          where the weed starts each season, and which stretch to clear first
pipeline/site_pages.py       every run, not committed: dataset ZIPs, link pictures, a page per water body and ward, sitemap
pipeline/telegram.py         new weed alerts to a Telegram channel (off until its two secrets exist)
web/method.html              method and accuracy: equations, assumptions, Landsat scatter plots, limits
web/                        dashboard and monthly report (report.html), English and Marathi (web/i18n.js)
tests/                      uv run pytest: calculations and the published data
.github/workflows/update.yml  tests, runs the pipeline daily and on every push, deploys web/ to GitHub Pages
```

- **Imagery:** Sentinel-2 L2A (10 m, every ~5 days), free via Microsoft Planetary Computer.
- **Clouds:** images whose whole tile (~110 km across) is more than 80% cloudy are skipped (40% from
  15 June to 30 September); cloud and shadow pixels over the water are masked using the scene
  classification layer, dates where under 60% of the river is visible are skipped, and the quality
  filter sets aside cloud-affected readings. The tile limit was 40% all year until Dec 2026, which
  threw away images clear over Pune, such as 29 Nov 2026. Raising it added 120 dry-season images
  across the six water bodies watched then since 2017 (28 then set aside by the quality filter), as steady as the
  rest: the typical gap from neighbouring readings was 1.2× the old images' gap, and 16% of the new
  images jumped more than 3× it, against 17% of the old. Monsoon extras were twice as noisy and caused false lake alerts, so the monsoon
  keeps 40%.
- **Hyacinth:** the covered share of each river pixel (`cover_fraction` in run.py). A 10 m pixel
  part-covered by a mat mixes the mat's reflectance with the water's, linearly; with the river's
  own dense-mat NDVI (`mat_ndvi`, per river), that day's open-water NDVI and the assumed brightness
  of a mat against water (0.35 vs 0.10, red + NIR) the share is solved per pixel; under 10% counts
  as 0. Until method 5 a pixel over NDVI 0.30 counted as all weed, which over-counted small and
  scattered weed about twofold and made the figures noisier. Pixels over NDVI 0.30 are still what
  is not counted as open water.
- **Muddy water:** share of *open water* (NDWI > 0, not hyacinth) with NDTI (red vs green) > 0.05.
  Measuring it over all river pixels was wrong: mud banks, sparse weed and brown, dying hyacinth
  also look "red", so the old figure mostly tracked those and rose with hyacinth in the dry season.
  When less than 5% of the river is open water (choked by weed, very low flow) no figure is given.
- **River area, from the images:** OpenStreetMap's outline is missing in places (only a
  centreline, whose 30 m strip can run along one bank) and elsewhere covers wide vegetated riverbed.
  So every pixel within 150 m of the centreline counts as river only if Sentinel-2 saw open water
  there on at least 15% of clear dates. Hyacinth mats pass (the monsoon flood clears them for
  weeks); bank trees, islands and dry vegetated riverbed never show water and drop out. On the
  Mula-Mutha this gives 4.1 km² of river, against 5.3 km² in the OSM outline. Rebuild it after each
  monsoon with `uv run python pipeline/build_river_mask.py`; `run.py` notices and rebuilds history.
- **Green all year, and the flood test:** inside the OSM outline, pixels that are green on most
  clear dates and never open water (0.8 km² here, mostly Wakad–Balewadi and the upper Mutha) are not
  counted. On one image a channel choked by weed and a riverbed overgrown with plants look the same;
  the monsoon tells them apart. Of 17,706 outline pixels green through the 2026 dry season, 7,838 were
  gone in the first clear images after the flood and 7,977 were still there (few in between): 90% of
  the hyacinth in the measured channel washed out, while 88% of the green-all-year area stayed. Floating
  weed doesn't survive these floods in place, so each stretch's green area gets a verdict: likely
  rooted plants (≥70% survived every flood), floating (≥50% washed out) or mixed. The other way an area
  survives is a pocket the floods don't reach; that can't be told apart from space.
- **Confidence per stretch:** high, medium or low from how much river area a stretch has, how much
  of it is on the river edge (mixed water/bank pixels), and how much of its channel is green all
  year. Low-confidence stretches are faded on the map and left out of the rankings.
- **Bad images:** a date is left out for heavy haze (aerosol optical thickness above 0.8, from the
  image's own AOT band; normal here is 0.1–0.6), or when cloud, thin cirrus or cloud shadow covers at
  least 10% of the river corridor *and* its river-wide figures disagree with images within 3 weeks by
  more than 3 robust standard deviations. So far: 3 Jan 2026 (haze), 17 Jun 2026 and 10 Oct 2025
  (cloud). They are listed, with the reason, in the dashboard's data table.
- **One-off jumps:** a stretch reading more than 15 points away from both neighbouring readings (each
  within 2 weeks, and agreeing with each other) is shown but not used (95 of 5,642 readings). A
  sudden jump in the latest image is kept out of the rankings until the next image confirms it.
- **Likely ranges:** images taken 3 days or less apart differ by ±2.0 points river-wide on the
  Mula-Mutha and ±3.1 for a high-confidence stretch (80% range; the old count: ±3.0 and ±4.8); the
  mat's assumed brightness is also tried at half and double. Each figure's range spans both.
- **Clean-up detection:** a stretch with at least 20% cover that drops 15+ points to half or less
  within 3 weeks, stays low, outside the monsoon, is labelled by cause: "rain" (25 mm or more in
  between, daily rainfall from NASA POWER, public domain), "river-wide" (30%+ of stretches with weed
  dropped together: flow or wind), "drift" (a stretch within 1 km gained at least half the lost
  cover over the same days: the mat moved; about 1 in 5 drops) or "probable clean-up". Neighbouring
  clean-ups over overlapping days are one operation, counted once (ward table, alerts). Days until
  weed grew back to half are tracked.
- **Landsat check:** `crosscheck_landsat.py` measures the same pixels (at least 20 m inside the river)
  from Landsat 8/9 within a day of a Sentinel-2 image, both as covered shares of pixels. Landsat's
  pixels are 3x coarser, so if coarse pixels inflated the old count, the two should now agree on the
  level too, and they do: on the Mula-Mutha (83 pairs, 2017-2026) the average difference fell from
  8.3 to 2.1 points (Pawana 8.9 to 3.1, Indrayani 7.4 to 3.3) and Landsat reads +1.3 points higher
  instead of +6.4; stretches move together with correlation 0.92 (was 0.78).
  The upper Mula (84 pairs) differs by 1.8 points and the Bhima (126 pairs) by 3.3.
  CI adds new Landsat images on the 1st of every month (`--new`; every pair again if the river
  area changed). The dashboard's "Cross-checked by other satellites" panel shows, for Landsat and
  for the Sentinel-1 radar, the days compared, how often they moved the same way as Sentinel-2
  when it changed by 5 points or more, the typical difference, and when Landsat was last checked;
  Landsat readings are also plotted on the hyacinth chart.
- **Adding a river** (upper Mula and Bhima, Dec 2026): add it with `draft: true`, build the history, the
  river area and both checks, set `mat_ndvi` to the 30th percentile `synthetic_test.py` prints (run.py
  then rebuilds the history), and look at true-colour images of its weediest dates before removing
  `draft`. On the Bhima they show floating mats from bank to bank, piled up behind weirs, not crops on
  a dry bed; on the upper Mula (0.71, from only 1,816 mat pixels) one mat behind a weir in early 2024.
  14 May 2022 reads far too high in the Mula's raw history: heavy haze (0.84), which the quality filter
  already leaves out of the site.
- **Marathi place names:** from OpenStreetMap; `data/rivers/names_mr.json` adds common spellings it lacks,
  typed by hand and not checked against an official list. Unsure ones (Ainalwasti, Mulkhed, Wasavewadi)
  stay in English.
- **Landsat check of muddy water:** the same pairs also compare the mean NDTI of open water seen by
  both satellites (the share above the muddiness threshold is almost always 0 here, so it can't be
  compared). Shown in the dashboard's "How the figures are checked" panel.
- **Planted-weed test:** `synthetic_test.py` plants mats of 100 m² to 1 ha into 8 clear, almost
  weed-free images per river (grown over river pixels on a 2 m grid, mixed with the real pixel in
  reflectance, mat NDVI from the river's own dense mats) and measures them as the pipeline does.
  Every mat is seen and measured at 91-114% of its area (the old all-or-nothing count: 101-224%,
  100 m² read as about twice its size). It uses the same mixing model as the measurement, so on its
  own it cannot prove the model; the mat's true brightness is also set to half and double the
  assumed (small mats then read 69-155%), and the Landsat check above is the independent test.
- **Muddier than the rest:** on dry-weather images (under 1 mm of rain in 7 days) each stretch's
  mean NDTI is compared with the river's middle stretch that day; one that is redder on at least
  90% of 30+ dry days by 0.04 or more is flagged (not low-confidence stretches, where bank pixels
  mix in). Possible causes: a drain or outlet upstream, or a shallow muddy bed.
- **Rain check of muddy water:** images after 10 mm of rain in 3 days against dry ones within 30
  days. Rain brings cloud, so each river has only 3-5 such images: no verdict yet, and the
  dashboard says so.
- **Alerts:** a stretch crossing the alert level, rising 15 points within 3 weeks, or a probable
  clean-up, in the last 120 days (not low-confidence stretches or unconfirmed jumps). Shown in the
  dashboard's Alerts tab and published as an Atom feed, `web/feed.xml`, for feed readers or
  feed-to-email services; no account or key is needed.
- **Ward league table:** every PMC/PCMC ward along the river (`ward_table` in run.py), sortable by
  weed now, change from a year ago, 12-month average and probable clean-ups in the last 12 months,
  with the median days until weed was back at half (needs 3+ clean-ups). Figures are weighted by
  river area and need half the ward's river seen; wards mostly made of low-confidence stretches are
  listed but not ranked. Selecting a ward zooms the map to it; the table downloads as CSV.
- **Two catalogues:** Sentinel-2 images come from Planetary Computer, plus any day only Element 84's
  Earth Search (Amazon) has, or all of them when Planetary Computer is down (`search` in run.py).
  Both serve the same ESA files: on the same image every index matches exactly. Images are stored
  under ESA's product name either way, so photo links keep working.
- **Landsat between Sentinel-2 images:** when Landsat 8/9 has an image newer than the newest
  Sentinel-2 one, it is measured over the inner river pixels (at least 20 m from the edge; the edges
  would add 5-18 points of bank plants) and turned into a river-wide estimate by a straight line
  fitted to all past pairs. Its error, measured out of sample, is shown as the range: ±4.2 points on
  the Mula-Mutha, ±8.9 on the Indrayani; not used on the Pawana (correlation 0.51). It shows in
  the cover tile and chart, labelled, until Sentinel-2 catches up; nothing else uses it.
- **Confirmed clean-ups:** a probable clean-up covering 1 km or more (two neighbouring stretches),
  every stretch still clear on the next image; shown next to the probable count (ward table, CSV,
  stretch details, ward report).
- **Ward report:** `ward.html?river=&ward=&lang=` is a printable page per ward: weed now and its
  rank, a year ago, 12-month average, clean-ups, a map with the ward's stretches, its 12-month trend,
  every stretch with its flags, and its clean-ups. Linked from each row of the ward table.
- **Weed season:** from every past season (1 Oct - 15 Jun): when weed takes off (first of two images
  at 5% or more within 3 weeks) and when it peaks. The dashboard gives the middle of past seasons,
  the middle half as the range and the error measured by predicting each season from the others
  (take-off ±35 days on the Mula-Mutha, ±28 on the Indrayani; the Pawana's varies too much: ±72).
- **Muddy water as a rank:** a fixed threshold read 0% on almost every image, so the tile and chart
  rank each image's average muddiness of open water (mean NDTI) among all of the river's (or area's)
  images: 0 clearest, 50 usual, 100 muddiest; muddier/clearer than usual above 80 / below 20.
- **Narrow river note:** where over a third of the river area is in low-confidence stretches (the
  Pawana: half; it is about 22 m wide in the images), the dashboard says to rely on river-wide figures.
- **Installable app:** `manifest.webmanifest`, icons and `sw.js` let phones install the dashboard;
  pages and the last data are kept (network first), so it opens offline with a note saying so.
- **Visitor count:** `web/count.js` counts visits with GoatCounter (free, no cookies, no personal
  data) as riverwatch.goatcounter.com, and shows the total under the dashboard.
- **Before/after photos:** a stretch's panel shows its latest clean-up, sharp drop or alert as two
  true-colour Sentinel-2 photos side by side (Planetary Computer's free tiler), the stretch outlined;
  picking an alert or a clean-up row shows that one. The ward report shows its two latest clean-ups.
- **Share card:** "Share" draws a picture of what is on screen (stretch, ward, area or river: latest
  figure, 30-day change, last 12 months) for WhatsApp, through the phone's share sheet, or a preview
  with download and WhatsApp buttons on a computer.
- **Embed box:** `embed.html?river=<id>&lang=` is a small live card for other websites; the data table
  gives the iframe code, with a citation line and downloads of clean-ups (CSV) and stretches (GeoJSON).
- **Ward timeline:** the ward report lists the last 12 months' alerts, clean-ups and regrowth in order.
- **Feature use:** shares, downloads, embed-code copies, before/after views and ward-report prints are
  counted as GoatCounter events (no personal data), to see what people use.
- **Method and accuracy page:** `method.html`, in both languages. Its text is in `web/i18n.js` (`m_*`); every
  figure and the Sentinel-2 against Landsat scatter plots are read from the published data. Change the
  text when the method changes.
- **Season comparison:** this season's curve over every earlier one (from 1 October), and where the latest
  reading stands among the same days of earlier seasons.
- **Weather:** weekly change in cover between images 10-40 days apart (October to mid-June) against the
  mean temperature in between (NASA POWER), as a rank correlation whose range comes from redrawing whole
  seasons. In December 2026 it was between -0.24 and +0.11 on seven water bodies, no useful link, and
  -0.44 on the Bhima, where cover grows in the cool months and shrinks as the hot season sets in; that
  is a pattern in time, not proof that heat is the cause. The page words it per water body. Monsoon rain against the next peak has only 9 seasons, too few for a verdict. River
  flow and sewage are not measured.
- **Dataset downloads:** `download/<id>.zip` per water body: dates, stretches, events, the Landsat check,
  the map and a column guide. The figures are CC BY 4.0 (since 30 Dec 2026); `stretches.geojson` and
  `stretch-list.csv` are built on OpenStreetMap, so they are ODbL. The code stays all rights reserved.
- **Pages for searches and link pictures:** `places/` has a plain page per water body and per ward with the
  latest figures, `preview/` the picture shown beside a shared link, `sitemap.xml` lists them all. (No
  robots.txt: crawlers read it only at the root of a domain, which GitHub Pages projects don't have.)
- **Telegram alerts:** create a bot with @BotFather, add it to a channel as administrator, and store
  `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` as GitHub Actions secrets. The next run posts one "switched
  on" message, later runs only new alerts (`data/telegram-sent.json` remembers what was posted).
- **Lakes and reservoirs:** Khadakwasla Reservoir, Pashan Lake and Katraj Lakes (`kind: lake` in the
  config). The OSM outline (`osm_ids`, fetched by `fetch_rivers.py`) is cut into square zones of
  `zone_m` (500 m for Khadakwasla, 150 m for the small lakes) instead of 500 m stretches; the water
  area still comes from the images. A lake is not flushed by floods, so a mat can stay all year:
  areas green all year are measured (and flagged "green all year": they may be rooted marsh plants)
  rather than left out as on the rivers, where they fail the flood test. Each lake's `mat_ndvi` is
  its own dense mats' 30th percentile (Pashan 0.88, Katraj 0.85); Khadakwasla has no real mats (its
  dense pixels, NDVI 0.56, are lakebed grass), so it uses the rivers' 0.81 and the planted-weed test
  plants Mula-Mutha mats there (`mat_from`). Validation: planted mats measured at 93-109% of their
  area; Landsat correlates 0.87-0.94, within 0.3 points on Khadakwasla and about 7 on the two small,
  heavily infested lakes. A reservoir's dry-season figures can include plants on the exposed bed (the
  dashboard says so). Alerts and the one-off-jump filter scale with each water body's repeat noise,
  so small lakes' noisy zones (±9 points) don't trigger them.
- **Monthly report:** `report.html?river=&area=&month=` is a printable page (save as PDF) with the
  month's average and range, change, river map, worst stretches, drops and data quality.
- **Downloads:** history backfills fetch 4 dates at a time into the cache (`prefetch` in run.py).
- **Check it yourself:** every date stores the Sentinel-2 image it came from; the dashboard shows
  that photo for each stretch and links to ESA's Copernicus Browser at the same place and date.
- **Change:** each stretch is compared against its value 30–60 days earlier, and the dashboard
  also compares with the same time last year.
- **Municipal areas:** each stretch is matched to the PMC and PCMC wards covering at least 20% of a
  150 m corridor around it. Where the Mula forms the boundary a stretch belongs to both.
- **2-week outlook:** the median of each stretch's last three clear readings. Backtests showed that
  extending the recent trend was less accurate than this. Replaying every past date gives the
  published error (±4.8 points river-wide, ±8.5 per stretch), the likely range, and each stretch's
  chance of being above 30%. No outlook is given when the horizon falls in the monsoon.
- **Where to clear first** (`pipeline/planner.py`): stretches with weed, ordered by how much the water
  around each is likely to gain in a month. Two ranks are added: weed cover times the open water in the
  stretch and its neighbours, and how much the same place gained at this time of year in other seasons.
  Every run replays each past date (31 Oct to 9 Apr) and compares growth around the top 5 with the
  average weedy stretch and with the 5 biggest patches. No list where that test fails or has too few
  cases (now: Pawana, upper Mula, Katraj), nor for the Khadakwasla reservoir. The rule was picked from
  several tried on the same seasons, so expect somewhat less in practice. It measures spread, not what
  clearing prevents.
- **Where the weed starts:** the stretches most often among the first 15% to reach 15% cover, tested by
  predicting each season from the others. Dates vary by a month or so between years, so no "clear by" date is given.
- **Radar (monsoon):** Sentinel-1 (every ~12 days, sees through clouds) gives a river-wide hyacinth
  estimate. Open water is dark in VH backscatter (~-20 dB), floating plants brighter (~-16 dB). The
  threshold is re-calibrated on every run against days when an optical image was taken within 2 days,
  and its leave-one-out error is published on the dashboard (about ±7 points on the Mula-Mutha). Radar
  is too noisy per 500 m stretch, so the map and hotspot list stay optical-only. It is hidden until
  at least 5 calibration pairs exist.

## Run locally

```bash
uv run python pipeline/run.py
```

```bash
python3 -m http.server 8765 --directory web
```

Per-pixel indices are cached in `data/cache/` (not committed), so after changing a threshold or
the method (bump `METHOD` in `run.py`) the history is rebuilt from the cache without downloading
images again. Refresh only the place names, e.g. for new Marathi names, with
`uv run python pipeline/fetch_rivers.py --places`.

Backfill history from a date:

```bash
uv run python pipeline/run.py --since 2025-10-01
```

## Add a river

1. Add an entry to `config/rivers.yaml` (id, name, bbox, OSM name pattern).
2. Fetch its outline once: `uv run python pipeline/fetch_rivers.py <river-id>` and commit `data/rivers/`.
3. Backfill: `uv run python pipeline/run.py --since 2025-10-01 <river-id>`.
4. Once the history spans a monsoon, build its river area from the images:
   `uv run python pipeline/build_river_mask.py <river-id>`, rerun step 3's command without `--since`,
   and commit `data/masks/`. Until then the OSM outline is used and every stretch is rated low.

The dashboard's river selector picks it up automatically from `web/data/index.json`.

## Roadside watch (pilot): garbage dumps and long-parked vehicles

Along the roads outside a housing society (first: Mahindra Antheia, Pimpri), from very high
resolution images (30-50 cm per pixel; Sentinel-2's 10 m pixels can't see either). No free source
covers Pune at that resolution, so images come from a paid provider; the code is ready for them.

```
config/roadside.yaml        sites, detector settings, tracking distances
pipeline/fetch_roads.py     one-off: society boundary + public roads outside it + 15 m strip -> data/roadside/<site>.geojson
pipeline/roadside.py        scheduled: new GeoTIFFs in data/roadside/images/<site>/ (YYYY-MM-DD*.tif, not committed)
                            -> detections per date in data/roadside/<site>/ -> web/data/roadside-<site>.json
```

```bash
uv run --group detect python pipeline/roadside.py
```

**Buying images automatically (UP42):** `pipeline/up42_fetch.py` runs in the daily workflow. It
looks for a new Pléiades Neo (30 cm) scene over the roads at most once a fortnight, takes only scenes
UP42 delivers within 10 minutes (charged as 0.1 km² instead of 5 km²), with under 10% cloud and
covering every watched road, checks UP42's price, and orders it only within the caps in
`config/roadside.yaml` (default about €12 per image, €20 per month). The delivered GeoTIFF goes to
`data/roadside/images/<site>/`, roadside.py analyses it the same run, and orders are kept in
`data/roadside/<site>/up42-orders.json`. One-time setup by the account owner: create the UP42 account
and buy or request credits, accept the Pléiades Neo licence once in the UP42 console, and add the
repository secrets `UP42_USERNAME` (account email) and `UP42_PASSWORD`. Use a UP42 account made for
this, since UP42 signs scripts in with the account password.

Satellite images are large and stay out of git; the detections they produce
(`data/roadside/<site>/YYYY-MM-DD.json`, a few KB each) are committed. So: put new GeoTIFFs in
`data/roadside/images/<site>/`, run the command above, commit `data/roadside/`, push. The daily
workflow then re-tracks every site from the committed detections and republishes
`roadside.html` (no detectors needed); a provider downloader running in the workflow can drop images
in the same folder and the detectors are installed for that run. Until a site has detections,
`uv run python pipeline/roadside.py --example` publishes made-up data and the page shows a banner.

- **Vehicles:** YOLO oriented boxes trained on DOTA aerial images. On 20 held-out DOTA images it found
  88% of labelled vehicles (75% of its boxes matched a label; DOTA leaves some cars unlabelled, so
  this is a floor). With pixels made 2x / 3x coarser, 78% / 66%: at 30-50 cm a car is only 9-15 px.
- **Garbage:** an open-vocabulary detector (OWLv2) asked for piles of garbage, rubble and dumped waste,
  no training needed. On 60 AerialWaste test images (dump sites in Italy, 30 with waste) it told dump
  sites from clean ones with AUC 0.86 (score 0.10: 80% of dump sites caught, 73% of alerts right), but
  its best box sat on the marked waste in only 11 of 30. Treat it as a starting point: once real images
  of the site exist, confirm its finds and train a detector on them.
- **How long:** each dump or vehicle is followed from image to image by position (vehicles also by
  length). Between images we can't know, so each stay has a minimum (first to last sighting) and a
  maximum (last image without it before, to the first without it after). An image that didn't cover
  a spot doesn't count as it being gone. A dump place that is cleared and refilled counts as coming back.
- **Land change (free, real data now):** `pipeline/roadside_land.py` takes the clearest Sentinel-2
  image of every month since 2017 within 300 m of the roads (10 m: too coarse for piles or cars).
  Leaving out buildings mapped in OSM (`data/roadside/<site>-buildings.geojson`, from
  `fetch_roads.py --buildings`), the roads and the society, it flags open land within 100 m of a road
  that was green after earlier monsoons (Oct-Dec) and is bare after the last two: dumping, debris or
  construction, to check on the ground. Around Antheia (82 images): a 5,600 m² patch 25 m from the
  road that stayed bare through the 2026 monsoon (covered ground), and a 2,700 m² cleared plot.
  Runs daily with the rest; only new months are downloaded.
- **Analytics:** dumps open now, days uncleared, cleared and how fast, places that come back,
  vehicles per image, share of kerb length taken by parking, vehicles seen in one place on images
  `long_parked_days` or more apart. Each spot gets its PCMC ward (the Antheia roads cross wards 27,
  28, 40 and 41), so a complaint can go to the right ward office.
- **Limits:** trees over the road hide whatever is under them; a satellite passes at about the
  same time each day, so a resident's car parked there every night looks the same as one never moved;
  two similar cars in one spot can't be told apart. Licences: the vehicle model (Ultralytics) is
  AGPL-3.0, which needs a commercial licence or a swap before this is offered as a closed service;
  AerialWaste is CC BY-NC-ND and was used only to score the detector, not to train it.

## PCMC land watch (free, automatic)

`city.html`: where open land across Pimpri-Chinchwad has turned bare, ward by ward, from free
Sentinel-2 images (10 m) - dumping grounds, debris or construction, which look the same from space.
Individual roadside piles are far below one pixel and can't be seen in free images.

```
config/city.yaml            cities, months used, thresholds
pipeline/city_land.py       scheduled: clearest image of each Feb-Apr and Oct-Dec month since 2017, stored as
                            int8 NDVI + bare-soil index (data/cache/city/, ~6 MB each) -> web/data/city-<id>.json
```

A patch counts when it was green after the earlier monsoons (Oct-Dec) and is bare after the last two
(same test as the Antheia land change), and is at least 500 m². For PCMC (57 images, 2017-2026):
2,221 patches, 552 ha, most turning bare in 2023-2025; wards 07, 52 and 06 have the most. Each ward
also gets the share of its land that is green after each monsoon. A fresh workflow cache refills 12
months a run; the published results are only replaced once every month is back.
`uv run python pipeline/city_land.py --all` fetches everything at once.

## Deploy (fully automatic)

1. Push this folder to a GitHub repository.
2. In the repo settings, set **Pages → Source** to **GitHub Actions**.
3. The workflow runs daily at 07:00 IST (or run it manually from the Actions tab).

## Limits

- These are satellite estimates, not lab measurements, and they have not yet been checked against
  photos or surveys on the ground. Seasonal weeds at the water's edge can still be counted, and a
  hyacinth mat that never clears, even in the monsoon, is reported as "green all year", not counted.
- Channels narrower than about 20 m always mix water and bank in 10 m pixels; such stretches are
  shown as not measurable.
- Rivers narrower than about 20 m, and anything smaller than a pixel (plastic, garbage), can't be seen.
- During the monsoon (June–September) most optical dates are cloudy; only the less precise radar
  estimate continues, and it doesn't measure muddiness.
- Sentinel-2 data is free for any use (credit "Contains modified Copernicus Sentinel data").
  OpenStreetMap tiles are for light use only; for heavy traffic switch to a hosted tile provider.
