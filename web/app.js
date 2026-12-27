// Flightly (Delta standby map): hover a dot for flights, click for flights + alternative routes.
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const COLORS = {
  origin: "#c8102e",
  ns: "#1d63ed",
  nsGlow: "#3b82f6",
  nt: "#f59e0b",
  os: "#8b5cf6",
  violet: "#8b5cf6",
  hover: "#e11d48",
  hoverGlow: "#fb7185",
};

let AIRPORTS = {}, DATA = null, origin = null;
const destCache = new Map();
const activeCats = new Set(["ns", "nt", "os", "off"]);

let GENERATED_AT = null;

// Always fetch the newest data file (no stale browser cache).
async function fetchData() {
  const r = await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" });
  if (!r.ok) throw new Error("Couldn't load flight data");
  return r.json();
}

function destCat(d) {
  if (d.kind !== "nonstop") return "os";
  if (!d.timed) return "nt";
  return d.flights.length ? "ns" : "off";
}
const isVisible = (d) => activeCats.has(destCat(d));

// ---------------- map ----------------
// phones: no hover, so a tap opens the panel directly; dots get a wider tap area
const TOUCH = matchMedia("(hover: none)").matches;
const PHONE = () => innerWidth <= 700;
const map = L.map("map", {
  minZoom: 2,
  renderer: L.canvas({ tolerance: TOUCH ? 12 : 2 }),
  zoomControl: !TOUCH,
}).setView([33.6, -84.4], TOUCH ? 3 : 4);

L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}", {
  maxZoom: 12,
  attribution: 'Tiles &copy; <a href="https://www.esri.com/">Esri</a>',
}).addTo(map);

// Dedicated pane underneath dots so route arcs & rings never cover airport markers
const routePane = map.createPane("routes");
routePane.style.zIndex = 350;
routePane.style.pointerEvents = "none";
const routeRenderer = L.canvas({ pane: "routes", padding: 0.5 });

const ambientLayer = L.layerGroup().addTo(map);  // faint colorful nonstop route fan
const pinLayer = L.layerGroup().addTo(map);      // lines & rings for the clicked destination
const lineLayer = L.layerGroup().addTo(map);     // hover lines & rings
const dotLayer = L.layerGroup().addTo(map);
const labelLayer = L.layerGroup();

function arc(a, b, n = 40) {
  const r = Math.PI / 180, d2 = 180 / Math.PI;
  const [p1, l1, p2, l2] = [a[0] * r, a[1] * r, b[0] * r, b[1] * r];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2));
  if (!d) return [a, b];
  const pts = []; let prev = a[1];   // start from the given longitude: it may be past 180
  for (let i = 0; i <= n; i++) {
    const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
    const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
    const z = A * Math.sin(p1) + B * Math.sin(p2);
    let lon = Math.atan2(y, x) * d2;
    while (lon - prev > 180) lon -= 360;
    while (lon - prev < -180) lon += 360;
    prev = lon;
    pts.push([Math.atan2(z, Math.hypot(x, y)) * d2, lon]);
  }
  return pts;
}
// Draw every airport on the side of the world closest to the origin, so Sydney-Los Angeles is one
// line across the Pacific and not a dot on the far side of the map.
const nearLon = (lon) => (lon - origin.lon > 180 ? lon - 360 : lon - origin.lon < -180 ? lon + 360 : lon);
const at = (a) => [a.lat, nearLon(a.lon)];
const ll = (c) => { const a = c === origin.iata ? origin : AIRPORTS[c]; return a ? at(a) : null; };
function drawPath(layer, codes, style, n = 40) {
  let start = ll(codes[0]);
  for (let i = 0; i < codes.length - 1; i++) {
    const b = ll(codes[i + 1]);
    if (!start || !b) return;
    const pts = arc(start, b, n);
    L.polyline(pts, { renderer: routeRenderer, pane: "routes", ...style }).addTo(layer);
    start = pts[pts.length - 1];  // keep longitudes continuous across legs
  }
}
function drawGlowingPath(layer, codes, coreStyle, glowColor, glowWeight = 7, glowOpacity = 0.22) {
  drawPath(layer, codes, { interactive: false, color: glowColor, weight: glowWeight, opacity: glowOpacity, lineCap: "round" });
  drawPath(layer, codes, { interactive: false, ...coreStyle, lineCap: "round" });
}
function drawHubRing(layer, code, color = COLORS.violet) {
  const pt = ll(code);
  if (!pt) return;
  L.circleMarker(pt, {
    renderer: routeRenderer,
    pane: "routes",
    interactive: false,
    radius: 10,
    color,
    weight: 2.2,
    opacity: 0.9,
    fillColor: color,
    fillOpacity: 0.16,
  }).addTo(layer);
}

function updateBarInfo() {
  $("#swap").disabled = !openDest();
  const n = DATA.dests.filter((d) => d.kind === "nonstop").length;
  const off = DATA.dests.filter((d) => d.kind === "nonstop" && d.timed && !d.flights.length).length;
  const os = DATA.dests.length - n;
  $("#bar-info").innerHTML =
    `<span class="stat-pill ns">${n} nonstop</span>` +
    `<span class="stat-pill os">${os} with stops</span>` +
    (off ? `<span class="stat-pill off">${off} not this day</span>` : "");
}
function syncDateHighlight() {
  $("#bar").date.classList.toggle("alt-date", $("#bar").date.value !== today());
}

// ---------------- load a map for an origin ----------------
// Shows the map from `code` on the chosen date. "Today" is today's date at that airport.
function load(code = origin.iata) {
  const date = $("#bar").date, moved = code !== origin?.iata;
  const wasToday = !date.value || date.value <= today();
  origin = AIRPORTS[code];
  date.min = today();
  if (wasToday || date.value < today()) date.value = today();
  DATA = Engine.mapView(code, date.value);
  destCache.clear();
  $("#bar").from.value = code;
  go.from.value = fromText(origin);
  syncDateHighlight();
  hidePanel();
  draw();
  if (moved) frameOrigin();
  updateBarInfo();
}

