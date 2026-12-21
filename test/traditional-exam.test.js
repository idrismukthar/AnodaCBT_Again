const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeTraditionalQuestions,
  calculateMaximumMarks,
} = require("../lib/traditional-exam");
const {
  validateNewSetterConfiguration,
  remapShuffledOptions,
} = require("../lib/new-setter");

test("preserves question and option order and assigns existing-compatible default marks", () => {
  const questions = normalizeTraditionalQuestions([
    { text: "First", options: ["A", "B", "C", "D"], correct: 2 },
    { text: "Second", options: ["W", "X", "Y", "Z"], correct: 0, marks: 3 },
  ]);

  assert.equal(questions.length, 2);
  assert.equal(questions[0].text, "First");
  assert.deepEqual(questions[0].options, ["A", "B", "C", "D"]);
  assert.equal(questions[0].correct, 2);
  assert.equal(questions[0].marks, 1);
  assert.equal(questions[1].marks, 3);
  assert.notEqual(questions[0].questionId, questions[1].questionId);
});

test("calculates total marks from per-question marks", () => {
  const questions = [
    { marks: 2 },
    { marks: 4 },
    { marks: 1.5 },
  ];
  assert.equal(calculateMaximumMarks(questions), 7.5);
});

test("rejects missing options and invalid marks", () => {
  assert.throws(
    () => normalizeTraditionalQuestions([
      { text: "Bad", options: ["A", "", "C", "D"], correct: 0, marks: 2 },
    ]),
    /needs text/
  );
  assert.throws(
    () => normalizeTraditionalQuestions([
      { text: "Bad marks", options: ["A", "B", "C", "D"], correct: 0, marks: 0 },
    ]),
    /marks/i
  );
});

test("new setter rejects incompatible examination marks", () => {
  assert.throws(
    () => validateNewSetterConfiguration(100, 30, 61),
    /no more than 60/
  );
  assert.deepEqual(
    validateNewSetterConfiguration(100, 20, 60),
    { questionsAvailable: 100, questionsPerStudent: 20, totalMark: 60, marksPerQuestion: 3 }
  );
  assert.deepEqual(
    validateNewSetterConfiguration(51, 20, 30),
    { questionsAvailable: 51, questionsPerStudent: 20, totalMark: 30, marksPerQuestion: 1.5 }
  );
  assert.deepEqual(
    validateNewSetterConfiguration(51, 8, 30),
    { questionsAvailable: 51, questionsPerStudent: 8, totalMark: 30, marksPerQuestion: 3.75 }
  );
});

test("new setter remaps the correct answer after option shuffle", () => {
  const original = ["A", "B", "C", "D"];
  const remapped = remapShuffledOptions(original, 2, [3, 1, 0, 2]);
  assert.deepEqual(remapped.options, ["D", "B", "A", "C"]);
  assert.equal(remapped.correct, 3);
  assert.equal(remapped.options[remapped.correct], "C");
});
