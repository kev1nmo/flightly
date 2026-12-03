"""Hourly job run by GitHub Actions (.github/workflows/update.yml).

1. Rebuild the database from public data (downloads only what's new; raw files are cached).
2. Restore live observations kept on the `data` branch, watch live Delta flights for N minutes.
3. Save live observations back, rebuild schedules, export site/data.json.
"""
import argparse
import csv
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import connect  # noqa: E402
from ingest import airports, bts, build_schedule, export_static, live, opensky, t100  # noqa: E402

COLS = ["callsign", "flight_no", "origin", "dest", "obs_date", "dep_ts", "arr_ts", "kind"]
KEEP_DAYS = 45


def load_live(path):
    if not path.exists():
        return 0
    con = connect()
    with open(path) as f:
        rows = [tuple(r[c] or None for c in COLS) for r in csv.DictReader(f)]
    con.executemany("INSERT OR IGNORE INTO live_obs VALUES (?,?,?,?,?,?,?,?)", rows)
    con.commit()
    return len(rows)


def save_live(path):
    con = connect()
    cutoff = int(time.time()) - KEEP_DAYS * 86400
    rows = con.execute("SELECT * FROM live_obs WHERE dep_ts >= ? ORDER BY dep_ts", (cutoff,)).fetchall()
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(COLS)
        w.writerows([tuple(r) for r in rows])
    return len(rows)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", default="state/live_obs.csv")
    ap.add_argument("--out", default="site/data.json")
    ap.add_argument("--live-minutes", type=float, default=20)
    a = ap.parse_args()
    state = Path(a.state)

    airports.run()
    bts.run(2)
    t100.run()
    print("live observations restored:", load_live(state))
    try:
        opensky.run(days=2)
    except Exception as e:
        print("opensky skipped:", e)
    build_schedule.run()   # routes table needed by the live collector

    c = live.Collector()
    print("live: routes, gateways =", c.refresh())
    end = time.time() + a.live_minutes * 60
    while time.time() < end - 150:   # each sweep takes ~2 min
        t0 = time.time()
        print(f"live sweep: {c.poll()} new")
        time.sleep(max(0, 240 - (time.time() - t0)))
    print("live observations saved:", save_live(state))

    build_schedule.run()
    export_static.run(Path(a.out))
