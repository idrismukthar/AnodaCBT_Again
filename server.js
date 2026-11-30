require('dotenv').config();
const express = require("express");
const sqlite3 = require("sqlite3").verbose();
const path = require("path");
const session = require("express-session");
const fs = require("fs");
const multer = require("multer");
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
let activeSessions = {}; // This resets every time you restart the server

const bcrypt = require('bcrypt');

const app = express();
const serverPort = Number(process.env.PORT) || 3000;
const db = new sqlite3.Database(
  process.env.CBT_DB_PATH || path.join(__dirname, "data", "school.db")
);
const STUDENT_SUBJECT_METADATA = new Set([
  "admission_no",
  "surname",
  "m_name",
  "l_name",
  "class",
  "url",
]);
// --- 1. DATABASE INIT & SEEDING ---
db.serialize(() => {
  // A. RESULTS & EXAMS
  db.run(
    `CREATE TABLE IF NOT EXISTS results (id INTEGER PRIMARY KEY AUTOINCREMENT, admission_no TEXT, surname TEXT, class TEXT, subject TEXT, score REAL, total INTEGER, weighted_score INTEGER, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP)`
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS completed_exams (
      admission_no TEXT,
      subject TEXT,
      class TEXT NOT NULL,
      UNIQUE(admission_no, subject COLLATE NOCASE, class)
    )`
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS active_exams (
      subject TEXT, class TEXT, is_active INTEGER, paper_file TEXT,
      PRIMARY KEY (subject, class)
    )`
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS students (admission_no TEXT PRIMARY KEY, class TEXT, surname TEXT, subjects TEXT)`
  );
  db.run(`CREATE TABLE IF NOT EXISTS subject_catalog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
    level_category TEXT NOT NULL CHECK(level_category IN ('JSS', 'SSS')),
    unit_weight INTEGER,
    UNIQUE(name COLLATE NOCASE, level_category),
    CHECK(unit_weight IS NULL OR unit_weight BETWEEN 1 AND 6)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS subject_catalog_migrations (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    migrated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS exam_attempts (
    admission_no TEXT NOT NULL,
    class TEXT NOT NULL,
    subject TEXT NOT NULL COLLATE NOCASE,
    started_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    answers TEXT NOT NULL DEFAULT '{}',
    flags TEXT NOT NULL DEFAULT '[]',
    current_index INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    paper_file TEXT,
    PRIMARY KEY (admission_no, class, subject)
  )`);

  // B. STAFF AUTH (NEW)
  db.run(`CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staffId TEXT UNIQUE,
    surname TEXT,
    password TEXT,
    role TEXT,
    username TEXT,
    full_name TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT,
    last_login TEXT,
    password_case_insensitive INTEGER NOT NULL DEFAULT 1,
    auth_version INTEGER NOT NULL DEFAULT 0
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS staff_activity (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_staff_id INTEGER,
    target_staff_id INTEGER,
    action TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);

  // C. ACTIVE SESSIONS (NEW - PERSISTENT)
  db.run(`CREATE TABLE IF NOT EXISTS active_sessions (
    admission_no TEXT PRIMARY KEY,
    surname TEXT,
    subject TEXT,
    lastSeen INTEGER
  )`);

  // Staff accounts must be provisioned explicitly. Credentials are never
  // recreated from source-code defaults.

});

function runDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

function allDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

const VALID_CLASSES = new Set(["JSS1", "JSS2", "JSS3", "SSS1", "SSS2", "SSS3"]);
const ACADEMIC_SESSION_START_YEAR = 2025;
const EXAM_TERMS = ["First Term", "Second Term", "Third Term"];

function getAcademicSessions() {
  const currentYear = Math.max(ACADEMIC_SESSION_START_YEAR, new Date().getFullYear());
  return Array.from(
    { length: currentYear - ACADEMIC_SESSION_START_YEAR + 1 },
    (_, index) => {
      const year = ACADEMIC_SESSION_START_YEAR + index;
      return `${year}/${year + 1}`;
    }
  );
}

function getCurrentAcademicSession() {
  const year = Math.max(ACADEMIC_SESSION_START_YEAR, new Date().getFullYear());
  return `${year}/${year + 1}`;
}

function normalizeAcademicSession(value) {
  return getAcademicSessions().includes(value) ? value : null;
}

function getExamMetadata(fileName) {
  const stem = path.basename(fileName).replace(/\.json$/i, "");
  const sessionMatch = stem.match(/^(\d{4})-(\d{4})_(?=(?:First|Second|Third)[ _]?Term_)/i);
  let storedSession = null;
  if (!sessionMatch) {
    const filePath = path.join(__dirname, "data", "exams", path.basename(fileName));
    if (fs.existsSync(filePath)) {
      const examData = JSON.parse(fs.readFileSync(filePath, "utf8"));
      storedSession = normalizeAcademicSession(examData.academicSession);
    }
  }
  const academicSession = sessionMatch
    ? `${sessionMatch[1]}/${sessionMatch[2]}`
    : storedSession || getCurrentAcademicSession();
  const termStem = sessionMatch ? stem.slice(sessionMatch[0].length) : stem;
  const termMatch = termStem.match(/^(First|Second|Third)[ _]?Term_/i);
  const term = termMatch
    ? `${termMatch[1][0].toUpperCase()}${termMatch[1].slice(1).toLowerCase()} Term`
    : "Other";
  const remaining = termMatch ? termStem.slice(termMatch[0].length) : termStem;
  const classMatch = remaining.match(/^(JSS|SSS)[ _]?([1-3])(?:_|$)/i);
  const className = classMatch ? `${classMatch[1].toUpperCase()}${classMatch[2]}` : "EXAM";
  const subject = classMatch
    ? remaining.slice(classMatch[0].length).replace(/_/g, " ").trim()
    : remaining.replace(/_/g, " ").trim();

  return {
    fileName: path.basename(fileName),
    displayName: stem.replace(/_/g, " "),
    academicSession,
    term,
    className,
    subject,
  };
}

function getExamFiles() {
  const examsDirectory = path.join(__dirname, "data", "exams");
  return fs.readdirSync(examsDirectory)
    .filter((fileName) => path.extname(fileName).toLowerCase() === ".json")
    .map(getExamMetadata);
}

async function ensureLegacyPaperSessions() {
  const examsDirectory = path.join(__dirname, "data", "exams");
  const fileNames = fs.readdirSync(examsDirectory)
    .filter((fileName) => path.extname(fileName).toLowerCase() === ".json");
  for (const fileName of fileNames) {
    const stem = path.basename(fileName).replace(/\.json$/i, "");
    if (/^\d{4}-\d{4}_(?=(?:First|Second|Third)[ _]?Term_)/i.test(stem)) continue;
    const filePath = path.join(examsDirectory, fileName);
    let examData;
    try {
      examData = JSON.parse(await fs.promises.readFile(filePath, "utf8"));
    } catch (error) {
      throw new Error(`Could not read legacy exam paper ${fileName}: ${error.message}`);
    }
    if (!examData || !Array.isArray(examData.questions)) {
      throw new Error(`Legacy exam paper ${fileName} does not contain a valid questions list.`);
    }
    if (normalizeAcademicSession(examData.academicSession)) continue;
    examData.academicSession = getCurrentAcademicSession();
    await fs.promises.writeFile(filePath, JSON.stringify(examData, null, 2));
  }
}

function isSafeExamFileName(fileName) {
  return typeof fileName === "string" &&
    path.basename(fileName) === fileName &&
    path.extname(fileName).toLowerCase() === ".json";
}

function subjectLevelForClass(studentClass) {
  if (!VALID_CLASSES.has(studentClass)) return null;
  return studentClass.startsWith("JSS") ? "JSS" : "SSS";
}

function subjectNameIsValid(name) {
  return typeof name === "string" &&
    name.length <= 80 &&
    /^[A-Za-z0-9][A-Za-z0-9 .&'()_-]*$/.test(name);
}

function subjectNamesMatch(first, second) {
  return String(first || "").trim().toLocaleLowerCase() ===
    String(second || "").trim().toLocaleLowerCase();
}

function findExamFileName(studentClass, subject) {
  const matches = getExamFiles().filter((paper) =>
    paper.className.toUpperCase() === studentClass.toUpperCase() &&
    subjectNamesMatch(paper.subject, subject)
  );
  const currentSession = getCurrentAcademicSession();
  const sessionYear = (paper) => Number(paper.academicSession.split("/")[0]) || 0;
  matches.sort((first, second) => sessionYear(second) - sessionYear(first));
  return (
    matches.find((paper) => paper.academicSession === currentSession)?.fileName ||
    matches[0]?.fileName
  );
}

function loadExamPaper(studentClass, subject, preferredFileName = null) {
  const fileName = preferredFileName || findExamFileName(studentClass, subject);
  if (!fileName) throw new Error(`Exam file not found for ${subject} in ${studentClass}.`);
  if (!isSafeExamFileName(fileName)) throw new Error("The selected examination file name is invalid.");
  const metadata = getExamMetadata(fileName);
  if (metadata.className !== studentClass || !subjectNamesMatch(metadata.subject, subject)) {
    throw new Error(`Exam file ${fileName} does not match ${subject} in ${studentClass}.`);
  }

  const filePath = path.join(__dirname, "data", "exams", fileName);
  const examData = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!Array.isArray(examData.questions)) {
    throw new Error(`Exam file ${fileName} does not contain a valid questions list.`);
  }
  const durationMinutes = Number(examData.duration || 40);
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
    throw new Error(`Exam file ${fileName} has an invalid duration.`);
  }
  return { fileName, examData, durationMinutes };
}

function ensureSubjectForClass(studentClass, subject, callback) {
  const level = subjectLevelForClass(studentClass);
  if (!level || !subjectNameIsValid(subject)) return callback(null, false);

  db.get(
    `SELECT 1 FROM subject_catalog WHERE name = ? COLLATE NOCASE AND level_category = ?`,
    [subject.trim(), level],
    (err, row) => callback(err, Boolean(row))
  );
}

async function ensureStaffSchema() {
  const columns = await allDb("PRAGMA table_info(staff)");
  const existing = new Set(columns.map((column) => column.name));
  const additions = [
    ["username", "TEXT"],
    ["full_name", "TEXT"],
    ["is_active", "INTEGER NOT NULL DEFAULT 1"],
    ["created_at", "TEXT"],
    ["last_login", "TEXT"],
    ["password_case_insensitive", "INTEGER NOT NULL DEFAULT 1"],
    ["auth_version", "INTEGER NOT NULL DEFAULT 0"],
  ];

  await runDb("BEGIN IMMEDIATE");
  try {
    for (const [name, definition] of additions) {
      if (!existing.has(name)) {
        await runDb(`ALTER TABLE staff ADD COLUMN ${name} ${definition}`);
      }
    }
    await runDb(`
      UPDATE staff
      SET username = COALESCE(NULLIF(username, ''), staffId),
          full_name = COALESCE(NULLIF(full_name, ''), surname),
          created_at = COALESCE(created_at, CURRENT_TIMESTAMP)
    `);
    await runDb("CREATE UNIQUE INDEX IF NOT EXISTS staff_username_unique ON staff(username COLLATE NOCASE)");
    await runDb(`CREATE TABLE IF NOT EXISTS staff_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_staff_id INTEGER,
      target_staff_id INTEGER,
      action TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    await runDb("COMMIT");
  } catch (error) {
    try {
      await runDb("ROLLBACK");
    } catch (rollbackError) {
      console.error("Staff schema rollback failed:", rollbackError);
    }
    throw error;
  }
}

async function ensureSubjectSchema() {
  await runDb("BEGIN IMMEDIATE");
  try {
    const migration = await allDb(
      `SELECT id FROM subject_catalog_migrations WHERE id = 1`
    );
    if (migration.length === 0) {
      const legacyTable = await allDb(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'subjects'`
      );
      const subjectLevels = new Map();
      const rememberSubject = (rawName, studentClass) => {
        const name = String(rawName || "").trim();
        const level = subjectLevelForClass(String(studentClass || "").toUpperCase());
        if (!name || !level) return;
        const key = name.toLocaleLowerCase();
        if (!subjectLevels.has(key)) subjectLevels.set(key, { name, levels: new Set() });
        subjectLevels.get(key).levels.add(level);
      };

      if (legacyTable.length) {
        const columns = await allDb("PRAGMA table_info(subjects)");
        if (columns.some((column) => column.name === "name")) {
          const legacySubjects = await allDb("SELECT name FROM subjects");
          legacySubjects.forEach((row) => {
            const name = String(row.name || "").trim();
            if (name && !subjectLevels.has(name.toLocaleLowerCase())) {
              subjectLevels.set(name.toLocaleLowerCase(), { name, levels: new Set() });
            }
          });
        }
      }

      const students = await allDb("SELECT class, subjects FROM students");
      students.forEach((student) => {
        let offeredSubjects;
        try {
          offeredSubjects = JSON.parse(student.subjects || "[]");
        } catch (error) {
          throw new Error(`Could not migrate malformed subject assignments: ${error.message}`);
        }
        if (!Array.isArray(offeredSubjects)) {
          throw new Error("Could not migrate a student subject assignment that is not a list.");
        }
        offeredSubjects.forEach((name) => rememberSubject(name, student.class));
      });

      const workbookFiles = fs.readdirSync(__dirname).filter((fileName) =>
        /^(JSS|SSS)[1-3]\.xlsx$/i.test(fileName)
      );
      for (const fileName of workbookFiles) {
        const match = fileName.match(/^(JSS|SSS)([1-3])\.xlsx$/i);
        const studentClass = `${match[1].toUpperCase()}${match[2]}`;
        const workbook = XLSX.readFile(path.join(__dirname, fileName));
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        if (!firstSheet) continue;
        const headers = XLSX.utils.sheet_to_json(firstSheet, { header: 1 })[0] || [];
        headers
          .filter((header) => !STUDENT_SUBJECT_METADATA.has(String(header).trim().toLowerCase()))
          .forEach((name) => rememberSubject(name, studentClass));
      }

      const examAssignments = await allDb(
        `SELECT class, subject FROM active_exams UNION SELECT class, subject FROM results`
      );
      examAssignments.forEach((row) => rememberSubject(row.subject, row.class));

      const examsDirectory = path.join(__dirname, "data", "exams");
      if (fs.existsSync(examsDirectory)) {
        for (const fileName of fs.readdirSync(examsDirectory)) {
          const match = fileName.match(/(?:^|_)(JSS|SSS)[ _]?([1-3])(?:_|$)/i);
          if (!match) continue;
          const className = `${match[1].toUpperCase()}${match[2]}`;
          const subjectName = fileName
            .slice(match.index + match[0].length)
            .replace(/\.json$/i, "")
            .replace(/_/g, " ")
            .trim();
          rememberSubject(subjectName, className);
        }
      }

      for (const { name, levels } of subjectLevels.values()) {
        for (const level of levels) {
          await runDb(
            `INSERT OR IGNORE INTO subject_catalog (name, level_category, unit_weight)
             VALUES (?, ?, ?)`,
            [name, level, level === "SSS" ? 1 : null]
          );
        }
      }
      await runDb(
        `INSERT INTO subject_catalog_migrations (id) VALUES (1)`
      );
    }
    await runDb("COMMIT");
  } catch (error) {
    try {
      await runDb("ROLLBACK");
    } catch (rollbackError) {
      console.error("Subject catalog migration rollback failed:", rollbackError);
    }
    throw error;
  }
}

