const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3").verbose();
const { registerAdminAuditRoutes } = require("../routes/admin-audit.routes");
const { registerAdminMonitoringRoutes } = require("../routes/admin-monitoring");

function createResponse() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    render(view, data) { this.view = view; this.data = data; return this; },
  };
}

function createHandlers(dependencies = {}) {
  const handlers = new Map();
  const app = {};
  for (const method of ["get", "post"]) {
    app[method] = (route, ...middleware) => {
      handlers.set(`${method.toUpperCase()} ${route}`, middleware[middleware.length - 1]);
    };
  }
  registerAdminAuditRoutes({
    app,
    requireSuperadmin: (_req, _res, next) => next(),
    allDb: async () => [],
    runDb: async () => ({ changes: 1 }),
    ...dependencies,
  });
  return handlers;
}

test("superadmin audit page and paged event API are registered", async () => {
  const calls = [];
  const handlers = createHandlers({
    allDb: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.includes("COUNT(*)")) return [{ total: 1 }];
      return [{
        id: 2,
        admissionNo: "A-1",
        surname: "STUDENT",
        eventType: "student_login",
        createdAt: "2026-12-22T02:23:50.000Z",
      }];
    },
  });

  const pageResponse = createResponse();
  handlers.get("GET /admin/audit")(
    { session: { teacher: { role: "superadmin" } } },
    pageResponse
  );
  assert.equal(pageResponse.view, "admin_audit");

  const response = createResponse();
  await handlers.get("GET /admin/api/audit-events")({
    query: { page: "2", limit: "500", eventType: "student_login", search: "A-1" },
  }, response);
  assert.equal(response.body.events[0].displayTime, "Tue, 22 Dec 2026, 03:23:50.000 WAT");
  assert.equal(response.body.limit, 100);
  assert.equal(response.body.page, 2);
  assert.equal(response.body.timeZone, "Africa/Lagos");
  assert.equal(calls[0].params[0], "student_login");
  assert.deepEqual(calls[0].params.slice(1), Array(7).fill("%A-1%"));
});

