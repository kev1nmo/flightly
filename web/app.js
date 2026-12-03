// Delta Standby Map: hover a dot for flights, click for flights + alternative routes.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let AIRPORTS = {}, DATA = null, origin = null, DATA_NOTE = "";
const destCache = new Map();

let GENERATED_AT = null;

// Always fetch the newest data file (no stale browser cache).
async function fetchData() {
  const r = await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" });
  if (!r.ok) throw new Error("Couldn't load flight data");
  return r.json();
}

// ---------------- map ----------------
const map = L.map("map", { worldCopyJump: true }).setView([33.6, -84.4], 4);
L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 12, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
}).addTo(map);
const dotLayer = L.layerGroup().addTo(map);
const labelLayer = L.layerGroup();
const lineLayer = L.layerGroup().addTo(map);   // hover lines
const pinLayer = L.layerGroup().addTo(map);    // lines for the clicked destination

function arc(a, b, n = 40) {
  const r = Math.PI / 180, d2 = 180 / Math.PI;
  const [p1, l1, p2, l2] = [a[0] * r, a[1] * r, b[0] * r, b[1] * r];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2));
  if (!d) return [a, b];
  const pts = []; let prev = null;
  for (let i = 0; i <= n; i++) {
    const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
    const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
    const z = A * Math.sin(p1) + B * Math.sin(p2);
    let lon = Math.atan2(y, x) * d2;
    if (prev != null) { while (lon - prev > 180) lon -= 360; while (lon - prev < -180) lon += 360; }
    prev = lon;
    pts.push([Math.atan2(z, Math.hypot(x, y)) * d2, lon]);
  }
  return pts;
}
const ll = (c) => { const a = c === origin.iata ? origin : AIRPORTS[c]; return a ? [a.lat, a.lon] : null; };
function drawPath(layer, codes, style) {
  let start = ll(codes[0]);
  for (let i = 0; i < codes.length - 1; i++) {
    const b = ll(codes[i + 1]);
    if (!start || !b) return;
    const pts = arc(start, b);
    L.polyline(pts, style).addTo(layer);
    start = pts[pts.length - 1];  // keep longitudes continuous across legs
  }
}

// ---------------- load a map for an origin ----------------
async function load() {
  const form = $("#bar");
  const code = resolveAirport(form.from.value);
  if (!code) { $("#bar-info").textContent = "Unknown airport"; return; }
  form.from.value = code;
  localStorage.setItem("home", code);
  $("#bar-info").textContent = "Loading…";
  try {
    DATA = Engine.mapView(code, form.date.value);
  } catch (e) { $("#bar-info").textContent = e.message; return; }
  origin = DATA.origin;
  destCache.clear();
  closePanel();
  draw();
  const n = DATA.dests.filter((d) => d.kind === "nonstop").length;
  $("#bar-info").textContent = `${n} places nonstop, ${DATA.dests.length - n} more with one stop. Hover a dot to see flights; click it for other ways to get there.`;
}

function draw() {
  dotLayer.clearLayers(); labelLayer.clearLayers(); lineLayer.clearLayers();
  // one-stop first so nonstop dots sit on top
  const ds = [...DATA.dests].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "onestop" ? -1 : 1));
  for (const d of ds) {
    const ns = d.kind === "nonstop";
    const color = ns ? (d.timed ? "#0b3d91" : "#e08a00") : "#8a8f98";
    const radius = ns ? Math.min(9, 4 + Math.sqrt(d.per_day || 0.3) * 1.3) : 3.5;
    const m = L.circleMarker([d.lat, d.lon], { radius, color: "#fff", weight: 1, fillColor: color, fillOpacity: 0.95 }).addTo(dotLayer);
    m.bindTooltip(() => tipHtml(d), { direction: "auto", opacity: 1 });
    m.on("mouseover", () => hover(d, m));
    m.on("mouseout", () => lineLayer.clearLayers());
    m.on("click", (e) => { L.DomEvent.stopPropagation(e); openPanel(d); });
    L.marker([d.lat, d.lon], { interactive: false, icon: L.divIcon({ className: "lbl", html: esc(d.iata), iconSize: null, iconAnchor: [-6, 6] }) }).addTo(labelLayer);
  }
  L.circleMarker([origin.lat, origin.lon], { radius: 8, color: "#fff", weight: 2, fillColor: "#c01933", fillOpacity: 1 })
    .addTo(dotLayer).bindTooltip(`<b>${esc(origin.iata)}</b> ${esc(origin.city)}`, { permanent: true, direction: "right", offset: [8, 0] });
  updateLabels();
}
function updateLabels() { map.getZoom() >= 5 ? map.addLayer(labelLayer) : map.removeLayer(labelLayer); }
map.on("zoomend", updateLabels);

