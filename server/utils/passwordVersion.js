function passwordVersionMatches(tokenVersion, storedVersion) {
  const token = Number(tokenVersion ?? 0);
  const stored = Number(storedVersion ?? 0);
  return Number.isSafeInteger(token) && token >= 0 && token === stored;
}

module.exports = { passwordVersionMatches };