async function ensureCompletedExamsSchema() {
  const columns = await allDb("PRAGMA table_info(completed_exams)");
  if (columns.some((column) => column.name === "class")) return;

  await runDb("BEGIN IMMEDIATE");
  try {
    await runDb("ALTER TABLE completed_exams RENAME TO completed_exams_legacy");
    await runDb(`CREATE TABLE completed_exams (
      admission_no TEXT,
      subject TEXT,
      class TEXT NOT NULL,
      UNIQUE(admission_no, subject COLLATE NOCASE, class)
    )`);
    await runDb(`
      INSERT OR IGNORE INTO completed_exams (admission_no, subject, class)
      SELECT legacy.admission_no,
             legacy.subject,
             COALESCE(
               (SELECT results.class FROM results
                WHERE results.admission_no = legacy.admission_no
                  AND results.subject = legacy.subject COLLATE NOCASE
                ORDER BY results.id DESC LIMIT 1),
               students.class,
               ''
             )
      FROM completed_exams_legacy AS legacy
      LEFT JOIN students ON students.admission_no = legacy.admission_no
    `);
    await runDb("DROP TABLE completed_exams_legacy");
    await runDb("COMMIT");
  } catch (error) {
    try {
      await runDb("ROLLBACK");
    } catch (rollbackError) {
      console.error("Completed exam schema rollback failed:", rollbackError);
    }
    throw error;
  }
}

async function ensureExamPaperSelectionSchema() {
  for (const tableName of ["active_exams", "exam_attempts"]) {
    const columns = await allDb(`PRAGMA table_info(${tableName})`);
    if (!columns.some((column) => column.name === "paper_file")) {
      await runDb(`ALTER TABLE ${tableName} ADD COLUMN paper_file TEXT`);
    }
  }

  await ensureLegacyPaperSessions();
  const activeRows = await allDb(
    `SELECT subject, class FROM active_exams
     WHERE is_active = 1 AND (paper_file IS NULL OR paper_file = '')`
  );
  for (const row of activeRows) {
    const fileName = findExamFileName(row.class, row.subject);
    if (fileName) {
      await runDb(
        `UPDATE active_exams SET paper_file = ?
         WHERE subject = ? COLLATE NOCASE AND class = ? AND is_active = 1
           AND (paper_file IS NULL OR paper_file = '')`,
        [fileName, row.subject, row.class]
      );
    }
  }
  const attempts = await allDb(
    `SELECT admission_no, class, subject FROM exam_attempts
     WHERE paper_file IS NULL OR paper_file = ''`
  );
  for (const attempt of attempts) {
    const fileName = findExamFileName(attempt.class, attempt.subject);
    if (fileName) {
      await runDb(
        `UPDATE exam_attempts SET paper_file = ?
         WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE
           AND (paper_file IS NULL OR paper_file = '')`,
        [fileName, attempt.admission_no, attempt.class, attempt.subject]
      );
    }
  }
}

function logStaffActivity(actorId, targetId, action, callback) {
  db.run(
    `INSERT INTO staff_activity (actor_staff_id, target_staff_id, action) VALUES (?, ?, ?)`,
    [actorId, targetId, action],
    callback
  );
}

function protectLastActiveSuperadmin(staffId, nextRole, nextActive, callback) {
  db.get(
    `SELECT role, is_active FROM staff WHERE id = ?`,
    [staffId],
    (staffErr, staff) => {
      if (staffErr) return callback(staffErr);
      if (!staff) return callback(null, "not-found");
      const removesSuperadmin =
        staff.role === "superadmin" &&
        staff.is_active === 1 &&
        (nextRole !== "superadmin" || nextActive !== 1);
      if (!removesSuperadmin) return callback(null, null);

      db.get(
        `SELECT COUNT(*) AS count FROM staff WHERE role = 'superadmin' AND is_active = 1`,
        (countErr, row) => {
          if (countErr) return callback(countErr);
          callback(null, row.count <= 1 ? "last-superadmin" : null);
        }
      );
    }
  );
}

function logStaffChangeResponse(res, actorId, targetId, action, successMessage) {
  logStaffActivity(actorId, targetId, action, (err) => {
    if (err) {
      console.error(`Staff activity log failed for ${action}:`, err);
      return res.status(500).json({
        success: false,
        message: "The account change was saved, but its activity record could not be written.",
        action: "Do not repeat the change. Refresh the staff page and contact support if the account does not appear as expected.",
      });
    }
    res.json({ success: true, message: successMessage });
  });
}
["data/exams", "public/exam_images"].forEach((dir) => {
  const directory = path.join(__dirname, dir);
  if (!fs.existsSync(directory)) fs.mkdirSync(directory, { recursive: true });
});

// --- 2. CONFIG ---
app.set("view engine", "ejs");
app.use(express.static("public"));
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));
const SUPERADMIN_SESSION_MAX_AGE = 10 * 365 * 24 * 60 * 60 * 1000;
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 12 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: "lax",
      secure: false,
    },
  })
);

function setStaffSessionUser(req, staff) {
  if (staff.role === "superadmin") {
    req.session.cookie.maxAge = SUPERADMIN_SESSION_MAX_AGE;
  }
  req.session.teacher = {
    id: staff.id,
    staffId: staff.staffId,
    username: staff.username,
    full_name: staff.full_name,
    surname: staff.surname,
    role: staff.role,
    auth_version: staff.auth_version,
  };
}

