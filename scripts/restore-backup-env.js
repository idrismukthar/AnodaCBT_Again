const fs = require("node:fs");
const path = require("node:path");
const JSZip = require("jszip");
const { decryptEnvironment } = require("./backup-database");

async function restoreEnvironment({
  backupPath,
  outputPath = path.join(process.cwd(), ".env"),
  backupKey = process.env.CBT_BACKUP_ENCRYPTION_KEY,
}) {
  if (!backupPath) throw new Error("Provide the application backup ZIP path.");
  if (fs.existsSync(outputPath)) {
    throw new Error(`Refusing to overwrite existing environment file: ${outputPath}`);
  }
  if (typeof backupKey !== "string" || backupKey.length < 16) {
    throw new Error("Set CBT_BACKUP_ENCRYPTION_KEY to the private key used for this backup.");
  }

  const zip = await JSZip.loadAsync(fs.readFileSync(backupPath));
  const encryptedFile = zip.file("private/environment.env.enc");
  if (!encryptedFile) {
    throw new Error("The backup does not contain an encrypted .env file.");
  }
  const encrypted = JSON.parse(await encryptedFile.async("string"));
  const contents = decryptEnvironment(encrypted, backupKey);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, contents, { flag: "wx", mode: 0o600 });
  return outputPath;
}

if (require.main === module) {
  restoreEnvironment({ backupPath: process.argv[2] })
    .then((outputPath) => console.log(`Encrypted environment restored to ${outputPath}`))
    .catch((error) => {
      console.error("Environment restore failed:", error.message);
      process.exitCode = 1;
    });
}

module.exports = { restoreEnvironment };