// Start from another airport: from the pickers, the swap button, "Return" or a link.
function setOrigin(code, destIata) {
  store("recent", [code, ...recent().filter((c) => c !== code)].slice(0, 5).join(" "));
  load(code);
  const d = destIata && DATA.dests.find((x) => x.iata === destIata);
  if (d) showDest(d); else syncUrl();
  return !!d;
}
// Zoom to fit where the nonstops go; far-flung outliers don't count.
function frameOrigin() {
  if (PHONE()) return map.setView([origin.lat - 6, origin.lon], 3);
  const ns = DATA.dests.filter((d) => d.kind === "nonstop").sort((a, b) => a.distance - b.distance);
  const pts = ns.slice(0, Math.max(1, Math.ceil(ns.length * 0.8))).map(at);
  map.fitBounds([at(origin), ...pts], { paddingTopLeft: [60, 90], paddingBottomRight: [60, 80], maxZoom: 5 });
}

// saved on this device only; private browsing may refuse
function store(k, v) { try { localStorage.setItem(k, v); } catch { /* not saved */ } }
function stored(k) { try { return localStorage.getItem(k); } catch { return null; } }
const recent = () => (stored("recent") || "").split(" ").filter((c) => AIRPORTS[c]);

// trips starred in the panel, e.g. ["ATL-LHR"]
const saved = () => (stored("saved") || "").split(" ").filter((t) => t.split("-").length === 2 && t.split("-").every((c) => AIRPORTS[c]));

// ---------------- links: #ATL, #ATL-LHR, #ATL-LHR-2026-12-28 ----------------
const openDest = () => DATA?.dests.find((x) => x.iata === $("#panel").dataset.iata) || null;
function urlFor() {
  const date = $("#bar").date.value;
  return `#${[origin.iata, openDest()?.iata, date !== today() ? date : null].filter(Boolean).join("-")}`;
}
let urlLock = false;   // true while following a link or the back button
function syncUrl() {
  const u = urlFor();
  if (urlLock || u === location.hash || !$("#landing").hidden) return;
  // a new place is a step the back button undoes; changing the day isn't
  const places = (h) => h.slice(1).split("-").filter((x) => /^[A-Z]{3}$/.test(x)).join();
  history[places(u) === places(location.hash) ? "replaceState" : "pushState"](null, "", u);
}
function followUrl() {
  const m = location.hash.toUpperCase().match(/^#([A-Z]{3})(?:-([A-Z]{3}))?(?:-(\d{4}-\d\d-\d\d))?$/);
  if (!m || !AIRPORTS[m[1]]) return false;
  urlLock = true;
  try {
    $("#landing").hidden = true;
    if (m[1] !== origin?.iata) load(m[1]);
    const day = m[3] && m[3] > today() && !isNaN(Date.parse(m[3])) ? m[3] : today();
    if (day !== $("#bar").date.value) { $("#bar").date.value = day; load(); }
    const d = m[2] && DATA.dests.find((x) => x.iata === m[2]);
    if (d) showDest(d); else hidePanel();
    if (m[2] && !d) say(`No route from ${m[1]} to ${m[2]}`);
  } finally { urlLock = false; }
  return true;
}
const say = (msg) => { $("#bar-info").innerHTML = `<span class="stat-pill msg">${esc(msg)}</span>`; };

function draw() {
  ambientLayer.clearLayers();
  dotLayer.clearLayers();
  labelLayer.clearLayers();
  lineLayer.clearLayers();

  const scale = PHONE() ? 0.72 : 1;

  // subtle colorful nonstop route fan underneath all dots
  for (const d of DATA.dests) {
    if (d.kind !== "nonstop" || !isVisible(d)) continue;
    const cat = destCat(d);
    if (cat === "ns") {
      const opacity = Math.min(0.28, 0.1 + Math.sqrt(d.per_day || 0.3) * 0.042);
      const weight = d.per_day >= 3 ? 1.5 : 1.05;
      drawPath(ambientLayer, [origin.iata, d.iata], { interactive: false, color: COLORS.nsGlow, weight, opacity }, 26);
    } else if (cat === "nt") {
      drawPath(ambientLayer, [origin.iata, d.iata], { interactive: false, color: COLORS.nt, weight: 1.2, opacity: 0.26 }, 26);
    } else if (cat === "off") {
      drawPath(ambientLayer, [origin.iata, d.iata], { interactive: false, color: COLORS.ns, weight: 1, opacity: 0.11, dashArray: "3 4" }, 26);
    }
  }

  // one-stop first so nonstop dots sit cleanly on top
  const order = { os: 0, off: 1, nt: 2, ns: 3 };
  const ds = [...DATA.dests].filter(isVisible).sort((a, b) => order[destCat(a)] - order[destCat(b)]);

  for (const d of ds) {
    const cat = destCat(d);
    const ns = cat !== "os";
    const off = cat === "off";
    const color = cat === "ns" ? COLORS.ns : cat === "nt" ? COLORS.nt : cat === "off" ? COLORS.ns : COLORS.os;
    const far = d.kind === "twostop";
    const radius = (far ? 3.1 : ns ? Math.min(9.5, 4.3 + Math.sqrt(d.per_day || 0.3) * 1.35) - (off ? 0.5 : 0) : 3.9) * scale;
    const m = L.circleMarker(at(d), {
      interactive: !TOUCH,
      radius,
      color: off ? color : "#fff",
      weight: off ? 2.2 : (ns ? 1.4 : 1),
      fillColor: off ? "#fff" : color,
      fillOpacity: off ? 0.94 : far ? 0.55 : (ns ? 0.94 : 0.88),
    }).addTo(dotLayer);

    if (!TOUCH) {
      m.bindTooltip(() => tipHtml(d), { direction: "auto", opacity: 1 });
      m.on("mouseover", () => hover(d, m));
      m.on("mouseout", () => lineLayer.clearLayers());
    }
    m.on("click", (e) => { L.DomEvent.stopPropagation(e); openPanel(d); });
    L.marker(at(d), {
      interactive: false,
      icon: L.divIcon({ className: "lbl", html: esc(d.iata), iconSize: null, iconAnchor: [-7, 6] }),
    }).addTo(labelLayer);
  }

  // pulsing crimson origin hub
  L.marker([origin.lat, origin.lon], {
    interactive: false,
    zIndexOffset: 1000,
    icon: L.divIcon({ className: "origin-pin", html: `<span class="origin-dot"></span>`, iconSize: [18, 18], iconAnchor: [9, 9] }),
  }).addTo(dotLayer).bindTooltip(`<b>${esc(origin.iata)}</b> · ${esc(origin.city)}`, {
    permanent: true,
    direction: "right",
    offset: [11, 0],
    className: "origin-tip",
  });

  updateLabels();
}
function updateLabels() { map.getZoom() >= 5 ? map.addLayer(labelLayer) : map.removeLayer(labelLayer); }
map.on("zoomend", updateLabels);

// interactive legend filter chips
document.querySelectorAll("#legend .leg-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    const cat = btn.dataset.cat;
    if (activeCats.has(cat)) {
      if (activeCats.size === 1) return; // keep at least one category visible
      activeCats.delete(cat);
      btn.classList.remove("active");
      btn.classList.add("off");
    } else {
      activeCats.add(cat);
      btn.classList.add("active");
      btn.classList.remove("off");
    }
    if (DATA) draw();
  });
});

