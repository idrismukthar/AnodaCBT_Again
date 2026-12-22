const test = require("node:test");
const assert = require("node:assert/strict");
const {
  scorecardAnalyticsRows,
  scorecardDifferences,
} = require("../lib/scorecard-audit");

const headers = ["Question No.", "Question", "Student Answer", "Correct Answer", "Correct or Wrong"];

test("reports only changed scorecard metadata and answer cells", () => {
  const originalMetadata = {
    resultId: 7,
    admissionNo: "student-7",
    studentName: "Ada Student",
    studentClass: "SSS1",
    term: "Second_term",
    subject: "Biology",
    paperFilename: "biology.json",
    submittedAt: "2026-12-22 09:00:00",
    rawScore: 8,
    totalQuestions: 2,
    weightedScore: 8,
  };
  const fileMetadata = { ...originalMetadata, weightedScore: "80" };
  const originalAnswers = [
    ["1", "Cell structure?", "A. Cell", "A. Cell", "Correct"],
    ["2", "Plant tissue?", "B. Xylem", "A. Phloem", "Wrong"],
  ];
  const fileAnswers = [
    [...originalAnswers[0]],
    ["2", "Plant tissue?", "A. Phloem", "B. Phloem", "Wrong"],
  ];

  assert.deepEqual(
    scorecardDifferences(originalMetadata, fileMetadata, originalAnswers, fileAnswers, headers),
    [
      { field: "Weighted Score", original: "8", file: "80" },
      { field: "Question 2 · Student Answer", original: "B. Xylem", file: "A. Phloem" },
      { field: "Question 2 · Correct Answer", original: "A. Phloem", file: "B. Phloem" },
    ]
  );
});

test("reports added or removed answer rows", () => {
  const changes = scorecardDifferences({}, {}, [["1", "Q", "No answer", "A", "Unanswered"]], [], headers);

  assert.equal(changes.length, headers.length);
  assert.equal(changes[0].original, "1");
  assert.equal(changes[0].file, "(missing)");
});

test("summarizes answer accuracy, completion, and marks", () => {
  const rows = [
    ["1", "Question one", "A. One", "A. One", "Correct"],
    ["2", "Question two", "B. Two", "A. One", "Wrong"],
    ["3", "Question three", "No answer", "C. Three", "Unanswered"],
  ];

  assert.deepEqual(scorecardAnalyticsRows({
    studentName: "Ada Student",
    studentClass: "SSS1",
    session: "2026/2027",
    term: "Second_term",
    subject: "Biology",
    rawScore: 2,
    maximumMarks: 3,
    weightedScore: 2,
  }, rows), [
    ["Student answer analytics", "Ada Student · SSS1"],
    ["Session", "2026/2027"],
    ["Term", "Second_term"],
    ["Subject", "Biology"],
    ["Questions", 3],
    ["Answered", 2],
    ["Unanswered", 1],
    ["Correct", 1],
    ["Incorrect", 1],
    ["Accuracy", 0.5],
    ["Completion rate", 2 / 3],
    ["Raw marks", 2],
    ["Available marks", 3],
    ["Weighted score", 2],
  ]);
});

test("reports only changed analytics values", () => {
  const changes = scorecardDifferences(
    {},
    {},
    [],
    [],
    headers,
    [["Accuracy", 0.75], ["Weighted score", 32]],
    [["Accuracy", 0.75], ["Weighted score", 99]]
  );

  assert.deepEqual(changes, [
    { field: "Analytics · Weighted score", original: "32", file: "99" },
  ]);
});
