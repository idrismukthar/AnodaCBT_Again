function registerQuestionBankRoutes({ app, requireStaff, requireSuperadmin, allDb, getDb, runDb }) {
  app.get("/setter/api/banks", requireStaff, async (req, res) => {
    const staff = req.session.teacher;
    try {
      const banks = staff.role === "superadmin"
        ? await allDb(`SELECT b.*, s.full_name, s.username,
               (SELECT COUNT(*) FROM questions q WHERE q.bank_id = b.id) AS question_count
             FROM question_banks b
             LEFT JOIN staff s ON s.id = b.owner_staff_id
             WHERE b.status != 'archived'
             ORDER BY b.updated_at DESC`)
        : await allDb(
            `SELECT DISTINCT b.*, s.full_name, s.username,
               (SELECT COUNT(*) FROM questions q WHERE q.bank_id = b.id) AS question_count
             FROM question_banks b
             LEFT JOIN staff s ON s.id = b.owner_staff_id
             LEFT JOIN question_bank_permissions p ON p.bank_id = b.id AND p.staff_id = ?
             WHERE b.status != 'archived'
               AND (b.owner_staff_id = ? OR b.sharing_scope = 'school' OR p.id IS NOT NULL)
             ORDER BY b.updated_at DESC`,
            [staff.id, staff.id]
          );
      return res.json({ success: true, banks });
    } catch (error) {
      console.error("Question bank list failed:", error);
      return res.status(500).json({ success: false, message: "Question banks could not be loaded." });
    }
  });

  app.post("/setter/api/banks", requireStaff, async (req, res) => {
    const staff = req.session.teacher;
    const name = String(req.body.name || "").trim();
    const sharingScope = ["private", "shared", "school"].includes(req.body.sharingScope)
      ? req.body.sharingScope
      : "private";
    if (!name || name.length > 120) {
      return res.status(400).json({ success: false, message: "Bank name is required (maximum 120 characters)." });
    }
    try {
      const result = await runDb(
        `INSERT INTO question_banks (name, description, owner_staff_id, sharing_scope)
         VALUES (?, ?, ?, ?)`,
        [name, String(req.body.description || "").trim(), staff.id, sharingScope]
      );
      return res.status(201).json({ success: true, bankId: result.lastID });
    } catch (error) {
      console.error("Question bank creation failed:", error);
      return res.status(500).json({ success: false, message: "The question bank could not be created." });
    }
  });

  async function canAccessQuestionBank(bankId, staff) {
    const bank = await getDb(`SELECT * FROM question_banks WHERE id = ?`, [bankId]);
    if (!bank) return null;
    if (staff.role === "superadmin" || bank.owner_staff_id === staff.id ||
        bank.sharing_scope === "school") return bank;
    const permission = await getDb(
      `SELECT 1 FROM question_bank_permissions WHERE bank_id = ? AND staff_id = ?`,
      [bankId, staff.id]
    );
    return bank.sharing_scope === "shared" && permission ? bank : null;
  }

  app.get("/setter/api/banks/:bankId/questions", requireStaff, async (req, res) => {
    const staff = req.session.teacher;
    const bankId = Number(req.params.bankId);
    try {
      const bank = await canAccessQuestionBank(bankId, staff);
      if (!bank) return res.status(403).json({ success: false, message: "This bank is not accessible." });
      const search = String(req.query.search || "").trim();
      const difficulty = String(req.query.difficulty || "").trim();
      const status = String(req.query.status || "").trim();
      const topic = String(req.query.topic || "").trim();
      const where = ["q.bank_id = ?"];
      const params = [bankId];
      if (search) { where.push("q.question_text LIKE ?"); params.push(`%${search}%`); }
      if (difficulty) { where.push("q.difficulty = ?"); params.push(difficulty); }
      if (status) { where.push("q.status = ?"); params.push(status); }
      if (topic) { where.push("q.topic = ?"); params.push(topic); }
      const questions = await allDb(
        `SELECT q.*,
           (SELECT COUNT(*) FROM question_usage u WHERE u.question_id = q.id) AS usage_count
         FROM questions q
         WHERE ${where.join(" AND ")}
         ORDER BY q.updated_at DESC`,
        params
      );
      for (const question of questions) {
        question.options = await allDb(
          `SELECT option_order, option_text, is_correct
           FROM question_options WHERE question_id = ? ORDER BY option_order`,
          [question.id]
        );
      }
      return res.json({ success: true, bank, questions });
    } catch (error) {
      console.error("Question bank question list failed:", error);
      return res.status(500).json({ success: false, message: "Questions could not be loaded." });
    }
  });

  app.post("/setter/api/banks/:bankId/questions", requireStaff, async (req, res) => {
    const staff = req.session.teacher;
    const bankId = Number(req.params.bankId);
    try {
      const bank = await canAccessQuestionBank(bankId, staff);
      if (!bank) return res.status(403).json({ success: false, message: "This bank is not accessible." });
      if (staff.role !== "superadmin" && bank.owner_staff_id !== staff.id) {
        return res.status(403).json({ success: false, message: "Only the bank owner or superadmin can add questions." });
      }
      const text = String(req.body.questionText || "").trim();
      const options = Array.isArray(req.body.options) ? req.body.options.map((option) => String(option || "").trim()) : [];
      const correctIndex = Number(req.body.correctIndex);
      const marks = Number(req.body.marks);
      if (!text || options.length !== 4 || options.some((option) => !option) ||
          !Number.isSafeInteger(correctIndex) || correctIndex < 0 || correctIndex > 3 ||
          !Number.isFinite(marks) || marks <= 0 || marks > 100) {
        return res.status(400).json({ success: false, message: "Question text, four options, correct answer, and valid marks are required." });
      }
      if (!req.body.allowDuplicate) {
        const duplicateCandidates = await allDb(
          `SELECT id, question_text FROM questions
           WHERE bank_id = ? AND LOWER(TRIM(question_text)) = LOWER(TRIM(?))
           LIMIT 5`,
          [bankId, text]
        );
        if (duplicateCandidates.length) {
          return res.status(409).json({
            success: false,
            code: "DUPLICATE_QUESTIONS",
            candidates: duplicateCandidates,
            message: "A likely duplicate already exists in this bank.",
          });
        }
      }
      const initialStatus = req.body.status === "pending_review"
        ? "pending_review"
        : staff.role === "superadmin" && req.body.status === "approved"
          ? "approved"
          : "draft";
      await runDb("BEGIN IMMEDIATE");
      const result = await runDb(
        `INSERT INTO questions
         (bank_id, question_text, marks, subject, class, topic, subtopic, difficulty,
          question_type, tags, status, author_staff_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          bankId, text, marks,
          String(req.body.subject || "").trim() || null,
          String(req.body.className || "").trim() || null,
          String(req.body.topic || "").trim() || null,
          String(req.body.subtopic || "").trim() || null,
          ["Easy", "Medium", "Difficult"].includes(req.body.difficulty) ? req.body.difficulty : "Medium",
          String(req.body.questionType || "Objective").trim(),
          String(req.body.tags || "").trim() || null,
          initialStatus,
          staff.id,
        ]
      );
      for (let index = 0; index < options.length; index++) {
        await runDb(
          `INSERT INTO question_options (question_id, option_order, option_text, is_correct)
           VALUES (?, ?, ?, ?)`,
          [result.lastID, index, options[index], index === correctIndex ? 1 : 0]
        );
      }
      const tags = String(req.body.tags || "").split(",").map((tag) => tag.trim()).filter(Boolean);
      for (const tag of tags) {
        await runDb(
          `INSERT OR IGNORE INTO question_tags (question_id, tag) VALUES (?, ?)`,
          [result.lastID, tag]
        );
      }
      await runDb(
        `INSERT INTO question_versions (question_id, snapshot_json, changed_by)
         VALUES (?, ?, ?)`,
        [result.lastID, JSON.stringify(req.body), staff.id]
      );
      await runDb("COMMIT");
      return res.status(201).json({ success: true, questionId: result.lastID });
    } catch (error) {
      try { await runDb("ROLLBACK"); } catch (_) {}
      console.error("Reusable question creation failed:", error);
      return res.status(400).json({ success: false, message: error.message || "The question could not be added." });
    }
  });

  app.post("/setter/api/questions/:questionId/review", requireSuperadmin, async (req, res) => {
    const status = req.body.status;
    if (!["approved", "draft"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Review status must be approved or returned to draft.",
      });
    }
    try {
      await runDb("BEGIN IMMEDIATE");
      const question = await getDb(
        `SELECT * FROM questions WHERE id = ?`,
        [Number(req.params.questionId)]
      );
      if (!question) {
        await runDb("ROLLBACK");
        return res.status(404).json({ success: false, message: "Question not found." });
      }
      await runDb(
        `UPDATE questions
         SET status = ?, archived_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [status, question.id]
      );
      await runDb(
        `INSERT INTO question_versions (question_id, snapshot_json, changed_by)
         VALUES (?, ?, ?)`,
        [
          question.id,
          JSON.stringify({ ...question, reviewedStatus: status }),
          req.session.teacher.id,
        ]
      );
      await runDb("COMMIT");
      return res.json({ success: true, status });
    } catch (error) {
      try {
        await runDb("ROLLBACK");
      } catch (rollbackError) {
        console.error("Question review rollback failed:", rollbackError);
      }
      console.error("Question review failed:", error);
      return res.status(500).json({ success: false, message: "The question review could not be saved." });
    }
  });

  app.post("/setter/api/questions/:questionId/archive", requireStaff, async (req, res) => {
    const staff = req.session.teacher;
    try {
      const question = await getDb(
        `SELECT q.*, b.owner_staff_id FROM questions q
         LEFT JOIN question_banks b ON b.id = q.bank_id
         WHERE q.id = ?`,
        [Number(req.params.questionId)]
      );
      if (!question) return res.status(404).json({ success: false, message: "Question not found." });
      if (staff.role !== "superadmin" && question.owner_staff_id !== staff.id) {
        return res.status(403).json({ success: false, message: "You cannot archive this question." });
      }
      await runDb(
        `UPDATE questions SET status = 'archived', archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [question.id]
      );
      return res.json({ success: true });
    } catch (error) {
      console.error("Question archive failed:", error);
      return res.status(500).json({ success: false, message: "The question could not be archived." });
    }
  });


}

module.exports = { registerQuestionBankRoutes };