test("audit event filtering runs against SQLite and safely matches student details", async () => {
  const db = new sqlite3.Database(":memory:");
  const allDb = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
  });
  const runDb = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      error ? reject(error) : resolve(this);
    });
  });
  try {
    await runDb("CREATE TABLE students (admission_no TEXT, surname TEXT)");
    await runDb(`CREATE TABLE exam_attempt_events (
      id INTEGER PRIMARY KEY,
      admission_no TEXT,
      class TEXT,
      subject TEXT,
      paper_id TEXT,
      event_type TEXT,
      details TEXT,
      created_at TEXT,
      actor_role TEXT,
      actor_id INTEGER,
      actor_name TEXT
    )`);
    await runDb("INSERT INTO students VALUES (?, ?)", ["A%1", "ADA"]);
    await runDb(
      `INSERT INTO exam_attempt_events
       (id, admission_no, class, subject, paper_id, event_type, details, created_at, actor_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [1, "A%1", "JSS1", "Math", "paper-1", "answer_save", "saved", "2026-12-22T02:23:50.123Z", "System"]
    );
    const handlers = createHandlers({ allDb, runDb });
    const response = createResponse();
    await handlers.get("GET /admin/api/audit-events")({
      query: { search: "A%1", eventType: "answer_save" },
    }, response);
    assert.equal(response.body.total, 1);
    assert.equal(response.body.events[0].surname, "ADA");
    assert.equal(response.body.events[0].displayTime, "Tue, 22 Dec 2026, 03:23:50.123 WAT");
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
});

test("audit API rejects unknown event filters", async () => {
  const handlers = createHandlers();
  const response = createResponse();
  await handlers.get("GET /admin/api/audit-events")({
    query: { eventType: "DROP TABLE" },
  }, response);
  assert.equal(response.statusCode, 400);
});

test("incident reports are timestamped in UTC with the authenticated admin identity", async () => {
  let inserted;
  const handlers = createHandlers({
    now: () => new Date("2026-12-22T02:23:50.000Z"),
    runDb: async (sql, params) => {
      inserted = { sql, params };
      return { changes: 1 };
    },
  });
  const response = createResponse();
  await handlers.get("POST /admin/api/audit-incidents")({
    body: {
      admissionNo: "A-1",
      className: "JSS1",
      subject: "Mathematics",
      paperId: "paper-1",
      details: "Power interruption while student was answering.",
    },
    session: { teacher: { id: 7, role: "superadmin", full_name: "Admin One" } },
  }, response);
  assert.equal(response.statusCode, 201);
  assert.equal(inserted.params[5], "2026-12-22T02:23:50.000Z");
  assert.equal(inserted.params[6], "superadmin");
  assert.equal(inserted.params[7], 7);
  assert.equal(inserted.params[8], "Admin One");
});

test("incident reports require a meaningful bounded description", async () => {
  const handlers = createHandlers();
  const response = createResponse();
  await handlers.get("POST /admin/api/audit-incidents")({
    body: { details: "short" },
    session: { teacher: { id: 7, role: "superadmin" } },
  }, response);
  assert.equal(response.statusCode, 400);
});

test("student heartbeat records an interruption once and records reconnection", async () => {
  const loggedEvents = [];
  const now = Date.now();
  let activeSession = { lastSeen: now - 120_000, status: "active" };
  const handlers = new Map();
  const app = {
    get(route, ...middleware) {
      handlers.set(`GET ${route}`, middleware[middleware.length - 1]);
    },
    post(route, ...middleware) {
      handlers.set(`POST ${route}`, middleware[middleware.length - 1]);
    },
  };
  registerAdminMonitoringRoutes({
    app,
    requireSuperadmin: (_req, _res, next) => next(),
    requireSuperadminPage: (_req, _res, next) => next(),
    subjectLevelForClass: () => "JSS",
    finalizeExamAttempt: async () => null,
    STUDENT_RESCUE_WINDOW_MS: 86_400_000,
    LIVE_SESSION_TIMEOUT_MS: 60_000,
    logAttemptEvent: async (...args) => loggedEvents.push(args),
    getDb: async (sql) => sql.includes("exam_attempts")
      ? { started_at: now - 30_000, duration_ms: 3_600_000, paper_id: "paper-1" }
      : activeSession,
    runDb: async (sql, params) => {
      if (sql.includes("SET status = 'disconnected'")) {
        if (activeSession.status !== "active" || activeSession.lastSeen !== params[1]) {
          return { changes: 0 };
        }
        activeSession = { ...activeSession, status: "disconnected" };
        return { changes: 1 };
      }
      if (sql.includes("ON CONFLICT(admission_no)")) {
        activeSession = { lastSeen: params[3], status: "active" };
      }
      return { changes: 1 };
    },
  });
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    sendStatus(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await handlers.get("POST /api/ping")({
    session: { student: { admission_no: "A-1", surname: "STUDENT", class: "JSS1" } },
    body: { subject: "Mathematics", paperId: "paper-1" },
  }, response);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(loggedEvents.map((event) => event[4]), [
    "connection_interrupted",
    "connection_reconnected",
  ]);
});

test("student rescue identifies examination papers and numbered periodic tests", async () => {
  const db = new sqlite3.Database(":memory:");
  const handlers = new Map();
  const app = {
    get(route, ...middleware) {
      handlers.set(`GET ${route}`, middleware[middleware.length - 1]);
    },
    post(route, ...middleware) {
      handlers.set(`POST ${route}`, middleware[middleware.length - 1]);
    },
  };
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, (error) => error ? reject(error) : resolve());
  });
  try {
    await run("CREATE TABLE students (admission_no TEXT, surname TEXT, class TEXT)");
    await run(`CREATE TABLE completed_exams (
      admission_no TEXT, subject TEXT, class TEXT, paper_id TEXT
    )`);
    await run(`CREATE TABLE results (
      admission_no TEXT, subject TEXT, class TEXT, paper_id TEXT, paper_term TEXT, timestamp TEXT
    )`);
    await run("CREATE TABLE periodic_test_papers (paper_id TEXT, test_number INTEGER)");
    await run("INSERT INTO students VALUES ('A-1', 'ABLE', 'SSS1')");
    await run("INSERT INTO completed_exams VALUES ('A-1', 'Biology', 'SSS1', 'exam-1')");
    await run("INSERT INTO completed_exams VALUES ('A-1', 'Biology', 'SSS1', 'test-1')");
    const submittedAt = "2099-12-31 12:00:00";
    await run(
      "INSERT INTO results VALUES ('A-1', 'Biology', 'SSS1', 'exam-1', 'First_term', ?)",
      [submittedAt]
    );
    await run(
      "INSERT INTO results VALUES ('A-1', 'Biology', 'SSS1', 'test-1', 'First_term', ?)",
      [submittedAt]
    );
    await run("INSERT INTO periodic_test_papers VALUES ('test-1', 2)");

    registerAdminMonitoringRoutes({
      app,
      db,
      requireSuperadmin: (_req, _res, next) => next(),
      requireSuperadminPage: (_req, _res, next) => next(),
      subjectLevelForClass: () => "SSS",
      finalizeExamAttempt: async () => null,
      STUDENT_RESCUE_WINDOW_MS: 86_400_000,
      LIVE_SESSION_TIMEOUT_MS: 60_000,
    });
    let finishResponse;
    const responseReady = new Promise((resolve) => { finishResponse = resolve; });
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; finishResponse(this); return this; },
    };
    await handlers.get("GET /admin/api/submitted-students")({}, response);
    await responseReady;
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.length, 1, JSON.stringify(response.body));
    assert.deepEqual(
      response.body[0].finishedExams.map(({ paperType, testNumber, paperId }) =>
        ({ paperType, testNumber, paperId })
      ),
      [
        { paperType: "examination", testNumber: null, paperId: "exam-1" },
        { paperType: "periodic_test", testNumber: 2, paperId: "test-1" },
      ]
    );
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
});

test("administrator resets create a dated actor-attributed audit event in the same transaction", async () => {
  const statements = [];
  const handlers = new Map();
  const app = {
    get(route, ...middleware) {
      handlers.set(`GET ${route}`, middleware[middleware.length - 1]);
    },
    post(route, ...middleware) {
      handlers.set(`POST ${route}`, middleware[middleware.length - 1]);
    },
  };
  registerAdminMonitoringRoutes({
    app,
    requireSuperadmin: (_req, _res, next) => next(),
    requireSuperadminPage: (_req, _res, next) => next(),
    subjectLevelForClass: () => "JSS",
    finalizeExamAttempt: async () => null,
    STUDENT_RESCUE_WINDOW_MS: 86_400_000,
    LIVE_SESSION_TIMEOUT_MS: 60_000,
    getDb: async (sql) => sql.includes("FROM completed_exams")
      ? { paper_id: "paper-1" }
      : null,
    allDb: async (sql) => sql.includes("FROM exam_attempts")
      ? [{ paper_id: "paper-1" }]
      : [],
    runDb: async (sql, params) => {
      statements.push({ sql, params });
      return { changes: 1 };
    },
  });
  const response = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await handlers.get("POST /admin/reset-student")({
    body: { admission_no: "A-1", subject: "Mathematics", class: "JSS1", paper_id: "paper-1" },
    session: { teacher: { id: 8, role: "superadmin", full_name: "Admin Two" } },
  }, response);
  const event = statements.find(({ sql }) => sql.includes("'admin_attempt_reset'"));
  assert.ok(event);
  assert.equal(event.params[0], "A-1");
  assert.equal(event.params[3], "paper-1");
  assert.match(event.params[5], /Z$/);
  assert.equal(event.params[6], "superadmin");
  assert.equal(event.params[7], 8);
  assert.equal(event.params[8], "Admin Two");
  const scopedDeletes = statements.filter(({ sql }) => sql.includes("DELETE FROM"));
  assert.ok(scopedDeletes.length >= 4);
  scopedDeletes.forEach(({ sql, params }) => {
    assert.match(sql, /paper_id = \?/);
    assert.equal(params[3], "paper-1");
    assert.equal(params[4], "paper-1");
  });
  assert.equal(response.body.success, true);
});
