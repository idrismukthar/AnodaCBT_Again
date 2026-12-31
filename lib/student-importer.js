const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const xlsx = require("xlsx");

const STUDENT_CLASSES = ["JSS1", "JSS2", "JSS3", "SSS1", "SSS2", "SSS3"];
const STUDENT_COLUMNS = new Set([
  "admission_no",
  "surname",
  "m_name",
  "l_name",
  "class",
  "url",
]);

function normalizeClasses(classes = STUDENT_CLASSES) {
  const normalized = [...new Set(classes.map((value) => String(value).trim().toUpperCase()))];
  if (!normalized.length || normalized.some((value) => !STUDENT_CLASSES.includes(value))) {
    throw new Error(`Choose one or more valid classes: ${STUDENT_CLASSES.join(", ")}.`);
  }
  return normalized.sort((left, right) => STUDENT_CLASSES.indexOf(left) - STUDENT_CLASSES.indexOf(right));
}

function readStudentWorkbooks(directory, classes) {
  const requestedClasses = normalizeClasses(classes);
  const importedStudents = [];
  const files = [];
  const missingFiles = [];
  const emptyFiles = [];

  for (const studentClass of requestedClasses) {
    const fileName = `${studentClass}.xlsx`;
    const filePath = path.join(directory, fileName);
    if (!fs.existsSync(filePath)) {
      missingFiles.push(fileName);
      files.push({ fileName, studentClass, exists: false, recordCount: 0 });
      continue;
    }

    const workbook = xlsx.readFile(filePath);
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) throw new Error(`${fileName} does not contain a worksheet.`);
    const rows = xlsx.utils.sheet_to_json(sheet);
    const headers = xlsx.utils.sheet_to_json(sheet, { header: 1 })[0] || [];
    if (!headers.some((header) => String(header).trim().toLowerCase() === "admission_no")) {
      throw new Error(`${fileName} is missing the required admission_no column.`);
    }
    const subjectHeaders = headers.filter(
      (header) => !STUDENT_COLUMNS.has(String(header).trim().toLowerCase())
    );
    const fileStudents = [];

    rows.forEach((row, index) => {
      const clean = (value) => (value ? String(value).trim().toUpperCase() : "");
      const admissionNo = String(row.admission_no || "").trim();
      const rowClass = clean(row.class || studentClass);
      if (!admissionNo) return;
      if (rowClass !== studentClass) {
        throw new Error(
          `${fileName}, data row ${index + 2}, identifies class ${rowClass}; expected ${studentClass}.`
        );
      }

      const offeredSubjects = subjectHeaders
        .filter((subject) => row[subject] && String(row[subject]).trim() !== "")
        .map((subject) => String(subject).trim());
      fileStudents.push({
        admissionNo,
        studentClass: rowClass,
        surname: clean(row.surname),
        middleName: clean(row.m_name),
        lastName: clean(row.l_name),
        photoUrl: String(row.url || "default.jpg").trim(),
        offeredSubjects,
        sourceFile: fileName,
      });
    });

    if (!fileStudents.length) emptyFiles.push(fileName);
    files.push({ fileName, studentClass, exists: true, recordCount: fileStudents.length });
    importedStudents.push(...fileStudents);
  }

  return { requestedClasses, importedStudents, files, missingFiles, emptyFiles };
}

function dbAll(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
  });
}

function dbRun(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      if (error) return reject(error);
      resolve(this);
    });
  });
}

function dbExec(db, sql) {
  return new Promise((resolve, reject) => {
    db.exec(sql, (error) => error ? reject(error) : resolve());
  });
}

async function getExistingStudents(db) {
  try {
    return await dbAll(db, "SELECT * FROM students ORDER BY admission_no");
  } catch (error) {
    if (error.message.includes("no such table")) {
      throw new Error("Start the CBT server once to initialize the student database before importing.");
    }
    throw error;
  }
}