function checkStaffAccess(req, res, next, options = {}) {
  if (!req.session.teacher) {
    if (options.page) return res.redirect("/teacher");
    return res.sendStatus(401);
  }

  db.get(
    `SELECT id, staffId, username, full_name, surname, role, is_active, auth_version
     FROM staff WHERE id = ?`,
    [req.session.teacher.id],
    (err, staff) => {
      if (err) {
        console.error("Staff authorization lookup failed:", err);
        return res.status(500).send("Unable to verify staff account.");
      }

      if (
        !staff ||
        staff.is_active !== 1 ||
        staff.auth_version !== req.session.teacher.auth_version
      ) {
        return req.session.destroy(() => {
          if (options.page) return res.redirect("/teacher");
          res.sendStatus(401);
        });
      }

      if (options.superadmin && staff.role !== "superadmin") {
        if (options.page) return res.redirect("/setter");
        return res.sendStatus(403);
      }

      setStaffSessionUser(req, staff);
      next();
    }
  );
}

function requireStaff(req, res, next) {
  checkStaffAccess(req, res, next);
}

function requireStaffPage(req, res, next) {
  checkStaffAccess(req, res, next, { page: true });
}

function requireSuperadmin(req, res, next) {
  checkStaffAccess(req, res, next, { superadmin: true });
}

function requireSuperadminPage(req, res, next) {
  checkStaffAccess(req, res, next, { superadmin: true, page: true });
}

const upload = multer({
  storage: multer.diskStorage({
    destination: "public/exam_images/",
    filename: (req, file, cb) =>
      cb(null, Date.now() + path.extname(file.originalname)),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowedTypes = ["image/jpeg", "image/png", "image/webp"];
    const allowedExtensions = [".jpg", ".jpeg", ".png", ".webp"];
    const extension = path.extname(file.originalname).toLowerCase();
    if (!allowedTypes.includes(file.mimetype) || !allowedExtensions.includes(extension)) {
      return cb(new Error("Only JPG, PNG and WEBP images are allowed"));
    }
    cb(null, true);
  },
});

// --- 3. TEACHER/ADMIN ROUTES ---
app.get("/teacher", (req, res) => res.render("teacher_login", { error: null }));

app.post("/teacher-login", (req, res) => {
  const username = String(req.body.username || req.body.staff_id || "").trim();
  const password = String(req.body.password || req.body.surname || "");
  if (!username || !password) {
    return res.status(400).render("teacher_login", {
      error: "Enter your username and password, then try again.",
    });
  }

  db.get(
    `SELECT * FROM staff WHERE username COLLATE NOCASE = ?`,
    [username],
    async (err, user) => {
      if (err) {
        console.error("Staff login lookup failed:", err);
        return res.status(500).render("teacher_login", {
          error: "The login service could not check your account. Wait a moment and try again.",
        });
      }

      let passwordMatches = false;
      if (user && user.is_active === 1) {
        try {
          passwordMatches = await bcrypt.compare(password, user.password);
          if (!passwordMatches && user.password_case_insensitive === 1) {
            passwordMatches = await bcrypt.compare(password.toUpperCase(), user.password);
          }
        } catch (compareError) {
          console.error("Staff password verification failed:", compareError);
          return res.status(500).render("teacher_login", {
            error: "The login service could not verify your account. Contact the administrator.",
          });
        }
      }

      if (!user || user.is_active !== 1 || !passwordMatches) {
        return res.status(401).render("teacher_login", {
          error: "Those credentials were not accepted. Check your username and password, or ask the superadmin to confirm that your account is active.",
        });
      }

      db.run(
        `UPDATE staff SET last_login = CURRENT_TIMESTAMP WHERE id = ?`,
        [user.id],
        (updateErr) => {
          if (updateErr) {
            console.error("Staff last-login update failed:", updateErr);
            return res.status(500).render("teacher_login", {
              error: "Your login could not be recorded. Please try again.",
            });
          }

          logStaffActivity(user.id, user.id, "login", (activityErr) => {
            if (activityErr) {
              console.error("Staff login audit failed:", activityErr);
              return res.status(500).render("teacher_login", {
                error: "Your login activity could not be recorded. Please try again.",
              });
            }

            req.session.regenerate((sessionErr) => {
              if (sessionErr) {
                console.error("Staff session creation failed:", sessionErr);
                return res.status(500).render("teacher_login", {
                  error: "A secure login session could not be created. Please try again.",
                });
              }
              setStaffSessionUser(req, user);
              req.session.save((saveErr) => {
                if (saveErr) {
                  console.error("Staff session save failed:", saveErr);
                  return res.status(500).render("teacher_login", {
                    error: "Your login session could not be saved. Please try again.",
                  });
                }
                res.redirect(user.role === "superadmin" ? "/admin" : "/setter");
              });
            });
          });
        }
      );
    }
  );
});

app.get("/setter", requireStaffPage, (req, res) => {
  res.render("setter", {
    user: req.session.teacher,
    bulkMode: req.session.teacher.role === "superadmin" && req.query.mode === "bulk",
    academicSessions: getAcademicSessions(),
    currentAcademicSession: getCurrentAcademicSession(),
  });
});

app.get("/admin/subjects", requireSuperadminPage, (req, res) => {
  db.all(
    `SELECT id, name, level_category, unit_weight
     FROM subject_catalog
     ORDER BY level_category, name COLLATE NOCASE`,
    (err, subjects) => {
    if (err) {
      console.error("Subject catalog load failed:", err);
      return res.status(500).send("Unable to load the subject manager.");
    }
    res.render("admin_subjects", {
      user: req.session.teacher,
      subjects,
    });
  });
});

app.get("/admin/api/subjects", requireStaff, (req, res) => {
  const studentClass = String(req.query.class || "");
  const level = subjectLevelForClass(studentClass);
  if (!level) {
    return res.status(400).json({
      success: false,
      message: "Choose a valid class to load its subjects.",
    });
  }

  db.all(
    `SELECT id, name, unit_weight FROM subject_catalog
     WHERE level_category = ? ORDER BY name COLLATE NOCASE`,
    [level],
    (err, subjects) => {
      if (err) {
        console.error("Class subject list load failed:", err);
        return res.status(500).json({
          success: false,
          message: "The subjects for this class could not be loaded.",
        });
      }
      res.json({ success: true, subjects });
    }
  );
});

app.post("/admin/subjects", requireSuperadmin, (req, res) => {
  const name = String(req.body.subject_name || "").trim();
  const level = String(req.body.level_category || "");
  const rawWeight = req.body.unit_weight;
  const unitWeight = level === "SSS" ? Number(rawWeight) : null;

  if (!subjectNameIsValid(name)) {
    return res.status(400).json({
      success: false,
      message: "Enter a subject name of up to 80 characters using letters, numbers, spaces, or basic punctuation.",
    });
  }
  if (!["JSS", "SSS"].includes(level)) {
    return res.status(400).json({
      success: false,
      message: "Choose Junior Secondary (JSS) or Senior Secondary (SSS).",
    });
  }
  if (level === "SSS" && (!Number.isInteger(unitWeight) || unitWeight < 1 || unitWeight > 6)) {
    return res.status(400).json({
      success: false,
      message: "Senior subject units must be a whole number from 1 to 6.",
    });
  }

  db.run(
    `INSERT INTO subject_catalog (name, level_category, unit_weight) VALUES (?, ?, ?)`,
    [name, level, unitWeight],
    (err) => {
      if (err) {
        if (err.code === "SQLITE_CONSTRAINT") {
          return res.status(409).json({
            success: false,
            message: `“${name}” is already registered for ${level}. The same subject name can be registered separately for the other level.`,
          });
        }
        console.error("Subject creation failed:", err);
        return res.status(500).json({
          success: false,
          message: "The subject could not be added. Check the server log and try again.",
        });
      }
      res.status(201).json({ success: true, message: `${name} added to ${level} subjects.` });
    }
  );
});

app.post("/admin/subjects/:id/unit-weight", requireSuperadmin, (req, res) => {
  const id = Number(req.params.id);
  const unitWeight = Number(req.body.unit_weight);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isInteger(unitWeight) || unitWeight < 1 || unitWeight > 6) {
    return res.status(400).json({
      success: false,
      message: "Subject units must be a whole number from 1 to 6.",
    });
  }

  db.run(
    `UPDATE subject_catalog SET unit_weight = ?
     WHERE id = ? AND level_category = 'SSS'`,
    [unitWeight, id],
    function (err) {
      if (err) {
        console.error("Subject unit update failed:", err);
        return res.status(500).json({
          success: false,
          message: "The subject units could not be updated.",
        });
      }
      if (!this.changes) {
        return res.status(404).json({
          success: false,
          message: "That senior subject was not found. Refresh the page and try again.",
        });
      }
      res.json({ success: true, message: "Subject units updated." });
    }
  );
});

app.delete("/admin/subjects/:id", requireSuperadmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ success: false, message: "Invalid subject ID." });
  }

  try {
    await runDb("BEGIN IMMEDIATE");
    const subjects = await allDb(
      `SELECT name, level_category FROM subject_catalog WHERE id = ?`,
      [id]
    );
    if (!subjects.length) {
      await runDb("ROLLBACK");
      return res.status(404).json({
        success: false,
        message: "That subject was not found. Refresh the page and try again.",
      });
    }
    const [subject] = subjects;
    await runDb(`DELETE FROM subject_catalog WHERE id = ?`, [id]);
    await runDb("COMMIT");
    res.json({
      success: true,
      message: `${subject.name} was removed from ${subject.level_category} subject choices. Existing student records, submissions, and results were kept.`,
    });
  } catch (error) {
    try {
      await runDb("ROLLBACK");
    } catch (rollbackError) {
      console.error("Subject deletion rollback failed:", rollbackError);
    }
    console.error("Subject deletion failed:", error);
    res.status(500).json({
      success: false,
      message: "The subject could not be deleted. No subject records were removed.",
    });
  }
});

