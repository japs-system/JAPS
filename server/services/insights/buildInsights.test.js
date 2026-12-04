const test = require("node:test");
const assert = require("node:assert/strict");
const { buildInsights } = require("./buildInsights");

const byTitle = (insights, title) => insights.find((i) => i.title === title);

test("returns no insights when there is no data", () => {
  assert.deepEqual(buildInsights({}), []);
});

test("reports ridership growth against the previous period", () => {
  const insights = buildInsights({
    passengersInRange: 1200,
    passengersPrevRange: 1000,
    passengerGrowthPct: "20.0",
  });
  const i = byTitle(insights, "More passengers this period");
  assert.ok(i);
  assert.equal(i.tone, "positive");
  assert.match(i.message, /20\.0% more/);
});

test("treats small changes as steady and skips when there is no baseline", () => {
  assert.ok(
    byTitle(
      buildInsights({ passengersInRange: 1010, passengersPrevRange: 1000, passengerGrowthPct: "1.0" }),
      "Passenger count is steady",
    ),
  );
  assert.deepEqual(
    buildInsights({ passengersInRange: 50, passengersPrevRange: 0, passengerGrowthPct: null }),
    [],
  );
});

test("reports revenue decline", () => {
  const i = byTitle(
    buildInsights({ netGrossInRange: 8000, netGrossPrevRange: 10000 }),
    "Revenue went down",
  );
  assert.ok(i);
  assert.equal(i.tone, "negative");
  assert.match(i.message, /20\.0% lower/);
});

test("names the top route and the busiest hour", () => {
  const insights = buildInsights({
    routeProfit: [
      { origin: "Calamba", destination: "Grand Terminal", revenue: "6000", trip_count: "12" },
      { origin: "Grand Terminal", destination: "Calamba", revenue: "4000", trip_count: "10" },
    ],
    peakHours: [
      { hour: 6, ticket_count: "40" },
      { hour: 7, ticket_count: "90" },
      { hour: 17, ticket_count: "60" },
    ],
  });
  assert.match(byTitle(insights, "Top-earning route").message, /Calamba → Grand Terminal earned ₱6,000 from 12 trips/);
  assert.match(byTitle(insights, "Busiest boarding time").message, /7 AM/);
});

test("names special routes in the top-earning route insight", () => {
  const insights = buildInsights({
    routeProfit: [
      {
        route_type: "special",
        special_type: "School Trip",
        revenue: "6000",
        trip_count: "12",
      },
    ],
  });
  assert.match(
    byTitle(insights, "Top-earning route").message,
    /Special Trip — School Trip earned ₱6,000 from 12 completed trips/,
  );
});

test("does not report departure delays and still flags high cancellations", () => {
  const insights = buildInsights({
    tripsCompleted: 8,
    tripsCancelled: 2,
    avgDepartureDelayMin: 18,
    tripsWithActualDeparture: 20,
  });
  assert.equal(byTitle(insights, "Departures are running late"), undefined);
  assert.ok(
    byTitle(insights, "Many trips were cancelled"),
  );
});

test("flags idle buses and pending remittances", () => {
  const insights = buildInsights({
    busUtilisationRate: 25,
    totalBuses: 8,
    busesInUseToday: 2,
    remittancePending: 3,
  });
  assert.ok(byTitle(insights, "Some buses are idle"));
  assert.match(byTitle(insights, "Remittances need approval").message, /3 remittances are/);
});

test("compares weekend and weekday demand per day", () => {
  // 500 over 5 weekdays = 100/day; 400 over 2 weekend days = 200/day.
  const rows = [
    { dow: 1, total: "100" },
    { dow: 2, total: "100" },
    { dow: 3, total: "100" },
    { dow: 4, total: "100" },
    { dow: 5, total: "100" },
    { dow: 6, total: "200" },
    { dow: 0, total: "200" },
  ];
  assert.ok(byTitle(buildInsights({ weekdayWeekend: rows }), "Weekends are busier"));
});