function registerStudentRoutes({ app, db, allDb, getDb, runDb, subjectLevelForClass, subjectNamesMatch,
  loadExamPaper, examTermFromFilename, finalizeExamAttempt, logAttemptEvent,
  scorecardAnswerRows, signScorecard, calculateMaximumMarks,
  resolveActiveStudentExamPaperId, studentLoginLimiter }) {
const loginReturnTo = (value) => value === "/periodic-test" ? "/periodic-test" : "/dashboard";

app.get("/", (req, res) => res.render("login", {
  error: null,
  returnTo: loginReturnTo(req.query?.returnTo),
}));

app.post("/login", studentLoginLimiter, (req, res) => {
  const { admission_no, surname, student_class } = req.body;
  const returnTo = loginReturnTo(req.body.return_to);
  if (!admission_no?.trim() || !surname?.trim() || !student_class) {
    return res.status(400).render("login", {
      error: "Please enter your admission number, surname and class, then try again.",
      returnTo,
    });
  }
  db.get(
    `SELECT s.*, COALESCE(p.status,'active') AS lifecycle_status
     FROM students s
     LEFT JOIN student_profiles p ON p.admission_no=s.admission_no
     WHERE s.admission_no = ?`,
    [admission_no.trim()],
    (err, student) => {
      if (err) {
        console.error("Student sign-in lookup failed:", err);
        return res.status(500).render("login", {
          error: "Student sign-in is temporarily unavailable. Please try again.",
          returnTo,
        });
      }
      if (
        student &&
        (student.lifecycle_status == null || student.lifecycle_status === "active") &&
        student.surname === surname.trim().toUpperCase() &&
        student.class === student_class
      ) {
        req.session.student = student;
        logAttemptEvent(
          student.admission_no,
          student.class,
          null,
          null,
          "student_login",
          "student authenticated",
          { role: "student", full_name: student.surname }
        );
        allDb(
          `SELECT subject, paper_id FROM exam_attempts
           WHERE admission_no = ? AND class = ?`,
          [student.admission_no, student.class]
        ).then((attempts) => {
          attempts.forEach((attempt) => {
            logAttemptEvent(
              student.admission_no,
              student.class,
              attempt.subject,
              attempt.paper_id,
              "student_reauthenticated",
              "student logged in while an unfinished examination attempt existed",
              { role: "student", full_name: student.surname }
            );
          });
        }).catch((error) => {
          console.error("Student reauthentication audit lookup failed:", error);
        });
        return res.redirect(returnTo);
      } else
        res.render("login", {
          error: "The details entered do not match a student record. Check your admission number, uppercase surname and class, then try logging in again.",
          returnTo,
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
    `SELECT subject, paper_id FROM active_exams WHERE class = ? AND is_active = 1`,
    [student.class],
    (err, activeRows) => {
      if (err) {
        console.error("Student active exam list load failed:", err);
        return res.status(500).send("Unable to load available examinations.");
      }
      const activePapers = (activeRows || []).map((row) => ({
        subject: row.subject,
        paperId: row.paper_id,
      }));
      db.all(
        `SELECT subject, paper_id FROM completed_exams WHERE admission_no = ? AND class = ?`,
        [student.admission_no, student.class],
        (err, doneRows) => {
          if (err) {
            console.error("Student completed exam list load failed:", err);
            return res.status(500).send("Unable to load completed examinations.");
          }
          const finishedPaperIds = new Set(
            (doneRows || []).map((row) => row.paper_id).filter(Boolean)
          );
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
              const registeredSubjects = new Set(
                catalogRows.map((row) => row.name.toLocaleLowerCase())
              );
              const eligiblePapers = activePapers.filter(({ subject, paperId }) => {
                const normalized = subject.toLocaleLowerCase();
                return normalizedOffered.has(normalized) &&
                  registeredSubjects.has(normalized) &&
                  !finishedPaperIds.has(paperId);
              });
              db.all(
                `SELECT subject, duration_ms, paper_id FROM exam_attempts
                 WHERE admission_no = ? AND class = ?`,
                [student.admission_no, student.class],
                (attemptErr, attemptRows) => {
                  if (attemptErr) {
                    console.error("Student exam progress load failed:", attemptErr);
                    return res.status(500).send("Unable to load your examination progress.");
                  }
                      const attemptByPaperId = new Map(
                        attemptRows.map((attempt) => [attempt.paper_id, attempt])
                      );
                      const availableExams = eligiblePapers.map(({ subject, paperId }) => {
                        const attempt = attemptByPaperId.get(paperId);
                    try {
                      const paper = loadExamPaper(student.class, subject, null, paperId);
                      return {
                        subject,
                        paperId,
                        term: paper.examData.term || examTermFromFilename(paper.fileName),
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
                      return { subject, paperId, unavailable: true };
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

app.post(["/api/save-answers", "/periodic-test/api/save-answers"], async (req, res) => {
  if (!req.session.student) {
    return res.status(401).json({
      success: false,
      code: "LOGIN_REQUIRED",
      message: "Your student session has ended.",
      action: "Return to the login page and log in again.",
    });
  }

  const { subject, paperId, studentAnswers, flags = [], currentIndex = 0 } = req.body;
  if (typeof subject !== "string" || !subject.trim() ||
      (paperId != null && typeof paperId !== "string")) {
    return res.status(400).json({
      success: false,
      code: "INVALID_EXAM_IDENTITY",
      message: "The examination subject or paper identity is missing.",
      action: "Return to the dashboard and reopen the correct examination.",
    });
  }
  const student = req.session.student;
  const studentClass = student.class;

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

  try {
    let resolvedPaperId = paperId?.trim();
    if (!resolvedPaperId) {
      resolvedPaperId = await resolveActiveStudentExamPaperId(student, subject);
    }
    if (!resolvedPaperId) {
      return res.status(400).json({
        success: false,
        code: "INVALID_EXAM_IDENTITY",
        message: "The active examination paper could not be identified.",
        action: "Return to the dashboard and reopen the correct examination.",
      });
    }
    const savedAt = Date.now();
    const update = await runDb(
      `UPDATE exam_attempts
       SET answers = ?, flags = ?, current_index = ?, updated_at = ?
       WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE
         AND paper_id = ?
         AND started_at + duration_ms > ?`,
      [
        JSON.stringify(studentAnswers),
        JSON.stringify(flags),
        currentIndex,
        savedAt,
        student.admission_no,
        studentClass,
        subject,
        resolvedPaperId,
        savedAt,
      ]
    );
    if (update.changes) {
      req.session[`answers_${subject}_${studentClass}_${resolvedPaperId}`] = studentAnswers;
      req.session[`flags_${subject}_${studentClass}_${resolvedPaperId}`] = flags;
      logAttemptEvent(
        student.admission_no,
        studentClass,
        subject,
        resolvedPaperId,
        "answer_save",
        `answers=${Object.keys(studentAnswers).length};flags=${flags.length}`
      );
      return res.json({ success: true });
    }

    const attempt = await getDb(
      `SELECT started_at, duration_ms, paper_id FROM exam_attempts
       WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
      [student.admission_no, studentClass, subject, resolvedPaperId]
    );
    if (attempt && Date.now() >= attempt.started_at + attempt.duration_ms) {
      await finalizeExamAttempt(student.admission_no, studentClass, subject, attempt.paper_id);
      return res.status(403).json({
        success: false,
        code: "EXAM_EXPIRED",
        message: "The examination deadline has passed. Only answers saved before the deadline were submitted.",
        action: "Return to the dashboard to view your examination status.",
      });
    }
    const completed = await getDb(
      `SELECT 1 FROM completed_exams
       WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
         AND paper_id = ?`,
      [student.admission_no, subject, studentClass, resolvedPaperId]
    );
    if (completed) {
      return res.status(409).json({
        success: false,
        code: "ALREADY_SUBMITTED",
        message: "This examination has already been submitted.",
        action: "Return to the student dashboard.",
      });
    }
    return res.status(403).json({
      success: false,
      code: "EXAM_ATTEMPT_NOT_FOUND",
      message: "This examination progress record could not be found.",
      action: "Return to the dashboard and reopen the examination.",
    });
  } catch (error) {
    console.error("Student exam progress save failed:", error);
    return res.status(500).json({
      success: false,
      code: "PROGRESS_SAVE_FAILED",
      message: "Your answers and flags could not be saved to the examination record.",
      action: "Keep the examination open and restore the network connection before continuing.",
    });
  }
});

app.post(["/submit-results", "/periodic-test/submit-results"], async (req, res) => {
  if (!req.session.student) {
    return res.status(401).json({
      success: false,
      code: "LOGIN_REQUIRED",
      message: "Your student login session has ended.",
      action: "Return to the login page and log in again.",
    });
  }

  const { subject, studentAnswers } = req.body;
  let paperId = req.body.paperId;
  const student = req.session.student;
  const studentClass = student.class;
  if (typeof subject !== "string" || !subject.trim() ||
      (paperId != null && typeof paperId !== "string")) {
    return res.status(400).json({
      success: false,
      code: "INVALID_EXAM_IDENTITY",
      message: "The examination subject or paper identity is missing.",
      action: "Return to the dashboard and reopen the correct examination.",
    });
  }

  let offeredSubjects;
  try {
    offeredSubjects = JSON.parse(student.subjects || "[]");
  } catch (error) {
    console.error("Student subject list is invalid during submission:", error);
    return res.status(500).json({
      success: false,
      code: "STUDENT_RECORD_INVALID",
      message: "Your subject registration could not be verified.",
      action: "Contact the administrator before retrying.",
    });
  }
  if (!Array.isArray(offeredSubjects) ||
      !offeredSubjects.some((name) => subjectNamesMatch(name, subject))) {
    return res.status(403).json({
      success: false,
      code: "SUBJECT_NOT_OFFERED",
      message: "This subject is not assigned to your student record.",
      action: "Contact the administrator to confirm your subject registration.",
    });
  }

  try {
    if (!paperId?.trim()) {
      paperId = await resolveActiveStudentExamPaperId(student, subject);
    }
    if (!paperId) {
      return res.status(400).json({
        success: false,
        code: "INVALID_EXAM_IDENTITY",
        message: "The active examination paper could not be identified.",
        action: "Return to the dashboard and reopen the correct examination.",
      });
    }
    const attempt = await getDb(
      `SELECT started_at, duration_ms, paper_id FROM exam_attempts
       WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE AND paper_id = ?`,
      [student.admission_no, studentClass, subject, paperId]
    );
    if (!attempt) {
      const completed = await getDb(
        `SELECT 1 FROM completed_exams
         WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
           AND paper_id = ?`,
        [student.admission_no, subject, studentClass, paperId]
      );
      if (completed) {
        return res.status(409).json({
          success: false,
          code: "ALREADY_SUBMITTED",
          message: "This examination already has a saved submission.",
          action: "Return to the student dashboard.",
        });
      }
      return res.status(403).json({
        success: false,
        code: "EXAM_NOT_STARTED",
        message: "This examination was not started from the student dashboard.",
        action: "Return to the dashboard and start the examination again.",
      });
    }

    if (Date.now() >= attempt.started_at + attempt.duration_ms) {
      const result = await finalizeExamAttempt(
        student.admission_no,
        studentClass,
        subject,
        attempt.paper_id,
        { submissionMode: req.body.automatic === true ? "automatic" : "manual" }
      );
      if (result?.score !== undefined) {
        delete req.session[`start_${subject}_${studentClass}_${paperId}`];
        delete req.session[`duration_${subject}_${paperId}`];
        return res.json({ success: true, score: result.score, automatic: true });
      }
      return res.status(409).json({
        success: false,
        code: "ALREADY_SUBMITTED",
        message: "This examination has already been finalized.",
        action: "Return to the student dashboard.",
      });
    }

    if (!studentAnswers || typeof studentAnswers !== "object" || Array.isArray(studentAnswers)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ANSWERS",
        message: "The submitted answer data is not in the expected format.",
        action: "Return to the examination and review your selected answers.",
      });
    }

    const activePeriodicTest = await getDb(
      `SELECT paper_id FROM periodic_test_papers
       WHERE paper_id = ? AND class = ? AND subject = ? COLLATE NOCASE
         AND is_active = 1 AND lifecycle_status = 'approved'`,
      [paperId, studentClass, subject]
    );
    const activeExam = activePeriodicTest ? null : await getDb(
      `SELECT is_active, paper_id FROM active_exams WHERE subject = ? COLLATE NOCASE AND class = ?`,
      [subject, studentClass]
    );
    if (!activePeriodicTest &&
        (!activeExam || activeExam.is_active !== 1 || activeExam.paper_id !== paperId)) {
      return res.status(403).json({
        success: false,
        code: "EXAM_INACTIVE",
        message: "This examination is not currently active.",
        action: "Return to the dashboard and contact the administrator.",
      });
    }

    const submittedAt = Date.now();
    const save = await runDb(
      `UPDATE exam_attempts SET answers = ?, updated_at = ?
       WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE
         AND paper_id = ?
         AND started_at + duration_ms > ?`,
      [
        JSON.stringify(studentAnswers),
        submittedAt,
        student.admission_no,
        studentClass,
        subject,
        paperId,
        submittedAt,
      ]
    );
    if (!save.changes) {
      const result = await finalizeExamAttempt(
        student.admission_no,
        studentClass,
        subject,
        attempt.paper_id
      );
      if (result?.score !== undefined) {
        return res.json({ success: true, score: result.score, automatic: true });
      }
      return res.status(409).json({
        success: false,
        code: "ALREADY_SUBMITTED",
        message: "This examination has already been finalized.",
        action: "Return to the student dashboard.",
      });
    }

    const result = await finalizeExamAttempt(
      student.admission_no,
      studentClass,
      subject,
      attempt.paper_id
    );
    if (result?.score === undefined) {
      return res.status(409).json({
        success: false,
        code: "ALREADY_SUBMITTED",
        message: "This examination has already been finalized.",
        action: "Return to the student dashboard.",
      });
    }
    delete req.session[`start_${subject}_${studentClass}_${paperId}`];
    delete req.session[`duration_${subject}_${paperId}`];
    delete req.session[`answers_${subject}_${studentClass}_${paperId}`];
    delete req.session[`flags_${subject}_${studentClass}_${paperId}`];
    return res.json({ success: true, score: result.score });
  } catch (error) {
    console.error("Exam submission processing failed:", error);
    return res.status(500).json({
      success: false,
      code: "SUBMISSION_PROCESS_FAILED",
      message: "The server could not finalize the examination.",
      action: "Keep this page open and retry. Contact the administrator if the problem continues.",
    });
  }
});
// --- ADMIN CONTROL API ---

// 2. Check Student Finished Exams


}

module.exports = { registerStudentRoutes };