app.get("/admin", requireSuperadminPage, (req, res) => {
  let files;
  try {
    files = getExamFiles();
  } catch (error) {
    console.error("Exam paper list load failed:", error);
    return res.status(500).send("Unable to load the admin control panel.");
  }

  db.all(`SELECT * FROM active_exams`, (err, activeExams) => {
    if (err) {
      console.error("Active exam list load failed:", err);
      return res.status(500).send("Unable to load the admin control panel.");
    }
    const resolvedActiveExams = activeExams.map((exam) => ({
      ...exam,
      paper_file: exam.paper_file || findExamFileName(exam.class, exam.subject),
    }));
    res.render("superadmin", {
      user: req.session.teacher,
      files,
      activeExams: resolvedActiveExams,
      academicSessions: getAcademicSessions(),
      currentAcademicSession: getCurrentAcademicSession(),
    });
  });
});

app.get("/admin/staff", requireSuperadmin, (req, res) => {
  db.all(
    `SELECT id, username, full_name, role, is_active, created_at, last_login
     FROM staff ORDER BY is_active DESC, full_name COLLATE NOCASE`,
    (staffErr, staffList) => {
      if (staffErr) {
        console.error("Staff list load failed:", staffErr);
        return res.status(500).send("Unable to load staff accounts.");
      }

      db.all(
        `SELECT a.action, a.created_at,
                actor.username AS actor_username,
                target.username AS target_username
         FROM staff_activity a
         LEFT JOIN staff actor ON actor.id = a.actor_staff_id
         LEFT JOIN staff target ON target.id = a.target_staff_id
         ORDER BY a.id DESC LIMIT 50`,
        (activityErr, activity) => {
          if (activityErr) {
            console.error("Staff activity load failed:", activityErr);
            return res.status(500).send("Unable to load staff account activity.");
          }
          res.render("admin_staff", {
            user: req.session.teacher,
            staffList,
            activity,
          });
        }
      );
    }
  );
});

app.post("/admin/staff", requireSuperadmin, async (req, res) => {
  const username = String(req.body.username || "").trim().toLowerCase();
  const fullName = String(req.body.full_name || "").trim();
  const password = String(req.body.password || "");
  const confirmPassword = String(req.body.confirm_password || "");
  const role = String(req.body.role || "");

  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
    return res.status(400).json({
      success: false,
      message: "Username must be 3–32 characters and contain only letters, numbers, dots, underscores or hyphens.",
      action: "Correct the username and submit the form again.",
    });
  }
  if (!fullName || fullName.length > 120) {
    return res.status(400).json({
      success: false,
      message: "Enter the staff member's full name (up to 120 characters).",
      action: "Correct the full name and submit the form again.",
    });
  }
  if (password.length < 12 || password.length > 128) {
    return res.status(400).json({
      success: false,
      message: "The password must be between 12 and 128 characters.",
      action: "Choose a longer password and submit the form again.",
    });
  }
  if (password !== confirmPassword) {
    return res.status(400).json({
      success: false,
      message: "The password and confirmation do not match.",
      action: "Enter the same password in both fields.",
    });
  }
  if (!["admin", "superadmin"].includes(role)) {
    return res.status(400).json({
      success: false,
      message: "Choose a valid staff role.",
      action: "Select Teacher or Superadmin and submit the form again.",
    });
  }

  try {
    const hash = await bcrypt.hash(password, 12);
    db.run(
      `INSERT INTO staff
       (staffId, surname, password, role, username, full_name, is_active,
        created_at, password_case_insensitive, auth_version)
       VALUES (?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 0, 0)`,
      [username, fullName, hash, role, username, fullName],
      function (err) {
        if (err) {
          if (err.code === "SQLITE_CONSTRAINT") {
            return res.status(409).json({
              success: false,
              message: "That username is already in use.",
              action: "Choose a different username and try again.",
            });
          }
          console.error("Staff account creation failed:", err);
          return res.status(500).json({
            success: false,
            message: "The staff account could not be created.",
            action: "Check the server log and try again.",
          });
        }
        logStaffChangeResponse(
          res,
          req.session.teacher.id,
          this.lastID,
          "account-created",
          "Staff account created. Give the username and password directly to the staff member."
        );
      }
    );
  } catch (err) {
    console.error("Staff password hashing failed:", err);
    res.status(500).json({
      success: false,
      message: "A secure password hash could not be created.",
      action: "Try again. The password was not stored.",
    });
  }
});

app.post("/admin/staff/:id", requireSuperadmin, (req, res) => {
  const staffId = Number(req.params.id);
  const username = String(req.body.username || "").trim().toLowerCase();
  const fullName = String(req.body.full_name || "").trim();
  const role = String(req.body.role || "");

  if (!Number.isSafeInteger(staffId) || staffId < 1) {
    return res.status(400).json({ success: false, message: "Invalid staff account ID." });
  }
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username) || !fullName || fullName.length > 120) {
    return res.status(400).json({
      success: false,
      message: "Enter a valid username and full name.",
      action: "Use a 3–32 character username and a full name of no more than 120 characters.",
    });
  }
  if (!["admin", "superadmin"].includes(role)) {
    return res.status(400).json({ success: false, message: "Choose a valid staff role." });
  }
  if (staffId === req.session.teacher.id && role !== "superadmin") {
    return res.status(400).json({
      success: false,
      message: "You cannot change your own superadmin role.",
      action: "Ask another active superadmin to change your role if required.",
    });
  }

  protectLastActiveSuperadmin(staffId, role, 1, (guardErr, issue) => {
    if (guardErr) {
      console.error("Staff role protection check failed:", guardErr);
      return res.status(500).json({ success: false, message: "Unable to verify superadmin access." });
    }
    if (issue === "not-found") return res.status(404).json({ success: false, message: "Staff account not found." });
    if (issue === "last-superadmin") {
      return res.status(400).json({
        success: false,
        message: "The last active superadmin cannot be demoted.",
        action: "Create or activate another superadmin first.",
      });
    }

    db.run(
      `UPDATE staff
       SET staffId = ?, username = ?, surname = ?, full_name = ?, role = ?,
           auth_version = auth_version + CASE WHEN role <> ? THEN 1 ELSE 0 END
       WHERE id = ?`,
      [username, username, fullName, fullName, role, role, staffId],
      function (err) {
        if (err) {
          if (err.code === "SQLITE_CONSTRAINT") {
            return res.status(409).json({ success: false, message: "That username is already in use." });
          }
          console.error("Staff account update failed:", err);
          return res.status(500).json({ success: false, message: "The staff account could not be updated." });
        }
        if (!this.changes) return res.status(404).json({ success: false, message: "Staff account not found." });
        logStaffChangeResponse(
          res,
          req.session.teacher.id,
          staffId,
          "account-updated",
          "Staff account details updated."
        );
      }
    );
  });
});

app.post("/admin/staff/:id/status", requireSuperadmin, (req, res) => {
  const staffId = Number(req.params.id);
  if (!Number.isSafeInteger(staffId) || staffId < 1 || typeof req.body.active !== "boolean") {
    return res.status(400).json({ success: false, message: "Provide a valid staff account and active status." });
  }
  const nextActive = req.body.active ? 1 : 0;
  if (staffId === req.session.teacher.id && nextActive === 0) {
    return res.status(400).json({
      success: false,
      message: "You cannot deactivate your own account.",
      action: "Ask another active superadmin to manage your account.",
    });
  }

  protectLastActiveSuperadmin(staffId, "superadmin", nextActive, (guardErr, issue) => {
    if (guardErr) {
      console.error("Staff deactivation check failed:", guardErr);
      return res.status(500).json({ success: false, message: "Unable to verify superadmin access." });
    }
    if (issue === "not-found") return res.status(404).json({ success: false, message: "Staff account not found." });
    if (issue === "last-superadmin") {
      return res.status(400).json({
        success: false,
        message: "The last active superadmin cannot be deactivated.",
        action: "Create or activate another superadmin first.",
      });
    }

    db.run(
      `UPDATE staff SET is_active = ?, auth_version = auth_version + 1 WHERE id = ?`,
      [nextActive, staffId],
      function (err) {
        if (err) {
          console.error("Staff account status update failed:", err);
          return res.status(500).json({ success: false, message: "The account status could not be changed." });
        }
        if (!this.changes) return res.status(404).json({ success: false, message: "Staff account not found." });
        logStaffChangeResponse(
          res,
          req.session.teacher.id,
          staffId,
          nextActive ? "account-activated" : "account-deactivated",
          nextActive ? "Staff account activated." : "Staff account deactivated."
        );
      }
    );
  });
});

app.post("/admin/staff/:id/password", requireSuperadmin, async (req, res) => {
  const staffId = Number(req.params.id);
  const password = String(req.body.password || "");
  const confirmPassword = String(req.body.confirm_password || "");
  if (!Number.isSafeInteger(staffId) || staffId < 1) {
    return res.status(400).json({ success: false, message: "Invalid staff account ID." });
  }
  if (staffId === req.session.teacher.id) {
    return res.status(400).json({
      success: false,
      message: "Use your own account page to change your password.",
      action: "Open My Account and submit your current password with the new password.",
    });
  }
  if (password.length < 12 || password.length > 128) {
    return res.status(400).json({
      success: false,
      message: "The password must be between 12 and 128 characters.",
      action: "Choose a longer password and try again.",
    });
  }
  if (password !== confirmPassword) {
    return res.status(400).json({
      success: false,
      message: "The password and confirmation do not match.",
      action: "Enter the same password in both fields.",
    });
  }

  try {
    const hash = await bcrypt.hash(password, 12);
    db.run(
      `UPDATE staff SET password = ?, password_case_insensitive = 0,
       auth_version = auth_version + 1 WHERE id = ?`,
      [hash, staffId],
      function (err) {
        if (err) {
          console.error("Staff password reset failed:", err);
          return res.status(500).json({ success: false, message: "The password could not be reset." });
        }
        if (!this.changes) return res.status(404).json({ success: false, message: "Staff account not found." });
        logStaffChangeResponse(
          res,
          req.session.teacher.id,
          staffId,
          "password-reset",
          "Password reset. Give the new password directly to the staff member."
        );
      }
    );
  } catch (err) {
    console.error("Staff password hashing failed:", err);
    res.status(500).json({ success: false, message: "A secure password hash could not be created." });
  }
});

app.get("/staff/account", requireStaffPage, (req, res) => {
  res.render("staff_account", { user: req.session.teacher, error: null });
});

