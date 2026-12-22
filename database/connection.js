const path = require("node:path");
const sqlite3 = require("sqlite3").verbose();

function openDatabase(databasePath = process.env.CBT_DB_PATH) {
  const resolvedPath = databasePath || path.join(__dirname, "..", "data", "school.db");
  const db = new sqlite3.Database(resolvedPath);
  db.run("PRAGMA foreign_keys = ON");
  return db;
}

module.exports = { openDatabase };
