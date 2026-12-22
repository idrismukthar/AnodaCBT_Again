const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const JSZip = require("jszip");
const sqlite3 = require("sqlite3").verbose();
const {
  createApplicationBackup,
  decryptEnvironment,
  encryptEnvironment,
} = require("../scripts/backup-database");
const { restoreEnvironment } = require("../scripts/restore-backup-env");

function createDatabase(filePath) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(filePath);
    database.run("CREATE TABLE backup_test (id INTEGER PRIMARY KEY)", (error) => {
      database.close((closeError) => {
        if (error) return reject(error);
        if (closeError) return reject(closeError);
        resolve();
      });
    });
  });
}

test("application backup packages database, exam assets, settings, and encrypted environment", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ttl-cbt-backup-test-"));
  const projectRoot = path.join(root, "project");
  const backupDir = path.join(root, "backups");
  const databasePath = path.join(projectRoot, "data", "school.db");
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "data", "exams"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "public", "exam_images"), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, "public", "passports"), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "data", "exams", "JSS1_Biology.json"), "{}");
  fs.writeFileSync(path.join(projectRoot, "public", "exam_images", "question.png"), "image");
  fs.writeFileSync(path.join(projectRoot, "public", "passports", "student.png"), "photo");
  fs.writeFileSync(path.join(projectRoot, ".env"), "SESSION_SECRET=private-session-value\n");
  await createDatabase(databasePath);

  try {
    const { backupPath, manifest } = await createApplicationBackup({
      sourceDatabasePath: databasePath,
      backupDir,
      projectRoot,
      backupKey: "a-private-backup-key-with-adequate-length",
      environment: { PORT: "3000", SESSION_SECRET: "must-not-be-plaintext" },
    });
    assert.equal(manifest.databaseIntegrity, "ok");
    assert.equal(manifest.environmentEncrypted, true);

    const zip = await JSZip.loadAsync(fs.readFileSync(backupPath));
    for (const entry of [
      "data/school.db",
      "data/exams/JSS1_Biology.json",
      "public/exam_images/question.png",
      "public/passports/student.png",
      "config/runtime-settings.json",
      "private/environment.env.enc",
      "backup-manifest.json",
    ]) {
      assert.ok(zip.file(entry), `${entry} should be included`);
    }
    assert.equal(zip.file(".env"), null);
    const encryptedEnvironment = await zip.file("private/environment.env.enc").async("string");
    assert.equal(encryptedEnvironment.includes("private-session-value"), false);
    const settings = JSON.parse(await zip.file("config/runtime-settings.json").async("string"));
    assert.deepEqual(settings, { PORT: "3000" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("environment backup encryption requires a private key", () => {
  assert.throws(
    () => encryptEnvironment("SESSION_SECRET=secret", "short"),
    /at least 16 characters/
  );
});

test("encrypted environment backup can be restored with the external key", () => {
  const source = "SESSION_SECRET=private-value\n";
  const passphrase = "a-private-backup-key-with-adequate-length";
  assert.equal(
    decryptEnvironment(encryptEnvironment(source, passphrase), passphrase),
    source
  );
  assert.throws(
    () => decryptEnvironment(encryptEnvironment(source, passphrase), "another-private-key"),
    /Unsupported state|authenticity|authenticate|bad decrypt/i
  );
});

test("backup environment restore writes decrypted settings without overwriting", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ttl-cbt-env-restore-test-"));
  const backupPath = path.join(root, "backup.zip");
  const outputPath = path.join(root, "restored", ".env");
  const passphrase = "a-private-backup-key-with-adequate-length";
  const zip = new JSZip();
  zip.file(
    "private/environment.env.enc",
    JSON.stringify(encryptEnvironment("SESSION_SECRET=restored-value\n", passphrase))
  );
  fs.writeFileSync(backupPath, await zip.generateAsync({ type: "nodebuffer" }));

  try {
    assert.equal(
      await restoreEnvironment({ backupPath, outputPath, backupKey: passphrase }),
      outputPath
    );
    assert.equal(fs.readFileSync(outputPath, "utf8"), "SESSION_SECRET=restored-value\n");
    await assert.rejects(
      restoreEnvironment({ backupPath, outputPath, backupKey: passphrase }),
      /Refusing to overwrite/
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
