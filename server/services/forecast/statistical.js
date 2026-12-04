const { SLR } = require("ml-regression");

function linearRegression(points) {
  const mean = points.length
    ? points.reduce((sum, point) => sum + point.y, 0) / points.length
    : 0;
  const xValues = new Set(points.map((point) => point.x));

  if (points.length < 2 || xValues.size < 2) {
    return {
      slope: 0,
      intercept: mean,
      predict: () => mean,
    };
  }

  const model = new SLR(
    points.map((point) => point.x),
    points.map((point) => point.y),
  );
  return {
    slope: model.slope,
    intercept: model.intercept,
    predict: (x) => model.predict(x),
  };
}

function computeSeasonalFactors(rows) {
  const dowTotals = Array(7).fill(0);
  const dowCounts = Array(7).fill(0);
  for (const r of rows) {
    const dow = new Date(`${r.date}T00:00:00`).getDay();
    dowTotals[dow] += r.value;
    dowCounts[dow]++;
  }
  const dowAvg = dowTotals.map((t, i) => (dowCounts[i] > 0 ? t / dowCounts[i] : 0));
  const globalAvg = dowAvg.reduce((s, v) => s + v, 0) / 7 || 1;
  return dowAvg.map((v) => v / globalAvg);
}

module.exports = { linearRegression, computeSeasonalFactors };
