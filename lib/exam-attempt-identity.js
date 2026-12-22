const ATTEMPT_COLUMNS = [
  "admission_no",
  "class",
  "subject",
  "started_at",
  "duration_ms",
  "answers",
  "flags",
  "current_index",
  "updated_at",
  "paper_snapshot",
  "paper_filename",
  "paper_term",
  "paper_id",
];

const CREATE_ATTEMPTS_TABLE = `CREATE TABLE exam_attempts (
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
  paper_id TEXT
)`;

async function ensureExamAttemptIdentitySchema({ allDb, runDb }) {
  const columns = await allDb("PRAGMA table_info(exam_attempts)");
  const attemptId = columns.find((column) => column.name === "attempt_id");
  const existingColumns = new Set(columns.map((column) => column.name));
  const missingColumns = ATTEMPT_COLUMNS.filter((column) => !existingColumns.has(column));
  if (missingColumns.length) {
    throw new Error(
      `Cannot migrate exam_attempts; legacy columns are missing: ${missingColumns.join(", ")}`
    );
  }

  let hasLegacyStudentKey = false;
  for (const index of await allDb("PRAGMA index_list(exam_attempts)")) {
    if (!index.unique || index.partial) continue;
    const indexedColumns = await allDb(`PRAGMA index_info("${index.name.replace(/"/g, '""')}")`);
    const names = indexedColumns.map((column) => column.name).sort();
    if (names.join(",") === ["admission_no", "class", "subject"].sort().join(",")) {
      hasLegacyStudentKey = true;
      break;
    }
  }

  if (!attemptId || attemptId.pk !== 1 || hasLegacyStudentKey) {
    await runDb("BEGIN IMMEDIATE");
    try {
      await runDb("ALTER TABLE exam_attempts RENAME TO exam_attempts_legacy_identity");
      await runDb(CREATE_ATTEMPTS_TABLE);
      const selectedColumns = ATTEMPT_COLUMNS.join(", ");
      const attemptIdExpression = existingColumns.has("attempt_id") ? "attempt_id" : "rowid";
      await runDb(
        `INSERT INTO exam_attempts (attempt_id, ${selectedColumns})
         SELECT ${attemptIdExpression}, ${selectedColumns} FROM exam_attempts_legacy_identity`
      );
      await runDb("DROP TABLE exam_attempts_legacy_identity");
      await runDb("COMMIT");
    } catch (error) {
      try {
        await runDb("ROLLBACK");
      } catch (rollbackError) {
        console.error("Examination attempt identity migration rollback failed:", rollbackError);
      }
      throw error;
    }
  }

  await runDb(
    `CREATE UNIQUE INDEX IF NOT EXISTS exam_attempts_student_paper_unique
     ON exam_attempts(admission_no, class, subject COLLATE NOCASE, paper_id)
     WHERE paper_id IS NOT NULL`
  );

  const unresolved = await allDb(
    "SELECT COUNT(*) AS count FROM exam_attempts WHERE paper_id IS NULL"
  );
  if (unresolved[0]?.count) {
    console.warn(
      `${unresolved[0].count} legacy examination attempt(s) remain preserved but unassigned to a paper because their original paper could not be identified unambiguously.`
    );
  }
}

module.exports = { ensureExamAttemptIdentitySchema };
