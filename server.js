require('dotenv').config();
const express = require("express");
const path = require("path");
const session = require("express-session");
const fs = require("fs");
const crypto = require("crypto");
const multer = require("multer");
const XLSX = require("xlsx");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const {
  normalizeTraditionalQuestions,
  calculateMaximumMarks,
} = require("./lib/traditional-exam");
const {
  validateNewSetterConfiguration,
  remapShuffledOptions,
} = require("./lib/new-setter");
const {
  reportCardMarkSplit,
  reportCardColumnHeaders,
  REPORT_RESULTS_FOR_PAPER_QUERY,
} = require("./lib/report-card");
const {
  canAccessNewSetterDraft,
  getNewSetterDraftAccessScope,
} = require("./lib/new-setter-draft-access");
const { ensureExamAttemptIdentitySchema } = require("./lib/exam-attempt-identity");
const { createStaffAuthMiddleware } = require("./middleware/staff-auth");
const {
  createLoginRateLimiters,
  createSameOriginCsrfProtection,
} = require("./middleware/request-security");
const { getSessionDurations } = require("./config/session");
const { initializeBaseSchema } = require("./database/schema");
const { createDatabaseMigrations } = require("./database/migrations");
const { openDatabase } = require("./database/connection");
const { createSqliteTransactionManager } = require("./lib/sqlite-transaction-manager");
const { registerQuestionBankPaperRoutes } = require("./routes/question-bank-papers");
const { registerQuestionBankRoutes } = require("./routes/question-bank.routes");
const { registerAdminManagementRoutes } = require("./routes/admin-management");
const { registerStudentRoutes } = require("./routes/student.routes");
const { registerAdminMonitoringRoutes } = require("./routes/admin-monitoring");
const { registerAdminAuditRoutes } = require("./routes/admin-audit.routes");
const { registerExamStartRoutes } = require("./routes/exam-start.routes");
const { registerAdminResultsRoutes } = require("./routes/admin-results.routes");
const { registerNewSetterRoutes } = require("./routes/new-setter.routes");
const { registerPeriodicTestRoutes } = require("./routes/periodic-test.routes");
const { registerSetterDraftRoutes } = require("./routes/setter-drafts.routes");
const { registerExamManagementRoutes } = require("./routes/exam-management.routes");
const { registerStudentManagementRoutes } = require("./routes/student-management.routes");
const { createExamPaperService } = require("./services/exam-paper.service");
const {
  createScorecardSigning,
  scorecardSignaturesMatch,
  answerIndexForValue,
  scorecardAnswerRows,
  SCORECARD_HEADERS,
} = require("./lib/scorecard-signing");
const {
  normalizeBankQuestionRules,
  pickConstrainedQuestions,
} = require("./lib/bank-question-selection");
const {
  scorecardAnalyticsRows,
  scorecardDifferences,
} = require("./lib/scorecard-audit");
let activeSessions = {}; // This resets every time you restart the server

const bcrypt = require('bcrypt');

const app = express();
const serverPort = Number(process.env.PORT) || 3000;
const PROJECT_ROOT = __dirname;
const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");
const EXAM_IMAGES_DIR = path.join(PUBLIC_DIR, "exam_images");
const db = openDatabase();
const databaseTransactions = createSqliteTransactionManager(db);
databaseTransactions.runWithContext(() => initializeBaseSchema(db));
app.use((req, res, next) => databaseTransactions.runWithContext(next));

function runDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve(this);
    });
  });
}

