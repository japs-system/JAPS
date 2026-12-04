const test = require("node:test");
const assert = require("node:assert/strict");
const {
  EXPENSE_COLUMNS,
  buildMonthlyBusReport,
} = require("./monthlyBusReport");

test("monthly bus report creates every day and aggregates listed expenses and revenue", () => {
  const report = buildMonthlyBusReport(
    [
      {
        date: "2026-02-01",
        gross_income: "1200.00",
        cash_received: "900.00",
        net_collection: "700.00",
        cash_deposit: "100.00",
        RemittanceExpenses: [
          { expense_type: "officer", amount: "20.00" },
          { expense_type: "diesel", amount: "100.00" },
          { expense_type: "miscellaneous", amount: "500.00" },
        ],
      },
      {
        date: "2026-02-01",
        gross_income: "300.00",
        cash_received: "250.00",
        net_collection: "200.00",
        cash_deposit: "50.00",
        RemittanceExpenses: [
          { expense_type: "parking", amount: "10.00" },
        ],
      },
      {
        date: "2026-02-02",
        gross_income: "100.00",
        cash_received: null,
        net_collection: "80.00",
        cash_deposit: "20.00",
        RemittanceExpenses: [],
      },
    ],
    "2026-02",
  );

  assert.equal(report.days.length, 28);
  assert.deepEqual(report.days[0], {
    date: "2026-02-01",
    day: 1,
    grossIncome: 1500,
    expenses: {
      officer: 20,
      toll_fees: 0,
      parking: 10,
      ppa: 0,
      washing: 0,
      diesel: 50,
      caller_grand_terminal: 0,
      caller_calamba_terminal: 0,
    },
    remittance: 1150,
    totalExpenses: 80,
    totalRevenue: 1050,
  });
  assert.equal(report.days[1].date, "2026-02-02");
  assert.equal(report.days[1].day, 2);
  assert.equal(report.days[1].remittance, 0);
  assert.deepEqual(report.totals, { totalExpenses: 80, totalRevenue: 1150 });
  assert.equal(EXPENSE_COLUMNS.some(([type]) => type === "miscellaneous"), false);
  assert.equal(EXPENSE_COLUMNS.find(([type]) => type === "officer")[1], "Officer");
});
