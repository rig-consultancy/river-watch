// River Watch dashboard. Reads data/index.json and data/<river>.json written by the pipeline.

const BINS = [5, 15, 30, 50]; // hyacinth % thresholds; below the first is "clear"
const GAP_DAYS = 21; // longer gaps between readings break the chart line (clear dates are 3-10 days apart)
const tip = document.getElementById("tip");
const $ = (id) => document.getElementById(id);
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
// Local YYYY-MM-DD for a timestamp (toISOString would shift to UTC and change the day in India).
const isoLocal = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const dayMs = 864e5;
// Count a feature being used (GoatCounter event, see count.js); nothing when counting is off.
const rwEvent = (name) => { try { window.goatcounter?.count?.({ path: name, title: name, event: true }); } catch { /* blocked */ } };
const toT = (d) => new Date(d + "T00:00:00").getTime();

let map, segLayer, riverLine, pendingFit = false, baseLayers = {}, current, riverIndex, idx = 0, playTimer = null, listMode = "worst", selected = null;
let status = null; // when the automatic update last checked for new images (web/status.json, absent locally)
const state = { lang: "en", region: "all", ward: "" };

// ---------- language ----------
const locale = () => (state.lang === "mr" ? "mr-IN" : "en-IN");
function t(key, vars = {}) {
  const s = STRINGS[state.lang][key] ?? STRINGS.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}
const nf = (v, d = 1) => (v == null ? "–" : new Intl.NumberFormat(locale(), { maximumFractionDigits: d }).format(v));
const fmtDate = (d) => new Date(d + "T00:00:00").toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });
const fmtShort = (d) => new Date(d + "T00:00:00").toLocaleDateString(locale(), { month: "short", year: "2-digit" });

function applyStaticText() {
  document.documentElement.lang = state.lang;
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  document.querySelectorAll("[data-lang]").forEach((b) => b.classList.toggle("on", b.dataset.lang === state.lang));
  document.title = t("title");
}

// ---------- names ----------
function segName(p) {
  const place = state.lang === "mr" ? p.place_mr || p.place : p.place;
  // Lake zones share their nearest neighbourhood, so they are numbered too.
  if (current?.river.kind === "lake") return place ? t("zone_near", { n: nf(p.id + 1, 0), place }) : t("zone", { n: nf(p.id + 1, 0) });
  if (place) return t("near", { place });
  const n = p.nearest;
  if (n) return t("from_place", { km: nf(n.km), place: state.lang === "mr" ? n.name_mr || n.name : n.name });
  return t("stretch", { n: nf(p.id + 1, 0) });
}
function regionName(r) {
  if (!r) return "";
  return state.lang === "mr" ? r.name_mr || r.name : r.name;
}
function segAreaLabel(p) {
  if (p.regions.length > 1) return t("pmc_pcmc_border");
  if (!p.regions.length) return t("outside");
  return regionName(current.regions.find((r) => r.id === p.regions[0]));
}
const inRegion = (p) => state.region === "all" || (state.region === "other" ? !p.regions.length : p.regions.includes(state.region));
// A ward narrows the map and the stretch lists (the figures above stay for the whole area).
// p.wards[i] is the ward of p.regions[i]; "pmc:<ward>" keeps PMC and PCMC ward names apart.
const wardKeys = (p) => (p.wards || []).map((w, i) => `${p.regions[i]}:${w}`)
  .filter((k) => state.region === "all" || k.startsWith(state.region + ":"));
const inView = (p) => inRegion(p) && (!state.ward || wardKeys(p).includes(state.ward));
const selectedRegion = () => current.regions.find((r) => r.id === state.region);

function binColor(pct) {
  if (pct == null) return css("--clear");
  if (pct < BINS[0]) return css("--water");
  if (pct < BINS[1]) return css("--ramp-1");
  if (pct < BINS[2]) return css("--ramp-2");
  if (pct < BINS[3]) return css("--ramp-3");
  return css("--ramp-4");
}

// ---------- tooltip ----------
function showTip(html, x, y) {
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let left = x + 14, top = y + 14;
  if (left + r.width > innerWidth - 8) left = x - r.width - 14;
  if (top + r.height > innerHeight - 8) top = y - r.height - 14;
  tip.style.left = Math.max(8, left) + "px";
  tip.style.top = Math.max(8, top) + "px";
}
const hideTip = () => (tip.hidden = true);

// ---------- map ----------
function initMap() {
  map = L.map("map", { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
  baseLayers.map = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    { maxZoom: 19, className: "osm-tiles", attribution: "© OpenStreetMap contributors" });
  // Satellite: the Sentinel-2 image of the date on the slider (Copernicus data, free for any use),
  // so the map shows exactly the picture the numbers came from. Its URL follows the slider.
  baseLayers.sat = L.tileLayer("", { maxZoom: 19, maxNativeZoom: 15, attribution: "" });
  baseLayers.map.addTo(map);
  new ResizeObserver(() => { if (pendingFit && current) fitView(); }).observe($("map"));

  document.querySelectorAll("[data-base]").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll("[data-base]").forEach((o) => o.classList.toggle("on", o === b));
    Object.values(baseLayers).forEach((l) => map.removeLayer(l));
    baseLayers[b.dataset.base].addTo(map);
  }));
}

function drawLegend() {
  const items = [[css("--water"), t("legend_under", { n: nf(BINS[0], 0) })]]
    .concat(BINS.map((b, i) => [css(`--ramp-${i + 1}`),
      i < BINS.length - 1 ? `${nf(b, 0)}–${nf(BINS[i + 1], 0)}%` : `${nf(b, 0)}%+`]));
  $("legend").innerHTML = `<span>${t("legend")}</span>` +
    items.map(([c, s]) => `<span><i class="sw" style="background:${c}"></i>${s}</span>`).join("") +
    `<span><i class="sw cloud"></i>${t("legend_cloud")}</span>` +
    `<span><i class="sw lowconf"></i>${t("legend_lowconf")}</span>` +
    `<span><i class="sw none"></i>${t("legend_none")}</span>` +
    `<span><i class="sw green"></i>${t("legend_green")}</span>` +
    `<span><i class="sw rooted"></i>${t("legend_rooted")}</span>` +
    (state.region !== "all" ? `<span><i class="sw other"></i>${t("legend_other_area")}</span>` : "");
}

// Value of a segment on the date at slider position idx (null: clouds that day).
const valueAt = (id) => current.segment_history.hyacinth_pct[idx][id];

// Lake zones are areas: filled in the same colour, more faintly than their outline.
function segStyle(f) {
  const st = lineStyle(f);
  return f.geometry.type.endsWith("Polygon") ? { ...st, weight: Math.min(st.weight, 2), fill: true, fillColor: st.color,
    fillOpacity: st.opacity * (st.dashArray ? 0.25 : 0.6) } : st;
}

function lineStyle(f) {
  const p = f.properties, v = valueAt(p.id), mine = inView(p);
  // Flood test says "rooted": almost certainly not hyacinth, so it recedes; otherwise it stands out.
  if (greenChannel(p) && p.flood_test?.verdict === "rooted")
    return { color: css("--clear"), weight: 4, opacity: mine ? 0.7 : 0.2, dashArray: "6 5", lineCap: "butt" };
  if (greenChannel(p)) return { color: css("--series-3"), weight: 5, opacity: mine ? 0.9 : 0.2, dashArray: "6 5", lineCap: "butt" };
  if (!p.measurable) return { color: css("--clear"), weight: 2, opacity: mine ? 0.6 : 0.2, dashArray: "1 5", lineCap: "round" };
  if (!mine) return { color: css("--clear"), weight: 2, opacity: 0.25, dashArray: null, lineCap: "round" };
  if (v == null) return { color: css("--clear"), weight: 3, opacity: 0.8, dashArray: "2 6", lineCap: "round" };
  const low = p.confidence === "low"; // still shown, but faded so it doesn't read as a firm finding
  return { color: binColor(v), weight: v >= BINS[0] && !low ? 6 : 3, opacity: low ? 0.45 : 0.95, dashArray: null, lineCap: "round" };
}

// Much of the channel green on nearly every clear image: weed or riverbed plants, can't tell from space.
const greenChannel = (p) => (p.measurable ? (p.confidence_why || []).includes("green_channel") : p.why === "green_channel");

// Sharp, lasting drops detected on this stretch, newest first, with their likely cause.
function cleanupFact(p) {
  const ev = (current.cleanup_events || []).filter((e) => e.segment === p.id).sort((a, b) => (a.to < b.to ? 1 : -1));
  if (!ev.length) return "";
  const rows = ev.slice(0, 5).map((e) => `<span class="conf-why">${fmtDate(e.to)}: ${nf(e.before)}% → ${nf(e.after)}% · ${t(`cause_${e.cause}`)}` +
    (sceneOn(e.from) && sceneOn(e.to) ? ` · <button type="button" class="linkish" data-pair="${e.from}|${e.to}">${t("pair_btn")}</button>` : "") +
    (e.confirmed_cleanup ? ` · <strong>${t("confirmed_cleanup")}</strong>` : "") +
    (e.regrowth_days != null ? ` · ${t("r_regrew", { n: nf(e.regrowth_days, 0) })}` : "") + "</span>").join("");
  return `<div><dt>${t("f_drops", { n: nf(ev.length, 0) })}</dt><dd>${rows}</dd></div>`;
}

// Flood test for a stretch's green-all-year area: verdict, plus the areas behind it.
function floodFact(p) {
  const f = p.flood_test;
  if (!f) return "";
  return `<div><dt>${t("f_flood")}</dt><dd><span class="conf conf-${f.verdict === "rooted" ? "medium" : "low"}">${t(`flood_${f.verdict}`)}</span>` +
    `<span class="conf-why">${t(`flood_why_${f.verdict}`)} ${t("flood_areas", { s: nf(f.survived_ha), c: nf(f.cleared_ha), u: nf(f.unclear_ha) })}</span></dd></div>`;
}

// Confidence badge; with reasons it explains itself in a tooltip.
function confBadge(p, long) {
  if (!p.confidence) return "";
  const why = (p.confidence_why || []).map((r) => t(`why_${r}`)).join("; ");
  return `<span class="conf conf-${p.confidence}" title="${why}">${t(`conf_${p.confidence}`)}</span>` +
    (long && why ? `<span class="conf-why">${why}</span>` : "");
}

// A stretch's points whatever its shape: a river stretch is a line, a lake zone a polygon.
const partsOf = (g) => (g.type === "LineString" ? [g.coordinates] : g.type === "Polygon" ? [g.coordinates[0]]
  : g.type === "MultiPolygon" ? g.coordinates.map((p) => p[0]) : g.type === "MultiLineString" ? g.coordinates : [g.coordinates]);
const pointsOf = (g) => partsOf(g).flat();

