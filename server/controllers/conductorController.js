const { Op } = require("sequelize");
const {
  Trip,
  BusModel,
  Route,
  RouteStop,
  FareSettings,
  User,
  PassengerCount,
  Ticket,
  Remittance,
  RemittanceExpense,
  sequelize,
} = require("../models");
const EXPENSE_TYPES = require("../models/expenseTypes");
const {
  fullName,
  sendRemittanceSubmittedEmail,
  sendRemittanceReceiptEmail,
} = require("../config/mailer");

const { findRemittanceDetail } = require("../services/remittance/findRemittanceDetail");
const { routeLabel } = require("../utils/routeLabel");
const {
  isValidDateKey,
  manilaDateKey,
  manilaDayBounds,
} = require("../utils/manilaTime");
const {
  createNotification,
  notifyOwners,
  notifyRoles,
} = require("../services/notificationService");
const {
  calculateCommissions,
  calculateTotalExpenses,
  calculateTotalLess,
} = require("../utils/remittanceCalculations");
const { toManualTicketRow } = require("../utils/manualTicket");
const { sendEmailBatch } = require("../utils/emailDelivery");

// Fire-and-forget wrapper: a failed email/notification must never break the real action.
const notify = (promise) => promise.catch((err) => console.error("Notification failed:", err));

const peso = (n) =>
  `₱${Number(n).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// A remittance amount: 0 up to 99,999.99 (5 digits), at most 2 decimal places.
const MAX_REMITTANCE_AMOUNT = 99999.99;
const isValidRemittanceAmount = (n) =>
  Number.isFinite(n) && n >= 0 && n <= MAX_REMITTANCE_AMOUNT && Math.round(n * 100) / 100 === n;

// Emails the conductor a confirmation + summary of the remittance they just (re)submitted.
const notifyConductorOfSubmission = (remittance, isResubmission) =>
  notify(
    (async () => {
      const [bus, conductor] = await Promise.all([
        BusModel.findByPk(remittance.bus_id),
        User.findByPk(remittance.conductor_id),
      ]);
      if (!conductor) return;
      await sendRemittanceReceiptEmail({ 
        to: conductor.email,
        name: fullName(conductor),
        busLabel: bus?.bus_number ?? String(remittance.bus_id),
        remittance,
        isResubmission,
      });
    })(),
  );

// ── In-app notifications ────────────────────────────────────────────────────

const TRIP_EVENTS = {
  ongoing: { type: "trip_started", title: "Trip started", verb: "started" },
  completed: { type: "trip_completed", title: "Trip completed", verb: "completed" },
  cancelled: { type: "trip_cancelled", title: "Trip cancelled", verb: "cancelled" },
};

// Tells the owner(s) when a trip starts, completes or is cancelled.
const notifyOwnersOfTrip = (trip, status, conductorId) =>
  notify(
    (async () => {
      const event = TRIP_EVENTS[status];
      if (!event) return;

      const full = await Trip.findByPk(trip.id, {
        include: [
          { model: BusModel, attributes: ["bus_number"] },
          {
            model: Route,
            attributes: ["id", "route_type", "special_type", "origin", "destination"],
          },
          { model: User, as: "driver", attributes: ["first_name", "last_name"] },
          { model: User, as: "conductor", attributes: ["first_name", "last_name"] },
        ],
      });
      const conductor = full?.conductor ?? (await User.findByPk(conductorId));

      const route = routeLabel(full?.Route);
      const bus = full?.BusModel?.bus_number ?? trip.bus_id;

      let extra = "";
      if (status === "ongoing") {
        const driverName = full?.driver ? fullName(full.driver) : "—";
        const conductorName = conductor ? fullName(conductor) : "—";
        extra = ` Driver: ${driverName}. Conductor: ${conductorName}.`;
      }
      if (status === "completed") extra = ` Revenue ${peso(trip.grand_total)}.`;

      await notifyOwners({
        type: event.type,
        title: `${event.title}: Trip #${trip.trip_number}`,
        message: `${conductor ? fullName(conductor) : "A conductor"} ${event.verb} trip #${trip.trip_number}${route ? ` (${route})` : ""} on Bus ${bus}.${extra}`,
        link: "/owner/schedules",
      });
    })(),
  );

// Tells the owner(s) and audit teller(s) that a remittance needs review.
const notifyReviewersOfSubmission = (remittance, isResubmission) =>
  notify(
    (async () => {
      const [bus, conductor] = await Promise.all([
        BusModel.findByPk(remittance.bus_id),
        User.findByPk(remittance.conductor_id),
      ]);
      const payload = {
        type: isResubmission ? "remittance_resubmitted" : "remittance_submitted",
        title: isResubmission ? "Remittance resubmitted" : "Remittance submitted",
        message: `${conductor ? fullName(conductor) : "A conductor"} ${isResubmission ? "resubmitted" : "submitted"} the remittance for Bus ${bus?.bus_number ?? remittance.bus_id} (${remittance.date}). Net collection ${peso(remittance.net_collection)}.`,
      };
      await notifyOwners({ ...payload, link: `/owner/remittances/${remittance.id}` });
      await notifyRoles(["audit_teller"], {
        ...payload,
        link: `/audit-teller/remittances/${remittance.id}`,
      });
    })(),
  );

