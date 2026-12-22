const test = require("node:test");
const assert = require("node:assert/strict");
const { registerQuestionBankRoutes } = require("../routes/question-bank.routes");
const { registerQuestionBankPaperRoutes } = require("../routes/question-bank-papers");
const { registerAdminManagementRoutes } = require("../routes/admin-management");
const { registerStudentRoutes } = require("../routes/student.routes");
const { registerAdminMonitoringRoutes } = require("../routes/admin-monitoring");
const { registerExamStartRoutes } = require("../routes/exam-start.routes");
const { registerAdminResultsRoutes } = require("../routes/admin-results.routes");
const { registerNewSetterRoutes } = require("../routes/new-setter.routes");
const { registerSetterDraftRoutes } = require("../routes/setter-drafts.routes");
const { registerExamManagementRoutes } = require("../routes/exam-management.routes");
const path = require("node:path");

function createRouteHarness(register, dependencies = {}) {
  const handlers = new Map();
  const app = {};
  for (const method of ["get", "post", "put", "delete"]) {
    app[method] = (route, ...middleware) => {
      handlers.set(`${method.toUpperCase()} ${route}`, middleware[middleware.length - 1]);
    };
  }
  register({ app, requireStaff: (_req, _res, next) => next(),
    requireSuperadmin: (_req, _res, next) => next(), allDb: async () => [],
    getDb: async () => null, runDb: async () => ({ changes: 1 }),
    persistExamPaperWithSubjectCheck: async () => ({ questions: [] }),
    deleteExamPaperRecord: async () => "Deleted paper.",
    projectRoot: process.cwd(), ...dependencies });
  return handlers;
}

function createResponse() {
  return {
    statusCode: 200,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    set(headers) { Object.assign(this.headers, headers); return this; },
    send(body) { this.body = body; return this; },
  };
}

test("question-bank routers register all expected management endpoints", () => {
  const bankRoutes = createRouteHarness(registerQuestionBankRoutes);
  const paperRoutes = createRouteHarness(registerQuestionBankPaperRoutes);
  assert.equal(bankRoutes.has("GET /setter/api/banks"), true);
  assert.equal(bankRoutes.has("POST /setter/api/banks/:bankId/questions"), true);
  assert.equal(bankRoutes.has("POST /setter/api/questions/:questionId/review"), true);
  assert.equal(paperRoutes.has("GET /question-bank/api/papers"), true);
  assert.equal(paperRoutes.has("PUT /question-bank/api/papers/:paperId"), true);
  assert.equal(paperRoutes.has("GET /question-bank/api/papers/:paperId/export"), true);
});

test("admin management router owns staff and subject account routes", () => {
  const adminRoutes = createRouteHarness(registerAdminManagementRoutes, {
    db: { all() {} },
    logStaffActivity() {},
    setStaffSessionUser() {},
    subjectNameIsValid: () => true,
    subjectLevelForClass: () => "JSS",
    subjectNamesMatch: () => true,
    bcrypt: {},
    getAcademicSessions: () => ["2025/2026"],
    getCurrentAcademicSession: () => "2025/2026",
  });
  assert.equal(adminRoutes.has("GET /admin/subjects"), true);
  assert.equal(adminRoutes.has("GET /admin/api/subjects"), true);
  assert.equal(adminRoutes.has("POST /admin/staff"), true);
  assert.equal(adminRoutes.has("POST /admin/staff/:id/password"), true);
  assert.equal(adminRoutes.has("POST /staff/account/password"), true);
});

test("admin dashboard renders academic session choices from injected helpers", () => {
  let academicSessionsCalls = 0;
  let currentSessionCalls = 0;
  const handlers = createRouteHarness(registerAdminManagementRoutes, {
    db: {
      all(...args) {
        const callback = args[args.length - 1];
        callback(null, []);
      },
    },
    logStaffActivity() {},
    setStaffSessionUser() {},
    subjectNameIsValid: () => true,
    subjectLevelForClass: () => "JSS",
    subjectNamesMatch: () => true,
    bcrypt: {},
    getAcademicSessions: () => {
      academicSessionsCalls += 1;
      return ["2025/2026"];
    },
    getCurrentAcademicSession: () => {
      currentSessionCalls += 1;
      return "2025/2026";
    },
  });
  let rendered;
  handlers.get("GET /admin")({
    session: { teacher: { role: "superadmin" } },
  }, {
    render(view, data) {
      rendered = { view, data };
    },
    status() { return this; },
    send() { return this; },
  });
  assert.equal(rendered.view, "superadmin");
  assert.deepEqual(rendered.data.academicSessions, ["2025/2026"]);
  assert.equal(rendered.data.currentAcademicSession, "2025/2026");
  assert.equal(academicSessionsCalls, 1);
  assert.equal(currentSessionCalls, 1);
});

