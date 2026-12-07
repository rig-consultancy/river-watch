// Visitor count with GoatCounter (goatcounter.com): free for non-commercial sites, no cookies and
// no personal data, so no consent banner is needed. It skips localhost and pages opened from disk.
// Set SITE to the GoatCounter site code (the "riverwatch" in riverwatch.goatcounter.com); empty
// switches counting off. The total shown in an element with id "visits" needs "Allow adding visitor
// counts on your website" ticked in GoatCounter's settings; without it the line stays hidden.
(() => {
  const SITE = "riverwatch";
  if (!SITE) return;
  const base = `https://${SITE}.goatcounter.com`;
  const s = document.createElement("script");
  s.async = true;
  s.src = "https://gc.zgo.at/count.js";
  s.dataset.goatcounter = `${base}/count`;
  document.head.appendChild(s);

  const el = document.getElementById("visits");
  if (!el) return;
  let total = null;
  const draw = () => {
    if (total == null) return;
    const mr = document.documentElement.lang === "mr";
    const n = new Intl.NumberFormat(mr ? "mr-IN" : "en-IN").format(total);
    el.textContent = mr ? `या संकेतस्थळाला ${n} ${total === 1 ? "भेट" : "भेटी"}` : `${n} ${total === 1 ? "visit" : "visits"} to this site`;
    el.hidden = false;
  };
  fetch(`${base}/counter/TOTAL.json`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => { total = j ? Number(String(j.count).replace(/[^\d]/g, "")) : null; draw(); })
    .catch(() => {});
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
})();
