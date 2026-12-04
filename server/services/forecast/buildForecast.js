const { MultivariateLinearRegression } = require("ml-regression");
const { linearRegression, computeSeasonalFactors } = require("./statistical");

const LAG_DAYS = 56;
const HORIZON_DAYS = 7;
const TRAINING_RATIO = 0.8;
const DAY_OF_WEEK_FEATURES = [1, 2, 3, 4, 5, 6];
const FEATURE_COUNT = LAG_DAYS + 1 + DAY_OF_WEEK_FEATURES.length;
const MIN_TRAINING_SAMPLES = FEATURE_COUNT + 1;
const DEFAULT_RIDGE_ALPHA = 1;
const RIDGE_ALPHA_CANDIDATES = [0.01, 0.1, 1, 10, 100, 1000];
const NMAE_TARGET_PERCENT = 15;
const FEATURE_EPSILON = 1e-10;
const PAYDAY_DAYS = new Set([1, 15, 16, 30, 31]);

function parseDateOnly(date) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`Invalid forecast date: ${date}`);
  }
  return parsed;
}

function toDateOnlyString(date) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date, days) {
  const result = parseDateOnly(date);
  result.setUTCDate(result.getUTCDate() + days);
  return toDateOnlyString(result);
}

function createFeatureVector(historyValues, targetDate) {
  if (historyValues.length < LAG_DAYS) {
    throw new RangeError(`Forecast features require ${LAG_DAYS} prior days.`);
  }

  const features = [];
  for (let lag = 1; lag <= LAG_DAYS; lag++) {
    features.push(historyValues[historyValues.length - lag]);
  }

  const date = parseDateOnly(targetDate);
  const dayOfMonth = date.getUTCDate();
  features.push(PAYDAY_DAYS.has(dayOfMonth) ? 1 : 0);

  const dayOfWeek = date.getUTCDay();
  for (const day of DAY_OF_WEEK_FEATURES) {
    features.push(dayOfWeek === day ? 1 : 0);
  }
  return features;
}

function createTrainingExamples(rows, endExclusive = rows.length) {
  const examples = [];
  for (let targetIndex = LAG_DAYS; targetIndex < endExclusive; targetIndex++) {
    const historyValues = rows
      .slice(targetIndex - LAG_DAYS, targetIndex)
      .map((row) => row.value);
    examples.push({
      features: createFeatureVector(historyValues, rows[targetIndex].date),
      target: rows[targetIndex].value,
      targetIndex,
    });
  }
  return examples;
}

function fitModel(examples, ridgeAlpha = DEFAULT_RIDGE_ALPHA) {
  if (examples.length < MIN_TRAINING_SAMPLES) return null;

  const means = Array(FEATURE_COUNT).fill(0);
  for (const example of examples) {
    for (let column = 0; column < FEATURE_COUNT; column++) {
      means[column] += example.features[column] / examples.length;
    }
  }

  const scales = Array(FEATURE_COUNT).fill(0);
  for (const example of examples) {
    for (let column = 0; column < FEATURE_COUNT; column++) {
      scales[column] +=
        ((example.features[column] - means[column]) ** 2) / examples.length;
    }
  }
  const activeFeatures = Array(FEATURE_COUNT).fill(false);
  for (let column = 0; column < FEATURE_COUNT; column++) {
    scales[column] = Math.sqrt(scales[column]);
    activeFeatures[column] = scales[column] > FEATURE_EPSILON;
    if (!activeFeatures[column]) scales[column] = 1;
  }

  const normalize = (features) =>
    features.map((value, column) =>
      activeFeatures[column] ? (value - means[column]) / scales[column] : 0,
    );
  const targetMean =
    examples.reduce((sum, example) => sum + example.target, 0) / examples.length;
  const targetScale =
    Math.sqrt(
      examples.reduce(
        (sum, example) => sum + (example.target - targetMean) ** 2,
        0,
      ) / examples.length,
    ) || 1;
  const designRows = examples.map((example) => [
    ...normalize(example.features),
    1,
  ]);
  // Augmented rows apply L2 regularization to lag/calendar weights, not the intercept.
  const penaltyRows = Array.from({ length: FEATURE_COUNT }, (_, column) => {
    const row = Array(FEATURE_COUNT + 1).fill(0);
    row[column] = Math.sqrt(ridgeAlpha);
    return row;
  });
  const model = new MultivariateLinearRegression(
    [...designRows, ...penaltyRows],
    [
      ...examples.map((example) => [
        (example.target - targetMean) / targetScale,
      ]),
      ...penaltyRows.map(() => [0]),
    ],
    { intercept: false, statistics: false },
  );

  return {
    predict(features) {
      const prediction =
        model.predict([...normalize(features), 1])[0] * targetScale +
        targetMean;
      if (!Number.isFinite(prediction)) {
        throw new Error("Linear regression produced a non-finite forecast.");
      }
      return Math.max(0, Math.round(prediction));
    },
  };
}

