const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3").verbose();
const { registerStudentManagementRoutes } = require("../routes/student-management.routes");

function createRouteHarness(dependencies = {}) {
  const handlers = new Map();
  const app = {
    get(route, ...middleware) { handlers.set(`GET ${route}`, middleware[middleware.length - 1]); },
    post(route, ...middleware) { handlers.set(`POST ${route}`, middleware[middleware.length - 1]); },
    put(route, ...middleware) { handlers.set(`PUT ${route}`, middleware[middleware.length - 1]); },
  };
  registerStudentManagementRoutes({
    app,
    allDb: async () => [],
    getDb: async () => null,
    runDb: async () => ({ changes: 1 }),
    requireStaff: (_req, _res, next) => next(),
    requireStaffPage: (_req, _res, next) => next(),
    requireSuperadmin: (_req, _res, next) => next(),
    requireSuperadminPage: (_req, _res, next) => next(),
    subjectLevelForClass: studentClass => studentClass.startsWith("JSS") ? "JSS" : "SSS",
    ...dependencies,
  });
  return handlers;
}

function createResponse() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test("admission number availability requires exactly five digits", async () => {
  let databaseLookups = 0;
  const routes = createRouteHarness({
    getDb: async () => { databaseLookups += 1; return null; },
  });
  const response = createResponse();
  await routes.get("GET /admin/api/admission-number/:admissionNo")(
    { params: { admissionNo: "12A" } }, response
  );
  assert.equal(response.statusCode, 400);
  assert.equal(response.body.available, false);
  assert.equal(databaseLookups, 0);
});

test("availability check rejects an admission number even when its owner is no longer active", async () => {
  const routes = createRouteHarness({
    getDb: async (sql, params) => {
      assert.match(sql, /FROM results WHERE admission_no=\?/);
      assert.deepEqual(params, ["23001", "23001", "23001", "23001", "23001"]);
      return { used: 1 };
    },
  });
  const response = createResponse();
  await routes.get("GET /admin/api/admission-number/:admissionNo")(
    { params: { admissionNo: "23001" } }, response
  );
  assert.equal(response.body.success, true);
  assert.equal(response.body.available, false);
});

test("availability check detects historical academic identities and accepts unused IDs", async () => {
  const db = new sqlite3.Database(":memory:");
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, error => error ? reject(error) : resolve());
  });
  const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  });
  try {
    await run("CREATE TABLE students (admission_no TEXT PRIMARY KEY)");
    await run("CREATE TABLE results (admission_no TEXT)");
    await run("CREATE TABLE completed_exams (admission_no TEXT)");
    await run("CREATE TABLE exam_attempts (admission_no TEXT)");
    await run("CREATE TABLE exam_attempt_events (admission_no TEXT)");
    await run("INSERT INTO results (admission_no) VALUES ('23001')");
    const routes = createRouteHarness({ getDb: get });
    const availability = routes.get("GET /admin/api/admission-number/:admissionNo");

    const historicalResponse = createResponse();
    await availability({ params: { admissionNo: "23001" } }, historicalResponse);
    assert.equal(historicalResponse.body.available, false);

    const unusedResponse = createResponse();
    await availability({ params: { admissionNo: "23002" } }, unusedResponse);
    assert.equal(unusedResponse.body.available, true);
  } finally {
    await new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
  }
});

test("registration rejects admission numbers that are not five numeric digits", async () => {
  let databaseWrites = 0;
  const routes = createRouteHarness({
    runDb: async () => { databaseWrites += 1; return { changes: 1 }; },
  });
  const response = createResponse();
  await routes.get("POST /admin/students")(
    { body: { admission_no: "1234A", surname: "STUDENT", class: "JSS1" } }, response
  );
  assert.equal(response.statusCode, 400);
  assert.match(response.body.message, /5-digit admission number/);
  assert.equal(databaseWrites, 0);
});
