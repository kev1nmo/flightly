"""BTS On-Time Performance (Marketing Carrier table) ingest.

Downloads the latest N monthly pre-zipped files and keeps Delta-marketed rows
(mainline DL plus Delta Connection 9E / OO / YX sold as DL).

Usage: python ingest/bts.py [--months 2]
"""
import argparse
import re
import sys
import zipfile
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import RAW_DIR, connect, fetched_age_days, mark_fetched, set_meta  # noqa: E402
from ingest import net  # noqa: E402

PREZIP = "https://transtats.bts.gov/PREZIP/"
FILE_RE = r"On_Time_Marketing_Carrier_On_Time_Performance_Beginning_January_2018_(\d{4})_(\d{1,2})\.zip"
CHECKED = RAW_DIR / "bts_check"  # when BTS was last checked successfully (bts_check.fetched)
CHECK_EVERY_DAYS = 7               # BTS publishes monthly
DELTA_OPERATORS = {"DL", "9E", "OO", "YX"}

COLS = {
    "FlightDate": "flight_date",
    "Marketing_Airline_Network": "mkt",
    "Flight_Number_Marketing_Airline": "fn",
    "Operating_Airline ": "operator",
    "Origin": "origin",
    "Dest": "dest",
    "CRSDepTime": "crs_dep",
    "CRSArrTime": "crs_arr",
    "CRSElapsedTime": "crs_elapsed",
    "Cancelled": "cancelled",
    "Diverted": "diverted",
    "ArrDelay": "arr_delay",
    "ArrDel15": "arr_del15",
    "Distance": "distance",
}


def available_months():
    html = net.get(PREZIP, timeout=60).text
    found = {(int(y), int(m)) for y, m in re.findall(FILE_RE, html)}
    return sorted(found)


def download(year, month):
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    path = RAW_DIR / f"bts_{year}_{month}.zip"
    if not path.exists():
        url = f"{PREZIP}On_Time_Marketing_Carrier_On_Time_Performance_Beginning_January_2018_{year}_{month}.zip"
        print(f"Downloading {url}")
        with net.get(url, stream=True, timeout=120) as r:
            tmp = path.with_suffix(".part")
            with open(tmp, "wb") as f:
                for chunk in r.iter_content(1 << 20):
                    f.write(chunk)
        if not zipfile.is_zipfile(tmp):  # an error page or a cut-off download
            tmp.unlink()
            raise OSError(f"BTS did not return a valid zip for {year}-{month:02d}")
        tmp.rename(path)
    return path


def hhmm(v):
    if pd.isna(v):
        return None
    v = int(v)
    if v == 2400:
        v = 0
    return f"{v // 100:02d}:{v % 100:02d}"


def load_month(path):
    z = zipfile.ZipFile(path)
    name = next(n for n in z.namelist() if n.endswith(".csv"))
    df = pd.read_csv(z.open(name), usecols=list(COLS), low_memory=False).rename(columns=COLS)
    df = df[(df["mkt"] == "DL") & (df["operator"].isin(DELTA_OPERATORS))].copy()
    df["flight_no"] = "DL" + df["fn"].astype(int).astype(str)
    df["crs_dep"] = df["crs_dep"].map(hhmm)
    df["crs_arr"] = df["crs_arr"].map(hhmm)
    return df[["flight_date", "flight_no", "origin", "dest", "crs_dep", "crs_arr", "crs_elapsed",
               "operator", "cancelled", "diverted", "arr_delay", "arr_del15", "distance"]]


def saved_months():
    return sorted(tuple(int(x) for x in p.stem.split("_")[1:]) for p in RAW_DIR.glob("bts_*_*.zip"))


def refresh(months):
    """Months to use: the newest on BTS (checked weekly), or the saved ones if BTS is down."""
    saved = saved_months()[-months:]
    if len(saved) == months and fetched_age_days(CHECKED) < CHECK_EVERY_DAYS:
        return saved
    try:
        avail = available_months()
        if not avail:
            raise OSError("could not list BTS PREZIP files")
        chosen = avail[-months:]
        for y, m in chosen:
            download(y, m)
    except Exception as e:
        if not saved:
            raise
        print("BTS not reachable, using saved months:", e)
        return saved
    mark_fetched(CHECKED)
    return chosen


def run(months=2):
    """Load the latest months. Returns days since BTS was last checked successfully."""
    chosen = refresh(months)
    print("Using BTS months:", chosen)
    keep = {f"bts_{y}_{m}.zip" for y, m in chosen}
    for old in RAW_DIR.glob("bts_*.zip"):   # drop months we no longer use
        if old.name not in keep:
            old.unlink()
    con = connect()
    con.execute("DELETE FROM bts_obs")
    total = 0
    for y, m in chosen:
        df = load_month(download(y, m))
        con.executemany("INSERT INTO bts_obs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                        df.itertuples(index=False, name=None))
        total += len(df)
        print(f"  {y}-{m:02d}: {len(df)} Delta rows")
    con.commit()
    set_meta(con, "bts_months", ",".join(f"{y}-{m:02d}" for y, m in chosen))
    print(f"Loaded {total} BTS rows")
    if Path(f"{CHECKED}.fetched").exists():
        return fetched_age_days(CHECKED)
    return min(fetched_age_days(RAW_DIR / f"bts_{y}_{m}.zip") for y, m in chosen)  # never checked yet


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--months", type=int, default=2)
    run(ap.parse_args().months)
