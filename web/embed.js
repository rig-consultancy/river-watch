// Embeddable live figure for one river or lake: ?river=<id>&lang=en|mr. Other sites put it in an
// iframe (the dashboard's data table gives the code); it reads the same data/<id>.json.
const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
const lang = STRINGS[q.get("lang")] ? q.get("lang") : "en";
const locale = lang === "mr" ? "mr-IN" : "en-IN";
const t = (k, v = {}) => (STRINGS[lang][k] ?? STRINGS.en[k] ?? k).replace(/\{(\w+)\}/g, (_, x) => v[x] ?? "");
const nf = (v, d = 1) => (v == null ? "–" : new Intl.NumberFormat(locale, { maximumFractionDigits: d }).format(v));
const fmtDate = (d) => new Date(d + "T00:00:00").toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" });
const toT = (d) => new Date(d + "T00:00:00").getTime();
const COLORS = ["#4b9bc8", "#ec8a5e", "#e0602c", "#b8451a", "#7f2c0e"], BINS = [5, 15, 30, 50];

async function main() {
  document.documentElement.lang = lang;
  const index = await fetch("data/index.json", { cache: "no-cache" }).then((r) => r.json());
  const id = index.rivers.some((r) => r.id === q.get("river")) ? q.get("river") : index.rivers[0].id;
  const d = await fetch(`data/${id}.json`, { cache: "no-cache" }).then((r) => r.json());
  const name = lang === "mr" ? d.river.name_mr || d.river.name : d.river.name;
  const rows = d.series.map((s) => ({ date: s.date, v: s.hyacinth_pct })), now = rows.at(-1);
  $("brand").textContent = t("embed_brand");
  $("name").textContent = name;
  $("pct").textContent = `${nf(now.v)}%`;
  $("pct").style.color = COLORS[BINS.filter((b) => now.v >= b).length];
  $("cover").textContent = t("share_cover");
  $("seen").textContent = t("share_seen", { date: fmtDate(now.date) });
  const cutoff = toT(now.date) - 30 * 864e5;
  const ref = [...rows].reverse().find((p) => toT(p.date) <= cutoff && toT(p.date) >= cutoff - 30 * 864e5);
  if (ref) {
    const c = now.v - ref.v;
    $("change").textContent = t("share_change", { v: `${c > 0 ? "+" : ""}${nf(c)}` });
    $("change").className = `note ${c > 0 ? "up" : "down"}`;
  }
  const yr = rows.filter((r) => toT(now.date) - toT(r.date) <= 365 * 864e5);
  if (yr.length > 1) {
    const vmax = Math.max(10, ...yr.map((r) => r.v)), t0 = toT(yr[0].date), span = Math.max(toT(now.date) - t0, 1);
    const pts = yr.map((r) => `${((toT(r.date) - t0) / span * 300).toFixed(1)},${(62 - r.v / vmax * 58).toFixed(1)}`);
    $("spark").innerHTML = `<title>${t("share_year")}</title><path d="M0,62L${pts.join("L")}L300,62Z" fill="var(--fill)"/>` +
      `<path d="M${pts.join("L")}" fill="none" stroke="var(--line)" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
  }
  const site = new URL("./", location.href);
  site.search = new URLSearchParams({ river: id, ...(lang !== "en" ? { lang } : {}) });
  $("open").href = site.href;
  $("open").textContent = t("embed_open");
  document.title = `River Watch: ${name}`;
}
main().catch(() => { $("name").textContent = "River Watch"; });
