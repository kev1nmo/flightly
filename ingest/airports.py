"""Load OurAirports airport list (+ time zones via timezonefinder)."""
import io
import sys
from pathlib import Path

import pandas as pd
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import RAW_DIR, connect, set_meta  # noqa: E402

AIRPORTS_URL = "https://davidmegginson.github.io/ourairports-data/airports.csv"
COUNTRIES_URL = "https://davidmegginson.github.io/ourairports-data/countries.csv"

# OurAirports lists the town the airport stands in; show the city people actually fly to.
CITY = {
    "BRU": "Brussels", "EDI": "Edinburgh", "ATH": "Athens", "MXP": "Milan", "VCE": "Venice", "NCE": "Nice",
    "FRA": "Frankfurt", "TPE": "Taipei", "PTY": "Panama City", "ANU": "Antigua", "RTB": "Roatán",
    "GGT": "Exuma", "MZT": "Mazatlán", "SJD": "Los Cabos", "SXM": "St. Maarten", "GRU": "São Paulo",
    "GIG": "Rio de Janeiro", "BOG": "Bogotá", "UVF": "St. Lucia", "SKB": "St. Kitts", "CUR": "Curaçao",
    "BON": "Bonaire", "AUA": "Aruba", "STT": "St. Thomas", "STX": "St. Croix", "GND": "Grenada",
    "SVD": "St. Vincent", "GCM": "Grand Cayman", "BDA": "Bermuda", "BGI": "Barbados", "MLA": "Malta",
    "IAD": "Washington", "HNL": "Honolulu", "LIH": "Lihue", "KOA": "Kona", "OGG": "Maui",
    "SNA": "Orange County", "MBS": "Saginaw", "SUN": "Sun Valley", "CWA": "Wausau", "MQT": "Marquette",
    "TRI": "Tri-Cities", "CIU": "Sault Ste. Marie", "VPS": "Destin / Fort Walton Beach",
    "OAJ": "Jacksonville", "PSC": "Tri-Cities (Pasco)", "XNA": "Northwest Arkansas", "EGE": "Vail / Eagle",
    "HDN": "Steamboat Springs", "MSP": "Minneapolis / St. Paul", "RDU": "Raleigh / Durham",
    "HHH": "Hilton Head", "STL": "St. Louis", "SGU": "St. George", 
    "BMI": "Bloomington", "FCA": "Kalispell / Glacier", "JAC": "Jackson Hole", "DFW": "Dallas / Fort Worth",
    "GSP": "Greenville / Spartanburg", "GPT": "Gulfport / Biloxi",
}


def fetch(url, name):
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    path = RAW_DIR / name
    if not path.exists():
        print(f"Downloading {url}")
        r = requests.get(url, timeout=120)
        r.raise_for_status()
        path.write_bytes(r.content)
    return pd.read_csv(path, keep_default_na=False, low_memory=False)


def run():
    from timezonefinder import TimezoneFinder

    ap = fetch(AIRPORTS_URL, "airports.csv")
    countries = fetch(COUNTRIES_URL, "countries.csv")
    cname = dict(zip(countries["code"], countries["name"]))

    ap = ap[(ap["iata_code"].str.len() == 3) & ap["type"].isin(
        ["large_airport", "medium_airport", "small_airport", "seaplane_base"])]
    # Prefer airports with scheduled service when IATA codes collide
    ap = ap.assign(_s=(ap["scheduled_service"] == "yes").astype(int),
                   _t=ap["type"].map({"large_airport": 3, "medium_airport": 2}).fillna(1))
    ap = ap.sort_values(["_s", "_t"], ascending=False).drop_duplicates("iata_code")

    tf = TimezoneFinder()
    rows = []
    for r in ap.itertuples():
        lat, lon = float(r.latitude_deg), float(r.longitude_deg)
        tz = tf.timezone_at(lat=lat, lng=lon) or tf.closest_timezone_at(lat=lat, lng=lon) or "UTC"
        icao = r.icao_code or (r.gps_code if len(r.gps_code) == 4 else "") or (r.ident if len(r.ident) == 4 else "")
        region = r.iso_region.split("-", 1)[-1] if r.iso_country in ("US", "CA") else ""
        rows.append((r.iata_code, icao, r.name, CITY.get(r.iata_code, r.municipality), r.iso_country,
                     cname.get(r.iso_country, r.iso_country), lat, lon, tz, region))

    con = connect()
    con.execute("DELETE FROM airports")
    con.executemany("INSERT INTO airports (iata, icao, name, city, country, country_name, lat, lon, timezone, "
                    "region) VALUES (?,?,?,?,?,?,?,?,?,?)", rows)
    con.commit()
    set_meta(con, "airports_count", len(rows))
    print(f"Loaded {len(rows)} airports")


if __name__ == "__main__":
    run()
