const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createScorecardSigning,
  scorecardSignaturesMatch,
  answerIndexForValue,
  scorecardAnswerRows,
} = require("../lib/scorecard-signing");

test("scorecard signing uses configured keys and stable result metadata", async () => {
  const signer = createScorecardSigning({
    getDb: async () => {
      throw new Error("Database key should not be used when a secret is configured.");
    },
    runDb: async () => {
      throw new Error("Database key should not be created when a secret is configured.");
    },
    getSigningSecret: () => "test-signing-key",
  });
  const metadata = {
    resultId: 7,
    admissionNo: "ST-7",
    studentName: "Sample Student",
    studentClass: "SSS1",
    term: "Second_term",
    subject: "Physics",
    paperFilename: "Second_term_SSS1_Physics.json",
    submittedAt: "2026-12-22 12:00:00",
    rawScore: 8,
    totalQuestions: 2,
    weightedScore: 80,
  };
  const rows = [
    ["1", "Q1", "A. one", "A. one", "Correct"],
    ["2", "Q2", "No answer", "B. two", "Unanswered"],
  ];
  const firstSignature = await signer.signScorecard(metadata, rows);
  const secondSignature = await signer.signScorecard(metadata, rows);
  assert.equal(firstSignature, secondSignature);
  assert.equal(scorecardSignaturesMatch(firstSignature, secondSignature), true);
  assert.equal(scorecardSignaturesMatch(firstSignature, "0".repeat(64)), false);
  assert.equal(scorecardSignaturesMatch("invalid", firstSignature), false);
});

test("scorecard answer rows normalize indexes and retain existing display labels", () => {
  assert.equal(answerIndexForValue(0), 0);
  assert.equal(answerIndexForValue("2"), 2);
  assert.equal(answerIndexForValue("02"), null);
  assert.equal(answerIndexForValue(1.5), null);
  const rows = scorecardAnswerRows([
    { text: "Question one", options: ["Alpha", "Beta"], correct: 0 },
    { text: "Question two", options: ["Left", "Right"], correct: 1 },
  ], { 0: "0", 1: 9 });
  assert.deepEqual(rows, [
    ["1", "Question one", "A. Alpha", "A. Alpha", "Correct"],
    ["2", "Question two", "No answer", "B. Right", "Unanswered"],
  ]);
});