// ---------------- formatting ----------------
const isPast = (depUtc) => new Date(depUtc) < new Date();
const city = (code) => (code === origin?.iata ? origin.city : AIRPORTS[code]?.city) || code;
const place = (d) => `${esc(d.city)}${d.country !== "US" && d.country_name !== d.city ? `, ${esc(d.country_name)}` : ""}`;

function t12(hhmm) {  // "19:35" -> "7:35 PM"
  const [h, m] = hhmm.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
const tm = (local) => t12(local.slice(11, 16));
const dur = (m) => (m == null ? "" : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(Math.round(m % 60)).padStart(2, "0")}m`);
const plusDays = (o) => Math.round((Date.parse(o.arr_local.slice(0, 10)) - Date.parse(o.dep_local.slice(0, 10))) / 864e5);
const plus = (n) => (n > 0 ? `<sup>+${n}</sup>` : "");
const span = (a, b, n) => `${a}<span class="sep-arr">→</span>${b}${plus(n)}`;
const freq = (perDay, perMonth) => (perDay >= 1.5 ? `${Math.round(perDay)} a day` : perDay >= 0.9 ? "daily"
  : perMonth >= 4 ? `${Math.round(perMonth * 7 / 30)} a week` : "a few a month");
const pastCls = (u) => (isPast(u) ? " past" : "");
const NOTE = "Times are estimates based on recent Delta flights. Confirm in the Delta app.";
const DOW = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MON = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const daysText = (ds) => (ds.length === 7 ? "Every day" : ds.map((x) => DOW[x]).join(", "));
function monthsText(ms) {   // [1,2,3,12] -> "Dec–Mar"
  const has = new Set(ms), runs = [];
  let start = [...Array(12).keys()].map((i) => i + 1).find((m) => has.has(m) && !has.has(m === 1 ? 12 : m - 1)) || ms[0];
  for (let i = 0, m = start, run = null; i < 12; i++, m = m === 12 ? 1 : m + 1) {
    if (has.has(m)) { if (!run) runs.push(run = [m, m]); else run[1] = m; } else run = null;
  }
  return runs.map(([a, b]) => (a === b ? MON[a] : `${MON[a]}–${MON[b]}`)).join(", ");
}
const shortDate = (day) => new Date(day + "T12:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
function goDate(day, iata, start) {
  $("#bar").date.value = day;
  load();
  const d = DATA.dests.find((x) => x.iata === iata);
  if (d) openPanel(d, start);
}
// "Flies ..." / "Season ..." lines, plus next dates when nothing flies on the chosen day
const addDay = (day, n) => { const t = new Date(day + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
function scheduleHtml(d, r, none, start) {
  const info = Engine.routeInfo(origin.iata, d.iata);
  const ns = d.kind === "nonstop";
  const gwOnly = r.untimed.length && !r.alternatives.length && !r.nonstops.length;
  const av = (ns && !d.timed) || gwOnly ? null : Engine.availability(origin.iata, d.iata, start);
  const okDays = av ? [...new Set(av.filter((a) => a.ok).map((a) => new Date(a.day + "T12:00").getDay() || 7))].sort() : [];
  let flies;
  if (ns && d.timed) flies = daysText(info.days) + (info.learning ? ` so far (${freq(d.per_day, d.flights_per_month)})` : "");
  else if (ns) flies = d.per_day >= 0.9 ? "Every day (time not known)" : `${freq(d.per_day, d.flights_per_month)}, days not known`;
  else if (av) flies = okDays.length ? `${daysText(okDays)} (with a connection)` : "No connection in the next 7 days";
  else if (gwOnly && r.untimed[0].start) { const f = r.untimed[0].start; flies = `${f.per_day >= 0.9 ? "Every day" : freq(f.per_day, f.departures_month)} via ${city(f.to)} (time not known)`; }
  else if (gwOnly) { const f = r.untimed[0].final; flies = f.per_day >= 0.9 ? `Every day from ${r.untimed[0].gateway} (time not known)` : `${freq(f.per_day, f.departures_month)} from ${r.untimed[0].gateway}, days not known`; }
  else flies = "Not known";
  const lines = [["Flies", esc(flies)]];
  if (info.months) lines.push(["Season", esc(monthsText(info.months))]);
  const back = start > today();
  const strip = !av ? "" : `<div class="week"><button class="nav" data-start="${addDay(start, -7)}"${back ? "" : " disabled"} title="Earlier days">‹</button>${av.map((a) => {
    const cls = `day${a.ok ? (a.nonstop ? " ok ns" : " ok os") : ""}${a.day === r.date ? " sel" : ""}`;
    return `<button class="${cls}" data-day="${a.day}" title="${a.ok ? (a.nonstop ? "Nonstop" : "Connection") : "No flights"}">${DOW[(new Date(a.day + "T12:00").getDay() || 7)].slice(0, 2)}<b>${+a.day.slice(8)}</b></button>`;
  }).join("")}<button class="nav" data-start="${addDay(start, 7)}" title="Later days">›</button></div>`;
  let h = `<div class="sched">${lines.map(([k, v]) => `<div><span class="k">${k}</span><span>${v}</span></div>`).join("")}</div>${strip}`;
  if (none) {
    const anyOk = av?.some((a) => a.ok);
    const next = anyOk ? [] : Engine.nextDates(origin.iata, d.iata, r.date);
    h += `<div class="none">${info.learning ? "No flight seen on this weekday yet" : `No flights on ${esc(shortDate(r.date))}`}</div>` + (next.length
      ? `<div class="chips"><span class="k">Next</span>${next.map((x) => `<button class="chip" data-day="${x}">${esc(shortDate(x))}</button>`).join("")}</div>`
      : anyOk ? `<div class="sub" style="margin-top:6px">Tap a highlighted day above.</div>` : `<div class="sub" style="margin-top:6px">None found in the next few weeks.</div>`);
  }
  return h;
}
function legsHtml(o) {
  return `<div class="legs">${o.legs.map((l, k) =>
    (k ? `<div class="wait">${dur(o.layovers_min[k - 1])} layover in ${esc(city(l.origin))}</div>` : "") +
    `<div class="leg"><span>${esc(l.origin)} ${tm(l.dep_local)} → ${esc(l.dest)} ${tm(l.arr_local)}${plus(plusDays(l))}</span><span>${esc(l.flight_no)}</span></div>`).join("")}</div>`;
}
const row = (cls, when, right, small) =>
  `<div class="row${cls}"><div class="line"><span class="when">${when}</span><span class="dur">${right}</span></div>${small ? `<div class="small">${small}</div>` : ""}</div>`;

// ---------------- hover ----------------
function tipHtml(d) {
  const cat = destCat(d);
  const head = `<div class="h"><span>${place(d)}</span><span class="code">${esc(d.iata)}</span></div>`;
  let body;
  if (d.kind === "nonstop" && d.flights.length) {
    const left = d.flights.filter((f) => !isPast(f.dep_utc));
    const fs = left.length ? left : d.flights, shown = fs.slice(0, 6);   // today: only what can still be caught
    const ri = Engine.routeInfo(origin.iata, d.iata);
    body = `<div class="k ns">Nonstop · ${dur(d.duration_min)} · ${esc(daysText(ri.days))}${ri.learning ? " so far" : ""}</div>` +
      shown.map((f) => `<div class="tr${pastCls(f.dep_utc)}">${span(t12(f.dep), t12(f.arr), f.plus)}</div>`).join("") +
      (fs.length > shown.length ? `<div class="more">+${fs.length - shown.length} more</div>` : "");
  } else if (d.kind === "nonstop") {
    const next = d.timed ? Engine.nextDates(origin.iata, d.iata, $("#bar").date.value, 1)[0] : null;
    const ri = Engine.routeInfo(origin.iata, d.iata);
    body = d.timed
      ? `<div class="k off">${ri.learning ? "No flight seen on this weekday yet" : "Not flying this day"}</div><div class="tr">${esc(daysText(ri.days))}${ri.learning ? " (seen so far)" : ""}</div>${next ? `<div class="tr">Next: ${esc(shortDate(next))}</div>` : ""}`
      : `<div class="k nt">Nonstop · ${dur(d.duration_min)}</div><div class="tr">${freq(d.per_day, d.flights_per_month)}, time not known</div>`;
  } else {
    const c = destCache.get(d.iata);
    const opts = c ? c.alternatives.flatMap((g) => g.options.slice(0, 2).map((o) => ({ o, g })))
      .sort((a, b) => a.o.dep_utc.localeCompare(b.o.dep_utc)).slice(0, 5) : [];
    body = `<div class="k os">${stopsText(d)} · via ${esc(d.path ? d.path.map(city).join(" + ") : d.hubs.slice(0, 2).map(city).join(" or "))}</div>` +
      (opts.length ? opts.map(({ o }) => `<div class="tr${pastCls(o.dep_utc)}">${span(tm(o.dep_local), tm(o.arr_local), plusDays(o))} <span class="via">${esc(o.via.join(", "))}</span></div>`).join("")
        : c?.untimed.length ? `<div class="tr">Some times not known</div>`
        : c && !c.alternatives.length ? `<div class="tr">No connection this day</div><div class="more">Click to see other dates</div>` : "");
  }
  return `<div class="tip">${head}${body}<div class="more">${cat === "os" ? "Click for connections & dates" : "Click for details"}</div></div>`;
}

function hover(d, marker) {
  lineLayer.clearLayers();
  if (d.kind === "nonstop") {
    drawGlowingPath(lineLayer, [origin.iata, d.iata], { color: COLORS.hover, weight: 2.5, opacity: 0.95 }, COLORS.hoverGlow, 7, 0.25);
  } else {
    for (const via of d.path ? [d.path] : d.hubs.slice(0, 2).map((h) => [h])) {
      drawGlowingPath(lineLayer, [origin.iata, ...via, d.iata], { color: COLORS.violet, weight: 2, opacity: 0.88, dashArray: "5 5" }, COLORS.violet, 6, 0.18);
      for (const h of via) drawHubRing(lineLayer, h, COLORS.violet);
    }
  }
  if (d.kind !== "nonstop" && !destCache.has(d.iata)) {
    fetchDest(d.iata);
    if (marker.isTooltipOpen()) marker.setTooltipContent(tipHtml(d));
  }
}

function fetchDest(code) {
  if (!destCache.has(code)) destCache.set(code, Engine.destination(origin.iata, code, $("#bar").date.value));
  return destCache.get(code);
}

// ---------------- click: panel ----------------
function firstLeg(u) {
  if (u.start) return row("", `${esc(origin.iata)} → ${esc(u.gateway)}`, dur(u.start.block_minutes), `${freq(u.start.per_day, u.start.departures_month)}, time not known`);
  const ns = DATA.dests.find((x) => x.iata === u.gateway && x.kind === "nonstop");
  if (ns?.flights.length) {
    const left = ns.flights.filter((f) => !isPast(f.dep_utc)).length;
    return row("", `${esc(origin.iata)} → ${esc(u.gateway)}`, dur(ns.duration_min),
      `${ns.flights.length} nonstop flight${ns.flights.length > 1 ? "s" : ""} this day${left < ns.flights.length ? ` (${left} still to go)` : ""}`);
  }
  return u.feeders.slice(0, 3).map((o) => row(pastCls(o.dep_utc), span(tm(o.dep_local), tm(o.arr_local), plusDays(o)), dur(o.duration_min),
    o.legs.length > 1 ? legsHtml(o) : `<span class="fn-tag">${esc(o.legs[0].flight_no)}</span><span>to ${esc(u.gateway)}</span>`)).join("");
}

function lastLeg(u, d) {
  const f = u.final;
  if (f) return row("", `${esc(u.gateway)} → ${esc(d.iata)}`, dur(f.block_minutes), `${freq(f.per_day, f.departures_month)}, time not known`);
  if (u.via.length) return u.via.map((o) => row(pastCls(o.dep_utc), span(tm(o.dep_local), tm(o.arr_local), plusDays(o)), dur(o.duration_min), legsHtml(o))).join("");
  const left = u.onward.filter((l) => !isPast(l.dep_utc));
  return row("", `${esc(u.gateway)} → ${esc(d.iata)}`, dur(u.onward[0].block_minutes),
    left.length ? `${left.length} flight${left.length > 1 ? "s" : ""}: ${left.map((l) => tm(l.dep_local)).join(", ")}` : "No more flights today");
}

const stopsText = (d) => (d.kind === "twostop" ? "2 stops" : "1 stop");

function kindBadgeHtml(d) {
  const cat = destCat(d);
  if (cat === "ns") return `<span class="kind-badge ns">Nonstop</span>`;
  if (cat === "nt") return `<span class="kind-badge nt">Time unknown</span>`;
  if (cat === "off") return `<span class="kind-badge off">Not this day</span>`;
  return `<span class="kind-badge os">${stopsText(d)}</span>`;
}

// strip of 7 days: starts a few days before the chosen date (never before today)
function openPanel(d, start) {
  if (!start) { start = addDay($("#bar").date.value, -3); if (start < today()) start = today(); }
  if (start < today()) start = today();
  const body = $("#panel-body");
  const wasOpen = !$("#panel").hidden && $("#panel").dataset.iata === d.iata;
  $("#panel").hidden = false; $("#panel").dataset.iata = d.iata;
  $("#bar").to.value = d.iata;
  $("#swap").disabled = false;
  syncUrl();
  document.body.classList.add("panel-open");
  if (PHONE() && !wasOpen) {
    $("#panel").classList.remove("full");
    const top = $("#bar").getBoundingClientRect().bottom + 16;
    map.fitBounds([at(origin), at(d)],
      { paddingTopLeft: [30, top], paddingBottomRight: [30, innerHeight * 0.55 + 20], maxZoom: 6 });
  }
  const r = fetchDest(d.iata);
  pinLayer.clearLayers();
  const hubsDrawn = new Set();
  for (const g of r.alternatives) {
    drawPath(pinLayer, [origin.iata, ...g.via, d.iata], { interactive: false, color: COLORS.violet, weight: 1.7, opacity: 0.52, dashArray: "5 5" });
    for (const h of g.via) if (!hubsDrawn.has(h)) { hubsDrawn.add(h); drawHubRing(pinLayer, h, COLORS.violet); }
  }
  if (d.kind === "nonstop") {
    drawGlowingPath(pinLayer, [origin.iata, d.iata], { color: COLORS.ns, weight: 3, opacity: 0.95 }, COLORS.nsGlow, 8, 0.26);
  }
  // glowing selection halo on destination
  L.circleMarker(at(d), {
    renderer: routeRenderer,
    pane: "routes",
    interactive: false,
    radius: 15,
    color: d.kind === "nonstop" ? COLORS.ns : COLORS.violet,
    weight: 2.5,
    opacity: 0.78,
    fillColor: d.kind === "nonstop" ? COLORS.nsGlow : COLORS.violet,
    fillOpacity: 0.18,
  }).addTo(pinLayer);

  const dateTxt = new Date(r.date + "T12:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  let h = `<div class="panel-head">
    <div class="route-badges">
      <span class="route-code">${esc(origin.iata)} <span class="arrow">→</span> ${esc(d.iata)}</span>
      ${kindBadgeHtml(d)}
    </div>
    <h2>${place(d)}</h2>
    <div class="sub">From ${esc(origin.city)} · ${esc(dateTxt)} · local times</div>
    <div class="acts">
      <button type="button" data-act="return">⇄ Return</button>
      <button type="button" data-act="from">Map from ${esc(d.iata)}</button>
      <button type="button" data-act="save"></button>
      <button type="button" data-act="share">Share</button>
    </div>
  </div>`;
  const none = !r.nonstops.length && !r.alternatives.length && !r.untimed.length;
  h += scheduleHtml(d, r, none, start);

  // Nonstop
  if (r.nonstops.length) {
    h += `<h3>Nonstop <span>${r.nonstops.length} flight${r.nonstops.length > 1 ? "s" : ""}</span></h3>`;
    for (const it of r.nonstops) {
      const l = it.legs[0];
      const past = isPast(l.dep_utc);
      const small = `<span class="fn-tag">${esc(l.flight_no)}</span>` +
        (past ? `<span class="past-tag">Departed</span>` : "");
      h += row(past ? " past" : "", span(tm(l.dep_local), tm(l.arr_local), plusDays(it)), dur(l.block_minutes), small);
    }
  } else if (d.kind === "nonstop" && !d.timed) {
    const since = d.period?.startsWith("since ") ? `New since ${new Date(d.period.slice(6) + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}` : "";
    h += `<h3>Nonstop</h3>` + row("", "Time not known", dur(d.duration_min), since);
  }

  // Connecting: one group per connecting city
  const gw = r.untimed.filter((u) => !u.nonstop);
  if (r.alternatives.length || gw.length) {
    h += `<h3>${r.nonstops.length || (d.kind === "nonstop" && !d.timed) ? "Connecting options" : stopsText(d)}</h3>`;
    r.alternatives.forEach((g, i) => {
      h += `<details class="grp" data-i="${i}"${i === 0 && !r.nonstops.length ? " open" : ""}>
        <summary><span class="t">via ${esc(g.via.map(city).join(" + "))}</span><span class="dur">${g.options_today} option${g.options_today > 1 ? "s" : ""} · from ${dur(g.fastest_min)}</span></summary>
        ${g.options.map((o) => row(pastCls(o.dep_utc), span(tm(o.dep_local), tm(o.arr_local), plusDays(o)), dur(o.duration_min),
          legsHtml(o))).join("")}
      </details>`;
    });
    gw.forEach((u) => {
      h += `<details class="grp"${!r.alternatives.length && u === gw[0] ? " open" : ""}>
        <summary><span class="t">via ${esc(city(u.gateway))}</span><span class="dur">time unknown</span></summary>
        ${firstLeg(u)}
        ${lastLeg(u, d)}
      </details>`;
      drawPath(pinLayer, [origin.iata, u.gateway, d.iata], { interactive: false, color: COLORS.nt, weight: 1.8, opacity: 0.72, dashArray: "5 5" });
      drawHubRing(pinLayer, u.gateway, COLORS.nt);
    });
  }
  h += `<div class="note">${NOTE}</div>`;
  body.innerHTML = h;
  $("#panel").scrollTop = 0;

  const save = body.querySelector("[data-act=save]"), trip = `${origin.iata}-${d.iata}`;
  const showSaved = () => { const on = saved().includes(trip); save.textContent = on ? "★ Saved" : "☆ Save"; save.setAttribute("aria-pressed", on); };
  showSaved();
  save.addEventListener("click", () => {
    const rest = saved().filter((t) => t !== trip);
    store("saved", (rest.length < saved().length ? rest : [trip, ...rest]).slice(0, 50).join(" "));
    showSaved();
  });
  body.querySelector("[data-act=return]").addEventListener("click", () => goReturn(d.iata));
  body.querySelector("[data-act=from]").addEventListener("click", () => setOrigin(d.iata));
  body.querySelector("[data-act=share]").addEventListener("click", (e) => share(d, e.currentTarget));

  body.querySelectorAll(".nav").forEach((b) => b.addEventListener("click", () => { const y = $("#panel").scrollTop; openPanel(d, b.dataset.start); $("#panel").scrollTop = y; }));
  body.querySelectorAll(".chip, .day").forEach((b) => b.addEventListener("click", () =>
    goDate(b.dataset.day, d.iata, b.classList.contains("day") ? start : undefined)));
  body.querySelectorAll(".grp[data-i]").forEach((el) => {
    const g = r.alternatives[+el.dataset.i];
    el.addEventListener("mouseenter", () => {
      lineLayer.clearLayers();
      drawGlowingPath(lineLayer, [origin.iata, ...g.via, d.iata], { color: COLORS.hover, weight: 3, opacity: 0.95 }, COLORS.hoverGlow, 8, 0.25);
      for (const h of g.via) drawHubRing(lineLayer, h, COLORS.hover);
    });
    el.addEventListener("mouseleave", () => lineLayer.clearLayers());
  });
}

function hidePanel() {
  $("#panel").hidden = true; $("#panel").dataset.iata = ""; $("#bar").to.value = ""; $("#swap").disabled = true;
  document.body.classList.remove("panel-open"); pinLayer.clearLayers(); lineLayer.clearLayers();
}
// Swap From and To, keeping the date.
function goReturn(iata) {
  const from = origin.iata;
  if (!setOrigin(iata, from)) say(`No route from ${iata} back to ${from}`);
}
async function share(d, btn) {
  const url = location.href.split("#")[0] + urlFor(), title = `${origin.city} to ${d.city} · Flightly`;
  try {
    if (TOUCH && navigator.share) return await navigator.share({ title, url });
    await navigator.clipboard.writeText(url);
    btn.textContent = "Link copied";
  } catch (e) {
    if (e.name === "AbortError") return;
    btn.textContent = "Copy the address bar";
  }
  setTimeout(() => { btn.textContent = "Share"; }, 2000);
}

// ---------------- saved trips list ----------------
// One line on a saved trip: its next nonstop on the chosen day, or how many stops it takes.
function tripInfo(from, to) {
  const min = Engine.todayAt(from), picked = $("#bar").date.value, day = picked > min ? picked : min;
  const d = Engine.mapView(from, day).dests.find((x) => x.iata === to);
  if (!d) return "No route right now";
  if (d.kind !== "nonstop") return d.kind === "onestop" ? "1 stop" : "2 stops";
  if (!d.timed) return "Nonstop, time not known";
  const f = d.flights.find((x) => !isPast(x.dep_utc)), when = day === min ? "today" : shortDate(day);
  if (f) return `Next nonstop: ${t12(f.dep)} ${when}`;
  return d.flights.length ? `No more nonstops ${when}` : `No nonstop ${when}`;
}
const savedOpen = () => !$("#panel").hidden && !!$("#panel-body .saved-list");
function openSaved() {
  hidePanel();
  $("#panel").hidden = false; $("#panel").classList.remove("full"); document.body.classList.add("panel-open");
  const trips = saved();
  $("#panel-body").innerHTML = `<div class="panel-head saved-list"><h2>Saved trips</h2></div>` +
    (trips.map((t) => {
      const [a, b] = t.split("-");
      return `<div class="row trip"><button type="button" class="trip-open" data-trip="${t}"><b>${esc(city(a))} → ${esc(city(b))}</b>` +
        `<small>${a} → ${b} · ${esc(tripInfo(a, b))}</small></button>` +
        `<button type="button" class="trip-del" data-del="${t}" title="Remove" aria-label="Remove ${esc(city(a))} to ${esc(city(b))}">×</button></div>`;
    }).join("") || `<div class="empty">Nothing saved yet. Open a trip and tap ☆ Save.</div>`);
  $("#panel").scrollTop = 0;
  syncUrl();
}
function openTrip(t) {
  const [a, b] = t.split("-");
  closeLanding();
  if (!setOrigin(a, b)) say(`No route from ${a} to ${b} right now`);
}
$("#panel-body").addEventListener("click", (e) => {
  const open = e.target.closest("[data-trip]"), del = e.target.closest("[data-del]");
  if (open) openTrip(open.dataset.trip);
  if (del) { store("saved", saved().filter((t) => t !== del.dataset.del).join(" ")); openSaved(); }
});
$("#show-saved").addEventListener("click", () => { if (DATA) openSaved(); });
$("#swap").addEventListener("click", () => { const d = openDest(); if (d) goReturn(d.iata); });
// phone sheet: tap the handle to expand or shrink, or drag it up / down (down from half height closes it)
{
  const grab = $("#grab"), panel = $("#panel");
  let from = null, moved = false;
  grab.addEventListener("pointerdown", (e) => { from = { y: e.clientY, h: panel.offsetHeight }; moved = false; grab.setPointerCapture(e.pointerId); });
  grab.addEventListener("pointermove", (e) => {
    if (!from) return;
    const dy = e.clientY - from.y;
    if (Math.abs(dy) > 6) moved = true;
    if (moved) { panel.classList.add("drag"); panel.style.height = `${Math.min(innerHeight - 74, Math.max(60, from.h - dy))}px`; }
  });
  const end = (e) => {
    if (!from) return;
    const dy = e.type === "pointerup" ? e.clientY - from.y : 0;
    from = null;
    panel.classList.remove("drag"); panel.style.height = "";
    if (dy < -40) panel.classList.add("full");
    else if (dy > 40 && panel.classList.contains("full") && dy < innerHeight * 0.45) panel.classList.remove("full");
    else if (dy > 40) userClose();
  };
  grab.addEventListener("pointerup", end);
  grab.addEventListener("pointercancel", end);
  grab.addEventListener("click", () => { if (!moved) panel.classList.toggle("full"); });
}
function userClose() {
  hidePanel();
  if ($("#bar").date.value !== today()) { $("#bar").date.value = today(); load(); }
  updateBarInfo();
  syncUrl();
}
$("#close").addEventListener("click", userClose);
map.on("click", (e) => {
  if (TOUCH && DATA) {
    let best = null, bd = 26;
    for (const d of DATA.dests) {
      if (!isVisible(d)) continue;
      const p = map.latLngToContainerPoint(at(d)), dist = Math.hypot(p.x - e.containerPoint.x, p.y - e.containerPoint.y);
      if (dist < bd) { bd = dist; best = d; }
    }
    if (best) return openPanel(best);
  }
  userClose();
});

const today = () => Engine.todayAt(origin?.iata);

$("#bar").addEventListener("submit", (e) => e.preventDefault());
$("#bar").date.addEventListener("change", () => {
  const d = openDest(), list = savedOpen();
  if (!$("#bar").date.value) $("#bar").date.value = today();
  load();
  if (list) openSaved();
  else if (d) openPanel(DATA.dests.find((x) => x.iata === d.iata) || d); else syncUrl();
});

function ago(isoTime) {
  const m = Math.round((Date.now() - Date.parse(isoTime)) / 60000);
  return m < 2 ? "just now" : m < 90 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} hours ago` : `${Math.round(m / 1440)} days ago`;
}

function applyData(data) {
  GENERATED_AT = data.generated_at;
  Engine.load(data);
  const aps = Engine.airports();
  AIRPORTS = Object.fromEntries(aps.map((a) => [a.iata, a]));
  const showNote = () => { $("#data-note").textContent = `Updated ${ago(GENERATED_AT)}`; };
  showNote();
  clearInterval(applyData.t); applyData.t = setInterval(showNote, 60000);
}

// While the page stays open, pick up new data as soon as it's published.
async function checkForNewData() {
  try {
    const data = await fetchData();
    if (data.generated_at === GENERATED_AT) return;
    if (!$("#panel").hidden || document.activeElement?.matches("input")) return;  // don't pull the page away mid-read; next check gets it
    applyData(data);
    if (AIRPORTS[origin.iata]) load();
  } catch { /* offline: keep what we have */ }
}

// ---------------- From / To pickers ----------------
const go = $("#go");
const fromText = (a) => `${a.city} (${a.iata})`;
const byKind = (d) => (d.kind === "nonstop" ? 1000 + (d.per_day || 0) : d.kind === "onestop" ? 500 : 0);
function showDest(d) {
  closeLanding();
  if (!PHONE()) map.fitBounds([at(origin), at(d)], { paddingTopLeft: [40, 90], paddingBottomRight: [430, 40], maxZoom: 6 });
  openPanel(d);
}
// Nearest airport to this device. The location is only used here, never sent anywhere.
function nearest(done) {
  if (!navigator.geolocation) return done(null, "Location isn't available");
  navigator.geolocation.getCurrentPosition(({ coords: c }) => {
    const r = Math.PI / 180;
    const d = (a) => Math.acos(Math.min(1, Math.sin(c.latitude * r) * Math.sin(a.lat * r) + Math.cos(c.latitude * r) * Math.cos(a.lat * r) * Math.cos((a.lon - c.longitude) * r)));
    done(starts().sort((a, b) => d(a) - d(b))[0]);
  }, () => done(null, "Couldn't get your location"), { timeout: 10000, maximumAge: 600000 });
}
const starts = () => Object.values(AIRPORTS).filter((a) => a.weight > 0);   // everywhere Delta departs from
const byName = (a, b) => a.city.localeCompare(b.city);
const fromOpts = {
  items: starts, rank: (a) => a.weight,
  badge: (a) => `<span class="obadge">${a.weight} nonstop${a.weight > 1 ? "s" : ""}</span>`,
  groups: () => {
    const all = starts(), rec = recent().filter((c) => c !== origin?.iata).map((c) => AIRPORTS[c]);
    const big = [...all].sort((a, b) => b.weight - a.weight).slice(0, 10);
    return [{ title: "Recent", items: rec }, { title: "Biggest", items: big }, { title: `All ${all.length} airports`, items: all.sort(byName) }];
  },
  action: { label: "Nearest airport to me", run: nearest },
  empty: (q) => `Delta doesn't fly from "${q}"`,
};
const toOpts = {
  items: () => DATA?.dests || [], rank: byKind,
  badge: (d) => (d.kind === "nonstop" ? `<span class="obadge ns">Nonstop</span>` : `<span class="obadge os">${stopsText(d)}</span>`),
  groups: () => {
    const all = [...(DATA?.dests || [])].sort(byName);
    return [{ title: "Nonstop", items: all.filter((d) => d.kind === "nonstop") }, { title: "1 stop", items: all.filter((d) => d.kind === "onestop") }, { title: "2 stops", items: all.filter((d) => d.kind === "twostop") }];
  },
  empty: (q) => `No Delta flights from ${origin?.city || "here"} to "${q}"`,
};
Picker.attach($("#bar").from, { ...fromOpts, text: (a) => a.iata, onPick: (a) => {
  const d = openDest();       // keep the destination if it can be reached from the new airport
  if (a.iata !== origin.iata) setOrigin(a.iata, d?.iata);
} });
Picker.attach($("#bar").to, { ...toOpts, text: (d) => d.iata, onPick: showDest, onClear: userClose });
Picker.attach(go.from, { ...fromOpts, text: fromText, onPick: (a) => { if (a.iata !== origin.iata) setOrigin(a.iata); go.to.value = ""; } });
Picker.attach(go.to, { ...toOpts, text: fromText, onPick: showDest, keepText: true });

// ---------------- front page: "Where do you want to go?" ----------------
go.addEventListener("submit", (e) => {
  e.preventDefault();
  if (!go.to.value.trim()) return closeLanding();
  const hit = Picker.search(DATA.dests, go.to.value, byKind)[0];
  if (hit) showDest(hit); else go.to.focus();
});
function showSavedTrips() {
  const box = $("#saved"), trips = saved().slice(0, 6);   // the full list is under ★ Saved
  box.hidden = !trips.length;
  box.innerHTML = `<span>Saved</span>` + trips.map((t) => { const [a, b] = t.split("-"); return `<button type="button" class="chip" data-trip="${t}" title="${esc(city(a))} to ${esc(city(b))}">${a} → ${b}</button>`; }).join("");
}
$("#saved").addEventListener("click", (e) => {
  const t = e.target.closest("[data-trip]")?.dataset.trip;
  if (t) openTrip(t);
});
function closeLanding() { $("#landing").hidden = true; }
function openLanding() {
  userClose();
  $("#landing").hidden = false;
  go.to.value = "";
  showSavedTrips();
}
$("#skip").addEventListener("click", () => { closeLanding(); syncUrl(); });
$("#home").addEventListener("click", openLanding);
document.addEventListener("keydown", (e) => {
  if (e.target.matches("input") || e.metaKey || e.ctrlKey || e.altKey || !DATA) return;
  if (e.key === "Escape" && !$("#panel").hidden) userClose();
  if (e.key === "/") { e.preventDefault(); ($("#landing").hidden ? $("#bar").to : go.to).focus(); }
});
addEventListener("popstate", () => { if (DATA && !followUrl()) userClose(); });

(async function boot() {
  try { applyData(await fetchData()); } catch (e) {
    const msg = "Couldn't load flight data. Check your connection and reload.";
    say(msg); $("#choices").innerHTML = `<div class="msg">${msg}</div>`;
    return;
  }
  load("ATL");
  showSavedTrips();
  followUrl();
  setInterval(checkForNewData, 15 * 60000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if ($("#bar").date.value < today()) $("#bar").date.dispatchEvent(new Event("change"));   // reopened on a later day
    checkForNewData();
  });
})();
