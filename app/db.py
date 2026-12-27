"""SQLite schema and connection helpers."""
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
RAW_DIR = DATA_DIR / "raw"
DB_PATH = DATA_DIR / "flights.db"

SCHEMA = """
CREATE TABLE IF NOT EXISTS airports (
    iata TEXT PRIMARY KEY,
    icao TEXT,
    name TEXT,
    city TEXT,
    country TEXT,
    country_name TEXT,
    lat REAL,
    lon REAL,
    timezone TEXT,
    region TEXT          -- US state / Canadian province code, e.g. GA
);
CREATE INDEX IF NOT EXISTS airports_icao ON airports(icao);

-- Raw BTS on-time rows for Delta-marketed flights (one row per flight per day)
CREATE TABLE IF NOT EXISTS bts_obs (
    flight_date TEXT,
    flight_no TEXT,
    origin TEXT,
    dest TEXT,
    crs_dep TEXT,      -- HH:MM local
    crs_arr TEXT,      -- HH:MM local
    crs_elapsed INTEGER,
    operator TEXT,
    cancelled INTEGER,
    diverted INTEGER,
    arr_delay REAL,
    arr_del15 REAL,
    distance REAL
);
CREATE INDEX IF NOT EXISTS bts_obs_flight ON bts_obs(flight_no, origin, dest);
CREATE INDEX IF NOT EXISTS bts_obs_date ON bts_obs(flight_date);

-- Raw OpenSky observations of DAL callsigns
CREATE TABLE IF NOT EXISTS opensky_obs (
    icao24 TEXT,
    callsign TEXT,
    flight_no TEXT,
    origin TEXT,
    dest TEXT,
    first_seen INTEGER,  -- unix UTC
    last_seen INTEGER,
    PRIMARY KEY (icao24, first_seen)
);

-- Observed Delta flights from adsb.lol's daily flight history (and earlier live sweeps)
CREATE TABLE IF NOT EXISTS live_obs (
    callsign TEXT,
    flight_no TEXT,
    origin TEXT,
    dest TEXT,
    obs_date TEXT,      -- UTC date of estimated gate departure
    dep_ts INTEGER,     -- estimated gate departure, unix UTC
    arr_ts INTEGER,     -- estimated gate arrival, unix UTC
    kind TEXT,          -- history (daily archive); dep | arr (earlier live sweeps)
    PRIMARY KEY (callsign, origin, dest, obs_date)
);

-- First half of a flight that was still in the air at midnight UTC (joined the next day)
CREATE TABLE IF NOT EXISTS history_partial (
    hex TEXT,
    callsign TEXT,
    origin TEXT,
    dep_ts INTEGER,
    PRIMARY KEY (hex, callsign)
);

-- T-100 segment data (monthly, per route, Delta / Endeavor)
CREATE TABLE IF NOT EXISTS t100 (
    year INTEGER,
    month INTEGER,
    carrier TEXT,
    origin TEXT,
    dest TEXT,
    origin_country TEXT,
    dest_country TEXT,
    departures_performed REAL,
    departures_scheduled REAL,
    seats REAL,
    distance REAL,
    ramp_minutes REAL,
    aircraft_type TEXT
);
CREATE INDEX IF NOT EXISTS t100_route ON t100(origin, dest);

CREATE TABLE IF NOT EXISTS aircraft_types (
    code TEXT PRIMARY KEY,
    name TEXT
);

-- Inferred schedule patterns
CREATE TABLE IF NOT EXISTS flights (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    flight_no TEXT,
    origin TEXT,
    dest TEXT,
    dep_local TEXT,       -- HH:MM
    arr_local TEXT,       -- HH:MM
    block_minutes INTEGER,
    days_of_week TEXT,    -- e.g. "1234567" (1=Mon)
    operator TEXT,
    first_seen TEXT,
    last_seen TEXT,
    source TEXT,          -- bts | opensky | manual
    confidence REAL,
    distance REAL
);
CREATE INDEX IF NOT EXISTS flights_origin ON flights(origin);
CREATE INDEX IF NOT EXISTS flights_dest ON flights(dest);
CREATE INDEX IF NOT EXISTS flights_no ON flights(flight_no);

CREATE TABLE IF NOT EXISTS performance (
    flight_no TEXT,
    origin TEXT,
    dest TEXT,
    month TEXT,
    flights INTEGER,
    ontime_pct REAL,
    cancel_pct REAL,
    avg_delay_min REAL
);
CREATE INDEX IF NOT EXISTS perf_flight ON performance(flight_no);

-- Routes that exist (T-100) but may have no observed times
CREATE TABLE IF NOT EXISTS routes (
    origin TEXT,
    dest TEXT,
    departures_month REAL,  -- departures in latest month of data
    period TEXT,            -- e.g. 2025-12
    distance REAL,
    ramp_minutes REAL,
    aircraft TEXT,
    carriers TEXT,
    seasonal INTEGER DEFAULT 0,  -- 1 = not flown recently, but flown around this time last year
    PRIMARY KEY (origin, dest)
);

CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
);
"""


def connect(path: Path = DB_PATH) -> sqlite3.Connection:
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path, check_same_thread=False)
    con.row_factory = sqlite3.Row
    con.executescript(SCHEMA)
    if "region" not in {r["name"] for r in con.execute("PRAGMA table_info(airports)")}:
        con.execute("ALTER TABLE airports ADD COLUMN region TEXT")  # database from before regions
    return con


def set_meta(con, key, value):
    con.execute("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", (key, str(value)))
    con.commit()


def get_meta(con, key, default=None):
    row = con.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def mark_fetched(path: Path):
    """Record when a cached download was fetched (file mtimes aren't reliable after a CI cache restore)."""
    import time
    Path(str(path) + ".fetched").write_text(str(int(time.time())))


def fetched_age_days(path: Path) -> float:
    import time
    marker = Path(str(path) + ".fetched")
    if marker.exists():
        return (time.time() - int(marker.read_text())) / 86400
    return (time.time() - path.stat().st_mtime) / 86400 if path.exists() else 1e9
