"""Turn raw observations into schedule patterns, performance stats and route list.

  bts_obs      -> flights (source=bts), performance
  opensky_obs  -> flights (source=opensky)  [routes not covered by BTS]
  manual CSV   -> flights (source=manual)   data/manual_flights.csv
  t100         -> routes
"""
import math
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import DATA_DIR, SCHEMA, connect, set_meta  # noqa: E402

WINDOW_DAYS = 28
MANUAL_CSV = DATA_DIR / "manual_flights.csv"
ANNOUNCED_CSV = Path(__file__).resolve().parent.parent / "announced_routes.csv"
MANUAL_HEADER = "flight_no,origin,dest,dep_local,arr_local,days_of_week,operator,block_minutes\n"


def haversine_mi(lat1, lon1, lat2, lon2):
    r = 3958.8
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def mode(s):
    m = s.mode()
    return m.iloc[0] if len(m) else None


def build_bts(con):
    df = pd.read_sql("SELECT * FROM bts_obs", con)
    if df.empty:
        return [], df
    df["date"] = pd.to_datetime(df["flight_date"])
    end = df["date"].max()
    start = end - timedelta(days=WINDOW_DAYS - 1)
    w = df[(df["date"] >= start) & df["crs_dep"].notna()].copy()
    w["dow"] = w["date"].dt.day_of_week + 1
    last_week = end - timedelta(days=6)

    out = []
    for (fn, o, d, dep), g in w.groupby(["flight_no", "origin", "dest", "crs_dep"]):
        counts = g["dow"].value_counts()
        recent = set(g.loc[g["date"] >= last_week, "dow"])
        days = sorted(int(k) for k, c in counts.items() if c >= 2 or k in recent)
        if not days:
            continue
        conf = min(1.0, len(g) / (4 * len(days)))
        out.append((fn, o, d, dep, mode(g["crs_arr"]), int(mode(g["crs_elapsed"]) or 0),
                    "".join(map(str, days)), mode(g["operator"]),
                    g["date"].min().strftime("%Y-%m-%d"), g["date"].max().strftime("%Y-%m-%d"),
                    "bts", round(conf, 2), float(g["distance"].iloc[0])))

    # performance by month (all loaded months)
    df["month"] = df["flight_date"].str[:7]
    perf = []
    for (fn, o, d, m), g in df.groupby(["flight_no", "origin", "dest", "month"]):
        n = len(g)
        done = g[(g["cancelled"] == 0) & (g["diverted"] == 0)]
        ontime = (done["arr_del15"] == 0).mean() * 100 if len(done) else None
        perf.append((fn, o, d, m, n, None if ontime is None else round(ontime, 1),
                     round(g["cancelled"].mean() * 100, 1),
                     None if done.empty else round(done["arr_delay"].clip(lower=0).mean(), 1)))
    con.execute("DELETE FROM performance")
    con.executemany("INSERT INTO performance VALUES (?,?,?,?,?,?,?,?)", perf)
    set_meta(con, "bts_window", f"{start:%Y-%m-%d}..{end:%Y-%m-%d}")
    return out, df


def wrap(m):
    """Minutes difference wrapped to -720..720."""
    return (m + 720) % 1440 - 720


