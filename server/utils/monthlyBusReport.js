const EXPENSE_COLUMNS = [
  ["officer", "Officer"],
  ["toll_fees", "Toll Fees"],
  ["parking", "Parking"],
  ["ppa", "PPA"],
  ["washing", "Bus Washing"],
  ["diesel", "Diesel (Half)"],
  ["caller_grand_terminal", "Caller (Grand Terminal)"],
  ["caller_calamba_terminal", "Caller (Calamba Terminal)"],
  ["miscellaneous", "Miscellaneous"],
];

const numeric = (value) => Number(value) || 0;

function buildMonthlyBusReport(remittances, month) {
  const [year, monthNumber] = month.split("-").map(Number);
  const dayCount = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const days = Array.from({ length: dayCount }, (_, index) => {
    const day = String(index + 1).padStart(2, "0");
    const expenses = Object.fromEntries(EXPENSE_COLUMNS.map(([type]) => [type, 0]));
    return {
      date: `${month}-${day}`,
      day: index + 1,
      grossIncome: 0,
      expenses,
      driverCommission: 0,
      conductorCommission: 0,
      bonusAllowance: 0,
      otherDeductions: 0,
      cashDeposit: 0,
      netCollection: 0,
      remittance: 0,
      totalExpenses: 0,
      totalRevenue: 0,
    };
  });
  const dayByDate = new Map(days.map((day) => [day.date, day]));

  for (const remittance of remittances) {
    const date =
      typeof remittance.date === "string"
        ? remittance.date.slice(0, 10)
        : new Date(remittance.date).toISOString().slice(0, 10);
    const day = dayByDate.get(date);
    if (!day) continue;

    day.grossIncome += numeric(remittance.gross_income);
    day.driverCommission += numeric(remittance.driver_commission);
    day.conductorCommission += numeric(remittance.conductor_commission);
    day.bonusAllowance += numeric(remittance.bonus_allowance);
    day.otherDeductions += numeric(remittance.other_deductions);
    day.cashDeposit += numeric(remittance.cash_deposit);
    day.netCollection += numeric(remittance.net_collection);
    day.remittance += numeric(remittance.cash_received);
    day.totalRevenue += numeric(remittance.net_collection) + numeric(remittance.cash_deposit);

    for (const expense of remittance.RemittanceExpenses ?? []) {
      if (!Object.hasOwn(day.expenses, expense.expense_type)) continue;
      const amount = numeric(expense.amount);
      day.expenses[expense.expense_type] +=
        expense.expense_type === "diesel" ? amount / 2 : amount;
    }

    day.totalExpenses = EXPENSE_COLUMNS.reduce(
      (total, [type]) => total + day.expenses[type],
      0,
    );
  }

  return {
    days,
    totals: days.reduce(
      (totals, day) => ({
        driverCommission: totals.driverCommission + day.driverCommission,
        conductorCommission: totals.conductorCommission + day.conductorCommission,
        bonusAllowance: totals.bonusAllowance + day.bonusAllowance,
        otherDeductions: totals.otherDeductions + day.otherDeductions,
        cashDeposit: totals.cashDeposit + day.cashDeposit,
        netCollection: totals.netCollection + day.netCollection,
        totalExpenses: totals.totalExpenses + day.totalExpenses,
        totalRevenue: totals.totalRevenue + day.totalRevenue,
      }),
      {
        driverCommission: 0,
        conductorCommission: 0,
        bonusAllowance: 0,
        otherDeductions: 0,
        cashDeposit: 0,
        netCollection: 0,
        totalExpenses: 0,
        totalRevenue: 0,
      },
    ),
  };
}

module.exports = { EXPENSE_COLUMNS, buildMonthlyBusReport };
