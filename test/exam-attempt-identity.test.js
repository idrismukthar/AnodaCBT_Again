const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3").verbose();
const { ensureExamAttemptIdentitySchema } = require("../lib/exam-attempt-identity");

function createDbHelpers(database) {
  return {
    allDb: (sql, params = []) => new Promise((resolve, reject) => {
      database.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
    }),
    runDb: (sql, params = []) => new Promise((resolve, reject) => {
      database.run(sql, params, function (error) {
        if (error) return reject(error);
        resolve(this);
      });
    }),
  };
}

test("migrates attempts without losing saved answers or paper evidence", async () => {
  const database = new sqlite3.Database(":memory:");
  const helpers = createDbHelpers(database);
  try {
    await helpers.runDb(`CREATE TABLE exam_attempts (
      admission_no TEXT NOT NULL,
      class TEXT NOT NULL,
      subject TEXT NOT NULL COLLATE NOCASE,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      answers TEXT NOT NULL DEFAULT '{}',
      flags TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      paper_snapshot TEXT,
      paper_filename TEXT,
      paper_term TEXT,
      paper_id TEXT,
      PRIMARY KEY (admission_no, class, subject)
    )`);
    await helpers.runDb(
      `INSERT INTO exam_attempts
       (admission_no, class, subject, started_at, duration_ms, answers, flags,
        current_index, updated_at, paper_snapshot, paper_filename, paper_term, paper_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ["STU-1", "SSS1", "Biology", 10, 60000, '{"0":2}', "[1]", 2, 20,
        '{"questions":[{"text":"Q"}]}', "biology.xlsx", "First_term", null]
    );

    await ensureExamAttemptIdentitySchema(helpers);
    const rows = await helpers.allDb("SELECT * FROM exam_attempts");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempt_id, 1);
    assert.equal(rows[0].answers, '{"0":2}');
    assert.equal(rows[0].paper_snapshot, '{"questions":[{"text":"Q"}]}');
    assert.equal(rows[0].paper_id, null);
    assert.deepEqual(
      (await helpers.allDb("PRAGMA table_info(exam_attempts)"))
        .filter((column) => column.pk)
        .map((column) => column.name),
      ["attempt_id"]
    );
  } finally {
    await new Promise((resolve, reject) => {
      database.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("allows separate papers per student but rejects duplicate attempts for one paper", async () => {
  const database = new sqlite3.Database(":memory:");
  const helpers = createDbHelpers(database);
  try {
    await helpers.runDb(`CREATE TABLE exam_attempts (
      admission_no TEXT NOT NULL,
      class TEXT NOT NULL,
      subject TEXT NOT NULL COLLATE NOCASE,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      answers TEXT NOT NULL DEFAULT '{}',
      flags TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      paper_snapshot TEXT,
      paper_filename TEXT,
      paper_term TEXT,
      paper_id TEXT,
      PRIMARY KEY (admission_no, class, subject)
    )`);
    await ensureExamAttemptIdentitySchema(helpers);

    const insertAttempt = (paperId) => helpers.runDb(
      `INSERT INTO exam_attempts
       (admission_no, class, subject, started_at, duration_ms, updated_at, paper_id)
       VALUES ('STU-1', 'SSS1', 'Biology', 10, 60000, 20, ?)`,
      [paperId]
    );
    await insertAttempt("paper-term-one");
    await insertAttempt("paper-term-two");
    await assert.rejects(() => insertAttempt("paper-term-one"), /UNIQUE constraint failed/);
    assert.equal((await helpers.allDb("SELECT COUNT(*) AS count FROM exam_attempts"))[0].count, 2);
  } finally {
    await new Promise((resolve, reject) => {
      database.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("removes a legacy student-only unique key even when attempt_id already exists", async () => {
  const database = new sqlite3.Database(":memory:");
  const helpers = createDbHelpers(database);
  try {
    await helpers.runDb(`CREATE TABLE exam_attempts (
      attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
      admission_no TEXT NOT NULL,
      class TEXT NOT NULL,
      subject TEXT NOT NULL COLLATE NOCASE,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      answers TEXT NOT NULL DEFAULT '{}',
      flags TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      paper_snapshot TEXT,
      paper_filename TEXT,
      paper_term TEXT,
      paper_id TEXT,
      UNIQUE (admission_no, class, subject)
    )`);
    await helpers.runDb(
      `INSERT INTO exam_attempts
       (attempt_id, admission_no, class, subject, started_at, duration_ms, updated_at, paper_id)
       VALUES (42, 'STU-1', 'SSS1', 'Biology', 10, 60000, 20, 'paper-term-one')`
    );

    await ensureExamAttemptIdentitySchema(helpers);
    await helpers.runDb(
      `INSERT INTO exam_attempts
       (admission_no, class, subject, started_at, duration_ms, updated_at, paper_id)
       VALUES ('STU-1', 'SSS1', 'Biology', 10, 60000, 20, 'paper-term-two')`
    );
    assert.equal(
      (await helpers.allDb("SELECT attempt_id FROM exam_attempts WHERE attempt_id = 42")).length,
      1
    );
    assert.equal((await helpers.allDb("SELECT COUNT(*) AS count FROM exam_attempts"))[0].count, 2);
  } finally {
    await new Promise((resolve, reject) => {
      database.close((error) => error ? reject(error) : resolve());
    });
  }
});
