const { recoverExamAttempt } = require("../lib/exam-attempt-recovery");

function registerPeriodicTestRoutes({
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
}) {
  app.get("/admin/periodic-tests", requireSuperadmin, (req, res) => {
    res.render("admin_periodic_tests", {
      user: req.session.teacher,
      academicSessions: getAcademicSessions().reverse(),
      currentAcademicSession: getCurrentAcademicSession(),
    });
  });

  app.get("/admin/api/periodic-tests", requireSuperadmin, async (_req, res) => {
    try {
      const tests = await allDb(
        `SELECT paper_id AS paperId, academic_session AS academicSession, term,
                class AS className, subject, test_number AS testNumber,
                duration_minutes AS duration, maximum_marks AS maximumMarks,
                lifecycle_status AS lifecycleStatus, is_active AS isActive
         FROM periodic_test_papers
         ORDER BY academic_session DESC, term, class, subject COLLATE NOCASE, test_number`
      );
      return res.json({ success: true, tests });
    } catch (error) {
      console.error("Periodic test management list failed:", error);
      return res.status(500).json({ success: false, message: "Periodic tests could not be loaded." });
    }
  });

  app.post("/admin/api/periodic-tests/:paperId/status", requireSuperadmin, async (req, res) => {
    const action = String(req.body.action || "");
    if (!["approve", "activate", "deactivate"].includes(action)) {
      return res.status(400).json({ success: false, message: "Choose an approval, activation, or deactivation action." });
    }
    try {
      const paper = await getDb(
        `SELECT paper_id, lifecycle_status, is_active
         FROM periodic_test_papers WHERE paper_id = ?`,
        [req.params.paperId]
      );
      if (!paper) return res.status(404).json({ success: false, message: "Periodic test not found." });
      if (action === "approve") {
        if (paper.lifecycle_status !== "submitted_for_review") {
          return res.status(409).json({ success: false, message: "Only tests submitted for review can be approved." });
        }
        await runDb(
          `UPDATE periodic_test_papers SET lifecycle_status = 'approved', updated_at = CURRENT_TIMESTAMP
           WHERE paper_id = ? AND lifecycle_status = 'submitted_for_review'`,
          [paper.paper_id]
        );
        return res.json({ success: true, lifecycleStatus: "approved", isActive: false });
      }
      if (action === "activate") {
        if (paper.lifecycle_status !== "approved") {
          return res.status(409).json({ success: false, message: "Approve this test before activating it." });
        }
        await runDb(
          `UPDATE periodic_test_papers SET is_active = 1, updated_at = CURRENT_TIMESTAMP
           WHERE paper_id = ? AND lifecycle_status = 'approved'`,
          [paper.paper_id]
        );
        return res.json({ success: true, lifecycleStatus: "approved", isActive: true });
      }
      const unfinishedAttempt = await getDb(
        `SELECT 1 FROM exam_attempts WHERE paper_id = ? LIMIT 1`,
        [paper.paper_id]
      );
      if (unfinishedAttempt) {
        return res.status(409).json({
          success: false,
          message: "Wait for students with an unfinished attempt to submit before deactivating this test.",
        });
      }
      await runDb(
        `UPDATE periodic_test_papers SET is_active = 0, updated_at = CURRENT_TIMESTAMP
         WHERE paper_id = ?`,
        [paper.paper_id]
      );
      return res.json({ success: true, lifecycleStatus: paper.lifecycle_status, isActive: false });
    } catch (error) {
      console.error("Periodic test status update failed:", error);
      return res.status(500).json({ success: false, message: "Periodic test status could not be updated." });
    }
  });

  app.get("/periodic-test", async (req, res) => {
    const student = req.session.student;
    if (!student) return res.redirect("/?returnTo=%2Fperiodic-test");
    let offeredSubjects;
    try {
      offeredSubjects = JSON.parse(student.subjects || "[]");
    } catch (error) {
      console.error("Student subject list is invalid on periodic test page:", error);
      return res.status(500).send("Your subject registration could not be verified.");
    }
    if (!Array.isArray(offeredSubjects)) {
      return res.status(500).send("Your subject registration could not be verified.");
    }
    try {
      const tests = await allDb(
        `SELECT p.paper_id AS paperId, p.academic_session AS academicSession, p.term,
                p.class AS className, p.subject, p.test_number AS testNumber,
                p.duration_minutes AS duration, p.maximum_marks AS maximumMarks,
                a.started_at, a.duration_ms
         FROM periodic_test_papers p
         LEFT JOIN exam_attempts a
           ON a.paper_id = p.paper_id AND a.admission_no = ? AND a.class = ?
         LEFT JOIN completed_exams c
           ON c.paper_id = p.paper_id AND c.admission_no = ? AND c.class = ?
         WHERE p.class = ? AND p.is_active = 1 AND p.lifecycle_status = 'approved'
           AND c.paper_id IS NULL
         ORDER BY p.term, p.subject COLLATE NOCASE, p.test_number`,
        [student.admission_no, student.class, student.admission_no, student.class, student.class]
      );
      const offered = new Set(offeredSubjects.map((subject) => String(subject).toLocaleLowerCase()));
      res.render("periodic_test", {
        student,
        tests: tests.filter((test) => offered.has(test.subject.toLocaleLowerCase())),
      });
    } catch (error) {
      console.error("Student periodic test list failed:", error);
      return res.status(500).send("Periodic tests could not be loaded.");
    }
  });

  app.get("/periodic-test/:paperId", async (req, res) => {
    const student = req.session.student;
    if (!student) return res.redirect("/?returnTo=%2Fperiodic-test");
    try {
      const paper = await getDb(
        `SELECT paper_id, academic_session, term, class, subject, test_number,
                duration_minutes, maximum_marks, questions_per_student,
                shuffle_questions, shuffle_options, questions_json
         FROM periodic_test_papers
         WHERE paper_id = ? AND class = ? AND is_active = 1 AND lifecycle_status = 'approved'`,
        [req.params.paperId, student.class]
      );
      if (!paper) return res.status(404).send("This periodic test is not available.");
      let offeredSubjects;
      try {
        offeredSubjects = JSON.parse(student.subjects || "[]");
      } catch (error) {
        console.error("Student subject list is invalid when opening a periodic test:", error);
        return res.status(500).send("Your subject registration could not be verified.");
      }
      if (!Array.isArray(offeredSubjects) ||
          !offeredSubjects.some((subject) => subjectNamesMatch(subject, paper.subject))) {
        return res.status(403).send("This subject is not offered to you.");
      }
      const subjectLevel = subjectLevelForClass(student.class);
      if (!subjectLevel) return res.status(403).send("Your class is not registered for periodic tests.");
      const registeredSubject = await getDb(
        `SELECT 1 FROM subject_catalog WHERE name = ? COLLATE NOCASE AND level_category = ?`,
        [paper.subject, subjectLevel]
      );
      if (!registeredSubject) return res.status(403).send("This subject is no longer registered for your class.");
      const completed = await getDb(
        `SELECT 1 FROM completed_exams
         WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
        [student.admission_no, student.class, paper.subject, paper.paper_id]
      );
      if (completed) return res.status(409).send("You have already submitted this periodic test.");

      let questions;
      try {
        questions = JSON.parse(paper.questions_json);
      } catch (error) {
        console.error(`Periodic test ${paper.paper_id} contains invalid question JSON:`, error);
        return res.status(500).send("This periodic test contains invalid question data.");
      }
      if (!Array.isArray(questions) || !questions.length ||
          !Number.isSafeInteger(Number(paper.questions_per_student)) ||
          Number(paper.questions_per_student) < 1 ||
          Number(paper.questions_per_student) > questions.length) {
        return res.status(500).send("This periodic test has invalid question settings.");
      }

      const now = Date.now();
      const filename = `Periodic_Test_${paper.test_number}`;
      const durationMs = paper.duration_minutes * 60 * 1000;
      const existingAttempt = await getDb(
        `SELECT started_at, duration_ms, answers, flags, current_index, updated_at,
                paper_snapshot, paper_filename, paper_term, paper_id
         FROM exam_attempts
         WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
        [student.admission_no, student.class, paper.subject, paper.paper_id]
      );
      let createdAttempt = false;
      if (!existingAttempt) {
        let variant = paper.shuffle_questions
          ? secureShuffle(questions).slice(0, paper.questions_per_student)
          : questions.slice(0, paper.questions_per_student);
        variant = variant.map((question) => {
          if (!paper.shuffle_options) return question;
          const indexes = secureShuffle([0, 1, 2, 3]);
          const remapped = remapShuffledOptions(question.options, question.correct, indexes);
          return { ...question, options: remapped.options, correct: remapped.correct };
        });
        const snapshot = createPaperSnapshot({
          examData: { paperId: paper.paper_id, term: paper.term, questions: variant },
        });
        const inserted = await runDb(
          `INSERT OR IGNORE INTO exam_attempts
           (admission_no, class, subject, started_at, duration_ms, answers, flags, updated_at,
            paper_snapshot, paper_filename, paper_term, paper_id)
           VALUES (?, ?, ?, ?, ?, '{}', '[]', ?, ?, ?, ?, ?)`,
          [
            student.admission_no, student.class, paper.subject, now, durationMs, now,
            snapshot, filename, paper.term, paper.paper_id,
          ]
        );
        createdAttempt = inserted.changes === 1;
      }
      const attempt = existingAttempt || await getDb(
        `SELECT started_at, duration_ms, answers, flags, current_index, updated_at,
                paper_snapshot, paper_filename, paper_term, paper_id
         FROM exam_attempts
         WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
        [student.admission_no, student.class, paper.subject, paper.paper_id]
      );
      if (!attempt) throw new Error("The periodic test attempt could not be created.");
      const progress = recoverExamAttempt(attempt, Date.now());
      if (!progress.remainingMs) {
        await finalizeExamAttempt(
          student.admission_no,
          student.class,
          paper.subject,
          paper.paper_id
        );
        return res.redirect("/periodic-test");
      }
      let savedQuestions;
      try {
        savedQuestions = JSON.parse(attempt.paper_snapshot || "{}").questions;
      } catch (error) {
        console.error("Periodic test attempt snapshot is invalid:", error);
        return res.status(500).send("Your saved periodic test could not be loaded.");
      }
      if (!Array.isArray(savedQuestions) || !savedQuestions.length) {
        return res.status(500).send("Your saved periodic test contains no questions.");
      }
      await runDb(
        `INSERT INTO active_sessions
         (admission_no, surname, subject, lastSeen, class, status)
         VALUES (?, ?, ?, ?, ?, 'active')
         ON CONFLICT(admission_no) DO UPDATE SET
           surname = excluded.surname, subject = excluded.subject,
           lastSeen = excluded.lastSeen, class = excluded.class, status = 'active'`,
        [student.admission_no, student.surname, paper.subject, Date.now(), student.class]
      );
      if (createdAttempt) {
        await logAttemptEvent(
          student.admission_no,
          student.class,
          paper.subject,
          paper.paper_id,
          "paper_assigned",
          "periodic test paper snapshot assigned to this attempt",
          { role: "system", full_name: "System" }
        );
      }
      await logAttemptEvent(
        student.admission_no,
        student.class,
        paper.subject,
        paper.paper_id,
        createdAttempt ? "attempt_started" : "attempt_resumed",
        `periodic test ${paper.test_number}`,
        { role: "student", full_name: student.surname }
      );
      const safeQuestions = savedQuestions.map(({ text, options, image }) => ({
        text, options, image: image || "",
      }));
      return res.render("exam", {
        student,
        timeLeft: progress.remainingMs,
        savedAnswers: progress.answers,
        savedFlags: progress.flags,
        savedCurrentIndex: progress.currentIndex,
        progressUpdatedAt: attempt.updated_at,
        assessmentType: "periodic-test",
        assessmentLabel: `Periodic Test ${paper.test_number}`,
        returnUrl: "/periodic-test",
        exam: {
          subject: paper.subject,
          paperId: paper.paper_id,
          questions: safeQuestions,
          duration: paper.duration_minutes,
        },
      });
    } catch (error) {
      console.error("Periodic test could not be started:", error);
      return res.status(500).send("The periodic test could not be started. Contact the administrator.");
    }
  });
}

module.exports = { registerPeriodicTestRoutes };
