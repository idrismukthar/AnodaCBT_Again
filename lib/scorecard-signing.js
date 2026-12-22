const crypto = require("node:crypto");

const SCORECARD_HEADERS = [
  "Number",
  "Question",
  "Answer Chosen",
  "Correct Answer",
  "Correct or Wrong",
];

function createScorecardSigning({ getDb, runDb, getSigningSecret = () => process.env.RESULTS_SIGNING_SECRET }) {
  async function getScorecardSigningKey() {
    const configuredSecret = getSigningSecret();
    if (configuredSecret) return configuredSecret;

    let secret = await getDb(
      `SELECT value FROM application_secrets WHERE name = 'scorecard_hmac_key'`
    );
    if (!secret) {
      await runDb(
        `INSERT OR IGNORE INTO application_secrets (name, value) VALUES (?, ?)`,
        ["scorecard_hmac_key", crypto.randomBytes(32).toString("hex")]
      );
      secret = await getDb(
        `SELECT value FROM application_secrets WHERE name = 'scorecard_hmac_key'`
      );
    }
    if (!secret?.value) throw new Error("The scorecard signing key is unavailable.");
    return secret.value;
  }

  function scorecardSigningPayload(metadata, answerRows) {
    return JSON.stringify({
      version: "1",
      resultId: String(metadata.resultId),
      admissionNo: String(metadata.admissionNo),
      studentName: String(metadata.studentName),
      studentClass: String(metadata.studentClass),
      term: String(metadata.term),
      subject: String(metadata.subject),
      paperFilename: String(metadata.paperFilename),
      submittedAt: String(metadata.submittedAt),
      rawScore: String(metadata.rawScore),
      totalQuestions: String(metadata.totalQuestions),
      weightedScore: String(metadata.weightedScore),
      answers: answerRows.map((row) =>
        SCORECARD_HEADERS.map((_, index) => String(row[index] ?? ""))
      ),
    });
  }

  async function signScorecard(metadata, answerRows) {
    const key = await getScorecardSigningKey();
    return crypto
      .createHmac("sha256", key)
      .update(scorecardSigningPayload(metadata, answerRows), "utf8")
      .digest("hex");
  }

  async function signScorecardAnalytics(analyticsRows) {
    const key = await getScorecardSigningKey();
    const payload = JSON.stringify(
      analyticsRows.map((row) => row.map((value) => String(value ?? "")))
    );
    return crypto.createHmac("sha256", key).update(payload, "utf8").digest("hex");
  }

  return { signScorecard, signScorecardAnalytics };
}

function scorecardSignaturesMatch(supplied, expected) {
  if (typeof supplied !== "string" ||
      typeof expected !== "string" ||
      !/^[a-f0-9]{64}$/i.test(supplied) ||
      !/^[a-f0-9]{64}$/i.test(expected)) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(supplied, "hex"),
    Buffer.from(expected, "hex")
  );
}

function answerIndexForValue(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function scorecardAnswerRows(questions, savedAnswers) {
  return questions.map((question, index) => {
    const selectedIndex = answerIndexForValue(savedAnswers[index]);
    const hasAnswer = selectedIndex !== null &&
      selectedIndex >= 0 &&
      selectedIndex < question.options.length;
    const correctIndex = Number(question.correct);
    const correctAnswer = Number.isSafeInteger(correctIndex) &&
      correctIndex >= 0 &&
      correctIndex < question.options.length
      ? `${String.fromCharCode(65 + correctIndex)}. ${String(question.options[correctIndex])}`
      : "Correct answer unavailable";

    return [
      String(index + 1),
      String(question.text || ""),
      hasAnswer
        ? `${String.fromCharCode(65 + selectedIndex)}. ${String(question.options[selectedIndex])}`
        : "No answer",
      correctAnswer,
      hasAnswer
        ? selectedIndex === correctIndex ? "Correct" : "Wrong"
        : "Unanswered",
    ];
  });
}

module.exports = {
  SCORECARD_HEADERS,
  createScorecardSigning,
  scorecardSignaturesMatch,
  answerIndexForValue,
  scorecardAnswerRows,
};
