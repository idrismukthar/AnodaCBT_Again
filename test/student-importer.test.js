const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const sqlite3 = require("sqlite3").verbose();
const xlsx = require("xlsx");
const {
  STUDENT_CLASSES,
  readStudentWorkbooks,
  createPreview,
  formatPreview,
  createVerifiedBackup,
  applyImport,
} = require("../lib/student-importer");

function createDbHelpers(db) {
  return {
    all: (sql, params = []) => new Promise((resolve, reject) => {
      db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
    }),
    run: (sql, params = []) => new Promise((resolve, reject) => {
      db.run(sql, params, function (error) {
        if (error) return reject(error);
        resolve(this);
      });
    }),
  };
}

async function createDatabase() {
  const db = new sqlite3.Database(":memory:");
  const helpers = createDbHelpers(db);
  await helpers.run(`CREATE TABLE students (
    admission_no TEXT PRIMARY KEY, class TEXT, surname TEXT, m_name TEXT,
    l_name TEXT, url TEXT, subjects TEXT
  )`);
  await helpers.run(`CREATE TABLE subject_catalog (
    name TEXT NOT NULL, level_category TEXT NOT NULL
  )`);
  await helpers.run("INSERT INTO subject_catalog (name, level_category) VALUES ('Mathematics', 'JSS')");
  return { db, ...helpers };
}

function writeWorkbook(directory, studentClass, rows) {
  const worksheet = xlsx.utils.json_to_sheet(rows, {
    header: ["admission_no", "surname", "m_name", "l_name", "class", "url", "Mathematics"],
  });
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, worksheet, "Students");
  xlsx.writeFile(workbook, path.join(directory, `${studentClass}.xlsx`));
}

async function closeDb(db) {
  await new Promise((resolve, reject) => {
    db.close((error) => error ? reject(error) : resolve());
  });
}

test("full replacement preview reports missing workbooks and blocks any write", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "student-import-"));
  const { db, all, run } = await createDatabase();
  try {
    writeWorkbook(directory, "JSS1", [{
      admission_no: "NEW-1", surname: "STUDENT", class: "JSS1", Mathematics: "X",
    }]);
    await run(
      `INSERT INTO students (admission_no, class, surname, subjects)
       VALUES ('OLD-1', 'SSS2', 'EXISTING', '[]')`
    );
    const data = readStudentWorkbooks(directory, STUDENT_CLASSES);
    const preview = await createPreview(db, data);
    assert.deepEqual(preview.missingFiles, [
      "JSS2.xlsx", "JSS3.xlsx", "SSS1.xlsx", "SSS2.xlsx", "SSS3.xlsx",
    ]);
    assert.equal(preview.replacingCount, 1);
    assert.match(formatPreview(preview), /SSS2\.xlsx: MISSING/);
    assert.ok(preview.errors.some((error) => error.includes("Missing required workbook")));
    assert.deepEqual(await all("SELECT admission_no FROM students"), [{ admission_no: "OLD-1" }]);
  } finally {
    await closeDb(db);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("selected-class import upserts identities and preserves unlisted class rows", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "student-import-"));
  const backupDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "student-backup-"));
  const { db, all, run } = await createDatabase();
  try {
    writeWorkbook(directory, "JSS1", [{
      admission_no: "J1-2", surname: "NEW", class: "JSS1", Mathematics: "X",
    }]);
    await run(
      `INSERT INTO students (admission_no, class, surname, subjects)
       VALUES ('J1-1', 'JSS1', 'OLD', '[]'), ('S2-1', 'SSS2', 'KEEP', '[]')`
    );
    const data = readStudentWorkbooks(directory, ["JSS1"]);
    const preview = await createPreview(db, data);
    assert.equal(preview.replacingCount, 1);
    assert.equal(preview.fullReplacement, false);
    assert.deepEqual(preview.errors, []);

    const backupPath = await createVerifiedBackup(db, backupDirectory);
    assert.equal(fs.existsSync(backupPath), true);
    const report = await applyImport(db, data, preview);
    assert.equal(report.importedCount, 1);
    assert.equal(report.replacedCount, 0);
    assert.deepEqual(
      await all("SELECT admission_no, class FROM students ORDER BY admission_no"),
      [
        { admission_no: "J1-1", class: "JSS1" },
        { admission_no: "J1-2", class: "JSS1" },
        { admission_no: "S2-1", class: "SSS2" },
      ]
    );
    assert.equal(
      (await all("PRAGMA table_info(students)")).some((column) => column.name === "subjects"),
      true
    );
  } finally {
    await closeDb(db);
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(backupDirectory, { recursive: true, force: true });
  }
});

test("empty class workbooks block an import unless explicitly allowed", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "student-import-"));
  const { db } = await createDatabase();
  try {
    writeWorkbook(directory, "JSS1", []);
    const data = readStudentWorkbooks(directory, ["JSS1"]);
    const preview = await createPreview(db, data);
    assert.deepEqual(preview.emptyFiles, ["JSS1.xlsx"]);
    assert.ok(preview.errors.some((error) => error.includes("--allow-empty")));

    const allowedPreview = await createPreview(db, data, true);
    assert.deepEqual(allowedPreview.errors, []);
  } finally {
    await closeDb(db);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("duplicate admission numbers and out-of-scope collisions block import", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "student-import-"));
  const { db, run } = await createDatabase();
  try {
    writeWorkbook(directory, "JSS1", [
      { admission_no: "DUP-1", surname: "ONE", class: "JSS1", Mathematics: "X" },
      { admission_no: "DUP-1", surname: "TWO", class: "JSS1", Mathematics: "X" },
      { admission_no: "OTHER-CLASS", surname: "THREE", class: "JSS1", Mathematics: "X" },
    ]);
    await run(
      `INSERT INTO students (admission_no, class, surname, subjects)
       VALUES ('OTHER-CLASS', 'SSS2', 'EXISTING', '[]')`
    );
    const data = readStudentWorkbooks(directory, ["JSS1"]);
    const preview = await createPreview(db, data);
    assert.ok(preview.errors.some((error) => error.includes("Duplicate admission number")));
    assert.ok(preview.errors.some((error) => error.includes("outside the selected classes")));
  } finally {
    await closeDb(db);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("import is aborted if student records change after the preview", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "student-import-"));
  const { db, run, all } = await createDatabase();
  try {
    writeWorkbook(directory, "JSS1", [{
      admission_no: "NEW-1", surname: "NEW", class: "JSS1", Mathematics: "X",
    }]);
    await run(
      `INSERT INTO students (admission_no, class, surname, subjects)
       VALUES ('OLD-1', 'JSS1', 'OLD', '[]')`
    );
    const data = readStudentWorkbooks(directory, ["JSS1"]);
    const preview = await createPreview(db, data);
    await run(
      `INSERT INTO students (admission_no, class, surname, subjects)
       VALUES ('LATE-1', 'JSS1', 'LATE', '[]')`
    );

    await assert.rejects(() => applyImport(db, data, preview), /changed after the preview/);
    assert.deepEqual(
      await all("SELECT admission_no FROM students ORDER BY admission_no"),
      [{ admission_no: "LATE-1" }, { admission_no: "OLD-1" }]
    );
  } finally {
    await closeDb(db);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
