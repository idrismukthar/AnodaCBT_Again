const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const sqlite3 = require("sqlite3").verbose();
const { recoverExamAttempt } = require("../lib/exam-attempt-recovery");

function getAttempt(databasePath) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(databasePath, sqlite3.OPEN_READONLY);
    database.get("SELECT * FROM exam_attempts WHERE admission_no = ?", ["TEST-1"], (error, row) => {
      database.close((closeError) => {
        if (error) return reject(error);
        if (closeError) return reject(closeError);
        resolve(row);
      });
    });
  });
}

test("attempt recovery retains saved answers and original remaining time after an abrupt process exit", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ttl-cbt-crash-recovery-"));
  const databasePath = path.join(root, "school.db");
  const startedAt = Date.now() - 60_000;
  const childScript = `
    const sqlite3 = require("sqlite3").verbose();
    const db = new sqlite3.Database(process.argv[1]);
    db.serialize(() => {
      db.run("CREATE TABLE exam_attempts (admission_no TEXT, started_at INTEGER, duration_ms INTEGER, answers TEXT, flags TEXT, current_index INTEGER)");
      db.run("INSERT INTO exam_attempts VALUES (?, ?, ?, ?, ?, ?)",
        ["TEST-1", Number(process.argv[2]), 120000, '{"0":2}', '[1]', 1],
        function (error) {
          if (error) { console.error(error.message); process.exit(1); }
          process.exit(0);
        }
      );
    });
  `;
  try {
    const child = spawnSync(process.execPath, ["-e", childScript, databasePath, String(startedAt)], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(child.status, 0, child.stderr);

    const attempt = await getAttempt(databasePath);
    assert.deepEqual(JSON.parse(attempt.answers), { 0: 2 });
    const recovered = recoverExamAttempt(attempt, startedAt + 65_000);
    assert.deepEqual(recovered.answers, { 0: 2 });
    assert.deepEqual(recovered.flags, [1]);
    assert.equal(recovered.currentIndex, 1);
    assert.equal(recovered.remainingMs, 55_000);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("expired attempts recover with no time and malformed saved progress is surfaced", () => {
  assert.equal(
    recoverExamAttempt({
      started_at: 1000,
      duration_ms: 1000,
      answers: "{}",
      flags: "[]",
      current_index: 0,
    }, 3000).remainingMs,
    0
  );
  assert.throws(() => recoverExamAttempt({
    started_at: 1000,
    duration_ms: 1000,
    answers: "bad",
    flags: "[]",
  }), /Saved examination progress is invalid/);
});