// GET /api/conductor/trips
// Returns completed, unremitted trips for a bus on a date (for remittance submission).
// Each trip carries `ticket_count` so the client knows which ones need manual entry.
const getAssignedTrips = async (req, res) => {
  try {
    const conductorId = req.user.id;
    const { date, busId } = req.query;

    // If date + busId provided, return unremitted trips for that bus/date
    if (date && busId) {
      if (!isValidDateKey(date)) {
        return res.status(400).json({ message: "Provide a valid date in YYYY-MM-DD format." });
      }
      const { start, endExclusive } = manilaDayBounds(date);
      const trips = await Trip.findAll({
        attributes: {
          include: [
            [
              sequelize.literal(
                '(SELECT COUNT(*) FROM tickets AS tk WHERE tk.trip_id = "Trip"."id" AND tk.status = \'issued\')',
              ),
              "ticket_count",
            ],
          ],
        },
        where: {
          bus_id: busId,
          conductor_id: conductorId,
          status: "completed",
          remittance_id: null,
          departure_time: {
            [Op.gte]: start,
            [Op.lt]: endExclusive,
          },
        },
        include: [
          { model: BusModel, attributes: ["id", "bus_number", "plate_number"] },
          {
            model: Route,
            attributes: ["id", "route_type", "special_type", "origin", "destination", "distance_km"],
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
          {
            model: User,
            as: "driver",
            attributes: ["id", "first_name", "last_name"],
          },
          {
            model: User,
            as: "conductor",
            attributes: ["id", "first_name", "last_name"],
          },
        ],
        order: [["departure_time", "ASC"]],
      });
      for (const trip of trips) {
        trip.Tickets.sort((a, b) => Number(a.ticket_number) - Number(b.ticket_number));
      }
      return res.json(trips);
    }

    // Default: return all trips assigned to conductor
    const trips = await Trip.findAll({
      attributes: {
        include: [
          [
            sequelize.literal(
              '(SELECT COALESCE(SUM(tk.passenger_count), 0) FROM tickets AS tk WHERE tk.trip_id = "Trip"."id" AND tk.status = \'issued\')',
            ),
            "ticket_passenger_count",
          ],
          [
            sequelize.literal(
              '(SELECT COALESCE(SUM(tk.passenger_count), 0) FROM tickets AS tk WHERE tk.trip_id = "Trip"."id")',
            ),
            "ticket_number_count",
          ],
        ],
      },
      where: { conductor_id: conductorId },
      include: [
        {
          model: BusModel,
          attributes: ["id", "bus_number", "plate_number", "capacity"],
        },
        {
          model: Route,
          attributes: [
            "id",
            "route_type",
            "special_type",
            "origin",
            "destination",
            "distance_km",
          ],
        },
        {
          model: User,
          as: "driver",
          attributes: ["id", "first_name", "last_name", "employee_id"],
        },
      ],
      order: [["departure_time", "DESC"]],
      limit: 500,
    });
    return res.json(trips);
  } catch (error) {
    console.error("Error fetching assigned trips:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// PUT /api/conductor/trips/:id/status
// Update trip status (scheduled -> ongoing -> completed/cancelled)
const updateTripStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const conductorId = req.user.id;

    if (!["scheduled", "ongoing", "completed", "cancelled"].includes(status)) {
      return res.status(400).json({ message: "Invalid status." });
    }

    const trip = await Trip.findOne({
      where: { id, conductor_id: conductorId },
    });
    if (!trip) {
      return res
        .status(404)
        .json({ message: "Trip not found or not assigned to you." });
    }

    const updateData = { status };
    if (status === "ongoing") {
      updateData.actual_departure_time = new Date();
      const tripDateKey = trip.departure_time
        ? manilaDateKey(trip.departure_time)
        : null;
      const tripDate = tripDateKey ? manilaDayBounds(tripDateKey) : null;
      if (!tripDate) {
        return res.status(400).json({ message: "Trip has no valid scheduled departure date." });
      }

      // Only one trip at a time: the conductor must finish the ongoing trip first.
      const ongoingTrip = await Trip.findOne({
        where: {
          conductor_id: conductorId,
          status: "ongoing",
          id: { [Op.ne]: trip.id },
        },
      });
      if (ongoingTrip) {
        return res.status(400).json({
          message: `Trip #${ongoingTrip.trip_number} is still ongoing. Mark it done before starting another trip.`,
        });
      }

      const blockers = await Trip.findAll({
        where: {
          bus_id: trip.bus_id,
          conductor_id: conductorId,
          status: "scheduled",
          departure_time: { [Op.gte]: tripDate.start, [Op.lt]: tripDate.endExclusive },
          [Op.or]: [
            { departure_time: { [Op.lt]: trip.departure_time } },
            {
              departure_time: trip.departure_time,
              trip_number: { [Op.lt]: trip.trip_number },
            },
          ],
        },
      });

      if (blockers.length > 0) {
        const blockingNums = blockers
          .map((b) => `#${b.trip_number}`)
          .join(", ");
        return res.status(400).json({
          message: `You must complete trip${blockers.length > 1 ? "s" : ""} ${blockingNums} before starting this one.`,
        });
      }
    } else if (status === "completed") {
      updateData.arrival_time = new Date();
    }

    await trip.update(updateData);
    notifyOwnersOfTrip(trip, status, conductorId);
    return res.json(trip);
  } catch (error) {
    console.error("Error updating trip status:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// GET /api/conductor/trips/:id/passenger-counts
const getTripPassengerCounts = async (req, res) => {
  try {
    const { id } = req.params;
    const conductorId = req.user.id;

    const trip = await Trip.findOne({
      where: { id, conductor_id: conductorId },
    });
    if (!trip) {
      return res.status(404).json({ message: "Trip not found." });
    }

    const counts = await PassengerCount.findAll({ where: { trip_id: id } });
    return res.json(counts);
  } catch (error) {
    console.error("Error fetching passenger counts:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// POST /api/conductor/trips/:id/passenger-counts
// Save/update passenger counts for a trip
const savePassengerCounts = async (req, res) => {
  try {
    const { id } = req.params;
    const { counts } = req.body; // Array of { category, count }
    const conductorId = req.user.id;

    const trip = await Trip.findOne({
      where: { id, conductor_id: conductorId },
    });
    if (!trip) {
      return res.status(404).json({ message: "Trip not found." });
    }

    // Delete existing passenger counts for this trip to overwrite
    await PassengerCount.destroy({ where: { trip_id: id } });

    const createdCounts = [];
    for (const item of counts) {
      const pc = await PassengerCount.create({
        trip_id: id,
        category: item.category,
        count: item.count,
      });
      createdCounts.push(pc);
    }

    return res.json(createdCounts);
  } catch (error) {
    console.error("Error saving passenger counts:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// Mirrors the discount-percent lookup in the client's autoCalculateFare() —
// kept in sync manually since there's no shared package between client/server.
const getDiscountPercent = (category, settings) => {
  switch (category) {
    case "regular":
      return Number(settings.regular_discount_percent);
    case "student":
      return Number(settings.student_discount_percent);
    case "senior_citizen":
      return Number(settings.senior_citizen_discount_percent);
    case "pwd":
      return Number(settings.pwd_discount_percent);
    case "discounted":
      return Number(settings.discounted_discount_percent);
    default:
      return 0;
  }
};

const PASSENGER_CATEGORIES = ["regular", "student", "senior_citizen", "pwd", "discounted"];

// Normalises a ticket request body into [{ category, quantity }] with quantity > 0.
// Accepts the group form `passengers: [{ category, quantity }]` and the legacy
// single-passenger form `category`. Returns null when the input is invalid.
const parsePassengerGroup = ({ passengers, category }) => {
  const raw = Array.isArray(passengers) ? passengers : category ? [{ category, quantity: 1 }] : [];
  const totals = new Map();
  for (const p of raw) {
    const quantity = Number(p?.quantity);
    if (!PASSENGER_CATEGORIES.includes(p?.category)) return null;
    if (!Number.isInteger(quantity) || quantity < 0) return null;
    if (quantity > 0) totals.set(p.category, (totals.get(p.category) ?? 0) + quantity);
  }
  if (totals.size === 0) return null;
  return [...totals].map(([cat, quantity]) => ({ category: cat, quantity }));
};

const findStopByKm = (stops, km) =>
  stops.find((s) => Math.abs(Number(s.km_from_origin) - Number(km)) < 0.01);

// GET /api/conductor/routes/:routeId/stops
// Read-only mirror of the owner's stops endpoint, reachable by a conductor
// session, so the ticketing page can populate its boarding/dropping dropdowns.
const getRouteStopsForConductor = async (req, res) => {
  const route = await Route.findByPk(req.params.routeId);
  if (!route) return res.status(404).json({ message: "Route not found." });
  if (route.route_type === "special") return res.json([]);

  const stops = await RouteStop.findAll({
    where: { route_id: route.id },
    order: [["km_from_origin", "ASC"]],
  });

  const merged = [
    { name: route.origin, km_from_origin: 0 },
    ...stops.map((s) => ({ name: s.name, km_from_origin: Number(s.km_from_origin) })),
    { name: route.destination, km_from_origin: Number(route.distance_km ?? 0) },
  ];

  return res.json(merged);
};

// POST /api/conductor/trips/:id/tickets
// Encode and print one ticket for a group of passengers travelling together
// (e.g. 1 student + 1 regular + 1 senior) — body: { boarding_km, dropping_km,
// passengers: [{ category, quantity }] }. Distance and fares are derived and
// verified server-side from the trip's route stops — the client only picks
// which two stops (by km_from_origin) the group boarded/alighted at.
const printTicket = async (req, res) => {
  const group = parsePassengerGroup(req.body);
  if (!group) {
    return res.status(400).json({
      message: "Add at least one passenger (whole numbers only, valid categories).",
    });
  }

  const transaction = await sequelize.transaction();
  try {
    const { id } = req.params;
    const { boarding_km, dropping_km } = req.body;
    const conductorId = req.user.id;

    const trip = await Trip.findOne({
      where: { id, conductor_id: conductorId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!trip) {
      await transaction.rollback();
      return res.status(404).json({ message: "Trip not found." });
    }
    if (trip.status !== "ongoing") {
      await transaction.rollback();
      return res.status(400).json({
        message: "Tickets can only be issued for ongoing trips.",
      });
    }

    const route = await Route.findByPk(trip.route_id, { transaction });
    if (!route) {
      await transaction.rollback();
      return res.status(400).json({ message: "Trip has no route assigned." });
    }
    if (route.route_type === "special") {
      await transaction.rollback();
      return res.status(400).json({
        message: "Special trips use manual collection entry in the remittance form, not ticketing.",
      });
    }
    if (!(Number(route.distance_km) > 0)) {
      await transaction.rollback();
      return res.status(400).json({
        message: "This route has no distance configured. Ask the owner to set it before issuing tickets.",
      });
    }

    const routeStops = await RouteStop.findAll({
      where: { route_id: route.id },
      transaction,
    });
    const stops = [
      { name: route.origin, km_from_origin: 0 },
      ...routeStops.map((s) => ({
        name: s.name,
        km_from_origin: Number(s.km_from_origin),
      })),
      { name: route.destination, km_from_origin: Number(route.distance_km ?? 0) },
    ];

    const boardingStop = findStopByKm(stops, boarding_km);
    const droppingStop = findStopByKm(stops, dropping_km);
    if (!boardingStop || !droppingStop) {
      await transaction.rollback();
      return res
        .status(400)
        .json({ message: "Invalid boarding/dropping point for this route." });
    }

    const distance_km = Math.abs(
      droppingStop.km_from_origin - boardingStop.km_from_origin,
    );
    if (distance_km <= 0) {
      await transaction.rollback();
      return res
        .status(400)
        .json({ message: "Boarding and dropping point must be different." });
    }

    const fareSettings = await FareSettings.findOne({
      order: [["id", "DESC"]],
      transaction,
    });
    if (!fareSettings) {
      await transaction.rollback();
      return res.status(400).json({ message: "Fare settings not configured." });
    }

    const minFare = Number(fareSettings.minimum_fare);
    const baseDistanceKm = Number(fareSettings.base_distance_km);
    const ratePerKm = Number(fareSettings.rate_per_km);
    const baseFare =
      distance_km <= baseDistanceKm
        ? minFare
        : distance_km * ratePerKm;

    const passengers = group.map(({ category, quantity }) => {
      const discountPercent = getDiscountPercent(category, fareSettings);
      const unitFare = Math.round(baseFare * (1 - discountPercent / 100));
      return {
        category,
        quantity,
        unit_fare: unitFare,
        subtotal: parseFloat((unitFare * quantity).toFixed(2)),
      };
    });
    const fare = parseFloat(passengers.reduce((sum, p) => sum + p.subtotal, 0).toFixed(2));
    const passengerCount = passengers.reduce((sum, p) => sum + p.quantity, 0);

    // Number passenger tickets consecutively; one group ticket can cover a range.
    const previousTickets = await Ticket.findAll({
      where: { trip_id: id },
      attributes: ["passenger_count"],
      order: [["id", "ASC"]],
      transaction,
    });
    const ticketNumberStart =
      previousTickets.reduce((sum, ticket) => sum + Number(ticket.passenger_count || 0), 0) + 1;
    const ticketNumberEnd = ticketNumberStart + passengerCount - 1;
    const ticketNumber =
      ticketNumberStart === ticketNumberEnd
        ? String(ticketNumberStart)
        : `${ticketNumberStart}-${ticketNumberEnd}`;

    // 2. Create one ticket record for the whole group
    const ticket = await Ticket.create(
      {
        trip_id: id,
        ticket_number: ticketNumber,
        category: passengers.length === 1 ? passengers[0].category : null,
        passengers,
        passenger_count: passengerCount,
        boarding_point: boardingStop.name,
        boarding_km: boardingStop.km_from_origin,
        dropping_point: droppingStop.name,
        dropping_km: droppingStop.km_from_origin,
        distance_km,
        fare,
        issued_at: null,
        status: "pending_print",
      },
      { transaction },
    );

    await transaction.commit();

    return res.json({
      message: "Ticket is ready to print.",
      ticket,
      trip: {
        id: trip.id,
        grand_total: trip.grand_total,
        ticket_number_start: trip.ticket_number_start,
        ticket_number_end: trip.ticket_number_end,
      },
    });
  } catch (error) {
    await transaction.rollback();
    console.error("Error printing ticket:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

const getTicketForConductor = async (ticketId, conductorId, transaction) => {
  const ticket = await Ticket.findByPk(ticketId, { transaction });
  if (!ticket) return { error: "Ticket not found." };

  const trip = await Trip.findOne({
    where: { id: ticket.trip_id, conductor_id: conductorId },
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  if (!trip) return { error: "Ticket not found." };

  const lockedTicket = await Ticket.findByPk(ticketId, {
    transaction,
    lock: transaction.LOCK.UPDATE,
  });
  return { ticket: lockedTicket, trip };
};

// POST /api/conductor/tickets/:id/confirm-print
// Only account for fares after the conductor confirms that paper came out.
const confirmTicketPrint = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const result = await getTicketForConductor(req.params.id, req.user.id, transaction);
    if (result.error) {
      await transaction.rollback();
      return res.status(404).json({ message: result.error });
    }

    const { ticket, trip } = result;
    if (ticket.status === "issued") {
      await transaction.commit();
      return res.json({ ticket, trip });
    }
    if (ticket.status !== "pending_print") {
      await transaction.rollback();
      return res.status(409).json({ message: "This ticket has already been voided." });
    }
    const [ticketNumberStart, ticketNumberEnd] = ticket.ticket_number
      .split("-")
      .map(Number);
    const tripStart =
      trip.ticket_number_start === null ? Number.NaN : Number(trip.ticket_number_start);
    const tripEnd =
      trip.ticket_number_end === null ? Number.NaN : Number(trip.ticket_number_end);
    const newGrandTotal = Number(trip.grand_total) + Number(ticket.fare);

    await trip.update(
      {
        grand_total: newGrandTotal,
        ticket_number_start: Number.isFinite(tripStart)
          ? String(Math.min(tripStart, ticketNumberStart))
          : String(ticketNumberStart),
        ticket_number_end: Number.isFinite(tripEnd)
          ? String(Math.max(tripEnd, ticketNumberEnd))
          : String(ticketNumberEnd),
      },
      { transaction },
    );

    for (const { category, quantity } of ticket.passengers ?? []) {
      const [passengerCount] = await PassengerCount.findOrCreate({
        where: { trip_id: trip.id, category },
        defaults: { count: 0 },
        transaction,
      });
      await passengerCount.increment("count", { by: quantity, transaction });
    }

    await ticket.update(
      { status: "issued", issued_at: new Date() },
      { transaction },
    );
    await transaction.commit();

    return res.json({
      ticket,
      trip: {
        id: trip.id,
        grand_total: newGrandTotal,
        ticket_number_start: trip.ticket_number_start,
        ticket_number_end: trip.ticket_number_end,
      },
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    console.error("Error confirming printed ticket:", error);
    return res.status(500).json({ message: "Could not record the printed ticket." });
  }
};

// POST /api/conductor/tickets/:id/void-print
// Pending tickets have not affected trip totals or passenger counts, so voiding
// them leaves no financial or passenger-count residue.
const voidTicketPrint = async (req, res) => {
  const allowedReasons = new Set([
    "printer_disconnected",
    "paper_or_printer_error",
    "print_request_failed",
  ]);
  if (!allowedReasons.has(req.body?.reason)) {
    return res.status(400).json({ message: "A valid printer failure reason is required." });
  }

  const transaction = await sequelize.transaction();
  try {
    const result = await getTicketForConductor(req.params.id, req.user.id, transaction);
    if (result.error) {
      await transaction.rollback();
      return res.status(404).json({ message: result.error });
    }

    const { ticket } = result;
    if (ticket.status === "voided") {
      await transaction.commit();
      return res.json({ ticket });
    }
    if (ticket.status !== "pending_print") {
      await transaction.rollback();
      return res.status(409).json({
        message: "An issued ticket cannot be voided through the printer-failure flow.",
      });
    }

    await ticket.update(
      {
        status: "voided",
        void_reason: req.body.reason,
        voided_at: new Date(),
      },
      { transaction },
    );
    await transaction.commit();
    return res.json({ ticket });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    console.error("Error voiding unprinted ticket:", error);
    return res.status(500).json({ message: "Could not void the unprinted ticket." });
  }
};

// GET /api/conductor/tickets
// Get all tickets for conductor's trips
const getTickets = async (req, res) => {
  try {
    const conductorId = req.user.id;
    const { tripId } = req.query;

    const where = { status: "issued" };
    if (tripId) {
      // Verify trip belongs to conductor
      const trip = await Trip.findOne({
        where: { id: tripId, conductor_id: conductorId },
      });
      if (!trip) {
        return res.status(404).json({ message: "Trip not found." });
      }
      where.trip_id = tripId;
    }

    const tickets = await Ticket.findAll({
      where,
      include: [
        {
          model: Trip,
          where: { conductor_id: conductorId },
          include: [
            {
              model: BusModel,
              attributes: ["id", "bus_number", "plate_number"],
            },
            {
              model: Route,
              attributes: ["id", "route_type", "special_type", "origin", "destination"],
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
          ],
        },
      ],
      order: [["issued_at", "DESC"]],
    });

    const manualTrips = await Trip.findAll({
      where: {
        conductor_id: conductorId,
        status: "completed",
        ticket_number_start: { [Op.not]: null },
        ticket_number_end: { [Op.not]: null },
        ...(tripId ? { id: tripId } : {}),
      },
      include: [
        {
          model: Ticket,
          where: { status: "issued" },
          attributes: ["id"],
          required: false,
        },
        { model: BusModel, attributes: ["id", "bus_number", "plate_number"] },
        {
          model: Route,
          attributes: ["id", "route_type", "special_type", "origin", "destination", "distance_km"],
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
      ],
      order: [["updatedAt", "DESC"]],
    });

    const manualTicketRows = manualTrips
      .filter((trip) => (trip.Tickets?.length ?? 0) === 0)
      .map(toManualTicketRow);

    return res.json([...tickets, ...manualTicketRows].sort(
      (a, b) => new Date(b.issued_at).getTime() - new Date(a.issued_at).getTime(),
    ));
  } catch (error) {
    console.error("Error fetching tickets:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// Applies manually encoded results to trips that were run without the ticketing
// terminal: sets the collection as the trip total, replaces its passenger counts and
// marks it completed. Returns an error message for the client, or null on success.
const applyManualTripEntries = async (trips, manualTrips, transaction) => {
  for (const entry of manualTrips) {
    const trip = trips.find((t) => t.id === Number(entry?.trip_id));
    if (!trip) return "A manually encoded trip is not part of this remittance.";

    const ticketCount = await Ticket.count({
      where: { trip_id: trip.id, status: "issued" },
      transaction,
    });
    if (ticketCount > 0) {
      return `Trip #${trip.trip_number} already has issued tickets — its totals come from those tickets.`;
    }
    const collection = Number(entry.collection);
    if (!Number.isFinite(collection) || collection < 0) {
      return `Enter a valid cash collection for trip #${trip.trip_number}.`;
    }
    const totalPassengers = Number(entry.total_passengers);
    if (!Number.isInteger(totalPassengers) || totalPassengers < 1 || totalPassengers > 9999) {
      return `Total passengers for trip #${trip.trip_number} must be from 1 to 9,999.`;
    }
    const hasPassengerCounts = Array.isArray(entry.passenger_counts);
    const counts = hasPassengerCounts ? entry.passenger_counts : [];
    for (const c of counts) {
      if (!PASSENGER_CATEGORIES.includes(c?.category)) {
        return `Invalid passenger category on trip #${trip.trip_number}.`;
      }
      if (!Number.isInteger(Number(c.count)) || Number(c.count) < 0) {
        return `Passenger counts on trip #${trip.trip_number} must be whole numbers.`;
      }
    }

    const departed = entry.actual_departure_time ? new Date(entry.actual_departure_time) : null;
    const arrived = entry.arrival_time ? new Date(entry.arrival_time) : null;
    if ((departed && isNaN(departed)) || (arrived && isNaN(arrived))) {
      return `Invalid departure/arrival time on trip #${trip.trip_number}.`;
    }
    if (departed && arrived && arrived < departed) {
      return `Trip #${trip.trip_number} can't arrive before it departed.`;
    }

    if (hasPassengerCounts) {
      await PassengerCount.destroy({ where: { trip_id: trip.id }, transaction });
      for (const c of counts) {
        if (Number(c.count) > 0) {
          await PassengerCount.create(
            { trip_id: trip.id, category: c.category, count: Number(c.count) },
            { transaction },
          );
        }
      }
    }

    await trip.update(
      {
        grand_total: collection,
        ticket_number_start: "1",
        ticket_number_end: String(totalPassengers),
        status: "completed",
        actual_departure_time:
          departed ?? trip.actual_departure_time ?? trip.departure_time,
        arrival_time: arrived ?? trip.arrival_time ?? new Date(),
      },
      { transaction },
    );
  }
  return null;
};

// POST /api/conductor/remittances
// Submit expenses and operational reports. Trips run without the ticketing terminal can
// be included with `manual_trips: [{ trip_id, collection, passenger_counts?,
// actual_departure_time?, arrival_time? }]`; logged TripExpense entries the
// remittance covers are passed as `expense_ids` and get linked to it.
const submitRemittance = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const conductorId = req.user.id;
    const {
      bus_id,
      driver_id,
      date,
      trip_ids, // array of trip IDs completed
      expenses = [], // array of { expense_type, amount }
      manual_trips = [],
      bonus_allowance = 0,
      other_deductions = 0,
      cash_deposit = 0,
      driver_officer_share = 0,
      conductor_officer_share = 0,
    } = req.body;

    if (!bus_id || !driver_id || !date || !trip_ids || trip_ids.length === 0) {
      await transaction.rollback();
      return res
        .status(400)
        .json({ message: "Missing required remittance fields." });
    }
    if (!isValidDateKey(date)) {
      await transaction.rollback();
      return res.status(400).json({ message: "Provide a valid remittance date." });
    }
    const remittanceDay = manilaDayBounds(date);

    const isValidAmount = isValidRemittanceAmount;
    const amountsOk = [
      bonus_allowance,
      other_deductions,
      cash_deposit,
      driver_officer_share,
      conductor_officer_share,
    ].every((v) => isValidAmount(Number(v ?? 0)));
    const expensesOk = expenses.every(
      (e) => EXPENSE_TYPES.includes(e?.expense_type) && isValidAmount(Number(e.amount)),
    );
    if (!amountsOk || !expensesOk) {
      await transaction.rollback();
      return res.status(400).json({ message: "Amounts must be 0 to 99,999.99, with at most 2 decimal places." });
    }

    // 1. Fetch completed trips to calculate actual gross income
    const trips = await Trip.findAll({
      where: {
        id: { [Op.in]: trip_ids },
        conductor_id: conductorId,
        bus_id,
        remittance_id: null,
        departure_time: { [Op.gte]: remittanceDay.start, [Op.lt]: remittanceDay.endExclusive },
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (trips.length !== trip_ids.length) {
      await transaction.rollback();
      return res
        .status(400)
        .json({ message: "Selected trips must be completed, unremitted trips for the selected bus and date." });
    }

    const pendingTicketCount = await Ticket.count({
      where: {
        trip_id: { [Op.in]: trips.map((trip) => trip.id) },
        status: "pending_print",
      },
      transaction,
    });
    if (pendingTicketCount > 0) {
      await transaction.rollback();
      return res.status(409).json({
        message: "A ticket print is still being confirmed or voided. Resolve it before submitting this remittance.",
      });
    }

    const manualError = await applyManualTripEntries(
      trips,
      Array.isArray(manual_trips) ? manual_trips : [],
      transaction,
    );
    if (manualError) {
      await transaction.rollback();
      return res.status(400).json({ message: manualError });
    }
    const unfinished = trips.find((t) => t.status !== "completed");
    if (unfinished) {
      await transaction.rollback();
      return res.status(400).json({
        message: `Trip #${unfinished.trip_number} isn't completed — finish it or encode its passengers and collection manually.`,
      });
    }

    // A prior rejected remittance for the same bus/date/conductor means this is a resubmission.
    const priorRejected = await Remittance.findOne({
      where: { bus_id, conductor_id: conductorId, date, status: "rejected" },
      transaction,
    });

    const grossIncome = trips.reduce(
      (sum, t) => sum + Number(t.grand_total),
      0,
    );
    const totalExpenses = calculateTotalExpenses(expenses);
    const netGross = grossIncome - totalExpenses;
    const { driver_commission, conductor_commission } = calculateCommissions(netGross);

    const totalLess = calculateTotalLess({
      expenses,
      driver_commission,
      conductor_commission,
      bonus_allowance,
      other_deductions,
      cash_deposit,
      driver_officer_share,
      conductor_officer_share,
    });

    const netCollection = netGross - totalLess;

    // Create Remittance record
    const remittance = await Remittance.create(
      {
        bus_id,
        driver_id,
        conductor_id: conductorId,
        date,
        no_of_trips: trips.length,
        gross_income: grossIncome,
        total_expenses: totalExpenses,
        net_gross: netGross,
        driver_commission,
        conductor_commission,
        bonus_allowance,
        other_deductions,
        cash_deposit,
        total_less: totalLess,
        net_collection: netCollection,
        driver_officer_share,
        conductor_officer_share,
        status: "submitted",
        submitted_at: new Date(),
      },
      { transaction },
    );

    // Link trips to this remittance
    await Trip.update(
      { remittance_id: remittance.id },
      { where: { id: { [Op.in]: trip_ids } }, transaction },
    );

    // Create expenses
    for (const exp of expenses) {
      await RemittanceExpense.create(
        {
          remittance_id: remittance.id,
          expense_type: exp.expense_type,
          amount: exp.amount,
        },
        { transaction },
      );
    }

    await transaction.commit();

    await notifyConductorOfSubmission(remittance, false);
    await notifyReviewersOfSubmission(remittance, !!priorRejected);
    await notify(
      (async () => {
        const [bus, conductor, reviewers] = await Promise.all([
          BusModel.findByPk(bus_id),
          User.findByPk(conductorId),
          User.findAll({ where: { role: ["owner", "admin_staff", "audit_teller"], is_active: true } }),
        ]);
        await sendEmailBatch(
          reviewers
            .filter(Boolean)
            .map((reviewer) => ({
              send: () =>
                sendRemittanceSubmittedEmail({
                  to: reviewer.email,
                  conductorName: conductor ? fullName(conductor) : "A conductor",
                  busLabel: bus?.bus_number ?? String(bus_id),
                  date,
                  netCollection,
                  isResubmission: !!priorRejected,
                }),
            })),
          "Remittance submission email",
        );
      })(),
    );

    // Confirmation for the conductor in their own bell.
    await createNotification({
      userId: remittance.conductor_id,
      type: "remittance_submitted",
      title: "Remittance submitted",
      message: `Your remittance for ${remittance.date} was sent to the audit teller for review.`,
      link: "/conductor/remittances",
    });

    return res.status(201).json(remittance);
  } catch (error) {
    await transaction.rollback();
    console.error("Error submitting remittance:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// PUT /api/conductor/remittances/:id
// Correct and resubmit a rejected remittance. The same record goes back to the audit
// teller (status "submitted", resubmitted_at set) — no second remittance is created and
// its trips stay linked to it. Gross income is left as is: it comes from those trips.
// Body: { expenses: [{ expense_type, amount }], driver_commission, conductor_commission,
// bonus_allowance, other_deductions, cash_deposit, driver_officer_share,
// conductor_officer_share }.
const resubmitRemittance = async (req, res) => {
  const transaction = await sequelize.transaction();
  try {
    const conductorId = req.user.id;
    const remittance = await Remittance.findOne({
      where: { id: req.params.id, conductor_id: conductorId },
      transaction,
    });
    if (!remittance) {
      await transaction.rollback();
      return res.status(404).json({ message: "Remittance not found." });
    }
    if (remittance.status !== "rejected") {
      await transaction.rollback();
      return res
        .status(400)
        .json({ message: "Only a rejected remittance can be edited and resubmitted." });
    }

    const expenses = Array.isArray(req.body.expenses) ? req.body.expenses : [];
    const amountFields = [
      "bonus_allowance",
      "other_deductions",
      "cash_deposit",
      "driver_officer_share",
      "conductor_officer_share",
    ];
    const amounts = {};
    for (const field of amountFields) {
      amounts[field] = Number(req.body[field] ?? 0);
    }
    const isValidAmount = isValidRemittanceAmount;
    const validExpenses = expenses.every(
      (e) => EXPENSE_TYPES.includes(e?.expense_type) && isValidAmount(Number(e.amount)),
    );
    if (!validExpenses || !Object.values(amounts).every(isValidAmount)) {
      await transaction.rollback();
      return res.status(400).json({ message: "Amounts must be 0 to 99,999.99, with at most 2 decimal places." });
    }

    const totalExpenses = calculateTotalExpenses(expenses);
    const netGross = Number(remittance.gross_income) - totalExpenses;
    const commissions = calculateCommissions(netGross);
    const totalLess = calculateTotalLess({ expenses, ...amounts, ...commissions });
    const netCollection = netGross - totalLess;

    await remittance.update(
      {
        ...amounts,
        ...commissions,
        total_expenses: totalExpenses,
        net_gross: netGross,
        total_less: totalLess,
        net_collection: netCollection,
        status: "submitted",
        resubmitted_at: new Date(),
        approved_by: null,
        approved_at: null,
      },
      { transaction },
    );

    await RemittanceExpense.destroy({ where: { remittance_id: remittance.id }, transaction });
    for (const exp of expenses) {
      if (Number(exp.amount) > 0) {
        await RemittanceExpense.create(
          {
            remittance_id: remittance.id,
            expense_type: exp.expense_type,
            amount: exp.amount,
          },
          { transaction },
        );
      }
    }

    await transaction.commit();

    await notifyConductorOfSubmission(remittance, true);
    await notifyReviewersOfSubmission(remittance, true);
    await notify(
      (async () => {
        const [bus, conductor, reviewers] = await Promise.all([
          BusModel.findByPk(remittance.bus_id),
          User.findByPk(conductorId),
          User.findAll({ where: { role: ["owner", "admin_staff", "audit_teller"], is_active: true } }),
        ]);
        await sendEmailBatch(
          reviewers
            .filter(Boolean)
            .map((reviewer) => ({
              send: () =>
                sendRemittanceSubmittedEmail({
                  to: reviewer.email,
                  conductorName: conductor ? fullName(conductor) : "A conductor",
                  busLabel: bus?.bus_number ?? String(remittance.bus_id),
                  date: remittance.date,
                  netCollection,
                  isResubmission: true,
                }),
            })),
          "Remittance resubmission email",
        );
      })(),
    );

    // Confirmation for the conductor in their own bell (after the commit, so a rollback
    // can't leave a notification behind).
    await createNotification({
      userId: remittance.conductor_id,
      type: "remittance_resubmitted",
      title: "Remittance resubmitted",
      message: `Your updated remittance for ${remittance.date} was sent back for review.`,
      link: "/conductor/remittances",
    });

    return res.json(remittance);
  } catch (error) {
    await transaction.rollback();
    console.error("Error resubmitting remittance:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

// GET /api/conductor/remittances
const getRemittances = async (req, res) => {
  try {
    const conductorId = req.user.id;
    const remittances = await Remittance.findAll({
      where: { conductor_id: conductorId },
      include: [
        { model: BusModel, attributes: ["id", "bus_number", "plate_number"] },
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
          include: [{
            model: Route,
            attributes: ["id", "route_type", "special_type", "origin", "destination"],
          }],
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

// GET /api/conductor/remittances/:id — one of the conductor's remittances, with tickets.
const getRemittanceById = async (req, res) => {
  try {
    const remittance = await findRemittanceDetail({
      id: req.params.id,
      conductor_id: req.user.id,
    });
    if (!remittance) return res.status(404).json({ message: "Remittance not found." });
    return res.json(remittance);
  } catch (error) {
    console.error("Error fetching remittance:", error);
    return res.status(500).json({ message: "Internal server error." });
  }
};

module.exports = {
  getAssignedTrips,
  updateTripStatus,
  getTripPassengerCounts,
  savePassengerCounts,
  getRouteStopsForConductor,
  printTicket,
  confirmTicketPrint,
  voidTicketPrint,
  getTickets,
  submitRemittance,
  resubmitRemittance,
  getRemittances,
  getRemittanceById,
};