// The Sentinel-2 photo behind a date, cropped around a stretch (Planetary Computer's free tiler).
const sceneOn = (d) => current.series.find((s) => s.date === d)?.scene;
// The photo's corners [west, south, east, north], rounded as sent, so an outline can be drawn on it.
function photoBox(f, padDeg = 0.006) {
  const pts = pointsOf(f.geometry), xs = pts.map((c) => c[0]), ys = pts.map((c) => c[1]);
  return [Math.min(...xs) - padDeg, Math.min(...ys) - padDeg, Math.max(...xs) + padDeg, Math.max(...ys) + padDeg]
    .map((v) => +v.toFixed(4));
}
function photoUrl(scene, f, padDeg = 0.006) {
  const bb = photoBox(f, padDeg).join(",");
  return `https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/${bb}.png?collection=sentinel-2-l2a` +
    `&item=${scene}&assets=visual&asset_bidx=visual%7C1%2C2%2C3&nodata=0&max_size=512&color_formula=Gamma%20RGB%201.6%20Saturation%201.2`;
}
// ESA's own viewer at this place and date, as an independent second look.
function esaUrl(f, d) {
  const pts = pointsOf(f.geometry), c = pts[Math.floor(pts.length / 2)];
  return `https://browser.dataspace.copernicus.eu/?zoom=15&lat=${c[1]}&lng=${c[0]}&datasetId=S2_L2A_CDAS` +
    `&fromTime=${d}T00%3A00%3A00.000Z&toTime=${d}T23%3A59%3A59.999Z&layerId=1_TRUE_COLOR`;
}
// Before and after: the stretch's photos on the two dates of a change, side by side, the stretch
// outlined in yellow (the photo is in longitude/latitude, so the outline maps straight onto it).
function pairHtml(f, d1, d2) {
  const s1 = sceneOn(d1), s2 = sceneOn(d2);
  if (!s1 || !s2) return "";
  const [w, so, e, n] = photoBox(f);
  const closed = f.geometry.type.endsWith("Polygon");
  const outline = partsOf(f.geometry).map((r) => `<${closed ? "polygon" : "polyline"} points="${r.map((c) => `${c[0]},${-c[1]}`).join(" ")}"/>`).join("");
  const svg = `<svg viewBox="${w} ${-n} ${e - w} ${n - so}" preserveAspectRatio="none" aria-hidden="true">${outline}</svg>`;
  const one = (sc, d, k) => `<figure><div class="pair-img"><img src="${photoUrl(sc, f)}" alt="${t(k)}: ${fmtDate(d)}" loading="lazy">${svg}</div>
    <figcaption><strong>${t(k)}</strong> · ${fmtDate(d)} · <a href="${esaUrl(f, d)}" target="_blank" rel="noopener">${t("open_esa")}</a></figcaption></figure>`;
  return `<div class="pair">${one(s1, d1, "pair_before")}${one(s2, d2, "pair_after")}</div>`;
}
// The changes on a stretch worth showing as before/after: clean-ups and other sharp drops, and alerts.
function stretchChanges(id) {
  return [...(current.cleanup_events || []).filter((e) => e.segment === id)
    .map((e) => ({ kind: e.cause === "removal" ? "cleanup" : "drop", d1: e.from, d2: e.to, a: e.before, b: e.after })),
  ...(current.alerts || []).filter((x) => x.segment === id)
    .map((x) => ({ kind: x.type === "cleanup" ? "cleanup" : "rise", d1: x.from_date, d2: x.date, a: x.from_pct, b: x.to_pct }))]
    .filter((c) => sceneOn(c.d1) && sceneOn(c.d2))
    .sort((a, b) => (a.d2 < b.d2 ? 1 : -1));
}
// {d1, d2} picked from the alert list or a clean-up row; otherwise the stretch's latest change is shown.
let pairFocus = null, pairFocusFresh = false;
function pairSection(f) {
  const all = stretchChanges(f.properties.id);
  const c = (pairFocus && all.find((x) => x.d1 === pairFocus.d1 && x.d2 === pairFocus.d2)) || all[0];
  if (!c) return "";
  return `<h3 class="pair-title">${t(`pair_${c.kind}`, { date: fmtDate(c.d2), a: nf(c.a), b: nf(c.b) })}</h3>` +
    pairHtml(f, c.d1, c.d2) + `<p class="hint">${t("pair_note")}</p>`;
}
const riverFeature = () => ({ geometry: { type: "LineString", coordinates: current.segments.features.flatMap((f) => pointsOf(f.geometry)) } });

function segTip(p) {
  if (!p.measurable) return `<div class="tt-title">${segName(p)} · ${segAreaLabel(p)}</div><div>${t(`why_${p.why}`)}</div>` +
    (p.flood_test ? `<div class="tt-sub">${t(`tt_flood_${p.flood_test.verdict}`)}</div>` : "");
  const gc = greenChannel(p) ? `<div class="tt-sub">${t("tt_green_channel", { ha: nf(p.green_channel_ha) })}` +
    (p.flood_test ? ` ${t(`tt_flood_${p.flood_test.verdict}`)}` : "") + "</div>" : "";
  const v = valueAt(p.id), d = current.segment_history.dates[idx];
  const val = v == null ? t("legend_cloud") : `<span class="tt-val">${nf(v)}%</span>`;
  return `<div class="tt-title">${segName(p)} · ${segAreaLabel(p)}</div><div>${val} ${confBadge(p)}</div>${gc}${p.unconfirmed && idx === current.segment_history.dates.length - 1
    ? `<div class="tt-sub">${t("unconfirmed")}</div>` : ""}<div class="tt-sub">${fmtDate(d)}</div>`;
}

function drawSegments(fit) {
  if (segLayer) map.removeLayer(segLayer);
  if (riverLine) map.removeLayer(riverLine);
  // The whole river as one faint line underneath, so stretches in other areas, too narrow to
  // measure or under cloud never leave a gap.
  riverLine = L.geoJSON(current.segments, { interactive: false,
    style: { color: css("--clear"), weight: isLake() ? 1 : 3, opacity: 0.45, lineCap: "round", fillOpacity: 0.06 } }).addTo(map);
  segLayer = L.geoJSON(current.segments, {
    style: segStyle,
    onEachFeature: (f, layer) => {
      layer.on("mousemove", (e) => showTip(segTip(f.properties), e.originalEvent.clientX, e.originalEvent.clientY));
      layer.on("mouseout", hideTip);
      // From the overview, a click also zooms in to that stretch.
      layer.on("click", () => { hideTip(); selectSegment(f.properties.id, map.getZoom() < 14); });
    },
  }).addTo(map);
  if (fit) fitView();
}

// Zoom to the selected area or ward. A map without a size yet (page opened in a background tab)
// would zoom all the way in, so wait until it has one.
function fitView() {
  const el = map.getContainer();
  pendingFit = !el.clientWidth || !el.clientHeight;
  if (pendingFit) return;
  // Leaflet keeps the size it first measured (0 x 0 if the page loaded hidden) until told otherwise;
  // invalidateSize() does nothing before the map has a view.
  map._sizeChanged = true;
  map.invalidateSize();
  const mine = current.segments.features.filter((f) => inView(f.properties));
  map.fitBounds(L.geoJSON({ type: "FeatureCollection", features: mine.length ? mine : current.segments.features }).getBounds(),
    { padding: [24, 24], maxZoom: 15 });
}

// ---------- date slider ----------
function initSlider() {
  const s = $("slider");
  s.addEventListener("input", () => { stopPlay(); setIdx(+s.value); });
  $("to-latest").addEventListener("click", () => { stopPlay(); setIdx(current.segment_history.dates.length - 1); });
  $("play").addEventListener("click", () => (playTimer ? stopPlay() : startPlay()));
}
function setIdx(i) {
  idx = i;
  $("slider").value = i;
  $("slider-date").textContent = t("slider_label", { date: fmtDate(current.segment_history.dates[i]) });
  segLayer.setStyle(segStyle);
  syncSatellite();
}

function syncSatellite() {
  const d = current.segment_history.dates[idx], scene = sceneOn(d), sat = baseLayers.sat;
  if (!scene) return;
  sat.setUrl(`https://planetarycomputer.microsoft.com/api/data/v1/item/tiles/WebMercatorQuad/{z}/{x}/{y}@1x` +
    `?collection=sentinel-2-l2a&item=${scene}&assets=visual&asset_bidx=visual%7C1%2C2%2C3&nodata=0` +
    `&color_formula=Gamma%20RGB%201.6%20Saturation%201.2`);
  const attr = `Contains modified Copernicus Sentinel data (${d}), via Microsoft Planetary Computer`;
  if (map.hasLayer(sat)) { map.attributionControl.removeAttribution(sat.options.attribution); map.attributionControl.addAttribution(attr); }
  sat.options.attribution = attr;
}
function startPlay() {
  const n = current.segment_history.dates.length;
  if (idx >= n - 1) setIdx(0);
  $("play").textContent = t("pause");
  playTimer = setInterval(() => (idx >= n - 1 ? stopPlay() : setIdx(idx + 1)), 700);
}
function stopPlay() {
  clearInterval(playTimer);
  playTimer = null;
  $("play").textContent = t("play");
}

// ---------- stretch lists ----------
function drawList() {
  const list = $("hotspots");
  // Rankings use only stretches we can stand behind; low-confidence ones stay on the map, faded.
  const feats = current.segments.features.map((f) => f.properties)
    .filter((p) => inView(p) && p.measurable && p.confidence !== "low" && !p.unconfirmed);
  const waiting = current.segments.features.filter((f) => inView(f.properties) && f.properties.unconfirmed).length;
  const look = current.outlook;
  $("list-hint").textContent = (listMode === "risk" && look?.alert_pct
    ? t("hint_risk", { a: nf(look.alert_pct, 0) }) : isLake() ? t("hint_list_lake", { m: nf(current.river.zone_m, 0) }) : t("hint_list")) +
    (waiting ? " " + t("hint_unconfirmed", { n: nf(waiting, 0) }) : "");
  if (listMode === "alerts") return drawAlerts(list);
  if (listMode === "muddy") return drawMuddier(list);
  let rows;
  if (listMode === "risk") {
    rows = feats.filter((p) => p.outlook).sort((a, b) => b.outlook.p_alert - a.outlook.p_alert || b.outlook.pct - a.outlook.pct)
      .slice(0, 15).map((p) => ({ p, val: t("risk_item", { p: nf(p.outlook.p_alert * 100, 0) }), bar: p.outlook.p_alert * 100, color: binColor(p.outlook.pct) }));
    if (!rows.length) { list.innerHTML = `<li class="hint">${t("none_risk")}</li>`; return; }
  } else {
    rows = feats.filter((p) => p.hyacinth_pct >= BINS[0]).sort((a, b) => b.hyacinth_pct - a.hyacinth_pct)
      .slice(0, 15).map((p) => ({ p, val: `${nf(p.hyacinth_pct)}%`, bar: p.hyacinth_pct, color: binColor(p.hyacinth_pct) }));
    if (!rows.length) { list.innerHTML = `<li class="hint">${t("none_above", { n: nf(BINS[0], 0) })}</li>`; return; }
  }
  list.innerHTML = "";
  rows.forEach(({ p, val, bar, color }, i) => {
    const li = document.createElement("li");
    li.innerHTML = `<button type="button"><span class="rank">${nf(i + 1, 0)}</span>
      <span class="hs-name">${segName(p)}<small>${segAreaLabel(p)} ${confBadge(p)}</small></span><span class="hs-val">${val}</span>
      <span class="hs-bar"><span style="width:${Math.min(100, bar)}%;background:${color}"></span></span></button>`;
    li.querySelector("button").addEventListener("click", () => selectSegment(p.id, true));
    list.appendChild(li);
  });
}

