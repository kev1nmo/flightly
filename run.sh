#!/bin/sh
# Local preview: build the data, then serve the static site at http://localhost:8000
# (The real site is published by GitHub Actions; see README.)
cd "$(dirname "$0")"
[ -d .venv ] || { python3 -m venv .venv && .venv/bin/pip install -r requirements.txt; }
[ "$1" = "--skip-update" ] || .venv/bin/python ingest/run_all.py --skip-t100
exec .venv/bin/python -m http.server 8000 --directory web