function fingerprint(rows) {
  return crypto.createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

async function createPreview(db, workbookData, allowEmpty = false) {
  const existingStudents = await getExistingStudents(db);
  const targetClasses = new Set(workbookData.requestedClasses);
  const existingByClass = Object.fromEntries(
    workbookData.requestedClasses.map((studentClass) => [
      studentClass,
      existingStudents.filter((student) => String(student.class || "").toUpperCase() === studentClass).length,
    ])
  );
  const replacingCount = workbookData.requestedClasses.length === STUDENT_CLASSES.length
    ? existingStudents.length
    : Object.values(existingByClass).reduce((total, count) => total + count, 0);

  let catalogRows;
  try {
    catalogRows = await dbAll(db, "SELECT name, level_category FROM subject_catalog");
  } catch (error) {
    if (error.message.includes("no such table")) {
      throw new Error("Start the CBT server once to initialize the subject catalog, then register subjects before importing.");
    }
    throw error;
  }
  const catalog = new Set(
    catalogRows.map((subject) =>
      `${subject.level_category}:${subject.name.toLocaleLowerCase()}`
    )
  );
  const validationErrors = [];
  const unregistered = new Set();
  const importedAdmissionNumbers = new Set();

  workbookData.importedStudents.forEach((student) => {
    const admissionKey = student.admissionNo.toLocaleLowerCase();
    if (importedAdmissionNumbers.has(admissionKey)) {
      validationErrors.push(`Duplicate admission number in the selected workbooks: ${student.admissionNo}.`);
    }
    importedAdmissionNumbers.add(admissionKey);

    const existingOutsideScope = existingStudents.find((existing) =>
      String(existing.admission_no).toLocaleLowerCase() === admissionKey &&
      !targetClasses.has(String(existing.class || "").toUpperCase())
    );
    if (existingOutsideScope) {
      validationErrors.push(
        `Admission number ${student.admissionNo} already belongs to ${existingOutsideScope.class}, outside the selected classes.`
      );
    }

    const level = /^JSS[1-3]$/.test(student.studentClass)
      ? "JSS"
      : /^SSS[1-3]$/.test(student.studentClass)
        ? "SSS"
        : null;
    student.offeredSubjects.forEach((subject) => {
      if (!level || !catalog.has(`${level}:${subject.toLocaleLowerCase()}`)) {
        unregistered.add(`${student.studentClass}: ${subject}`);
      }
    });
  });
  if (unregistered.size) {
    validationErrors.push(
      `Register these class subjects on the Subjects page first:\n${[...unregistered].join("\n")}`
    );
  }
  if (workbookData.missingFiles.length) {
    validationErrors.push(`Missing required workbook(s): ${workbookData.missingFiles.join(", ")}.`);
  }
  if (!workbookData.importedStudents.length && !allowEmpty) {
    validationErrors.push("No student records were found in the selected workbooks.");
  }
  if (workbookData.emptyFiles.length && !allowEmpty) {
    validationErrors.push(
      `No student rows were found in ${workbookData.emptyFiles.join(", ")}. Re-run with --allow-empty to confirm an empty workbook is intentional.`
    );
  }

  return {
    requestedClasses: workbookData.requestedClasses,
    files: workbookData.files,
    emptyFiles: workbookData.emptyFiles,
    missingFiles: workbookData.missingFiles,
    importedCount: workbookData.importedStudents.length,
    importedByClass: Object.fromEntries(workbookData.requestedClasses.map((studentClass) => [
      studentClass,
      workbookData.importedStudents.filter((student) => student.studentClass === studentClass).length,
    ])),
    existingByClass,
    replacingCount,
    fullReplacement: workbookData.requestedClasses.length === STUDENT_CLASSES.length,
    errors: validationErrors,
    sourceFingerprint: fingerprint(existingStudents),
    createdAt: new Date().toISOString(),
  };
}

function formatPreview(preview) {
  const lines = [
    "",
    "STUDENT IMPORT PREVIEW",
    "======================",
    `Mode: ${preview.fullReplacement ? "migration upsert for all workbooks" : `migration upsert for selected classes (${preview.requestedClasses.join(", ")})`}`,
    `Existing student records matched or updated: ${preview.replacingCount}`,
    `Student records in workbooks: ${preview.importedCount}`,
    "",
    "Workbook report:",
  ];
  preview.files.forEach((file) => {
    const state = file.exists ? `${file.recordCount} student record(s)` : "MISSING";
    lines.push(`  ${file.fileName}: ${state}; existing records in class: ${preview.existingByClass[file.studentClass] || 0}`);
  });
  if (preview.errors.length) {
    lines.push("", "Import is blocked:");
    preview.errors.forEach((error) => lines.push(`  - ${error}`));
  } else {
    lines.push("", `To continue, type exactly: ${preview.fullReplacement ? "UPSERT ALL" : `UPDATE ${preview.requestedClasses.join(",")}`}`);
  }
  return lines.join("\n");
}

async function createVerifiedBackup(db, backupDirectory, timestamp = new Date()) {
  fs.mkdirSync(backupDirectory, { recursive: true });
  const stamp = timestamp.toISOString().replace(/[-:]/g, "").replace("T", "-").replace(/\..+/, "");
  let backupPath = path.join(backupDirectory, `student-import-${stamp}-${process.pid}.db`);
  let suffix = 1;
  while (fs.existsSync(backupPath)) {
    backupPath = path.join(backupDirectory, `student-import-${stamp}-${process.pid}-${suffix++}.db`);
  }

  const escapedPath = backupPath.replace(/'/g, "''");
  await dbExec(db, `VACUUM INTO '${escapedPath}'`);
  const verifyDb = require("sqlite3").verbose().Database;
  await new Promise((resolve, reject) => {
    const backup = new verifyDb(backupPath, require("sqlite3").OPEN_READONLY, (openError) => {
      if (openError) return reject(openError);
      backup.get("PRAGMA integrity_check", (error, row) => {
        backup.close((closeError) => {
          if (error) return reject(error);
          if (closeError) return reject(closeError);
          if (row?.integrity_check !== "ok") {
            return reject(new Error(`Backup integrity check failed: ${row?.integrity_check || "no result"}`));
          }
          resolve();
        });
      });
    });
  });
  return backupPath;
}

async function applyImport(db, workbookData, preview) {
  await dbExec(db, "BEGIN IMMEDIATE");
  try {
    const currentStudents = await getExistingStudents(db);
    if (fingerprint(currentStudents) !== preview.sourceFingerprint) {
      throw new Error("Student records changed after the preview. No import was applied; run the importer again to review the latest data.");
    }
    for (const student of workbookData.importedStudents) {
      await dbRun(
        db,
        `INSERT INTO students
         (admission_no, class, surname, m_name, l_name, url, subjects)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(admission_no) DO UPDATE SET
           class=excluded.class,
           surname=excluded.surname,
           m_name=excluded.m_name,
           l_name=excluded.l_name,
           url=excluded.url,
           subjects=excluded.subjects`,
        [
          student.admissionNo,
          student.studentClass,
          student.surname,
          student.middleName,
          student.lastName,
          student.photoUrl,
          JSON.stringify(student.offeredSubjects),
        ]
      );
      const lifecycleTables = await dbAll(
        db,
        `SELECT name FROM sqlite_master
         WHERE type='table' AND name IN ('student_profiles','academic_sessions','student_enrollments')`
      );
      const lifecycleNames = new Set(lifecycleTables.map((row) => row.name));
      if (lifecycleNames.has("student_profiles")) {
        await dbRun(
          db,
          `INSERT INTO student_profiles
           (admission_no,status,m_name,l_name,url,updated_at)
           VALUES (?, 'active', ?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(admission_no) DO UPDATE SET
             m_name=excluded.m_name,l_name=excluded.l_name,url=excluded.url,
             updated_at=CURRENT_TIMESTAMP`,
          [student.admissionNo, student.middleName, student.lastName, student.photoUrl]
        );
      }
      if (lifecycleNames.has("academic_sessions") && lifecycleNames.has("student_enrollments")) {
        await dbRun(
          db,
          `INSERT OR IGNORE INTO academic_sessions
           (session_name,start_year,end_year,status)
           VALUES ('2026/2027',2026,2027,'active')`
        );
        await dbRun(
          db,
          `INSERT INTO student_enrollments
           (admission_no,academic_session,class,status,source,effective_from)
           VALUES (?, '2026/2027', ?, 'active', 'migration', CURRENT_TIMESTAMP)
           ON CONFLICT(admission_no,academic_session) DO UPDATE SET
             class=excluded.class,status='active',updated_at=CURRENT_TIMESTAMP`,
          [student.admissionNo, student.studentClass]
        );
      }
    }
    await dbExec(db, "COMMIT");
  } catch (error) {
    try {
      await dbExec(db, "ROLLBACK");
    } catch (rollbackError) {
      console.error("Student import rollback failed:", rollbackError);
    }
    throw error;
  }

  return {
    importedByClass: preview.importedByClass,
    importedCount: preview.importedCount,
    replacedByClass: preview.existingByClass,
    replacedCount: 0,
    mode: preview.fullReplacement ? "migration-upsert-all" : "migration-upsert-selected",
    completedAt: new Date().toISOString(),
  };
}

module.exports = {
  STUDENT_CLASSES,
  normalizeClasses,
  readStudentWorkbooks,
  getExistingStudents,
  createPreview,
  formatPreview,
  createVerifiedBackup,
  applyImport,
};