test("student router owns dashboard, answer synchronization, and submission endpoints", () => {
  const studentRoutes = createRouteHarness(registerStudentRoutes, {
    db: { get() {}, all() {} },
    studentLoginLimiter: (_req, _res, next) => next(),
    subjectLevelForClass: () => "JSS",
    subjectNamesMatch: () => true,
    loadExamPaper: () => ({}),
    examTermFromFilename: () => "",
    finalizeExamAttempt: async () => ({}),
    logAttemptEvent() {},
    scorecardAnswerRows: () => [],
    signScorecard: async () => "signature",
    calculateMaximumMarks: () => 0,
    resolveActiveStudentExamPaperId: async () => null,
  });
  assert.equal(studentRoutes.has("GET /"), true);
  assert.equal(studentRoutes.has("GET /dashboard"), true);
  assert.equal(studentRoutes.has("POST /api/save-answers"), true);
  assert.equal(studentRoutes.has("POST /submit-results"), true);
  assert.equal(studentRoutes.has("GET /logout"), true);
});

test("exam paper approval is recorded and only pending papers can be approved", async () => {
    const statements = [];
    let paperStatus = "submitted_for_review";
    const adminRoutes = createRouteHarness(registerExamManagementRoutes, {
      getDb: async () => ({ paper_id: "paper-1", lifecycle_status: paperStatus }),
      runDb: async (sql, params) => {
        statements.push({ sql, params });
        if (sql.includes("SET lifecycle_status = 'approved'")) paperStatus = "approved";
        return { changes: 1 };
      },
    });
    const approve = adminRoutes.get("POST /admin/api/papers/:paperId/approve");
    assert.equal(typeof approve, "function");
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await approve({
      params: { paperId: "paper-1" },
      session: { teacher: { id: 12, role: "superadmin" } },
    }, response);
    assert.equal(response.body.lifecycleStatus, "approved");
    assert.equal(statements[0].params[1], 12);
    assert.match(statements[0].params[0], /Z$/);

    const duplicateResponse = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await approve({
      params: { paperId: "paper-1" },
      session: { teacher: { id: 12, role: "superadmin" } },
    }, duplicateResponse);
    assert.equal(duplicateResponse.statusCode, 409);
});

test("unapproved examination papers cannot be activated", async () => {
    const handlers = createRouteHarness(registerExamManagementRoutes, {
      examPapers: new Map([["paper", {
        paperId: "paper-1",
        class: "JSS1",
        subject: "Mathematics",
      }]]),
      subjectNamesMatch: () => true,
      getDb: async () => ({ lifecycle_status: "submitted_for_review" }),
    });
    const response = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    await handlers.get("POST /admin/toggle-exam")({
      body: {
        subject: "Mathematics",
        studentClass: "JSS1",
        paperId: "paper-1",
        action: "activate",
      },
    }, response);
    assert.equal(response.statusCode, 409);
    assert.match(response.body.message, /Approve/);
});

test("admin monitoring router owns submitted-student and live-status endpoints", () => {
  const monitoringRoutes = createRouteHarness(registerAdminMonitoringRoutes, {
    db: { all() {} },
    requireSuperadminPage: (_req, _res, next) => next(),
    subjectLevelForClass: () => "JSS",
    finalizeExamAttempt: async () => ({}),
    STUDENT_RESCUE_WINDOW_MS: 24 * 60 * 60 * 1000,
    LIVE_SESSION_TIMEOUT_MS: 60 * 1000,
  });
  assert.equal(monitoringRoutes.has("GET /admin/live"), true);
  assert.equal(monitoringRoutes.has("GET /admin/api/submitted-students"), true);
  assert.equal(monitoringRoutes.has("POST /admin/reset-student"), true);
  assert.equal(monitoringRoutes.has("POST /api/ping"), true);
  assert.equal(monitoringRoutes.has("GET /admin/api/live-status"), true);
});

test("exam-start router owns the student paper-entry endpoint", () => {
  const examRoutes = createRouteHarness(registerExamStartRoutes, {
    db: { get() {}, run() {} },
    subjectNamesMatch: () => true,
    ensureSubjectForClass: (_studentClass, _subject, callback) => callback(null, true),
    loadExamPaper: () => ({}),
    generateBankAttemptPaper: async () => null,
    createPaperSnapshot: () => "{}",
    examTermFromFilename: () => "",
    finalizeExamAttempt: async () => ({}),
    logAttemptEvent() {},
  });
  assert.equal(examRoutes.has("GET /start-exam/:subject"), true);
});

test("admin results router owns report and scorecard endpoints", () => {
  const resultRoutes = createRouteHarness(registerAdminResultsRoutes, {
    normalizeAcademicSession: (value) => value,
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    subjectNamesMatch: () => true,
    getAcademicSessions: () => ["2025/2026"],
    calculateMaximumMarks: () => 0,
    reportCardMarkSplit: () => ({}),
    reportCardColumnHeaders: () => ["CA", "MCQ", "Theory", "Total"],
    REPORT_RESULTS_FOR_PAPER_QUERY: "SELECT 1",
    SCORECARD_HEADERS: [],
    signScorecard: async () => "signature",
    signScorecardAnalytics: async () => "signature",
    scorecardSignaturesMatch: () => true,
    scorecardAnalyticsRows: () => [],
    scorecardDifferences: () => [],
    scorecardUpload: { single: () => (_req, _res, next) => next() },
    ExcelJS: {},
    path,
  });
  assert.equal(resultRoutes.has("GET /admin/api/results-data"), true);
  assert.equal(resultRoutes.has("GET /admin/api/student-scorecard/:resultId"), true);
  assert.equal(resultRoutes.has("POST /admin/api/verify-scorecard"), true);
  assert.equal(resultRoutes.has("POST /admin/save-excel-to-folder"), true);
});

