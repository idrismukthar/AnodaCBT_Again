const test = require("node:test");
const assert = require("node:assert/strict");
const { createExamPaperService } = require("../services/exam-paper.service");

function createServiceHarness({ activeExam = null, unfinishedAttempt = null, paper = null } = {}) {
  const statements = [];
  const runDb = async (sql, params = []) => {
    statements.push({ sql, params });
    return { changes: 1 };
  };
  const getDb = async (sql) => {
    if (sql.includes("FROM exam_papers")) return paper;
    if (sql.includes("FROM active_exams")) return activeExam;
    if (sql.includes("FROM exam_attempts")) return unfinishedAttempt;
    return null;
  };
  const cache = new Map([["cache-key", { paperId: "paper-1" }]]);
  const errors = [];
  const service = createExamPaperService({
    runDb,
    getDb,
    examPapers: cache,
    logger: { error: (...args) => errors.push(args) },
  });
  return { ...service, statements, cache, errors };
}

test("deleting an unused paper is transactional and evicts its cached copy", async () => {
  const harness = createServiceHarness({
    paper: { paper_id: "paper-1", class: "JSS1", subject: "Biology" },
  });
  const message = await harness.deleteExamPaperRecord("paper-1");
  assert.match(message, /Deleted Biology for JSS1/);
  assert.equal(harness.statements[0].sql, "BEGIN IMMEDIATE");
  assert.equal(harness.statements.at(-1).sql, "COMMIT");
  assert.equal(harness.cache.size, 0);
  assert.ok(harness.statements.some(({ sql }) => sql.includes("DELETE FROM exam_papers")));
});

test("an active or unfinished paper is protected and transaction is rolled back", async () => {
  for (const options of [{ activeExam: {} }, { unfinishedAttempt: {} }]) {
    const harness = createServiceHarness({
      paper: { paper_id: "paper-1", class: "JSS1", subject: "Biology" },
      ...options,
    });
    await assert.rejects(() => harness.deleteExamPaperRecord("paper-1"), { status: 409 });
    assert.equal(harness.statements.at(-1).sql, "ROLLBACK");
    assert.equal(harness.cache.size, 1);
  }
});
