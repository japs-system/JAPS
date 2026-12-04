const test = require("node:test");
const assert = require("node:assert/strict");
const { passwordVersionMatches } = require("./passwordVersion");

test("accepts existing version-zero sessions and rejects sessions after a password change", () => {
  assert.equal(passwordVersionMatches(undefined, 0), true);
  assert.equal(passwordVersionMatches(2, 2), true);
  assert.equal(passwordVersionMatches(1, 2), false);
  assert.equal(passwordVersionMatches(-1, 0), false);
});