async function logAttemptEvent(
  admissionNo,
  studentClass,
  subject,
  paperId,
  eventType,
  details = "",
  actor = null
) {
  try {
    await runDb(
      `INSERT INTO exam_attempt_events
       (admission_no, class, subject, paper_id, event_type, details, created_at,
        actor_role, actor_id, actor_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        admissionNo,
        studentClass,
        subject,
        paperId || null,
        eventType,
        String(details).slice(0, 1000),
        new Date().toISOString(),
        actor?.role || null,
        actor?.id || null,
        actor?.full_name || actor?.surname || null,
      ]
    );
  } catch (error) {
    console.error("Attempt event audit failed:", error);
  }
}

function allDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

function getDb(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

const { signScorecard, signScorecardAnalytics } = createScorecardSigning({
  getDb,
  runDb,
});

async function resolveActiveStudentExamPaperId(student, subject) {
  const activeExam = await getDb(
    `SELECT paper_id FROM active_exams
     WHERE class = ? AND subject = ? COLLATE NOCASE AND is_active = 1`,
    [student.class, subject]
  );
  if (!activeExam?.paper_id) return null;

  const attempt = await getDb(
    `SELECT 1 FROM exam_attempts
     WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE
       AND paper_id = ?`,
    [student.admission_no, student.class, subject, activeExam.paper_id]
  );
  return attempt ? activeExam.paper_id : null;
}

const LIVE_SESSION_TIMEOUT_MS = 60 * 1000;
const STUDENT_RESCUE_WINDOW_MS = 24 * 60 * 60 * 1000;
const examPapers = new Map();
const { deleteExamPaperRecord } = createExamPaperService({
  runDb,
  getDb,
  examPapers,
});
const EXAM_TERMS = new Map([
  ["first term", "First_term"],
  ["first_term", "First_term"],
  ["second term", "Second_term"],
  ["second_term", "Second_term"],
  ["third term", "Third_term"],
  ["third_term", "Third_term"],
]);
const ACADEMIC_SESSION_START_YEAR = 2025;
const examFinalizations = new Map();

function finalizeExamAttempt(admissionNo, studentClass, subject, paperId, options = {}) {
  if (!paperId) return Promise.reject(new Error("Cannot finalize an attempt without its paper ID."));
  const key = `${admissionNo}\u0000${studentClass}\u0000${subject.toLocaleLowerCase()}\u0000${paperId}`;
  if (examFinalizations.has(key)) return examFinalizations.get(key);

  const submissionMode = options.submissionMode === "manual" ? "manual" : "automatic";
  const finalization = finalizeExamAttemptOnce(
    admissionNo,
    studentClass,
    subject,
    paperId,
    submissionMode
  )
    .finally(() => examFinalizations.delete(key));
  examFinalizations.set(key, finalization);
  return finalization;
}

async function finalizeExamAttemptOnce(admissionNo, studentClass, subject, paperId, submissionMode) {
  await runDb("BEGIN IMMEDIATE");
  try {
    const attempt = await getDb(
      `SELECT answers, paper_snapshot, paper_filename, paper_term, paper_id,
              started_at, duration_ms FROM exam_attempts
       WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
      [admissionNo, studentClass, subject, paperId]
    );
    if (!attempt) {
      await runDb("COMMIT");
      return null;
    }

    const existingCompletion = await getDb(
      `SELECT 1 FROM completed_exams
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
         AND paper_id = ?`,
      [admissionNo, subject, studentClass, attempt.paper_id]
    );
    if (existingCompletion) {
      await runDb(
        `DELETE FROM exam_attempts
         WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
        [admissionNo, studentClass, subject, paperId]
      );
      await runDb(
        `UPDATE active_sessions SET status = 'completed', lastSeen = ?
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE`,
        [Date.now(), admissionNo, subject]
      );
      await runDb("COMMIT");
      return { alreadyCompleted: true };
    }

    const hasPaperSnapshot = Boolean(attempt.paper_snapshot && attempt.paper_filename);
    let paperQuestions;
    let paperFilename = attempt.paper_filename || "";
    let paperTerm = attempt.paper_term || "";
    if (attempt.paper_snapshot) {
      try {
        const snapshot = JSON.parse(attempt.paper_snapshot);
        if (Array.isArray(snapshot.questions) && snapshot.questions.length) {
          paperQuestions = snapshot.questions;
        } else {
          throw new Error("The stored exam paper snapshot has no questions.");
        }
      } catch (error) {
        throw new Error(`The exam paper snapshot for ${admissionNo} ${subject} is invalid: ${error.message}`);
      }
    } else {
      const fallbackPaper = loadExamPaper(studentClass, subject, null, paperId);
      paperQuestions = fallbackPaper.examData.questions;
    }
    if (hasPaperSnapshot && !paperTerm) {
      paperTerm = examTermFromFilename(paperFilename);
    }

    let savedAnswers;
    try {
      savedAnswers = JSON.parse(attempt.answers || "{}");
    } catch (error) {
      throw new Error(`Saved answers for ${admissionNo} ${subject} are invalid JSON: ${error.message}`);
    }
    if (!savedAnswers || typeof savedAnswers !== "object" || Array.isArray(savedAnswers)) {
      throw new Error(`Saved answers for ${admissionNo} ${subject} are not an answer map.`);
    }

    let rawScore = 0;
    paperQuestions.forEach((question, index) => {
      const selectedIndex = answerIndexForValue(savedAnswers[index]);
      if (selectedIndex !== null &&
          selectedIndex >= 0 &&
          selectedIndex < question.options.length &&
          selectedIndex === Number(question.correct)) {
        rawScore += Number(question.marks || 1);
      }
    });
    rawScore = Math.round(rawScore * 100) / 100;
    const maximumMarks = calculateMaximumMarks(paperQuestions);
    const weightedScore = rawScore;
    const student = await getDb(
      `SELECT * FROM students WHERE admission_no = ?`,
      [admissionNo]
    );
    const session = await getDb(
      `SELECT surname FROM active_sessions WHERE admission_no = ?`,
      [admissionNo]
    );

    await runDb(
      `INSERT OR IGNORE INTO completed_exams (admission_no, subject, class, paper_id)
       VALUES (?, ?, ?, ?)`,
      [admissionNo, subject, studentClass, attempt.paper_id]
    );
    const completion = await getDb(
      `SELECT 1 FROM completed_exams
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
         AND paper_id = ?`,
      [admissionNo, subject, studentClass, attempt.paper_id]
    );
    if (!completion) throw new Error("The completion record could not be verified.");

    const existingResult = await getDb(
      `SELECT id FROM results
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
         AND (? IS NULL AND paper_id IS NULL OR paper_id = ?)`,
      [admissionNo, subject, studentClass, attempt.paper_id, attempt.paper_id]
    );
    const studentName = [
      student?.surname,
      student?.m_name,
      student?.l_name,
    ].filter(Boolean).join(" ") || student?.name || session?.surname || "Student";
    const answerRows = scorecardAnswerRows(paperQuestions, savedAnswers);
    const answerDetails = hasPaperSnapshot ? JSON.stringify({
      version: 1,
      answers: answerRows,
      rawScore,
      totalQuestions: paperQuestions.length,
      maximumMarks,
      weightedScore,
      paperFilename,
      paperTerm,
    }) : null;

    let resultId = existingResult?.id;
    if (!resultId) {
      const insertedResult = await runDb(
        `INSERT INTO results
         (admission_no, surname, class, subject, score, total, weighted_score,
          student_name, answer_details, paper_term, paper_id, paper_filename, integrity_signature)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          admissionNo,
          student?.surname || session?.surname || "Student",
          studentClass,
          subject,
          rawScore,
          maximumMarks,
          weightedScore,
          studentName,
          answerDetails,
          paperTerm,
          attempt.paper_id,
          paperFilename,
        ]
      );
      resultId = insertedResult.lastID;
    } else {
      await runDb(
        `UPDATE results
         SET surname = ?, score = ?, total = ?, weighted_score = ?, student_name = ?,
             answer_details = ?, paper_term = ?, paper_id = ?, paper_filename = ?,
             integrity_signature = NULL
         WHERE id = ?`,
        [
          student?.surname || session?.surname || "Student",
          rawScore,
          maximumMarks,
          weightedScore,
          studentName,
          answerDetails,
          paperTerm,
          attempt.paper_id,
          paperFilename,
          resultId,
        ]
      );
    }

    const resultRecord = await getDb(
      `SELECT timestamp FROM results WHERE id = ?`,
      [resultId]
    );
    if (!resultRecord?.timestamp) throw new Error("The saved result timestamp could not be loaded.");
    const signatureMetadata = {
      resultId,
      admissionNo,
      studentName,
      studentClass,
      term: paperTerm,
      subject,
      paperFilename,
      submittedAt: resultRecord.timestamp,
      rawScore,
      totalQuestions: paperQuestions.length,
      maximumMarks,
      weightedScore,
    };
    const integritySignature = hasPaperSnapshot
      ? await signScorecard(signatureMetadata, answerRows)
      : null;
    await runDb(
      `UPDATE results SET integrity_signature = ? WHERE id = ?`,
      [integritySignature, resultId]
    );

    const finalizedAt = new Date().toISOString();
    if (submissionMode === "automatic" &&
        Date.now() >= attempt.started_at + attempt.duration_ms) {
      const expiryAt = new Date(attempt.started_at + attempt.duration_ms).toISOString();
      await runDb(
        `INSERT INTO exam_attempt_events
         (admission_no, class, subject, paper_id, event_type, details, created_at, actor_role, actor_name)
         VALUES (?, ?, ?, ?, 'exam_expired', ?, ?, 'system', 'System')`,
        [
          admissionNo,
          studentClass,
          subject,
          paperId,
          `deadline=${expiryAt}; detected_at=${finalizedAt}`,
          expiryAt,
        ]
      );
    }
    await runDb(
      `INSERT INTO exam_attempt_events
       (admission_no, class, subject, paper_id, event_type, details, created_at, actor_role, actor_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        admissionNo,
        studentClass,
        subject,
        paperId,
        `${submissionMode}_submission`,
        "finalized",
        finalizedAt,
        submissionMode === "automatic" ? "system" : "student",
        submissionMode === "automatic" ? "System" : student?.surname || "Student",
      ]
    );
    await runDb(
      `DELETE FROM exam_attempts
       WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
      [admissionNo, studentClass, subject, paperId]
    );
    await runDb(
      `UPDATE active_sessions SET status = 'completed', lastSeen = ?
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE`,
      [Date.now(), admissionNo, subject]
    );
    await runDb("COMMIT");
    return { score: weightedScore };
  } catch (error) {
    try {
      await runDb("ROLLBACK");
    } catch (rollbackError) {
      console.error("Expired examination finalization rollback failed:", rollbackError);
    }
    throw error;
  }
}

