require("dotenv").config();
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const { sequelize } = require("./models");
const authRoutes = require("./routes/authRoutes");
const userRoutes = require("./routes/userRoutes");
const busRoutes = require("./routes/busRoutes");
const routeRoutes = require("./routes/routeRoutes");
const fareSettingsRoutes = require("./routes/fareSettingsRoutes");
const conductorRoutes = require("./routes/conductorRoutes");
const driverRoutes = require("./routes/driverRoutes");
const auditTellerRoutes = require("./routes/auditTellerRoutes");
const ownerRoutes = require("./routes/ownerRoutes");
const notificationRoutes = require("./routes/notificationRoutes");
const { verifyMailer } = require("./config/mailer");
const app = express();
const PORT = process.env.PORT || 3000;
const APP_VERSION = require("./package.json").version;

function getBuildId() {
	const configuredBuildId = process.env.BUILD_ID || process.env.GIT_COMMIT;
	if (configuredBuildId) return configuredBuildId;

	try {
		const commit = execFileSync(
			"git",
			["rev-parse", "--short=12", "HEAD"],
			{
				cwd: path.resolve(__dirname, ".."),
				stdio: ["ignore", "pipe", "ignore"],
			},
		)
			.toString()
			.trim();
		if (commit) return commit;
	} catch {
		console.warn("JAPS build ID unavailable; set BUILD_ID to identify deployments.");
	}
	return "unknown";
}

const BUILD_ID = getBuildId();

app.use(
	cors({
		origin: process.env.CLIENT_URL || "http://localhost:2736",
		credentials: true,
	}),
);
app.use(express.json());
app.use(cookieParser());

app.get("/api/version", (_req, res) =>
	res.json({ system: "JAPS", version: APP_VERSION, build_id: BUILD_ID }),
);

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/buses", busRoutes);
app.use("/api/routes", routeRoutes);
app.use("/api/fare-settings", fareSettingsRoutes);
app.use("/api/conductor", conductorRoutes);
app.use("/api/driver", driverRoutes);
app.use("/api/audit-teller", auditTellerRoutes);
app.use("/api/owner", ownerRoutes);
app.use("/api/notifications", notificationRoutes);

// DB sync + server start
// DB_SYNC_MODE: "alter" (default, safe — adds/adjusts columns without dropping
// data) | "force" (drops and recreates every table — destroys all data, only
// for a deliberate local reset) | "none" (no schema sync, e.g. against a
// manually-migrated database).
const SYNC_MODE = process.env.DB_SYNC_MODE || "alter";
const syncOptions =
	SYNC_MODE === "force" ? { force: true } : SYNC_MODE === "none" ? {} : { alter: true };

console.log(`JAPS v${APP_VERSION} (build ${BUILD_ID})`);

if (SYNC_MODE === "force") {
	console.warn(
		"⚠ DB_SYNC_MODE=force — every table will be dropped and recreated, destroying all existing data.",
	);
}

sequelize
	.authenticate()
	.then(() => {
		console.log("Database connected.");
		return sequelize.sync(syncOptions);
	})
	.then(() => {
		app.listen(PORT, () => {
			console.log(`Server running on port ${PORT}`);
			void verifyMailer();
		});
	})
	.catch((err) => {
		console.error("Unable to connect to the database:", err);
		process.exit(1);
	});