const express = require("express");
const router = express.Router();
const {
	login,
	logout,
	me,
	changePassword,
	requestPasswordReset,
	resetPassword,
} = require("../controllers/authController");
const { authenticate, authorize } = require("../middleware/auth");

// POST /api/auth/login
router.post("/login", login);

// POST /api/auth/logout
router.post("/logout", logout);

// GET /api/auth/me
router.get("/me", authenticate, me);

router.post(
	"/change-password",
	authenticate,
	authorize("driver", "conductor"),
	changePassword,
);
router.post("/forgot-password", requestPasswordReset);
router.post("/reset-password", resetPassword);

module.exports = router;
