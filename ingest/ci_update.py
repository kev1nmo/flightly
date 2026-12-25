"""Scheduled job run by GitHub Actions (.github/workflows/update.yml).

1. Rebuild the database from public data (downloads only what's new; raw files are cached).
2. Restore observed flights kept on the `data` branch, add any new days of adsb.lol flight history.
3. Save observed flights back, rebuild schedules, export site/data.json.
"""
import argparse
import csv
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import connect  # noqa: E402
from ingest import airports, bts, build_schedule, export_static, history, opensky, t100  # noqa: E402

KEEP_DAYS = 45
STALE_DAYS = 60  # BTS unreachable this long: still publish, then fail the run so someone looks
TABLES = {
    "live_obs.csv": ("live_obs", ["callsign", "flight_no", "origin", "dest", "obs_date", "dep_ts", "arr_ts", "kind"]),
    "partial.csv": ("history_partial", ["hex", "callsign", "origin", "dep_ts"]),
}


def load_table(table, cols, path):
    if not path.exists():
        return 0
    con = connect()
    try:
        with open(path) as f:
            rows = [tuple(r[c] or None for c in cols) for r in csv.DictReader(f)]
        con.executemany(f"INSERT OR IGNORE INTO {table} VALUES ({','.join('?' * len(cols))})", rows)
        con.commit()
        return len(rows)
    finally:
        con.close()


def save_table(table, cols, path):
    con = connect()
    try:
        where = f" WHERE dep_ts >= {int(time.time()) - KEEP_DAYS * 86400}" if table == "live_obs" else ""
        rows = con.execute(f"SELECT {','.join(cols)} FROM {table}{where}").fetchall()
    finally:
        con.close()
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(cols)
        w.writerows([tuple(r) for r in rows])
    return len(rows)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--state", default="state", help="folder with saved observations (data branch)")
    ap.add_argument("--out", default="site/data.json")
    a = ap.parse_args()
    state = Path(a.state)

    airports.run()
    bts_age = max(bts.run(2), t100.run())
    for name, (table, cols) in TABLES.items():
        print(f"restored {name}:", load_table(table, cols, state / name))
    from app.db import get_meta, set_meta
    last_file = state / "history_last_day.txt"
    con = connect()
    if last_file.exists():  # continue after the last archive day we processed
        set_meta(con, "history_last_day", last_file.read_text().strip())
    con.close()
    try:
        opensky.run(days=2)
    except Exception as e:
        print("opensky skipped:", e)
    try:
        history.run(token=os.environ.get("GITHUB_TOKEN"))
    except Exception as e:  # never block the site update; the day is retried next run
        print("history skipped:", e)
    con = connect()
    last = get_meta(con, "history_last_day")
    con.close()
    if last:
        last_file.write_text(last + "\n")
    for name, (table, cols) in TABLES.items():
        print(f"saved {name}:", save_table(table, cols, state / name))

    build_schedule.run()
    export_static.run(Path(a.out))

    print(f"last successful BTS check: {bts_age:.0f} days ago")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            f.write(f"bts_stale={'true' if bts_age > STALE_DAYS else 'false'}\n")
