const test = require("node:test");
const assert = require("node:assert/strict");
const {
  aggregateDailyBusTotals,
  dailyCrewName,
  dailyExpenseAmount,
} = require("./dailyReport");

test("daily report totals gross income and expenses per bus", () => {
  const totals = aggregateDailyBusTotals([
    {
      bus_id: 7,
      gross_income: "1200.00",
      net_gross: "900.00",
      cash_received: "800.00",
      RemittanceExpenses: [
        { expense_type: "officer", amount: "20" },
        { expense_type: "diesel", amount: "100" },
        { expense_type: "caller_grand_terminal", amount: "30" },
      ],
    },
    {
      bus_id: 7,
      gross_income: "500",
      cash_received: null,
      RemittanceExpenses: [
        { expense_type: "officer", amount: "10" },
        { expense_type: "miscellaneous", amount: "5" },
      ],
    },
    { bus_id: 8, gross_income: "250", cash_received: "200", RemittanceExpenses: [] },
  ]);

  assert.equal(totals.get(7).grossIncome, 1700);
  assert.equal(totals.get(7).remittance, 800);
  assert.equal(totals.get(7).expenses.officer, 30);
  assert.equal(totals.get(7).expenses.caller_grand_terminal, 30);
  assert.equal(totals.get(7).expenses.miscellaneous, 5);
  assert.equal(totals.get(8).grossIncome, 250);
});

test("daily report uses half of the entered diesel expense", () => {
  const totals = { expenses: { diesel: 101, parking: 12 } };
  assert.equal(dailyExpenseAmount(totals, "diesel"), 50.5);
  assert.equal(dailyExpenseAmount(totals, "parking"), 12);
});

test("daily report crew names use last name and first-name initial", () => {
  assert.equal(dailyCrewName({ first_name: "Maria Clara", last_name: "Santos" }), "Santos M.");
  assert.equal(dailyCrewName(null), "");
});
