const test = require("node:test");
const assert = require("node:assert/strict");
const { createStaffAuthMiddleware } = require("../middleware/staff-auth");

function createResponse() {
  return {
    code: null,
    body: null,
    location: null,
    sendStatus(code) {
      this.code = code;
      return this;
    },
    status(code) {
      this.code = code;
      return this;
    },
    send(body) {
      this.body = body;
      return this;
    },
    redirect(location) {
      this.location = location;
      return this;
    },
  };
}

function createHarness(databaseResult) {
  const loggedErrors = [];
  const db = {
    get(sql, params, callback) {
      this.lastQuery = { sql, params };
      callback(databaseResult.error || null, databaseResult.staff || null);
    },
  };
  const middleware = createStaffAuthMiddleware({
    db,
    superadminSessionMaxAge: 12345,
    staffIdleTimeout: 5000,
    clock: () => 100000,
    logger: { error: (...args) => loggedErrors.push(args) },
  });
  return { ...middleware, db, loggedErrors };
}

function authenticatedRequest(staff = {}) {
  const req = {
    session: {
      cookie: {},
      teacher: {
        id: 8,
        username: "staff",
        role: "teacher",
        auth_version: 2,
      },
      staffAuthenticatedAt: 99000,
      staffLastActivityAt: 99900,
      destroy(callback) {
        this.destroyed = true;
        callback();
      },
      ...staff,
    },
  };
  return req;
}

test("unauthenticated staff APIs and pages use the appropriate response", () => {
  const harness = createHarness({});
  const apiResponse = createResponse();
  harness.requireStaff({ session: {} }, apiResponse, () => assert.fail("next must not run"));
  assert.equal(apiResponse.code, 401);

  const pageResponse = createResponse();
  harness.requireStaffPage({ session: {} }, pageResponse, () => assert.fail("next must not run"));
  assert.equal(pageResponse.location, "/teacher");
  assert.equal(harness.db.lastQuery, undefined);
});

test("authorization lookup errors are logged and surfaced as server errors", () => {
  const lookupError = new Error("database unavailable");
  const harness = createHarness({ error: lookupError });
  const response = createResponse();
  harness.requireStaff(authenticatedRequest(), response, () => assert.fail("next must not run"));
  assert.equal(response.code, 500);
  assert.equal(response.body, "Unable to verify staff account.");
  assert.equal(harness.loggedErrors.length, 1);
});

test("inactive or stale staff sessions are destroyed", () => {
  for (const staff of [
    { id: 8, is_active: 0, auth_version: 2, role: "teacher" },
    { id: 8, is_active: 1, auth_version: 3, role: "teacher" },
    null,
  ]) {
    const harness = createHarness({ staff });
    const req = authenticatedRequest();
    const response = createResponse();
    harness.requireStaff(req, response, () => assert.fail("next must not run"));
    assert.equal(req.session.destroyed, true);
    assert.equal(response.code, 401);
  }
});

test("only superadmins pass superadmin middleware", () => {
  const teacherHarness = createHarness({
    staff: { id: 8, is_active: 1, auth_version: 2, role: "teacher" },
  });
  const apiResponse = createResponse();
  teacherHarness.requireSuperadmin(authenticatedRequest(), apiResponse, () => assert.fail("next must not run"));
  assert.equal(apiResponse.code, 403);

  const pageResponse = createResponse();
  teacherHarness.requireSuperadminPage(authenticatedRequest(), pageResponse, () => assert.fail("next must not run"));
  assert.equal(pageResponse.location, "/setter");
});

test("valid staff sessions refresh identity and superadmins get the configured session", () => {
  const staff = {
    id: 8,
    staffId: "ST-8",
    username: "admin",
    full_name: "Admin User",
    surname: "USER",
    role: "superadmin",
    is_active: 1,
    auth_version: 2,
  };
  const harness = createHarness({ staff });
  const req = authenticatedRequest();
  const response = createResponse();
  let continued = false;
  harness.requireSuperadmin(req, response, () => { continued = true; });
  assert.equal(continued, true);
  assert.equal(req.session.teacher.full_name, "Admin User");
  assert.equal(req.session.teacher.role, "superadmin");
  assert.equal(req.session.cookie.maxAge, 12345);
  assert.equal(req.session.staffLastActivityAt, 100000);
  assert.match(harness.db.lastQuery.sql, /FROM staff WHERE id = \?/);
  assert.deepEqual(harness.db.lastQuery.params, [8]);
});

test("expired and inactive staff sessions are destroyed before account lookup", () => {
  const harness = createHarness({
    staff: { id: 8, is_active: 1, auth_version: 2, role: "superadmin" },
  });
  const req = authenticatedRequest({
    staffAuthenticatedAt: 100000 - 12345,
    staffLastActivityAt: 100000,
  });
  const response = createResponse();
  harness.requireSuperadmin(req, response, () => assert.fail("next must not run"));
  assert.equal(req.session.destroyed, true);
  assert.equal(response.code, 401);
  assert.equal(harness.db.lastQuery, undefined);
});

test("login and password updates can share the session identity helper", () => {
  const harness = createHarness({});
  const req = authenticatedRequest();
  harness.setStaffSessionUser(req, {
    id: 8,
    staffId: "ST-8",
    username: "teacher",
    full_name: "Teacher User",
    surname: "USER",
    role: "teacher",
    auth_version: 3,
  });
  assert.deepEqual(req.session.teacher, {
    id: 8,
    staffId: "ST-8",
    username: "teacher",
    full_name: "Teacher User",
    surname: "USER",
    role: "teacher",
    auth_version: 3,
  });
});
