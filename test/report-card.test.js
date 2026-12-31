const test = require("node:test");
const assert = require("node:assert/strict");
const sqlite3 = require("sqlite3").verbose();
const {
  reportCardMarkSplit,
  reportCardColumnHeaders,
  REPORT_RESULTS_FOR_PAPER_QUERY,
} = require("../lib/report-card");

test("allocates CA, configured MCQ, and remaining theory marks to 100", () => {
  assert.deepEqual(reportCardMarkSplit(40), {
    continuousAssessmentMarks: 40,
    mcqMarks: 40,
    theoryMarks: 20,
    totalMarks: 100,
  });
  assert.deepEqual(reportCardMarkSplit(42.5), {
    continuousAssessmentMarks: 40,
    mcqMarks: 42.5,
    theoryMarks: 17.5,
    totalMarks: 100,
  });
  assert.deepEqual(reportCardColumnHeaders(reportCardMarkSplit(40)), [
    "CA (40 MARKS)",
    "MCQ (40 MARKS)",
    "THEORY (20 MARKS)",
    "TOTAL (100)",
  ]);
  assert.deepEqual(reportCardColumnHeaders(reportCardMarkSplit(45)), [
    "CA (40 MARKS)",
    "MCQ (45 MARKS)",
    "THEORY (15 MARKS)",
    "TOTAL (100)",
  ]);
});

test("rejects configured exam marks outside the 60-mark exam allocation", () => {
  assert.throws(() => reportCardMarkSplit(60.01), /between 0 and 60/);
  assert.throws(() => reportCardMarkSplit(Number.NaN), /between 0 and 60/);
});

test("selects scores only from the chosen paper and leaves others not taken", async () => {
  const db = new sqlite3.Database(":memory:");
  try {
    await new Promise((resolve, reject) => db.exec(`
      CREATE TABLE students (admission_no TEXT, surname TEXT, class TEXT);
      CREATE TABLE periodic_test_papers (
        paper_id TEXT PRIMARY KEY,
        academic_session TEXT,
        term TEXT,
        class TEXT,
        subject TEXT,
        maximum_marks REAL
      );
      CREATE TABLE results (
        id INTEGER PRIMARY KEY,
        admission_no TEXT,
        surname TEXT,
        class TEXT,
        subject TEXT,
        score REAL,
        total REAL,
        weighted_score REAL,
        student_name TEXT,
        paper_term TEXT,
        paper_id TEXT,
        timestamp TEXT,
        answer_details TEXT,
        integrity_signature TEXT
      );
      INSERT INTO students VALUES
        ('student-a', 'Able', 'SSS1'),
        ('student-b', 'Baker', 'SSS1'),
        ('student-c', 'Cole', 'SSS1');
      INSERT INTO periodic_test_papers VALUES
        ('test-1', '2025/2026', 'Second_term', 'SSS1', 'Biology', 40),
        ('test-2', '2025/2026', 'Second_term', 'SSS1', 'Biology', 10),
        ('other-term-test', '2025/2026', 'First_term', 'SSS1', 'Biology', 40),
        ('other-session-test', '2026/2027', 'Second_term', 'SSS1', 'Biology', 40);
      INSERT INTO results
        (id, admission_no, class, subject, score, total, weighted_score, paper_term, paper_id, timestamp)
        VALUES
        (1, 'student-a', 'SSS1', 'Biology', 18, 40, 18, 'First_term', 'first-paper', '2026-01-01'),
        (2, 'student-a', 'SSS1', 'Biology', 32, 40, 32, 'Second_term', 'selected-paper', '2026-04-01'),
        (3, 'student-b', 'SSS1', 'Biology', 15, 40, 15, 'Second_term', 'another-session-paper', '2026-04-02'),
        (4, 'student-c', 'SSS1', 'Biology', 12, 40, 12, NULL, NULL, '2025-01-01'),
        (5, 'student-a', 'SSS1', 'Biology', 35, 40, 35, 'Second_term', 'test-1', '2026-04-03'),
        (6, 'student-a', 'SSS1', 'Biology', 7, 10, 7, 'Second_term', 'test-2', '2026-04-04'),
        (7, 'student-a', 'SSS1', 'Biology', 8, 40, 8, 'First_term', 'other-term-test', '2026-01-02'),
        (8, 'student-a', 'SSS1', 'Biology', 9, 40, 9, 'Second_term', 'other-session-test', '2026-08-02'),
        (9, 'student-b', 'SSS1', 'Biology', 5, 40, 5, 'Second_term', 'test-1', '2026-04-05'),
        (10, 'student-c', 'SSS1', 'Biology', 40, 40, 40, 'Second_term', 'test-1', '2026-04-06'),
        (11, 'student-b', 'SSS1', 'Biology', 15, 15, 15, 'Second_term', 'test-2', '2026-04-07');
    `, (error) => error ? reject(error) : resolve()));

    const rows = await new Promise((resolve, reject) => {
      db.all(REPORT_RESULTS_FOR_PAPER_QUERY, [
        "Biology",
        "2025/2026",
        "Second_term",
        "Biology",
        "selected-paper",
        "SSS1",
      ],
        (error, result) => error ? reject(error) : resolve(result));
    });
    assert.equal(rows.length, 3);
    assert.equal(rows.find((row) => row.admission_no === "student-a").score, 32);
    assert.equal(rows.find((row) => row.admission_no === "student-b").result_id, null);
    assert.equal(rows.find((row) => row.admission_no === "student-c").result_id, null);
    assert.equal(rows.find((row) => row.admission_no === "student-a").continuous_assessment_score, 40);
    assert.equal(rows.find((row) => row.admission_no === "student-b").continuous_assessment_score, 15);
    assert.equal(rows.find((row) => row.admission_no === "student-c").continuous_assessment_score, 40);
  } finally {
    await new Promise((resolve, reject) => db.close((error) => error ? reject(error) : resolve()));
  }
});
