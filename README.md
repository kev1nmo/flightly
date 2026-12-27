# Flightly

Delta standby map.

A map of everywhere Delta flies from any airport it serves, for flying standby.
Delta-operated flights only, free public data only, no prices.

- **From / To**: search by city, code, state or country, or browse the full list. ⇄ swaps them.
- **★ Saved**: your saved trips with their next nonstop (kept on your device only).
- **Links**: the address bar always matches what's open (`#ATL-LHR-2026-12-28`), so pages can be shared or saved.
- **Hover a dot**: that day's flights there.
- **Click a dot**: nonstop flights, plus other ways to get there (change planes in X).
  Dates are local to the departure airport.

Times are inferred from flights Delta actually flew, so always confirm in the Delta app.

## How it stays up to date

A GitHub Actions job (`.github/workflows/update.yml`) runs twice a day:

1. Downloads new public data when it's published (BTS is checked weekly; if it's down, the saved copy is
   used, and the run only fails after 60 days without a successful check):
   - **BTS On-Time (Marketing Carrier)**: every Delta-sold US domestic flight with scheduled times. Monthly, ~2 months behind.
   - **BTS T-100 Segment**: which routes Delta flies (incl. international) and how often. No times. ~4 months behind.
   - **OurAirports** + timezonefinder: airports, coordinates, time zones.
2. Reads each new day of **adsb.lol** flight history (public daily archive, CC0): every tracked Delta
   mainline flight, where it took off and landed, and when (kept 45 days on the `data` branch).
   - With 2+ weeks of history, **mainline Delta flights use what Delta actually flew in the last weeks**
     instead of the ~3-month-old BTS schedule (holdout test: 64% vs 48% of real flights matched within
     15 min). Regional flights (Endeavor/SkyWest/Republic) aren't tracked by flight number: they stay on BTS.
   - Weekdays: a pattern only if sightings are consistent week to week; spotty tracking abroad falls
     back to "daily" when government data says the route is daily; one-offs and DL98xx/99xx are dropped.
   - International times (e.g. Atlanta-Quito) and new routes come from here too.
   - `announced_routes.csv`: brand-new routes (e.g. Atlanta-Riyadh) shown before any flight is seen.
3. Rebuilds the schedule, writes `data.json`, and republishes the site on GitHub Pages.

The page always loads the newest `data.json` and shows when it was last updated.
Run it now: Actions tab → "Update data and publish site" → Run workflow.

## How it works

- `ingest/*.py` turn public data into schedule patterns in SQLite (`data/flights.db`):
  "DL996 leaves ATL at 7:00 every day" if it did so in the last 4 weeks of data.
- `ingest/export_static.py` packs patterns, routes and airports into `data.json` (~110 KB gzipped).
- `web/engine.js` does the routing in the browser: nonstops, 1–2-stop connections (≥50 min to
  connect, ≥90 min after customs, ≤10 h), backups later the same day, and alternatives grouped by
  connecting airport, ranked by flights per day on each leg.
- `web/picker.js` is the From/To airport search.
- `web/app.js` draws the map (Leaflet + Esri tiles).

## Tests

    node --test tests/web.test.js
    .venv/bin/python -m unittest discover tests

## Run locally

    ./run.sh                 # update data, then serve http://localhost:8000
    ./run.sh --skip-update   # just serve what's already built

Optional: add OpenSky credentials (`data/opensky_credentials.json` or `OPENSKY_CLIENT_ID` /
`OPENSKY_CLIENT_SECRET`, also as repo secrets) for more complete international times.
Your own known flights can go in `data/manual_flights.csv`
(`flight_no,origin,dest,dep_local,arr_local,days_of_week,operator,block_minutes`).
