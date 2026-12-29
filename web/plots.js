// Charts shared by the dashboard and the method page. The page supplies nf (numbers in its language),
// showTip and hideTip.

// Points on two axes. o: { x: [min, max], y: [min, max], xLabel, yLabel, unitX, unitY, diagonal, zero, tip, label }
// diagonal draws the "both agree" line, zero a line at y = 0.
function scatterChart(el, pts, o) {
  const W = el.clientWidth, H = el.clientHeight, m = { l: 46, r: 12, t: 22, b: 38 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  if (iw <= 0 || ih <= 0) return;
  const x = (v) => m.l + ((v - o.x[0]) / (o.x[1] - o.x[0])) * iw;
  const y = (v) => m.t + ih - ((v - o.y[0]) / (o.y[1] - o.y[0])) * ih;
  const ticks = ([a, b]) => [0, 1, 2, 3, 4].map((i) => a + ((b - a) * i) / 4);
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${o.label}">
    <g class="axis">${ticks(o.y).map((v) => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${nf(v)}${o.unitY || ""}</text>`).join("")}
      ${ticks(o.x).map((v) => `<text x="${x(v)}" y="${H - 22}" text-anchor="middle">${nf(v)}${o.unitX || ""}</text>`).join("")}
      <text x="${m.l + iw / 2}" y="${H - 5}" text-anchor="middle">${o.xLabel}</text>
      <text x="4" y="12">${o.yLabel}</text></g>
    ${o.diagonal ? `<line class="agree" x1="${x(o.x[0])}" y1="${y(o.x[0])}" x2="${x(o.x[1])}" y2="${y(o.x[1])}"/>` : ""}
    ${o.zero ? `<line class="baseline" x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}"/>` : ""}
    ${pts.map((p, i) => `<circle class="dot sc" data-i="${i}" cx="${x(p.x).toFixed(1)}" cy="${y(p.y).toFixed(1)}" r="4"/>`).join("")}
    <circle class="dot ring" r="6" style="display:none"/></svg>`;
  const svg = el.querySelector("svg"), ring = svg.querySelector(".ring");
  // The nearest point within 24 px, so small dots don't need exact aim.
  const move = (ev) => {
    const b = svg.getBoundingClientRect(), px = ((ev.clientX - b.left) / b.width) * W, py = ((ev.clientY - b.top) / b.height) * H;
    let best = null, d = 24 ** 2;
    pts.forEach((p) => { const q = (x(p.x) - px) ** 2 + (y(p.y) - py) ** 2; if (q < d) { d = q; best = p; } });
    ring.style.display = best ? "" : "none";
    if (!best) return hideTip();
    ring.setAttribute("cx", x(best.x)); ring.setAttribute("cy", y(best.y));
    showTip(o.tip(best), ev.clientX, ev.clientY);
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", () => { ring.style.display = "none"; hideTip(); });
}

// The weed year starts on 1 October, after the monsoon has cleared the river.
const seasonOf = (d) => +d.slice(0, 4) - (d.slice(5) < "10-01" ? 1 : 0);
const seasonDay = (d) => Math.round((Date.parse(d) - Date.UTC(seasonOf(d), 9, 1)) / 864e5);
const seasonName = (y) => `${y}\u2013${String((y + 1) % 100).padStart(2, "0")}`;

// Every season on one 1 Oct - 30 Sep axis: the current one in colour, the earlier ones in grey.
// o: { months: 12 short names from October, label, tipTitle(day), latest }
function seasonChart(el, rows, o) {
  const W = el.clientWidth, H = el.clientHeight, m = { l: 40, r: 12, t: 10, b: 24 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  if (iw <= 0 || ih <= 0 || !rows.length) return;
  const by = new Map();
  rows.forEach((r) => { const s = seasonOf(r.date); if (!by.has(s)) by.set(s, []); by.get(s).push({ day: seasonDay(r.date), v: r.hyacinth_pct, date: r.date }); });
  const now = Math.max(...by.keys());
  const top = Math.max(...rows.map((r) => r.hyacinth_pct)), step = [4, 8, 20, 40, 60, 80, 100].find((v) => v >= top) ?? 100;
  const x = (d) => m.l + (d / 365) * iw, y = (v) => m.t + ih - (v / step) * ih;
  const path = (p) => p.map((q, i) => `${i && q.day - p[i - 1].day <= 45 ? "L" : "M"}${x(q.day).toFixed(1)},${y(q.v).toFixed(1)}`).join("");
  const starts = [0, 31, 61, 92, 123, 151, 182, 212, 243, 273, 304, 335], every = iw < 420 ? 2 : 1;
  const cur = by.get(now), last = cur[cur.length - 1];
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${o.label}">
    <g class="axis">${[0, step / 2, step].map((v) => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${nf(v)}%</text>`).join("")}
      ${starts.map((d, i) => (i % every ? "" : `<text x="${x(d + 15)}" y="${H - 6}" text-anchor="middle">${o.months[i]}</text>`)).join("")}</g>
    ${[...by].filter(([s]) => s !== now).map(([s, p]) => `<path class="line past" data-s="${s}" d="${path(p)}"/>`).join("")}
    <path class="line now" d="${path(cur)}"/><circle class="dot" cx="${x(last.day)}" cy="${y(last.v)}" r="5"/>
    <line class="cross" y1="${m.t}" y2="${m.t + ih}" style="display:none"/></svg>`;
  const svg = el.querySelector("svg"), cross = svg.querySelector(".cross");
  const move = (ev) => {
    const b = svg.getBoundingClientRect(), px = ((ev.clientX - b.left) / b.width) * W;
    const day = Math.max(0, Math.min(365, ((px - m.l) / iw) * 365));
    const at = [...by].map(([s, p]) => [s, p.reduce((a, q) => (Math.abs(q.day - day) < Math.abs(a.day - day) ? q : a))])
      .filter(([, q]) => Math.abs(q.day - day) <= 12).sort((a, c) => c[0] - a[0]);
    cross.style.display = ""; cross.setAttribute("x1", x(day)); cross.setAttribute("x2", x(day));
    if (!at.length) return hideTip();
    showTip(`<div class="tt-title">${o.tipTitle(Math.round(day))}</div>` + at.map(([s, q]) =>
      `<div${s === now ? ' class="tt-now"' : ""}>${seasonName(s)}: <span class="tt-val">${nf(q.v)}%</span></div>`).join(""), ev.clientX, ev.clientY);
  };
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", () => { cross.style.display = "none"; hideTip(); });
}