app.post("/staff/account/password", requireStaff, async (req, res) => {
  const currentPassword = String(req.body.current_password || "");
  const newPassword = String(req.body.new_password || "");
  const confirmPassword = String(req.body.confirm_password || "");
  if (newPassword.length < 12 || newPassword.length > 128) {
    return res.status(400).json({
      success: false,
      message: "The new password must be between 12 and 128 characters.",
      action: "Choose a longer password and try again.",
    });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({
      success: false,
      message: "The new password and confirmation do not match.",
      action: "Enter the same new password in both fields.",
    });
  }

  db.get(
    `SELECT password, password_case_insensitive FROM staff WHERE id = ? AND is_active = 1`,
    [req.session.teacher.id],
    async (selectErr, staff) => {
      if (selectErr || !staff) {
        if (selectErr) console.error("Own password lookup failed:", selectErr);
        return res.status(500).json({ success: false, message: "Unable to verify your current account." });
      }

      try {
        let currentMatches = await bcrypt.compare(currentPassword, staff.password);
        if (!currentMatches && staff.password_case_insensitive === 1) {
          currentMatches = await bcrypt.compare(currentPassword.toUpperCase(), staff.password);
        }
        if (!currentMatches) {
          return res.status(400).json({
            success: false,
            message: "The current password is incorrect.",
            action: "Check your current password and try again.",
          });
        }

        const hash = await bcrypt.hash(newPassword, 12);
        db.run(
          `UPDATE staff SET password = ?, password_case_insensitive = 0,
           auth_version = auth_version + 1 WHERE id = ?`,
          [hash, req.session.teacher.id],
          (updateErr) => {
            if (updateErr) {
              console.error("Own password update failed:", updateErr);
              return res.status(500).json({ success: false, message: "Your password could not be changed." });
            }
            logStaffActivity(
              req.session.teacher.id,
              req.session.teacher.id,
              "password-changed",
              (activityErr) => {
                if (activityErr) {
                  console.error("Own password change audit failed:", activityErr);
                  return res.status(500).json({
                    success: false,
                    message: "Your password was changed, but the activity record could not be written.",
                    action: "Do not repeat the change. Sign in with your new password and contact support.",
                  });
                }
                db.get(
                  `SELECT id, staffId, username, full_name, surname, role, auth_version
                   FROM staff WHERE id = ?`,
                  [req.session.teacher.id],
                  (sessionErr, updatedStaff) => {
                    if (sessionErr || !updatedStaff) {
                      if (sessionErr) console.error("Updated staff session lookup failed:", sessionErr);
                      return res.status(500).json({ success: false, message: "Password changed; sign in again to continue." });
                    }
                    setStaffSessionUser(req, updatedStaff);
                    req.session.save((saveErr) => {
                      if (saveErr) {
                        console.error("Updated staff session save failed:", saveErr);
                        return res.status(500).json({ success: false, message: "Password changed; sign in again to continue." });
                      }
                      res.json({ success: true, message: "Your password has been changed." });
                    });
                  }
                );
              }
            );
          }
        );
      } catch (err) {
        console.error("Own password verification failed:", err);
        res.status(500).json({ success: false, message: "The password could not be verified securely." });
      }
    }
  );
});

// Add this so the Results link works!
app.get("/admin/results", requireSuperadmin, (req, res) => {
  res.render("admin_results", { user: req.session.teacher });
});

app.post("/admin/toggle-exam", requireSuperadmin, (req, res) => {
  const { subject, studentClass, action, fileName } = req.body;
  if (!["activate", "deactivate"].includes(action)) {
    return res.status(400).json({ success: false, message: "Choose an exam activation or deactivation action." });
  }
  if (!VALID_CLASSES.has(studentClass) || !subjectNameIsValid(subject)) {
    return res.status(400).json({ success: false, message: "Choose a valid class and subject." });
  }
  if (fileName !== undefined && !isSafeExamFileName(fileName)) {
    return res.status(400).json({ success: false, message: "Choose a valid saved examination paper." });
  }
  const is_active = action === "activate" ? 1 : 0;
  const selectedFile = isSafeExamFileName(fileName) ? fileName : findExamFileName(studentClass, subject);
  const selectedPaper = selectedFile ? getExamMetadata(selectedFile) : null;
  if (!selectedPaper ||
      selectedPaper.className !== studentClass ||
      !subjectNamesMatch(selectedPaper.subject, subject) ||
      !fs.existsSync(path.join(__dirname, "data", "exams", selectedFile))) {
    return res.status(400).json({ success: false, message: "Choose a saved paper for this class and subject." });
  }

  ensureSubjectForClass(studentClass, subject, (subjectErr, isRegistered) => {
    if (subjectErr) {
      console.error("Exam subject validation failed:", subjectErr);
      return res.status(500).json({ success: false, message: "The subject could not be verified." });
    }
    if (!isRegistered) {
      return res.status(400).json({
        success: false,
        message: "That subject is not registered for the selected class level. Choose a subject from the Subjects page first.",
      });
    }

    db.run(
      `INSERT INTO active_exams (subject, class, is_active, paper_file)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(subject, class) DO UPDATE SET
         is_active = excluded.is_active,
         paper_file = excluded.paper_file`,
      [subject.trim(), studentClass, is_active, is_active ? selectedFile : null],
      (err) => {
        if (err) {
          console.error("Exam status update failed:", err);
          return res.status(500).json({ success: false, message: "The examination status could not be updated." });
        }
        res.json({ success: true });
      }
    );
  });
});

app.get("/admin/bulk-upload", requireSuperadminPage, (req, res) => {
  res.redirect("/setter?mode=bulk");
});

// --- 4. EXAM API ---
async function saveExamPaper(req, res, existingFileName = null) {
  const { academicSession, term, subject, className, examData } = req.body;
  const normalizedSession = normalizeAcademicSession(academicSession);
  if (!normalizedSession || !EXAM_TERMS.includes(term) ||
      !VALID_CLASSES.has(className) ||
      !Array.isArray(examData?.questions) || examData.questions.length === 0) {
    return res.status(400).json({
      success: false,
      message: "Choose a valid academic session, term, class, and include at least one exam question.",
    });
  }
  if (existingFileName && !isSafeExamFileName(existingFileName)) {
    return res.status(400).json({ success: false, message: "Choose a valid saved examination paper." });
  }

  ensureSubjectForClass(className, subject, async (subjectErr, isRegistered) => {
    if (subjectErr) {
      console.error("Exam paper subject validation failed:", subjectErr);
      return res.status(500).json({
        success: false,
        message: "The subject could not be verified.",
      });
    }
    if (!isRegistered) {
      return res.status(400).json({
        success: false,
        message: "That subject is not registered for the selected class level. Add it on the Subjects page, then try again.",
      });
    }

    const fileName =
      `${normalizedSession.replace("/", "-")}_${term}_${className}_${subject.trim().replace(/\s+/g, "_")}.json`
        .replace(/\s+/g, "_");
    const oldPath = existingFileName
      ? path.join(__dirname, "data", "exams", existingFileName)
      : null;
    const filePath = path.join(__dirname, "data", "exams", fileName);
    if (existingFileName && !fs.existsSync(oldPath)) {
      return res.status(404).json({ success: false, message: "The saved examination paper no longer exists." });
    }
    if (existingFileName) {
      try {
        const existingPaper = getExamMetadata(existingFileName);
        const active = await allDb(
          `SELECT 1 FROM active_exams
           WHERE is_active = 1 AND paper_file = ? LIMIT 1`,
          [existingFileName]
        );
        if (active.length) {
          return res.status(409).json({
            success: false,
            message: "Deactivate this paper in Exam Control before editing it.",
          });
        }
        const unfinishedAttempts = await allDb(
          `SELECT 1 FROM exam_attempts attempt
           WHERE attempt.subject = ? COLLATE NOCASE AND attempt.class = ?
             AND (attempt.paper_file = ? OR attempt.paper_file IS NULL OR attempt.paper_file = '')
             AND NOT EXISTS (
               SELECT 1 FROM completed_exams completed
               WHERE completed.admission_no = attempt.admission_no
                 AND completed.subject = attempt.subject COLLATE NOCASE
                 AND completed.class = attempt.class
             )
           LIMIT 1`,
          [existingPaper.subject, existingPaper.className, existingFileName]
        );
        if (unfinishedAttempts.length) {
          return res.status(409).json({
            success: false,
            message: "This paper has an unfinished student attempt and cannot be edited yet.",
          });
        }
      } catch (error) {
        console.error("Exam paper edit safety check failed:", error);
        return res.status(500).json({
          success: false,
          message: "The paper could not be checked for active student attempts.",
        });
      }
    }
    if (fileName !== existingFileName && fs.existsSync(filePath)) {
      return res.status(409).json({
        success: false,
        message: "A paper already exists for this session, term, class, and subject.",
      });
    }

    const paperData = { ...examData, subject: subject.trim(), academicSession: normalizedSession };
    try {
      await fs.promises.writeFile(filePath, JSON.stringify(paperData, null, 2), {
        flag: fileName === existingFileName ? "w" : "wx",
      });
      if (existingFileName && fileName !== existingFileName) {
        await fs.promises.unlink(oldPath);
      }
      res.json({ success: true, fileName });
    } catch (err) {
      console.error("Exam paper save failed:", err);
      res.status(500).json({
        success: false,
        message: "The exam paper could not be saved.",
      });
    }
  });
}

app.post("/admin/save-exam-file", requireSuperadmin, (req, res) => {
  saveExamPaper(req, res);
});

app.get("/admin/my-exams", requireSuperadmin, (req, res) => {
  try {
    res.json(getExamFiles());
  } catch (error) {
    console.error("Saved exam list load failed:", error);
    res.status(500).json({ success: false, message: "Saved examination papers could not be loaded." });
  }
});

app.get("/admin/api/papers", requireSuperadmin, async (req, res) => {
  const { fileName } = req.query;
  if (!isSafeExamFileName(fileName)) {
    return res.status(400).json({ success: false, message: "Choose a valid saved examination paper." });
  }
  const filePath = path.join(__dirname, "data", "exams", fileName);
  try {
    const examData = JSON.parse(await fs.promises.readFile(filePath, "utf8"));
    res.json({ success: true, paper: { ...getExamMetadata(fileName), examData } });
  } catch (error) {
    if (error.code === "ENOENT") {
      return res.status(404).json({ success: false, message: "The saved examination paper was not found." });
    }
    console.error("Saved exam load failed:", error);
    res.status(500).json({ success: false, message: "The saved examination paper could not be loaded." });
  }
});

