"""Export everything the website needs into one JSON file (web/data.json).

The site is static: the browser loads this file and computes routes itself (web/engine.js).
"""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import ROOT, connect  # noqa: E402

OUT = ROOT / "web" / "data.json"


def run(out: Path = OUT):
    con = connect()
    meta = {r["key"]: r["value"] for r in con.execute("SELECT * FROM meta")}

    perf = {}
    for r in con.execute(
            "SELECT flight_no, origin, dest, sum(flights) n, sum(ontime_pct*flights)/sum(flights) ot "
            "FROM performance WHERE ontime_pct IS NOT NULL GROUP BY 1,2,3"):
        perf[(r["flight_no"], r["origin"], r["dest"])] = round(r["ot"]) if r["ot"] is not None else None

    patterns = []
    for p in con.execute("SELECT * FROM flights"):
        h, m = map(int, p["dep_local"].split(":"))
        patterns.append([p["flight_no"], p["origin"], p["dest"], h * 60 + m, p["block_minutes"],
                         p["days_of_week"], p["operator"], p["source"],
                         perf.get((p["flight_no"], p["origin"], p["dest"]))])

    routes = [[r["origin"], r["dest"], r["departures_month"], r["period"], r["distance"], r["ramp_minutes"],
               r["aircraft"], r["carriers"], r["seasonal"]] for r in con.execute("SELECT * FROM routes")]

    latest = con.execute("SELECT max(month) m FROM performance").fetchone()["m"]
    route_month = {f"{r['origin']}-{r['dest']}": r["n"] for r in con.execute(
        "SELECT origin, dest, sum(flights) n FROM performance WHERE month=? GROUP BY 1,2", (latest,))}

    # months of the year each route flew in the last 12 months of T-100 data (for seasonal routes)
    last = con.execute("SELECT max(year*100+month) m FROM t100").fetchone()["m"] or 0
    cutoff = last - 100
    route_months = {}
    for r in con.execute("SELECT origin, dest, month FROM t100 WHERE year*100+month > ? GROUP BY origin, dest, "
                         "year, month HAVING min(sum(departures_performed), sum(departures_scheduled)) >= 4", (cutoff,)):
        route_months.setdefault(f"{r['origin']}-{r['dest']}", set()).add(r["month"])
    have = {f"{r[0]}-{r[1]}" for r in routes}
    route_months = {k: "".join(f"{m:x}" for m in sorted(v)) for k, v in route_months.items() if k in have and len(v) < 12}

    served = {p[1] for p in patterns} | {p[2] for p in patterns} | {r[0] for r in routes} | {r[1] for r in routes}
    airports = {r["iata"]: [r["name"], r["city"], r["country"], r["country_name"], round(r["lat"], 4),
                            round(r["lon"], 4), r["timezone"], r["region"] or ""]
                for r in con.execute("SELECT * FROM airports") if r["iata"] in served}

    live_count = con.execute("SELECT count(*) c FROM live_obs").fetchone()["c"]
    data = {
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="minutes"),
        "meta": {"bts_window": meta.get("bts_window"), "t100_last_month": meta.get("t100_last_month"),
                 "live_observations": live_count,
                 "history_days": con.execute("SELECT count(DISTINCT obs_date) c FROM live_obs WHERE kind='history'").fetchone()["c"]},
        "airports": airports, "patterns": patterns, "routes": routes, "route_month": route_month,
        "route_months": route_months,
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, separators=(",", ":")))
    print(f"Wrote {out} ({out.stat().st_size // 1024} KB): {len(patterns)} patterns, {len(routes)} routes, "
          f"{len(airports)} airports")
    con.close()


if __name__ == "__main__":
    run(Path(sys.argv[1]) if len(sys.argv) > 1 else OUT)
