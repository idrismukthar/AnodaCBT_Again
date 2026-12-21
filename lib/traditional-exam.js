function normalizeTraditionalQuestions(questions, existingQuestions = []) {
  const ids = new Set();

  return questions.map((question, index) => {
    const text = typeof question?.text === "string" ? question.text.trim() : "";
    const options = Array.isArray(question?.options)
      ? question.options.map((option) => typeof option === "string" ? option.trim() : "")
      : [];
    const correct = Number(question?.correct);
    const marks = question?.marks === undefined || question?.marks === null
      ? (existingQuestions[index]?.marks ?? 1)
      : Number(question.marks);

    if (!text || options.length !== 4 || options.some((option) => !option) ||
        !Number.isSafeInteger(correct) || correct < 0 || correct > 3) {
      throw new Error(`Question ${index + 1} needs text, four options, and a correct answer from 0 to 3.`);
    }
    if (!Number.isFinite(marks) || marks <= 0 || marks > 100) {
      throw new Error(`Question ${index + 1} must have marks greater than 0 and no more than 100.`);
    }

    const suppliedId = typeof question.questionId === "string" ? question.questionId : "";
    const validId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    let questionId = validId.test(suppliedId)
      ? suppliedId
      : existingQuestions[index]?.questionId;
    if (!validId.test(questionId || "") || ids.has(questionId)) questionId = cryptoRandomUuid();
    if (ids.has(questionId)) {
      throw new Error(`Question ${index + 1} duplicates another question ID.`);
    }

    ids.add(questionId);
    return {
      questionId,
      text,
      options,
      correct,
      marks: Math.round(marks * 100) / 100,
      image: typeof question.image === "string" ? question.image.trim() : "",
    };
  });
}

function calculateMaximumMarks(questions) {
  return Math.round(questions.reduce((total, question) => total + Number(question.marks || 1), 0) * 100) / 100;
}

function cryptoRandomUuid() {
  return require("crypto").randomUUID();
}

module.exports = {
  normalizeTraditionalQuestions,
  calculateMaximumMarks,
};