// ---------------- plain-language helpers ----------------
const isPast = (depUtc) => $("#bar").date.value === today() && new Date(depUtc) < new Date();
const city = (code) => (code === origin?.iata ? origin.city : AIRPORTS[code]?.city) || code;
const placeName = (d) => `${esc(d.city)}${d.country !== "US" ? ", " + esc(d.country_name) : ""} (${esc(d.iata)})`;
function t12(hhmm) {  // "19:35" -> "7:35 PM"
  const [h, m] = hhmm.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
const tm = (local) => t12(local.slice(11, 16));          // "2026-12-03 19:35" -> "7:35 PM"
const dur = (m) => (m == null ? "?" : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, "0")}m`);
const nextDay = (o) => ((new Date(o.arr_local.slice(0, 10)) - new Date(o.dep_local.slice(0, 10))) / 864e5 ? " (next day)" : "");
const per = (perDay, perMonth) => (perDay >= 1 ? `about ${Math.round(perDay)} a day`
  : perMonth >= 4 ? `about ${Math.round(perMonth * 7 / 30)} a week` : `about ${Math.round(perMonth)} a month`);
const newRoute = (period) => (period?.startsWith("since ")
  ? ` New route, flying since ${new Date(period.slice(6) + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}.` : "");
function laterText(n) {
  if (n === 0) return `<span class="tag bad">last one today</span>`;
  return `<span class="tag ${n >= 3 ? "good" : "mid"}">${n} more after this</span>`;
}
function chances(minPerDay) {
  if (minPerDay >= 6) return `<span class="tag good">Backup chances: good</span>`;
  if (minPerDay >= 3) return `<span class="tag mid">Backup chances: okay</span>`;
  return `<span class="tag bad">Backup chances: low</span>`;
}
const pastCls = (u) => (isPast(u) ? " past" : "");

// ---------------- hover ----------------
function tipHtml(d) {
  const head = `<div class="h">${placeName(d)}</div>`;
  if (d.kind === "nonstop" && d.flights.length) {
    const rows = d.flights.slice(0, 12).map((f) =>
      `<div class="row${pastCls(f.dep_utc)}">${t12(f.dep)} → ${t12(f.arr)}${f.plus ? " (next day)" : ""}</div>`).join("");
    return `<div class="tip">${head}<b>${d.flights.length} nonstop flight${d.flights.length > 1 ? "s" : ""}</b> · ${dur(d.duration_min)} each${rows}${d.flights.length > 12 ? `<div>+${d.flights.length - 12} more</div>` : ""}<div class="sub">Click for other ways to get there</div></div>`;
  }
  if (d.kind === "nonstop") {
    const what = d.timed ? "No nonstop on this date." : `Nonstop, ${per(d.per_day, d.flights_per_month)} · ${dur(d.duration_min)}<br>Departure time unknown${d.period?.startsWith("since") ? "<br>New route" : ""}`;
    return `<div class="tip">${head}${what}<div class="sub">Click for more</div></div>`;
  }
  const c = destCache.get(d.iata);
  let body = `<div>No nonstop. Change planes in ${esc(d.hubs.slice(0, 3).map(city).join(", "))}.</div><div class="sub">Loading times…</div>`;
  if (c && !c.then) {
    const byArr = new Map();   // one line per arrival time: later departure / fewer stops wins
    for (const o of c.alternatives.flatMap((g) => g.options)) {
      const cur = byArr.get(o.arr_utc);
      if (!cur || o.stops < cur.stops || (o.stops === cur.stops && o.dep_utc > cur.dep_utc)) byArr.set(o.arr_utc, o);
    }
    const opts = [...byArr.values()].sort((a, b) => a.dep_utc.localeCompare(b.dep_utc)).slice(0, 8);
    body = opts.length
      ? `<b>No nonstop. ${opts.length} way${opts.length > 1 ? "s" : ""} with a connection:</b>` + opts.map((o) =>
          `<div class="row${pastCls(o.dep_utc)}">${tm(o.dep_local)} → ${tm(o.arr_local)}${nextDay(o)}, via ${esc(o.via.map(city).join(" & "))}</div>`).join("")
      : c.untimed.length ? `<div>Fly to ${esc(c.untimed.map((u) => city(u.gateway)).join(" or "))} first. The flight from there runs, but its time is unknown.</div>`
      : "<div>No connection that works on this date.</div>";
  }
  return `<div class="tip">${head}${body}<div class="sub">Click for details</div></div>`;
}

function hover(d, marker) {
  lineLayer.clearLayers();
  const style = { color: "#c01933", weight: 2, opacity: 0.8 };
  if (d.kind === "nonstop") drawPath(lineLayer, [origin.iata, d.iata], style);
  else for (const h of d.hubs.slice(0, 3)) drawPath(lineLayer, [origin.iata, h, d.iata], { ...style, weight: 1.5, dashArray: "4 4" });
  if (d.kind === "onestop" && !destCache.has(d.iata)) {
    fetchDest(d.iata).then(() => { if (marker.isTooltipOpen()) marker.setTooltipContent(tipHtml(d)); }).catch(() => {});
  }
}

function fetchDest(code) {
  if (destCache.has(code)) return Promise.resolve(destCache.get(code));
  const r = Engine.destination(origin.iata, code, $("#bar").date.value);
  destCache.set(code, r);
  return Promise.resolve(r);
}

// ---------------- click: panel ----------------
async function openPanel(d) {
  const body = $("#panel-body");
  $("#panel").hidden = false;
  body.innerHTML = `<h2>${esc(origin.city)} → ${esc(d.city)}</h2><div class="sub">Loading…</div>`;
  let r;
  try { r = await fetchDest(d.iata); } catch (e) { body.innerHTML = `<div class="bad">${esc(e.message)}</div>`; return; }
  pinLayer.clearLayers();
  for (const g of r.alternatives) drawPath(pinLayer, [origin.iata, ...g.via, d.iata], { color: "#0b3d91", weight: 1.5, opacity: 0.5, dashArray: "4 4" });
  if (d.kind === "nonstop") drawPath(pinLayer, [origin.iata, d.iata], { color: "#0b3d91", weight: 3, opacity: 0.9 });

  const dateTxt = new Date(r.date + "T12:00").toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  let h = `<h2>${esc(origin.city)} → ${esc(d.city)}</h2>
    <div class="sub">${esc(origin.iata)} → ${esc(d.iata)}${d.country !== "US" ? ", " + esc(d.country_name) : ""} · ${esc(dateTxt)} · local times</div>`;

  // nonstops
  if (r.nonstops.length) {
    h += `<h3>Nonstop flights (${r.nonstops.length})</h3>`;
    for (const it of r.nonstops) {
      const l = it.legs[0];
      h += `<div class="row2${pastCls(l.dep_utc)}"><span class="when">${tm(l.dep_local)} → ${tm(l.arr_local)}</span>${nextDay(it)} ${laterText(l.backups_later_today)}
        <div class="small">${esc(l.flight_no)} · ${dur(l.block_minutes)}${l.ontime_pct != null ? ` · on time ${Math.round(l.ontime_pct)}% of the time` : ""}${l.source.includes("live") ? " · time learned from flight tracking (approximate)" : ""}</div></div>`;
    }
  } else if (d.kind === "nonstop" && !d.timed) {
    h += `<h3>Nonstop</h3><div>Delta flies here nonstop, ${per(d.per_day, d.flights_per_month)} (${dur(d.duration_min)}), but <b>the departure time isn't known yet</b>. Check the Delta app.${newRoute(d.period)}</div>`;
  }

  // alternatives
  if (r.alternatives.length) {
    h += `<h3>${r.nonstops.length ? "Other ways to get there" : "Ways to get there"}</h3>`;
    r.alternatives.forEach((g, i) => {
      const cities = g.via.map(city).join(" and ");
      h += `<details class="alt" data-i="${i}"${i === 0 && !r.nonstops.length ? " open" : ""}><summary>
        <div class="t">Change planes in ${esc(cities)}</div>
        <div class="sub">${g.options_today} time${g.options_today > 1 ? "s" : ""} today · fastest ${dur(g.fastest_min)} ${chances(Math.min(...g.leg_per_day))}</div></summary>
        ${g.options.map((o) => `<div class="opt${pastCls(o.dep_utc)}"><span class="when">${tm(o.dep_local)} → ${tm(o.arr_local)}</span>${nextDay(o)} · ${dur(o.duration_min)}
          <div class="small">${o.layovers_min.map((w, k) => `${dur(w)} wait in ${esc(city(o.via[k]))}`).join(", ")} · ${o.legs.map((l) => esc(l.flight_no)).join(" + ")}</div></div>`).join("")}
      </details>`;
    });
  } else if (!r.untimed.length && !r.nonstops.length) {
    h += `<h3>Ways to get there</h3><div class="sub">No Delta connection that works on this date.</div>`;
  }

  // international legs without times
  const gw = r.untimed.filter((u) => !u.nonstop);
  for (const u of gw) {
    const f = u.final;
    h += `<h3>Fly to ${esc(city(u.gateway))} first</h3>
      <div>Then Delta's ${esc(city(u.gateway))} → ${esc(d.city)} flight: ${per(f.per_day, f.departures_month)}, ${dur(f.block_minutes)}. <b>Its departure time isn't known</b>, so check the Delta app.</div>
      ${u.feeders.map((o) => `<div class="row2${pastCls(o.dep_utc)}"><span class="when">${tm(o.dep_local)} → ${tm(o.arr_local)}</span>${nextDay(o)} to ${esc(city(u.gateway))}
        <div class="small">${o.via.length ? "via " + esc(o.via.map(city).join(", ")) + " · " : "nonstop · "}${o.legs.map((l) => esc(l.flight_no)).join(" + ")}</div></div>`).join("")}`;
    drawPath(pinLayer, [origin.iata, u.gateway, d.iata], { color: "#e08a00", weight: 1.5, dashArray: "4 4" });
  }
  h += `<div class="note">${esc(DATA_NOTE)}</div>`;
  body.innerHTML = h;

  body.querySelectorAll(".alt[data-i]").forEach((el) => {
    const g = r.alternatives[+el.dataset.i];
    el.addEventListener("mouseenter", () => { lineLayer.clearLayers(); drawPath(lineLayer, [origin.iata, ...g.via, d.iata], { color: "#c01933", weight: 3 }); });
    el.addEventListener("mouseleave", () => lineLayer.clearLayers());
  });
}

