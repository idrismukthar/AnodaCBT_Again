function createExamPaperService({ runDb, getDb, examPapers, logger = console }) {
  async function deleteExamPaperRecord(paperId) {
    await runDb("BEGIN IMMEDIATE");
    try {
      const paper = await getDb(
        `SELECT paper_id, class, subject FROM exam_papers WHERE paper_id = ?`,
        [paperId]
      );
      if (!paper) throw Object.assign(new Error("That exam paper was not found."), { status: 404 });

      const activeExam = await getDb(
        `SELECT 1 FROM active_exams WHERE paper_id = ? AND is_active = 1 LIMIT 1`,
        [paperId]
      );
      if (activeExam) {
        throw Object.assign(new Error("Turn off this exam before deleting its paper."), { status: 409 });
      }

      const unfinishedAttempt = await getDb(
        `SELECT 1 FROM exam_attempts WHERE paper_id = ? LIMIT 1`,
        [paperId]
      );
      if (unfinishedAttempt) {
        throw Object.assign(
          new Error("A student has an unfinished attempt for this paper. Wait for it to finish before deleting."),
          { status: 409 }
        );
      }

      await runDb(`UPDATE active_exams SET paper_id = NULL WHERE paper_id = ?`, [paperId]);
      await runDb(`DELETE FROM exam_sections WHERE paper_id = ?`, [paperId]);
      await runDb(`DELETE FROM exam_question_rules WHERE paper_id = ?`, [paperId]);
      await runDb(`DELETE FROM exam_paper_questions WHERE paper_id = ?`, [paperId]);
      await runDb(`DELETE FROM exam_papers WHERE paper_id = ?`, [paperId]);
      await runDb("COMMIT");
      for (const [key, cachedPaper] of examPapers) {
        if (cachedPaper.paperId === paperId) examPapers.delete(key);
      }
      return `Deleted ${paper.subject} for ${paper.class}. Existing student results were kept.`;
    } catch (error) {
      try {
        await runDb("ROLLBACK");
      } catch (rollbackError) {
        logger.error("Exam paper deletion rollback failed:", rollbackError);
      }
      throw error;
    }
  }

  return { deleteExamPaperRecord };
}

module.exports = { createExamPaperService };
