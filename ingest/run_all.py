"""Weekly data job: airports, BTS domestic, T-100, OpenSky, then build schedule patterns.

Usage: python ingest/run_all.py [--skip-airports] [--skip-t100] [--bts-months 2]
OpenSky alone (daily): python ingest/opensky.py && python ingest/build_schedule.py
Writes web/data.json for the website.
"""
import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from ingest import airports, bts, build_schedule, export_static, opensky, t100  # noqa: E402

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-airports", action="store_true")
    ap.add_argument("--skip-t100", action="store_true")
    ap.add_argument("--bts-months", type=int, default=2)
    a = ap.parse_args()
    if not a.skip_airports:
        airports.run()
    bts.run(a.bts_months)
    if not a.skip_t100:
        t100.run()
    opensky.run()
    build_schedule.run()
    export_static.run()
