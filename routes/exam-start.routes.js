const { recoverExamAttempt } = require("../lib/exam-attempt-recovery");

function registerExamStartRoutes({ app, db, subjectNamesMatch, ensureSubjectForClass, loadExamPaper, generateBankAttemptPaper, createPaperSnapshot, examTermFromFilename, finalizeExamAttempt, logAttemptEvent }) {
  app.get("/start-exam/:subject", (req, res) => {
    if (!req.session.student) return res.redirect("/");
  
    const subject = req.params.subject;
    const requestedPaperId = req.query.paperId;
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
        `SELECT is_active, paper_id FROM active_exams WHERE subject = ? COLLATE NOCASE AND class = ?`,
        [subject, studentClass],
        (activeErr, activeExam) => {
          if (activeErr) return res.status(500).send("Internal Server Error");
          if (!activeExam || activeExam.is_active !== 1) return res.status(403).send("This examination is not active.");
          if (requestedPaperId && requestedPaperId !== activeExam.paper_id) {
            return res.status(403).send("This examination paper is no longer active.");
          }
          db.get(
            `SELECT 1 FROM completed_exams
             WHERE admission_no = ? AND subject = ? COLLATE NOCASE AND class = ?
               AND paper_id = ?`,
            [req.session.student.admission_no, subject, studentClass, activeExam.paper_id],
            (completedErr, completed) => {
              if (completedErr) return res.status(500).send("Internal Server Error");
              if (completed) return res.status(409).send("This examination has already been submitted.");
              serveExam(activeExam.paper_id);
            }
          );
        }
      );
    });
  
    async function serveExam(paperId) {
      let paper;
      try {
        paper = loadExamPaper(studentClass, subject, null, paperId);
      } catch (err) {
        console.error("Student exam paper load failed:", err);
        return res.status(500).send("The examination paper could not be loaded. Contact the administrator.");
      }
  
      const now = Date.now();
      const durationMs = paper.durationMinutes * 60 * 1000;
      const student = req.session.student;
      let bankVariant = null;
      try {
        bankVariant = await generateBankAttemptPaper(paperId, student, subject);
      } catch (variantError) {
        console.error("Bank attempt variant could not be generated:", variantError);
        return res.status(400).send(variantError.message);
      }
      const snapshotPaper = bankVariant
        ? { examData: { questions: bankVariant.questions } }
        : paper;
      db.run(
        `INSERT OR IGNORE INTO exam_attempts
         (admission_no, class, subject, started_at, duration_ms, answers, flags, updated_at,
          paper_snapshot, paper_filename, paper_term, paper_id)
         VALUES (?, ?, ?, ?, ?, '{}', '[]', ?, ?, ?, ?, ?)`,
        [
          student.admission_no,
          studentClass,
          subject,
          now,
          durationMs,
          now,
          createPaperSnapshot(snapshotPaper),
          paper.fileName,
          paper.examData.term || examTermFromFilename(paper.fileName),
          paperId || paper.examData.paperId,
        ],
        function (insertErr) {
          if (insertErr) {
            console.error("Student exam attempt creation failed:", insertErr);
            return res.status(500).send("Unable to start or resume this examination.");
          }
          const createdAttempt = this.changes === 1;
          db.get(
            `SELECT started_at, duration_ms, answers, flags, current_index, updated_at,
                    paper_snapshot, paper_filename, paper_term, paper_id
             FROM exam_attempts
             WHERE admission_no = ? AND class = ? AND subject = ? COLLATE NOCASE
               AND paper_id = ?`,
            [student.admission_no, studentClass, subject, paperId],
            (attemptErr, attempt) => {
              if (attemptErr || !attempt) {
                console.error("Student exam attempt load failed:", attemptErr || "Attempt record missing.");
                return res.status(500).send("Unable to load your examination progress.");
              }
  
              let recoveredProgress;
              try {
                recoveredProgress = recoverExamAttempt(attempt, Date.now());
              } catch (progressErr) {
                console.error("Student exam progress data is invalid:", progressErr);
                return res.status(500).send("Your saved examination progress could not be read. Contact the administrator.");
              }
              const { answers: savedAnswers, flags: savedFlags } = recoveredProgress;

              const timeLeftMs = recoveredProgress.remainingMs;
              if (timeLeftMs === 0) {
                finalizeExamAttempt(student.admission_no, studentClass, subject, attempt.paper_id)
                  .then(() => res.redirect("/dashboard"))
                  .catch((finalizeErr) => {
                    console.error("Expired examination could not be finalized on resume:", finalizeErr);
                    res.status(500).send("Your expired examination could not be finalized. Contact the administrator.");
                  });
                return;
              }
  
              let questionSource = paper.examData.questions;
              if (attempt.paper_snapshot) {
                try {
                  const snapshot = JSON.parse(attempt.paper_snapshot);
                  if (!Array.isArray(snapshot.questions) || !snapshot.questions.length) {
                    throw new Error("The stored exam paper snapshot has no questions.");
                  }
                  questionSource = snapshot.questions;
                } catch (snapshotError) {
                  console.error("Student exam paper snapshot load failed:", snapshotError);
                  return res.status(500).send("Your saved examination paper could not be loaded.");
                }
              }
              const safeQuestions = questionSource.map(({ text, options, image }) => ({
                text,
                options,
                image: image || "",
              }));
              db.get(
                `SELECT status FROM active_sessions WHERE admission_no = ?`,
                [student.admission_no],
                (priorSessionErr, priorSession) => {
                  if (priorSessionErr) {
                    console.error("Prior live session lookup failed:", priorSessionErr);
                    return res.status(500).send("Unable to recover your live examination session.");
                  }
                  if (priorSession?.status === "disconnected") {
                    logAttemptEvent(
                      student.admission_no,
                      studentClass,
                      subject,
                      attempt.paper_id,
                      "connection_reconnected",
                      `exam reopened at ${new Date().toISOString()}`,
                      { role: "student", full_name: student.surname }
                    );
                  }
                  db.run(
                    `INSERT INTO active_sessions
                     (admission_no, surname, subject, lastSeen, class, status)
                     VALUES (?, ?, ?, ?, ?, 'active')
                     ON CONFLICT(admission_no) DO UPDATE SET
                       surname = excluded.surname,
                       subject = excluded.subject,
                       lastSeen = excluded.lastSeen,
                       class = excluded.class,
                       status = 'active'`,
                    [student.admission_no, student.surname, subject, Date.now(), studentClass],
                    (sessionErr) => {
                  if (sessionErr) {
                    console.error("Live exam session creation failed:", sessionErr);
                    return res.status(500).send("Unable to create the live examination session.");
                  }
                  req.session[`start_${subject}_${studentClass}_${paperId}`] = attempt.started_at;
                  req.session[`duration_${subject}_${paperId}`] = attempt.duration_ms;
                  req.session[`answers_${subject}_${studentClass}_${paperId}`] = savedAnswers;
                  req.session[`flags_${subject}_${studentClass}_${paperId}`] = savedFlags;
                  if (createdAttempt) {
                    logAttemptEvent(
                      student.admission_no,
                      studentClass,
                      subject,
                      attempt.paper_id,
                      "paper_assigned",
                      "paper snapshot assigned to this attempt",
                      { role: "system", full_name: "System" }
                    );
                    logAttemptEvent(
                      student.admission_no,
                      studentClass,
                      subject,
                      attempt.paper_id,
                      "attempt_started",
                      `started_at=${new Date(attempt.started_at).toISOString()}`,
                      { role: "student", full_name: student.surname }
                    );
                  } else {
                    logAttemptEvent(
                      student.admission_no,
                      studentClass,
                      subject,
                      attempt.paper_id,
                      "attempt_resumed",
                      `remaining_ms=${timeLeftMs}; saved_answers=${Object.keys(savedAnswers).length}`,
                      { role: "student", full_name: student.surname }
                    );
                  }
                  res.render("exam", {
                    student,
                    assessmentType: "examination",
                    assessmentLabel: "Examination",
                    returnUrl: "/dashboard",
                    timeLeft: timeLeftMs,
                    savedAnswers,
                    savedFlags,
                    savedCurrentIndex: recoveredProgress.currentIndex,
                    progressUpdatedAt: attempt.updated_at,
                    exam: {
                      subject,
                      paperId: attempt.paper_id,
                      questions: safeQuestions,
                      duration: paper.durationMinutes,
                    },
                  });
                    }
                  );
                }
              );
            }
          );
        }
      );
    }
  });
}

module.exports = { registerExamStartRoutes };
