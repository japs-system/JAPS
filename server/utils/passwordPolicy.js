const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_BYTES = 72;

function validateNewPassword(password, confirmation) {
  if (typeof password !== "string" || password.length === 0) {
    return "New password is required.";
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    return "Password must not exceed 72 UTF-8 bytes.";
  }
  if (confirmation !== undefined && password !== confirmation) {
    return "New password and confirmation do not match.";
  }
  return null;
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_BYTES,
  validateNewPassword,
};
