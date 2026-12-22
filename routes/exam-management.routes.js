function registerExamManagementRoutes({
  app,
  db,
  allDb,
  getDb,
  runDb,
  requireSuperadmin,
  requireSuperadminPage,
  requireStaff,
  crypto,
  upload,
  getAcademicSessions,
  getCurrentAcademicSession,
  normalizeAcademicSession,
  subjectLevelForClass,
  subjectNameIsValid,
  subjectNamesMatch,
  calculateMaximumMarks,
  normalizeBankQuestionRules,
  pickConstrainedQuestions,
  persistExamPaperWithSubjectCheck,
  deleteExamPaperRecord,
  examPapers,
  secureShuffle,
  EXAM_TERMS,
}) {
  app.get("/admin/results", requireSuperadmin, (req, res) => {
    res.render("admin_results", {
      user: req.session.teacher,
      academicSessions: getAcademicSessions().reverse(),
      currentAcademicSession: getCurrentAcademicSession(),
    });
  });
  
  app.post("/admin/toggle-exam", requireSuperadmin, async (req, res) => {
    const { subject, studentClass, action, paperId } = req.body;
    if (!["activate", "deactivate"].includes(action)) {
      return res.status(400).json({ success: false, message: "Choose an exam activation or deactivation action." });
    }
    const is_active = action === "activate" ? 1 : 0;
  
    try {
      let paper = paperId
        ? [...examPapers.values()].find((item) => item.paperId === paperId)
        : null;
      if (!paperId && is_active) {
        paper = [...examPapers.values()].find((item) =>
          item.class === studentClass && subjectNamesMatch(item.subject, subject)
        );
      }
      if (paperId && (!paper ||
          paper.class !== studentClass ||
          !subjectNamesMatch(paper.subject, subject))) {
        return res.status(400).json({
          success: false,
          message: "Choose a saved exam paper that matches the selected subject and class.",
        });
      }
      if (is_active && !paper) {
        return res.status(400).json({
          success: false,
          message: "Save an exam paper for this subject and class before activating it.",
        });
      }
      if (is_active) {
        const savedPaper = await getDb(
          `SELECT lifecycle_status FROM exam_papers WHERE paper_id = ?`,
          [paper.paperId]
        );
        if (!savedPaper || !["approved", "active"].includes(savedPaper.lifecycle_status)) {
          return res.status(409).json({
            success: false,
            message: "Approve this examination in the exam control list before activating it.",
          });
        }
      }
      const isRegistered = await new Promise((resolve, reject) => {
        ensureSubjectForClass(studentClass, subject, (error, registered) => {
          if (error) return reject(error);
          resolve(registered);
        });
      });
      if (!isRegistered) {
        return res.status(400).json({
          success: false,
          message: "That subject is not registered for the selected class level.",
        });
      }
      if (is_active) {
        const unfinishedAttempt = await getDb(
          `SELECT paper_id FROM exam_attempts
           WHERE class = ? AND subject = ? COLLATE NOCASE
             AND paper_id IS NOT NULL AND paper_id != ?
           LIMIT 1`,
          [studentClass, subject, paper.paperId]
        );
        if (unfinishedAttempt) {
          return res.status(409).json({
            success: false,
            message: "Students still have an unfinished attempt for another term's paper. Let it finalize before activating this paper.",
          });
        }
      }
      const selectedPaperId = paper?.paperId || null;
      const previousActivePaper = is_active
        ? await getDb(
          `SELECT paper_id FROM active_exams
           WHERE subject = ? COLLATE NOCASE AND class = ? AND is_active = 1`,
          [subject.trim(), studentClass]
        )
        : null;
      await runDb(
        `INSERT INTO active_exams (subject, class, is_active, paper_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(subject, class) DO UPDATE SET
           is_active = excluded.is_active,
           paper_id = CASE WHEN excluded.is_active = 1 THEN excluded.paper_id ELSE active_exams.paper_id END`,
        [subject.trim(), studentClass, is_active, selectedPaperId]
      );
      if (previousActivePaper?.paper_id &&
          previousActivePaper.paper_id !== selectedPaperId) {
        await runDb(
          `UPDATE exam_papers SET lifecycle_status = 'approved', updated_at = CURRENT_TIMESTAMP
           WHERE paper_id = ? AND lifecycle_status = 'active'`,
          [previousActivePaper.paper_id]
        );
      }
      if (paper) {
        await runDb(
          `UPDATE exam_papers SET lifecycle_status = ?, updated_at = CURRENT_TIMESTAMP
           WHERE paper_id = ?`,
          [is_active ? "active" : "approved", paper.paperId]
        );
      }
      return res.json({ success: true });
    } catch (error) {
      console.error("Exam status update failed:", error);
      return res.status(500).json({ success: false, message: "The examination status could not be updated." });
    }
  });

  app.post("/admin/api/papers/:paperId/approve", requireSuperadmin, async (req, res) => {
    try {
      const paper = await getDb(
        `SELECT paper_id, lifecycle_status FROM exam_papers WHERE paper_id = ?`,
        [req.params.paperId]
      );
      if (!paper) {
        return res.status(404).json({ success: false, message: "That examination paper was not found." });
      }
      if (paper.lifecycle_status !== "submitted_for_review") {
        return res.status(409).json({
          success: false,
          message: "Only papers submitted for review can be approved.",
        });
      }
      const result = await runDb(
        `UPDATE exam_papers
         SET lifecycle_status = 'approved', approved_at = ?, approved_by = ?, updated_at = CURRENT_TIMESTAMP
         WHERE paper_id = ? AND lifecycle_status = 'submitted_for_review'`,
        [new Date().toISOString(), req.session.teacher.id, paper.paper_id]
      );
      if (!result.changes) {
        return res.status(409).json({ success: false, message: "This paper has already changed status." });
      }
      return res.json({ success: true, lifecycleStatus: "approved" });
    } catch (error) {
      console.error("Examination approval failed:", error);
      return res.status(500).json({
        success: false,
        message: "The examination could not be approved.",
      });
    }
  });
  
  app.get("/admin/bulk-upload", requireSuperadminPage, (req, res) => {
    res.redirect("/setter?mode=bulk");
  });
  
  // --- 4. EXAM API ---
  app.post("/setter/api/papers/from-bank", requireStaff, async (req, res) => {
    const staff = req.session.teacher;
    try {
      const bankId = Number(req.body.bankId);
      const questionCount = Number(req.body.questionCount);
      const bank = await getDb(`SELECT * FROM question_banks WHERE id = ?`, [bankId]);
      if (!bank) return res.status(404).json({ success: false, message: "Question bank not found." });
      if (staff.role !== "superadmin" && bank.owner_staff_id !== staff.id &&
          bank.sharing_scope !== "school") {
        const permission = await getDb(
          `SELECT 1 FROM question_bank_permissions WHERE bank_id = ? AND staff_id = ?`,
          [bankId, staff.id]
        );
        if (!permission) return res.status(403).json({ success: false, message: "This bank is not accessible." });
      }
      if (!Number.isSafeInteger(questionCount) || questionCount < 1 || questionCount > 500) {
        return res.status(400).json({ success: false, message: "Question count must be between 1 and 500." });
      }
      const bankRules = normalizeBankQuestionRules(
        questionCount,
        req.body.topicQuotas,
        req.body.difficultyRules
      );
      const rows = await allDb(
        `SELECT q.*, o.option_order, o.option_text, o.is_correct
         FROM questions q
         LEFT JOIN question_options o ON o.question_id = q.id
         WHERE q.bank_id = ? AND q.status = 'approved'
         ORDER BY q.id, o.option_order`,
        [bankId]
      );
      const grouped = new Map();
      rows.forEach((row) => {
        if (!grouped.has(row.id)) grouped.set(row.id, { question: row, options: [] });
        if (row.option_order !== null) grouped.get(row.id).options[row.option_order] = row.option_text;
        if (row.is_correct) grouped.get(row.id).correct = row.option_order;
      });
      const pool = [...grouped.values()].map((item) => ({
        questionId: String(item.question.id),
        text: item.question.question_text,
        options: item.options,
        correct: item.correct,
        marks: Number(item.question.marks || 1),
        image: "",
        topic: item.question.topic || "",
        difficulty: item.question.difficulty || "Medium",
        status: item.question.status,
      }));
      if (pool.length < questionCount) {
        return res.status(400).json({
          success: false,
          code: "INSUFFICIENT_QUESTIONS",
          message: `The bank has ${pool.length} approved questions but ${questionCount} are required.`,
        });
      }
      let questions;
      try {
        questions = pickConstrainedQuestions(
          pool,
          questionCount,
          bankRules.topicQuotas,
          bankRules.difficultyRules,
          req.body.shuffleQuestions ? secureShuffle : (items) => items
        );
      } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
      }
      const maximumMarks = calculateMaximumMarks(
        questions.map((question) => ({ marks: question.marks }))
      );
      const paper = await persistExamPaperWithSubjectCheck({
        academicSession: req.body.academicSession,
        term: req.body.term,
        studentClass: req.body.className,
        subject: req.body.subject,
        duration: Number(req.body.duration),
        maximumMarks,
        questions: questions.map((question) => ({
          ...question,
          questionId: crypto.randomUUID(),
        })),
        lifecycleStatus: staff.role === "superadmin" ? "approved" : "submitted_for_review",
        approvedBy: staff.role === "superadmin" ? staff.id : null,
      });
      await runDb(
        `INSERT INTO exam_question_rules
         (paper_id, bank_id, question_count, shuffle_questions, shuffle_options, topic_quotas, difficulty_rules)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          paper.paperId,
          bankId,
          questionCount,
          req.body.shuffleQuestions ? 1 : 0,
          req.body.shuffleOptions ? 1 : 0,
          JSON.stringify(bankRules.topicQuotas),
          JSON.stringify(bankRules.difficultyRules),
        ]
      );
      return res.status(201).json({ success: true, paperId: paper.paperId, maximumMarks });
    } catch (error) {
      console.error("Bank paper creation failed:", error);
      return res.status(error.status || 400).json({ success: false, message: error.message || "The bank paper could not be created." });
    }
  });
  
  app.post("/admin/save-exam-file", requireSuperadmin, async (req, res) => {
    const { academicSession, term, subject, className, examData } = req.body;
    try {
      const paper = await persistExamPaperWithSubjectCheck({
        academicSession,
        term,
        studentClass: className,
        subject,
        duration: Number(examData?.duration),
        questions: examData?.questions,
        maximumMarks: examData?.maximumMarks,
      });
      res.json({ success: true, paperId: paper.paperId });
    } catch (error) {
      console.error("Exam paper save failed:", error);
      res.status(error.status || 400).json({ success: false, message: error.message });
    }
  });
  
  app.get("/admin/my-exams", requireSuperadmin, (req, res) => {
    db.all(
      `SELECT paper_id, academic_session, term, class, subject, duration_minutes, source_filename, updated_at
       FROM exam_papers
       ORDER BY academic_session, term, class, subject COLLATE NOCASE`,
      (error, papers) => {
        if (error) {
          console.error("Exam library load failed:", error);
          return res.status(500).json({ success: false, message: "The exam library could not be loaded." });
        }
        res.json(papers.map((paper) => ({
          paperId: paper.paper_id,
          academicSession: paper.academic_session,
          term: paper.term,
          className: paper.class,
          subject: paper.subject,
          duration: paper.duration_minutes,
          fileName: paper.source_filename,
          displayName: `${paper.academic_session} · ${paper.term.replace("_", " ")} · ${paper.class} · ${paper.subject}`,
          updatedAt: paper.updated_at,
        })));
      }
    );
  });
  
  app.get("/admin/api/papers/:paperId", requireSuperadmin, async (req, res) => {
    try {
      const paper = [...examPapers.values()].find((item) => item.paperId === req.params.paperId);
      if (!paper) {
        return res.status(404).json({ success: false, message: "That exam paper was not found." });
      }
      return res.json({
        success: true,
        paperId: paper.paperId,
        academicSession: paper.academicSession,
        term: paper.term,
        className: paper.class,
        subject: paper.subject,
        duration: paper.durationMinutes,
        questions: paper.questions,
      });
    } catch (error) {
      console.error("Exam paper load failed:", error);
      return res.status(500).json({ success: false, message: "The exam paper could not be loaded." });
    }
  });
  
  app.get("/admin/api/papers/:paperId/download", requireSuperadmin, async (req, res) => {
    const paper = [...examPapers.values()].find((item) => item.paperId === req.params.paperId);
    if (!paper) {
      return res.status(404).json({ success: false, message: "That exam paper was not found." });
    }
    const safeSubject = paper.subject.replace(/[^A-Za-z0-9_-]+/g, "_");
    const filename = `${paper.academicSession.replace("/", "-")}_${paper.term}_${paper.class}_${safeSubject}.json`;
    res.set({
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    });
    return res.send(JSON.stringify({
      schemaVersion: 1,
      paperId: paper.paperId,
      academicSession: paper.academicSession,
      term: paper.term,
      class: paper.class,
      subject: paper.subject,
      durationMinutes: paper.durationMinutes,
      questions: paper.questions,
    }, null, 2));
  });
  
  app.delete("/admin/api/papers/:paperId", requireSuperadmin, async (req, res) => {
    try {
      const message = await deleteExamPaperRecord(req.params.paperId);
      return res.json({ success: true, message });
    } catch (error) {
      console.error("Exam paper deletion failed:", error);
      return res.status(error.status || 500).json({
        success: false, message: error.status ? error.message : "The exam paper could not be deleted.",
      });
    }
  });
  
  app.post("/admin/api/papers", requireSuperadmin, async (req, res) => {
    const { paperId, academicSession, term, className, subject, duration, questions, maximumMarks } = req.body;
    if (req.body.schemaVersion !== undefined && Number(req.body.schemaVersion) !== 1) {
      return res.status(400).json({
        success: false,
        message: "Unsupported JSON schema version. Supported version: 1.",
      });
    }
    try {
      const paper = await persistExamPaperWithSubjectCheck({
        paperId,
        academicSession,
        term,
        studentClass: className,
        subject,
        duration: Number(duration),
        questions,
        maximumMarks,
      });
      return res.json({ success: true, paperId: paper.paperId });
    } catch (error) {
      console.error("JSON exam paper save failed:", error);
      return res.status(error.status || 400).json({
        success: false,
        message: error.message || "The exam paper could not be saved.",
      });
    }
  });
  
  app.post("/admin/api/papers/template", requireSuperadmin, async (req, res) => {
    const { academicSession, term, className, subject, duration, questionCount } = req.body;
    let normalizedAcademicSession;
    try {
      normalizedAcademicSession = normalizeAcademicSession(academicSession || getCurrentAcademicSession());
    } catch (error) {
      return res.status(400).json({ success: false, message: error.message });
    }
    const normalizedTerm = EXAM_TERMS.get(String(term || "").trim().toLocaleLowerCase());
    const count = Number(questionCount);
    if (!normalizedTerm ||
        !subjectLevelForClass(className) ||
        !subjectNameIsValid(subject) ||
        !Number.isSafeInteger(Number(duration)) ||
        Number(duration) < 1 ||
        Number(duration) > 300 ||
        !Number.isSafeInteger(count) ||
        count < 1 ||
        count > 500) {
      return res.status(400).json({
        success: false,
        message: "Choose a valid term, class, subject, duration, and question count (1–500).",
      });
    }
  
    try {
      const questions = Array.from({ length: count }, () => ({
        questionId: crypto.randomUUID(),
        text: "",
        options: ["", "", "", ""],
        correct: null,
        marks: 1,
        image: "",
      }));
      const template = {
        schemaVersion: 1,
        paperId: null,
        academicSession: normalizedAcademicSession,
        term: normalizedTerm,
        class: className,
        subject: subject.trim(),
        durationMinutes: Number(duration),
        questions,
      };
      const filename = `${normalizedAcademicSession.replace("/", "-")}_${normalizedTerm}_${className}_${subject.trim().replace(/[^A-Za-z0-9_-]+/g, "_")}_template.json`;
      res.set({
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      });
      return res.send(JSON.stringify(template, null, 2));
    } catch (error) {
      console.error("JSON exam template creation failed:", error);
      return res.status(500).json({ success: false, message: "The JSON template could not be created." });
    }
  });
}

module.exports = { registerExamManagementRoutes };