app.get("/admin/api/papers/download", requireSuperadmin, (req, res) => {
  const { fileName } = req.query;
  if (!isSafeExamFileName(fileName)) {
    return res.status(400).json({ success: false, message: "Choose a valid saved examination paper." });
  }
  const filePath = path.join(__dirname, "data", "exams", fileName);
  res.download(filePath, fileName, (error) => {
    if (!error) return;
    if (res.headersSent) {
      console.error("Exam download stream failed:", error);
      return;
    }
    if (error.code === "ENOENT") {
      return res.status(404).json({ success: false, message: "The saved examination paper was not found." });
    }
    console.error("Exam download failed:", error);
    res.status(500).json({ success: false, message: "The saved examination paper could not be downloaded." });
  });
});

app.put("/admin/api/papers", requireSuperadmin, (req, res) => {
  const { fileName } = req.body;
  if (!isSafeExamFileName(fileName)) {
    return res.status(400).json({ success: false, message: "Choose a valid saved examination paper." });
  }
  saveExamPaper(req, res, fileName);
});

app.delete("/admin/api/papers", requireSuperadmin, async (req, res) => {
  const { fileName } = req.body;
  if (!isSafeExamFileName(fileName)) {
    return res.status(400).json({ success: false, message: "Choose a valid saved examination paper." });
  }

  const filePath = path.join(__dirname, "data", "exams", fileName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ success: false, message: "The saved examination paper was not found." });
  }
  const paper = getExamMetadata(fileName);
  try {
    const active = await allDb(
      `SELECT 1 FROM active_exams
       WHERE subject = ? COLLATE NOCASE AND class = ? AND is_active = 1
         AND paper_file = ? LIMIT 1`,
      [paper.subject, paper.className, fileName]
    );
    if (active.length) {
      return res.status(409).json({
        success: false,
        message: "Deactivate this class and subject before deleting its paper.",
      });
    }
    const unfinishedAttempts = await allDb(
      `SELECT 1 FROM exam_attempts attempt
       WHERE attempt.subject = ? COLLATE NOCASE AND attempt.class = ?
         AND (attempt.paper_file = ? OR attempt.paper_file IS NULL OR attempt.paper_file = '')
         AND NOT EXISTS (
           SELECT 1 FROM completed_exams completed
           WHERE completed.admission_no = attempt.admission_no
             AND completed.subject = attempt.subject COLLATE NOCASE
             AND completed.class = attempt.class
         )
       LIMIT 1`,
      [paper.subject, paper.className, fileName]
    );
    if (unfinishedAttempts.length) {
      return res.status(409).json({
        success: false,
        message: "This paper has an unfinished student attempt and cannot be deleted yet.",
      });
    }

    await fs.promises.unlink(filePath);
    res.json({ success: true });
  } catch (error) {
    console.error("Exam paper deletion failed:", error);
    res.status(500).json({ success: false, message: "The examination paper could not be deleted." });
  }
});

app.post("/admin/upload-image", requireSuperadmin, upload.single("exam_image"), (req, res) => {
  if (req.file) res.json({ imageUrl: req.file.filename });
  else res.status(400).json({ error: "Upload failed" });
});

app.get("/admin/api/results-data", requireSuperadmin, (req, res) => {
  const { class: studentClass, subject } = req.query;
  ensureSubjectForClass(studentClass, subject, (subjectErr, isRegistered) => {
    if (subjectErr) {
      console.error("Results subject validation failed:", subjectErr);
      return res.status(500).json({ success: false, message: "The subject could not be verified." });
    }
    if (!isRegistered) {
      return res.status(400).json({
        success: false,
        message: "Choose a subject registered for the selected class.",
      });
    }

    const query = `
      SELECT
        s.admission_no,
        s.surname,
        s.class,
        r.score,
        r.total,
        r.weighted_score
      FROM students s
      LEFT JOIN results r ON s.admission_no = r.admission_no AND r.subject = ? COLLATE NOCASE
      WHERE s.class = ?
      ORDER BY s.surname ASC
  `;

    db.all(query, [subject, studentClass], (err, rows) => {
      if (err) {
        console.error("Results data query failed:", err);
        return res.status(500).json({ success: false, message: "Results could not be loaded." });
      }
      res.json(rows);
    });
  });
});
app.get("/teacher-logout", (req, res) => {
  req.session.destroy(() => res.redirect("/teacher"));
});

// --- 5. STUDENT ENGINE ---
app.get("/", (req, res) => res.render("login", { error: null }));

app.post("/login", (req, res) => {
  const { admission_no, surname, student_class } = req.body;
  if (!admission_no?.trim() || !surname?.trim() || !student_class) {
    return res.status(400).render("login", {
      error: "Please enter your admission number, surname and class, then try again.",
    });
  }
  db.get(
    `SELECT * FROM students WHERE admission_no = ?`,
    [admission_no.trim()],
    (err, student) => {
      if (
        student &&
        student.surname === surname.trim().toUpperCase() &&
        student.class === student_class
      ) {
        req.session.student = student;
        res.redirect("/dashboard");
      } else
        res.render("login", {
          error: "The details entered do not match a student record. Check your admission number, uppercase surname and class, then try logging in again.",
        });
    }
  );
});

