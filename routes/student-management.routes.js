const VALID_CLASSES = new Set(["JSS1", "JSS2", "JSS3", "SSS1", "SSS2", "SSS3"]);
const PROMOTION = new Map([
  ["JSS1", "JSS2"], ["JSS2", "JSS3"], ["JSS3", "SSS1"],
  ["SSS1", "SSS2"], ["SSS2", "SSS3"], ["SSS3", null],
]);

function normalizeSubmittedSubjects(value) {
  return Array.from(new Set((Array.isArray(value)
    ? value
    : String(value || "").split(","))
    .map((subject) => String(subject).trim())
    .filter(Boolean)));
}

async function addLockedSeniorSubjects(allDb, studentClass, subjects) {
  if (!String(studentClass).startsWith("SSS")) return subjects;
  const coreSubjects = await allDb(
    `SELECT name FROM subject_catalog
     WHERE level_category='SSS' AND unit_weight=3
     ORDER BY name COLLATE NOCASE`
  );
  const names = new Set(subjects.map((subject) => subject.toLocaleLowerCase()));
  coreSubjects.forEach((subject) => {
    if (!names.has(subject.name.toLocaleLowerCase())) subjects.push(subject.name);
  });
  return subjects;
}

async function isAdmissionNumberUsed(getDb, admissionNo) {
  const row = await getDb(
    `SELECT EXISTS (
       SELECT 1 FROM students WHERE admission_no=?
       UNION ALL SELECT 1 FROM results WHERE admission_no=?
       UNION ALL SELECT 1 FROM completed_exams WHERE admission_no=?
       UNION ALL SELECT 1 FROM exam_attempts WHERE admission_no=?
       UNION ALL SELECT 1 FROM exam_attempt_events WHERE admission_no=?
     ) AS used`,
    [admissionNo, admissionNo, admissionNo, admissionNo, admissionNo]
  );
  return row?.used === 1;
}