test("new setter router owns imports and publishing routes", () => {
  const upload = { single: () => (_req, _res, next) => next() };
  const setterRoutes = createRouteHarness(registerNewSetterRoutes, {
    db: { get() {}, run() {} },
    jsonImportUpload: upload,
    excelImportUpload: upload,
    fs: {},
    path,
    crypto: {},
    XLSX: {},
    ExcelJS: {},
    JSZip: {},
    getAcademicSessions: () => [],
    getCurrentAcademicSession: () => "",
    normalizeAcademicSession: (value) => value,
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    subjectNamesMatch: () => true,
    normalizeTraditionalQuestions: () => [],
    calculateMaximumMarks: () => 0,
    validateNewSetterConfiguration: () => ({}),
    remapShuffledOptions: () => [],
    canAccessNewSetterDraft: () => true,
    getNewSetterDraftAccessScope: () => ({ clause: "1 = 1", params: [] }),
    persistExamPaperWithSubjectCheck: async () => ({}),
    projectRoot: process.cwd(),
  });
  assert.equal(setterRoutes.has("GET /setter"), true);
  assert.equal(setterRoutes.has("POST /setter/new/api/publish"), true);
  assert.equal(setterRoutes.has("POST /setter/new/api/json/preview"), true);
});

test("setter draft router owns import audits and draft lifecycle routes", () => {
  const draftRoutes = createRouteHarness(registerSetterDraftRoutes, {
    db: { get() {}, run() {} },
    canAccessNewSetterDraft: () => true,
    getNewSetterDraftAccessScope: () => ({ clause: "1 = 1", params: [] }),
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    subjectNamesMatch: () => true,
  });
  assert.equal(draftRoutes.has("POST /setter/api/import-jobs"), true);
  assert.equal(draftRoutes.has("GET /setter/api/drafts"), true);
  assert.equal(draftRoutes.has("POST /setter/api/drafts/:draftId/transition"), true);
});

test("exam management router owns paper publishing, listing, and lifecycle endpoints", () => {
  const examRoutes = createRouteHarness(registerExamManagementRoutes, {
    db: { all() {} },
    requireSuperadminPage: (_req, _res, next) => next(),
    requireStaff: (_req, _res, next) => next(),
    crypto: {},
    upload: { single: () => (_req, _res, next) => next() },
    getAcademicSessions: () => [],
    getCurrentAcademicSession: () => "",
    normalizeAcademicSession: (value) => value,
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    subjectNamesMatch: () => true,
    calculateMaximumMarks: () => 0,
    normalizeBankQuestionRules: () => ({}),
    pickConstrainedQuestions: () => [],
    persistExamPaperWithSubjectCheck: async () => ({}),
    deleteExamPaperRecord: async () => "",
    examPapers: new Map(),
    secureShuffle: (values) => values,
    EXAM_TERMS: new Map(),
  });
  assert.equal(examRoutes.has("GET /admin/results"), true);
  assert.equal(examRoutes.has("GET /admin/my-exams"), true);
  assert.equal(examRoutes.has("POST /admin/save-exam-file"), true);
  assert.equal(examRoutes.has("POST /setter/api/papers/from-bank"), true);
  assert.equal(examRoutes.has("DELETE /admin/api/papers/:paperId"), true);
});

test("question-bank paper list route returns the service result", async () => {
  const papers = [{ paperId: "paper-1", subject: "Biology" }];
  const handlers = createRouteHarness(registerQuestionBankPaperRoutes, {
    allDb: async () => papers,
  });
  const response = createResponse();
  await handlers.get("GET /question-bank/api/papers")({}, response);
  assert.deepEqual(response.body, { success: true, papers });
});

test("question-bank paper JSON export keeps its existing document contract", async () => {
  const handlers = createRouteHarness(registerQuestionBankPaperRoutes, {
    getDb: async () => ({
      paper_id: "paper-1",
      academic_session: "2025/2026",
      term: "First_term",
      class: "JSS1",
      subject: "Biology",
      duration_minutes: 40,
      questions_json: JSON.stringify([{ text: "Q1", options: ["A", "B"], correct: 0 }]),
    }),
  });
  const response = createResponse();
  await handlers.get("GET /question-bank/api/papers/:paperId/export")({
    query: { format: "json" },
    params: { paperId: "paper-1" },
  }, response);
  assert.equal(response.headers["Content-Type"], "application/json; charset=utf-8");
  assert.match(response.headers["Content-Disposition"], /2025_2026_First_term_JSS1_Biology\.json/);
  const paper = JSON.parse(response.body);
  assert.equal(paper.paperId, "paper-1");
  assert.equal(paper.questions[0].text, "Q1");
});
