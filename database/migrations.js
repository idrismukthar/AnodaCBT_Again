const fs = require("node:fs");
const path = require("node:path");
const XLSX = require("xlsx");
const STUDENT_SUBJECT_METADATA = new Set([
  "admission_no",
  "surname",
  "m_name",
  "l_name",
  "class",
  "url",
]);

function createDatabaseMigrations({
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
  projectRoot = path.join(__dirname, ".."),
}) {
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
  
        const workbookFiles = fs.readdirSync(projectRoot).filter((fileName) =>
          /^(JSS|SSS)[1-3]\.xlsx$/i.test(fileName)
        );
        for (const fileName of workbookFiles) {
          const match = fileName.match(/^(JSS|SSS)([1-3])\.xlsx$/i);
          const studentClass = `${match[1].toUpperCase()}${match[2]}`;
          const workbook = XLSX.readFile(path.join(projectRoot, fileName));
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
  
        const examsDirectory = path.join(projectRoot, "data", "exams");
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
        paper_id TEXT,
        UNIQUE(admission_no, subject COLLATE NOCASE, class, paper_id)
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
  
  async function ensureActiveSessionsSchema() {
    const columns = await allDb("PRAGMA table_info(active_sessions)");
    const existing = new Set(columns.map((column) => column.name));
    await runDb("BEGIN IMMEDIATE");
    try {
      if (!existing.has("class")) {
        await runDb("ALTER TABLE active_sessions ADD COLUMN class TEXT");
      }
      if (!existing.has("status")) {
        await runDb("ALTER TABLE active_sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
      }
      await runDb(`
        UPDATE active_sessions
        SET status = 'completed'
        WHERE EXISTS (
          SELECT 1 FROM active_exams
          JOIN completed_exams
            ON completed_exams.admission_no = active_sessions.admission_no
           AND completed_exams.subject = active_sessions.subject COLLATE NOCASE
           AND completed_exams.class = active_sessions.class
           AND completed_exams.paper_id = active_exams.paper_id
          WHERE active_exams.subject = active_sessions.subject COLLATE NOCASE
            AND active_exams.class = active_sessions.class
        )
      `);
      await runDb("COMMIT");
    } catch (error) {
      try {
        await runDb("ROLLBACK");
      } catch (rollbackError) {
        console.error("Active session schema rollback failed:", rollbackError);
      }
      throw error;
    }
  }
  
  async function ensureAssessmentEvidenceSchema() {
    const resultColumns = new Set(
      (await allDb("PRAGMA table_info(results)")).map((column) => column.name)
    );
    const attemptColumns = new Set(
      (await allDb("PRAGMA table_info(exam_attempts)")).map((column) => column.name)
    );
    const additions = [
      ["results", resultColumns, "student_name", "TEXT"],
      ["results", resultColumns, "answer_details", "TEXT"],
      ["results", resultColumns, "paper_term", "TEXT"],
      ["results", resultColumns, "paper_id", "TEXT"],
      ["results", resultColumns, "paper_filename", "TEXT"],
      ["results", resultColumns, "integrity_signature", "TEXT"],
      ["exam_attempts", attemptColumns, "paper_snapshot", "TEXT"],
      ["exam_attempts", attemptColumns, "paper_filename", "TEXT"],
      ["exam_attempts", attemptColumns, "paper_term", "TEXT"],
      ["exam_attempts", attemptColumns, "paper_id", "TEXT"],
    ];
  
    await runDb("BEGIN IMMEDIATE");
    try {
      for (const [table, existing, column, definition] of additions) {
        if (!existing.has(column)) {
          await runDb(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
        }
      }
      await runDb("COMMIT");
    } catch (error) {
      try {
        await runDb("ROLLBACK");
      } catch (rollbackError) {
        console.error("Assessment evidence schema rollback failed:", rollbackError);
      }
      throw error;
    }
  }
  
  async function ensureExamPapersSchema() {
    const paperColumns = new Set(
      (await allDb("PRAGMA table_info(exam_papers)")).map((column) => column.name)
    );
    const paperSchema = await getDb(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'exam_papers'`
    );
    const hasLegacyUniqueKey =
      /\bUNIQUE\s*\(\s*term\s*,\s*class\s*,\s*subject\b/i.test(paperSchema?.sql || "");
    if (!paperColumns.has("academic_session") || hasLegacyUniqueKey) {
      const currentSession = getCurrentAcademicSession();
      const currentYear = new Date().getFullYear();
      const sessionExpression = paperColumns.has("academic_session")
        ? "COALESCE(NULLIF(academic_session, ''), ?)"
        : `CASE
            WHEN CAST(strftime('%Y', created_at) AS INTEGER) BETWEEN ? AND ?
              THEN CAST(strftime('%Y', created_at) AS INTEGER) || '/' ||
                   (CAST(strftime('%Y', created_at) AS INTEGER) + 1)
            ELSE ?
          END`;
      const sessionParams = paperColumns.has("academic_session")
        ? [currentSession]
        : [ACADEMIC_SESSION_START_YEAR, currentYear, currentSession];
  
      await runDb("PRAGMA foreign_keys = OFF");
      try {
        await runDb("BEGIN IMMEDIATE");
        await runDb(`CREATE TABLE exam_papers_session_migration (
          paper_id TEXT PRIMARY KEY,
          academic_session TEXT NOT NULL,
          term TEXT NOT NULL,
          class TEXT NOT NULL,
          subject TEXT NOT NULL COLLATE NOCASE,
          duration_minutes INTEGER NOT NULL,
          questions_json TEXT NOT NULL,
          source_filename TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(academic_session, term, class, subject COLLATE NOCASE)
        )`);
        await runDb(
          `INSERT INTO exam_papers_session_migration
           (paper_id, academic_session, term, class, subject, duration_minutes,
            questions_json, source_filename, created_at, updated_at)
           SELECT paper_id, ${sessionExpression}, term, class, subject, duration_minutes,
                  questions_json, source_filename, created_at, updated_at
           FROM exam_papers`,
          sessionParams
        );
        await runDb("DROP TABLE exam_papers");
        await runDb("ALTER TABLE exam_papers_session_migration RENAME TO exam_papers");
        await runDb("COMMIT");
      } catch (error) {
        try {
          await runDb("ROLLBACK");
        } catch (rollbackError) {
          console.error("Academic session migration rollback failed:", rollbackError);
        }
        throw error;
      } finally {
        await runDb("PRAGMA foreign_keys = ON");
      }
      const violations = await allDb("PRAGMA foreign_key_check");
      if (violations.length) {
        throw new Error(
          `Exam-paper migration left ${violations.length} foreign-key violation(s).`
        );
      }
    }

    const updatedPaperColumns = new Set(
      (await allDb("PRAGMA table_info(exam_papers)")).map((column) => column.name)
    );
    const lifecycleColumns = [
      ["lifecycle_status", "TEXT NOT NULL DEFAULT 'approved'"],
      ["approved_at", "TEXT"],
      ["approved_by", "INTEGER"],
      ["scheduled_start_at", "TEXT"],
      ["scheduled_end_at", "TEXT"],
    ];
    const lifecycleStatusAdded = !updatedPaperColumns.has("lifecycle_status");
    for (const [name, definition] of lifecycleColumns) {
      if (!updatedPaperColumns.has(name)) {
        await runDb(`ALTER TABLE exam_papers ADD COLUMN ${name} ${definition}`);
      }
    }
    const eventColumns = new Set(
      (await allDb("PRAGMA table_info(exam_attempt_events)")).map((column) => column.name)
    );
    for (const [name, definition] of [
      ["actor_role", "TEXT"],
      ["actor_id", "INTEGER"],
      ["actor_name", "TEXT"],
    ]) {
      if (!eventColumns.has(name)) {
        await runDb(`ALTER TABLE exam_attempt_events ADD COLUMN ${name} ${definition}`);
      }
    }
    await runDb(
      `CREATE INDEX IF NOT EXISTS idx_exam_attempt_events_created_at
       ON exam_attempt_events(created_at DESC, id DESC)`
    );
  
    const files = await fs.promises.readdir(path.join(projectRoot, "data", "exams"));
    for (const fileName of files) {
      if (path.extname(fileName).toLocaleLowerCase() !== ".json") continue;
      const basename = path.basename(fileName, ".json");
      const classMatch = basename.match(/(?:^|_)(JSS|SSS)[ _]?([1-3])(?:_|$)/i);
      if (!classMatch) continue;
      const studentClass = `${classMatch[1].toUpperCase()}${classMatch[2]}`;
      const term = examTermFromFilename(fileName);
      const classEnd = classMatch.index + classMatch[0].length;
      const subject = basename.slice(classEnd).replace(/_/g, " ").trim();
      if (!term || !subject) continue;
  
      const exists = await getDb(
        `SELECT 1 FROM exam_papers
         WHERE term = ? AND class = ? AND subject = ? COLLATE NOCASE`,
        [term, studentClass, subject]
      );
      if (exists) continue;
  
      try {
        const examData = JSON.parse(
          await fs.promises.readFile(path.join(projectRoot, "data", "exams", fileName), "utf8")
        );
        await saveExamPaper({
          term,
          studentClass,
          subject,
          duration: Number(examData.duration || 40),
          questions: examData.questions,
        });
      } catch (error) {
        console.error(`Legacy exam paper ${fileName} was not imported into the database:`, error);
      }
    }
  
    const papers = await allDb(
      `SELECT paper_id, academic_session, term, class, subject, duration_minutes, questions_json, source_filename
       FROM exam_papers`
    );
    examPapers.clear();
    for (const row of papers) {
      let questions;
      try {
        questions = JSON.parse(row.questions_json);
      } catch (error) {
        throw new Error(`Exam paper ${row.paper_id} contains invalid question JSON: ${error.message}`);
      }
      if (!Array.isArray(questions) || !questions.length) {
        throw new Error(`Exam paper ${row.paper_id} does not contain any questions.`);
      }
      examPapers.set(examPaperKey(row.term, row.class, row.subject, row.academic_session), {
        paperId: row.paper_id,
        academicSession: row.academic_session,
        term: row.term,
        class: row.class,
        subject: row.subject,
        durationMinutes: row.duration_minutes,
        questions,
        sourceFilename: row.source_filename,
      });
    }
  
    const activeColumns = new Set(
      (await allDb("PRAGMA table_info(active_exams)")).map((column) => column.name)
    );
    if (!activeColumns.has("paper_id")) {
      await runDb("ALTER TABLE active_exams ADD COLUMN paper_id TEXT");
    }
    await runDb(`
      UPDATE active_exams
      SET paper_id = (
        SELECT paper_id FROM exam_papers
        WHERE exam_papers.class = active_exams.class
          AND exam_papers.subject = active_exams.subject COLLATE NOCASE
        ORDER BY CASE term
          WHEN 'First_term' THEN 1 WHEN 'Second_term' THEN 2 WHEN 'Third_term' THEN 3 ELSE 4 END
        LIMIT 1
      )
      WHERE paper_id IS NULL
    `);
    await runDb(`
      UPDATE exam_papers
      SET lifecycle_status = CASE
        WHEN EXISTS (
          SELECT 1 FROM active_exams
          WHERE active_exams.paper_id = exam_papers.paper_id
            AND active_exams.is_active = 1
        ) THEN 'active'
        ELSE 'approved'
      END
      WHERE lifecycle_status IS NULL OR lifecycle_status = ''${lifecycleStatusAdded ? " OR lifecycle_status = 'approved'" : ""}
    `);
  }
  
  async function ensureTermAwareExamSchema() {
    const completedSchema = await getDb(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'completed_exams'`
    );
    const needsCompletionMigration = !/\bpaper_id\b/i.test(completedSchema?.sql || "");
  
    await runDb("BEGIN IMMEDIATE");
    try {
      await runDb(`
        UPDATE results
        SET paper_id = (
          SELECT paper_id FROM exam_papers
          WHERE exam_papers.class = results.class
            AND exam_papers.subject = results.subject COLLATE NOCASE
            AND (
              exam_papers.source_filename = results.paper_filename
              OR lower(exam_papers.term) =
                 lower(replace(replace(COALESCE(results.paper_term, ''), ' ', '_'), '-', '_'))
            )
          ORDER BY CASE exam_papers.term
            WHEN 'First_term' THEN 1 WHEN 'Second_term' THEN 2 WHEN 'Third_term' THEN 3 ELSE 4 END
          LIMIT 1
        )
        WHERE paper_id IS NULL
      `);
      await runDb(`
        UPDATE exam_attempts
        SET paper_id = NULL
        WHERE paper_id IS NOT NULL
          AND (
            (
              NULLIF(trim(paper_filename), '') IS NOT NULL
              AND (
                (
                  SELECT COUNT(*) FROM exam_papers
                  WHERE exam_papers.class = exam_attempts.class
                    AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
                    AND exam_papers.source_filename = exam_attempts.paper_filename
                ) != 1
                OR NOT EXISTS (
                  SELECT 1 FROM exam_papers
                  WHERE exam_papers.paper_id = exam_attempts.paper_id
                    AND exam_papers.class = exam_attempts.class
                    AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
                    AND exam_papers.source_filename = exam_attempts.paper_filename
                )
              )
            )
            OR (
              NULLIF(trim(paper_filename), '') IS NULL
              AND NULLIF(trim(paper_term), '') IS NOT NULL
              AND (
                (
                  SELECT COUNT(*) FROM exam_papers
                  WHERE exam_papers.class = exam_attempts.class
                    AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
                    AND lower(exam_papers.term) =
                        lower(replace(replace(exam_attempts.paper_term, ' ', '_'), '-', '_'))
                ) != 1
                OR NOT EXISTS (
                  SELECT 1 FROM exam_papers
                  WHERE exam_papers.paper_id = exam_attempts.paper_id
                    AND exam_papers.class = exam_attempts.class
                    AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
                    AND lower(exam_papers.term) =
                        lower(replace(replace(exam_attempts.paper_term, ' ', '_'), '-', '_'))
                )
              )
            )
            OR (
              NULLIF(trim(paper_filename), '') IS NULL
              AND NULLIF(trim(paper_term), '') IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM exam_papers WHERE exam_papers.paper_id = exam_attempts.paper_id
              )
            )
          )
      `);
      await runDb(`
        UPDATE exam_attempts
        SET paper_id = CASE
          WHEN NULLIF(trim(paper_filename), '') IS NOT NULL
            AND (
              SELECT COUNT(*) FROM exam_papers
              WHERE exam_papers.class = exam_attempts.class
                AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
                AND exam_papers.source_filename = exam_attempts.paper_filename
            ) = 1
          THEN (
            SELECT paper_id FROM exam_papers
            WHERE exam_papers.class = exam_attempts.class
              AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
              AND exam_papers.source_filename = exam_attempts.paper_filename
            LIMIT 1
          )
          WHEN NULLIF(trim(paper_filename), '') IS NULL
            AND NULLIF(trim(paper_term), '') IS NOT NULL
            AND (
              SELECT COUNT(*) FROM exam_papers
              WHERE exam_papers.class = exam_attempts.class
                AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
                AND lower(exam_papers.term) =
                    lower(replace(replace(exam_attempts.paper_term, ' ', '_'), '-', '_'))
            ) = 1
          THEN (
            SELECT paper_id FROM exam_papers
            WHERE exam_papers.class = exam_attempts.class
              AND exam_papers.subject = exam_attempts.subject COLLATE NOCASE
              AND lower(exam_papers.term) =
                  lower(replace(replace(exam_attempts.paper_term, ' ', '_'), '-', '_'))
            LIMIT 1
          )
          ELSE NULL
        END
        WHERE paper_id IS NULL
      `);
      if (needsCompletionMigration) {
        await runDb("ALTER TABLE completed_exams RENAME TO completed_exams_legacy");
        await runDb(`CREATE TABLE completed_exams (
          admission_no TEXT,
          subject TEXT,
          class TEXT NOT NULL,
          paper_id TEXT,
          UNIQUE(admission_no, subject COLLATE NOCASE, class, paper_id)
        )`);
        await runDb(`
          INSERT OR IGNORE INTO completed_exams (admission_no, subject, class, paper_id)
          SELECT legacy.admission_no,
                 legacy.subject,
                 legacy.class,
                 (SELECT results.paper_id FROM results
                  WHERE results.admission_no = legacy.admission_no
                    AND results.subject = legacy.subject COLLATE NOCASE
                    AND results.class = legacy.class
                  ORDER BY results.id DESC LIMIT 1)
          FROM completed_exams_legacy AS legacy
        `);
        await runDb("DROP TABLE completed_exams_legacy");
      }
      await runDb(`
        UPDATE completed_exams
        SET paper_id = (
          SELECT results.paper_id FROM results
          WHERE results.admission_no = completed_exams.admission_no
            AND results.subject = completed_exams.subject COLLATE NOCASE
            AND results.class = completed_exams.class
            AND results.paper_id IS NOT NULL
          ORDER BY results.id DESC LIMIT 1
        )
        WHERE paper_id IS NULL
      `);
      await runDb("COMMIT");
    } catch (error) {
      try {
        await runDb("ROLLBACK");
      } catch (rollbackError) {
        console.error("Term-aware examination migration rollback failed:", rollbackError);
      }
      throw error;
    }
  }

  async function ensureStudentLifecycleSchema() {
    await runDb("BEGIN IMMEDIATE");
    try {
      await runDb(`CREATE TABLE IF NOT EXISTS student_profiles (
        admission_no TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('active','withdrawn','graduated','inactive')),
        m_name TEXT,
        l_name TEXT,
        url TEXT,
        notes TEXT,
        status_changed_at TEXT,
        status_changed_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(admission_no) REFERENCES students(admission_no) ON UPDATE CASCADE,
        FOREIGN KEY(status_changed_by) REFERENCES staff(id)
      )`);
      await runDb(`CREATE TABLE IF NOT EXISTS academic_sessions (
        session_name TEXT PRIMARY KEY,
        start_year INTEGER NOT NULL,
        end_year INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'planned'
          CHECK(status IN ('planned','active','concluded','archived')),
        activated_at TEXT,
        concluded_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      await runDb(`CREATE TABLE IF NOT EXISTS academic_terms (
        academic_session TEXT NOT NULL,
        term TEXT NOT NULL CHECK(term IN ('First_term','Second_term','Third_term')),
        status TEXT NOT NULL DEFAULT 'locked'
          CHECK(status IN ('locked','active','concluded')),
        starts_at TEXT,
        concludes_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(academic_session, term),
        FOREIGN KEY(academic_session) REFERENCES academic_sessions(session_name) ON DELETE CASCADE
      )`);
      await runDb(`CREATE TABLE IF NOT EXISTS student_enrollments (
        admission_no TEXT NOT NULL,
        academic_session TEXT NOT NULL,
        class TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('active','promoted','withdrawn','graduated','repeated','manual_review')),
        promoted_from TEXT,
        source TEXT NOT NULL DEFAULT 'direct_registration'
          CHECK(source IN ('direct_registration','promotion','migration','manual_assignment')),
        effective_from TEXT,
        effective_to TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(admission_no, academic_session),
        FOREIGN KEY(admission_no) REFERENCES students(admission_no) ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY(academic_session) REFERENCES academic_sessions(session_name)
      )`);
      await runDb(`CREATE TABLE IF NOT EXISTS student_status_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admission_no TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        academic_session TEXT,
        reason TEXT,
        actor_staff_id INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(admission_no) REFERENCES students(admission_no) ON UPDATE CASCADE,
        FOREIGN KEY(academic_session) REFERENCES academic_sessions(session_name),
        FOREIGN KEY(actor_staff_id) REFERENCES staff(id)
      )`);
      await runDb(`CREATE TABLE IF NOT EXISTS session_transition_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_session TEXT NOT NULL,
        target_session TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'previewed'
          CHECK(status IN ('previewed','confirmed','completed','failed')),
        preview_json TEXT NOT NULL,
        actor_staff_id INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        confirmed_at TEXT,
        completed_at TEXT,
        UNIQUE(source_session, target_session),
        FOREIGN KEY(source_session) REFERENCES academic_sessions(session_name),
        FOREIGN KEY(target_session) REFERENCES academic_sessions(session_name),
        FOREIGN KEY(actor_staff_id) REFERENCES staff(id)
      )`);

      await runDb(`INSERT OR IGNORE INTO academic_sessions
        (session_name,start_year,end_year,status,activated_at)
        VALUES ('2026/2027',2026,2027,'active',CURRENT_TIMESTAMP)`);
      await runDb(`INSERT OR IGNORE INTO academic_terms
        (academic_session,term,status) VALUES
        ('2026/2027','First_term','locked'),
        ('2026/2027','Second_term','locked'),
        ('2026/2027','Third_term','locked')`);
      const studentColumns = await allDb("PRAGMA table_info(students)");
      const studentColumnNames = new Set(studentColumns.map((column) => column.name));
      const mNameExpression = studentColumnNames.has("m_name") ? "NULLIF(m_name,'')" : "NULL";
      const lNameExpression = studentColumnNames.has("l_name") ? "NULLIF(l_name,'')" : "NULL";
      const urlExpression = studentColumnNames.has("url") ? "NULLIF(url,'')" : "NULL";
      await runDb(`INSERT OR IGNORE INTO student_profiles
        (admission_no,status,m_name,l_name,url)
        SELECT admission_no,'active',${mNameExpression},${lNameExpression},${urlExpression}
        FROM students`);
      await runDb(`INSERT OR IGNORE INTO student_enrollments
        (admission_no,academic_session,class,status,source,effective_from)
        SELECT admission_no,'2026/2027',class,'active','migration',CURRENT_TIMESTAMP
        FROM students WHERE NULLIF(trim(class),'') IS NOT NULL`);
      await runDb(`CREATE INDEX IF NOT EXISTS student_enrollments_session_class
        ON student_enrollments(academic_session,class,status)`);
      await runDb(`CREATE INDEX IF NOT EXISTS student_status_history_admission
        ON student_status_history(admission_no,created_at)`);
      await runDb("COMMIT");
    } catch (error) {
      try { await runDb("ROLLBACK"); } catch (rollbackError) {
        console.error("Student lifecycle rollback failed:", rollbackError);
      }
      throw error;
    }
  }

  return { ensureStaffSchema, ensureSubjectSchema, ensureCompletedExamsSchema, ensureActiveSessionsSchema, ensureAssessmentEvidenceSchema, ensureExamPapersSchema, ensureTermAwareExamSchema, ensureStudentLifecycleSchema };
}

module.exports = { createDatabaseMigrations };
