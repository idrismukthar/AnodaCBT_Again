const sqlite3 = require("sqlite3").verbose();
const path = require("node:path");
const readline = require("node:readline/promises");
const {
  STUDENT_CLASSES,
  normalizeClasses,
  readStudentWorkbooks,
  createPreview,
  formatPreview,
  createVerifiedBackup,
  applyImport,
} = require("./lib/student-importer");

const DB_PATH = process.env.CBT_DB_PATH || path.join(__dirname, "data", "school.db");

function parseArguments(args) {
  let classes = STUDENT_CLASSES;
  let allowEmpty = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--allow-empty") {
      allowEmpty = true;
      continue;
    }
    if (argument === "--classes" || argument.startsWith("--classes=")) {
      const value = argument === "--classes" ? args[++index] : argument.slice("--classes=".length);
      if (!value) throw new Error("--classes requires a comma-separated class list.");
      classes = normalizeClasses(value.split(","));
      continue;
    }
    throw new Error(`Unknown option: ${argument}`);
  }
  return { classes, allowEmpty, help: false };
}

function closeDatabase(db) {
  return new Promise((resolve, reject) => {
    db.close((error) => error ? reject(error) : resolve());
  });
}

async function requestConfirmation(expected) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log("Confirmation requires an interactive terminal. No student records were changed.");
    return false;
  }
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const response = await prompt.question(`\nConfirm import by typing "${expected}": `);
    return response.trim() === expected;
  } finally {
    prompt.close();
  }
}

function printHelp() {
  console.log(`Student workbook importer

Usage:
  node importer.js
  node importer.js --classes JSS1,SSS1
  node importer.js --classes JSS2 --allow-empty

By default all six workbooks are required and a migration upsert preview is shown.
Selected-class imports update existing identities and add missing records. Every import requires
interactive confirmation and creates a verified database backup first.
--allow-empty is required if a selected workbook contains no student rows.`);
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(`Student import options are invalid: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }
  const workbookData = readStudentWorkbooks(__dirname, options.classes);
  const db = new sqlite3.Database(DB_PATH);
  try {
    const preview = await createPreview(db, workbookData, options.allowEmpty);
    console.log(formatPreview(preview));
    if (preview.errors.length) {
      process.exitCode = 1;
      return;
    }

    const backupPath = await createVerifiedBackup(db, path.join(__dirname, "backups"));
    console.log(`\nVerified database backup created: ${path.relative(__dirname, backupPath)}`);

    const confirmation = preview.fullReplacement
      ? "UPSERT ALL"
      : `UPDATE ${preview.requestedClasses.join(",")}`;
    if (!await requestConfirmation(confirmation)) {
      console.log("Import cancelled. Existing student records were not changed.");
      process.exitCode = 1;
      return;
    }

    const report = await applyImport(db, workbookData, preview);
    report.backupPath = path.relative(__dirname, backupPath);
    console.log("\nSTUDENT IMPORT REPORT");
    console.log("=====================");
    console.log(`Mode: ${report.mode}`);
    console.log(`Student records imported: ${report.importedCount}`);
    console.log(`Student records removed: ${report.replacedCount}`);
    Object.entries(report.importedByClass).forEach(([studentClass, count]) => {
      console.log(
        `  ${studentClass}: imported ${count}; replaced ${report.replacedByClass[studentClass] || 0}`
      );
    });
    console.log(`Verified backup: ${report.backupPath}`);
    console.log(`Completed: ${report.completedAt}`);
  } finally {
    await closeDatabase(db);
  }
}

main().catch((error) => {
  console.error(`Student import failed: ${error.message}`);
  process.exitCode = 1;
});