// Recent alerts in the selected area or ward, newest first; the same list is the feed.
function drawAlerts(list) {
  const props = new Map(current.segments.features.map((f) => [f.properties.id, f.properties]));
  const a = (current.alerts || []).filter((x) => inView(props.get(x.segment)));
  $("list-hint").innerHTML = `${t("hint_alerts")} <a href="feed.xml" target="_blank" rel="noopener">${t("feed_link")}</a>`;
  if (!a.length) { list.innerHTML = `<li class="hint">${t("none_alerts")}</li>`; return; }
  list.innerHTML = "";
  a.slice(0, 20).forEach((x) => {
    const p = props.get(x.segment), li = document.createElement("li");
    const color = x.type === "cleanup" ? css("--water") : binColor(x.to_pct);
    li.innerHTML = `<button type="button"><span class="rank">${new Date(x.date + "T00:00:00").toLocaleDateString(locale(), { day: "numeric", month: "short" })}</span>
      <span class="hs-name">${segName(p)}<small>${t(`alert_${x.type}`, { a: nf(current.outlook?.alert_pct ?? 30, 0) })} · ${segAreaLabel(p)}</small></span>
      <span class="hs-val">${nf(x.from_pct)}% → ${nf(x.to_pct)}%</span>
      <span class="hs-bar"><span style="width:${Math.min(100, x.to_pct)}%;background:${color}"></span></span></button>`;
    li.querySelector("button").addEventListener("click", () => {
      pairFocus = { d1: x.from_date, d2: x.date }; pairFocusFresh = true; selectSegment(p.id, true); rwEvent("before-after");
    });
    list.appendChild(li);
  });
}

// Stretches whose open water is redder than the river's middle stretch on nearly every dry day.
function drawMuddier(list) {
  $("list-hint").textContent = t("hint_muddier");
  const rows = current.segments.features.map((f) => f.properties).filter((p) => p.muddier && inView(p))
    .sort((a, b) => b.dry_muddy.median_diff - a.dry_muddy.median_diff);
  if (!rows.length) { list.innerHTML = `<li class="hint">${t("none_muddier")}</li>`; return; }
  list.innerHTML = "";
  rows.forEach((p, i) => {
    const m = p.dry_muddy, li = document.createElement("li");
    li.innerHTML = `<button type="button"><span class="rank">${nf(i + 1, 0)}</span>
      <span class="hs-name">${segName(p)}<small>${segAreaLabel(p)} ${confBadge(p)}</small></span>
      <span class="hs-val">${t("muddier_val", { p: nf(m.share_above * 100, 0), n: nf(m.n, 0) })}</span>
      <span class="hs-bar"><span style="width:${Math.min(100, m.median_diff * 1000)}%;background:${css("--ramp-3")}"></span></span></button>`;
    li.querySelector("button").addEventListener("click", () => selectSegment(p.id, true));
    list.appendChild(li);
  });
}

