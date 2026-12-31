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
      const routes = Array.isArray(route) ? route : [route];
      routes.forEach((routePath) =>
        handlers.set(`${method.toUpperCase()} ${routePath}`, middleware[middleware.length - 1])
      );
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
    render(view, data) { this.view = view; this.data = data; return this; },
    redirect(location) { this.redirectTo = location; return this; },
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

test("student login returns to the periodic-test page when it was the requested destination", () => {
  const student = {
    admission_no: "A1",
    surname: "ABLE",
    class: "JSS1",
    subjects: "[]",
  };
  const studentRoutes = createRouteHarness(registerStudentRoutes, {
    db: { get: (_sql, _params, callback) => callback(null, student) },
    logAttemptEvent: () => {},
  });
  const loginPage = createResponse();
  studentRoutes.get("GET /")({ query: { returnTo: "/periodic-test" } }, loginPage);
  assert.equal(loginPage.data.returnTo, "/periodic-test");

  const request = {
    body: {
      admission_no: "A1",
      surname: "ABLE",
      student_class: "JSS1",
      return_to: loginPage.data.returnTo,
    },
    session: {},
  };
  const loginResponse = createResponse();
  studentRoutes.get("POST /login")(request, loginResponse);
  assert.equal(loginResponse.redirectTo, "/periodic-test");
  assert.equal(request.session.student, student);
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

test("admin results data uses the examination paper and returns its cumulative CA marks", async () => {
  const rows = [{ admission_no: "A1", score: 35, total: 45, continuous_assessment_score: 40 }];
  const queryCalls = [];
  const answerOptions = [
    { result_id: 1, admission_no: "A1", paper_type: "examination", test_number: null, answer_available: 1 },
    { result_id: 2, admission_no: "A1", paper_type: "periodic_test", test_number: 1, answer_available: 1 },
    { result_id: 3, admission_no: "A1", paper_type: "periodic_test", test_number: 2, answer_available: 0 },
  ];
  const resultRoutes = createRouteHarness(registerAdminResultsRoutes, {
    normalizeAcademicSession: (value) => value,
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    subjectNamesMatch: () => true,
    getAcademicSessions: () => ["2026/2027"],
    REPORT_RESULTS_FOR_PAPER_QUERY: "SELECT * FROM report_results",
    getDb: async (sql) => {
      if (sql.includes("subject_catalog")) return { exists: true };
      if (sql.includes("FROM exam_papers")) {
        return {
          paper_id: "exam-1",
          academic_session: "2026/2027",
          term: "First_term",
          class: "JSS1",
          subject: "Mathematics",
          questions_json: JSON.stringify([{ marks: 45 }]),
        };
      }
      if (sql.includes("exam_question_rules")) return { question_count: 1 };
      return null;
    },
    allDb: async (sql, params) => {
      queryCalls.push(params);
      return sql.includes("audit_result") ? answerOptions : rows;
    },
    calculateMaximumMarks: (questions) => questions.reduce((sum, question) => sum + question.marks, 0),
    reportCardMarkSplit: () => ({
      continuousAssessmentMarks: 40,
      mcqMarks: 45,
      theoryMarks: 15,
      totalMarks: 100,
    }),
    scorecardUpload: { single: () => (_req, _res, next) => next() },
  });
  const response = createResponse();
  await resultRoutes.get("GET /admin/api/results-data")({
    query: {
      academicSession: "2026/2027",
      term: "First_term",
      class: "JSS1",
      subject: "Mathematics",
    },
  }, response);
  assert.equal(response.body.paperId, "exam-1");
  assert.equal(response.body.examMaximumMarks, 45);
  assert.deepEqual(response.body.markSplit, {
    continuousAssessmentMarks: 40,
    mcqMarks: 45,
    theoryMarks: 15,
    totalMarks: 100,
  });
  assert.deepEqual(response.body.rows, [{
    ...rows[0],
    answer_options: [
      { resultId: 1, paperType: "examination", testNumber: null, available: true },
      { resultId: 2, paperType: "periodic_test", testNumber: 1, available: true },
      { resultId: 3, paperType: "periodic_test", testNumber: 2, available: false },
    ],
  }]);
  assert.deepEqual(queryCalls[0], [
    "Mathematics",
    "2026/2027",
    "First_term",
    "Mathematics",
    "exam-1",
    "JSS1",
  ]);
  assert.deepEqual(queryCalls[1], ["JSS1", "Mathematics", "2026/2027", "First_term"]);
});

test("student answer audit lookup accepts a periodic test result for its selected context", async () => {
  let auditLookupSql = "";
  const resultRoutes = createRouteHarness(registerAdminResultsRoutes, {
    getAcademicSessions: () => ["2026/2027"],
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    subjectNamesMatch: () => true,
    getDb: async (sql) => {
      auditLookupSql = sql;
      return {
        id: 2,
        paper_id: "test-1",
        admission_no: "A1",
        class: "JSS1",
        subject: "Mathematics",
        paper_academic_session: "2026/2027",
        paper_term: "First_term",
        answer_details: null,
        integrity_signature: null,
      };
    },
    scorecardUpload: { single: () => (_req, _res, next) => next() },
  });
  const response = createResponse();
  await resultRoutes.get("GET /admin/api/student-scorecard/:resultId")({
    params: { resultId: "2" },
    query: {
      academicSession: "2026/2027",
      term: "First_term",
      class: "JSS1",
      subject: "Mathematics",
    },
  }, response);
  assert.equal(response.statusCode, 410);
  assert.match(auditLookupSql, /LEFT JOIN periodic_test_papers AS test_paper/);
});

test("admin results Excel export writes cumulative CA into the CA column", async () => {
  const rows = [{
    admission_no: "A1",
    surname: "Able",
    weighted_score: 45,
    continuous_assessment_score: 27,
  }];
  const exportSheet = {
    columns: [],
    rows: [],
    addRow(row) { this.rows.push(row); },
  };
  class Workbook {
    constructor() {
      this.calcProperties = {};
      this.xlsx = { writeBuffer: async () => Buffer.from("xlsx") };
    }
    addWorksheet() { return exportSheet; }
  }
  const resultRoutes = createRouteHarness(registerAdminResultsRoutes, {
    normalizeAcademicSession: (value) => value,
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    subjectNamesMatch: () => true,
    getAcademicSessions: () => ["2026/2027"],
    getDb: async (sql) => {
      if (sql.includes("subject_catalog")) return { exists: true };
      if (sql.includes("FROM exam_papers")) {
        return {
          paper_id: "exam-1",
          academic_session: "2026/2027",
          term: "First_term",
          class: "JSS1",
          subject: "Mathematics",
          questions_json: JSON.stringify([{ marks: 45 }]),
        };
      }
      if (sql.includes("exam_question_rules")) return { question_count: 1 };
      return null;
    },
    allDb: async () => rows,
    calculateMaximumMarks: (questions) => questions.reduce((sum, question) => sum + question.marks, 0),
    reportCardMarkSplit: () => ({
      continuousAssessmentMarks: 40,
      mcqMarks: 45,
      theoryMarks: 15,
      totalMarks: 100,
    }),
    reportCardColumnHeaders: () => [
      "CA (40 MARKS)",
      "MCQ (45 MARKS)",
      "THEORY (15 MARKS)",
      "TOTAL (100)",
    ],
    scorecardUpload: { single: () => (_req, _res, next) => next() },
    ExcelJS: { Workbook },
  });
  const response = createResponse();
  await resultRoutes.get("POST /admin/save-excel-to-folder")({
    body: {
      academicSession: "2026/2027",
      term: "First_term",
      class: "JSS1",
      subject: "Mathematics",
    },
  }, response);
  assert.equal(exportSheet.columns[2].header, "CA (40 MARKS)");
  assert.equal(exportSheet.rows[0].ca, 27);
  assert.equal(response.body.toString(), "xlsx");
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
  assert.equal(setterRoutes.has("GET /periodic-test/setter"), true);
  assert.equal(setterRoutes.has("POST /setter/new/api/publish"), true);
  assert.equal(setterRoutes.has("POST /setter/new/api/json/preview"), true);
});

test("periodic test publishing rejects marks above 40 and stores separate test papers", async () => {
  const statements = [];
  const setterRoutes = createRouteHarness(registerNewSetterRoutes, {
    db: { get() {}, run() {} },
    jsonImportUpload: { single: () => (_req, _res, next) => next() },
    excelImportUpload: { single: () => (_req, _res, next) => next() },
    fs: {},
    path,
    crypto: require("node:crypto"),
    XLSX: {},
    ExcelJS: {},
    JSZip: {},
    normalizeAcademicSession: (value) => value,
    subjectLevelForClass: () => "JSS",
    subjectNameIsValid: () => true,
    getDb: async (sql) => sql.includes("subject_catalog") ? { registered: true } : null,
    runDb: async (sql, params) => {
      statements.push({ sql, params });
      return { changes: 1 };
    },
  });
  const publish = setterRoutes.get("POST /setter/new/api/publish");
  const body = {
    assessmentType: "periodic-test",
    academicSession: "2026/2027",
    term: "First_term",
    className: "JSS1",
    subject: "Mathematics",
    testNumber: 1,
    duration: 30,
    questions: [{ text: "Question", options: ["A", "B", "C", "D"], correct: 0 }],
    questionsPerStudent: 1,
    totalMark: 40.01,
  };
  const overLimitResponse = createResponse();
  await publish({ body, session: { teacher: { id: 1, role: "superadmin" } } }, overLimitResponse);
  assert.equal(overLimitResponse.statusCode, 400);
  assert.equal(statements.length, 0);

  const validResponse = createResponse();
  await publish({
    body: { ...body, totalMark: 40 },
    session: { teacher: { id: 1, role: "superadmin" } },
  }, validResponse);
  assert.equal(validResponse.statusCode, 201);
  assert.equal(validResponse.body.assessmentType, "periodic-test");
  assert.match(statements[0].sql, /INSERT INTO periodic_test_papers/);
  assert.equal(statements[0].params[7], 40);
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