async function finalizeExpiredExamAttempts() {
  const expiredAttempts = await allDb(
    `SELECT admission_no, class, subject, paper_id FROM exam_attempts
     WHERE paper_id IS NOT NULL AND started_at + duration_ms <= ?`,
    [Date.now()]
  );
  for (const attempt of expiredAttempts) {
    try {
      await finalizeExamAttempt(
        attempt.admission_no,
        attempt.class,
        attempt.subject,
        attempt.paper_id
      );
    } catch (error) {
      console.error(
        `Automatic examination finalization failed for ${attempt.admission_no} ${attempt.subject}:`,
        error
      );
    }
  }
}

async function recordStaleExamConnections() {
  const detectedAt = Date.now();
  const staleBefore = detectedAt - LIVE_SESSION_TIMEOUT_MS;
  const disconnectedAttempts = await allDb(
    `SELECT s.admission_no, s.class, s.subject, s.lastSeen, a.paper_id
     FROM active_sessions AS s
     INNER JOIN exam_attempts AS a
       ON a.admission_no = s.admission_no
      AND a.class = s.class
      AND a.subject = s.subject COLLATE NOCASE
     WHERE s.status = 'active' AND s.lastSeen < ?`,
    [staleBefore]
  );
  for (const attempt of disconnectedAttempts) {
    const update = await runDb(
      `UPDATE active_sessions SET status = 'disconnected'
       WHERE admission_no = ? AND status = 'active' AND lastSeen = ?`,
      [attempt.admission_no, attempt.lastSeen]
    );
    if (!update.changes) continue;
    await logAttemptEvent(
      attempt.admission_no,
      attempt.class,
      attempt.subject,
      attempt.paper_id,
      "connection_interrupted",
      `heartbeat timeout; last_seen=${new Date(Number(attempt.lastSeen)).toISOString()}; detected_at=${new Date(detectedAt).toISOString()}`,
      { role: "system", full_name: "System" }
    );
  }
}