// ---------- stretch detail ----------
function selectSegment(id, zoom) {
  const f = current.segments.features.find((x) => x.properties.id === id);
  if (!f) return;
  if (!pairFocusFresh) pairFocus = null;
  pairFocusFresh = false;
  selected = id;
  syncUrl();
  if (zoom) map.fitBounds(L.geoJSON(f).getBounds(), { maxZoom: 16, padding: [40, 40] });
  drawDetail();
  $("detail").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function drawDetail() {
  const box = $("detail");
  const f = selected == null ? null : current.segments.features.find((x) => x.properties.id === selected);
  if (!f) { box.hidden = true; return; }
  const p = f.properties, look = current.outlook;
  box.hidden = false;
  $("d-title").textContent = segName(p);
  if (!p.measurable) {
    $("d-facts").innerHTML = `<div><dt>${t("f_area")}</dt><dd>${segAreaLabel(p)}</dd></div>` +
      (p.green_channel_ha ? `<div><dt>${t("f_green_channel")}</dt><dd>${t("ha_val", { ha: nf(p.green_channel_ha) })}</dd></div>` : "") +
      floodFact(p) +
      `<p class="hint">${t(`why_${p.why}`)}</p>`;
    $("c-seg").innerHTML = "";
    $("d-photo").innerHTML = "";
    $("d-pair").innerHTML = "";
    return;
  }
  const fact = (k, v) => `<div><dt>${k}</dt><dd>${v}</dd></div>`;
  const change = p.change_pct == null ? "–" : `${p.change_pct > 0 ? "+" : ""}${t("pts", { v: nf(p.change_pct) })}`;
  $("d-facts").innerHTML = [
    fact(t("f_area"), segAreaLabel(p)),
    p.wards.length ? fact(t("f_ward"), p.wards.join(" / ")) : "",
    fact(t("f_now"), `<strong>${nf(p.hyacinth_pct)}%</strong>` +
      (p.range ? ` <span class="muted">${t("likely", { lo: nf(p.range[0]), hi: nf(p.range[1]) })}</span>` : "") +
      (p.unconfirmed ? `<span class="conf-why">${t("unconfirmed")}</span>` : "")),
    fact(t("f_seen"), fmtDate(p.date)),
    fact(t("f_change"), change),
    p.outlook ? fact(t("f_outlook"), `~${nf(p.outlook.pct)}%`) : "",
    p.outlook && look?.alert_pct ? fact(t("f_chance", { a: nf(look.alert_pct, 0) }), `${nf(p.outlook.p_alert * 100, 0)}%`) : "",
    isLake() ? "" : fact(t("f_km"), t("km_val", { km: nf(p.km) })),
    fact(t("f_conf"), confBadge(p, true)),
    p.area_ha != null ? fact(t("f_area_ha"), t("ha_val", { ha: nf(p.area_ha) })) : "",
    p.green_channel_ha ? fact(t("f_green_channel"), t("ha_val", { ha: nf(p.green_channel_ha) })) : "",
    floodFact(p),
    cleanupFact(p),
    p.dry_muddy ? fact(t("f_dry_muddy"), t("dry_muddy_val", { p: nf(p.dry_muddy.share_above * 100, 0), n: nf(p.dry_muddy.n, 0) }) +
      (p.muddier ? `<span class="conf-why">${t("muddier_flag")}</span>` : "")) : "",
  ].join("");
  // Photo: the slider's date if this stretch was clear then, else its last clear date.
  const sd = current.segment_history.dates[idx], d = valueAt(p.id) != null ? sd : p.date, scene = sceneOn(d);
  $("d-photo").innerHTML = scene ? `<figure>
      <img src="${photoUrl(scene, f)}" alt="${t("photo_title", { date: fmtDate(d) })}" loading="lazy">
      <figcaption>${t("photo_title", { date: fmtDate(d) })} · ${t("photo_note")}
        <a href="${esaUrl(f, d)}" target="_blank" rel="noopener">${t("open_esa")}</a></figcaption></figure>` : "";
  $("d-pair").innerHTML = pairSection(f);
  const sh = current.segment_history;
  const jumps = new Set((sh.one_off || []).filter(([, k]) => k === p.id).map(([i]) => i));
  const rows = sh.dates.map((d, i) => ({ date: d, v: sh.hyacinth_pct[i][p.id], jump: jumps.has(i) })).filter((r) => r.v != null);
  const layers = [{ name: t("l_optical"), cls: "opt", rows: rows.filter((r) => !r.jump), key: "v" }];
  if (jumps.size) layers.push({ name: t("l_jumps"), cls: "jump", rows: rows.filter((r) => r.jump), key: "v", dotsOnly: true });
  lineChart($("c-seg"), layers, t("f_now"));
}

// ---------- line chart ----------
// layers: [{name, cls, rows, key, tip, gap}] sharing one % axis; the first layer is the primary
// series (area fill). A legend is shown when there is more than one layer. gap: days between
// readings that break the line (default GAP_DAYS).
function lineChart(el, layers, label) {
  // Keep missing readings (null) as markers so the line breaks there instead of bridging them.
  const toAll = (l) => l.rows.map((s) => ({ t: toT(s.date), v: s[l.key], d: s }));
  const L = layers.map((l) => {
    const all = toAll(l);
    return { ...l, all, pts: all.filter((p) => p.v != null) };
  }).filter((l) => l.pts.length);
  const legend = L.length > 1
    ? `<div class="chart-legend">${L.map((l) => `<span><i class="key ${l.cls}"></i>${l.name}</span>`).join("")}</div>` : "";
  el.innerHTML = legend;
  const W = el.clientWidth, H = el.clientHeight - (legend ? el.firstElementChild.offsetHeight : 0);
  const m = { l: 40, r: 12, t: 10, b: 24 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  if (iw <= 0 || ih <= 0) return; // not laid out yet (hidden tab); the resize handler redraws
  if (!L.length || L[0].pts.length < 2) {
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}"><text class="empty" x="${W / 2}" y="${H / 2}" text-anchor="middle">${t("chart_empty")}</text></svg>`;
    return;
  }
  const all = L.flatMap((l) => l.pts);
  const t0 = Math.min(...all.map((p) => p.t)), t1 = Math.max(...all.map((p) => p.t));
  const bandMax = L.flatMap((l) => (l.band ? l.pts.map((p) => p.d[l.band]?.[1] ?? p.v) : []));
  const vmax = niceMax(Math.max(...all.map((p) => p.v), ...bandMax));
  const x = (tt) => m.l + ((tt - t0) / (t1 - t0)) * iw;
  const y = (v) => m.t + ih - (v / vmax) * ih;

  const ticksY = [0, vmax / 2, vmax];
  const ticksX = monthTicks(t0, t1, Math.max(2, Math.floor(iw / 70)));
  const seg = (run) => run.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
  const marks = L.map((l, li) => {
    // Break the line at missing readings and long gaps (monsoon clouds) instead of drawing a
    // slope between readings weeks apart that was never observed.
    const runs = [[]];
    let prev = null;
    l.all.forEach((p) => {
      const cur = runs[runs.length - 1];
      if (p.v == null) { if (cur.length) runs.push([]); prev = null; return; }
      if (prev && p.t - prev.t > (l.gap ?? GAP_DAYS) * dayMs && cur.length) runs.push([]);
      runs[runs.length - 1].push(p);
      prev = p;
    });
    if (!runs[runs.length - 1].length) runs.pop();
    // Likely range as a shaded band (instead of the plain area fill) when the layer has one.
    const band = !l.band ? "" : `<path class="band" d="${runs.filter((r) => r.length > 1).map((r) =>
      r.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.d[l.band][1]).toFixed(1)}`).join("") +
      [...r].reverse().map((p) => `L${x(p.t).toFixed(1)},${y(p.d[l.band][0]).toFixed(1)}`).join("") + "Z").join("")}"/>`;
    const area = li || l.band ? "" : `<path class="area" d="${runs.filter((r) => r.length > 1)
      .map((r) => `${seg(r)}L${x(r[r.length - 1].t)},${y(0)}L${x(r[0].t)},${y(0)}Z`).join("")}"/>`;
    // Primary: dots only where a point stands alone. Radar and dots-only layers: every point.
    const dots = l.cls === "rad" || l.dotsOnly ? l.pts : runs.filter((r) => r.length === 1).map((r) => r[0]);
    const last = l.pts[l.pts.length - 1];
    if (l.dotsOnly) return dots.map((p) => `<circle class="dot ${l.cls}" cx="${x(p.t)}" cy="${y(p.v)}" r="4"/>`).join("");
    return `${band}${area}<path class="line ${l.cls}" d="${runs.map(seg).join("")}"/>
      ${dots.map((p) => `<circle class="dot ${l.cls}" cx="${x(p.t)}" cy="${y(p.v)}" r="${li ? 3 : 4}"/>`).join("")}
      ${li ? `<circle class="dot ${l.cls}" cx="${x(last.t)}" cy="${y(last.v)}" r="4"/>` : ""}`;
  }).join("");

  el.innerHTML = `${legend}<svg viewBox="0 0 ${W} ${H}" style="height:${H}px" role="img" aria-label="${label}">
    <g class="axis">${ticksY.map((v) => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${nf(v)}%</text>`).join("")}
      ${ticksX.map((tt) => `<text x="${x(tt)}" y="${H - 6}" text-anchor="middle">${fmtShort(isoLocal(tt))}</text>`).join("")}
    </g>
    <line class="baseline" x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}"/>
    ${marks}
    <g class="hover" style="display:none"><line class="cross" y1="${m.t}" y2="${m.t + ih}"/>
      ${L.map((l) => `<circle class="dot ${l.cls}" r="5"/>`).join("")}</g>
    <rect x="${m.l}" y="0" width="${iw}" height="${H}" fill="transparent"/>
  </svg>`;

  const svg = el.querySelector("svg"), hover = svg.querySelector(".hover");
  const rect = svg.querySelector("rect"), rings = hover.querySelectorAll("circle");
  const nearest = (pts, tt) => pts.reduce((a, p) => (Math.abs(p.t - tt) < Math.abs(a.t - tt) ? p : a));
  const move = (ev) => {
    const b = svg.getBoundingClientRect();
    const tt = t0 + ((((ev.clientX - b.left) / b.width) * W - m.l) / iw) * (t1 - t0);
    const at = nearest(all, tt).t;
    hover.style.display = "";
    hover.querySelector("line").setAttribute("x1", x(at));
    hover.querySelector("line").setAttribute("x2", x(at));
    const rowsHtml = [];
    L.forEach((l, i) => {
      const p = nearest(l.pts, at);
      const show = Math.abs(p.t - at) <= 6 * dayMs;
      rings[i].style.display = show ? "" : "none";
      if (!show) return;
      rings[i].setAttribute("cx", x(p.t));
      rings[i].setAttribute("cy", y(p.v));
      const name = L.length > 1 ? `<i class="key ${l.cls}"></i>${l.name}` : label;
      const when = p.t !== at ? ` (${fmtDate(p.d.date)})` : "";
      const rng = l.band && p.d[l.band] ? ` <span class="tt-sub">${t("likely", { lo: nf(p.d[l.band][0]), hi: nf(p.d[l.band][1]) })}</span>` : "";
      rowsHtml.push(`<div>${name}: <span class="tt-val">${nf(p.v)}%</span>${rng}${when}</div>${l.tip ? l.tip(p.d) : ""}`);
    });
    showTip(`<div class="tt-title">${fmtDate(isoLocal(at))}</div>${rowsHtml.join("")}`, ev.clientX, ev.clientY);
  };
  rect.addEventListener("pointermove", move);
  rect.addEventListener("pointerdown", move);
  rect.addEventListener("pointerleave", () => { hover.style.display = "none"; hideTip(); });
}

function niceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const s of [1, 2, 2.5, 4, 5, 6, 8, 10]) if (s * p >= v) return s * p;
  return 10 * p;
}

function monthTicks(t0, t1, maxTicks) {
  const out = [];
  const d = new Date(t0); d.setDate(1); d.setMonth(d.getMonth() + 1);
  while (d.getTime() <= t1) { out.push(d.getTime()); d.setMonth(d.getMonth() + 1); }
  const step = Math.ceil(out.length / maxTicks) || 1;
  return out.filter((_, i) => i % step === 0);
}

// ---------- tiles ----------
// Observation in `rows` closest to `target` days before the last one, within +-`tol` days.
function closestTo(rows, tms, tol) {
  let best = null;
  rows.forEach((r) => {
    const dd = Math.abs(toT(r.date) - tms);
    if (dd <= tol * dayMs && (!best || dd < best.dd)) best = { r, dd };
  });
  return best?.r;
}

function setDelta(el, d) {
  el.textContent = d == null ? "–" : `${d > 0 ? "▲ +" : d < 0 ? "▼ " : ""}${nf(d)}`;
  el.className = "tile-value " + (d > 0 ? "delta-up" : d < 0 ? "delta-down" : "");
}

// When the weed season usually takes off and peaks (from past seasons), and where this one is.
function drawSeason() {
  // A note on how to read this water body: a narrow river, a small lake, or a reservoir whose level falls.
  const low = current.low_confidence_share ?? 0, r = current.river;
  const note = r.reservoir ? ["reservoir_title", "reservoir_text"]
    : low <= 0.35 ? null  // the Pawana: half; the other rivers: 4% and 12%
    : isLake() ? ["small_lake_title", "small_lake_text"] : ["narrow_title", "narrow_text"];
  $("narrow").hidden = !note;
  if (note) $("narrow").innerHTML = `<strong>${t(note[0])}</strong> ${t(note[1], { p: nf(low * 100, 0) })}`;
  const se = current.season, el = $("season");
  el.hidden = !se;
  if (!se) return;
  const y = se.current ? se.current.season : +current.latest_date.slice(0, 4) - (current.latest_date.slice(5) < "10-01" ? 1 : 0);
  const day = (n) => fmtDate(new Date(Date.UTC(y, 9, 1) + n * dayMs).toISOString().slice(0, 10));
  const start = se.start_error_days > 45
    ? t("se_start_irregular", { e: nf(se.start_error_days, 0) })
    : t("se_start", { d: day(se.start_day), a: day(se.start_range[0]), b: day(se.start_range[1]), e: nf(se.start_error_days, 0) });
  const peak = t("se_peak", { d: day(se.peak_day), p: nf(se.peak_pct, 0), lo: nf(se.peak_range[0], 0), hi: nf(se.peak_range[1], 0) });
  const now = !se.current ? "" : se.current.start ? t("se_now_started", { d: fmtDate(se.current.start) }) : t("se_now_not_yet");
  el.innerHTML = `<strong>${t("se_title")}</strong> ${start} ${peak} ${now}`;
}

// This season's curve over every earlier one, and whether the weather goes with the growth.
function drawSeasonCompare() {
  const rows = current.series.filter((s) => s.hyacinth_pct != null), y = seasonOf(current.latest_date);
  const seasons = [...new Set(rows.map((s) => seasonOf(s.date)))];
  $("sc-now").textContent = t("sc_now", { s: seasonName(y) });
  $("sc-past").textContent = t("sc_past", { a: seasonName(Math.min(...seasons)), b: seasonName(y - 1) });
  const dayName = (n) => new Date(Date.UTC(y, 9, 1) + n * dayMs).toLocaleDateString(locale(), { day: "numeric", month: "short", timeZone: "UTC" });
  const months = [9, 10, 11, 0, 1, 2, 3, 4, 5, 6, 7, 8].map((m) => new Date(2025, m, 1).toLocaleDateString(locale(), { month: "short" }));
  seasonChart($("c-seasons"), rows, { months, label: t("sc_title"), tipTitle: dayName });
  // Where the latest reading stands among earlier seasons on the same day of the year (within 12 days).
  const last = rows[rows.length - 1], day = seasonDay(last.date);
  const past = seasons.filter((s) => s !== y).map((s) => rows.filter((r) => seasonOf(r.date) === s)
    .reduce((a, r) => (!a || Math.abs(seasonDay(r.date) - day) < Math.abs(seasonDay(a.date) - day) ? r : a), null))
    .filter((r) => Math.abs(seasonDay(r.date) - day) <= 12).map((r) => r.hyacinth_pct).sort((a, b) => a - b);
  const mid = past.length % 2 ? past[(past.length - 1) / 2] : (past[past.length / 2 - 1] + past[past.length / 2]) / 2;
  $("sc-text").textContent = past.length < 3 ? "" : t("sc_text", { d: fmtDate(last.date), p: nf(last.hyacinth_pct), m: nf(mid),
    k: nf(past.filter((v) => v < last.hyacinth_pct).length, 0), n: nf(past.length, 0) });

  const w = current.weather;
  $("weather").hidden = !w;
  $("wx-table").hidden = !w?.seasons.length;
  if (!w) return;
  const pts = w.pairs.map((p) => ({ x: p.temp_c, y: p.change_pts_week, p }));
  const yMax = Math.ceil(Math.max(...pts.map((p) => Math.abs(p.y))) / 2) * 2 || 2;
  scatterChart($("c-weather"), pts, { x: [16, 32], y: [-yMax, yMax], zero: true, unitX: "°", label: t("wx_title"),
    xLabel: t("wx_x"), yLabel: t("wx_y"), tip: ({ p }) => `<div class="tt-title">${fmtDate(p.date)}</div>
      <div>${t("wx_tip", { c: nf(p.temp_c), v: (p.change_pts_week > 0 ? "+" : "") + nf(p.change_pts_week), r: nf(p.rain_mm, 0) })}</div>` });
  // Under 0.3, or a range that includes 0, temperature tells next to nothing about growth.
  const r = w.temp_correlation, [lo, hi] = w.temp_correlation_range || [-1, 1];
  const clear = r != null && Math.abs(r) >= 0.3 && lo * hi > 0;
  $("wx-text").textContent = `${t(clear ? (r > 0 ? "wx_warm_more" : "wx_warm_less") : "wx_none", { n: nf(pts.length, 0) })} ` +
    t("wx_stats", { r: nf(r, 2), lo: nf(lo, 2), hi: nf(hi, 2) }) +
    (w.rain_peak_correlation == null ? "" : ` ${t("wx_rain_few", { n: nf(w.rain_seasons, 0), r: nf(w.rain_peak_correlation, 2) })}`);
  const cell = (v, unit) => (v == null ? "–" : `${nf(v)}${unit}`);
  $("wx-seasons").querySelector("tbody").innerHTML = [...w.seasons].reverse().map((s) => `<tr><td>${seasonName(s.season)}</td>
    <td>${cell(s.monsoon_mm, " mm")}</td><td>${cell(s.winter_c, " °C")}</td>
    <td>${s.start_day == null ? "–" : dayName(s.start_day)}</td><td>${cell(s.peak_pct, "%")}</td></tr>`).join("");
}

// Muddiness against the river's (or area's) own record: each image's average muddiness of open water
// (mean NDTI) ranked among all its images, 0 = clearest ever, 50 = usual, 100 = muddiest. A fixed
// threshold read 0% on almost every image here, so this shows the changes that do happen.
function mudRank(rows) {
  const sorted = rows.map((r) => r.mean_ndti).filter((v) => v != null).sort((a, b) => a - b);
  const rank = (v) => {
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= v) lo = m + 1; else hi = m; }
    return Math.round((lo / sorted.length) * 100);
  };
  return rows.map((r) => ({ ...r, mud_rank: r.mean_ndti == null || !sorted.length ? null : rank(r.mean_ndti) }));
}
const mudWord = (r) => (r == null ? "–" : r >= 80 ? t("mud_more") : r <= 20 ? t("mud_less") : t("mud_usual"));

function drawTiles() {
  const s = current.series, last = s[s.length - 1];
  const reg = selectedRegion();
  const rows = reg ? reg.series : s;
  const now = rows[rows.length - 1];
  $("t-pct").textContent = now ? `${nf(now.hyacinth_pct)}%` : "–";
  const radarLast = current.radar?.series.at(-1);
  // Sentinel-2 has nothing newer but Landsat has: its rough river-wide estimate, labelled as such.
  const gap = !reg ? (current.gap_fill || []).at(-1) : null;
  if (gap) $("t-pct").textContent = `~${nf(gap.hyacinth_pct)}%`;
  $("t-pct-note").textContent = reg ? t("n_pct_region", { area: regionName(reg) })
    : gap ? t("n_pct_landsat", { date: fmtDate(gap.date), lo: nf(gap.range[0]), hi: nf(gap.range[1]), s2: fmtDate(last.date) })
    : radarLast && radarLast.date > last.date
      ? t("n_pct_radar", { date: fmtDate(last.date), rdate: fmtDate(radarLast.date), rpct: nf(radarLast.hyacinth_pct) })
      : now?.range ? t(isLake() ? "n_pct_range_lake" : "n_pct_range", { lo: nf(now.range[0]), hi: nf(now.range[1]) })
      : t(isLake() ? "n_pct_lake" : "n_pct");
  // Area covered: for a selected area, the latest reading of each of its stretches.
  const mine = current.segments.features.map((f) => f.properties).filter((p) => p.measurable && inRegion(p));
  const regKm2 = mine.reduce((s, p) => s + (p.hyacinth_pct / 100) * p.area_ha, 0) / 100;
  $("t-area").textContent = nf(reg ? regKm2 : last.hyacinth_km2, 2);
  $("t-area-note").textContent = reg ? t("n_area_region", { area: regionName(reg) }) : t("n_area");

  // Same time last year (closest clear date within 3 weeks of a year before).
  const yr = now && closestTo(rows, toT(now.date) - 365 * dayMs, 21);
  setDelta($("t-year"), yr ? +(now.hyacinth_pct - yr.hyacinth_pct).toFixed(1) : null);
  $("t-year-note").textContent = yr ? t("n_year", { pct: nf(yr.hyacinth_pct), date: fmtDate(yr.date) }) : t("n_year_none");

  // ~30 days: the latest observation 30-60 days earlier.
  const cutoff = now ? toT(now.date) - 30 * dayMs : 0;
  const ref = now && [...rows].reverse().find((p) => toT(p.date) <= cutoff && toT(p.date) >= cutoff - 30 * dayMs);
  setDelta($("t-change"), ref ? +(now.hyacinth_pct - ref.hyacinth_pct).toFixed(1) : null);
  $("t-change-note").textContent = ref ? t("n_change", { date: fmtDate(ref.date) }) : t("n_change_none");

  const look = current.outlook;
  const lo = look?.river;
  // For a selected area: its stretches' outlooks, weighted by their river area.
  const withLook = mine.filter((p) => p.outlook);
  const w = withLook.reduce((s, p) => s + p.area_ha, 0);
  const regLook = reg && w ? withLook.reduce((s, p) => s + p.outlook.pct * p.area_ha, 0) / w : null;
  $("t-outlook").textContent = reg ? (regLook == null ? "–" : `~${nf(regLook)}%`) : lo ? `~${nf(lo.pct)}%` : "–";
  $("t-outlook").className = "tile-value";
  $("t-outlook-note").textContent = !look ? t("n_outlook_none")
    : look.monsoon ? t("n_outlook_monsoon", { date: fmtDate(look.target_date) })
      : !lo ? t("n_outlook_none")
        : reg ? t("n_outlook_area", { area: regionName(reg), date: fmtDate(look.target_date), e: nf(look.mae_segment) })
          : t("n_outlook", { lo: nf(lo.low), hi: nf(lo.high), date: fmtDate(look.target_date) });

  // Muddy water: the selected area's own figure on its latest date, else the whole river.
  const mudRow = mudRank(rows).at(-1), mr = mudRow?.mud_rank;
  $("t-turbid").textContent = mudWord(mr);
  $("t-turbid-note").textContent = mr == null ? t("n_turbid_none") : t("n_mud_rank", { r: nf(mr, 0) });
}

// ---------- regions table ----------
function drawRegions() {
  const feats = current.segments.features.map((f) => f.properties);
  $("regions-note").hidden = !feats.some((p) => p.regions.length > 1); // the note is about border stretches
  $("regions").querySelector("tbody").innerHTML = current.regions.map((r) => {
    const rows = r.series, now = rows[rows.length - 1];
    const yr = now && closestTo(rows, toT(now.date) - 365 * dayMs, 21);
    const mine = feats.filter((p) => p.measurable && p.confidence !== "low" && !p.unconfirmed && (r.id === "other" ? !p.regions.length : p.regions.includes(r.id)));
    const worst = mine.reduce((a, p) => (!a || p.hyacinth_pct > a.hyacinth_pct ? p : a), null);
    const name = r.id === "other" ? t("outside") : regionName(r);
    return `<tr class="${state.region === r.id ? "on" : ""}" data-region="${r.id}">
      <td><button type="button" class="linkish">${name}</button></td>
      <td>${t("km_val", { km: nf(r.km) })}</td>
      <td><strong>${now ? nf(now.hyacinth_pct) + "%" : "–"}</strong></td>
      <td>${yr ? nf(yr.hyacinth_pct) + "%" : "–"}</td>
      <td>${worst ? `<button type="button" class="linkish" data-seg="${worst.id}">${segName(worst)}</button> ${nf(worst.hyacinth_pct)}%` : "–"}</td></tr>`;
  }).join("");
  $("regions").querySelectorAll("tr[data-region] td:first-child button").forEach((b) =>
    b.addEventListener("click", () => setRegion(b.closest("tr").dataset.region)));
  $("regions").querySelectorAll("button[data-seg]").forEach((b) =>
    b.addEventListener("click", () => selectSegment(+b.dataset.seg, true)));
}

// ---------- where to clear first, where the weed starts ----------
// Both lists and their tests on past seasons come from pipeline/planner.py; they follow the area and ward picked.
function drawPlan() {
  const props = new Map(current.segments.features.map((f) => [f.properties.id, f.properties]));
  const where = (p) => `<td><button type="button" class="linkish" data-seg="${p.id}">${segName(p)}</button><small>${p.wards.join(" / ") || segAreaLabel(p)}</small></td>`;
  const fill = (id, rows) => {
    const table = $(id);
    table.parentElement.hidden = !rows.length;
    table.querySelector("tbody").innerHTML = rows.join("");
    table.querySelectorAll("button[data-seg]").forEach((b) => b.addEventListener("click", () => selectSegment(+b.dataset.seg, true)));
  };
  const pl = current.plan;
  // The number is the place in the whole water body's order, also when one ward is picked.
  const rows = (pl?.stretches || []).map((r, i) => ({ ...r, rank: i + 1, p: props.get(r.segment) })).filter((r) => inView(r.p)).slice(0, 8);
  $("pl-text").textContent = !pl ? t("pl_reservoir") : !pl.ok ? t(pl.why === "few" ? "pl_few" : "pl_weak")
    : !pl.active ? t("pl_season") : rows.length ? t("pl_intro") : t("pl_none");
  fill("pl-table", rows.map((r) => `<tr><td>${nf(r.rank, 0)}</td>${where(r.p)}<td><strong>${nf(r.pct)}%</strong></td>
    <td>${t("pl_ha_val", { v: nf(r.ha) })}</td><td>${t("pl_ha_val", { v: nf(r.room_ha) })}</td></tr>`));
  $("pl-test").textContent = !pl?.ok ? "" : t("pl_test", { n: nf(pl.replays, 0), s: nf(pl.seasons, 0), k: nf(pl.top, 0), x: nf(pl.times_average, 2),
    lo: nf(pl.times_average_low, 2), b: nf(pl.biggest_times_average, 2) }) + (pl.times_average_low < 1.2 ? ` ${t("pl_modest")}` : "");
  $("pl-note").hidden = !rows.length;

  const st = current.starts;
  const early = (st?.stretches || []).map((r) => ({ ...r, p: props.get(r.segment) })).filter((r) => inView(r.p));
  const on = (n) => fmtDate(new Date(Date.UTC(st.season, 9, 1) + n * dayMs).toISOString().slice(0, 10));
  const about = (n) => new Date(Date.UTC(st.season, 9, 1) + n * dayMs).toLocaleDateString(locale(), { day: "numeric", month: "short", timeZone: "UTC" });
  $("st-text").textContent = !st ? t("pl_reservoir") : !st.ok ? t("st_none") : early.length ? t("st_intro", { p: nf(st.start_pct, 0) }) : t("st_none_area");
  fill("st-table", early.map((r) => `<tr>${where(r.p)}<td>${t("st_early_val", { a: nf(r.early, 0), n: nf(st.seasons, 0) })}</td><td>${about(r.day)}</td>
    <td>${r.this_season == null ? t("st_notyet") : on(r.this_season)}</td></tr>`));
  $("st-test").textContent = early.length ? t("st_test", { x: nf(st.times_chance) }) : "";
}

// ---------- ward league table ----------
let wardSort = "now";
const wardChange = (w) => (w.now == null || w.last_year == null ? null : +(w.now - w.last_year).toFixed(1));
function wardRows() {
  const rows = (current.wards || []).filter((w) => state.region === "all" || w.region === state.region)
    .map((w) => ({ ...w, change: wardChange(w) }));
  const val = (w) => w[wardSort];
  // Ranked wards first, highest first; low-confidence wards and missing figures after.
  return rows.sort((a, b) => (b.ranked - a.ranked) || ((val(b) ?? -1e9) - (val(a) ?? -1e9)));
}
function drawWards() {
  const panel = $("wards"), rows = wardRows();
  panel.hidden = !rows.length;
  if (!rows.length) return;
  document.querySelectorAll("[data-wsort]").forEach((b) => b.classList.toggle("on", b.dataset.wsort === wardSort));
  const props = new Map(current.segments.features.map((f) => [f.properties.id, f.properties]));
  const pct = (v) => (v == null ? "–" : `${nf(v)}%`);
  let rank = 0;
  panel.querySelector("tbody").innerHTML = rows.map((w) => {
    const key = `${w.region}:${w.ward}`, worst = w.worst != null ? props.get(w.worst) : null;
    const corp = state.region === "all" ? ` <small>${regionName(current.regions.find((r) => r.id === w.region))}</small>` : "";
    const ch = w.change == null ? "–" : `<span class="${w.change > 0 ? "delta-up" : w.change < 0 ? "delta-down" : ""}">${w.change > 0 ? "+" : ""}${t("pts", { v: nf(w.change) })}</span>`;
    return `<tr class="${state.ward === key ? "on" : ""} ${w.ranked ? "" : "unranked"}" data-ward="${key.replace(/"/g, "&quot;")}">
      <td>${w.ranked ? nf(++rank, 0) : "–"}</td>
      <td><button type="button" class="linkish">${w.ward}</button>${corp}${w.ranked ? "" : ` <small class="conf-why">${t("w_low_conf")}</small>`}
        <small><a href="ward.html?${new URLSearchParams({ river: current.river.id, ward: key, ...(state.lang !== "en" ? { lang: state.lang } : {}) })}">${t("wr_report")}</a></small></td>
      <td><strong>${pct(w.now)}</strong></td><td>${pct(w.last_year)}</td><td>${ch}</td><td>${pct(w.avg_12m)}</td>
      <td>${nf(w.cleanups_12m, 0)}${w.confirmed_12m ? `<small>${t("w_confirmed", { n: nf(w.confirmed_12m, 0) })}</small>` : ""}</td>
      <td>${w.regrowth_days == null ? "–" : t("w_days", { n: nf(w.regrowth_days, 0) }) + `<small>${t("w_days_of", { c: nf(w.regrowth_n, 0) })}</small>`}</td>
      <td>${worst ? `<button type="button" class="linkish" data-seg="${worst.id}">${segName(worst)}</button>` : "–"}</td></tr>`;
  }).join("");
  panel.querySelectorAll("tr[data-ward] td:nth-child(2) button").forEach((b) => b.addEventListener("click", () => {
    setWard(b.closest("tr").dataset.ward);
    $("map").scrollIntoView({ behavior: "smooth", block: "center" });
  }));
  panel.querySelectorAll("button[data-seg]").forEach((b) => b.addEventListener("click", () => selectSegment(+b.dataset.seg, true)));
}

// ---------- charts + table ----------
function drawCharts() {
  if (!current) return;
  const optical = (key) => ({ name: t("l_optical"), cls: "opt", rows: current.series, key,
    tip: (s) => `<div class="tt-sub">${t("tt_cloudfree", { p: nf(s.valid_fraction * 100, 0) })}</div>` });
  const hy = [{ ...optical("hyacinth_pct"), band: "range" }];
  const reg = selectedRegion();
  if (reg) {
    hy[0].name = t("l_whole");
    hy.push({ name: t("l_region", { area: reg.id === "other" ? t("outside") : regionName(reg) }), cls: "reg", rows: reg.series, key: "hyacinth_pct" });
  }
  if (current.radar) {
    hy.push({ name: t("l_radar", { e: nf(current.radar.mae_pct) }), cls: "rad", rows: current.radar.series, key: "hyacinth_pct", gap: 30 });
  }
  const lc = current.landsat_check;
  if (lc?.series && !reg) {
    hy.push({ name: t("l_landsat"), cls: "ls", rows: lc.series, key: "landsat_pct", dotsOnly: true });
  }
  if (current.gap_fill?.length && !reg) {
    hy.push({ name: t("l_gap"), cls: "gap", rows: current.gap_fill, key: "hyacinth_pct", dotsOnly: true, band: "range" });
  }
  lineChart($("c-hy"), hy, t("c_hy"));
  const tu = [{ ...optical("mud_rank"), rows: mudRank(current.series) }];
  if (reg) {
    tu[0].name = t("l_whole");
    tu.push({ name: t("l_region", { area: reg.id === "other" ? t("outside") : regionName(reg) }), cls: "reg", rows: mudRank(reg.series), key: "mud_rank" });
  }
  lineChart($("c-tu"), tu, t("c_tu"));
  drawSeasonCompare();
  if (selected != null) drawDetail();
}

function drawTable() {
  const rows = {};
  current.series.forEach((s) => (rows[s.date] = { ...s }));
  (current.rejected_dates || []).forEach((r) => (rows[r.date] = { ...r, rejected: true }));
  (current.radar?.series || []).forEach((r) => (rows[r.date] = { ...rows[r.date], date: r.date, radar_pct: r.hyacinth_pct }));
  const cell = (v, d = 1) => `<td>${v == null ? "" : nf(v, d)}</td>`;
  document.querySelector("#table tbody").innerHTML = Object.values(rows)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .map((s) => s.rejected ? `<tr class="rejected"><td>${fmtDate(s.date)}</td><td colspan="6">${t(`rejected_${s.reason}`,
        { aot: nf(s.aot, 2), c: nf((s.cloud_share || 0) * 100, 0), pct: nf(s.hyacinth_pct) })}</td>` +
        `<td><a href="${photoUrl(s.scene, riverFeature(), 0.005)}" target="_blank" rel="noopener">${t("photo_link")}</a></td></tr>`
      : `<tr><td>${fmtDate(s.date)}</td>${cell(s.hyacinth_pct)}${cell(s.radar_pct)}${cell(s.hyacinth_km2, 3)}${cell(s.open_water_pct)}${cell(s.turbid_pct)}${cell(s.valid_fraction == null ? null : s.valid_fraction * 100, 0)}<td>${s.scene ? `<a href="${photoUrl(s.scene, riverFeature(), 0.005)}" target="_blank" rel="noopener">${t("photo_link")}</a>` : ""}</td></tr>`)
    .join("");
}

// ---------- cross-checks by other satellites ----------
function drawChecks() {
  const lc = current.landsat_check, rad = current.radar, syn = current.synthetic_test, rc = current.muddy_rain_check;
  // Below 65% the other satellite is not much better than a coin toss at telling up from down.
  const dir = (d) => (!d ? "–" : t("x_dir_val", { p: nf(d.share * 100, 0), n: nf(d.changes, 0) }) +
    (d.share < 0.65 ? ` <span class="weak">${t("x_weak")}</span>` : ""));
  const pct = (v) => `${nf(v * 100, 0)}%`;
  const cards = []; // [title, [[label, value], ...]]
  if (lc) cards.push([t("x_landsat"), [[t("x_pairs"), nf(lc.pairs, 0)], [t("x_dir"), dir(lc.direction)],
    [t("x_diffh"), t("x_diff_ls", { d: nf(lc.river_mae_pts), b: (lc.river_bias_pts > 0 ? "+" : "") + nf(lc.river_bias_pts) })],
    [t("x_checked"), lc.checked ? fmtDate(lc.checked) : "–"],
    ...(current.landsat_standin ? [[t("x_gap"), current.landsat_standin.used
      ? t("x_gap_used", { e: nf(current.landsat_standin.error80), n: nf(current.landsat_standin.pairs, 0) })
      : `${t("x_gap_not", { r: nf(current.landsat_standin.correlation, 2) })}`]] : [])]]);
  if (rad) cards.push([t("x_radar"), [[t("x_pairs"), nf(rad.pairs, 0)], [t("x_dir"), dir(rad.direction)],
    [t("x_diffh"), t("x_diff", { d: nf(rad.mae_pct) })], [t("x_checked"), t("x_every_run")]]]);
  if (syn) {
    const big = syn.by_size.filter((r) => r.m2 >= syn.big_m2), small = syn.by_size.at(0);
    const seen = Math.min(...syn.by_size.map((r) => r.seen_share));
    cards.push([t("x_synthetic"), [
      [t("x_syn_big", { m2: nf(syn.big_m2, 0) }), big.map((r) => t("x_syn_area", { m2: nf(r.m2, 0), p: pct(r.found_share) })).join("<br>")],
      [t("x_syn_small", { m2: nf(small.m2, 0) }), t("x_syn_counted", { p: pct(small.found_share), o: pct(small.old_rule_found_share) }) +
        (small.found_share > 1.3 ? ` <span class="weak">${t("x_syn_over")}</span>` : "")],
      [t("x_syn_seen"), pct(seen)]]]);
  }
  if (lc?.ndti_pairs || rc) cards.push([t("x_muddy"), [
    ...(lc?.ndti_pairs ? [[t("x_muddy_landsat"), t("x_corr", { r: nf(lc.ndti_correlation, 2), n: nf(lc.ndti_pairs, 0) }) +
      (lc.ndti_correlation < 0.5 ? ` <span class="weak">${t("x_weak_corr")}</span>` : "")],
      [t("x_dir"), dir(lc.ndti_direction)]] : []),
    ...(rc ? [[t("x_muddy_rain"), rc.enough ? t("x_rain_val", { p: pct(rc.share_muddier), n: nf(rc.wet_images, 0) })
      : `${t("x_rain_few", { n: nf(rc.wet_images, 0) })} <span class="weak">${t("x_no_verdict")}</span>`]] : [])]]);
  $("checks").hidden = !cards.length;
  $("checks").querySelector(".check-cards").innerHTML = cards.map(([name, facts]) => `<div class="check-card"><h3>${name}</h3>
    <dl>${facts.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl></div>`).join("");
}

function drawAbout() {
  const th = current.thresholds, look = current.outlook;
  const vars = { ndvi: nf(th.hyacinth_ndvi, 2), mat: nf(th.mat_ndvi, 2), ndti: nf(th.turbid_ndti, 2), a: nf(look?.alert_pct ?? 30, 0),
    mae: nf(look?.mae_river), maes: nf(look?.mae_segment) };
  const ft = current.flood_test?.flood_test?.at(-1);
  if (ft) Object.assign(vars, { fy: ft.year, fn: nf(ft.dry_green_px, 0), fc: nf(ft.cleared_px, 0), fs: nf(ft.stayed_px, 0),
    fch: nf(ft.channel_cleared_share * 100, 0), fgc: nf(ft.green_channel_stayed_share * 100, 0) });
  const lc = current.landsat_check;
  vars.landsat = lc ? t("about_landsat", { n: nf(lc.pairs, 0), mae: nf(lc.river_mae_pts), bias: (lc.river_bias_pts > 0 ? "+" : "") + nf(lc.river_bias_pts),
    r: nf(lc.river_correlation, 2), sr: nf(lc.stretch_correlation, 2), smae: nf(lc.stretch_mae_pts) }) : "";
  const u = current.uncertainty;
  if (u) Object.assign(vars, { rn: nf(u.river_noise_pts), rp: nf(u.river_pairs, 0), sh: nf(u.segment_noise_pts.high),
    nrej: nf((current.rejected_dates || []).length, 0),
    nj: nf(u.one_off_jumps, 0), nr: nf(u.readings, 0) });
  document.querySelectorAll("[data-i18n-html]").forEach((el) => (el.innerHTML = t(el.dataset.i18nHtml, vars)));
  const el = $("radar-about");
  el.hidden = !current.radar;
  if (current.radar) el.innerHTML = t("radar_about", { pairs: nf(current.radar.pairs, 0), mae: nf(current.radar.mae_pct) });
}

// ---------- downloads ----------
function download(name, header, rows) {
  const esc = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v);
  const text = [header, ...rows].map((r) => r.map(esc).join(",")).join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + text], { type: "text/csv;charset=utf-8" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
// Citation and embed code for the river on screen (both change with the river and language).
function drawShareTools() {
  const river = state.lang === "mr" ? current.river.name_mr || current.river.name : current.river.name;
  const site = `${location.origin}${location.pathname}`;
  $("cite").textContent = t("cite", { river, date: fmtDate(current.latest_date), year: current.latest_date.slice(0, 4), url: `${site}?river=${current.river.id}` });
  const src = `${site.replace(/index\.html$/, "")}embed.html?river=${current.river.id}${state.lang !== "en" ? `&lang=${state.lang}` : ""}`;
  $("embed-code").value = `<iframe src="${src}" title="River Watch: ${river}" width="360" height="260" style="border:0;max-width:100%" loading="lazy"></iframe>`;
  $("embed-preview").href = src;
  $("dl-zip").href = `download/${current.river.id}.zip`;
  document.querySelectorAll(".method-link").forEach((a) => (a.href = `method.html${state.lang !== "en" ? "?lang=mr" : ""}`));
}
function initDownloads() {
  $("dl-events").addEventListener("click", () => {
    const props = new Map(current.segments.features.map((f) => [f.properties.id, f.properties]));
    download(`${current.river.id}-cleanups-and-drops.csv`,
      ["stretch", "place", "wards", "date_before", "date_after", "pct_before", "pct_after", "likely_cause", "operation",
        "confirmed_cleanup", "regrowth_days", "rain_mm"],
      (current.cleanup_events || []).map((e) => { const p = props.get(e.segment) || {};
        return [e.segment + 1, p.place, (p.wards || []).join(" / "), e.from, e.to, e.before, e.after, e.cause, e.operation,
          e.confirmed_cleanup ? "yes" : "", e.regrowth_days, e.rain_mm]; }));
    rwEvent("download-events");
  });
  $("dl-zip").addEventListener("click", () => rwEvent("download-zip"));
  $("dl-geo").addEventListener("click", () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(current.segments)], { type: "application/geo+json" }));
    a.download = `${current.river.id}-stretches.geojson`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    rwEvent("download-geojson");
  });
  $("embed-copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($("embed-code").value); $("embed-copy").textContent = t("copied"); }
    catch { $("embed-code").select(); }
    setTimeout(() => ($("embed-copy").textContent = t("embed_copy")), 1500);
    rwEvent("embed-copy");
  });
  $("embed-code").addEventListener("focus", (e) => e.target.select());
  $("dl-dates").addEventListener("click", () => {
    const radar = Object.fromEntries((current.radar?.series || []).map((r) => [r.date, r.hyacinth_pct]));
    rwEvent("download-dates");
    download(`${current.river.id}-by-date.csv`,
      ["date", "hyacinth_pct", "hyacinth_km2", "open_water_pct", "muddy_pct_of_open_water", "cloud_free_pct", "radar_hyacinth_pct",
        ...current.regions.map((r) => `hyacinth_pct_${r.id}`)],
      current.series.map((s) => [s.date, s.hyacinth_pct, s.hyacinth_km2, s.open_water_pct, s.turbid_pct,
        Math.round(s.valid_fraction * 100), radar[s.date],
        ...current.regions.map((r) => r.series.find((x) => x.date === s.date)?.hyacinth_pct)]));
  });
  $("dl-segs").addEventListener("click", () => {
    rwEvent("download-stretches");
    download(`${current.river.id}-by-stretch.csv`,
      ["stretch", "km_from_start", "place", "area", "wards", "hyacinth_pct", "last_clear_date", "change_30d_pts",
        "outlook_14d_pct", "chance_above_alert", "confidence", "confidence_reasons", "river_area_ha", "green_channel_ha", "lat", "lon"],
      current.segments.features.map((f) => {
        const p = f.properties, pts = pointsOf(f.geometry), c = pts[Math.floor(pts.length / 2)];
        return [p.id + 1, p.km, p.place, p.regions.join("+") || "outside", p.wards.join(" / "), p.hyacinth_pct, p.date,
          p.change_pct, p.outlook?.pct, p.outlook?.p_alert, p.confidence, (p.confidence_why || []).join(" ") || p.why, p.area_ha, p.green_channel_ha, c[1], c[0]];
      }));
  });
}

// ---------- share card ----------
// A picture of what is on screen (a stretch, a ward, an area or the whole river) with its latest
// figure and last year's trend, for WhatsApp and the like: the phone's share sheet where it takes
// pictures, else a preview with download and WhatsApp buttons. Light colours whatever the theme.
const CARD_COLORS = ["#4b9bc8", "#ec8a5e", "#e0602c", "#b8451a", "#7f2c0e"];
const cardColor = (v) => CARD_COLORS[BINS.filter((b) => v >= b).length];
function change30(rows) {
  const now = rows.at(-1);
  if (!now) return null;
  const cutoff = toT(now.date) - 30 * dayMs;
  const ref = [...rows].reverse().find((p) => toT(p.date) <= cutoff && toT(p.date) >= cutoff - 30 * dayMs);
  return ref ? now.v - ref.v : null;
}
function shareContext() {
  const river = state.lang === "mr" ? current.river.name_mr || current.river.name : current.river.name;
  const props = new Map(current.segments.features.map((f) => [f.properties.id, f.properties]));
  const sh = current.segment_history;
  const p = selected == null ? null : props.get(selected);
  if (p?.measurable) {
    const rows = sh.dates.map((d, i) => ({ date: d, v: sh.hyacinth_pct[i][p.id] })).filter((r) => r.v != null);
    return { title: segName(p), sub: river, pct: p.hyacinth_pct, date: p.date, change: p.change_pct, rows };
  }
  const w = state.ward && (current.wards || []).find((x) => `${x.region}:${x.ward}` === state.ward);
  if (w) {  // the ward's stretches, weighted by river area, on dates when half of it was seen
    const total = w.segments.reduce((a, k) => a + (props.get(k)?.area_ha || 0), 0);
    const rows = sh.dates.map((d, i) => {
      let sum = 0, seen = 0;
      w.segments.forEach((k) => { const v = sh.hyacinth_pct[i][k], a = props.get(k)?.area_ha || 0; if (v != null) { sum += v * a; seen += a; } });
      return total && seen >= 0.5 * total ? { date: d, v: sum / seen } : null;
    }).filter(Boolean);
    return { title: t("share_ward", { ward: w.ward }), sub: `${regionName(current.regions.find((r) => r.id === w.region) || { name: w.region })} · ${river}`,
      pct: rows.at(-1)?.v, date: rows.at(-1)?.date, change: change30(rows), rows };
  }
  const reg = selectedRegion();
  const rows = (reg ? reg.series : current.series).map((x) => ({ date: x.date, v: x.hyacinth_pct }));
  return { title: reg ? regionName(reg) : river, sub: reg ? river : t(isLake() ? "share_whole_lake" : "share_whole_river"),
    pct: rows.at(-1)?.v, date: rows.at(-1)?.date, change: change30(rows), rows };
}
function drawCard(c) {
  const W = 1200, H = 630, cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  const g = cv.getContext("2d");
  const font = (w, px) => `${w} ${px}px system-ui, -apple-system, "Segoe UI", "Noto Sans Devanagari", "Nirmala UI", sans-serif`;
  const text = (str, x, y, w, px, color, max) => {
    g.font = font(w, px); g.fillStyle = color;
    let s2 = String(str);
    while (max && g.measureText(s2).width > max && s2.length > 4) s2 = s2.slice(0, -2) + "…";
    g.fillText(s2, x, y);
  };
  g.fillStyle = "#fbfaf7"; g.fillRect(0, 0, W, H);
  g.fillStyle = "#1f6f8b"; g.fillRect(0, 0, W, 10);
  text(t("share_brand"), 60, 70, 600, 26, "#1f6f8b");
  text(c.title, 60, 140, 700, 50, "#161616", W - 120);
  text(c.sub, 60, 186, 400, 28, "#555", W - 120);
  text(`${nf(c.pct)}%`, 60, 330, 800, 120, cardColor(c.pct ?? 0));
  text(t("share_cover"), 60, 380, 500, 28, "#333", 520);
  text(t("share_seen", { date: fmtDate(c.date) }), 60, 420, 400, 26, "#555", 520);
  if (c.change != null) text(t("share_change", { v: `${c.change > 0 ? "+" : ""}${nf(c.change)}` }), 60, 462, 600, 28,
    c.change > 0 ? "#b8451a" : "#2f7d4f", 520);
  // Last 12 months, as a small chart on the right.
  const last = c.rows.length ? toT(c.rows.at(-1).date) : 0, yr = c.rows.filter((r) => last - toT(r.date) <= 365 * dayMs);
  const X0 = 640, X1 = 1140, Y0 = 240, Y1 = 470;
  if (yr.length > 1) {
    const vmax = Math.max(10, Math.ceil(Math.max(...yr.map((r) => r.v)) / 10) * 10), t0 = toT(yr[0].date);
    const x = (d) => X0 + ((toT(d) - t0) / Math.max(last - t0, 1)) * (X1 - X0), y = (v) => Y1 - (v / vmax) * (Y1 - Y0);
    g.strokeStyle = "#ddd"; g.lineWidth = 1;
    [0, vmax / 2, vmax].forEach((v) => { g.beginPath(); g.moveTo(X0, y(v)); g.lineTo(X1, y(v)); g.stroke(); text(`${nf(v, 0)}%`, X1 + 8, y(v) + 7, 400, 18, "#888"); });
    g.beginPath(); yr.forEach((r, i) => (i ? g.lineTo(x(r.date), y(r.v)) : g.moveTo(x(r.date), y(r.v))));
    g.lineTo(x(yr.at(-1).date), Y1); g.lineTo(X0, Y1); g.closePath(); g.fillStyle = "rgba(31,111,139,0.12)"; g.fill();
    g.beginPath(); yr.forEach((r, i) => (i ? g.lineTo(x(r.date), y(r.v)) : g.moveTo(x(r.date), y(r.v))));
    g.strokeStyle = "#1f6f8b"; g.lineWidth = 3; g.stroke();
    text(t("share_year"), X0, Y0 - 18, 600, 22, "#555");
    text(fmtDate(yr[0].date), X0, Y1 + 30, 400, 18, "#888");
    g.textAlign = "right"; text(fmtDate(yr.at(-1).date), X1, Y1 + 30, 400, 18, "#888"); g.textAlign = "left";
  }
  g.fillStyle = "#e9e6df"; g.fillRect(0, 530, W, 100);
  text(`${location.host}${location.pathname}`, 60, 575, 600, 28, "#1f6f8b", W - 120);
  text(t("share_source"), 60, 608, 400, 20, "#666", W - 120);
  return cv;
}
async function shareCard() {
  const c = shareContext();
  if (c.pct == null) return;
  const cv = drawCard(c);
  const blob = await new Promise((r) => cv.toBlob(r, "image/png"));
  const msg = t("share_text", { place: c.title, pct: nf(c.pct), date: fmtDate(c.date) });
  const file = new File([blob], "river-watch.png", { type: "image/png" });
  rwEvent("share");
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], text: `${msg} ${location.href}` }); return; }
    catch (e) { if (e.name === "AbortError") return; }
  }
  const url = URL.createObjectURL(blob), dlg = $("share-dlg");
  $("share-img").src = url;
  $("share-dl").href = url;
  $("share-wa").href = `https://wa.me/?text=${encodeURIComponent(`${msg} ${location.href}`)}`;
  dlg.showModal();
  dlg.addEventListener("close", () => URL.revokeObjectURL(url), { once: true });
}

