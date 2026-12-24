"""BTS T-100 Segment (All Carriers, domestic + international) ingest.

Scripts the TranStats download form, keeps Delta (DL) and Endeavor (9E) scheduled
passenger segments. Gives route existence, departures per month, block time and
aircraft type — no flight times.
"""
import io
import re
import sys
import time
from datetime import datetime
import zipfile
from pathlib import Path

import pandas as pd
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import RAW_DIR, connect, fetched_age_days, mark_fetched, set_meta  # noqa: E402
from ingest import net  # noqa: E402

FORM_URL = "https://transtats.bts.gov/DL_SelectFields.aspx?gnoyr_VQ=FMG&QO_fu146_anzr=Nv4%20Pn44vr45"
AIRCRAFT_URL = "https://transtats.bts.gov/Download_Lookup.asp?Y11x72=Y_NVePeNSg_glcR"
FIELDS = ["DEPARTURES_SCHEDULED", "DEPARTURES_PERFORMED", "SEATS", "DISTANCE", "RAMP_TO_RAMP",
          "CARRIER", "ORIGIN", "ORIGIN_COUNTRY", "DEST", "DEST_COUNTRY", "AIRCRAFT_TYPE",
          "YEAR", "MONTH", "CLASS"]
CARRIERS = {"DL", "9E"}


def download(year, max_age_days=7):
    """Download one year of T-100 segment data. Returns path, or None if BTS has no rows yet.

    Note: the form's year menu lags behind the data (it listed 2025 when 2026 Jan-Aug was
    available), so we ask for the year directly instead of trusting the menu.
    """
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    path = RAW_DIR / f"t100_segment_{year}.zip"
    if path.exists() and (year < datetime.now().year - 1 or fetched_age_days(path) < max_age_days):
        return path
    s = requests.Session()
    s.headers["User-Agent"] = "Mozilla/5.0 (personal flightly)"
    html = net.get(FORM_URL, session=s, timeout=60).text

    def hidden(n):
        return re.search(r'name="%s"[^>]*value="([^"]*)"' % n, html).group(1)

    data = {"__EVENTTARGET": "", "__EVENTARGUMENT": "", "__LASTFOCUS": "",
            "__VIEWSTATE": hidden("__VIEWSTATE"),
            "__VIEWSTATEGENERATOR": hidden("__VIEWSTATEGENERATOR"),
            "__EVENTVALIDATION": hidden("__EVENTVALIDATION"),
            "cboGeography": "All", "cboYear": str(year), "cboPeriod": "All",
            "btnDownload": "Download", "chkDownloadZip": "on"}
    for f in FIELDS:
        data[f] = "on"
    print(f"Downloading T-100 segment {year} (this can take a minute)")
    r = s.post(FORM_URL, data=data, timeout=300)
    if r.content[:2] != b"PK":
        print(f"T-100 {year}: no file returned")
        return path if path.exists() else None
    z = zipfile.ZipFile(io.BytesIO(r.content))
    name = next(n for n in z.namelist() if n.startswith("T_T100"))
    if len(z.open(name).read(4096).splitlines()) < 2:
        print(f"T-100 {year}: no rows yet")
        return None
    path.write_bytes(r.content)
    mark_fetched(path)
    return path


def download_or_saved(year):
    """download(), but use the saved copy when BTS is down."""
    try:
        return download(year)
    except Exception as e:
        path = RAW_DIR / f"t100_segment_{year}.zip"
        now = datetime.now()
        if path.exists():
            print(f"T-100 {year}: BTS not reachable, using saved copy:", e)
            return path
        if year == now.year and now.month <= 5:  # BTS has nothing for a new year until about April
            print(f"T-100 {year}: BTS not reachable, no data for this year yet:", e)
            return None
        raise


def aircraft_types():
    """Aircraft code -> name table, refreshed weekly; the saved copy is used when BTS is down."""
    path = RAW_DIR / "aircraft_types.csv"
    if not path.exists() or fetched_age_days(path) >= 7:
        try:
            text = net.get(AIRCRAFT_URL, timeout=60).text
            pd.read_csv(io.StringIO(text), dtype=str)[["Code", "Description"]]  # not an error page
            path.write_text(text, encoding="utf-8")
            mark_fetched(path)
        except Exception as e:
            if not path.exists():
                raise
            print("aircraft lookup not refreshed, using saved copy:", e)
    return pd.read_csv(path, dtype=str)


def run(years=None):
    """Load the current and previous year (whatever BTS has published).
    Returns days since the oldest of those files was last fetched successfully."""
    now = datetime.now().year
    years = years or [now - 1, now]
    frames, ages = [], []
    for y in years:
        path = download_or_saved(y)
        if not path:
            continue
        ages.append(fetched_age_days(path))
        z = zipfile.ZipFile(path)
        name = next(n for n in z.namelist() if n.startswith("T_T100"))
        frames.append(pd.read_csv(z.open(name), low_memory=False))
    if not frames:
        raise SystemExit("No T-100 data downloaded")
    df = pd.concat(frames)
    df = df[df["CARRIER"].isin(CARRIERS) & (df["CLASS"] == "F") & (df["DEPARTURES_PERFORMED"] > 0)]

    con = connect()
    con.execute("DELETE FROM t100")
    rows = df[["YEAR", "MONTH", "CARRIER", "ORIGIN", "DEST", "ORIGIN_COUNTRY", "DEST_COUNTRY",
               "DEPARTURES_PERFORMED", "DEPARTURES_SCHEDULED", "SEATS", "DISTANCE",
               "RAMP_TO_RAMP", "AIRCRAFT_TYPE"]].copy()
    rows["AIRCRAFT_TYPE"] = rows["AIRCRAFT_TYPE"].astype(int).astype(str).str.zfill(3)
    con.executemany("INSERT INTO t100 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    rows.itertuples(index=False, name=None))

    # aircraft lookup
    try:
        ac = aircraft_types()
        con.execute("DELETE FROM aircraft_types")
        con.executemany("INSERT OR REPLACE INTO aircraft_types VALUES (?,?)",
                        ac[["Code", "Description"]].itertuples(index=False, name=None))
    except Exception as e:  # lookup is optional
        print("aircraft lookup failed:", e)
    con.commit()
    last = df.sort_values(["YEAR", "MONTH"]).iloc[-1]
    set_meta(con, "t100_last_month", f"{int(last['YEAR'])}-{int(last['MONTH']):02d}")
    print(f"Loaded {len(rows)} T-100 rows, latest month {int(last['YEAR'])}-{int(last['MONTH']):02d}")
    return max(ages)


if __name__ == "__main__":
    run([int(a) for a in sys.argv[1:]] or None)