function selectRidgeAlpha(rows, trainingEnd) {
  const innerSplitIndex = Math.floor(trainingEnd * TRAINING_RATIO);
  const innerTrainingExamples = createTrainingExamples(rows, innerSplitIndex);
  if (innerTrainingExamples.length < MIN_TRAINING_SAMPLES) {
    return DEFAULT_RIDGE_ALPHA;
  }

  let bestAlpha = DEFAULT_RIDGE_ALPHA;
  let bestMae = Infinity;
  const innerRows = rows.slice(0, trainingEnd);
  for (const alpha of RIDGE_ALPHA_CANDIDATES) {
    const model = fitModel(innerTrainingExamples, alpha);
    const evaluation = evaluateSevenDayForecast(
      innerRows,
      innerSplitIndex,
      model,
    );
    if (evaluation.available && evaluation.mae < bestMae) {
      bestAlpha = alpha;
      bestMae = evaluation.mae;
    }
  }
  return bestAlpha;
}

function forecastWindow(model, history, daysAhead = HORIZON_DAYS) {
  if (!history.length || !model) return [];

  const historyValues = history.map((row) => row.value);
  let lastDate = history[history.length - 1].date;
  const predictions = [];

  for (let step = 0; step < daysAhead; step++) {
    const date = addDays(lastDate, 1);
    const predicted = model.predict(createFeatureVector(historyValues, date));
    predictions.push({ date, predicted });
    historyValues.push(predicted);
    if (historyValues.length > LAG_DAYS) historyValues.shift();
    lastDate = date;
  }
  return predictions;
}

function unavailableAccuracy(rows, splitIndex, reason) {
  return {
    available: false,
    reason,
    mae: null,
    nmae_percent: null,
    within_threshold: null,
    train_days: splitIndex,
    train_samples: Math.max(0, splitIndex - LAG_DAYS),
    holdout_days: Math.max(0, rows.length - splitIndex),
    forecast_windows: 0,
    evaluated_days: 0,
    training_end_date: rows[splitIndex - 1]?.date ?? null,
    test_start_date: rows[splitIndex]?.date ?? null,
    evaluated_through: null,
  };
}

function evaluateSevenDayForecast(rows, splitIndex, model) {
  let absoluteError = 0;
  let actualTotal = 0;
  let evaluatedDays = 0;
  let forecastWindows = 0;

  for (
    let origin = splitIndex;
    origin + HORIZON_DAYS <= rows.length;
    origin += HORIZON_DAYS
  ) {
    const predictions = forecastWindow(model, rows.slice(0, origin));
    for (let day = 0; day < HORIZON_DAYS; day++) {
      const actual = rows[origin + day].value;
      absoluteError += Math.abs(predictions[day].predicted - actual);
      actualTotal += actual;
      evaluatedDays++;
    }
    forecastWindows++;
  }

  if (!evaluatedDays) {
    return unavailableAccuracy(rows, splitIndex, "insufficient_holdout");
  }

  const mae = absoluteError / evaluatedDays;
  const meanActual = actualTotal / evaluatedDays;
  const nmaePercent =
    meanActual > 0 ? (mae / meanActual) * 100 : null;
  return {
    available: true,
    reason: null,
    mae: Number(mae.toFixed(2)),
    nmae_percent:
      nmaePercent === null ? null : Number(nmaePercent.toFixed(2)),
    within_threshold:
      nmaePercent === null ? null : nmaePercent <= NMAE_TARGET_PERCENT,
    train_days: splitIndex,
    train_samples: splitIndex - LAG_DAYS,
    holdout_days: rows.length - splitIndex,
    forecast_windows: forecastWindows,
    evaluated_days: evaluatedDays,
    training_end_date: rows[splitIndex - 1]?.date ?? null,
    test_start_date: rows[splitIndex]?.date ?? null,
    evaluated_through: rows[splitIndex + evaluatedDays - 1]?.date ?? null,
  };
}

function buildDailyForecast(rows, { daysAhead = HORIZON_DAYS } = {}) {
  const splitIndex = Math.floor(rows.length * TRAINING_RATIO);
  const ridgeAlpha = selectRidgeAlpha(rows, splitIndex);
  const trainingExamples = createTrainingExamples(rows, splitIndex);
  const validationModel = fitModel(trainingExamples, ridgeAlpha);
  const accuracy = validationModel
    ? evaluateSevenDayForecast(rows, splitIndex, validationModel)
    : unavailableAccuracy(rows, splitIndex, "insufficient_training_history");
  accuracy.ridge_alpha = ridgeAlpha;

  const finalModel = fitModel(createTrainingExamples(rows), ridgeAlpha);
  const predictions = finalModel
    ? forecastWindow(finalModel, rows, daysAhead)
    : [];

  console.log("===== SEVEN-DAY FORECAST EVALUATION =====");
  console.log(JSON.stringify(accuracy, null, 2));
  
  return {
    method: "ridge_regularized_multivariate_linear_regression",
    predictions,
    seasonalFactors: computeSeasonalFactors(rows),
    accuracy,
  };
}

function buildUtilForecast(rows) {
  const lr = linearRegression(rows.map((r, i) => ({ x: i, y: r.value })));
  const predictedTomorrow = Math.max(
    0,
    Math.min(100, Math.round(lr.predict(rows.length))),
  );
  return { method: "linear_regression", predictedTomorrow };
}

module.exports = {
  buildDailyForecast,
  buildUtilForecast,
  createFeatureVector,
  isPayday: (date) => PAYDAY_DAYS.has(parseDateOnly(date).getUTCDate()),
};
