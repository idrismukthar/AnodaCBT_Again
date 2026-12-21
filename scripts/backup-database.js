const sqlite3 = require("sqlite3").verbose();
const path = require("path");
const fs = require("fs");

const sourcePath = process.env.CBT_DB_PATH ||
  path.join(__dirname, "..", "data", "school.db");
const backupDir = path.join(__dirname, "..", "backups");
fs.mkdirSync(backupDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const backupPath = path.join(backupDir, `school-${stamp}-manual.db`);
if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);

const escapedBackupPath = backupPath.replace(/'/g, "''");
const source = new sqlite3.Database(sourcePath);
source.exec(`VACUUM INTO '${escapedBackupPath}'`, (error) => {
  source.close(() => {
    if (error) {
      console.error("Backup failed:", error.message);
      process.exitCode = 1;
      return;
    }
    const verify = new sqlite3.Database(backupPath, sqlite3.OPEN_READONLY);
    verify.get("PRAGMA integrity_check", (verifyError, row) => {
      if (verifyError) {
        console.error("Backup verification failed:", verifyError.message);
        process.exitCode = 1;
      } else {
        console.log(`Backup: ${backupPath}`);
        console.log(`Integrity: ${row.integrity_check}`);
      }
      verify.close();
    });
  });
});