app.get("/dashboard", (req, res) => {
  if (!req.session.student) return res.redirect("/");
  const student = req.session.student;
  const offeredSubjects = JSON.parse(student.subjects || "[]");
  const level = subjectLevelForClass(student.class);
  db.all(
    `SELECT subject, paper_file FROM active_exams WHERE class = ? AND is_active = 1`,
    [student.class],
    (err, activeRows) => {
      if (err) {
        console.error("Student active exam list load failed:", err);
        return res.status(500).send("Unable to load available examinations.");
      }
      const activePapers = new Map(
        (activeRows || []).map((row) => [row.subject.toLocaleLowerCase(), row])
      );
      const activeSubjects = (activeRows || []).map((row) => row.subject);
      db.all(
        `SELECT subject FROM completed_exams WHERE admission_no = ? AND class = ?`,
        [student.admission_no, student.class],
        (err, doneRows) => {
          if (err) {
            console.error("Student completed exam list load failed:", err);
            return res.status(500).send("Unable to load completed examinations.");
          }
          const finishedSubjects = (doneRows || []).map((r) => r.subject);
          db.all(
            `SELECT name FROM subject_catalog WHERE level_category = ?`,
            [level],
            (catalogErr, catalogRows) => {
              if (catalogErr) {
                console.error("Student class subject list load failed:", catalogErr);
                return res.status(500).send("Unable to load subjects for your class.");
              }
              const normalizedOffered = new Set(
                offeredSubjects.map((subject) => String(subject).toLocaleLowerCase())
              );
              const normalizedFinished = new Set(
                finishedSubjects.map((subject) => String(subject).toLocaleLowerCase())
              );
              const registeredSubjects = new Set(
                catalogRows.map((row) => row.name.toLocaleLowerCase())
              );
              const eligibleSubjects = activeSubjects.filter((subject) => {
                const normalized = subject.toLocaleLowerCase();
                return normalizedOffered.has(normalized) &&
                  registeredSubjects.has(normalized) &&
                  !normalizedFinished.has(normalized);
              });
              db.all(
                `SELECT subject, duration_ms FROM exam_attempts
                 WHERE admission_no = ? AND class = ?`,
                [student.admission_no, student.class],
                (attemptErr, attemptRows) => {
                  if (attemptErr) {
                    console.error("Student exam progress load failed:", attemptErr);
                    return res.status(500).send("Unable to load your examination progress.");
                  }
                  const attemptBySubject = new Map(
                    attemptRows.map((attempt) => [attempt.subject.toLocaleLowerCase(), attempt])
                  );
                  const availableExams = eligibleSubjects.map((subject) => {
                    const attempt = attemptBySubject.get(subject.toLocaleLowerCase());
                    try {
                      const activePaper = activePapers.get(subject.toLocaleLowerCase());
                      const paper = loadExamPaper(student.class, subject, activePaper?.paper_file);
                      return {
                        subject,
                        durationMinutes: attempt
                          ? attempt.duration_ms / 60000
                          : paper.durationMinutes,
                        hasAttempt: Boolean(attempt),
                      };
                    } catch (paperErr) {
                      console.error(
                        `Student dashboard exam paper lookup failed for ${student.class} ${subject}:`,
                        paperErr
                      );
                      return { subject, unavailable: true };
                    }
                  });
                  res.render("dashboard", { student, availableExams });
                }
              );
            }
          );
        }
      );
    }
  );
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

app.post("/api/save-answers", (req, res) => {
  if (!req.session.student) {
    return res.status(401).json({
      success: false,
      code: "LOGIN_REQUIRED",
      message: "Your student session has ended.",
      action: "Return to the login page and log in again.",
    });
  }

  const { subject, studentAnswers, flags = [], currentIndex = 0 } = req.body;
  if (typeof subject !== "string" || !subject.trim()) {
    return res.status(400).json({
      success: false,
      code: "INVALID_SUBJECT",
      message: "The examination subject is missing.",
      action: "Return to the dashboard and reopen the correct examination.",
    });
  }
  const student = req.session.student;
  const studentClass = student.class;
  const timerKey = `start_${subject}_${studentClass}`;
  const durationKey = `duration_${subject}`;
  if (!req.session[timerKey] || !req.session[durationKey]) {
    return res.status(403).json({
      success: false,
      code: "EXAM_NOT_STARTED",
      message: "Answers cannot be saved because this examination was not started from the dashboard.",
      action: "Return to the dashboard and start the examination again.",
    });
  }

  if (!studentAnswers || typeof studentAnswers !== "object" || Array.isArray(studentAnswers)) {
    return res.status(400).json({
      success: false,
      code: "INVALID_ANSWERS",
      message: "The saved answer data is not in the expected format.",
      action: "Return to the examination and select each answer again.",
    });
  }

  if (!Array.isArray(flags) || flags.some((index) => !Number.isSafeInteger(index) || index < 0)) {
    return res.status(400).json({
      success: false,
      code: "INVALID_FLAGS",
      message: "The saved question flags are not in the expected format.",
      action: "Keep the examination open and try selecting the flag again.",
    });
  }
  if (!Number.isSafeInteger(currentIndex) || currentIndex < 0) {
    return res.status(400).json({
      success: false,
      code: "INVALID_CURRENT_QUESTION",
      message: "The current question position is invalid.",
      action: "Return to the examination and select a question from the navigator.",
    });
  }

  req.session[`answers_${subject}_${studentClass}`] = studentAnswers;
  req.session[`flags_${subject}_${studentClass}`] = flags;
  db.run(
    `UPDATE exam_attempts
     SET answers = ?, flags = ?, current_index = ?, updated_at = ?
     WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE`,
    [
      JSON.stringify(studentAnswers),
      JSON.stringify(flags),
      currentIndex,
      Date.now(),
      student.admission_no,
      studentClass,
      subject,
    ],
    function (err) {
      if (err) {
        console.error("Student exam progress save failed:", err);
        return res.status(500).json({
          success: false,
          code: "PROGRESS_SAVE_FAILED",
          message: "Your answers and flags could not be saved to the examination record.",
          action: "Keep the examination open and restore the network connection before continuing.",
        });
      }
      if (!this.changes) {
        return res.status(403).json({
          success: false,
          code: "EXAM_ATTEMPT_NOT_FOUND",
          message: "This examination progress record could not be found.",
          action: "Return to the dashboard and reopen the examination.",
        });
      }
      res.json({ success: true });
    }
  );
});

app.post("/submit-results", (req, res) => {
  if (!req.session.student) {
    return res.status(401).json({
      success: false,
      code: "LOGIN_REQUIRED",
      message: "Your student login session has ended.",
      action: "Return to the login page, log in again, and contact the administrator if the examination should remain available.",
    });
  }

  const { subject } = req.body;
  let { studentAnswers } = req.body;
  const student = req.session.student;
  const studentClass = student.class;

  // --- SECURITY LAYER: SERVER-SIDE TIME CHECK ---
  const timerKey = `start_${subject}_${studentClass}`;
  const durationKey = `duration_${subject}`;

  const startTime = req.session[timerKey];
  const duration = req.session[durationKey];

  if (!startTime || !duration) {
    return res.status(403).json({
      success: false,
      code: "EXAM_NOT_STARTED",
      message: "This examination was not started from the student dashboard.",
      action: "Return to the dashboard, confirm that the examination is active, and start it again.",
    });
  }

  const offeredSubjects = JSON.parse(student.subjects || "[]");
  if (!Array.isArray(offeredSubjects) || !offeredSubjects.some((name) => subjectNamesMatch(name, subject))) {
    return res.status(403).json({
      success: false,
      code: "SUBJECT_NOT_OFFERED",
      message: "This subject is not assigned to your student record.",
      action: "Contact the administrator to confirm your subject registration, then refresh the dashboard.",
    });
  }

  db.get(
    `SELECT is_active FROM active_exams WHERE subject = ? AND class = ?`,
    [subject, studentClass],
    (activeErr, activeExam) => {
      if (activeErr) return res.status(500).json({ success: false, message: "Database error." });
      if (!activeExam || activeExam.is_active !== 1) {
        return res.status(403).json({
          success: false,
          code: "EXAM_INACTIVE",
          message: "This examination is not currently active.",
          action: "Return to the dashboard and wait for the administrator to activate the examination.",
        });
      }

      db.get(
        `SELECT 1 FROM completed_exams
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?`,
        [student.admission_no, subject, studentClass],
        (completedErr, completed) => {
          if (completedErr) return res.status(500).json({ success: false, message: "Database error." });
          if (completed) {
            return res.status(409).json({
              success: false,
              code: "ALREADY_SUBMITTED",
              message: "This examination already has a saved submission.",
              action: "Return to the student dashboard. Do not submit this subject again.",
            });
          }

          const now = Date.now();
          if (now - startTime > duration) {
            console.log(`Automatic submission at expiry for ${student.surname} (${student.admission_no})`);
          }

          processSubmission();
        }
      );
    }
  );

  function processSubmission() {
    try {
    if (!studentAnswers || typeof studentAnswers !== "object" || Array.isArray(studentAnswers)) {
      studentAnswers = req.session[`answers_${subject}_${studentClass}`] || {};
    }
    const fileName =
      req.session[`paper_${subject}_${studentClass}`] ||
      findExamFileName(studentClass, subject);

    if (!fileName)
      return res
        .status(404)
        .json({
          success: false,
          code: "EXAM_FILE_MISSING",
          message: "The examination file for this subject and class could not be found.",
          action: "Do not close the page. Tell the administrator that the subject paper is missing, then wait for it to be restored.",
        });

    const examData = loadExamPaper(studentClass, subject, fileName).examData;

    let rawScore = 0;
    examData.questions.forEach((q, idx) => {
      if (studentAnswers[idx] !== undefined && studentAnswers[idx] !== null) {
        if (parseInt(studentAnswers[idx]) === q.correct) {
          rawScore++;
        }
      }
    });

    const weightedScore = Math.round(
      (rawScore / examData.questions.length) * 30
    );

    db.serialize(() => {
      db.run("BEGIN IMMEDIATE");
      db.run(
        `INSERT OR IGNORE INTO completed_exams (admission_no, subject, class) VALUES (?, ?, ?)`,
        [student.admission_no, subject, studentClass],
        function(completedInsertErr) {
          if (completedInsertErr) {
            db.run("ROLLBACK");
            console.error(completedInsertErr);
            return res.status(500).json({
              success: false,
              code: "DATABASE_WRITE_FAILED",
              message: "The server could not create the completed-examination record.",
              action: "Keep this page open and try submitting again after the network connection is restored.",
            });
          }
          if (this.changes !== 1) {
            db.run("ROLLBACK");
              return res.status(409).json({
                success: false,
                code: "ALREADY_SUBMITTED",
                message: "This examination already has a saved submission.",
                action: "Return to the student dashboard. Do not submit this subject again.",
              });
          }

          db.run(
            `INSERT INTO results (admission_no, surname, class, subject, score, total, weighted_score) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              student.admission_no,
              student.surname,
              studentClass,
              subject,
              rawScore,
              examData.questions.length,
              weightedScore,
            ],
            (resultErr) => {
              if (resultErr) {
                db.run("ROLLBACK");
                console.error(resultErr);
                return res.status(500).json({
                  success: false,
                  code: "RESULT_WRITE_FAILED",
                  message: "The examination answers could not be saved in the result database.",
                  action: "Keep this page open and retry. If it fails again, tell the administrator not to deactivate or reset the examination.",
                });
              }
              db.run(
                `DELETE FROM exam_attempts
                 WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?`,
                [student.admission_no, subject, studentClass],
                (attemptDeleteErr) => {
                  if (attemptDeleteErr) {
                    db.run("ROLLBACK");
                    console.error("Submitted exam attempt cleanup failed:", attemptDeleteErr);
                    return res.status(500).json({
                      success: false,
                      code: "ATTEMPT_CLEANUP_FAILED",
                      message: "The result was saved, but examination progress cleanup failed.",
                      action: "Contact the administrator before attempting this subject again.",
                    });
                  }
                  db.run("COMMIT", (commitErr) => {
                    if (commitErr) {
                      db.run("ROLLBACK");
                      console.error("Exam result transaction commit failed:", commitErr);
                      return res.status(500).json({
                        success: false,
                        code: "RESULT_COMMIT_FAILED",
                        message: "The examination result could not be finalized.",
                        action: "Keep this page open and retry submission.",
                      });
                    }
                    delete req.session[timerKey];
                    delete req.session[durationKey];
                    db.run(`DELETE FROM active_sessions WHERE admission_no = ?`, [student.admission_no]);
                    res.json({ success: true, score: weightedScore });
                  });
                }
              );
            }
          );
        }
      );
    });
    } catch (err) {
    console.error(err);
    res.status(500).json({
      success: false,
      code: "SUBMISSION_PROCESS_FAILED",
      message: "The server could not process the submitted answers.",
      action: "Keep this page open and retry submission. If the problem continues, restore the Wi-Fi connection and inform the administrator.",
    });
    }
  }
});
// --- ADMIN CONTROL API ---

// 2. Check Student Finished Exams

app.get("/admin/live", requireSuperadminPage, (req, res) => {
  res.render("admin_live", { user: req.session.teacher });
});

app.get("/admin/student-status/:adm", requireSuperadmin, (req, res) => {
  const adm = req.params.adm;

  db.all(
    `SELECT subject, class FROM completed_exams WHERE admission_no = ?`,
    [adm],
    (err, rows) => {
      if (err) return res.status(500).json({ error: "DB Error" });
      res.json({
        finishedExams: rows.map((row) => row.subject),
        submissions: rows.map((row) => ({ subject: row.subject, class: row.class })),
      });
    }
  );
});

app.get("/admin/api/submitted-students", requireSuperadmin, (req, res) => {
  db.all(
    `SELECT completed_exams.admission_no,
            students.surname,
            students.class AS student_class,
            completed_exams.class AS exam_class,
            completed_exams.subject
     FROM completed_exams
     LEFT JOIN students ON students.admission_no = completed_exams.admission_no
     ORDER BY students.surname COLLATE NOCASE,
              completed_exams.admission_no COLLATE NOCASE,
              completed_exams.class,
              completed_exams.subject COLLATE NOCASE`,
    (err, rows) => {
      if (err) {
        console.error("Submitted student list load failed:", err);
        return res.status(500).json({ error: "Unable to load submitted student records." });
      }

      const studentsByAdmission = new Map();
      rows.forEach((row) => {
        if (!studentsByAdmission.has(row.admission_no)) {
          studentsByAdmission.set(row.admission_no, {
            admission_no: row.admission_no,
            surname: row.surname || "Student record unavailable",
            class: row.student_class || "—",
            finishedExams: [],
          });
        }
        studentsByAdmission.get(row.admission_no).finishedExams.push({
          subject: row.subject,
          class: row.exam_class || row.student_class || "—",
        });
      });
      res.json([...studentsByAdmission.values()]);
    }
  );
});

// 3. Reset Student (Delete Result & Completed Record)
app.post("/admin/reset-student", requireSuperadmin, async (req, res) => {
  const { admission_no, subject, class: examClass } = req.body;
  if (!admission_no || !subject || !subjectLevelForClass(examClass)) {
    return res.status(400).json({
      success: false,
      message: "Choose a student's submitted subject and its class before clearing the result.",
    });
  }

  try {
    await runDb("BEGIN IMMEDIATE");
    await runDb(
      `DELETE FROM completed_exams
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?`,
      [admission_no, subject, examClass]
    );
    await runDb(
      `DELETE FROM results
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?`,
      [admission_no, subject, examClass]
    );
    await runDb(
      `DELETE FROM exam_attempts
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?`,
      [admission_no, subject, examClass]
    );
    await runDb("COMMIT");
    res.json({ success: true });
  } catch (error) {
    try {
      await runDb("ROLLBACK");
    } catch (rollbackError) {
      console.error("Student submission reset rollback failed:", rollbackError);
    }
    console.error("Student submission reset failed:", error);
    res.status(500).json({
      success: false,
      message: "The student submission could not be cleared.",
    });
  }
});

//pinging API for live exam status

// The "Heartbeat" - Students call this while writing
app.post("/api/ping", (req, res) => {
  if (req.session.student) {
    const { admission_no, surname } = req.session.student;
    const { subject } = req.body;

    // UPSERT into active_sessions
    const now = Date.now();
    db.run(`INSERT INTO active_sessions (admission_no, surname, subject, lastSeen) VALUES (?, ?, ?, ?)
            ON CONFLICT(admission_no) DO UPDATE SET lastSeen = ?, subject = ?`,
            [admission_no, surname, subject || "Exam", now, now, subject || "Exam"]);
  }
  res.sendStatus(200);
});

// The Live Monitor Route (Updates your dashboard)
// live viewing of exam page for superadmin only
// --- LIVE MONITOR API ---
app.get("/admin/api/live-status", requireSuperadmin, (req, res) => {

  // We fetch students who have results but haven't been 'finalized'
  // or simply the latest entries in the results table to see progress.
  const query = `
        SELECT admission_no, surname, subject as current_subject, score as answered, total as total_questions
        FROM results
        WHERE timestamp > datetime('now', '-30 minutes')
        ORDER BY timestamp DESC
    `;

  db.all(query, [], (err, rows) => {
    if (err) {
      console.error("Live status query failed:", err);
      return res.status(500).json({ error: "Unable to load live student activity." });
    }
    res.json(rows);
  });
});

// --- EXCEL FOLDER SAVER ---
app.post("/admin/save-excel-to-folder", requireSuperadmin, async (req, res) => {

  const { term, class: studentClass, subject, data } = req.body;
  if (!["First_term", "Second_term", "Third_term"].includes(term) ||
      !Array.isArray(data)) {
    return res.status(400).json({
      success: false,
      message: "Choose a valid term and load the class results before exporting.",
    });
  }

  ensureSubjectForClass(studentClass, subject, async (subjectErr, isRegistered) => {
    if (subjectErr) {
      console.error("Report export subject validation failed:", subjectErr);
      return res.status(500).json({
        success: false,
        message: "The subject could not be verified.",
      });
    }
    if (!isRegistered) {
      return res.status(400).json({
        success: false,
        message: "Choose a subject registered for the selected class before exporting.",
      });
    }

    try {
    // 1. Build path: C:\...\aReport_card\First_term\JSS1
    const folderPath = path.join(__dirname, "aReport_card", term, studentClass);

    // 2. Create folder if it doesn't exist
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true });
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Results");

    // 3. Define the exact columns you wanted
    sheet.columns = [
      { header: "Admission_no", key: "admission_no", width: 20 },
      { header: "SURNAME", key: "surname", width: 25 },
      { header: "CA (40 MARKS)", key: "ca", width: 15 },
      { header: "MCQ (30 MARKS)", key: "mcq", width: 15 },
      { header: "THEORY (30 MARKS)", key: "theory", width: 15 },
      { header: "TOTAL (100)", key: "total", width: 15 },
    ];

    // 4. Add the students
    data.forEach((s, index) => {
      const rowNum = index + 2; // +2 because header is row 1
      sheet.addRow({
        admission_no: s.admission_no,
        surname: s.surname,
        ca: "",
        mcq: s.weighted_score || 0,
        theory: "",
        total: { formula: `SUM(C${rowNum}:E${rowNum})` },
      });
    });

    // 5. File name format: First_term_JSS1_Mathematics.xlsx
    const fileName = `${term}_${studentClass}_${subject.trim().replace(
      /\s+/g,
      "_"
    )}.xlsx`;
    const fullPath = path.join(folderPath, fileName);

    await workbook.xlsx.writeFile(fullPath);
    res.json({ success: true, message: "Saved to " + fullPath });
    } catch (error) {
      console.error("Excel Save Error:", error);
      res.status(500).json({ success: false, message: error.message });
    }
  });
});

app.get("/start-exam/:subject", (req, res) => {
  if (!req.session.student) return res.redirect("/");

  const subject = req.params.subject;
  const studentClass = req.session.student.class;
  const offeredSubjects = JSON.parse(req.session.student.subjects || "[]");
  if (!Array.isArray(offeredSubjects) || !offeredSubjects.some((name) => subjectNamesMatch(name, subject))) {
    return res.status(403).send("This subject is not offered to you.");
  }

  ensureSubjectForClass(studentClass, subject, (subjectErr, isRegistered) => {
    if (subjectErr) {
      console.error("Student exam subject validation failed:", subjectErr);
      return res.status(500).send("Unable to verify this examination subject.");
    }
    if (!isRegistered) return res.status(403).send("This subject is no longer registered for your class.");

    db.get(
      `SELECT is_active, paper_file FROM active_exams WHERE subject = ? COLLATE NOCASE AND class = ?`,
      [subject, studentClass],
      (activeErr, activeExam) => {
        if (activeErr) return res.status(500).send("Internal Server Error");
        if (!activeExam || activeExam.is_active !== 1) return res.status(403).send("This examination is not active.");
        db.get(
          `SELECT 1 FROM completed_exams
           WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?`,
          [req.session.student.admission_no, subject, studentClass],
          (completedErr, completed) => {
            if (completedErr) return res.status(500).send("Internal Server Error");
            if (completed) return res.status(409).send("This examination has already been submitted.");
            serveExam(activeExam.paper_file);
          }
        );
      }
    );
  });

  function serveExam(activeFileName) {
    let activePaper;
    try {
      activePaper = loadExamPaper(studentClass, subject, activeFileName);
    } catch (err) {
      console.error("Student exam paper load failed:", err);
      return res.status(500).send("The examination paper could not be loaded. Contact the administrator.");
    }

    const now = Date.now();
    const durationMs = activePaper.durationMinutes * 60 * 1000;
    const student = req.session.student;
    db.run(
      `INSERT OR IGNORE INTO exam_attempts
       (admission_no, class, subject, started_at, duration_ms, answers, flags, updated_at, paper_file)
       VALUES (?, ?, ?, ?, ?, '{}', '[]', ?, ?)`,
      [student.admission_no, studentClass, subject, now, durationMs, now, activePaper.fileName],
      (insertErr) => {
        if (insertErr) {
          console.error("Student exam attempt creation failed:", insertErr);
          return res.status(500).send("Unable to start or resume this examination.");
        }
        db.get(
          `SELECT started_at, duration_ms, answers, flags, current_index, updated_at, paper_file FROM exam_attempts
           WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE`,
          [student.admission_no, studentClass, subject],
          (attemptErr, attempt) => {
            if (attemptErr || !attempt) {
              console.error("Student exam attempt load failed:", attemptErr || "Attempt record missing.");
              return res.status(500).send("Unable to load your examination progress.");
            }

            const attemptFileName = attempt.paper_file || activePaper.fileName;
            let paper;
            try {
              paper = attemptFileName === activePaper.fileName
                ? activePaper
                : loadExamPaper(studentClass, subject, attemptFileName);
            } catch (paperErr) {
              console.error("Saved student attempt paper could not be loaded:", paperErr);
              return res.status(500).send("Your saved examination paper could not be loaded. Contact the administrator.");
            }

            const renderAttempt = () => {
              let savedAnswers;
              let savedFlags;
              try {
                savedAnswers = JSON.parse(attempt.answers || "{}");
                savedFlags = JSON.parse(attempt.flags || "[]");
              } catch (progressErr) {
                console.error("Student exam progress data is invalid:", progressErr);
                return res.status(500).send("Your saved examination progress could not be read. Contact the administrator.");
              }

              const timerKey = `start_${subject}_${studentClass}`;
              const durationKey = `duration_${subject}`;
              req.session[timerKey] = attempt.started_at;
              req.session[durationKey] = attempt.duration_ms;
              req.session[`paper_${subject}_${studentClass}`] = attemptFileName;
              req.session[`answers_${subject}_${studentClass}`] = savedAnswers;
              req.session[`flags_${subject}_${studentClass}`] = savedFlags;
              const timeLeftMs = Math.max(
                0,
                attempt.duration_ms - (Date.now() - attempt.started_at)
              );
              const safeQuestions = paper.examData.questions.map(({ text, options, image }) => ({
                text,
                options,
                image: image || "",
              }));

              res.render("exam", {
                student,
                timeLeft: timeLeftMs,
                savedAnswers,
                savedFlags,
                savedCurrentIndex: attempt.current_index,
                progressUpdatedAt: attempt.updated_at,
                exam: {
                  subject,
                  questions: safeQuestions,
                  duration: attempt.duration_ms / 60000,
                },
              });
            };

            if (attempt.paper_file) return renderAttempt();
            db.run(
              `UPDATE exam_attempts SET paper_file = ?
               WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE
                 AND (paper_file IS NULL OR paper_file = '')`,
              [attemptFileName, student.admission_no, studentClass, subject],
              (updateErr) => {
                if (updateErr) {
                  console.error("Student exam paper selection save failed:", updateErr);
                  return res.status(500).send("Unable to save the selected paper for this examination attempt.");
                }
                renderAttempt();
              }
            );
          }
        );
      }
    );
  }
});

app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({ success: false, message: "Invalid JSON request." });
  }
  if (err instanceof multer.MulterError || err.message === "Only JPG, PNG and WEBP images are allowed") {
    return res.status(400).json({ success: false, message: err.message });
  }
  console.error("Unhandled application error:", err);
  res.status(500).json({ success: false, message: "Internal server error." });
});

ensureStaffSchema()
  .then(() => ensureCompletedExamsSchema())
  .then(() => ensureSubjectSchema())
  .then(() => ensureExamPaperSelectionSchema())
  .then(() => {
    app.listen(serverPort, "0.0.0.0", () => {
      console.log(`🚀 CBT V2 LIVE on LAN port ${serverPort}`);
    });
  })
  .catch((err) => {
    console.error("Application database migration failed; server was not started:", err);
    db.close((closeErr) => {
      if (closeErr) console.error("Database close failed after migration error:", closeErr);
      process.exitCode = 1;
    });
  });