// ---------- state ----------
function syncUrl() {
  const r = new URLSearchParams({ river: $("river").value });
  if (state.region !== "all") r.set("area", state.region);
  if (state.lang !== "en") r.set("lang", state.lang);
  $("report-link").href = `report.html?${r}`;
  const q = new URLSearchParams();
  q.set("river", $("river").value);
  if (state.region !== "all") q.set("area", state.region);
  if (state.ward) q.set("ward", state.ward);
  if (state.lang !== "en") q.set("lang", state.lang);
  if (selected != null) q.set("stretch", selected + 1);
  history.replaceState(null, "", `?${q}`);
}

function fillRiverSelect() {
  const sel = $("river"), keep = sel.value;
  const opt = (r) => `<option value="${r.id}">${state.lang === "mr" ? r.name_mr || r.name : r.name}</option>`;
  const lakes = riverIndex.rivers.filter((r) => r.kind === "lake"), rivers = riverIndex.rivers.filter((r) => r.kind !== "lake");
  sel.innerHTML = lakes.length
    ? `<optgroup label="${t("g_rivers")}">${rivers.map(opt).join("")}</optgroup><optgroup label="${t("g_lakes")}">${lakes.map(opt).join("")}</optgroup>`
    : rivers.map(opt).join("");
  if (keep) sel.value = keep;
}
const isLake = () => current?.river.kind === "lake";

