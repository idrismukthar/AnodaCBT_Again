const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3").verbose();
const { initializeBaseSchema } = require("../database/schema");
const { createDatabaseMigrations } = require("../database/migrations");
const { openDatabase } = require("../database/connection");

function getDb(db, sql) {
  return new Promise((resolve, reject) => {
    db.all(sql, (error, rows) => error ? reject(error) : resolve(rows));
  });
}

test("base schema initialization is repeatable and creates application tables", async () => {
  const db = new sqlite3.Database(":memory:");
  try {
    initializeBaseSchema(db);
    initializeBaseSchema(db);
    const tables = await getDb(
      db,
      `SELECT name FROM sqlite_master WHERE type = 'table'`
    );
    const names = new Set(tables.map((table) => table.name));
    for (const tableName of [
      "students",
      "staff",
      "results",
      "exam_papers",
      "periodic_test_papers",
      "exam_attempts",
      "question_banks",
      "questions",
      "new_setter_drafts",
      "application_secrets",
      "student_profiles",
      "academic_sessions",
      "academic_terms",
      "student_enrollments",
      "student_status_history",
      "session_transition_runs",
    ]) {
      assert.equal(names.has(tableName), true, `${tableName} should be initialized`);
    }
  } finally {
    await new Promise((resolve, reject) => {
      db.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("database connection enables and enforces SQLite foreign keys", async () => {
  const db = openDatabase(":memory:");
  try {
    const enabled = await new Promise((resolve, reject) => {
      db.get("PRAGMA foreign_keys", (error, row) =>
        error ? reject(error) : resolve(row.foreign_keys)
      );
    });
    assert.equal(enabled, 1);
    initializeBaseSchema(db);
    await getDb(db, `SELECT name FROM sqlite_master WHERE type = 'table'`);
    await new Promise((resolve, reject) => {
      db.run(
        `INSERT INTO question_banks (name, owner_staff_id) VALUES (?, ?)`,
        ["orphaned bank", 987654],
        (error) => error ? resolve(error) : reject(new Error("Foreign key violation was accepted."))
      );
    }).then((error) => {
      assert.match(error.message, /FOREIGN KEY/i);
    });
  } finally {
    await new Promise((resolve, reject) => {
      db.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("periodic tests support repeated test numbers while enforcing the 40-mark maximum", async () => {
  const db = new sqlite3.Database(":memory:");
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, (error) => error ? reject(error) : resolve());
  });
  try {
    initializeBaseSchema(db);
    await getDb(db, `SELECT name FROM sqlite_master WHERE type = 'table'`);
    const insert = `INSERT INTO periodic_test_papers
      (paper_id, academic_session, term, class, subject, test_number, duration_minutes,
       maximum_marks, questions_per_student, questions_json)
      VALUES (?, '2026/2027', 'First_term', 'JSS1', 'Mathematics', ?, 30, ?, 1, '[]')`;
    await run(insert, ["test-1", 1, 40]);
    await run(insert, ["test-2", 2, 20]);
    await assert.rejects(run(insert, ["test-3", 3, 40.01]), /CHECK constraint failed/);
    const tests = await new Promise((resolve, reject) => {
      db.all(
        `SELECT test_number FROM periodic_test_papers
         WHERE academic_session = '2026/2027' ORDER BY test_number`,
        (error, rows) => error ? reject(error) : resolve(rows)
      );
    });
    assert.deepEqual(tests.map((row) => row.test_number), [1, 2]);
  } finally {
    await new Promise((resolve, reject) => {
      db.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("database migration factory exposes startup migration functions", () => {
  const migrations = createDatabaseMigrations({
    allDb: async () => [],
    getDb: async () => null,
    runDb: async () => ({}),
    subjectLevelForClass: () => null,
    getCurrentAcademicSession: () => "2025/2026",
    ACADEMIC_SESSION_START_YEAR: 2025,
    examTermFromFilename: () => null,
    saveExamPaper: async () => ({}),
    examPapers: new Map(),
    examPaperKey: () => "",
  });
  for (const migrationName of [
    "ensureStaffSchema",
    "ensureSubjectSchema",
    "ensureCompletedExamsSchema",
    "ensureActiveSessionsSchema",
    "ensureAssessmentEvidenceSchema",
    "ensureExamPapersSchema",
    "ensureTermAwareExamSchema",
    "ensureStudentLifecycleSchema",
  ]) {
    assert.equal(typeof migrations[migrationName], "function");
  }
});

test("exam-paper migration preserves related rows with foreign keys enabled", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ttl-cbt-paper-migration-"));
  fs.mkdirSync(path.join(root, "data", "exams"), { recursive: true });
  const db = new sqlite3.Database(":memory:");
  const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      error ? reject(error) : resolve(this);
    });
  });
  const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
  });
  const all = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
  });

  try {
    await run("PRAGMA foreign_keys = ON");
    await run(`CREATE TABLE exam_papers (
      paper_id TEXT PRIMARY KEY,
      term TEXT NOT NULL,
      class TEXT NOT NULL,
      subject TEXT NOT NULL COLLATE NOCASE,
      duration_minutes INTEGER NOT NULL,
      questions_json TEXT NOT NULL,
      source_filename TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(term, class, subject)
    )`);
    await run("CREATE TABLE exam_question_rules (paper_id TEXT REFERENCES exam_papers(paper_id))");
    await run("CREATE TABLE exam_paper_questions (paper_id TEXT REFERENCES exam_papers(paper_id))");
    await run("CREATE TABLE active_exams (subject TEXT, class TEXT, is_active INTEGER, PRIMARY KEY (subject, class))");
    await run(`CREATE TABLE exam_attempt_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_no TEXT NOT NULL,
      class TEXT,
      subject TEXT,
      paper_id TEXT,
      event_type TEXT NOT NULL,
      details TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await run(
      `INSERT INTO exam_papers
       (paper_id, term, class, subject, duration_minutes, questions_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ["paper-1", "First Term", "JSS1", "Mathematics", 40, '[{"text":"Q"}]', "2025-09-01"]
    );
    await run("INSERT INTO exam_question_rules (paper_id) VALUES (?)", ["paper-1"]);
    await run("INSERT INTO exam_paper_questions (paper_id) VALUES (?)", ["paper-1"]);
    await run("INSERT INTO active_exams (subject, class, is_active) VALUES (?, ?, 1)", ["Mathematics", "JSS1"]);

    const migrations = createDatabaseMigrations({
      allDb: all,
      getDb: get,
      runDb: run,
      subjectLevelForClass: () => "JSS",
      getCurrentAcademicSession: () => "2025/2026",
      ACADEMIC_SESSION_START_YEAR: 2025,
      examTermFromFilename: () => null,
      saveExamPaper: async () => {},
      examPapers: new Map(),
      examPaperKey: () => "paper",
      projectRoot: root,
    });
    await migrations.ensureExamPapersSchema();

    assert.equal((await get("PRAGMA foreign_keys")).foreign_keys, 1);
    assert.equal((await get("SELECT academic_session FROM exam_papers WHERE paper_id = ?", ["paper-1"])).academic_session, "2025/2026");
    assert.equal((await get("SELECT lifecycle_status FROM exam_papers WHERE paper_id = ?", ["paper-1"])).lifecycle_status, "active");
    assert.equal((await get("SELECT paper_id FROM active_exams WHERE subject = 'Mathematics'")).paper_id, "paper-1");
    const eventColumns = new Set((await all("PRAGMA table_info(exam_attempt_events)")).map((column) => column.name));
    assert.equal(eventColumns.has("actor_role"), true);
    assert.equal(eventColumns.has("actor_id"), true);
    assert.equal(eventColumns.has("actor_name"), true);
    assert.equal((await get("SELECT COUNT(*) AS count FROM exam_question_rules")).count, 1);
    assert.equal((await get("SELECT COUNT(*) AS count FROM exam_paper_questions")).count, 1);
    assert.deepEqual(await all("PRAGMA foreign_key_check"), []);
  } finally {
    await new Promise((resolve, reject) => {
      db.close((error) => error ? reject(error) : resolve());
    });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
