const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeBankQuestionRules,
  pickConstrainedQuestions,
} = require("../lib/bank-question-selection");

const noShuffle = (items) => items.slice();

function question(id, topic, difficulty, status = "approved") {
  return {
    questionId: String(id),
    text: `Question ${id}`,
    options: ["A", "B", "C", "D"],
    correct: 0,
    topic,
    difficulty,
    status,
  };
}

test("normalizes exact topic quotas and difficulty counts", () => {
  assert.deepEqual(
    normalizeBankQuestionRules(5, { Algebra: "2", Geometry: 1 }, { Easy: 2, Medium: 2 }),
    {
      topicQuotas: { Algebra: 2, Geometry: 1 },
      difficultyRules: { Easy: 2, Medium: 2 },
    }
  );
});

test("selects only approved questions while satisfying topic and difficulty rules", () => {
  const candidates = [
    question(1, "Algebra", "Easy"),
    question(2, "Algebra", "Medium"),
    question(3, "Algebra", "Difficult"),
    question(4, "Geometry", "Easy"),
    question(5, "Geometry", "Medium"),
    question(6, "Geometry", "Difficult"),
    question(7, "Statistics", "Easy"),
    question(8, "Statistics", "Medium"),
    question(9, "Algebra", "Easy", "draft"),
    question(10, "Geometry", "Medium", "pending_review"),
  ];

  const selected = pickConstrainedQuestions(
    candidates,
    5,
    { Algebra: 2, Geometry: 1 },
    { Easy: 2, Medium: 2 },
    noShuffle
  );
  assert.equal(selected.length, 5);
  assert.ok(selected.every((item) => item.status === "approved"));
  assert.equal(selected.filter((item) => item.topic === "Algebra").length, 2);
  assert.equal(selected.filter((item) => item.topic === "Geometry").length, 1);
  assert.equal(selected.filter((item) => item.difficulty === "Easy").length, 2);
  assert.equal(selected.filter((item) => item.difficulty === "Medium").length, 2);
  assert.deepEqual(
    selected.map((item) => Number(item.questionId)),
    selected.map((item) => Number(item.questionId)).slice().sort((first, second) => first - second)
  );
});

test("reports when approved questions cannot satisfy overlapping rules", () => {
  const candidates = [
    question(1, "Algebra", "Medium"),
    question(2, "Algebra", "Medium"),
    question(3, "Geometry", "Easy"),
    question(4, "Geometry", "Easy"),
  ];
  assert.throws(
    () => pickConstrainedQuestions(candidates, 2, { Algebra: 2 }, { Easy: 2 }, noShuffle),
    /cannot both be satisfied/
  );
});

test("rejects malformed or oversized rule totals", () => {
  assert.throws(
    () => normalizeBankQuestionRules(2, { Algebra: 3 }, {}),
    /topic quota total/
  );
  assert.throws(
    () => normalizeBankQuestionRules(2, {}, { Unknown: 1 }),
    /invalid category/
  );
  assert.throws(
    () => normalizeBankQuestionRules(2, { Algebra: -1 }, {}),
    /whole numbers/
  );
});
