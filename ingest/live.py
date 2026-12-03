"""Live collector: learns international Delta flight times by watching real planes.

No account needed. Every few minutes it asks adsb.lol (free, community flight tracking)
which aircraft are near each US airport Delta flies abroad from. A Delta plane (callsign DALnnn)
climbing out or descending in is matched to its route using the community route list from
vradarserver/standing-data (e.g. DAL633 = KATL-SEQM = Atlanta-Quito), and the takeoff or
landing time is recorded in live_obs. build_schedule.py turns those into schedule patterns.

Only international routes are recorded; US domestic times already come from BTS.
"""
import csv
import io
import math
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import RAW_DIR, connect, fetched_age_days, mark_fetched, set_meta  # noqa: E402

POINT_URL = "https://api.adsb.lol/v2/point/{lat}/{lon}/{nm}"
ROUTES_URL = "https://raw.githubusercontent.com/vradarserver/standing-data/main/routes/schema-01/D/DAL-all.csv"
ROUTES_FILE = RAW_DIR / "dal_routes.csv"
RADIUS_NM = 80        # wide circle = longer climb/descent window to catch each flight
MAX_ALT_FT = 20000
TAXI_OUT_MIN = 15   # gate departure is roughly takeoff minus taxi time
TAXI_IN_MIN = 8
UA = {"User-Agent": "flight-router (personal, non-commercial)"}


def dist_nm(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * 3440.1 * math.asin(math.sqrt(a))


class Collector:
    def __init__(self):
        self.routes = {}      # "DAL633" -> ("ATL", "UIO")
        self.gateways = []    # US airports with Delta international routes
        self.block = {}       # (origin, dest) -> block minutes (T-100)
        self.loaded_at = 0

    def refresh(self):
        """Reload route list (weekly) and the airports to watch."""
        if fetched_age_days(ROUTES_FILE) > 7:
            r = requests.get(ROUTES_URL, headers=UA, timeout=60)
            r.raise_for_status()
            RAW_DIR.mkdir(parents=True, exist_ok=True)
            ROUTES_FILE.write_bytes(r.content)
            mark_fetched(ROUTES_FILE)
        con = connect()
        ap = {r["icao"]: dict(r) for r in con.execute("SELECT * FROM airports WHERE icao != ''")}
        intl = {(r["origin"], r["dest"]): r for r in con.execute(
            "SELECT r.* FROM routes r JOIN airports a ON a.iata=r.origin JOIN airports b ON b.iata=r.dest "
            "WHERE a.country != b.country")}
        self.block = {k: v["ramp_minutes"] for k, v in intl.items()}
        self.routes = {}
        text = ROUTES_FILE.read_text(encoding="utf-8-sig")
        for row in csv.DictReader(io.StringIO(text)):
            codes = row["AirportCodes"].split("-")
            if len(codes) != 2 or codes[0] not in ap or codes[1] not in ap:
                continue  # skip multi-leg / unknown
            o, d = ap[codes[0]]["iata"], ap[codes[1]]["iata"]
            if (o, d) in intl:  # only international routes Delta still flies (T-100)
                self.routes[row["Callsign"]] = (o, d)
        us = {a["iata"]: a for a in ap.values() if a["country"] == "US"}
        gws = {o for o, d in intl if o in us} | {d for o, d in intl if d in us}
        self.gateways = [us[g] for g in sorted(gws)]
        self.loaded_at = time.time()
        con.close()
        return len(self.routes), len(self.gateways)

    def poll(self):
        """One sweep over all gateway airports. Returns number of new observations."""
        if time.time() - self.loaded_at > 86400 or not self.gateways:
            self.refresh()
        con = connect()
        new = 0
        now = time.time()
        for g in self.gateways:
            try:
                r = requests.get(POINT_URL.format(lat=g["lat"], lon=g["lon"], nm=RADIUS_NM), headers=UA, timeout=30)
                r.raise_for_status()
                planes = r.json().get("ac", [])
            except Exception as e:
                print(f"live: {g['iata']} failed: {e}")
                time.sleep(15)  # back off (e.g. rate limit)
                continue
            for p in planes:
                cs = (p.get("flight") or "").strip()
                route = self.routes.get(cs)
                alt = p.get("alt_baro")
                if not route or not isinstance(alt, (int, float)) or "lat" not in p:
                    continue
                if dist_nm(g["lat"], g["lon"], p["lat"], p["lon"]) > RADIUS_NM or alt > MAX_ALT_FT:
                    continue
                rate = p.get("baro_rate") or p.get("geom_rate") or 0
                o, d = route
                block = self.block.get((o, d)) or 0
                if o == g["iata"] and rate > 300:          # climbing out: departure
                    takeoff = now - (alt / 1800) * 60        # average climb ~1800 ft/min
                    dep = takeoff - TAXI_OUT_MIN * 60
                    arr = dep + block * 60 if block else None
                    kind = "dep"
                elif d == g["iata"] and rate < -300:       # descending in: arrival
                    landing = now + (alt / 1500) * 60        # average descent ~1500 ft/min
                    arr = landing + TAXI_IN_MIN * 60
                    dep = arr - block * 60 if block else None
                    kind = "arr"
                else:
                    continue
                if dep is None:
                    continue
                obs_date = datetime.fromtimestamp(dep, timezone.utc).strftime("%Y-%m-%d")
                cur = con.execute("INSERT OR IGNORE INTO live_obs VALUES (?,?,?,?,?,?,?,?)",
                                  (cs, "DL" + str(int(cs[3:])), o, d, obs_date, int(dep),
                                   int(arr) if arr else None, kind))
                new += cur.rowcount
            time.sleep(4)  # be gentle with the free service
        con.commit()
        set_meta(con, "live_last_poll", datetime.now().isoformat(timespec="minutes"))
        con.close()
        return new


if __name__ == "__main__":
    c = Collector()
    print("routes, gateways:", c.refresh())
    print("new observations:", c.poll())
