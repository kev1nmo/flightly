// Airport picker: a search box with a list, used for From and To (bar and front page).
// Replaces the browser's datalist, which only suggests entries matching what's already typed
// (so with "ATL" filled in, every other airport was hidden).
const Picker = (() => {
  // city codes and nicknames people type that aren't in the airport's own name
  const ALIAS = { NYC: "JFK LGA EWR", WAS: "DCA IAD", CHI: "ORD MDW", LON: "LHR", PAR: "CDG", ROM: "FCO", MIL: "MXP",
    TYO: "HND", NRT: "HND", NARITA: "HND", SEL: "ICN", SAO: "GRU", RIO: "GIG", BUE: "EZE", PBI: "DJT", QDF: "DFW DAL", HAWAII: "HNL OGG KOA LIH" };
  const byAlias = {};
  for (const [k, v] of Object.entries(ALIAS)) for (const c of v.split(" ")) (byAlias[c] ||= []).push(k.toLowerCase());

  const COUNTRY = { GB: "uk england britain scotland", KR: "korea", NL: "holland", CZ: "czech republic", AE: "uae" };

  // "São Paulo" -> "sao paulo", "St. Louis" -> "st louis"
  const norm = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();

  const STATES = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
    DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana",
    IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan",
    MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire",
    NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma",
    OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas",
    UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming",
    ON: "Ontario", QC: "Quebec", BC: "British Columbia", AB: "Alberta" };

  // "GA" / "Canada" / "France": what tells Columbus GA from Columbus OH
  function area(a) {
    if (a.country === "US") return a.region || "";
    if (a.country === "CA" && a.region) return `${a.region}, Canada`;
    return a.country_name && a.country_name !== a.city ? a.country_name : "";
  }

  const cache = new WeakMap();
  function words(a) {
    if (!cache.has(a)) cache.set(a, { code: a.iata.toLowerCase(), city: norm(a.city), full: norm(`${a.city} ${area(a)}`),
      alias: byAlias[a.iata] || [], country: a.country === "US" ? "" : norm(`${a.country_name} ${COUNTRY[a.country] || ""}`),
      state: norm(STATES[a.region] || ""), rest: norm(`${a.fullCity} ${a.name}`) });
    return cache.get(a);
  }
  // Higher = better match, 0 = no match.
  function score(a, q) {
    const w = words(a);
    if (w.code === q) return 100;
    if (w.alias.includes(q)) return 95;
    if (w.city === q || w.full === q) return 90;
    if (w.country === q || w.country.startsWith(q + " ")) return 85;
    if (w.city.startsWith(q)) return 80;
    if (w.state && w.state === q) return 75;
    if (w.full.startsWith(q)) return 72;
    if (q.length > 1 && w.code.startsWith(q)) return 70;
    const starts = (s) => (" " + s).includes(" " + q);
    if (starts(w.city)) return 60;
    if (w.country && starts(w.country)) return 50;
    if (starts(w.rest) || starts(w.state)) return 40;
    const all = ` ${w.code} ${w.full} ${w.state} ${w.country} ${w.rest}`;
    return q.split(" ").every((x) => all.includes(" " + x)) ? 30 : 0;
  }
  // `text` may be anything typed, or an already filled-in "City (ABC)"
  function search(items, text, rank) {
    const code = String(text).match(/\(([A-Za-z]{3})\)\s*$/)?.[1];
    const q = norm(code || text);
    if (!q) return [...items].sort((a, b) => rank(b) - rank(a));
    return items.map((a) => [score(a, q), a]).filter(([s]) => s)
      .sort((x, y) => y[0] - x[0] || rank(y[1]) - rank(x[1])).map(([, a]) => a);
  }

  let uid = 0;
  /* opts: items() -> airports, rank(a), badge(a) -> html, onPick(airport), groups() -> [{title, items}] shown
     before typing, action: {label, run(done)} (e.g. nearest airport), empty(text) -> message, text(a) -> filled-in value */
  function attach(input, opts) {
    const id = `pick-${++uid}`, box = document.createElement("div");
    box.className = "pop"; box.id = id; box.hidden = true; box.setAttribute("role", "listbox");
    document.body.append(box);
    for (const [k, v] of Object.entries({ role: "combobox", "aria-expanded": "false", "aria-controls": id, "aria-autocomplete": "list",
      autocomplete: "off", autocapitalize: "off", autocorrect: "off", enterkeyhint: "go" })) input.setAttribute(k, v);
    let shown = [], at = -1, typed = false, before = "";

    const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const option = (a, i) => `<div class="opt" role="option" id="${id}-${i}" data-i="${i}"><span class="ocode">${esc(a.iata)}</span>` +
      `<span class="ocity">${esc(a.city)}<small>${esc(area(a))}</small></span>${opts.badge?.(a) || ""}</div>`;

    function place() {
      const r = input.getBoundingClientRect(), vv = window.visualViewport;
      const top = vv?.offsetTop || 0, bottom = top + (vv?.height || innerHeight);   // what the on-screen keyboard leaves visible
      const width = Math.min(Math.max(r.width, 330), innerWidth - 16);
      box.style.width = `${width}px`;
      box.style.left = `${Math.max(8, Math.min(r.left, innerWidth - width - 8))}px`;
      const below = bottom - r.bottom - 18, above = r.top - top - 14, up = below < 200 && above > below;
      box.style.maxHeight = `${Math.max(120, Math.min(400, up ? above : below))}px`;
      box.style.top = `${up ? r.top - 6 - box.offsetHeight : r.bottom + 6}px`;
    }
    function render() {
      const text = typed ? input.value : "";
      let html = "";
      if (text.trim()) {
        shown = search(opts.items(), text, opts.rank).slice(0, 60);
        html = shown.map(option).join("") || `<div class="onone">${esc(opts.empty(text.trim()))}</div>`;
      } else {
        shown = [];
        if (opts.action) html += `<div class="opt act" role="option" data-act="1">${esc(opts.action.label)}</div>`;
        for (const g of opts.groups()) {
          if (!g.items.length) continue;
          html += `<div class="ohead">${esc(g.title)}</div>` + g.items.map((a) => option(a, shown.push(a) - 1)).join("");
        }
      }
      box.innerHTML = html;
      box.scrollTop = 0;
      mark(text.trim() && shown.length ? 0 : -1);
    }
    function mark(i) {
      at = i;
      box.querySelectorAll(".opt.on").forEach((x) => { x.classList.remove("on"); x.removeAttribute("aria-selected"); });
      const el = i >= 0 ? box.querySelector(`#${id}-${i}`) : null;
      if (el) { el.classList.add("on"); el.setAttribute("aria-selected", "true"); el.scrollIntoView({ block: "nearest" }); input.setAttribute("aria-activedescendant", el.id); }
      else input.removeAttribute("aria-activedescendant");
    }
    function open() {
      if (!box.hidden) return;
      typed = false; before = input.value;
      box.hidden = false; input.setAttribute("aria-expanded", "true");
      render(); place();
    }
    function close(restore) {
      if (box.hidden) return;
      box.hidden = true; input.setAttribute("aria-expanded", "false"); input.removeAttribute("aria-activedescendant");
      if (restore) input.value = before;
    }
    function pick(a) {
      input.value = opts.text(a);
      close(); input.blur();
      opts.onPick(a);
    }

    input.addEventListener("focus", () => { open(); input.select(); });
    // until you type, clicking never leaves a cursor in the text: all of it stays selected, so typing replaces it
    input.addEventListener("mouseup", (e) => { if (!typed) e.preventDefault(); });
    input.addEventListener("click", () => { open(); if (!typed) input.select(); });
    input.addEventListener("input", () => { if (box.hidden) open(); typed = true; render(); place(); });
    // leaving without choosing puts back what was there, so the box never disagrees with the map
    input.addEventListener("blur", () => close(!opts.keepText));
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (box.hidden) return open();
        if (shown.length) mark(e.key === "ArrowDown" ? (at + 1) % shown.length : (at <= 0 ? shown.length : at) - 1);
      } else if (e.key === "Enter") {
        if (box.hidden) return;
        e.preventDefault(); e.stopPropagation();
        if (at >= 0) pick(shown[at]);
        else if (typed && !input.value.trim() && opts.onClear) { close(); input.blur(); opts.onClear(); }
        else if (!typed) { close(); input.blur(); }
      } else if (e.key === "Escape" && !box.hidden) { e.preventDefault(); e.stopPropagation(); close(true); input.blur(); }
    });
    // keep focus in the input while clicking or scrolling the list
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      const el = e.target.closest(".opt");
      if (!el) return;
      if (el.dataset.act) {
        el.textContent = "Finding you…";
        return opts.action.run((a, message) => { if (a) pick(a); else el.textContent = message; });
      }
      pick(shown[+el.dataset.i]);
    });
    addEventListener("resize", () => { if (!box.hidden) place(); });
    for (const ev of ["resize", "scroll"]) window.visualViewport?.addEventListener(ev, () => { if (!box.hidden) place(); });
    return { close };
  }
  return { attach, search, area, norm };
})();
if (typeof module !== "undefined") module.exports = Picker;
