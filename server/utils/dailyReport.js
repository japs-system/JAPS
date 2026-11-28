const EXPENSE_TYPES = require("../models/expenseTypes");

const numeric = (value) => Number(value) || 0;

function dailyCrewName(user) {
  if (!user) return "";
  const lastName = String(user.last_name || "").trim();
  const firstInitial = String(user.first_name || "").trim().charAt(0);
  return [lastName, firstInitial ? `${firstInitial}.` : ""].filter(Boolean).join(" ");
}

function aggregateDailyBusTotals(rows) {
  const totalsByBus = new Map();
  rows.forEach((remittance) => {
    let totals = totalsByBus.get(remittance.bus_id);
    if (!totals) {
      totals = {
        grossIncome: 0,
        remittance: 0,
        expenses: Object.fromEntries(EXPENSE_TYPES.map((type) => [type, 0])),
      };
      totalsByBus.set(remittance.bus_id, totals);
    }

    totals.grossIncome += numeric(remittance.gross_income);
    if (remittance.cash_received !== null && remittance.cash_received !== undefined) {
      totals.remittance += numeric(remittance.cash_received);
    }
    (remittance.RemittanceExpenses || []).forEach((expense) => {
      if (Object.hasOwn(totals.expenses, expense.expense_type)) {
        totals.expenses[expense.expense_type] += numeric(expense.amount);
      }
    });
  });
  return totalsByBus;
}

function dailyExpenseAmount(totals, expenseType) {
  const amount = totals.expenses[expenseType] || 0;
  return expenseType === "diesel" ? amount / 2 : amount;
}

module.exports = { aggregateDailyBusTotals, dailyCrewName, dailyExpenseAmount };
