// Run: node --test tests/web.test.js
const test = require("node:test"), assert = require("node:assert/strict");
const Engine = require("../web/engine.js"), Picker = require("../web/picker.js");

const ap = (name, city, cc, country, lat, lon, tz, region = "") => [name, city, cc, country, lat, lon, tz, region];
const ALL = "1234567", DAY = "2026-12-28";
Engine.load({
  meta: { history_days: 40 }, route_month: {}, route_months: {},
  airports: {
    ATL: ap("Hartsfield", "Atlanta", "US", "United States", 33.6, -84.4, "America/New_York", "GA"),
    CSG: ap("Columbus Airport", "Columbus", "US", "United States", 32.5, -84.9, "America/New_York", "GA"),
    CMH: ap("John Glenn", "Columbus", "US", "United States", 40, -82.9, "America/New_York", "OH"),
    LAX: ap("Los Angeles Intl", "Los Angeles", "US", "United States", 33.9, -118.4, "America/Los_Angeles", "CA"),
    SYD: ap("Kingsford Smith", "Sydney", "AU", "Australia", -33.9, 151.2, "Australia/Sydney"),
    CUR: ap("Hato", "Curaçao", "CW", "Curaçao", 12.2, -69, "America/Curacao"),
    LHR: ap("Heathrow", "London", "GB", "United Kingdom", 51.5, -0.5, "Europe/London"),
  },
  patterns: [  // flight, from, to, departs (minutes), minutes in the air, days, operator, source, on time
    ["DL40", "SYD", "LAX", 650, 800, ALL, "DL", "live", null],
    ["DL1", "LAX", "ATL", 600, 270, ALL, "DL", "live", null],
    ["DL2", "ATL", "LAX", 480, 300, ALL, "DL", "live", null],
    ["DL3", "ATL", "CSG", 1300, 50, ALL, "9E", "bts", null],
    ["DL4", "ATL", "LHR", 1200, 480, "135", "DL", "live", null],
  ],
  routes: [["CUR", "ATL", 14, "2026-09", 1900, 245, "", "DL", 0]],
});
const kinds = (o) => Object.fromEntries(Engine.mapView(o, DAY).dests.map((d) => [d.iata, d.kind]));

test("map shows nonstop, 1-stop and 2-stop places", () => {
  assert.deepEqual(kinds("SYD"), { LAX: "nonstop", ATL: "onestop", CSG: "twostop", LHR: "twostop" });
});
test("a 2-stop trip connects", () => {
  const r = Engine.destination("SYD", "CSG", DAY);
  assert.deepEqual(r.alternatives[0].via, ["LAX", "ATL"]);
});
test("first flight with no known time: shows the onward flights", () => {
  const [u] = Engine.destination("CUR", "LAX", DAY).untimed;
  assert.equal(u.gateway, "ATL");
  assert.equal(u.start.departures_month, 14);
  assert.deepEqual(u.onward.map((l) => l.flight_no), ["DL2"]);
});
test("not flying that day", () => {
  assert.equal(Engine.destination("ATL", "LHR", "2026-12-29").nonstops.length, 0);
  assert.deepEqual(Engine.nextDates("ATL", "LHR", "2026-12-29", 1), ["2026-12-30"]);
});
test("today is the date at the airport", () => {
  const want = (tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
  assert.equal(Engine.todayAt("SYD"), want("Australia/Sydney"));
  assert.equal(Engine.todayAt("LAX"), want("America/Los_Angeles"));
});
test("airport search", () => {
  const find = (q) => Picker.search(Engine.airports(), q, (a) => a.weight).map((a) => a.iata);
  assert.deepEqual(find("curacao"), ["CUR"]);
  assert.deepEqual(find("columbus ga"), ["CSG"]);
  assert.equal(find("atl")[0], "ATL");
  assert.deepEqual(find("uk"), ["LHR"]);
  assert.deepEqual(find("zzz"), []);
});
