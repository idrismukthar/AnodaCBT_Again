const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const examTemplate = fs.readFileSync(
  path.join(__dirname, "..", "views", "exam.ejs"),
  "utf8"
);
const newSetterTemplate = fs.readFileSync(
  path.join(__dirname, "..", "views", "new-setter.ejs"),
  "utf8"
);
const setterTemplate = fs.readFileSync(
  path.join(__dirname, "..", "views", "setter.ejs"),
  "utf8"
);
const newSetterScript = fs.readFileSync(
  path.join(__dirname, "..", "public", "scripts", "new-setter.js"),
  "utf8"
);
const mathRenderingScript = fs.readFileSync(
  path.join(__dirname, "..", "public", "scripts", "math-rendering.js"),
  "utf8"
);
const serverSource = fs.readFileSync(
  path.join(__dirname, "..", "server.js"),
  "utf8"
);
const studentRoutes = fs.readFileSync(
  path.join(__dirname, "..", "routes", "student.routes.js"),
  "utf8"
);

test("exam question and option content is inserted as text and math output is sanitized", () => {
  assert.match(examTemplate, /questionText\.textContent\s*=\s*String\(question\.text\s*\?\?\s*""\)/);
  assert.match(examTemplate, /text\.textContent\s*=\s*String\(option\s*\?\?\s*""\)/);
  assert.doesNotMatch(examTemplate, /(?:questionText|text)\.innerHTML\s*=/);
  assert.match(examTemplate, /paths:\s*\{\s*ui:\s*"\/mathjax\/ui"\s*\}/);
  assert.match(examTemplate, /load:\s*\["\[ui\]\/safe"\]/);
  assert.match(examTemplate, /javascript:\s*false/);
  assert.match(examTemplate, /file:\s*false/);
});

test("setter previews retain safe text insertion and invoke local MathJax", () => {
  for (const template of [newSetterTemplate, setterTemplate]) {
    assert.match(template, /paths:\s*\{\s*ui:\s*"\/mathjax\/ui"\s*\}/);
    assert.match(template, /load:\s*\["\[ui\]\/safe"\]/);
    assert.match(template, /src="\/scripts\/math-rendering\.js"/);
  }
  assert.match(newSetterScript, /title\.textContent\s*=/);
  assert.match(newSetterScript, /line\.textContent\s*=/);
  assert.match(newSetterScript, /typesetMathSafely\(elements\.questionList\)/);
  assert.match(newSetterScript, /typesetMathSafely\(elements\.previewContent\)/);
  assert.match(setterTemplate, /window\.typesetMathSafely\(preview\)/);
  assert.match(mathRenderingScript, /mathJax\.typesetPromise\(roots\)/);
  assert.doesNotMatch(newSetterScript, /(?:title|line)\.innerHTML\s*=/);
});

test("exam resume includes paper identity and recovers legacy clients on active attempts", () => {
  assert.match(serverSource, /paper_snapshot,\s*paper_filename,\s*paper_term,\s*paper_id(?:,\s*started_at,\s*duration_ms)?\s+FROM exam_attempts/);
  assert.match(serverSource, /async function resolveActiveStudentExamPaperId\(student, subject\)/);
  assert.match(studentRoutes, /resolvedPaperId = await resolveActiveStudentExamPaperId\(student, subject\)/);
  assert.match(studentRoutes, /paperId = await resolveActiveStudentExamPaperId\(student, subject\)/);
  assert.match(serverSource, /return attempt \? activeExam\.paper_id : null/);
});
