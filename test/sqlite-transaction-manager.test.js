const assert = require("node:assert/strict");
const test = require("node:test");
const sqlite3 = require("sqlite3");
const { createSqliteTransactionManager } = require("../lib/sqlite-transaction-manager");

function query(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (error) {
      if (error) return reject(error);
      resolve(this);
    });
  });
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (error, row) => {
      if (error) return reject(error);
      resolve(row);
    });
  });
}

test("shared-connection transactions serialize the complete interleaved lifecycle", async (t) => {
  const db = new sqlite3.Database(":memory:");
  const transactions = createSqliteTransactionManager(db);
  t.after(() => new Promise((resolve, reject) => {
    db.close((error) => error ? reject(error) : resolve());
  }));

  await transactions.runWithNewContext(() => query(
    db,
    "CREATE TABLE transaction_probe (value TEXT PRIMARY KEY)"
  ));

  let signalFirstWrite;
  const firstWrite = new Promise((resolve) => { signalFirstWrite = resolve; });
  let allowFirstCommit;
  const firstCommitGate = new Promise((resolve) => { allowFirstCommit = resolve; });
  let secondTransactionStarted = false;

  const firstTransaction = transactions.runWithNewContext(async () => {
    await query(db, "BEGIN IMMEDIATE");
    await query(db, "INSERT INTO transaction_probe VALUES (?)", ["first"]);
    signalFirstWrite();
    await firstCommitGate;
    await query(db, "COMMIT");
  });
  await firstWrite;

  const secondTransaction = transactions.runWithNewContext(async () => {
    await query(db, "BEGIN IMMEDIATE");
    secondTransactionStarted = true;
    await query(db, "INSERT INTO transaction_probe VALUES (?)", ["second"]);
    await query(db, "ROLLBACK");
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  const secondWaited = !secondTransactionStarted;
  allowFirstCommit();
  await Promise.all([firstTransaction, secondTransaction]);

  assert.equal(secondWaited, true, "the second transaction waits for the first commit");
  const rows = await transactions.runWithNewContext(() => new Promise((resolve, reject) => {
    db.all("SELECT value FROM transaction_probe ORDER BY value", (error, result) => {
      if (error) return reject(error);
      resolve(result);
    });
  }));
  assert.deepEqual(rows.map((row) => row.value), ["first"]);
  assert.equal((await get(db, "SELECT COUNT(*) AS count FROM transaction_probe")).count, 1);
});
