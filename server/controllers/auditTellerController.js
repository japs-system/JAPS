const {
  Trip,
  BusModel,
  Route,
  User,
  Remittance,
  RemittanceExpense,
  Ticket,
} = require("../models");
const { fullName, sendRemittanceStatusEmail } = require("../config/mailer");
const { createNotification, notifyOwners } = require("../services/notificationService");
const { sendEmailBatch } = require("../utils/emailDelivery");
const {
  calculateCommissions,
  calculateTotalExpenses,
  calculateTotalLess,
} = require("../utils/remittanceCalculations");

// Fire-and-forget wrapper: a failed email/notification must never break the real action.
const notify = (promise) => promise.catch((err) => console.error("Notification failed:", err));

const peso = (n) =>
  `₱${Number(n).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// Cash received: -999,999.99 to 999,999.99, at most 2 decimal places.
const MAX_CASH_RECEIVED = 999999.99;

// Converts the teller's "cash received" input to a number, or null when empty.
// Returns undefined when the value is invalid or outside the supported range.
const parseCashReceived = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > MAX_CASH_RECEIVED) return undefined;
  return Math.round(n * 100) / 100; // 2 decimal places
};

// Tells the owner(s) how a remittance was reviewed, and flags a cash shortage/overage.
// (The conductor is notified separately in approve/reject.)
const notifyOwnersOfReview = (remittance, status, tellerId, cashReceived) =>
  notify(
    (async () => {
      const teller = await User.findByPk(tellerId);
      const who = teller ? fullName(teller) : "The audit teller";
      const bus = remittance.BusModel?.bus_number ?? remittance.bus_id;
      const approved = status === "approved";

      await notifyOwners({
        type: `remittance_${status}`,
        title: approved ? "Remittance approved" : "Remittance rejected",
        message: `${who} ${approved ? "approved" : "rejected"} the remittance for Bus ${bus} (${remittance.date}).`,
        link: `/owner/remittances/${remittance.id}`,
      });

      if (cashReceived !== null) {
        const expected = Number(remittance.net_collection) + Number(remittance.cash_deposit);
        const diff = Math.round((cashReceived - expected) * 100) / 100;
        if (diff !== 0) {
          await notifyOwners({
            type: "cash_discrepancy",
            title: diff < 0 ? "Cash short" : "Cash over",
            message: `Bus ${bus} (${remittance.date}): received ${peso(cashReceived)} against ${peso(expected)} total revenue, ${diff < 0 ? "short" : "over"} by ${peso(Math.abs(diff))}.`,
            link: `/owner/remittances/${remittance.id}`,
          });
        }
      }
    })(),
  );

// GET /api/audit-teller/stats
// Get dashboard statistics
const getStats = async (req, res) => {
  try {
    const pending = await Remittance.count({ where: { status: "submitted" } });
    const approved = await Remittance.count({ where: { status: "approved" } });
    const rejected = await Remittance.count({ where: { status: "rejected" } });
    const total = await Remittance.count();

    return res.json({ pending, approved, rejected, total });
  } catch (error) {
    console.error("Error fetching stats:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// GET /api/audit-teller/remittances
// Get all remittances with filters
const getRemittances = async (req, res) => {
  try {
    const remittances = await Remittance.findAll({
      include: [
        {
          model: BusModel,
          attributes: ["id", "bus_number", "plate_number"],
        },
        {
          model: User,
          as: "driver",
          attributes: ["id", "first_name", "last_name", "employee_id"],
        },
        {
          model: User,
          as: "conductor",
          attributes: ["id", "first_name", "last_name", "employee_id"],
        },
        {
          model: User,
          as: "approver",
          attributes: ["id", "first_name", "last_name"],
        },
      ],
      order: [["submitted_at", "DESC"]],
    });
    return res.json(remittances);
  } catch (error) {
    console.error("Error fetching remittances:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// GET /api/audit-teller/remittances/:id
// Get a single remittance with full details
const getRemittanceById = async (req, res) => {
  try {
    const { id } = req.params;
    const remittance = await Remittance.findByPk(id, {
      include: [
        {
          model: BusModel,
          attributes: ["id", "bus_number", "plate_number"],
        },
        {
          model: User,
          as: "driver",
          attributes: ["id", "first_name", "last_name", "employee_id"],
        },
        {
          model: User,
          as: "conductor",
          attributes: ["id", "first_name", "last_name", "employee_id"],
        },
        {
          model: User,
          as: "approver",
          attributes: ["id", "first_name", "last_name"],
        },
        {
          model: RemittanceExpense,
          attributes: ["id", "expense_type", "amount"],
        },
        {
          model: Trip,
          attributes: [
            "id",
            "trip_number",
            "departure_time",
            "grand_total",
            "ticket_number_start",
            "ticket_number_end",
          ],
          include: [
            {
              model: Route,
              attributes: ["id", "route_type", "special_type", "origin", "destination"],
            },
            {
              model: Ticket,
              where: { status: "issued" },
              required: false,
              attributes: [
                "id",
                "ticket_number",
                "category",
                "passengers",
                "passenger_count",
                "boarding_point",
                "boarding_km",
                "dropping_point",
                "dropping_km",
                "distance_km",
                "fare",
                "issued_at",
              ],
            },
          ],
        },
      ],
    });

    if (!remittance) {
      return res.status(404).json({ message: "Remittance not found." });
    }

    // Sort each trip's tickets by ticket_number for a readable audit trail.
    for (const trip of remittance.Trips) {
      trip.Tickets.sort((a, b) => Number(a.ticket_number) - Number(b.ticket_number));
    }

    return res.json(remittance);
  } catch (error) {
    console.error("Error fetching remittance:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// PUT /api/audit-teller/remittances/:id
// Update (correct) a submitted remittance — recalculates derived totals
const updateRemittance = async (req, res) => {
  try {
    const { id } = req.params;
    const remittance = await Remittance.findByPk(id);
    if (!remittance)
      return res.status(404).json({ message: "Remittance not found." });
    if (remittance.status === "approved") {
      return res
        .status(400)
        .json({ message: "Cannot edit an already-approved remittance." });
    }

    const {
      gross_income,
      bonus_allowance,
      other_deductions,
      cash_deposit,
      driver_officer_share,
      conductor_officer_share,
      teller_remarks,
    } = req.body;

    const expenses = await RemittanceExpense.findAll({
      where: { remittance_id: remittance.id },
    });
    const totalExpenses = calculateTotalExpenses(expenses);
    const netGross = Number(gross_income) - totalExpenses;
    const commissions = calculateCommissions(netGross);
    const totalLess = calculateTotalLess({
      expenses,
      ...commissions,
      bonus_allowance,
      other_deductions,
      cash_deposit,
      driver_officer_share,
      conductor_officer_share,
    });
    const netCollection = netGross - totalLess;

    await remittance.update({
      gross_income,
      total_expenses: totalExpenses,
      net_gross: netGross,
      ...commissions,
      bonus_allowance: bonus_allowance || 0,
      other_deductions: other_deductions || 0,
      cash_deposit,
      total_less: totalLess,
      net_collection: netCollection,
      driver_officer_share: driver_officer_share || 0,
      conductor_officer_share: conductor_officer_share || 0,
      teller_remarks: teller_remarks || null,
    });

    return res.json(remittance);
  } catch (error) {
    console.error("Error updating remittance:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// PUT /api/audit-teller/remittances/:id/approve
// Approve a remittance. Body: { cash_received }
const approveRemittance = async (req, res) => {
  try {
    const { id } = req.params;
    const auditTellerId = req.user.id;

    const cashReceived = parseCashReceived(req.body.cash_received);
    if (cashReceived === undefined) {
      return res.status(400).json({ message: "Cash received must be 0 to 999,999.99." });
    }

    const remittance = await Remittance.findByPk(id, {
      include: [
        { model: BusModel, attributes: ["id", "bus_number"] },
        { model: User, as: "driver", attributes: ["id", "first_name", "last_name", "email"] },
        { model: User, as: "conductor", attributes: ["id", "first_name", "last_name", "email"] },
      ],
    });
    if (!remittance) {
      return res.status(404).json({ message: "Remittance not found." });
    }

    await remittance.update({
      status: "approved",
      approved_by: auditTellerId,
      approved_at: new Date(),
      cash_received: cashReceived,
    });

    await sendEmailBatch(
      [remittance.driver, remittance.conductor]
        .filter(Boolean)
        .map((user) => ({
          send: () =>
            sendRemittanceStatusEmail({
              to: user.email,
              name: fullName(user),
              status: "approved",
              date: remittance.date,
              busLabel: remittance.BusModel?.bus_number ?? "",
            }),
        })),
      "Remittance approval email",
    );

    // In-app notifications: the conductor's and driver's bells, then the owner(s).
    await createNotification({
      userId: remittance.conductor_id,
      type: "remittance_approved",
      title: "Remittance approved",
      message: `Your remittance for Bus ${remittance.BusModel?.bus_number ?? ""} on ${remittance.date} was approved.`,
      link: "/conductor/remittances",
    });
    if (remittance.driver_id) {
      await createNotification({
        userId: remittance.driver_id,
        type: "remittance_approved",
        title: "Remittance approved",
        message: `The remittance for Bus ${remittance.BusModel?.bus_number ?? ""} on ${remittance.date} was approved.`,
        link: "/driver/remittances",
      });
    }
    notifyOwnersOfReview(remittance, "approved", auditTellerId, cashReceived);

    return res.json(remittance);
  } catch (error) {
    console.error("Error approving remittance:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// PUT /api/audit-teller/remittances/:id/reject
// Reject a remittance. Body: { reason, cash_received }
const rejectRemittance = async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const auditTellerId = req.user.id;

    const cashReceived = parseCashReceived(req.body.cash_received);
    if (cashReceived === undefined) {
      return res.status(400).json({ message: "Cash received must be 0 to 999,999.99." });
    }

    const remittance = await Remittance.findByPk(id, {
      include: [
        { model: BusModel, attributes: ["id", "bus_number"] },
        { model: User, as: "driver", attributes: ["id", "first_name", "last_name", "email"] },
        { model: User, as: "conductor", attributes: ["id", "first_name", "last_name", "email"] },
      ],
    });
    if (!remittance) {
      return res.status(404).json({ message: "Remittance not found." });
    }

    await remittance.update({
      status: "rejected",
      approved_by: auditTellerId,
      approved_at: new Date(),
      teller_remarks: reason || null,
      cash_received: cashReceived,
    });

    await sendEmailBatch(
      [remittance.driver, remittance.conductor]
        .filter(Boolean)
        .map((user) => ({
          send: () =>
            sendRemittanceStatusEmail({
              to: user.email,
              name: fullName(user),
              status: "rejected",
              date: remittance.date,
              busLabel: remittance.BusModel?.bus_number ?? "",
              reason,
            }),
        })),
      "Remittance rejection email",
    );

    // In-app notifications: the conductor's and driver's bells, then the owner(s).
    await createNotification({
      userId: remittance.conductor_id,
      type: "remittance_rejected",
      title: "Remittance rejected",
      message: `Your remittance for Bus ${remittance.BusModel?.bus_number ?? ""} on ${remittance.date} was rejected.${reason ? " Reason: " + reason : ""}`,
      link: "/conductor/remittances",
    });
    if (remittance.driver_id) {
      await createNotification({
        userId: remittance.driver_id,
        type: "remittance_rejected",
        title: "Remittance rejected",
        message: `The remittance for Bus ${remittance.BusModel?.bus_number ?? ""} on ${remittance.date} was rejected.${reason ? " Reason: " + reason : ""}`,
        link: "/driver/remittances",
      });
    }
    notifyOwnersOfReview(remittance, "rejected", auditTellerId, cashReceived);

    return res.json(remittance);
  } catch (error) {
    console.error("Error rejecting remittance:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

module.exports = {
  getStats,
  getRemittances,
  getRemittanceById,
  updateRemittance,
  approveRemittance,
  rejectRemittance,
};