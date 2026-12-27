// Route engine, run in the browser on data.json (built by ingest/export_static.py).
// Times: patterns hold local departure minutes at the origin; everything is converted to UTC
// milliseconds for connection logic and back to local time for display.
const Engine = (() => {
  const MIN = 60000;
  const RULES = { minConn: 50, minConnCustoms: 90, maxConn: 600 };
  let historyDays = 0, routeMonths = {}, AP = {}, PAT = [], byOrigin = new Map(), byRoute = new Map(), T100 = new Map(), t100ByOrigin = new Map(), routeMonth = {};
  const legCache = new Map(), ixCache = new Map();

  // ---------- time zones ----------
  const fmts = {};
  const fmt = (tz) => (fmts[tz] ||= new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }));
  function parts(ms, tz) {
    const o = {};
    for (const p of fmt(tz).formatToParts(ms)) o[p.type] = p.value;
    if (o.hour === "24") o.hour = "00";
    return o;
  }
  function offsetMin(tz, ms) {
    const p = parts(ms, tz);
    return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / MIN) * MIN) / MIN);
  }
  const offCache = new Map();
  function localToUtc(date, minutes, tz) {   // date "YYYY-MM-DD" + minutes after local midnight -> UTC ms
    const [y, m, d] = date.split("-").map(Number);
    const naive = Date.UTC(y, m - 1, d, 0, minutes);
    const key = tz + date;
    let off = offCache.get(key);
    if (off === undefined) { off = offsetMin(tz, Date.UTC(y, m - 1, d, 12)); offCache.set(key, off); }
    let utc = naive - off * MIN;
    const off2 = offsetMin(tz, utc);           // exact around DST changes
    if (off2 !== off) utc = naive - off2 * MIN;
    return utc;
  }
  function utcToLocal(ms, tz) { const p = parts(ms, tz); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`; }
  const addDays = (s, n) => { const t = new Date(s + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
  const isoDow = (s) => new Date(s + "T12:00:00Z").getUTCDay() || 7;
  const iso = (ms) => new Date(ms).toISOString();
  const tzOf = (c) => AP[c]?.tz || "UTC";

  function haversineMi(a, b) {
    const r = Math.PI / 180, p1 = a.lat * r, p2 = b.lat * r;
    const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
    return 2 * 3958.8 * Math.asin(Math.sqrt(h));
  }
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  const push = (m, k, v) => { (m.get(k) || m.set(k, []).get(k)).push(v); };

  // ---------- load ----------
  function load(data) {
    AP = {};
    for (const [iata, [name, city, country, country_name, lat, lon, tz, region]] of Object.entries(data.airports))
      AP[iata] = { iata, name, city: (city || name).replace(/\s*\(.*?\)\s*/g, " ").split("/")[0].trim(),
        fullCity: city || "", region: region || "", country, country_name, lat, lon, tz };
    PAT = data.patterns.map(([fn, o, d, dep, block, days, op, src, ontime]) =>
      ({ fn, o, d, dep, block, days: new Set([...days].map(Number)), daysStr: days, op, src, ontime }));
    byOrigin = new Map(); byRoute = new Map(); T100 = new Map(); t100ByOrigin = new Map();
    for (const p of PAT) { push(byOrigin, p.o, p); push(byRoute, `${p.o}>${p.d}`, p); }
    for (const [o, d, dm, period, distance, ramp, aircraft, carriers, seasonal] of data.routes) {
      const r = { o, d, dm, period, distance, ramp, aircraft, carriers, seasonal: !!seasonal };
      T100.set(`${o}>${d}`, r); push(t100ByOrigin, o, r);
    }
    routeMonth = data.route_month;
    routeMonths = data.route_months || {};
    historyDays = data.meta?.history_days || 0;
    legCache.clear(); ixCache.clear();
  }

  // The calendar date and minutes past midnight right now at an airport.
  const todayAt = (c) => utcToLocal(Date.now(), AP[c]?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone).slice(0, 10);

  function airports() {
    return Object.values(AP).map((a) => ({ ...a, weight: nonstopDests(a.iata).size, timed: byOrigin.get(a.iata)?.length || 0 }));
  }
  const brief = (c) => AP[c] || { iata: c, city: c };

  // ---------- legs on a date ----------
  function legsOn(date) {
    if (legCache.has(date)) return legCache.get(date);
    const dow = isoDow(date), out = [];
    for (const p of PAT) {
      if (!p.days.has(dow)) continue;
      const dep = localToUtc(date, p.dep, tzOf(p.o));
      out.push({ p, dep, arr: dep + p.block * MIN, ld: date });
    }
    legCache.set(date, out);
    if (legCache.size > 12) legCache.delete(legCache.keys().next().value);
    return out;
  }

  // ---------- map ----------
  function nonstopDests(o) {
    const s = new Set((byOrigin.get(o) || []).map((p) => p.d));
    for (const r of t100ByOrigin.get(o) || []) s.add(r.d);
    return s;
  }

  function nonstops(o) {
    const groups = new Map();
    for (const p of byOrigin.get(o) || []) push(groups, p.d, p);
    const res = [];
    for (const [d, ps] of groups) {
      const perWeek = ps.reduce((n, p) => n + p.days.size, 0), t = T100.get(`${o}>${d}`);
      const ops = new Set(ps.map((p) => p.op));
      res.push({ ...brief(d), dest: d, per_day: Math.round(perWeek / 7 * 10) / 10,
        flights_per_month: routeMonth[`${o}-${d}`] || t?.dm, distance: AP[o] && AP[d] ? Math.round(haversineMi(AP[o], AP[d])) : null,
        duration_min: median(ps.map((p) => p.block)), timed: true, mainline: ops.has("DL"), aircraft: t?.aircraft, seasonal: false });
    }
    for (const t of t100ByOrigin.get(o) || []) {
      if (groups.has(t.d)) continue;
      res.push({ ...brief(t.d), dest: t.d, per_day: Math.round(t.dm / 30 * 10) / 10, flights_per_month: t.dm,
        distance: Math.round(t.distance), duration_min: t.ramp, timed: false, mainline: t.carriers.includes("DL"),
        aircraft: t.aircraft, seasonal: t.seasonal, period: t.period });
    }
    return res;
  }

  function oneStop(o) {
    const direct = nonstopDests(o), reach = new Map();
    for (const h of direct) for (const d of nonstopDests(h)) if (d !== o && !direct.has(d)) {
      (reach.get(d) || reach.set(d, new Set()).get(d)).add(h);
    }
    return [...reach].map(([d, hubs]) => ({ ...brief(d), dest: d,
      hubs: [...hubs].sort((a, b) => (byOrigin.get(b)?.length || 0) - (byOrigin.get(a)?.length || 0)) }));
  }

  // Places that take two changes, e.g. Sydney - Los Angeles - Atlanta - Savannah. `path` is the most
  // frequent way there (its two connecting airports).
  function twoStop(o, one) {
    const near = new Set([o, ...nonstopDests(o), ...one.map((r) => r.dest)]), best = new Map();
    const often = (a, b) => (byRoute.get(`${a}>${b}`) || []).reduce((n, p) => n + p.days.size, 0) || (T100.get(`${a}>${b}`)?.dm || 0) * 7 / 30;
    for (const r of one) for (const d of nonstopDests(r.dest)) {
      if (near.has(d)) continue;
      const n = Math.min(often(r.hubs[0], r.dest), often(r.dest, d));
      if (!(best.get(d)?.n >= n)) best.set(d, { n, path: [r.hubs[0], r.dest] });
    }
    return [...best].map(([d, { path }]) => ({ ...brief(d), dest: d, hubs: [path[0]], path }));
  }

  function mapView(o, date) {
    const flights = new Map();
    for (const l of legsOn(date)) {
      if (l.p.o !== o) continue;
      const dl = utcToLocal(l.dep, tzOf(o)), al = utcToLocal(l.arr, tzOf(l.p.d));
      push(flights, l.p.d, { flight_no: l.p.fn, dep: dl.slice(11), arr: al.slice(11),
        plus: Math.round((Date.parse(al.slice(0, 10)) - Date.parse(dl.slice(0, 10))) / 864e5),
        dep_utc: iso(l.dep), operator: l.p.op });
    }
    const dests = [];
    for (const r of nonstops(o))
      dests.push({ ...r, kind: "nonstop", flights: (flights.get(r.iata) || []).sort((a, b) => a.dep_utc.localeCompare(b.dep_utc)) });
    const one = oneStop(o);
    for (const r of one) dests.push({ ...r, kind: "onestop", hubs: r.hubs.slice(0, 8), flights: [] });
    for (const r of twoStop(o, one)) dests.push({ ...r, kind: "twostop", flights: [] });
    return { origin: brief(o), date, dests: dests.filter((x) => x.lat != null) };
  }

  // ---------- itineraries ----------
  function index(legs) {
    const idx = new Map(), nbrs = new Map(), preds = new Map();
    for (const l of legs) push(idx, `${l.p.o}>${l.p.d}`, l);
    for (const [k, v] of idx) {
      v.sort((a, b) => a.dep - b.dep);
      const [o, d] = k.split(">");
      (nbrs.get(o) || nbrs.set(o, new Set()).get(o)).add(d);
      (preds.get(d) || preds.set(d, new Set()).get(d)).add(o);
    }
    return { idx, nbrs, preds };
  }
  // all flights over several days, indexed by route; kept for the last few date windows
  function indexFor(days) {
    const k = days.join();
    if (!ixCache.has(k)) {
      ixCache.set(k, index(days.flatMap(legsOn)));
      if (ixCache.size > 8) ixCache.delete(ixCache.keys().next().value);
    }
    return ixCache.get(k);
  }
  function minConn(prev) {
    const at = AP[prev.p.d]?.country, from = AP[prev.p.o]?.country;
    return at === "US" && from && from !== "US" ? RULES.minConnCustoms : RULES.minConn;
  }
  function nextLeg(ix, prev, nd) {
    const list = ix.idx.get(`${prev.p.d}>${nd}`);
    if (!list) return null;
    const earliest = prev.arr + minConn(prev) * MIN, latest = prev.arr + RULES.maxConn * MIN;
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].dep < earliest) lo = mid + 1; else hi = mid; }
    return lo < list.length && list[lo].dep <= latest ? list[lo] : null;
  }
  function itineraries(o, dest, start, end, days, maxStops = 2) {
    const ix = indexFor(days), out = [];
    for (const first of ix.nbrs.get(o) || []) {
      for (const l1 of ix.idx.get(`${o}>${first}`)) {
        if (l1.dep < start || l1.dep > end) continue;
        const a = l1.p.d;
        if (a === dest) { out.push([l1]); continue; }
        if (maxStops < 1) continue;
        if (ix.nbrs.get(a)?.has(dest)) { const l2 = nextLeg(ix, l1, dest); if (l2) out.push([l1, l2]); }
        if (maxStops < 2) continue;
        for (const b of ix.nbrs.get(a) || []) {
          if (b === o || b === dest || b === a || !ix.preds.get(dest)?.has(b)) continue;
          const l2 = nextLeg(ix, l1, b); if (!l2) continue;
          const l3 = nextLeg(ix, l2, dest); if (l3) out.push([l1, l2, l3]);
        }
      }
    }
    return { its: out, ix };
  }
  const backups = (ix, leg) => (ix.idx.get(`${leg.p.o}>${leg.p.d}`) || []).filter((l) => l.dep > leg.dep && l.ld === leg.ld).length;
  function legJson(l, ix) {
    return { flight_no: l.p.fn, origin: l.p.o, dest: l.p.d,
      dep_local: utcToLocal(l.dep, tzOf(l.p.o)), arr_local: utcToLocal(l.arr, tzOf(l.p.d)),
      dep_utc: iso(l.dep), arr_utc: iso(l.arr), block_minutes: l.p.block, operator: l.p.op, source: l.p.src,
      backups_later_today: backups(ix, l), ontime_pct: l.p.ontime };
  }
  function itinJson(legs, ix) {
    const lj = legs.map((l) => legJson(l, ix));
    return { stops: legs.length - 1, via: legs.slice(0, -1).map((l) => l.p.d),
      dep_local: lj[0].dep_local, arr_local: lj.at(-1).arr_local, dep_utc: lj[0].dep_utc, arr_utc: lj.at(-1).arr_utc,
      duration_min: Math.round((legs.at(-1).arr - legs[0].dep) / MIN),
      layovers_min: legs.slice(1).map((l, i) => Math.round((l.dep - legs[i].arr) / MIN)),
      standby_score: Math.min(...lj.map((x) => x.backups_later_today)), legs: lj };
  }

  // drop itineraries that leave no later, arrive no earlier and have no fewer stops than another
  function pareto(results) {
    const rs = [...results].sort((a, b) => (a.at(-1).arr - b.at(-1).arr) || (a.length - b.length) || (b[0].dep - a[0].dep));
    const kept = [];
    for (const r of rs) if (!kept.some((k) => k[0].dep >= r[0].dep && k.at(-1).arr <= r.at(-1).arr && k.length <= r.length)) kept.push(r);
    return kept;
  }

  function dayWindow(o, date) {
    const tz = tzOf(o);
    return { date, start: localToUtc(date, 0, tz), end: localToUtc(addDays(date, 1), 0, tz),
      days: [-1, 0, 1, 2].map((n) => addDays(date, n)) };
  }

  // The flight out of the origin has no known time (e.g. Curacao-Atlanta): show how often it goes and
  // the flights onward that day, without claiming which of them connect.
  function untimedStarts(o, dest, w) {
    const out = [];
    for (const t of t100ByOrigin.get(o) || []) {
      if (t.d === dest || byRoute.has(`${o}>${t.d}`)) continue;
      const known = byRoute.has(`${t.d}>${dest}`), t2 = T100.get(`${t.d}>${dest}`);
      const onward = (indexFor(w.days).idx.get(`${t.d}>${dest}`) || []).filter((l) => l.ld === w.date).map((l) => legJson(l, indexFor(w.days)));
      let via = [];
      if (known ? !onward.length : !t2) {   // no direct flight onward: change planes once more
        const { its, ix } = itineraries(t.d, dest, w.start, w.end, w.days, 1);
        via = pareto(its.filter((r) => r.length === 2 && r[0].p.d !== o)).slice(0, 5).map((r) => itinJson(r, ix));
        if (!via.length) continue;
      }
      out.push({ gateway: t.d, nonstop: false, start: untimedLeg(t), final: known || !t2 ? null : untimedLeg(t2), onward, via, feeders: [] });
    }
    return out.sort((a, b) => (b.onward.length - a.onward.length) || (a.via.length - b.via.length) || (b.start.departures_month - a.start.departures_month));
  }
  const untimedLeg = (t) => ({ from: t.o, to: t.d, departures_month: t.dm, per_day: Math.round(t.dm / 30 * 10) / 10,
    period: t.period, block_minutes: t.ramp, aircraft: t.aircraft, seasonal: t.seasonal });

  function untimedOptions(o, dest, w) {
    const out = untimedStarts(o, dest, w);
    for (const t of T100.values()) {
      if (t.d !== dest || byRoute.has(`${t.o}>${dest}`)) continue;
      const final = untimedLeg(t);
      if (t.o === o) { out.push({ gateway: t.o, nonstop: true, final, feeders: [] }); continue; }
      if (out.some((u) => u.gateway === t.o)) continue;
      const { its: all, ix } = itineraries(o, t.o, w.start, w.end, w.days, 1);
      const its = pareto(all);
      if (!its.length) continue;
      const pick = its.length <= 4 ? its : [...its.slice(0, 2), ...its.slice(-2)];
      out.push({ gateway: t.o, nonstop: false, final, feeders: pick.map((r) => itinJson(r, ix)) });
    }
    out.sort((a, b) => (a.nonstop === b.nonstop ? (a.feeders[0]?.arr_utc || "").localeCompare(b.feeders[0]?.arr_utc || "") : a.nonstop ? -1 : 1));
    return out.slice(0, 6);
  }

  function destination(o, dest, date) {
    const w = dayWindow(o, date);
    const { its, ix } = itineraries(o, dest, w.start, w.end, w.days, 2);
    const dur = (r) => (r.at(-1).arr - r[0].dep) / MIN;
    const nonstops = its.filter((r) => r.length === 1).sort((a, b) => a[0].dep - b[0].dep);
    const shortest = its.length ? Math.min(...its.map(dur)) : null;
    const groups = new Map();
    if (shortest != null) {
      const limit = Math.max(shortest * 2.5, shortest + 300);
      for (const r of its) if (r.length > 1 && dur(r) <= limit) push(groups, r.slice(0, -1).map((l) => l.p.d).join(","), r);
    }
    const alts = [];
    for (const [via, rs0] of groups) {
      const seen = new Map();     // one option per first flight: earliest arrival
      for (const r of [...rs0].sort((a, b) => a.at(-1).arr - b.at(-1).arr)) {
        const k = r[0].p.fn + r[0].dep; if (!seen.has(k)) seen.set(k, r);
      }
      const rs = [...seen.values()].sort((a, b) => a[0].dep - b[0].dep);
      const chain = [o, ...via.split(","), dest];
      const freq = chain.slice(0, -1).map((a, k) => {
        const list = ix.idx.get(`${a}>${chain[k + 1]}`) || [];
        return list.filter((l) => l.ld === date).length || list.filter((l) => l.ld === addDays(date, 1)).length;
      });
      const fastest = Math.min(...rs.map(dur)), items = rs.map((r) => itinJson(r, ix));
      alts.push({ via: via.split(","), stops: chain.length - 2, options_today: rs.length, fastest_min: Math.round(fastest),
        leg_per_day: freq, best_standby: Math.max(...items.map((i) => i.standby_score)),
        score: fastest + 60 * (chain.length - 3) - 25 * Math.min(Math.min(...freq), 12) - 10 * Math.min(rs.length, 8),
        options: items.slice(0, 6) });
    }
    alts.sort((a, b) => a.score - b.score);
    return { origin: brief(o), dest: brief(dest), date,
      nonstops: nonstops.map((r) => itinJson(r, ix)), alternatives: alts.slice(0, 8),
      untimed: its.length ? [] : untimedOptions(o, dest, w) };
  }

  // ---------- which days a destination can be reached ----------
  // Days of the week with a nonstop (1=Mon..7=Sun), and months the route flies if seasonal (1..12).
  function routeInfo(o, d) {
    const days = new Set();
    for (const p of byRoute.get(`${o}>${d}`) || []) for (const x of p.days) days.add(x);
    const m = routeMonths[`${o}-${d}`], ps = byRoute.get(`${o}>${d}`) || [];
    // days learned from flight tracking may be incomplete: fewer days seen than the route's weekly flights
    const perWeek = (T100.get(`${o}>${d}`)?.dm || 0) * 7 / 30;
    // (after two weeks of daily tracking every weekday has been seen twice, so the days are trusted)
    const learning = historyDays < 14 && ps.length > 0 && ps.every((p) => p.src.includes("live")) && days.size < 7 && days.size < Math.round(perWeek);
    return { days: [...days].sort(), months: m ? [...m].map((c) => parseInt(c, 16)) : null, learning };
  }

  // Next dates after `date` with a flight there: nonstop by day of week, otherwise a timed connection.
  function nextDates(o, d, date, max = 4) {
    const out = [], info = routeInfo(o, d);
    if (info.days.length) {
      for (let i = 1; i <= 21 && out.length < max; i++) {
        const day = addDays(date, i);
        if (info.days.includes(isoDow(day))) out.push(day);
      }
      return out;
    }
    for (let i = 1; i <= 10 && out.length < max; i++) {
      const day = addDays(date, i), r = destination(o, d, day);
      if (r.nonstops.length || r.alternatives.length) out.push(day);
    }
    return out;
  }

  // For each of the n days from `date`: is there a timed nonstop or connection?
  function availability(o, d, date, n = 7) {
    const info = routeInfo(o, d), out = [];
    for (let i = 0; i < n; i++) {
      const day = addDays(date, i);
      let ok = info.days.includes(isoDow(day));
      if (!ok) { const r = destination(o, d, day); ok = r.nonstops.length > 0 || r.alternatives.length > 0; }
      out.push({ day, ok, nonstop: info.days.includes(isoDow(day)) });
    }
    return out;
  }

  return { load, airports, mapView, destination, routeInfo, nextDates, availability, todayAt };
})();
if (typeof module !== "undefined") module.exports = Engine;