function closePanel() { $("#panel").hidden = true; pinLayer.clearLayers(); }
$("#close").addEventListener("click", closePanel);
map.on("click", closePanel);

// ---------------- origin input ----------------
function resolveAirport(text) {
  const t = (text || "").trim();
  const m = t.match(/^([A-Za-z]{3})(\s*·.*)?$/);
  if (m && AIRPORTS[m[1].toUpperCase()]) return m[1].toUpperCase();
  const q = t.toLowerCase();
  if (!q) return null;
  const hits = Object.values(AIRPORTS).filter((a) => `${a.city} ${a.name}`.toLowerCase().includes(q));
  hits.sort((a, b) => (b.weight || 0) - (a.weight || 0));
  return hits[0]?.iata || null;
}
const today = () => new Date(Date.now() - new Date().getTimezoneOffset() * 6e4).toISOString().slice(0, 10);

$("#bar").addEventListener("submit", (e) => { e.preventDefault(); load(); });
$("#bar").from.addEventListener("change", load);
$("#bar").date.addEventListener("change", load);

function ago(isoTime) {
  const m = Math.round((Date.now() - Date.parse(isoTime)) / 60000);
  return m < 2 ? "just now" : m < 90 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} hours ago` : `${Math.round(m / 1440)} days ago`;
}

function applyData(data) {
  GENERATED_AT = data.generated_at;
  Engine.load(data);
  const aps = Engine.airports();
  AIRPORTS = Object.fromEntries(aps.map((a) => [a.iata, a]));
  $("#airport-list").innerHTML = aps.filter((a) => a.weight > 0)
    .map((a) => `<option value="${esc(a.iata)}">${esc(a.city)} · ${esc(a.name)}</option>`).join("");
  const mon = (ym) => (ym ? new Date(ym.slice(0, 7) + "-15").toLocaleDateString(undefined, { month: "long", year: "numeric" }) : "?");
  const src = mon(data.meta.bts_window?.split("..")[1]);
  DATA_NOTE = `US flight times come from Delta's ${src} schedule, the newest public data; international and newer flights are learned from flight tracking (updated daily). Routes rarely change, but times can shift 15-30 minutes. Always check the Delta app before you go.`;
  const showNote = () => { $("#data-note").textContent = `Updated ${ago(GENERATED_AT)}. US times based on Delta's ${src} schedule, so check the Delta app.`; };
  showNote();
  clearInterval(applyData.t); applyData.t = setInterval(showNote, 60000);
}

// While the page stays open, pick up new data as soon as it's published.
async function checkForNewData() {
  try {
    const data = await fetchData();
    if (data.generated_at !== GENERATED_AT) { applyData(data); if (origin) load(); }
  } catch { /* offline: keep what we have */ }
}

(async function boot() {
  $("#bar").from.value = localStorage.getItem("home") || "ATL";
  $("#bar").date.value = today();
  try { applyData(await fetchData()); } catch (e) { $("#bar-info").textContent = e.message; return; }
  await load();
  setInterval(checkForNewData, 15 * 60000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkForNewData(); });
})();
