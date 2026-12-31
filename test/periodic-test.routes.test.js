const test = require("node:test");
const assert = require("node:assert/strict");
const { registerPeriodicTestRoutes } = require("../routes/periodic-test.routes");

function routeHandlers(dependencies = {}) {
  const handlers = new Map();
  const app = {
    get(route, ...middleware) {
      handlers.set(`GET ${route}`, middleware[middleware.length - 1]);
    },
    post(route, ...middleware) {
      handlers.set(`POST ${route}`, middleware[middleware.length - 1]);
    },
  };
  registerPeriodicTestRoutes({
    app,
    allDb: async () => [],
    getDb: async () => null,
    runDb: async () => ({ changes: 1 }),
    db: {},
    requireSuperadmin: (_req, _res, next) => next(),
    subjectNamesMatch: (left, right) => left.toLowerCase() === right.toLowerCase(),
    getAcademicSessions: () => ["2025/2026", "2026/2027"],
    getCurrentAcademicSession: () => "2026/2027",
    createPaperSnapshot: () => "{}",
    secureShuffle: (values) => values,
    remapShuffledOptions: () => ({}),
    logAttemptEvent: async () => {},
    finalizeExamAttempt: async () => {},
    ...dependencies,
  });
  return handlers;
}

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    redirect(location) { this.redirectTo = location; return this; },
  };
}

test("periodic test routes register student entry and admin management endpoints", () => {
  const handlers = routeHandlers();
  assert.equal(handlers.has("GET /periodic-test"), true);
  assert.equal(handlers.has("GET /periodic-test/:paperId"), true);
  assert.equal(handlers.has("GET /admin/periodic-tests"), true);
  assert.equal(handlers.has("GET /admin/api/periodic-tests"), true);
  assert.equal(handlers.has("POST /admin/api/periodic-tests/:paperId/status"), true);
});

test("unauthenticated periodic-test visits preserve the test page as the login destination", async () => {
  const handlers = routeHandlers();
  const listResponse = response();
  await handlers.get("GET /periodic-test")({ session: {} }, listResponse);
  assert.equal(listResponse.redirectTo, "/?returnTo=%2Fperiodic-test");

  const paperResponse = response();
  await handlers.get("GET /periodic-test/:paperId")({ session: {}, params: { paperId: "test-1" } }, paperResponse);
  assert.equal(paperResponse.redirectTo, "/?returnTo=%2Fperiodic-test");
});

test("live test management page renders the session filters", () => {
  const handlers = routeHandlers();
  let rendered;
  handlers.get("GET /admin/periodic-tests")(
    { session: { teacher: { role: "superadmin" } } },
    { render(view, data) { rendered = { view, data }; } }
  );
  assert.equal(rendered.view, "admin_periodic_tests");
  assert.deepEqual(rendered.data.academicSessions, ["2026/2027", "2025/2026"]);
  assert.equal(rendered.data.currentAcademicSession, "2026/2027");
});

test("periodic test activation requires prior approval", async () => {
  let lifecycleStatus = "submitted_for_review";
  let isActive = 0;
  const handlers = routeHandlers({
    getDb: async () => ({ paper_id: "test-1", lifecycle_status: lifecycleStatus, is_active: isActive }),
    runDb: async (sql) => {
      if (sql.includes("lifecycle_status = 'approved'")) lifecycleStatus = "approved";
      if (sql.includes("SET is_active = 1")) isActive = 1;
      if (sql.includes("SET is_active = 0")) isActive = 0;
      return { changes: 1 };
    },
  });
  const update = handlers.get("POST /admin/api/periodic-tests/:paperId/status");

  const prematureActivation = response();
  await update({ params: { paperId: "test-1" }, body: { action: "activate" } }, prematureActivation);
  assert.equal(prematureActivation.statusCode, 409);

  const approval = response();
  await update({ params: { paperId: "test-1" }, body: { action: "approve" } }, approval);
  assert.equal(approval.body.lifecycleStatus, "approved");

  const activation = response();
  await update({ params: { paperId: "test-1" }, body: { action: "activate" } }, activation);
  assert.equal(activation.body.isActive, true);
  assert.equal(isActive, 1);
});
