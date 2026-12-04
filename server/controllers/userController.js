const bcrypt = require("bcrypt");
const { Sequelize } = require("sequelize");
const { User } = require("../models");
const { sendAccountCredentialsEmail } = require("../config/mailer");
const { validateNewPassword } = require("../utils/passwordPolicy");

const ALLOWED_ROLES = [ "admin_staff", "audit_teller", "conductor", "driver"];
const PRIVATE_USER_FIELDS = [
	"password",
	"password_version",
	"password_reset_token_hash",
	"password_reset_expires_at",
];

const publicUser = (user) => {
	const result = user.toJSON();
	for (const field of PRIVATE_USER_FIELDS) delete result[field];
	return result;
};

// GET /api/users
const getUsers = async (req, res) => {
	const users = await User.findAll({
		where: { role: ALLOWED_ROLES },
		attributes: { exclude: PRIVATE_USER_FIELDS },
		order: [["last_name", "ASC"]],
	});
	return res.json(users);
};

// POST /api/users
const createUser = async (req, res) => {
	const {
		password,
		role,
		password_version: _passwordVersion,
		password_reset_token_hash: _resetTokenHash,
		password_reset_expires_at: _resetExpiresAt,
		...rest
	} = req.body;

	if (!ALLOWED_ROLES.includes(role)) {
		return res.status(400).json({ message: "Invalid role." });
	}
	const passwordError = validateNewPassword(password);
	if (passwordError) return res.status(400).json({ message: passwordError });

	const hashed = await bcrypt.hash(password, 12);

	let user;
	try {
		user = await User.create({ ...rest, role, password: hashed });
	} catch (err) {
		if (err instanceof Sequelize.UniqueConstraintError) {
			const field = err.errors?.[0]?.path ?? "field";
			return res.status(409).json({ message: `That ${field} is already in use.` });
		}
		if (err instanceof Sequelize.ValidationError) {
			return res.status(400).json({ message: err.errors?.[0]?.message ?? "Invalid data." });
		}
		throw err;
	}

	try {
		await sendAccountCredentialsEmail({
			to: user.email,
			employee_id: user.employee_id,
			username: user.username,
			password,
			role: user.role,
		});
	} catch (err) {
		console.error("Failed to send account credentials email:", err);
	}

	return res.status(201).json(publicUser(user));
};

// PUT /api/users/:id
const updateUser = async (req, res) => {
	const user = await User.findByPk(req.params.id);

	if (!user) return res.status(404).json({ message: "User not found." });
	if (!ALLOWED_ROLES.includes(user.role)) {
		return res.status(403).json({ message: "Cannot modify this user." });
	}

	const {
		password,
		role,
		password_version: _passwordVersion,
		password_reset_token_hash: _resetTokenHash,
		password_reset_expires_at: _resetExpiresAt,
		...rest
	} = req.body;

	if (role && !ALLOWED_ROLES.includes(role)) {
		return res.status(400).json({ message: "Invalid role." });
	}

	const updates = { ...rest };
	if (role) updates.role = role;
	const roleChanged = !!role && role !== user.role;
	if (password) {
		const passwordError = validateNewPassword(password);
		if (passwordError) return res.status(400).json({ message: passwordError });
		updates.password = await bcrypt.hash(password, 12);
		updates.password_version = (Number(user.password_version) || 0) + 1;
		updates.password_reset_token_hash = null;
		updates.password_reset_expires_at = null;
	} else if (roleChanged) {
		updates.password_version = (Number(user.password_version) || 0) + 1;
	}

	await user.update(updates);

	return res.json(publicUser(user));
};

// DELETE /api/users/:id
const deleteUser = async (req, res) => {
	const user = await User.findByPk(req.params.id);

	if (!user) return res.status(404).json({ message: "User not found." });
	if (!ALLOWED_ROLES.includes(user.role)) {
		return res.status(403).json({ message: "Cannot delete this user." });
	}

	await user.destroy();
	return res.status(204).send();
};

module.exports = { getUsers, createUser, updateUser, deleteUser };