function fillRegionSelect() {
  const sel = $("region");
  sel.innerHTML = `<option value="all">${t("all_areas")}</option>` + current.regions
    .map((r) => `<option value="${r.id}">${r.id === "other" ? t("outside") : regionName(r)}</option>`).join("");
  sel.value = current.regions.some((r) => r.id === state.region) ? state.region : "all";
  state.region = sel.value;
}

function setRegion(id) {
  state.region = id;
  state.ward = "";
  $("region").value = id;
  fillWardSelect();
  syncUrl();
  renderAll(true);
}

// Wards the selected area's stretches run through, upstream to downstream, grouped by corporation.
function fillWardSelect() {
  const sel = $("ward"), first = new Map(), count = new Map();
  current.segments.features.forEach(({ properties: p }) => {
    if (!inRegion(p)) return;
    wardKeys(p).forEach((k) => {
      if (!first.has(k)) first.set(k, p.id);
      count.set(k, (count.get(k) || 0) + 1);
    });
  });
  const keys = [...first.keys()].sort((a, b) => first.get(a) - first.get(b));
  const opt = (k) => `<option value="${k.replace(/"/g, "&quot;")}">${k.slice(k.indexOf(":") + 1)} · ${t("n_stretches", { n: nf(count.get(k), 0) })}</option>`;
  sel.innerHTML = `<option value="">${t("all_wards")}</option>` + current.regions
    .filter((r) => keys.some((k) => k.startsWith(r.id + ":")))
    .map((r) => `<optgroup label="${regionName(r)}">${keys.filter((k) => k.startsWith(r.id + ":")).map(opt).join("")}</optgroup>`).join("");
  if (!keys.includes(state.ward)) state.ward = "";
  sel.value = state.ward;
  sel.closest("label").hidden = !keys.length;
}

