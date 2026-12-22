const DEFAULT_SUPERADMIN_SESSION_MAX_AGE_MS = 8 * 60 * 60 * 1000;
const DEFAULT_STAFF_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_STAFF_SESSION_DURATION_MS = 24 * 60 * 60 * 1000;

function readDuration(name, fallback, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 60_000 || value > maximum) {
    throw new Error(`${name} must be an integer between 60000 and ${maximum}.`);
  }
  return value;
}

function getSessionDurations() {
  return {
    superadminSessionMaxAge: readDuration(
      "SUPERADMIN_SESSION_MAX_AGE_MS",
      DEFAULT_SUPERADMIN_SESSION_MAX_AGE_MS,
      MAX_STAFF_SESSION_DURATION_MS
    ),
    staffIdleTimeout: readDuration(
      "STAFF_IDLE_TIMEOUT_MS",
      DEFAULT_STAFF_IDLE_TIMEOUT_MS,
      MAX_STAFF_SESSION_DURATION_MS
    ),
  };
}

module.exports = {
  DEFAULT_SUPERADMIN_SESSION_MAX_AGE_MS,
  DEFAULT_STAFF_IDLE_TIMEOUT_MS,
  getSessionDurations,
};
