// Method and accuracy page: the text is fixed (i18n.js); every accuracy figure and chart is read from
// the same data/<id>.json files as the dashboard, so it can't fall behind them. ?lang=mr for Marathi.

const $ = (id) => document.getElementById(id);
const state = { lang: new URLSearchParams(location.search).get("lang") === "mr" ? "mr" : "en" };
let bodies = [];

const locale = () => (state.lang === "mr" ? "mr-IN" : "en-IN");
function t(key, vars = {}) {
  const s = STRINGS[state.lang][key] ?? STRINGS.en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? "");
}
const nf = (v, d = 1) => (v == null ? "–" : new Intl.NumberFormat(locale(), { maximumFractionDigits: d }).format(v));
const fmtDate = (d) => new Date(d + "T00:00:00").toLocaleDateString(locale(), { day: "numeric", month: "short", year: "numeric" });
const nameOf = (b) => (state.lang === "mr" ? b.river.name_mr || b.river.name : b.river.name);
const tip = $("tip");
function showTip(html, x, y) {
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.max(8, x + 14 + r.width > innerWidth - 8 ? x - r.width - 14 : x + 14) + "px";
  tip.style.top = Math.max(8, y + 14 + r.height > innerHeight - 8 ? y - r.height - 14 : y + 14) + "px";
}
const hideTip = () => (tip.hidden = true);

const bias = (v) => (Math.abs(v) < 0.05 ? t("m_same") : t(v > 0 ? "m_higher" : "m_lower", { v: nf(Math.abs(v)) }));
const share = (v) => `${nf(v * 100, 0)}%`;

function drawPlots() {
  $("plots").innerHTML = bodies.map((b) => `<figure><figcaption><strong>${nameOf(b)}</strong><br>${t("m_plot_sum", {
    n: nf(b.landsat_check.pairs, 0), e: nf(b.landsat_check.river_mae_pts), r: nf(b.landsat_check.river_correlation, 2) })}</figcaption>
    <div class="chart square"></div></figure>`).join("");
  $("plots").querySelectorAll(".chart").forEach((el, i) => {
    const pts = bodies[i].landsat_check.series.map((p) => ({ x: p.sentinel2_pct, y: p.landsat_pct, date: p.date }));
    const top = Math.max(...pts.flatMap((p) => [p.x, p.y])), max = [4, 8, 20, 40, 60, 80, 100].find((v) => v >= top) ?? 100;
    scatterChart(el, pts, { x: [0, max], y: [0, max], unitX: "%", unitY: "%", diagonal: true, xLabel: t("m_x"), yLabel: t("m_y"),
      label: `${t("m_plots_h")}: ${nameOf(bodies[i])}`,
      tip: (p) => `<div class="tt-title">${fmtDate(p.date)}</div><div>${t("m_plot_tip", { a: nf(p.x), b: nf(p.y) })}</div>` });
  });
}

function render() {
  document.documentElement.lang = state.lang;
  document.title = `${t("m_title")} | River Watch`;
  document.querySelectorAll("[data-i18n]").forEach((el) => (el.textContent = t(el.dataset.i18n)));
  document.querySelectorAll("[data-i18n-html]").forEach((el) => (el.innerHTML = t(el.dataset.i18nHtml)));
  document.querySelectorAll("[data-lang]").forEach((b) => b.classList.toggle("on", b.dataset.lang === state.lang));
  $("back").href = state.lang === "mr" ? "./?lang=mr" : "./";
  if (!bodies.length) return;
  $("updated").textContent = t("m_updated", { d: fmtDate(bodies.map((b) => b.latest_date).sort().at(-1)),
    c: fmtDate(bodies.map((b) => b.landsat_check.checked).sort().at(-1)) });
  $("acc").querySelector("tbody").innerHTML = bodies.map((b) => {
    const lc = b.landsat_check, found = b.synthetic_test.by_size.map((r) => r.found_share);
    return `<tr><td>${nameOf(b)}</td><td>${nf(lc.pairs, 0)}</td><td>${nf(lc.river_mae_pts)}</td><td>${bias(lc.river_bias_pts)}</td>
      <td>${nf(lc.river_correlation, 2)}</td><td>${b.radar ? nf(b.radar.mae_pct) : "–"}</td><td>±${nf(b.uncertainty.river_noise_pts)}</td>
      <td>${nf(Math.min(...found) * 100, 0)}–${share(Math.max(...found))}</td><td>${nf(b.thresholds.mat_ndvi, 2)}</td></tr>`;
  }).join("");
  const sizes = bodies[0].synthetic_test.by_size.map((r) => r.m2);
  $("planted").querySelector("thead").innerHTML = `<tr><th>${t("m_col_body")}</th>${sizes.map((m) => `<th>${nf(m, 0)} m²</th>`).join("")}</tr>`;
  $("planted").querySelector("tbody").innerHTML = bodies.map((b) => `<tr><td>${nameOf(b)}</td>${b.synthetic_test.by_size.map((r) =>
    `<td>${share(r.found_share)} <span class="muted">(${nf(r.found_share_range[0] * 100, 0)}–${nf(r.found_share_range[1] * 100, 0)})</span></td>`).join("")}</tr>`).join("");
  const times = (v) => t("m_times", { v: nf(v, 2) });
  $("plan").querySelector("tbody").innerHTML = bodies.filter((b) => b.plan).map((b) => {
    const p = b.plan, st = b.starts, tested = p.times_average != null;
    const picks = tested ? `${times(p.times_average)} <span class="muted">(${nf(p.times_average_low, 2)})</span>` : t("m_plan_few");
    return `<tr><td>${nameOf(b)}</td><td>${nf(p.replays, 0)}</td><td>${tested && !p.ok ? t("m_plan_weak", { v: picks }) : picks}</td>
      <td>${tested ? times(p.biggest_times_average) : "–"}</td><td>${st.ok ? times(st.times_chance) : "–"}</td></tr>`;
  }).join("");
  $("zips").innerHTML = bodies.map((b) => `<a href="download/${b.river.id}.zip" download>${nameOf(b)}</a>`).join(", ") + ".";
  drawPlots();
}

document.querySelectorAll("[data-lang]").forEach((b) => b.addEventListener("click", () => {
  state.lang = b.dataset.lang;
  history.replaceState(null, "", state.lang === "mr" ? "?lang=mr" : location.pathname);
  render();
}));
$("print").addEventListener("click", () => print());
let timer;
addEventListener("resize", () => { clearTimeout(timer); timer = setTimeout(() => bodies.length && drawPlots(), 150); });
render();
(async () => {
  const get = (u) => fetch(u, { cache: "no-cache" }).then((r) => { if (!r.ok) throw new Error(`${u}: ${r.status}`); return r.json(); });
  const index = await get("data/index.json");
  bodies = (await Promise.all(index.rivers.map((r) => get(`data/${r.id}.json`)))).filter((b) => b.landsat_check && b.synthetic_test);
  render();
})().catch((e) => { $("updated").textContent = String(e.message || e); });