function setWard(w) {
  state.ward = w;
  $("ward").value = w;
  selected = null;
  syncUrl();
  drawDetail();
  renderAll(true);
}

function setLang(lang) {
  state.lang = lang;
  try { localStorage.setItem("lang", lang); } catch { /* private mode */ }
  syncUrl();
  applyStaticText();
  if (current) { fillRiverSelect(); fillRegionSelect(); fillWardSelect(); renderAll(false); }
}

// "12 minutes ago", in the page's language.
function ago(iso) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 6e4);
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" });
  return min < 60 ? rtf.format(-min, "minute") : min < 48 * 60 ? rtf.format(-Math.round(min / 60), "hour")
    : rtf.format(-Math.round(min / 1440), "day");
}

// The update line and its warning. The update checks for new images at least twice a day; if it
// has not for 36 hours it has stopped. Otherwise an old image just means none newer was published
// (or it was cloudy): say which, rather than show old figures as current or cry wolf.
function drawStatus() {
  document.querySelector('[data-i18n="u_river"]').textContent = t(isLake() ? "u_lake" : "u_river");
  document.querySelector('[data-i18n="map_title"]').textContent = t(isLake() ? "map_title_lake" : "map_title");
  const gap = (current.gap_fill || []).at(-1);
  $("meta").textContent = t("meta", { date: fmtDate(current.latest_date), n: nf(current.series.length, 0) }) +
    (gap ? " · " + t("meta_landsat", { date: fmtDate(gap.date) }) : "") +
    (status?.cloudy?.[current.river.id] ? " · " + t("meta_cloudy", { date: fmtDate(status.cloudy[current.river.id]) }) : "") +
    (status?.checked ? " · " + t("checked", { ago: ago(status.checked) }) : "");
  const age = Math.floor((Date.now() - toT(current.latest_date)) / dayMs), month = new Date().getMonth() + 1;
  const checkedH = status?.checked ? (Date.now() - new Date(status.checked).getTime()) / 36e5 : null;
  const old = age > 12 && !(month >= 6 && month <= 9), vars = { n: nf(age, 0), date: fmtDate(current.latest_date) };
  const el = $("stale");
  if (checkedH != null && checkedH > 36) {
    el.className = "stale"; el.hidden = false; el.textContent = t("stale_stopped", { ...vars, ago: ago(status.checked) });
  } else if (old) {
    el.className = status ? "stale note" : "stale"; el.hidden = false;
    el.textContent = status ? t("stale_no_images", { ...vars, ago: ago(status.checked) }) : t("stale", vars);
  } else el.hidden = true;
}

