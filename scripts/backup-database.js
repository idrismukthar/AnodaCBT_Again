const sqlite3 = require("sqlite3").verbose();
const JSZip = require("jszip");
const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");

const PROJECT_ROOT = path.join(__dirname, "..");
const PRIVATE_ENV_PATH = path.join(PROJECT_ROOT, ".env");
require("dotenv").config({ path: PRIVATE_ENV_PATH, quiet: true });
const CONFIG_KEYS = [
  "PORT",
  "CBT_DB_PATH",
  "NODE_ENV",
  "SUPERADMIN_SESSION_MAX_AGE_MS",
  "STAFF_IDLE_TIMEOUT_MS",
  "LOGIN_RATE_LIMIT_WINDOW_MS",
  "LOGIN_RATE_LIMIT_MAX",
];

function vacuumDatabase(sourcePath, snapshotPath) {
  return new Promise((resolve, reject) => {
    const source = new sqlite3.Database(sourcePath);
    const escapedPath = snapshotPath.replace(/'/g, "''");
    source.exec(`VACUUM INTO '${escapedPath}'`, (error) => {
      source.close((closeError) => {
        if (error) return reject(error);
        if (closeError) return reject(closeError);
        resolve();
      });
    });
  });
}

function verifyDatabase(databasePath) {
  return new Promise((resolve, reject) => {
    const database = new sqlite3.Database(databasePath, sqlite3.OPEN_READONLY);
    database.get("PRAGMA integrity_check", (error, row) => {
      database.close((closeError) => {
        if (error) return reject(error);
        if (closeError) return reject(closeError);
        if (row?.integrity_check !== "ok") {
          return reject(new Error(`Database integrity check failed: ${row?.integrity_check || "no result"}`));
        }
        resolve();
      });
    });
  });
}

function encryptEnvironment(contents, passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < 16) {
    throw new Error("Set CBT_BACKUP_ENCRYPTION_KEY to a private value of at least 16 characters before backing up .env.");
  }
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(contents, "utf8"),
    cipher.final(),
  ]);
  return {
    algorithm: "aes-256-gcm",
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function decryptEnvironment(encrypted, passphrase) {
  if (encrypted?.algorithm !== "aes-256-gcm" || encrypted?.kdf !== "scrypt") {
    throw new Error("Unsupported encrypted environment backup format.");
  }
  const key = crypto.scryptSync(passphrase, Buffer.from(encrypted.salt, "base64"), 32);
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(encrypted.iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

function addDirectory(zip, sourceDir, archiveDir, includedFiles) {
  if (!fs.existsSync(sourceDir)) return;
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const archivePath = `${archiveDir}/${entry.name}`.replace(/\\/g, "/");
    if (entry.isDirectory()) {
      addDirectory(zip, sourcePath, archivePath, includedFiles);
    } else if (entry.isFile()) {
      zip.file(archivePath, fs.readFileSync(sourcePath));
      includedFiles.push(archivePath);
    }
  }
}

async function createApplicationBackup({
  sourceDatabasePath = process.env.CBT_DB_PATH ||
    path.join(PROJECT_ROOT, "data", "school.db"),
  backupDir = path.join(PROJECT_ROOT, "backups"),
  projectRoot = PROJECT_ROOT,
  backupKey = process.env.CBT_BACKUP_ENCRYPTION_KEY,
  environment = process.env,
} = {}) {
  if (!fs.existsSync(sourceDatabasePath)) {
    throw new Error(`Database not found: ${sourceDatabasePath}`);
  }
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").replace(/\.\d{3}Z$/, "Z");
  const baseName = `ttl-cbt-${stamp}-${process.pid}`;
  const snapshotPath = path.join(backupDir, `.${baseName}.snapshot.db`);
  const backupPath = path.join(backupDir, `${baseName}-application.zip`);
  const zip = new JSZip();
  const includedFiles = [];

  try {
    await vacuumDatabase(sourceDatabasePath, snapshotPath);
    await verifyDatabase(snapshotPath);
    zip.file("data/school.db", fs.readFileSync(snapshotPath));
    includedFiles.push("data/school.db");

    addDirectory(
      zip,
      path.join(projectRoot, "data", "exams"),
      "data/exams",
      includedFiles
    );
    addDirectory(
      zip,
      path.join(projectRoot, "public", "exam_images"),
      "public/exam_images",
      includedFiles
    );
    addDirectory(
      zip,
      path.join(projectRoot, "public", "passports"),
      "public/passports",
      includedFiles
    );

    const config = {};
    for (const key of CONFIG_KEYS) {
      if (environment[key]) config[key] = environment[key];
    }
    zip.file("config/runtime-settings.json", JSON.stringify(config, null, 2));
    includedFiles.push("config/runtime-settings.json");

    let environmentEncrypted = false;
    const environmentPath = path.join(projectRoot, ".env");
    if (fs.existsSync(environmentPath)) {
      const encrypted = encryptEnvironment(fs.readFileSync(environmentPath, "utf8"), backupKey);
      zip.file("private/environment.env.enc", JSON.stringify(encrypted, null, 2));
      includedFiles.push("private/environment.env.enc");
      environmentEncrypted = true;
    }

    const manifest = {
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      databaseIntegrity: "ok",
      environmentEncrypted,
      environmentEncryption: environmentEncrypted ? "AES-256-GCM with scrypt key derivation" : null,
      includedFiles: includedFiles.sort(),
      restoreNote: environmentEncrypted
        ? "Decrypt private/environment.env.enc with the separately stored CBT_BACKUP_ENCRYPTION_KEY before restoring."
        : "No .env file was present when this backup was created.",
    };
    zip.file("backup-manifest.json", JSON.stringify(manifest, null, 2));

    const archive = await zip.generateAsync({
      type: "nodebuffer",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });
    fs.writeFileSync(backupPath, archive, { flag: "wx" });
    return { backupPath, manifest };
  } finally {
    if (fs.existsSync(snapshotPath)) fs.unlinkSync(snapshotPath);
  }
}

if (require.main === module) {
  createApplicationBackup()
    .then(({ backupPath, manifest }) => {
      console.log(`Application backup: ${backupPath}`);
      console.log(`Files included: ${manifest.includedFiles.length}`);
      console.log(`Database integrity: ${manifest.databaseIntegrity}`);
      console.log(`Environment encrypted: ${manifest.environmentEncrypted}`);
    })
    .catch((error) => {
      console.error("Application backup failed:", error.message);
      process.exitCode = 1;
    });
}

module.exports = {
  createApplicationBackup,
  decryptEnvironment,
  encryptEnvironment,
};