def circ_median(times):
    """Median time of day (minutes), correct around midnight (23:50 and 00:10 -> 00:00)."""
    ms = [x.hour * 60 + x.minute for x in times]
    ref = ms[0]
    return round(sorted(ref + wrap(m - ref) for m in ms)[len(ms) // 2]) % 1440


def weekly_days(deps, coverage, route_per_month):
    """Which weekdays a tracked flight runs, from 2+ weeks of daily flight history.

    Consistent sightings (each seen weekday caught in most weeks) = a real weekly pattern, so the
    weekdays never seen are days it doesn't fly (e.g. Atlanta-Marrakesh Mon/Wed/Fri).
    Spotty sightings (weak tracking where it departs/lands) can't show the pattern: assume daily if the
    government data says the route is ~daily (international only: US tracking is near-complete, so a
    spotty US flight really is irregular), else the days seen. Under 4 spotty sightings: a one-off."""
    by_day = {x.date(): x.isoweekday() for x in deps}
    seen = sorted(set(by_day.values()))
    weeks = max(1.0, coverage / 7)
    capture = len(by_day) / (len(seen) * weeks)
    if capture >= 0.6 and len(by_day) >= 2:
        return seen
    if len(by_day) < 4:
        return None
    return list(range(1, 8)) if route_per_month >= 26 else seen


def build_opensky(con, airports, covered):
    """Patterns from flight-tracking observations: OpenSky (if set up) and adsb.lol flight history."""
    osky = pd.read_sql("SELECT flight_no, origin, dest, first_seen, last_seen, 'opensky' AS src FROM opensky_obs", con)
    live = pd.read_sql("SELECT flight_no, origin, dest, dep_ts AS first_seen, arr_ts AS last_seen, 'live' AS src "
                       "FROM live_obs WHERE arr_ts IS NOT NULL", con)
    df = pd.concat([x for x in (osky, live) if not x.empty]) if not (osky.empty and live.empty) else osky
    if df.empty:
        return []
    per_month = {(r[0], r[1]): r[2] for r in con.execute("SELECT origin, dest, departures_month FROM routes")}
    # days of daily flight history we have; with 2+ weeks every weekday has been seen at least twice
    coverage, cov_end = con.execute("SELECT count(DISTINCT obs_date), max(obs_date) FROM live_obs "
                                    "WHERE kind='history'").fetchone()
    cutoff = df["first_seen"].max() - WINDOW_DAYS * 86400
    df = df[df["first_seen"] >= cutoff]
    out = []
    for (fn, o, d), g in df.groupby(["flight_no", "origin", "dest"]):
        if (fn, o, d) in covered or o not in airports or d not in airports:
            continue
        if int(fn[2:]) >= 9800:
            continue  # DL98xx/99xx: extra sections, delayed-flight renumbers, ferries (not scheduled)
        if (o, d) not in per_month and g["first_seen"].map(lambda t: t // 86400).nunique() < 2:
            continue  # route unknown to T-100 and seen only once: likely a charter or diversion
        tz_o, tz_d = ZoneInfo(airports[o]["timezone"]), ZoneInfo(airports[d]["timezone"])
        deps = [datetime.fromtimestamp(t, timezone.utc).astimezone(tz_o) for t in g["first_seen"]]
        arrs = [datetime.fromtimestamp(t, timezone.utc).astimezone(tz_d) for t in g["last_seen"]]
        if coverage >= 14 and (date.fromisoformat(cov_end) - max(deps).date()).days > 8:
            continue  # not seen in the last week of good tracking: no longer flying (e.g. holiday extras)
        # usual time from the latest sightings, so a schedule change shows up within a week
        recent = sorted(range(len(deps)), key=lambda i: deps[i])[-7:]
        dep_min, arr_min = circ_median([deps[i] for i in recent]), circ_median([arrs[i] for i in recent])
        # file each sighting under the day its usual departure is on: a 11:55 PM flight that left at
        # 12:20 AM still belongs to the previous day
        deps = [x - timedelta(minutes=wrap(x.hour * 60 + x.minute - dep_min)) for x in deps]
        dep_min = int(round(dep_min / 5) * 5) % 1440
        arr_min = int(round(arr_min / 5) * 5) % 1440
        block = int(sorted((g["last_seen"] - g["first_seen"]) / 60)[len(g) // 2])
        # A route Delta flies ~daily (per T-100) is assumed daily even if we've only seen it once
        seen_days = len({x.date() for x in deps})
        if coverage >= 14:
            intl = airports[o]["country"] != airports[d]["country"]
            days = weekly_days(deps, coverage, per_month.get((o, d), 0) if intl else 0)
            if not days:
                continue
        elif per_month.get((o, d), 0) >= 26:
            days = list(range(1, 8))
        else:
            days = sorted({x.isoweekday() for x in deps})
        seen_days = len({x.date() for x in deps})
        conf = round(min(0.8, 0.3 + 0.1 * seen_days), 2)
        a, b = airports[o], airports[d]
        out.append((fn, o, d, f"{dep_min // 60:02d}:{dep_min % 60:02d}",
                    f"{arr_min // 60:02d}:{arr_min % 60:02d}", block, "".join(map(str, days)), "DL",
                    min(deps).strftime("%Y-%m-%d"), max(deps).strftime("%Y-%m-%d"),
                    "+".join(sorted(set(g["src"]))), conf,
                    round(haversine_mi(a["lat"], a["lon"], b["lat"], b["lon"]))))
    return out


def build_manual(airports):
    if not MANUAL_CSV.exists():
        MANUAL_CSV.write_text(MANUAL_HEADER)
        return []
    df = pd.read_csv(MANUAL_CSV, dtype=str, keep_default_na=False, comment="#")
    out = []
    today = datetime.now().strftime("%Y-%m-%d")
    for r in df.itertuples():
        o, d = r.origin.upper(), r.dest.upper()
        if o not in airports or d not in airports:
            print(f"manual: unknown airport in {r}")
            continue
        a, b = airports[o], airports[d]
        block = int(r.block_minutes) if r.block_minutes else None
        if block is None:  # derive from local times + time zones
            base = datetime(2026, 1, 5)
            dep = datetime.combine(base, datetime.strptime(r.dep_local, "%H:%M").time(), ZoneInfo(a["timezone"]))
            arr = datetime.combine(base, datetime.strptime(r.arr_local, "%H:%M").time(), ZoneInfo(b["timezone"]))
            block = int((arr - dep).total_seconds() // 60) % 1440
        fn = r.flight_no.upper().replace(" ", "")
        if not fn.startswith("DL"):
            fn = "DL" + fn
        out.append((fn, o, d, r.dep_local, r.arr_local, block, r.days_of_week or "1234567",
                    r.operator or "DL", today, today, "manual", 1.0,
                    round(haversine_mi(a["lat"], a["lon"], b["lat"], b["lon"]))))
    return out


def build_routes(con):
    t = pd.read_sql("SELECT * FROM t100", con)
    known = {r[0] for r in con.execute("SELECT iata FROM airports")}
    t = t[t["origin"].isin(known) & t["dest"].isin(known)]  # drops retired codes (e.g. PBI -> DJT)
    con.execute("DROP TABLE IF EXISTS routes")
    con.executescript(SCHEMA)
    if t.empty:
        return 0
    t["period"] = t["year"].astype(str) + "-" + t["month"].astype(int).map("{:02d}".format)
    ac = dict(con.execute("SELECT code, name FROM aircraft_types").fetchall())
    # Routes flown in the last 3 months of the data, at least weekly; plus seasonal routes
    # flown within a month of today's date last year (e.g. winter ski / beach routes).
    recent = sorted(t["period"].unique())[-3:]
    today = datetime.now()
    season = set()
    for k in (-1, 0, 1):
        m = (today.month - 1 + k) % 12 + 1
        y = today.year - 1 + ((today.month - 1 + k) // 12)
        season.add(f"{y}-{m:02d}")
    season_start = min(season)
    rows, off = [], set()
    for (o, d), g in t.groupby(["origin", "dest"]):
        # keep months with real scheduled service only: strays are diversions or charters (scheduled = 0),
        # and must not make a route look summer-only or hide a winter route
        per = g.groupby("period")[["departures_performed", "departures_scheduled"]].sum().min(axis=1)
        g = g[g["period"].isin(per[per >= 4].index)]
        if g.empty:
            continue
        last = g["period"].max()
        in_season = g["period"].isin(season).any()
        if last in recent and not in_season and (g["period"] < season_start).any():
            off.add((o, d))  # flew before this time last year but not at this time of year: summer-only
            continue
        if last in recent:
            seasonal = 0
        elif in_season:
            seasonal = 1
            last = g.loc[g["period"].isin(season), "period"].max()
        else:
            continue
        lg = g[g["period"] == last]
        deps = lg["departures_performed"].sum()
        ramp = lg["ramp_minutes"].sum() / deps if deps else None
        by_ac = lg.groupby("aircraft_type")["departures_performed"].sum().sort_values(ascending=False)
        aircraft = ", ".join(ac.get(c, c) for c in by_ac.index[:3])
        rows.append((o, d, float(deps), last, float(lg["distance"].iloc[0]),
                     None if ramp is None else round(ramp), aircraft, ",".join(sorted(set(lg["carrier"]))), seasonal))
    # New routes Delta announced after the T-100 data ends (announced_routes.csv)
    have = {(r[0], r[1]) for r in rows}
    coords = {r[0]: (r[1], r[2]) for r in con.execute("SELECT iata, lat, lon FROM airports")}
    if ANNOUNCED_CSV.exists():
        ann = pd.read_csv(ANNOUNCED_CSV, comment="#", dtype=str, keep_default_na=False)
        for r in ann.itertuples():
            if (r.origin, r.dest) in have or r.origin not in coords or r.dest not in coords:
                continue
            (la, lo), (lb, lob) = coords[r.origin], coords[r.dest]
            rows.append((r.origin, r.dest, round(float(r.per_week) * 30 / 7, 1), f"since {r.since}",
                         round(haversine_mi(la, lo, lb, lob)), float(r.block_minutes) if r.block_minutes else None,
                         r.aircraft, "DL", 0))
    # An airport Delta flies to but with too few recorded departures: it does fly back, so mirror the
    # inbound route (time not known) rather than leave the airport without any way out.
    outbound = {r[0] for r in rows} | {r[0] for r in con.execute("SELECT DISTINCT origin FROM bts_obs")}
    rows += [(r[1], r[0], *r[2:5], None, *r[6:]) for r in rows if r[1] not in outbound]
    con.executemany("INSERT INTO routes VALUES (?,?,?,?,?,?,?,?,?)", rows)
    build_routes.off_season = off
    return len(rows)


def merge_tracked(con, bts, hist):
    """Mainline Delta flights are tracked almost completely in the US, and the government schedule is
    ~3 months old. On well-tracked routes, use what Delta actually flew recently instead of it.
    Regional flights (Endeavor, SkyWest, Republic) fly under their own callsigns: they stay on BTS."""
    coverage = con.execute("SELECT count(DISTINCT obs_date) FROM live_obs WHERE kind='history'").fetchone()[0]
    bts_routes = {(r[1], r[2]) for r in bts}
    if coverage < 14:  # not enough tracking yet: tracked flights only where BTS has nothing
        return bts, [h for h in hist if (h[1], h[2]) not in bts_routes], "tracking: <14 days, BTS kept"
    route_days = {(r[0], r[1]): r[2] for r in con.execute(
        "SELECT origin, dest, count(DISTINCT obs_date) FROM live_obs WHERE kind='history' GROUP BY 1, 2")}
    seen_airports = {a for rt in route_days for a in rt}
    mainline = {(r[1], r[2]) for r in bts if r[7] == "DL"}
    replace = {rt for rt in mainline if route_days.get(rt, 0) >= 7}
    # mainline route not flown at all in 2+ weeks, between airports we do see: suspended for now
    gone = {rt for rt in mainline if rt not in route_days and rt[0] in seen_airports and rt[1] in seen_airports}
    kept = [r for r in bts if not (r[7] == "DL" and (r[1], r[2]) in replace | gone)]
    covered = {(r[0], r[1], r[2]) for r in kept}
    regional_routes = {(r[1], r[2]) for r in kept}
    add = [h for h in hist if (h[1], h[2]) in replace or
           ((h[1], h[2]) not in mainline and (h[0], h[1], h[2]) not in covered and
            ((h[1], h[2]) not in regional_routes or (h[1], h[2]) in route_days))]
    return kept, add, (f"tracking replaces BTS schedule on {len(replace)} mainline routes; "
                       f"{len(gone)} mainline routes not flown lately; BTS patterns {len(bts)} -> {len(kept)}")


def run():
    con = connect()
    airports = {r["iata"]: dict(r) for r in con.execute("SELECT * FROM airports")}
    bts, _ = build_bts(con)
    nroutes = build_routes(con)  # tracking patterns use T-100 frequencies
    hist = build_opensky(con, airports, set())
    bts, hist, note = merge_tracked(con, bts, hist)
    print(note)
    osky = hist
    manual = build_manual(airports)

    con.execute("DELETE FROM flights")
    con.executemany(
        "INSERT INTO flights (flight_no, origin, dest, dep_local, arr_local, block_minutes, days_of_week,"
        " operator, first_seen, last_seen, source, confidence, distance) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        bts + osky + manual)
    off = build_routes.off_season
    # T-100 here covers Delta and Endeavor only, so it says nothing about SkyWest/Republic flights
    con.executemany("DELETE FROM flights WHERE origin=? AND dest=? AND source='bts' "
                    "AND operator IN ('DL','9E')", list(off))
    print(f"Off-season (summer-only) routes hidden: {len(off)}")
    con.commit()
    set_meta(con, "built_at", datetime.now().isoformat(timespec="minutes"))
    print(f"Patterns: bts={len(bts)} opensky={len(osky)} manual={len(manual)}; T-100 routes={nroutes}")


if __name__ == "__main__":
    run()
