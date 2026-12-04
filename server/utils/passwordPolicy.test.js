const test = require("node:test");
const assert = require("node:assert/strict");
const { validateNewPassword } = require("./passwordPolicy");

test("requires a password of at least eight characters", () => {
  assert.match(validateNewPassword("short7"), /at least 8/);
  assert.equal(validateNewPassword("long-enough"), null);
});

test("rejects passwords that exceed bcrypt's UTF-8 byte limit", () => {
  assert.match(validateNewPassword("é".repeat(37)), /72 UTF-8 bytes/);
});

test("requires matching password confirmation when supplied", () => {
  assert.match(validateNewPassword("long-enough", "different"), /do not match/);
  assert.equal(validateNewPassword("long-enough", "long-enough"), null);
});
