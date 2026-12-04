const test = require("node:test");
const assert = require("node:assert/strict");
const {
  linearRegression,
  computeSeasonalFactors,
} = require("./statistical");

test("linearRegression fits an exact line through collinear points", () => {
  const points = [
    { x: 0, y: 1 },
    { x: 1, y: 3 },
    { x: 2, y: 5 },
  ];
  const lr = linearRegression(points);
  assert.ok(Math.abs(lr.slope - 2) < 1e-9);
  assert.ok(Math.abs(lr.intercept - 1) < 1e-9);
  assert.ok(Math.abs(lr.predict(3) - 7) < 1e-9);
});

test("linearRegression handles a single point without throwing", () => {
  const lr = linearRegression([{ x: 0, y: 5 }]);
  assert.equal(lr.predict(10), 5);
});

test("linearRegression predicts zero for an empty series", () => {
  const lr = linearRegression([]);
  assert.equal(lr.predict(10), 0);
});

test("linearRegression handles points with identical x values", () => {
  const lr = linearRegression([
    { x: 1, y: 4 },
    { x: 1, y: 8 },
  ]);
  assert.equal(lr.predict(10), 6);
});

test("computeSeasonalFactors averages to 1 across the week", () => {
  // 2026-01-04 is a Sunday; build one row per day of a full week.
  const rows = [0, 1, 2, 3, 4, 5, 6].map((offset) => {
    const d = new Date("2026-01-04T00:00:00");
    d.setDate(d.getDate() + offset);
    const dow = d.getDay();
    return {
      date: d.toISOString().split("T")[0],
      value: dow === 0 || dow === 6 ? 100 : 50,
    };
  });
  const factors = computeSeasonalFactors(rows);
  const avg = factors.reduce((s, f) => s + f, 0) / 7;
  assert.ok(Math.abs(avg - 1) < 1e-9);
  assert.equal(factors.length, 7);
});
