"""OpenSky Network ingest: Delta mainline (DAL callsign) departures/arrivals at hubs.

Needs a free OpenSky account. Create an API client at
https://opensky-network.org/my-opensky/account and either:
  * export OPENSKY_CLIENT_ID=... OPENSKY_CLIENT_SECRET=...
  * or save the downloaded credentials.json as data/opensky_credentials.json

Run once a day (it pulls the previous N days, default 2). Observations accumulate in
opensky_obs; build_schedule.py turns them into schedule patterns.
Personal, non-commercial use only (OpenSky terms).
"""
import argparse
import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import DATA_DIR, connect, set_meta  # noqa: E402

API = "https://opensky-network.org/api"
TOKEN_URL = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token"
HUBS = ["ATL", "DTW", "MSP", "SLC", "JFK", "LGA", "BOS", "LAX", "SEA"]


def credentials():
    cid, sec = os.environ.get("OPENSKY_CLIENT_ID"), os.environ.get("OPENSKY_CLIENT_SECRET")
    f = DATA_DIR / "opensky_credentials.json"
    if not (cid and sec) and f.exists():
        j = json.loads(f.read_text())
        cid, sec = j.get("clientId") or j.get("client_id"), j.get("clientSecret") or j.get("client_secret")
    return cid, sec


def token(cid, sec):
    r = requests.post(TOKEN_URL, data={"grant_type": "client_credentials",
                                       "client_id": cid, "client_secret": sec}, timeout=30)
    r.raise_for_status()
    return r.json()["access_token"]


def run(days=2):
    cid, sec = credentials()
    if not (cid and sec):
        print("OpenSky: no credentials (set OPENSKY_CLIENT_ID/OPENSKY_CLIENT_SECRET or "
              "data/opensky_credentials.json). Skipping.")
        return 0
    con = connect()
    icao_to_iata = {r["icao"]: r["iata"] for r in con.execute(
        "SELECT icao, iata FROM airports WHERE icao IS NOT NULL AND icao != ''")}
    iata_to_icao = {v: k for k, v in icao_to_iata.items()}
    hdr = {"Authorization": f"Bearer {token(cid, sec)}"}

    end_day = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
    n = 0
    for d in range(days, 0, -1):
        begin = int((end_day - timedelta(days=d)).timestamp())
        end = begin + 86400
        for hub in HUBS:
            for kind in ("departure", "arrival"):
                url = f"{API}/flights/{kind}"
                r = requests.get(url, params={"airport": iata_to_icao.get(hub, "K" + hub),
                                              "begin": begin, "end": end}, headers=hdr, timeout=120)
                if r.status_code == 404:
                    continue
                if r.status_code == 429:
                    print("OpenSky rate limit hit; stopping for today")
                    con.commit()
                    return n
                r.raise_for_status()
                for f in r.json():
                    cs = (f.get("callsign") or "").strip()
                    if not cs.startswith("DAL") or not cs[3:].isdigit():
                        continue
                    o = icao_to_iata.get(f.get("estDepartureAirport") or "")
                    de = icao_to_iata.get(f.get("estArrivalAirport") or "")
                    if not o or not de or o == de:
                        continue
                    con.execute("INSERT OR IGNORE INTO opensky_obs VALUES (?,?,?,?,?,?,?)",
                                (f["icao24"], cs, "DL" + str(int(cs[3:])), o, de,
                                 f["firstSeen"], f["lastSeen"]))
                    n += 1
                time.sleep(1)
    con.commit()
    set_meta(con, "opensky_last_run", datetime.now(timezone.utc).isoformat(timespec="minutes"))
    print(f"OpenSky: stored {n} DAL observations")
    return n


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=2)
    run(ap.parse_args().days)
