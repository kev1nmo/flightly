"""Daily flight history: every Delta flight seen by adsb.lol yesterday, from its public daily archive.

adsb.lol publishes one archive per day (github.com/adsblol/globe_history_<year>, CC0 license):
one gzipped JSON "trace" per aircraft with every position, altitude and callsign that day.
We stream it (no full download to disk), keep US-registered aircraft that flew a DALnnn callsign,
cut each trace into flights, and find where each flight took off and landed. That gives real
departure/arrival times for every Delta route with tracking coverage, including routes launched
after the government data ends (e.g. Atlanta-Riyadh).

Flights crossing midnight UTC are split across two daily files; the first half is kept in
history_partial and joined with the second half the next day.
"""
import csv
import gzip
import io
import json
import math
import os
import sys
import tarfile
import time
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import RAW_DIR, connect, get_meta, set_meta  # noqa: E402

GH = "https://api.github.com/repos/adsblol/globe_history_{year}/releases"
UA = {"User-Agent": "flight-router (personal, non-commercial; github.com/kev1nmo/flight-router)"}
TAXI_OUT_MIN, TAXI_IN_MIN = 15, 8
LOW_FT = 4000            # a trace that starts/ends below this is at (or near) an airport
MIN_ROUTE_NM = 100


def dist_nm(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    return 2 * 3440.1 * math.asin(math.sqrt(a))


class Airports:
    """Nearest large/medium airport with scheduled service, via a coarse grid."""

    def __init__(self):
        self.grid, self.pos = {}, {}
        with open(RAW_DIR / "airports.csv", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                if len(r["iata_code"]) == 3 and r["scheduled_service"] == "yes" and \
                        r["type"] in ("large_airport", "medium_airport"):
                    lat, lon = float(r["latitude_deg"]), float(r["longitude_deg"])
                    self.grid.setdefault((int(lat), int(lon)), []).append((r["iata_code"], lat, lon))
                    self.pos[r["iata_code"]] = (lat, lon)

    def nearest(self, lat, lon, within_nm=15):
        best = None
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                for iata, a, b in self.grid.get((int(lat) + dy, int(lon) + dx), ()):
                    d = dist_nm(lat, lon, a, b)
                    if d <= within_nm and (best is None or d < best[1]):
                        best = (iata, d)
        return best[0] if best else None


def release_assets(day: date, token=None):
    """Download URLs (in order) of the 'prod' archive for `day`, or None if not published yet."""
    hdr = dict(UA)
    if token:
        hdr["Authorization"] = f"Bearer {token}"
    tag = f"v{day:%Y.%m.%d}-planes-readsb-prod-0"
    r = requests.get(f"{GH.format(year=day.year)}/tags/{tag}", headers=hdr, timeout=60)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    assets = sorted(r.json()["assets"], key=lambda a: a["name"])
    return [a["browser_download_url"] for a in assets if ".tar" in a["name"]]


class Concat(io.RawIOBase):
    """Read several HTTP downloads back to back as one stream (the archive is split in parts)."""

    def __init__(self, urls):
        self.urls, self.resp, self.it = list(urls), None, None

    def readable(self):
        return True

    def readinto(self, b):
        while True:
            if self.it is None:
                if not self.urls:
                    return 0
                self.resp = requests.get(self.urls.pop(0), headers=UA, stream=True, timeout=120)
                self.resp.raise_for_status()
                self.it = self.resp.raw
            n = self.it.readinto(b)
            if n:
                return n
            self.it = None


def alt_ft(a):
    return 0 if a == "ground" else (a if isinstance(a, (int, float)) else None)


def legs_of(trace, base):
    """Split one aircraft's day into flights: [(callsign, points)], points = (t, lat, lon, alt)."""
    legs, cur, cs_counts, prev = [], [], Counter(), None
    for p in trace:
        t, lat, lon, alt, flags = base + p[0], p[1], p[2], alt_ft(p[3]), p[6]
        det = p[8] if len(p) > 8 and isinstance(p[8], dict) else None
        cs = (det.get("flight") or "").strip() if det else ""
        new_leg = bool(flags & 2)
        if prev and not new_leg:
            gap = t - prev[0]
            low = (alt is not None and alt < 10000) or (prev[3] is not None and prev[3] < 10000)
            if gap > 45 * 60 and low:              # long gap near the ground = a separate flight
                new_leg = True
        if cs and cs_counts and cs not in cs_counts and sum(cs_counts.values()) > 3:
            new_leg = True                         # callsign changed
        if new_leg and cur:
            legs.append((cs_counts.most_common(1)[0][0] if cs_counts else "", cur))
            cur, cs_counts = [], Counter()
        if cs:
            cs_counts[cs] += 1
        if alt is not None:
            cur.append((t, lat, lon, alt))
        prev = (t, lat, lon, alt)
    if cur:
        legs.append((cs_counts.most_common(1)[0][0] if cs_counts else "", cur))
    return legs


def endpoints(pts, aps):
    """Origin/dest airport and estimated gate times for a flight's points (None where unknown)."""
    airborne = [p for p in pts if p[3] > 200]
    if not airborne:
        return None
    f, l = pts[0], pts[-1]
    origin = aps.nearest(f[1], f[2]) if f[3] < LOW_FT else None
    dest = aps.nearest(l[1], l[2]) if l[3] < LOW_FT else None
    a0, a1 = airborne[0], airborne[-1]
    dep = a0[0] - (a0[3] / 1800) * 60 - TAXI_OUT_MIN * 60
    arr = a1[0] + (a1[3] / 1500) * 60 + TAXI_IN_MIN * 60
    return origin, dest, dep, arr


def process_day(day: date, token=None, limit_files=None):
    urls = release_assets(day, token)
    if not urls:
        print(f"history: no archive for {day} yet")
        return None
    aps = Airports()
    con = connect()
    partial = {(r[0], r[1]): (r[2], r[3]) for r in con.execute("SELECT * FROM history_partial")}
    day_start = datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp()
    new_partial, found, scanned, t0 = {}, 0, 0, time.time()

    with tarfile.open(fileobj=io.BufferedReader(Concat(urls), 1 << 20), mode="r|") as tar:
        for m in tar:
            name = os.path.basename(m.name)
            if not name.startswith("trace_full_a"):     # US-registered aircraft only
                continue
            raw = tar.extractfile(m).read()
            scanned += 1
            try:
                data = gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw
            except OSError:
                continue
            if b'"DAL' not in data:
                continue
            j = json.loads(data)
            hexid = j.get("icao")
            for cs, pts in legs_of(j["trace"], j["timestamp"]):
                if not cs.startswith("DAL") or not cs[3:].isdigit() or len(pts) < 5:
                    continue
                ep = endpoints(pts, aps)
                if not ep:
                    continue
                origin, dest, dep, arr = ep
                if origin and not dest and pts[-1][0] > day_start + 86400 - 3600:
                    new_partial[(hexid, cs)] = (origin, int(dep))        # continues tomorrow
                    continue
                if dest and not origin and pts[0][0] < day_start + 3600 and (hexid, cs) in partial:
                    origin, dep = partial[(hexid, cs)]                   # second half of last night's flight
                if not origin or not dest or origin == dest:
                    continue
                if dist_nm(*aps.pos[origin], *aps.pos[dest]) < MIN_ROUTE_NM:
                    continue
                obs_date = datetime.fromtimestamp(dep, timezone.utc).strftime("%Y-%m-%d")
                found += con.execute("INSERT OR IGNORE INTO live_obs VALUES (?,?,?,?,?,?,?,?)",
                                     (cs, "DL" + str(int(cs[3:])), origin, dest, obs_date, int(dep), int(arr),
                                      "history")).rowcount
            if limit_files and scanned >= limit_files:
                break
    con.execute("DELETE FROM history_partial")
    con.executemany("INSERT OR REPLACE INTO history_partial VALUES (?,?,?,?)",
                    [(h, c, o, d) for (h, c), (o, d) in new_partial.items()])
    con.commit()
    set_meta(con, "history_last_day", day.isoformat())
    con.close()
    print(f"history {day}: scanned {scanned} US aircraft, {found} Delta flights recorded, "
          f"{len(new_partial)} continue tomorrow, {time.time() - t0:.0f}s")
    return found


def run(token=None, max_days=3):
    """Process every published day after the last one we did (at most max_days, oldest first)."""
    con = connect()
    last = get_meta(con, "history_last_day")
    con.close()
    yesterday = datetime.now(timezone.utc).date() - timedelta(days=1)
    start = date.fromisoformat(last) + timedelta(days=1) if last else yesterday - timedelta(days=1)
    start = max(start, yesterday - timedelta(days=max_days - 1))
    day, total = start, 0
    while day <= yesterday:
        n = process_day(day, token)
        if n is None:
            break
        total += n
        day += timedelta(days=1)
    return total


if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--day", help="YYYY-MM-DD (default: days since last run)")
    ap.add_argument("--limit-files", type=int, help="testing: stop after N aircraft")
    a = ap.parse_args()
    tok = os.environ.get("GITHUB_TOKEN")
    if a.day:
        process_day(date.fromisoformat(a.day), tok, a.limit_files)
    else:
        run(tok)
