const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createLoginRateLimiters,
  createSameOriginCsrfProtection,
} = require("../middleware/request-security");
const { getSessionDurations } = require("../config/session");

function request({ method = "POST", headers = {}, protocol = "http" } = {}) {
  return {
    method,
    protocol,
    get(name) {
      return headers[name.toLowerCase()];
    },
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

test("same-origin CSRF guard permits same-origin form and API writes", () => {
  const middleware = createSameOriginCsrfProtection();
  for (const req of [
    request({
      headers: { origin: "http://school.test", host: "school.test" },
    }),
    request({
      headers: {
        referer: "http://school.test/admin?tab=results",
        host: "school.test",
      },
    }),
  ]) {
    let continued = false;
    middleware(req, response(), () => { continued = true; });
    assert.equal(continued, true);
  }
});

test("same-origin CSRF guard rejects cross-origin and unverified writes", () => {
  const middleware = createSameOriginCsrfProtection();
  for (const req of [
    request({
      headers: { origin: "https://attacker.test", host: "school.test" },
    }),
    request({ headers: { host: "school.test" } }),
  ]) {
    const res = response();
    middleware(req, res, () => assert.fail("next must not run"));
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  }
});

test("safe methods bypass CSRF origin validation", () => {
  let continued = false;
  createSameOriginCsrfProtection()(
    request({ method: "GET", headers: { host: "school.test" } }),
    response(),
    () => { continued = true; }
  );
  assert.equal(continued, true);
});

test("login rate-limiters are installed as independent middleware", () => {
  const limiters = createLoginRateLimiters();
  assert.equal(typeof limiters.studentLoginLimiter, "function");
  assert.equal(typeof limiters.staffLoginLimiter, "function");
  assert.notEqual(limiters.studentLoginLimiter, limiters.staffLoginLimiter);
});

test("staff sessions default to shorter bounded absolute and idle durations", () => {
  const previousAbsolute = process.env.SUPERADMIN_SESSION_MAX_AGE_MS;
  const previousIdle = process.env.STAFF_IDLE_TIMEOUT_MS;
  delete process.env.SUPERADMIN_SESSION_MAX_AGE_MS;
  delete process.env.STAFF_IDLE_TIMEOUT_MS;
  try {
    assert.deepEqual(getSessionDurations(), {
      superadminSessionMaxAge: 8 * 60 * 60 * 1000,
      staffIdleTimeout: 30 * 60 * 1000,
    });
  } finally {
    if (previousAbsolute === undefined) delete process.env.SUPERADMIN_SESSION_MAX_AGE_MS;
    else process.env.SUPERADMIN_SESSION_MAX_AGE_MS = previousAbsolute;
    if (previousIdle === undefined) delete process.env.STAFF_IDLE_TIMEOUT_MS;
    else process.env.STAFF_IDLE_TIMEOUT_MS = previousIdle;
  }
});
