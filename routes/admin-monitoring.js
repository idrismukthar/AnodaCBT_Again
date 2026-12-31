function registerAdminMonitoringRoutes({ app, db, allDb, getDb, runDb, logAttemptEvent, requireSuperadmin, requireSuperadminPage, subjectLevelForClass, finalizeExamAttempt, STUDENT_RESCUE_WINDOW_MS, LIVE_SESSION_TIMEOUT_MS }) {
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
    const rescueCutoff = new Date(Date.now() - STUDENT_RESCUE_WINDOW_MS)
      .toISOString()
      .slice(0, 19)
      .replace("T", " ");
    db.all(
      `SELECT completed_exams.admission_no,
              students.surname,
              students.class AS student_class,
              completed_exams.class AS exam_class,
              completed_exams.subject,
              completed_exams.paper_id,
              recent_result.paper_term,
              CASE WHEN test_paper.paper_id IS NULL THEN 'examination' ELSE 'periodic_test' END AS paper_type,
              test_paper.test_number
       FROM completed_exams
       LEFT JOIN students ON students.admission_no = completed_exams.admission_no
       LEFT JOIN periodic_test_papers AS test_paper
         ON test_paper.paper_id = completed_exams.paper_id
       INNER JOIN (
         SELECT admission_no, subject, class, paper_id,
                MAX(timestamp) AS submitted_at, MAX(paper_term) AS paper_term
         FROM results
         GROUP BY admission_no, subject, class, paper_id
       ) AS recent_result
         ON recent_result.admission_no = completed_exams.admission_no
        AND recent_result.subject = completed_exams.subject COLLATE NOCASE
        AND recent_result.class = completed_exams.class
        AND (recent_result.paper_id = completed_exams.paper_id
             OR (recent_result.paper_id IS NULL AND completed_exams.paper_id IS NULL))
       WHERE datetime(recent_result.submitted_at) >= datetime(?)
       ORDER BY students.surname COLLATE NOCASE,
                completed_exams.admission_no COLLATE NOCASE,
                completed_exams.class,
                completed_exams.subject COLLATE NOCASE`,
      [rescueCutoff],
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
              class: row.student_class || "â€”",
              finishedExams: [],
            });
          }
          studentsByAdmission.get(row.admission_no).finishedExams.push({
            subject: row.subject,
            class: row.exam_class || row.student_class || "â€”",
            term: row.paper_term,
            paperId: row.paper_id,
            paperType: row.paper_type,
            testNumber: row.test_number,
          });
        });
        res.json([...studentsByAdmission.values()]);
      }
    );
  });
  
  // 3. Reset Student (Delete Result & Completed Record)
  app.post("/admin/reset-student", requireSuperadmin, async (req, res) => {
    const { admission_no, subject, class: examClass, paper_id: paperId } = req.body;
    if (!admission_no || !subject || !subjectLevelForClass(examClass) ||
        !(typeof paperId === "string" || paperId === null)) {
      return res.status(400).json({
        success: false,
        message: "Choose a student's submitted paper, subject, and class before clearing the result.",
      });
    }
  
    try {
      await runDb("BEGIN IMMEDIATE");
      const completedSubmission = await getDb(
        `SELECT paper_id FROM completed_exams
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
           AND (paper_id = ? OR (paper_id IS NULL AND ? IS NULL))`,
        [admission_no, subject, examClass, paperId, paperId]
      );
      if (!completedSubmission) {
        await runDb("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "That submitted paper could not be found for this student.",
        });
      }
      const attempts = await allDb(
        `SELECT paper_id FROM exam_attempts
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
           AND (paper_id = ? OR (paper_id IS NULL AND ? IS NULL))`,
        [admission_no, subject, examClass, paperId, paperId]
      );
      const results = attempts.length
        ? []
        : await allDb(
          `SELECT DISTINCT paper_id FROM results
           WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
             AND (paper_id = ? OR (paper_id IS NULL AND ? IS NULL))`,
          [admission_no, subject, examClass, paperId, paperId]
        );
      const affectedPaperIds = [...new Set(
        [...attempts, ...results].map((row) => row.paper_id).filter(Boolean)
      )];
      const actor = req.session.teacher;
      const resetAt = new Date().toISOString();
      for (const affectedPaperId of affectedPaperIds.length ? affectedPaperIds : [paperId]) {
        await runDb(
          `INSERT INTO exam_attempt_events
           (admission_no, class, subject, paper_id, event_type, details, created_at,
            actor_role, actor_id, actor_name)
           VALUES (?, ?, ?, ?, 'admin_attempt_reset', ?, ?, ?, ?, ?)`,
          [
            admission_no,
            examClass,
            subject,
            affectedPaperId,
            "administrator cleared the student's result and attempt so the paper can be retaken",
            resetAt,
            actor.role,
            actor.id,
            actor.full_name || actor.surname || "Superadmin",
          ]
        );
      }
      await runDb(
        `DELETE FROM completed_exams
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
           AND (paper_id = ? OR (paper_id IS NULL AND ? IS NULL))`,
        [admission_no, subject, examClass, paperId, paperId]
      );
      await runDb(
        `DELETE FROM results
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
           AND (paper_id = ? OR (paper_id IS NULL AND ? IS NULL))`,
        [admission_no, subject, examClass, paperId, paperId]
      );
      await runDb(
        `DELETE FROM exam_attempts
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
           AND (paper_id = ? OR (paper_id IS NULL AND ? IS NULL))`,
        [admission_no, subject, examClass, paperId, paperId]
      );
      await runDb(
        `DELETE FROM exam_attempt_questions
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
           AND (paper_id = ? OR (paper_id IS NULL AND ? IS NULL))`,
        [admission_no, subject, examClass, paperId, paperId]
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
  
  app.post("/api/ping", async (req, res) => {
    const student = req.session.student;
    if (!student) return res.sendStatus(401);
  
    const { subject, paperId } = req.body;
    if (typeof subject !== "string" || !subject.trim() ||
        typeof paperId !== "string" || !paperId.trim()) {
      return res.status(400).json({ success: false, message: "The examination subject or paper identity is missing." });
    }
  
    try {
      const attempt = await getDb(
        `SELECT started_at, duration_ms, paper_id FROM exam_attempts
         WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
        [student.admission_no, student.class, subject, paperId]
      );
      if (!attempt) {
        return res.status(409).json({ success: false, code: "EXAM_NOT_ACTIVE" });
      }
      const now = Date.now();
      if (now >= attempt.started_at + attempt.duration_ms) {
        await finalizeExamAttempt(student.admission_no, student.class, subject, attempt.paper_id);
        return res.status(409).json({ success: false, code: "EXAM_EXPIRED" });
      }

      const previousSession = await getDb(
        `SELECT lastSeen, status FROM active_sessions WHERE admission_no = ?`,
        [student.admission_no]
      );
      const staleSession = previousSession &&
        Number(previousSession.lastSeen) < now - LIVE_SESSION_TIMEOUT_MS;
      if (staleSession && previousSession.status !== "disconnected") {
        const markedDisconnected = await runDb(
          `UPDATE active_sessions SET status = 'disconnected'
           WHERE admission_no = ? AND status = 'active' AND lastSeen = ?`,
          [student.admission_no, previousSession.lastSeen]
        );
        if (markedDisconnected.changes) {
          await logAttemptEvent(
            student.admission_no,
            student.class,
            subject,
            attempt.paper_id,
            "connection_interrupted",
            `missed heartbeat; last_seen=${new Date(Number(previousSession.lastSeen)).toISOString()}; detected_at=${new Date(now).toISOString()}`,
            { role: "system", full_name: "System" }
          );
        }
      }
      if (staleSession || previousSession?.status === "disconnected") {
        await logAttemptEvent(
          student.admission_no,
          student.class,
          subject,
          attempt.paper_id,
          "connection_reconnected",
          `heartbeat restored at ${new Date(now).toISOString()}`,
          { role: "student", full_name: student.surname }
        );
      }
      await runDb(
        `INSERT INTO active_sessions
         (admission_no, surname, subject, lastSeen, class, status)
         VALUES (?, ?, ?, ?, ?, 'active')
         ON CONFLICT(admission_no) DO UPDATE SET
           surname = excluded.surname,
           subject = excluded.subject,
           lastSeen = excluded.lastSeen,
           class = excluded.class,
           status = 'active'`,
        [student.admission_no, student.surname, subject, now, student.class]
      );
      return res.sendStatus(200);
    } catch (error) {
      console.error("Student examination heartbeat failed:", error);
      return res.status(500).json({ success: false, message: "The live session heartbeat could not be recorded." });
    }
  });
  
  app.get("/admin/api/live-status", requireSuperadmin, async (req, res) => {
    const now = Date.now();
    try {
      const rows = await allDb(
        `SELECT s.admission_no,
                s.surname,
                s.subject AS current_subject,
                s.lastSeen,
                CASE
                  WHEN s.status = 'completed' OR c.admission_no IS NOT NULL THEN 'Completed'
                  WHEN a.admission_no IS NULL OR s.lastSeen < ? THEN 'Disconnected'
                  ELSE 'Active'
                END AS status
         FROM active_sessions AS s
         LEFT JOIN active_exams AS e
           ON e.class = s.class
          AND e.subject = s.subject COLLATE NOCASE
         LEFT JOIN exam_attempts AS a
           ON a.admission_no = s.admission_no
          AND a.class = s.class
          AND a.subject = s.subject COLLATE NOCASE
          AND a.paper_id = e.paper_id
         LEFT JOIN completed_exams AS c
           ON c.admission_no = s.admission_no
          AND c.class = s.class
          AND c.subject = s.subject COLLATE NOCASE
          AND c.paper_id = e.paper_id
         WHERE s.lastSeen >= ?
         ORDER BY CASE
                    WHEN s.status = 'completed' OR c.admission_no IS NOT NULL THEN 2
                    WHEN a.admission_no IS NULL OR s.lastSeen < ? THEN 1
                    ELSE 0
                  END,
                  s.lastSeen DESC`,
        [
          now - LIVE_SESSION_TIMEOUT_MS,
          now - 30 * 60 * 1000,
          now - LIVE_SESSION_TIMEOUT_MS,
        ]
      );
      return res.json(rows);
    } catch (error) {
      console.error("Live status query failed:", error);
      return res.status(500).json({ error: "Unable to load live student activity." });
    }
  });
}

module.exports = { registerAdminMonitoringRoutes };
