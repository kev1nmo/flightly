"""Run: .venv/bin/python -m unittest discover tests

Stray flights (diversions, charters) must not hide real routes."""
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.db import connect  # noqa: E402
from ingest import build_schedule  # noqa: E402

NOW = datetime.now()


def ym(back):
    k = NOW.year * 12 + NOW.month - 1 - back
    return k // 12, k % 12 + 1


class Routes(unittest.TestCase):
    def build(self, rows):
        """rows: (origin, dest, months back, flown, scheduled) -> {(origin, dest): row}, off-season set"""
        with tempfile.TemporaryDirectory() as d:
            con = connect(Path(d) / "t.db")
            for a in ("ATL", "ELH", "SEA", "BOI", "GND"):
                con.execute("INSERT INTO airports (iata, lat, lon, timezone) VALUES (?, 0, 0, 'UTC')", (a,))
            for o, dest, back, flown, sched in rows:
                con.execute("INSERT INTO t100 VALUES (?,?,'DL',?,?,'US','US',?,?,0,100,60,'001')",
                            (*ym(back), o, dest, flown, sched))
            build_schedule.build_routes(con)
            out = {(r["origin"], r["dest"]): dict(r) for r in con.execute("SELECT * FROM routes")}
            con.close()
            return out, build_schedule.build_routes.off_season

    def test_winter_route_survives_a_stray_summer_flight(self):
        routes, _ = self.build([("ELH", "ATL", 12, 25, 25), ("ELH", "ATL", 3, 1, 0),
                                *[("ATL", "SEA", k, 90, 90) for k in (3, 4, 5)]])
        self.assertEqual(routes[("ELH", "ATL")]["seasonal"], 1)

    def test_strays_do_not_mark_a_route_summer_only(self):
        _, off = self.build([("SEA", "BOI", 16, 1, 0), ("SEA", "BOI", 3, 1, 0), ("ATL", "SEA", 3, 90, 90)])
        self.assertNotIn(("SEA", "BOI"), off)

    def test_summer_route_is_hidden_off_season(self):
        _, off = self.build([("ATL", "SEA", 16, 30, 30), ("ATL", "SEA", 3, 30, 30)])
        self.assertIn(("ATL", "SEA"), off)

    def test_unscheduled_flights_are_not_a_route(self):
        routes, _ = self.build([("SEA", "BOI", 3, 7, 0), ("ATL", "SEA", 3, 90, 90)])
        self.assertNotIn(("SEA", "BOI"), routes)

    def test_airport_with_arrivals_only_gets_a_way_back(self):
        routes, _ = self.build([("ATL", "GND", 3, 5, 5)])
        self.assertIsNone(routes[("GND", "ATL")]["ramp_minutes"])


if __name__ == "__main__":
    unittest.main()
