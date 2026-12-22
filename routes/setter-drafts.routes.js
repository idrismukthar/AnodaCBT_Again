function registerSetterDraftRoutes({
  app,
  db,
  allDb,
  getDb,
  runDb,
  requireStaff,
  canAccessNewSetterDraft,
  getNewSetterDraftAccessScope,
  subjectLevelForClass,
  subjectNameIsValid,
  subjectNamesMatch,
}) {
  app.post("/setter/api/import-jobs", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      try {
        const importType = ["excel-bank", "excel-paper", "json-bank", "json-paper"].includes(req.body.importType)
          ? req.body.importType
          : "excel-paper";
        const counts = {
          validCount: Math.max(0, Number(req.body.validCount || 0)),
          invalidCount: Math.max(0, Number(req.body.invalidCount || 0)),
          duplicateCount: Math.max(0, Number(req.body.duplicateCount || 0)),
          skippedCount: Math.max(0, Number(req.body.skippedCount || 0)),
        };
        const status = ["preview", "confirmed", "completed", "failed", "partial"].includes(req.body.status)
          ? req.body.status
          : "preview";
        const result = await runDb(
          `INSERT INTO question_import_jobs
           (import_type, operator_staff_id, source_name, status, valid_count, invalid_count,
            duplicate_count, skipped_count, error_report, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            importType,
            staff.id,
            String(req.body.sourceName || "").slice(0, 255),
            status,
            counts.validCount,
            counts.invalidCount,
            counts.duplicateCount,
            counts.skippedCount,
            typeof req.body.errorReport === "string" ? req.body.errorReport : null,
            ["completed", "failed", "partial"].includes(status) ? new Date().toISOString() : null,
          ]
        );
        return res.status(201).json({ success: true, jobId: result.lastID });
      } catch (error) {
        console.error("Import job audit failed:", error);
        return res.status(500).json({ success: false, message: "The import audit could not be recorded." });
      }
    });
    
    app.get("/setter/api/import-jobs", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      try {
        const jobs = staff.role === "superadmin"
          ? await allDb(
              `SELECT j.*, s.full_name, s.username
               FROM question_import_jobs j
               LEFT JOIN staff s ON s.id = j.operator_staff_id
               ORDER BY j.created_at DESC LIMIT 100`
            )
          : await allDb(
              `SELECT j.*, s.full_name, s.username
               FROM question_import_jobs j
               LEFT JOIN staff s ON s.id = j.operator_staff_id
               WHERE j.operator_staff_id = ?
               ORDER BY j.created_at DESC LIMIT 100`,
              [staff.id]
            );
        return res.json({ success: true, jobs });
      } catch (error) {
        console.error("Import job list failed:", error);
        return res.status(500).json({ success: false, message: "Import history could not be loaded." });
      }
    });
    
    app.post("/setter/api/drafts", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      try {
        const result = await runDb(
          `INSERT INTO exam_drafts
           (owner_staff_id, paper_id, academic_session, term, class, subject, duration_minutes,
            maximum_marks, questions_json, status, revision_no, created_by, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'draft', 1, ?, ?)`,
          [
            staff.id,
            typeof req.body.paperId === "string" ? req.body.paperId : null,
            req.body.academicSession || null,
            req.body.term || null,
            req.body.className || null,
            req.body.subject || null,
            Number.isSafeInteger(Number(req.body.duration)) ? Number(req.body.duration) : null,
            Number.isFinite(Number(req.body.maximumMarks)) ? Number(req.body.maximumMarks) : null,
            staff.id,
            staff.id,
          ]
        );
        await runDb(
          `INSERT INTO exam_draft_revisions
           (draft_id, revision_no, snapshot_json, changed_by, change_reason)
           VALUES (?, 1, ?, ?, 'Draft created')`,
          [result.lastID, JSON.stringify(req.body), staff.id]
        );
        return res.status(201).json({ success: true, draftId: result.lastID, revisionNo: 1 });
      } catch (error) {
        console.error("Exam draft creation failed:", error);
        return res.status(500).json({ success: false, message: "The server draft could not be created." });
      }
    });
    
    app.get("/setter/api/drafts", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      try {
        const drafts = await allDb(
          staff.role === "superadmin"
            ? `SELECT d.*, s.full_name, s.username
               FROM exam_drafts d
               LEFT JOIN staff s ON s.id = d.owner_staff_id
               WHERE d.status != 'archived'
               ORDER BY d.updated_at DESC`
            : `SELECT d.*, s.full_name, s.username
               FROM exam_drafts d
               LEFT JOIN staff s ON s.id = d.owner_staff_id
               WHERE d.owner_staff_id = ? AND d.status != 'archived'
               ORDER BY d.updated_at DESC`,
          staff.role === "superadmin" ? [] : [staff.id]
        );
        return res.json({ success: true, drafts });
      } catch (error) {
        console.error("Exam draft list failed:", error);
        return res.status(500).json({ success: false, message: "Drafts could not be loaded." });
      }
    });
    
    app.get("/setter/api/drafts/:draftId", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      try {
        const draft = await getDb(`SELECT * FROM exam_drafts WHERE id = ?`, [Number(req.params.draftId)]);
        if (!draft) return res.status(404).json({ success: false, message: "Draft not found." });
        if (staff.role !== "superadmin" && draft.owner_staff_id !== staff.id) {
          return res.status(403).json({ success: false, message: "You do not own this draft." });
        }
        return res.json({
          success: true,
          draft,
          snapshot: JSON.parse(draft.questions_json || "[]"),
        });
      } catch (error) {
        console.error("Exam draft load failed:", error);
        return res.status(500).json({ success: false, message: "The draft could not be loaded." });
      }
    });
    
    app.put("/setter/api/drafts/:draftId", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      const draftId = Number(req.params.draftId);
      const requestedRevision = Number(req.body.revisionNo);
      try {
        await runDb("BEGIN IMMEDIATE");
        const draft = await getDb(`SELECT * FROM exam_drafts WHERE id = ?`, [draftId]);
        if (!draft) {
          await runDb("ROLLBACK");
          return res.status(404).json({ success: false, message: "Draft not found." });
        }
        if (staff.role !== "superadmin" && draft.owner_staff_id !== staff.id) {
          await runDb("ROLLBACK");
          return res.status(403).json({ success: false, message: "You do not own this draft." });
        }
        if (!Number.isSafeInteger(requestedRevision) || requestedRevision !== draft.revision_no) {
          await runDb("ROLLBACK");
          return res.status(409).json({
            success: false,
            code: "REVISION_CONFLICT",
            message: `This draft changed to revision ${draft.revision_no}. Reload it before continuing.`,
            revisionNo: draft.revision_no,
          });
        }
        if (!["draft", "changes_requested"].includes(draft.status)) {
          await runDb("ROLLBACK");
          return res.status(409).json({ success: false, message: "Submitted or published drafts cannot be autosaved." });
        }
    
        const questions = Array.isArray(req.body.questions)
          ? normalizeExamQuestions(req.body.questions)
          : [];
        const maximumMarks = calculateMaximumMarks(questions);
        if (req.body.maximumMarks !== undefined && Number(req.body.maximumMarks) !== maximumMarks) {
          await runDb("ROLLBACK");
          return res.status(400).json({ success: false, message: "Maximum marks do not match the question marks." });
        }
        const nextRevision = draft.revision_no + 1;
        const snapshot = JSON.stringify({
          academicSession: req.body.academicSession || null,
          term: req.body.term || null,
          className: req.body.className || null,
          subject: req.body.subject || null,
          duration: Number(req.body.duration || 0),
          maximumMarks,
          questions,
        });
        await runDb(
          `UPDATE exam_drafts
           SET academic_session = ?, term = ?, class = ?, subject = ?, duration_minutes = ?,
               maximum_marks = ?, questions_json = ?, revision_no = ?, updated_at = CURRENT_TIMESTAMP,
               updated_by = ?
           WHERE id = ?`,
          [
            req.body.academicSession || null,
            req.body.term || null,
            req.body.className || null,
            req.body.subject || null,
            Number(req.body.duration || 0),
            maximumMarks,
            snapshot,
            nextRevision,
            staff.id,
            draftId,
          ]
        );
        await runDb(
          `INSERT INTO exam_draft_revisions
           (draft_id, revision_no, snapshot_json, changed_by, change_reason)
           VALUES (?, ?, ?, ?, ?)`,
          [draftId, nextRevision, snapshot, staff.id, req.body.changeReason || "Autosave"]
        );
        await runDb("COMMIT");
        return res.json({ success: true, revisionNo: nextRevision, maximumMarks });
      } catch (error) {
        try { await runDb("ROLLBACK"); } catch (_) {}
        console.error("Exam draft autosave failed:", error);
        return res.status(error.status || 400).json({
          success: false,
          message: error.message || "The draft could not be saved.",
        });
      }
    });
    
    app.post("/setter/api/drafts/:draftId/transition", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      const draftId = Number(req.params.draftId);
      const targetStatus = String(req.body.status || "");
      try {
        const draft = await getDb(`SELECT * FROM exam_drafts WHERE id = ?`, [draftId]);
        if (!draft) return res.status(404).json({ success: false, message: "Draft not found." });
        if (staff.role !== "superadmin" && draft.owner_staff_id !== staff.id) {
          return res.status(403).json({ success: false, message: "You do not own this draft." });
        }
    
        const allowedTeacher = draft.status === "draft" && targetStatus === "submitted_for_review";
        const allowedSuperadmin = staff.role === "superadmin" && (
          (draft.status === "submitted_for_review" && ["changes_requested", "approved"].includes(targetStatus)) ||
          (draft.status === "approved" && ["published", "draft"].includes(targetStatus)) ||
          (draft.status === "published" && targetStatus === "archived")
        );
        if (!allowedTeacher && !allowedSuperadmin) {
          return res.status(409).json({ success: false, message: "This draft transition is not allowed." });
        }
    
        await runDb("BEGIN IMMEDIATE");
        await runDb(
          `UPDATE exam_drafts SET status = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ? WHERE id = ?`,
          [targetStatus, staff.id, draftId]
        );
        await runDb(
          `INSERT INTO exam_approvals (draft_id, status, comments, actor_staff_id)
           VALUES (?, ?, ?, ?)`,
          [draftId, targetStatus, String(req.body.comments || "").trim(), staff.id]
        );
        await runDb("COMMIT");
        return res.json({ success: true, status: targetStatus });
      } catch (error) {
        try { await runDb("ROLLBACK"); } catch (_) {}
        console.error("Draft lifecycle transition failed:", error);
        return res.status(500).json({ success: false, message: "The draft status could not be changed." });
      }
    });
}

module.exports = { registerSetterDraftRoutes: registerSetterDraftRoutes };
