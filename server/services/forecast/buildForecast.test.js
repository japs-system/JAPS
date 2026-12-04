const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildDailyForecast,
  buildUtilForecast,
  createFeatureVector,
  isPayday,
} = require("./buildForecast");

function makeRows(days, valueForIndex = () => 100) {
  const start = new Date("2025-01-01T00:00:00.000Z");
  return Array.from({ length: days }, (_, i) => {
    const date = new Date(start);
    date.setUTCDate(date.getUTCDate() + i);
    return {
      date: date.toISOString().slice(0, 10),
      value: valueForIndex(i),
    };
  });
}

test("features use lags 1-56 newest-first and mark payday and weekday", () => {
  const history = Array.from({ length: 56 }, (_, i) => i + 1);
  const features = createFeatureVector(history, "2026-01-15");

  assert.equal(features.length, 63);
  assert.equal(features[0], 56);
  assert.equal(features[6], 50);
  assert.equal(features[55], 1);
  assert.equal(features[56], 1);
  assert.equal(features[60], 1);
});

test("payday indicator marks the 1st, 15th, 16th, 30th, and 31st", () => {
  for (const day of ["01", "15", "16", "30", "31"]) {
    assert.equal(isPayday(`2026-01-${day}`), true);
  }
  assert.equal(isPayday("2026-01-14"), false);
  assert.equal(isPayday("2026-02-28"), false);
});

test("forecast returns seven recursive predictions and reports chronological 80:20 backtest metrics", () => {
  const rows = makeRows(365);
  const result = buildDailyForecast(rows);

  assert.equal(result.method, "ridge_regularized_multivariate_linear_regression");
  assert.equal(result.predictions.length, 7);
  assert.equal(result.predictions[0].date, addDays(rows[rows.length - 1].date, 1));
  assert.equal(result.predictions[6].date, addDays(rows[rows.length - 1].date, 7));
  assert.deepEqual(
    result.predictions.map((point) => point.predicted),
    Array(7).fill(100),
  );
  assert.equal(result.accuracy.available, true);
  assert.equal(result.accuracy.train_days, 292);
  assert.equal(result.accuracy.holdout_days, 73);
  assert.equal(result.accuracy.forecast_windows, 10);
  assert.equal(result.accuracy.evaluated_days, 70);
  assert.equal(result.accuracy.mae, 0);
  assert.equal(result.accuracy.nmae_percent, 0);
  assert.equal(result.accuracy.within_threshold, true);
});

test("backtest forecasts do not train on held-out actual values", () => {
  const splitIndex = 292;
  const rows = makeRows(365, (i) => (i < splitIndex ? 100 : 200));
  const result = buildDailyForecast(rows);

  assert.equal(result.accuracy.available, true);
  assert.equal(result.accuracy.mae, 100);
  assert.equal(result.accuracy.nmae_percent, 50);
  assert.equal(result.accuracy.within_threshold, false);
});

test("ridge tuning uses only the training portion, not the final holdout", () => {
  const splitIndex = 292;
  const trainingValue = (i) => 100 + (i % 7) * 5 + (i % 31 === 0 ? 20 : 0);
  const first = makeRows(365, (i) =>
    i < splitIndex ? trainingValue(i) : 110,
  );
  const changedHoldout = makeRows(365, (i) =>
    i < splitIndex ? trainingValue(i) : 500,
  );

  const firstResult = buildDailyForecast(first);
  const changedResult = buildDailyForecast(changedHoldout);

  assert.equal(
    firstResult.accuracy.ridge_alpha,
    changedResult.accuracy.ridge_alpha,
  );
});

test("short history can forecast but does not report unavailable backtest accuracy", () => {
  const result = buildDailyForecast(makeRows(120));

  assert.equal(result.predictions.length, 7);
  assert.equal(result.accuracy.available, false);
  assert.equal(result.accuracy.reason, "insufficient_training_history");
  assert.equal(result.accuracy.mae, null);
  assert.equal(result.accuracy.within_threshold, null);
});

test("buildUtilForecast extrapolates a linear trend regardless of history length", () => {
  const result = buildUtilForecast([
    { date: "2026-01-01", value: 10 },
    { date: "2026-01-02", value: 20 },
    { date: "2026-01-03", value: 30 },
  ]);
  assert.equal(result.method, "linear_regression");
  assert.equal(result.predictedTomorrow, 40);
});

test("buildUtilForecast clamps regression predictions to the valid range", () => {
  const aboveRange = buildUtilForecast(
    Array.from({ length: 10 }, (_, i) => ({
      date: `2026-01-${String(i + 1).padStart(2, "0")}`,
      value: (i + 1) * 10,
    })),
  );
  assert.equal(aboveRange.predictedTomorrow, 100);

  const belowRange = buildUtilForecast([
    { date: "2026-01-01", value: 20 },
    { date: "2026-01-02", value: 10 },
    { date: "2026-01-03", value: 0 },
  ]);
  assert.equal(belowRange.predictedTomorrow, 0);
});

function addDays(date, days) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}