function registerStudentManagementRoutes({
  app, db, allDb, getDb, runDb, requireStaff, requireStaffPage,
  requireSuperadmin, requireSuperadminPage, subjectLevelForClass,
}) {
  async function ensureInitialSession() {
    await runDb(`INSERT OR IGNORE INTO academic_sessions
      (session_name,start_year,end_year,status,activated_at)
      VALUES ('2026/2027',2026,2027,'active',CURRENT_TIMESTAMP)`);
    for (const term of ["First_term", "Second_term", "Third_term"]) {
      await runDb(`INSERT OR IGNORE INTO academic_terms
        (academic_session,term,status) VALUES ('2026/2027',?,?)`,
      [term, term === "First_term" ? "active" : "locked"]);
    }
  }

  app.get("/admin/students", requireStaffPage, async (req, res) => {
    try {
      await ensureInitialSession();
      const [students, academicSessions, activeSession] = await Promise.all([
        allDb(`SELECT s.admission_no,s.class,s.surname,s.m_name,s.l_name AS first_name,s.url,s.subjects,
                      COALESCE(p.status,'active') AS status,p.notes
               FROM students s
               LEFT JOIN student_profiles p ON p.admission_no=s.admission_no
               ORDER BY s.class,s.surname COLLATE NOCASE,s.admission_no`),
        allDb(`SELECT session_name,status FROM academic_sessions
               ORDER BY start_year DESC,session_name DESC`),
        getDb(`SELECT session_name FROM academic_sessions
               WHERE status='active' ORDER BY start_year DESC LIMIT 1`),
      ]);
      res.render("admin_students", {
        user: req.session.teacher,
        students,
        academicSessions,
        activeSession,
      });
    } catch (error) {
      console.error("Student directory load failed:", error);
      res.status(500).send("Unable to load the student directory.");
    }
  });

  app.get("/admin/api/admission-number/:admissionNo", requireStaff, async (req, res) => {
    const admissionNo = String(req.params.admissionNo || "");
    if (!/^\d{5}$/.test(admissionNo)) {
      return res.status(400).json({
        success: false,
        available: false,
        message: "Admission numbers must contain exactly 5 digits.",
      });
    }
    try {
      const used = await isAdmissionNumberUsed(getDb, admissionNo);
      res.json({ success: true, available: !used });
    } catch (error) {
      console.error("Admission number availability check failed:", error);
      res.status(500).json({
        success: false,
        available: false,
        message: "The admission number could not be checked.",
      });
    }
  });

  app.get("/admin/students/:admissionNo", requireStaff, async (req, res) => {
    try {
      const admissionNo = String(req.params.admissionNo || "").trim();
      const student = await getDb(`SELECT s.*,
        s.l_name AS first_name,
        COALESCE(p.status,'active') AS status,p.notes,p.created_at,p.updated_at
        FROM students s LEFT JOIN student_profiles p ON p.admission_no=s.admission_no
        WHERE s.admission_no=?`, [admissionNo]);
      if (!student) return res.status(404).json({ success: false, message: "Student not found." });
      const [enrollments, history] = await Promise.all([
        allDb(`SELECT * FROM student_enrollments
               WHERE admission_no=? ORDER BY academic_session DESC`, [admissionNo]),
        allDb(`SELECT h.*,a.username AS actor_username
               FROM student_status_history h
               LEFT JOIN staff a ON a.id=h.actor_staff_id
               WHERE h.admission_no=? ORDER BY h.id DESC`, [admissionNo]),
      ]);
      let subjects = [];
      try { subjects = JSON.parse(student.subjects || "[]"); } catch (error) { subjects = []; }
      res.json({ success: true, student: { ...student, subjects, enrollments, history } });
    } catch (error) {
      console.error("Student profile load failed:", error);
      res.status(500).json({ success: false, message: "The student profile could not be loaded." });
    }
  });

  app.post("/admin/students", requireStaff, async (req, res) => {
    const admissionNo = String(req.body.admission_no || "").trim().toUpperCase();
    const surname = String(req.body.surname || "").trim().toUpperCase();
    const mName = String(req.body.m_name || "").trim();
    const firstName = String(req.body.first_name || req.body.l_name || "").trim();
    const studentClass = String(req.body.class || "").trim().toUpperCase();
    const url = String(req.body.url || "").trim();
    const notes = String(req.body.notes || "").trim();
    let subjects = normalizeSubmittedSubjects(req.body.subjects);

    if (!/^\d{5}$/.test(admissionNo) || !surname || !VALID_CLASSES.has(studentClass)) {
      return res.status(400).json({
        success: false,
        message: "A unique 5-digit admission number, surname and a valid class are required.",
      });
    }
    if (surname.length > 80 || firstName.length > 80) {
      return res.status(400).json({ success: false, message: "The surname or first name is too long." });
    }

    try {
      subjects = await addLockedSeniorSubjects(allDb, studentClass, subjects);
      const level = subjectLevelForClass(studentClass);
      if (level && subjects.length) {
        for (const subject of subjects) {
          const catalog = await getDb(
            `SELECT 1 FROM subject_catalog
             WHERE level_category=? AND name=? COLLATE NOCASE`,
            [level, subject]
          );
          if (!catalog) {
            return res.status(400).json({
              success: false,
              message: `${subject} is not registered for ${studentClass}.`,
            });
          }
        }
      }
      await ensureInitialSession();
      const activeSession = await getDb(`SELECT session_name FROM academic_sessions
        WHERE status='active' ORDER BY start_year DESC LIMIT 1`);
      await runDb("BEGIN IMMEDIATE");
      try {
        if (await isAdmissionNumberUsed(getDb, admissionNo)) {
          throw Object.assign(new Error("Duplicate admission number"), { status: 409 });
        }
        await runDb(`INSERT INTO students
          (admission_no,class,surname,m_name,l_name,url,subjects)
          VALUES (?,?,?,?,?,?,?)`,
        [admissionNo, studentClass, surname, mName, firstName, url,
          JSON.stringify(subjects)]);
        await runDb(`INSERT INTO student_profiles
          (admission_no,status,m_name,l_name,url,notes,status_changed_at,status_changed_by)
          VALUES (?, 'active', ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)`,
        [admissionNo, mName, firstName, url, notes, req.session.teacher.id]);
        await runDb(`INSERT INTO student_enrollments
          (admission_no,academic_session,class,status,source,effective_from)
          VALUES (?, ?, ?, 'active', 'direct_registration', CURRENT_TIMESTAMP)`,
        [admissionNo, activeSession.session_name, studentClass]);
        await runDb("COMMIT");
      } catch (error) {
        await runDb("ROLLBACK");
        throw error;
      }
      res.status(201).json({
        success: true,
        message: `Student ${surname} (${admissionNo}) was registered.`,
      });
    } catch (error) {
      console.error("Student registration failed:", error);
      if (error.status === 409) {
        return res.status(409).json({ success: false, message: "That admission number is already in use." });
      }
      res.status(500).json({ success: false, message: "The student could not be registered." });
    }
  });

  app.put("/admin/students/:admissionNo", requireStaff, async (req, res) => {
    const admissionNo = String(req.params.admissionNo || "").trim();
    const surname = String(req.body.surname || "").trim().toUpperCase();
    const mName = String(req.body.m_name || "").trim();
    const firstName = String(req.body.first_name || req.body.l_name || "").trim();
    const studentClass = String(req.body.class || "").trim().toUpperCase();
    const url = String(req.body.url || "").trim();
    const notes = String(req.body.notes || "").trim();
    let subjects = normalizeSubmittedSubjects(req.body.subjects);
    if (!surname || !VALID_CLASSES.has(studentClass)) {
      return res.status(400).json({ success: false, message: "Surname and a valid class are required." });
    }
    if (firstName.length > 80 || surname.length > 80) {
      return res.status(400).json({ success: false, message: "The surname or first name is too long." });
    }
    try {
      subjects = await addLockedSeniorSubjects(allDb, studentClass, subjects);
      const level = subjectLevelForClass(studentClass);
      for (const subject of subjects) {
        if (level) {
          const catalog = await getDb(`SELECT 1 FROM subject_catalog
            WHERE level_category=? AND name=? COLLATE NOCASE`, [level, subject]);
          if (!catalog) return res.status(400).json({ success: false, message: `${subject} is not registered for ${studentClass}.` });
        }
      }
      await runDb("BEGIN IMMEDIATE");
      try {
        await runDb(`UPDATE students SET class=?,surname=?,m_name=?,l_name=?,url=?,subjects=? WHERE admission_no=?`,
          [studentClass, surname, mName, firstName, url, JSON.stringify(subjects), admissionNo]);
        await runDb(`INSERT INTO student_profiles
          (admission_no,status,m_name,l_name,url,notes,updated_at)
          VALUES (?, 'active', ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(admission_no) DO UPDATE SET
            m_name=excluded.m_name,l_name=excluded.l_name,url=excluded.url,
            notes=excluded.notes,updated_at=CURRENT_TIMESTAMP`,
        [admissionNo, mName, firstName, url, notes]);
        const activeSession = await getDb(`SELECT session_name FROM academic_sessions
          WHERE status='active' ORDER BY start_year DESC LIMIT 1`);
        if (activeSession) {
          await runDb(`INSERT INTO student_enrollments
            (admission_no,academic_session,class,status,source,effective_from)
            VALUES (?, ?, ?, 'active', 'manual_assignment', CURRENT_TIMESTAMP)
            ON CONFLICT(admission_no,academic_session) DO UPDATE SET
              class=excluded.class,status='active',updated_at=CURRENT_TIMESTAMP`,
          [admissionNo, activeSession.session_name, studentClass]);
        }
        await runDb("COMMIT");
      } catch (error) {
        await runDb("ROLLBACK");
        throw error;
      }
      res.json({ success: true, message: "Student record updated." });
    } catch (error) {
      console.error("Student update failed:", error);
      res.status(500).json({ success: false, message: "The student record could not be updated." });
    }
  });

  app.post("/admin/students/:admissionNo/status", requireSuperadmin, async (req, res) => {
    const admissionNo = String(req.params.admissionNo || "").trim();
    const nextStatus = String(req.body.status || "").trim();
    const reason = String(req.body.reason || "").trim();
    if (!["withdrawn", "graduated", "active"].includes(nextStatus)) {
      return res.status(400).json({ success: false, message: "Choose a valid student status." });
    }
    try {
      const student = await getDb(`SELECT admission_no FROM students WHERE admission_no=?`, [admissionNo]);
      if (!student) return res.status(404).json({ success: false, message: "Student not found." });
      await runDb("BEGIN IMMEDIATE");
      try {
        const profile = await getDb(`SELECT status FROM student_profiles WHERE admission_no=?`, [admissionNo]);
        const activeSession = await getDb(`SELECT session_name FROM academic_sessions
          WHERE status='active' ORDER BY start_year DESC LIMIT 1`);
        await runDb(`INSERT INTO student_profiles
          (admission_no,status,status_changed_at,status_changed_by,updated_at)
          VALUES (?, ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(admission_no) DO UPDATE SET
            status=excluded.status,status_changed_at=CURRENT_TIMESTAMP,
            status_changed_by=excluded.status_changed_by,updated_at=CURRENT_TIMESTAMP`,
        [admissionNo, nextStatus, req.session.teacher.id]);
        await runDb(`INSERT INTO student_status_history
          (admission_no,from_status,to_status,academic_session,reason,actor_staff_id)
          VALUES (?, ?, ?, ?, ?, ?)`,
        [admissionNo, profile?.status || "active", nextStatus,
          activeSession?.session_name || null, reason, req.session.teacher.id]);
        if (activeSession) {
          await runDb(`UPDATE student_enrollments SET
            status=?,effective_to=CURRENT_TIMESTAMP,updated_at=CURRENT_TIMESTAMP
            WHERE admission_no=? AND academic_session=?`,
          [nextStatus === "active" ? "active" : nextStatus, admissionNo, activeSession.session_name]);
        }
        await runDb("COMMIT");
      } catch (error) {
        await runDb("ROLLBACK");
        throw error;
      }
      res.json({ success: true, message: `Student status changed to ${nextStatus}.` });
    } catch (error) {
      console.error("Student status update failed:", error);
      res.status(500).json({ success: false, message: "The student status could not be changed." });
    }
  });

  app.get("/admin/sessions", requireSuperadminPage, async (req, res) => {
    try {
      await ensureInitialSession();
      const [sessions, terms] = await Promise.all([
        allDb(`SELECT * FROM academic_sessions ORDER BY start_year DESC,session_name DESC`),
        allDb(`SELECT * FROM academic_terms ORDER BY academic_session DESC,
          CASE term WHEN 'First_term' THEN 1 WHEN 'Second_term' THEN 2 ELSE 3 END`),
      ]);
      res.render("admin_sessions", { user: req.session.teacher, sessions, terms });
    } catch (error) {
      console.error("Academic sessions load failed:", error);
      res.status(500).send("Unable to load academic sessions.");
    }
  });

  app.post("/admin/sessions/:session/terms/:term/:action", requireSuperadmin, async (req, res) => {
    const sessionName = String(req.params.session || "");
    const term = String(req.params.term || "");
    const action = String(req.params.action || "");
    if (!["First_term","Second_term","Third_term"].includes(term) || !["start","conclude"].includes(action)) {
      return res.status(400).json({ success: false, message: "Invalid term lifecycle request." });
    }
    try {
      await runDb("BEGIN IMMEDIATE");
      try {
        const row = await getDb(`SELECT * FROM academic_terms
          WHERE academic_session=? AND term=?`, [sessionName, term]);
        if (!row) throw Object.assign(new Error("Session term not found"), { status: 404 });
        if (action === "start") {
          if (row.status !== "locked") throw new Error("This term cannot be started.");
          if (term === "Second_term") {
            const previous = await getDb(`SELECT status FROM academic_terms
              WHERE academic_session=? AND term='First_term'`, [sessionName]);
            if (previous?.status !== "concluded") throw new Error("Conclude First Term first.");
          }
          if (term === "Third_term") {
            const previous = await getDb(`SELECT status FROM academic_terms
              WHERE academic_session=? AND term='Second_term'`, [sessionName]);
            if (previous?.status !== "concluded") throw new Error("Conclude Second Term first.");
          }
          await runDb(`UPDATE academic_terms SET status='active',starts_at=CURRENT_TIMESTAMP,
            updated_at=CURRENT_TIMESTAMP WHERE academic_session=? AND term=?`, [sessionName, term]);
        } else {
          if (row.status !== "active") throw new Error("This term is not active.");
          await runDb(`UPDATE academic_terms SET status='concluded',concludes_at=CURRENT_TIMESTAMP,
            updated_at=CURRENT_TIMESTAMP WHERE academic_session=? AND term=?`, [sessionName, term]);
          if (term === "Third_term") {
            await runDb(`UPDATE academic_sessions SET status='concluded',concluded_at=CURRENT_TIMESTAMP,
              updated_at=CURRENT_TIMESTAMP WHERE session_name=?`, [sessionName]);
          }
        }
        await runDb("COMMIT");
      } catch (error) {
        await runDb("ROLLBACK");
        throw error;
      }
      res.json({ success: true, message: `${term.replace("_"," ")} ${action}ed.` });
    } catch (error) {
      if (error.status === 404) return res.status(404).json({ success: false, message: error.message });
      res.status(400).json({ success: false, message: error.message });
    }
  });

  app.post("/admin/sessions/:session/activate", requireSuperadmin, async (req, res) => {
    const sessionName = String(req.params.session || "");
    try {
      await runDb("BEGIN IMMEDIATE");
      try {
        const session = await getDb(`SELECT session_name,status FROM academic_sessions
          WHERE session_name=?`, [sessionName]);
        if (!session) throw Object.assign(new Error("Academic session not found"), { status: 404 });
        await runDb(`UPDATE academic_sessions SET status='archived',
          updated_at=CURRENT_TIMESTAMP WHERE status='active' AND session_name<>?`, [sessionName]);
        await runDb(`UPDATE academic_sessions SET status='active',activated_at=CURRENT_TIMESTAMP,
          updated_at=CURRENT_TIMESTAMP WHERE session_name=?`, [sessionName]);
        await runDb("COMMIT");
      } catch (error) {
        await runDb("ROLLBACK");
        throw error;
      }
      res.json({ success: true, message: `${sessionName} is now active.` });
    } catch (error) {
      if (error.status === 404) return res.status(404).json({ success: false, message: error.message });
      res.status(500).json({ success: false, message: "The academic session could not be activated." });
    }
  });

  app.post("/admin/sessions/:session/promotion-preview", requireSuperadmin, async (req, res) => {
    const sourceSession = String(req.params.session || "");
    try {
      const third = await getDb(`SELECT status FROM academic_terms
        WHERE academic_session=? AND term='Third_term'`, [sourceSession]);
      if (third?.status !== "concluded") {
        return res.status(400).json({ success: false, message: "Conclude Third Term before creating a promotion preview." });
      }
      const sourceYear = Number(sourceSession.slice(0, 4));
      const targetSession = `${sourceYear + 1}/${sourceYear + 2}`;
      const rows = await allDb(`SELECT e.admission_no,e.class,s.surname,
        COALESCE(p.status,'active') AS status
        FROM student_enrollments e
        JOIN students s ON s.admission_no=e.admission_no
        LEFT JOIN student_profiles p ON p.admission_no=e.admission_no
        WHERE e.academic_session=?`, [sourceSession]);
      const preview = { targetSession, promotions: {}, graduations: 0, withdrawn: 0, manualReview: [] };
      for (const row of rows) {
        if (row.status === "withdrawn" || row.status === "inactive") {
          preview.withdrawn++;
        } else if (row.class === "SSS3") {
          preview.graduations++;
        } else if (PROMOTION.get(row.class)) {
          const destination = PROMOTION.get(row.class);
          preview.promotions[destination] = (preview.promotions[destination] || 0) + 1;
        } else {
          preview.manualReview.push(row.admission_no);
        }
      }
      await runDb(`INSERT INTO session_transition_runs
        (source_session,target_session,status,preview_json,actor_staff_id)
        VALUES (?, ?, 'previewed', ?, ?)
        ON CONFLICT(source_session,target_session) DO UPDATE SET
          preview_json=excluded.preview_json,actor_staff_id=excluded.actor_staff_id`,
      [sourceSession, targetSession, JSON.stringify(preview), req.session.teacher.id]);
      res.json({ success: true, preview });
    } catch (error) {
      console.error("Promotion preview failed:", error);
      res.status(500).json({ success: false, message: "The promotion preview could not be created." });
    }
  });

  app.post("/admin/sessions/:session/promotion-confirm", requireSuperadmin, async (req, res) => {
    const sourceSession = String(req.params.session || "");
    try {
      const sourceYear = Number(sourceSession.slice(0, 4));
      const targetSession = `${sourceYear + 1}/${sourceYear + 2}`;
      const run = await getDb(`SELECT * FROM session_transition_runs
        WHERE source_session=? AND target_session=?`, [sourceSession, targetSession]);
      if (!run) return res.status(400).json({ success: false, message: "Create and review the promotion preview first." });
      if (run.status === "completed") {
        return res.json({ success: true, message: "This transition was already completed.", alreadyCompleted: true });
      }
      await runDb("BEGIN IMMEDIATE");
      try {
        await runDb(`UPDATE session_transition_runs SET status='confirmed',confirmed_at=CURRENT_TIMESTAMP,
          actor_staff_id=? WHERE source_session=? AND target_session=?`,
        [req.session.teacher.id, sourceSession, targetSession]);
        await runDb(`INSERT OR IGNORE INTO academic_sessions
          (session_name,start_year,end_year,status) VALUES (?, ?, ?, 'planned')`,
        [targetSession, sourceYear + 1, sourceYear + 2]);
        await runDb(`INSERT OR IGNORE INTO academic_terms
          (academic_session,term,status) VALUES
          (?, 'First_term', 'locked'), (?, 'Second_term', 'locked'), (?, 'Third_term', 'locked')`,
        [targetSession, targetSession, targetSession]);
        const rows = await allDb(`SELECT e.admission_no,e.class,
          COALESCE(p.status,'active') AS status
          FROM student_enrollments e
          LEFT JOIN student_profiles p ON p.admission_no=e.admission_no
          WHERE e.academic_session=?`, [sourceSession]);
        for (const row of rows) {
          if (row.status === "withdrawn" || row.status === "inactive") continue;
          if (row.class === "SSS3") {
            await runDb(`UPDATE student_profiles SET status='graduated',status_changed_at=CURRENT_TIMESTAMP,
              status_changed_by=?,updated_at=CURRENT_TIMESTAMP WHERE admission_no=?`,
            [req.session.teacher.id, row.admission_no]);
            await runDb(`INSERT INTO student_status_history
              (admission_no,from_status,to_status,academic_session,reason,actor_staff_id)
              VALUES (?, 'active', 'graduated', ?, 'Automatic SS3 graduation', ?)`,
            [row.admission_no, sourceSession, req.session.teacher.id]);
            await runDb(`UPDATE student_enrollments SET status='graduated',effective_to=CURRENT_TIMESTAMP,
              updated_at=CURRENT_TIMESTAMP WHERE admission_no=? AND academic_session=?`,
            [row.admission_no, sourceSession]);
            continue;
          }
          const destination = PROMOTION.get(row.class);
          if (!destination) continue;
          await runDb(`UPDATE student_enrollments SET status='promoted',effective_to=CURRENT_TIMESTAMP,
            updated_at=CURRENT_TIMESTAMP WHERE admission_no=? AND academic_session=?`,
          [row.admission_no, sourceSession]);
          await runDb(`INSERT OR IGNORE INTO student_enrollments
            (admission_no,academic_session,class,status,promoted_from,source,effective_from)
            VALUES (?, ?, ?, 'active', ?, 'promotion', CURRENT_TIMESTAMP)`,
          [row.admission_no, targetSession, destination, row.class]);
          await runDb(`UPDATE students SET class=? WHERE admission_no=?`,
            [destination, row.admission_no]);
        }
        await runDb(`UPDATE session_transition_runs SET status='completed',completed_at=CURRENT_TIMESTAMP
          WHERE source_session=? AND target_session=?`, [sourceSession, targetSession]);
        await runDb("COMMIT");
      } catch (error) {
        await runDb("ROLLBACK");
        throw error;
      }
      res.json({ success: true, message: `Promotion transition to ${targetSession} completed.` });
    } catch (error) {
      console.error("Promotion confirmation failed:", error);
      res.status(500).json({ success: false, message: "The promotion transition could not be completed." });
    }
  });
}

module.exports = { registerStudentManagementRoutes };