const VALID_CLASSES = new Set(["JSS1", "JSS2", "JSS3", "SSS1", "SSS2", "SSS3"]);

function subjectLevelForClass(studentClass) {
  if (!VALID_CLASSES.has(studentClass)) return null;
  return studentClass.startsWith("JSS") ? "JSS" : "SSS";
}

const {
  ensureStaffSchema,
  ensureSubjectSchema,
  ensureCompletedExamsSchema,
  ensureActiveSessionsSchema,
  ensureAssessmentEvidenceSchema,
  ensureExamPapersSchema,
  ensureTermAwareExamSchema,
  ensureStudentLifecycleSchema,
} = createDatabaseMigrations({
  allDb,
  getDb,
  runDb,
  subjectLevelForClass,
  getCurrentAcademicSession,
  ACADEMIC_SESSION_START_YEAR,
  examTermFromFilename,
  saveExamPaper,
  examPapers,
  examPaperKey,
});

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
  const examsDir = path.join(__dirname, "data", "exams");
  return fs.readdirSync(examsDir).find((fileName) => {
    if (path.extname(fileName).toLocaleLowerCase() !== ".json") return false;
    const parts = path.basename(fileName).replace(/\.json$/i, "").split("_");
    const classIndex = parts.findIndex((part) => part.toLocaleUpperCase() === studentClass.toLocaleUpperCase());
    if (classIndex < 0) return false;
    return subjectNamesMatch(parts.slice(classIndex + 1).join(" "), subject);
  });
}

function getCurrentAcademicSession() {
  const year = new Date().getFullYear();
  return `${year}/${year + 1}`;
}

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

function normalizeAcademicSession(value) {
  const academicSession = typeof value === "string" ? value.trim() : "";
  if (!getAcademicSessions().includes(academicSession)) {
    throw new Error("Choose a valid academic session.");
  }
  return academicSession;
}

function examPaperKey(term, studentClass, subject, academicSession = getCurrentAcademicSession()) {
  return `${academicSession}\u0000${term}\u0000${studentClass}\u0000${subject.toLocaleLowerCase()}`;
}

function findCachedExamPaper(studentClass, subject, term, paperId) {
  if (paperId) {
    for (const paper of examPapers.values()) {
      if (paper.paperId === paperId) return paper;
    }
    return null;
  }
  if (term) {
    const normalizedTerm = EXAM_TERMS.get(String(term).trim().toLocaleLowerCase()) ||
      String(term).trim();
    return examPapers.get(examPaperKey(normalizedTerm, studentClass, subject)) || null;
  }
  for (const paper of examPapers.values()) {
    if (paper.class === studentClass && subjectNamesMatch(paper.subject, subject)) return paper;
  }
  return null;
}