function renderAll(fit) {
  drawStatus();
  drawShareTools();
  drawLegend();
  drawTiles();
  drawSeason();
  drawSegments(fit);
  setIdx(idx);
  if (playTimer) $("play").textContent = t("pause");
  document.querySelectorAll("[data-list]").forEach((b) => b.classList.toggle("on", b.dataset.list === listMode));
  drawList();
  drawRegions();
  drawPlan();
  drawWards();
  drawCharts();
  drawTable();
  drawChecks();
  drawAbout();
  drawDetail();
}

// ---------- load ----------
// refresh: new data for the river on screen; keep the view (area, ward, stretch, map position) and
// the slider's date, or move it to the new latest image if it was on the latest.
async function loadRiver(id, refresh = false) {
  const prev = refresh && current ? { date: current.segment_history.dates[idx], atLatest: idx === current.segment_history.dates.length - 1 } : null;
  stopPlay();
  current = await fetch(`data/${id}.json`, { cache: "no-cache" }).then((r) => r.json());
  current.regions ??= [];
  const dates = current.segment_history.dates;
  idx = prev && !prev.atLatest && dates.includes(prev.date) ? dates.indexOf(prev.date) : dates.length - 1;
  $("slider").max = dates.length - 1;
  fillRegionSelect();
  fillWardSelect();
  if (selected != null && !current.segments.features.some((f) => f.properties.id === selected)) selected = null;
  renderAll(!refresh);
}

// Live: every 5 minutes (and when the tab comes back into view) look for a newer update and redraw
// in place. Two small files are read; the river's data only when its version changed.
async function checkForUpdate() {
  try {
    status = await fetch("status.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null));
  } catch { status = null; }
  try {
    const idxNew = await fetch("data/index.json", { cache: "no-cache" }).then((r) => r.json());
    const id = $("river").value, was = riverIndex.rivers.find((r) => r.id === id), now = idxNew.rivers.find((r) => r.id === id);
    riverIndex = idxNew;
    if (now && was && (now.version !== was.version || now.latest_date !== was.latest_date)) {
      await loadRiver(id, true);
      const note = $("live");
      note.textContent = t("refreshed", { date: fmtDate(current.latest_date) });
      note.hidden = false;
      setTimeout(() => (note.hidden = true), 15000);
      return;
    }
  } catch { /* offline for a moment: try again next time */ }
  if (current) drawStatus();
}

async function main() {
  const q = new URLSearchParams(location.search);
  let saved = null;
  try { saved = localStorage.getItem("lang"); } catch { /* private mode */ }
  state.lang = q.get("lang") || saved || "en";
  if (!STRINGS[state.lang]) state.lang = "en";
  state.region = q.get("area") || "all";
  state.ward = q.get("ward") || "";
  const st = parseInt(q.get("stretch"), 10);
  if (st > 0) selected = st - 1;
  applyStaticText();

  initMap();
  initSlider();
  initDownloads();
  document.querySelectorAll("[data-lang]").forEach((b) => b.addEventListener("click", () => setLang(b.dataset.lang)));
  document.querySelectorAll("[data-list]").forEach((b) => b.addEventListener("click", () => { listMode = b.dataset.list; renderAll(false); }));
  document.querySelectorAll("[data-wsort]").forEach((b) => b.addEventListener("click", () => { wardSort = b.dataset.wsort; drawWards(); }));
  $("dl-wards").addEventListener("click", () => download(`${current.river.id}-wards.csv`,
    ["rank_by_" + wardSort, "corporation", "ward", "river_km", "weed_now_pct", "a_year_ago_pct", "change_pts", "avg_12_months_pct",
      "probable_cleanups_12_months", "confirmed_cleanups_12_months", "probable_cleanups_since_2017", "confirmed_cleanups_since_2017", "median_days_back_to_half", "cleanups_with_regrowth_seen",
      "share_reliable", "worst_stretch"],
    wardRows().map((w, i) => [w.ranked ? i + 1 : "", w.region.toUpperCase(), w.ward, w.km, w.now, w.last_year, w.change, w.avg_12m,
      w.cleanups_12m, w.confirmed_12m, w.cleanups, w.confirmed_cleanups, w.regrowth_days, w.regrowth_n, w.reliable, w.worst == null ? "" : w.worst + 1])));
  $("region").addEventListener("change", (e) => setRegion(e.target.value));
  $("ward").addEventListener("change", (e) => setWard(e.target.value));
  $("d-close").addEventListener("click", () => { selected = null; syncUrl(); drawDetail(); });
  $("d-facts").addEventListener("click", (e) => {
    const b = e.target.closest("[data-pair]");
    if (!b) return;
    const [d1, d2] = b.dataset.pair.split("|");
    pairFocus = { d1, d2 };
    drawDetail();
    $("d-pair").scrollIntoView({ behavior: "smooth", block: "nearest" });
    rwEvent("before-after");
  });
  $("share").addEventListener("click", shareCard);
  $("d-share").addEventListener("click", shareCard);
  $("share-close").addEventListener("click", () => $("share-dlg").close());
  $("share-wa").addEventListener("click", () => rwEvent("share-whatsapp"));
  $("d-link").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(location.href); $("d-link").textContent = t("copied"); }
    catch { /* clipboard blocked: the URL bar already has the link */ }
    setTimeout(() => ($("d-link").textContent = t("copy_link")), 1500);
  });

  riverIndex = await fetch("data/index.json", { cache: "no-cache" }).then((r) => r.json());
  const sel = $("river");
  fillRiverSelect();
  const wanted = q.get("river");
  if (wanted && riverIndex.rivers.some((r) => r.id === wanted)) sel.value = wanted;
  sel.addEventListener("change", () => { selected = null; state.region = "all"; state.ward = ""; syncUrl(); loadRiver(sel.value); });
  status = await fetch("status.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  await loadRiver(sel.value);
  setInterval(checkForUpdate, 5 * 60e3);
  // Installable app: keeps the pages and the last data for opening without a connection (sw.js).
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  const offline = () => {
    $("offline").hidden = navigator.onLine;
    $("offline").textContent = t("offline", { date: fmtDate(current.latest_date) });
  };
  addEventListener("online", () => { offline(); checkForUpdate(); });
  addEventListener("offline", offline);
  offline();
  setInterval(() => current && drawStatus(), 60e3); // keep "checked N minutes ago" true
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkForUpdate(); });
  let rt;
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(drawCharts, 150); });
}

main().catch((e) => {
  $("meta").textContent = t("load_error") + e.message;
});
