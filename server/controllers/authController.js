const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { Op, fn, col, where } = require("sequelize");
const { User, sequelize } = require("../models");
const { sendPasswordResetEmail } = require("../config/mailer");
const { validateNewPassword } = require("../utils/passwordPolicy");

const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000;
const PASSWORD_RESET_ROLES = ["driver", "conductor"];
const PASSWORD_RESET_MESSAGE =
  "If an active driver or conductor account matches that email, password reset instructions will be sent.";
const ROLE_REDIRECT = {
  owner: "/owner/dashboard",
  admin_staff: "/owner/dashboard",
  audit_teller: "/audit-teller/dashboard",
  conductor: "/conductor/trips",
  driver: "/driver/dashboard",
};

const isProduction = process.env.NODE_ENV === "production";

const COOKIE_OPTIONS = {
  httpOnly: true,
  // Cross-site cookies (frontend and backend on different domains) require
  // SameSite=None, which browsers only honor when Secure is also set.
  secure: isProduction,
  sameSite: isProduction ? "none" : "lax",
  maxAge: 30 * 60 * 1000, // 30 minutes
};

const makeAuthToken = (user, passwordVersion) =>
  jwt.sign(
    {
      id: user.id,
      employee_id: user.employee_id,
      role: user.role,
      password_version: passwordVersion,
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "8h" },
  );

const login = async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res
      .status(400)
      .json({ message: "Username and password are required." });
  }

  const user = await User.findOne({ where: { username } });

  if (!user) {
    return res.status(401).json({ message: "Invalid credentials." });
  }

  if (!user.is_active) {
    return res.status(403).json({ message: "Account is deactivated." });
  }

  const isMatch = await bcrypt.compare(password, user.password);

  if (!isMatch) {
    return res.status(401).json({ message: "Invalid credentials." });
  }

  const token = makeAuthToken(user, Number(user.password_version) || 0);

  res.cookie("token", token, COOKIE_OPTIONS);

  return res.status(200).json({
    redirectUrl: ROLE_REDIRECT[user.role] ?? "/dashboard",
  });
};

const changePassword = async (req, res) => {
  const { current_password, new_password, confirm_password } = req.body ?? {};
  const passwordError = validateNewPassword(new_password, confirm_password);
  if (passwordError) return res.status(400).json({ message: passwordError });
  if (typeof current_password !== "string" || !current_password) {
    return res.status(400).json({ message: "Current password is required." });
  }

  const transaction = await sequelize.transaction();
  try {
    const user = await User.findByPk(req.user.id, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!user || !PASSWORD_RESET_ROLES.includes(user.role) || !user.is_active) {
      await transaction.rollback();
      return res.status(403).json({ message: "Password changes are unavailable for this account." });
    }

    if (!(await bcrypt.compare(current_password, user.password))) {
      await transaction.rollback();
      return res.status(400).json({ message: "Current password is incorrect." });
    }
    if (await bcrypt.compare(new_password, user.password)) {
      await transaction.rollback();
      return res.status(400).json({ message: "Choose a password different from your current one." });
    }

    const nextVersion = (Number(user.password_version) || 0) + 1;
    await user.update(
      {
        password: await bcrypt.hash(new_password, 12),
        password_version: nextVersion,
        password_reset_token_hash: null,
        password_reset_expires_at: null,
      },
      { transaction },
    );
    await transaction.commit();

    res.cookie("token", makeAuthToken(user, nextVersion), COOKIE_OPTIONS);
    return res.json({ message: "Password updated. Other active sessions have been signed out." });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    throw error;
  }
};

const requestPasswordReset = async (req, res) => {
  const submittedEmail = req.body?.email;
  const email = typeof submittedEmail === "string" ? submittedEmail.trim().toLowerCase() : "";
  if (!email) return res.status(400).json({ message: "Email is required." });

  const user = await User.findOne({
    where: {
      [Op.and]: [
        where(fn("LOWER", col("email")), email),
        { role: { [Op.in]: PASSWORD_RESET_ROLES }, is_active: true },
      ],
    },
  });

  if (user && (!user.password_reset_expires_at || user.password_reset_expires_at <= new Date())) {
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
    await user.update({
      password_reset_token_hash: crypto.createHash("sha256").update(token).digest("hex"),
      password_reset_expires_at: expiresAt,
    });

    const resetUrl = new URL("/reset-password", process.env.CLIENT_URL || "http://localhost:2736");
    resetUrl.searchParams.set("token", token);
    try {
      await sendPasswordResetEmail({ to: user.email, resetUrl: resetUrl.toString() });
    } catch (error) {
      console.error("Password reset email delivery failed:", error.message);
      await user.update({
        password_reset_token_hash: null,
        password_reset_expires_at: null,
      });
    }
  }

  return res.status(202).json({ message: PASSWORD_RESET_MESSAGE });
};

const resetPassword = async (req, res) => {
  const { token, new_password, confirm_password } = req.body ?? {};
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/i.test(token)) {
    return res.status(400).json({ message: "Reset link is invalid or expired." });
  }
  const passwordError = validateNewPassword(new_password, confirm_password);
  if (passwordError) return res.status(400).json({ message: passwordError });

  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const transaction = await sequelize.transaction();
  try {
    const user = await User.findOne({
      where: {
        password_reset_token_hash: tokenHash,
        password_reset_expires_at: { [Op.gt]: new Date() },
        role: { [Op.in]: PASSWORD_RESET_ROLES },
        is_active: true,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!user) {
      await transaction.rollback();
      return res.status(400).json({ message: "Reset link is invalid or expired." });
    }
    if (await bcrypt.compare(new_password, user.password)) {
      await transaction.rollback();
      return res.status(400).json({ message: "Choose a password different from your current one." });
    }

    await user.update(
      {
        password: await bcrypt.hash(new_password, 12),
        password_version: (Number(user.password_version) || 0) + 1,
        password_reset_token_hash: null,
        password_reset_expires_at: null,
      },
      { transaction },
    );
    await transaction.commit();
    return res.json({ message: "Password reset successfully. Please sign in with your new password." });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    throw error;
  }
};

const logout = (req, res) => {
  res.clearCookie("token", COOKIE_OPTIONS);
  return res.status(200).json({ message: "Logged out successfully." });
};

// GET /api/auth/me — returns current user from cookie/JWT
const me = async (req, res) => {
  try {
    const user = await User.findByPk(req.user.id, {
      attributes: [
        "id",
        "employee_id",
        "username",
        "role",
        "first_name",
        "middle_name",
        "last_name",
        "email",
        "contact_number",
      ],
    });
    if (!user) return res.status(401).json({ message: "User not found." });
    return res.json(user);
  } catch (error) {
    return res.status(500).json({ message: "Internal server error." });
  }
};

module.exports = {
  login,
  logout,
  me,
  changePassword,
  requestPasswordReset,
  resetPassword,
};