function loadExamPaper(studentClass, subject, term, paperId) {
  const cachedPaper = findCachedExamPaper(studentClass, subject, term, paperId);
  if (cachedPaper) {
    return {
      fileName: cachedPaper.sourceFilename || `${cachedPaper.term}_${cachedPaper.class}_${cachedPaper.subject}.json`,
      examData: {
        paperId: cachedPaper.paperId,
        term: cachedPaper.term,
        class: cachedPaper.class,
        subject: cachedPaper.subject,
        duration: cachedPaper.durationMinutes,
        questions: cachedPaper.questions,
      },
      durationMinutes: cachedPaper.durationMinutes,
    };
  }

  const fileName = findExamFileName(studentClass, subject);
  if (!fileName) throw new Error(`Exam file not found for ${subject} in ${studentClass}.`);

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

function examTermFromFilename(fileName) {
  const basename = path.basename(fileName, path.extname(fileName));
  const parts = basename.split("_");
  const classIndex = parts.findIndex((part) => /^([JS]SS)[1-3]$/i.test(part));
  if (classIndex < 1) return "";
  const prefix = parts.slice(0, classIndex).join(" ").replace(/_/g, " ").trim().toLocaleLowerCase();
  return EXAM_TERMS.get(prefix.replace(/\s+/g, " ")) || "";
}

function createPaperSnapshot(paper) {
  return JSON.stringify({
    questions: paper.examData.questions.map((question) => ({
      questionId: question.questionId || crypto.randomUUID(),
      text: String(question.text || ""),
      options: Array.isArray(question.options) ? question.options.map(String) : [],
      correct: Number(question.correct),
      marks: Number(question.marks || 1),
      image: question.image || "",
    })),
  });
}

function normalizeExamQuestions(questions, existingQuestions = []) {
  return normalizeTraditionalQuestions(questions, existingQuestions);
}

function secureShuffle(items) {
  const shuffled = items.slice();
  for (let index = shuffled.length - 1; index > 0; index--) {
    const random = crypto.randomBytes(4).readUInt32BE(0);
    const swapIndex = random % (index + 1);
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

async function generateBankAttemptPaper(paperId, student, subject) {
  const rule = await getDb(
    `SELECT * FROM exam_question_rules WHERE paper_id = ? ORDER BY id DESC LIMIT 1`,
    [paperId]
  );
  if (!rule) return null;

  let eligible;
  if (rule.bank_id) {
    const questions = await allDb(
      `SELECT q.*, o.option_order, o.option_text, o.is_correct
       FROM questions q
       LEFT JOIN question_options o ON o.question_id = q.id
       WHERE q.bank_id = ? AND q.status = 'approved'
       ORDER BY q.id, o.option_order`,
      [rule.bank_id]
    );
    const grouped = new Map();
    questions.forEach((row) => {
      if (!grouped.has(row.id)) grouped.set(row.id, { question: row, options: [], image: "" });
      if (row.option_order !== null) {
        grouped.get(row.id).options[row.option_order] = row.option_text;
        if (row.is_correct) grouped.get(row.id).correct = row.option_order;
      }
    });
    eligible = [...grouped.values()].map((item) => ({
      questionId: crypto.randomUUID(),
      text: item.question.question_text,
      options: item.options,
      correct: item.correct,
      marks: Number(item.question.marks || 1),
      image: "",
      topic: item.question.topic || "",
      difficulty: item.question.difficulty || "Medium",
      status: item.question.status,
    }));
    let topicQuotas;
    let difficultyRules;
    try {
      topicQuotas = JSON.parse(rule.topic_quotas || "{}");
      difficultyRules = JSON.parse(rule.difficulty_rules || "{}");
    } catch (error) {
      throw new Error(`The saved question-bank rules are invalid JSON: ${error.message}`);
    }
    eligible = pickConstrainedQuestions(
      eligible,
      Number(rule.question_count),
      topicQuotas,
      difficultyRules,
      rule.shuffle_questions ? secureShuffle : (items) => items
    );
  } else {
    const paper = await getDb(
      `SELECT questions_json FROM exam_papers WHERE paper_id = ?`,
      [paperId]
    );
    if (!paper) throw new Error("The published paper could not be loaded.");
    let paperQuestions;
    try {
      paperQuestions = JSON.parse(paper.questions_json);
    } catch (_) {
      throw new Error("The published paper contains invalid question JSON.");
    }
    eligible = paperQuestions.map((question) => ({
      questionId: question.questionId || crypto.randomUUID(),
      text: String(question.text || ""),
      options: Array.isArray(question.options) ? question.options.map(String) : [],
      correct: Number(question.correct),
      marks: Number(question.marks || 1),
      image: question.image || "",
    }));
  }

  eligible = eligible.filter((item) =>
    item.options.length === 4 &&
    item.options.every((option) => typeof option === "string" && option.trim()) &&
    Number.isSafeInteger(item.correct) &&
    item.correct >= 0 &&
    item.correct <= 3
  );
  if (eligible.length < rule.question_count) {
    throw new Error(`The paper has ${eligible.length} eligible questions but ${rule.question_count} are required.`);
  }
  if (!rule.bank_id) {
    eligible = rule.shuffle_questions
      ? secureShuffle(eligible).slice(0, rule.question_count)
      : eligible.slice(0, rule.question_count);
  }
  const variant = eligible.map((item) => {
    let options = item.options.slice();
    let correct = item.correct;
    if (rule.shuffle_options) {
      const indexes = [0, 1, 2, 3];
      const shuffledIndexes = secureShuffle(indexes);
      const remapped = remapShuffledOptions(options, correct, shuffledIndexes);
      options = remapped.options;
      correct = remapped.correct;
    }
    return {
      questionId: crypto.randomUUID(),
      text: item.text,
      options,
      correct,
      marks: Number(item.marks || 1),
      image: item.image || "",
    };
  });
  for (let position = 0; position < variant.length; position++) {
    await runDb(
      `INSERT OR IGNORE INTO exam_attempt_questions
       (admission_no, class, subject, paper_id, position, snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [student.admission_no, student.class, subject, paperId, position, JSON.stringify(variant[position])]
    );
  }
  return { questions: variant };
}

async function saveExamPaper({
  paperId,
  academicSession,
  term,
  studentClass,
  subject,
  duration,
  questions,
  maximumMarks,
  detachFromBank = false,
  lifecycleStatus = "approved",
  approvedBy = null,
}) {
  const normalizedAcademicSession = normalizeAcademicSession(academicSession || getCurrentAcademicSession());
  const normalizedTerm = EXAM_TERMS.get(String(term).trim().toLocaleLowerCase());
  if (!normalizedTerm) throw new Error("Choose First Term, Second Term, or Third Term.");
  if (!subjectLevelForClass(studentClass) || !subjectNameIsValid(subject)) {
    throw new Error("Choose a valid class and subject.");
  }
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 300) {
    throw new Error("Exam duration must be a whole number between 1 and 300 minutes.");
  }
  if (!Array.isArray(questions) || !questions.length || questions.length > 500) {
    throw new Error("An exam must contain between 1 and 500 questions.");
  }
  if (!["submitted_for_review", "approved"].includes(lifecycleStatus)) {
    throw new Error("The requested examination review status is not valid.");
  }

  await runDb("BEGIN IMMEDIATE");
  let paperUniqueId;
  let normalizedQuestions;
  const sourceFilename = `${normalizedAcademicSession.replace("/", "-")}_${normalizedTerm}_${studentClass}_${subject.trim().replace(/\s+/g, "_")}.json`;
  try {
    const existing = paperId
      ? await getDb(
          `SELECT paper_id, questions_json FROM exam_papers WHERE paper_id = ?`,
          [paperId]
        )
      : await getDb(
          `SELECT paper_id, questions_json FROM exam_papers
           WHERE academic_session = ? AND term = ? AND class = ? AND subject = ? COLLATE NOCASE`,
          [normalizedAcademicSession, normalizedTerm, studentClass, subject.trim()]
        );
    if (paperId && !existing) {
      throw new Error("The paper being edited no longer exists. Reload the Exam Library.");
    }
    if (existing) {
      const activeExam = await getDb(
        `SELECT 1 FROM active_exams WHERE paper_id = ? AND is_active = 1 LIMIT 1`,
        [existing.paper_id]
      );
      if (activeExam) {
        throw Object.assign(new Error("Turn off this exam before editing its questions."), { status: 409 });
      }
      const unfinishedAttempt = await getDb(
        `SELECT 1 FROM exam_attempts WHERE paper_id = ? LIMIT 1`,
        [existing.paper_id]
      );
      if (unfinishedAttempt) {
        throw Object.assign(
          new Error("A student has an unfinished attempt. Wait for it to finish before editing this exam."),
          { status: 409 }
        );
      }
      const conflictingPaper = await getDb(
        `SELECT paper_id FROM exam_papers
         WHERE academic_session = ? AND term = ? AND class = ? AND subject = ? COLLATE NOCASE
           AND paper_id != ?`,
        [normalizedAcademicSession, normalizedTerm, studentClass, subject.trim(), existing.paper_id]
      );
      if (conflictingPaper) {
        throw new Error("A paper already exists for this session, term, class, and subject.");
      }
    }
    const existingQuestions = existing ? JSON.parse(existing.questions_json) : [];
    normalizedQuestions = normalizeExamQuestions(questions, existingQuestions);
    const calculatedMaximum = calculateMaximumMarks(normalizedQuestions);
    if (maximumMarks !== undefined && Number(maximumMarks) !== calculatedMaximum) {
      throw new Error(`Configured maximum marks (${maximumMarks}) does not match the calculated maximum (${calculatedMaximum}).`);
    }
    paperUniqueId = existing?.paper_id || crypto.randomUUID();
    const otherPapers = await allDb(
      `SELECT questions_json FROM exam_papers WHERE paper_id != ?`,
      [paperUniqueId]
    );
    const questionIdsInOtherPapers = new Set();
    for (const otherPaper of otherPapers) {
      const otherQuestions = JSON.parse(otherPaper.questions_json);
      if (Array.isArray(otherQuestions)) {
        otherQuestions.forEach((question) => {
          if (question.questionId) questionIdsInOtherPapers.add(question.questionId);
        });
      }
    }
    const duplicateQuestionId = normalizedQuestions.find((question) =>
      questionIdsInOtherPapers.has(question.questionId)
    );
    if (duplicateQuestionId) {
      throw new Error("A question ID is already used by another paper. Download a fresh JSON template to create unique question IDs.");
    }
    if (paperId) {
      await runDb(
        `UPDATE exam_papers
         SET academic_session = ?, term = ?, class = ?, subject = ?,
             duration_minutes = ?, questions_json = ?, source_filename = ?,
             lifecycle_status = ?, approved_at = CASE WHEN ? = 'approved' THEN ? ELSE NULL END,
             approved_by = CASE WHEN ? = 'approved' THEN ? ELSE NULL END,
             updated_at = CURRENT_TIMESTAMP
         WHERE paper_id = ?`,
        [
          normalizedAcademicSession,
          normalizedTerm,
          studentClass,
          subject.trim(),
          duration,
          JSON.stringify(normalizedQuestions),
          sourceFilename,
          lifecycleStatus,
          lifecycleStatus,
          lifecycleStatus === "approved" ? new Date().toISOString() : null,
          lifecycleStatus,
          approvedBy,
          paperId,
        ]
      );
    } else {
      await runDb(
        `INSERT INTO exam_papers
         (paper_id, academic_session, term, class, subject, duration_minutes, questions_json, source_filename,
          lifecycle_status, approved_at, approved_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT(academic_session, term, class, subject) DO UPDATE SET
           duration_minutes = excluded.duration_minutes,
           questions_json = excluded.questions_json,
           source_filename = excluded.source_filename,
           lifecycle_status = excluded.lifecycle_status,
           approved_at = excluded.approved_at,
           approved_by = excluded.approved_by,
           updated_at = CURRENT_TIMESTAMP`,
        [
          paperUniqueId,
          normalizedAcademicSession,
          normalizedTerm,
          studentClass,
          subject.trim(),
          duration,
          JSON.stringify(normalizedQuestions),
          sourceFilename,
          lifecycleStatus,
          lifecycleStatus === "approved" ? new Date().toISOString() : null,
          approvedBy,
        ]
      );
    }
    if (existing) {
      if (detachFromBank) {
        await runDb(`DELETE FROM exam_paper_questions WHERE paper_id = ?`, [paperUniqueId]);
      }
      await runDb(
        `UPDATE exam_question_rules
         SET question_count = CASE WHEN question_count > ? THEN ? ELSE question_count END,
             bank_id = CASE WHEN ? = 1 THEN NULL ELSE bank_id END
         WHERE paper_id = ?`,
        [
          normalizedQuestions.length,
          normalizedQuestions.length,
          detachFromBank ? 1 : 0,
          paperUniqueId,
        ]
      );
    }
    await runDb("COMMIT");
  } catch (error) {
    try {
      await runDb("ROLLBACK");
    } catch (rollbackError) {
      console.error("Exam paper save rollback failed:", rollbackError);
    }
    throw error;
  }

  const paper = {
    paperId: paperUniqueId,
    academicSession: normalizedAcademicSession,
    term: normalizedTerm,
    class: studentClass,
    subject: subject.trim(),
    durationMinutes: duration,
    questions: normalizedQuestions,
    sourceFilename,
  };
  for (const [key, cachedPaper] of examPapers) {
    if (cachedPaper.paperId === paperUniqueId) examPapers.delete(key);
  }
  examPapers.set(examPaperKey(normalizedTerm, studentClass, subject, normalizedAcademicSession), paper);
  return paper;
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
[
  path.join(PROJECT_ROOT, "data", "exams"),
  EXAM_IMAGES_DIR,
].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// --- 2. CONFIG ---
app.set("view engine", "ejs");
app.use(express.static(PUBLIC_DIR));
app.use(
  "/vendor/mathjs",
  express.static(path.join(__dirname, "node_modules", "mathjs", "lib", "browser"), {
    index: false,
    fallthrough: false,
  })
);
app.use(
  "/vendor/xlsx",
  express.static(path.join(__dirname, "node_modules", "xlsx", "dist"), {
    index: false,
    fallthrough: false,
  })
);
app.use(
  "/vendor/jszip",
  express.static(path.join(__dirname, "node_modules", "jszip", "dist"), {
    index: false,
    fallthrough: false,
  })
);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb", parameterLimit: 1000 }));
const {
  superadminSessionMaxAge: SUPERADMIN_SESSION_MAX_AGE,
  staffIdleTimeout: STAFF_IDLE_TIMEOUT,
} = getSessionDurations();
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 12 * 60 * 60 * 1000,
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
    },
  })
);
app.use(createSameOriginCsrfProtection());
const { studentLoginLimiter, staffLoginLimiter } = createLoginRateLimiters();

const {
  setStaffSessionUser,
  requireStaff,
  requireStaffPage,
  requireSuperadmin,
  requireSuperadminPage,
} = createStaffAuthMiddleware({
  db,
  superadminSessionMaxAge: SUPERADMIN_SESSION_MAX_AGE,
  staffIdleTimeout: STAFF_IDLE_TIMEOUT,
});

const upload = multer({
  storage: multer.diskStorage({
    destination: EXAM_IMAGES_DIR,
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

const jsonImportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();
    if (![".json", ".zip"].includes(extension)) {
      return cb(new Error("Choose a .json or .zip file."));
    }
    cb(null, true);
  },
});

const excelImportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();
    if (![".xlsx", ".zip"].includes(extension)) {
      return cb(new Error("Choose an .xlsx workbook or a ZIP containing it and images."));
    }
    cb(null, true);
  },
});

const scorecardUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// --- 3. TEACHER/ADMIN ROUTES ---
app.get("/teacher", (req, res) => res.render("teacher_login", { error: null }));

app.post("/teacher-login", staffLoginLimiter, (req, res) => {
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

registerNewSetterRoutes({
  app, db, allDb, getDb, runDb, requireStaff, requireStaffPage,
  jsonImportUpload, excelImportUpload, fs, path, crypto, XLSX, ExcelJS, JSZip,
  getAcademicSessions, getCurrentAcademicSession, normalizeAcademicSession,
  subjectLevelForClass, subjectNameIsValid, subjectNamesMatch,
  normalizeTraditionalQuestions, calculateMaximumMarks,
  validateNewSetterConfiguration, remapShuffledOptions,
  canAccessNewSetterDraft, getNewSetterDraftAccessScope,
  persistExamPaperWithSubjectCheck, projectRoot: PROJECT_ROOT,
});
registerSetterDraftRoutes({
  app, db, allDb, getDb, runDb, requireStaff, canAccessNewSetterDraft,
  getNewSetterDraftAccessScope, subjectLevelForClass, subjectNameIsValid,
  subjectNamesMatch,
});

registerQuestionBankRoutes({ app, requireStaff, requireSuperadmin, allDb, getDb, runDb });
registerQuestionBankPaperRoutes({
  app,
  requireStaff,
  allDb,
  getDb,
  persistExamPaperWithSubjectCheck,
  deleteExamPaperRecord,
  projectRoot: PROJECT_ROOT,
});
registerStudentManagementRoutes({
  app, db, allDb, getDb, runDb, requireStaff, requireStaffPage,
  requireSuperadmin, requireSuperadminPage, subjectLevelForClass,
});
registerAdminManagementRoutes({
  app, db, requireStaff, requireStaffPage, requireSuperadmin, requireSuperadminPage,
  getDb, allDb, runDb, logStaffActivity, setStaffSessionUser,
  subjectNameIsValid, subjectLevelForClass, subjectNamesMatch, bcrypt,
  getAcademicSessions, getCurrentAcademicSession,
});

registerExamManagementRoutes({
  app, db, allDb, getDb, runDb, requireSuperadmin, requireSuperadminPage,
  requireStaff, crypto, upload, getAcademicSessions, getCurrentAcademicSession,
  normalizeAcademicSession, subjectLevelForClass, subjectNameIsValid,
  subjectNamesMatch, calculateMaximumMarks, normalizeBankQuestionRules,
  pickConstrainedQuestions, persistExamPaperWithSubjectCheck,
  deleteExamPaperRecord, examPapers, secureShuffle, EXAM_TERMS,
});

async function persistExamPaperWithSubjectCheck(details) {
  return new Promise((resolve, reject) => {
    ensureSubjectForClass(details.studentClass, details.subject, async (error, isRegistered) => {
      if (error) {
        console.error("Exam paper subject validation failed:", error);
        return reject(Object.assign(new Error("The subject could not be verified."), { status: 500 }));
      }
      if (!isRegistered) {
        return reject(Object.assign(
          new Error("That subject is not registered for the selected class level. Add it on the Subjects page first."),
          { status: 400 }
        ));
      }
      try {
        resolve(await saveExamPaper(details));
      } catch (saveError) {
        reject(Object.assign(saveError, { status: saveError.status || 400 }));
      }
    });
  });
}

app.post("/admin/upload-image", requireSuperadmin, upload.single("exam_image"), (req, res) => {
  if (req.file) res.json({ imageUrl: req.file.filename });
  else res.status(400).json({ error: "Upload failed" });
});

app.post("/setter/new/api/upload-image", requireStaff, upload.single("exam_image"), (req, res) => {
  if (req.file) {
    return res.json({ success: true, imageUrl: req.file.filename });
  }
  return res.status(400).json({ success: false, message: "Upload failed." });
});

registerAdminResultsRoutes({
  app, requireSuperadmin, normalizeAcademicSession, subjectLevelForClass,
  subjectNameIsValid, subjectNamesMatch, getAcademicSessions, getDb, allDb,
  calculateMaximumMarks, reportCardMarkSplit, reportCardColumnHeaders,
  REPORT_RESULTS_FOR_PAPER_QUERY, SCORECARD_HEADERS, signScorecard,
  signScorecardAnalytics, scorecardSignaturesMatch, scorecardAnalyticsRows,
  scorecardDifferences, scorecardUpload, ExcelJS, path,
});

registerPeriodicTestRoutes({
  app,
  allDb,
  getDb,
  runDb,
  db,
  requireSuperadmin,
  subjectNamesMatch,
  subjectLevelForClass,
  getAcademicSessions,
  getCurrentAcademicSession,
  createPaperSnapshot,
  secureShuffle,
  remapShuffledOptions,
  logAttemptEvent,
  finalizeExamAttempt,
});

app.get("/teacher-logout", (req, res) => {
  req.session.destroy(() => res.redirect("/teacher"));
});

// --- 5. STUDENT ENGINE ---
registerStudentRoutes({ app, db, allDb, getDb, runDb, subjectLevelForClass, subjectNamesMatch,
  loadExamPaper, examTermFromFilename, finalizeExamAttempt, logAttemptEvent,
  scorecardAnswerRows, signScorecard, calculateMaximumMarks,
  resolveActiveStudentExamPaperId, studentLoginLimiter });

registerAdminMonitoringRoutes({
  app, db, allDb, getDb, runDb, logAttemptEvent, requireSuperadmin,
  requireSuperadminPage, subjectLevelForClass, finalizeExamAttempt,
  STUDENT_RESCUE_WINDOW_MS, LIVE_SESSION_TIMEOUT_MS,
});
registerAdminAuditRoutes({ app, requireSuperadmin, allDb, runDb });

// --- REPORT CARD EXCEL EXPORT ---
registerExamStartRoutes({ app, db, subjectNamesMatch, ensureSubjectForClass, loadExamPaper, generateBankAttemptPaper, createPaperSnapshot, examTermFromFilename, finalizeExamAttempt, logAttemptEvent });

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

databaseTransactions.runWithNewContext(async () => {
    await ensureStaffSchema();
    await ensureCompletedExamsSchema();
    await ensureSubjectSchema();
    await ensureAssessmentEvidenceSchema();
    await ensureExamPapersSchema();
    await ensureTermAwareExamSchema();
    await ensureActiveSessionsSchema();
    await ensureStudentLifecycleSchema();
    await ensureExamAttemptIdentitySchema({ allDb, runDb });
    const now = Date.now();
    const recoverableAttempts = await allDb(
      `SELECT admission_no, class, subject, paper_id, started_at, duration_ms, answers
       FROM exam_attempts
       WHERE paper_id IS NOT NULL AND started_at + duration_ms > ?`,
      [now]
    );
    for (const attempt of recoverableAttempts) {
      let savedAnswerCount = 0;
      try {
        const answers = JSON.parse(attempt.answers || "{}");
        savedAnswerCount = answers && typeof answers === "object" && !Array.isArray(answers)
          ? Object.keys(answers).length
          : 0;
      } catch (error) {
        console.error(
          `Saved answers could not be counted during recovery for ${attempt.admission_no}:`,
          error
        );
      }
      await logAttemptEvent(
        attempt.admission_no,
        attempt.class,
        attempt.subject,
        attempt.paper_id,
        "server_restart_recovery",
        `remaining_ms=${Math.max(0, attempt.started_at + attempt.duration_ms - now)}; saved_answers=${savedAnswerCount}`,
        { role: "system", full_name: "System" }
      );
    }
    await recordStaleExamConnections();
    app.listen(serverPort, "0.0.0.0", () => {
      console.log(`🚀 CBT V2 LIVE on LAN port ${serverPort}`);
    });
    finalizeExpiredExamAttempts().catch((error) => {
      console.error("Startup expired-examination scan failed:", error);
    });
    const finalizationTimer = setInterval(() => {
      databaseTransactions.runWithNewContext(() => finalizeExpiredExamAttempts()).catch((error) => {
        console.error("Expired-examination scan failed:", error);
      });
    }, 5000);
    finalizationTimer.unref();
    const connectionAuditTimer = setInterval(() => {
      databaseTransactions.runWithNewContext(() => recordStaleExamConnections()).catch((error) => {
        console.error("Stale student connection audit failed:", error);
      });
    }, 5000);
    connectionAuditTimer.unref();
  }).catch((err) => {
    console.error("Staff account database migration failed; server was not started:", err);
    db.close((closeErr) => {
      if (closeErr) console.error("Database close failed after migration error:", closeErr);
      process.exitCode = 1;
    });
  });
