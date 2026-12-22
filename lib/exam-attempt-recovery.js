function recoverExamAttempt(attempt, now = Date.now()) {
  const startedAt = Number(attempt?.started_at);
  const durationMs = Number(attempt?.duration_ms);
  if (!Number.isFinite(startedAt) || !Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error("The saved examination timer is invalid.");
  }

  let answers;
  let flags;
  try {
    answers = JSON.parse(attempt.answers || "{}");
    flags = JSON.parse(attempt.flags || "[]");
  } catch (error) {
    throw new Error(`Saved examination progress is invalid: ${error.message}`);
  }
  if (!answers || typeof answers !== "object" || Array.isArray(answers) || !Array.isArray(flags)) {
    throw new Error("Saved examination answers or flags have an invalid format.");
  }

  return {
    answers,
    flags,
    currentIndex: Number.isSafeInteger(Number(attempt.current_index))
      ? Math.max(0, Number(attempt.current_index))
      : 0,
    remainingMs: Math.max(0, startedAt + durationMs - now),
  };
}

module.exports = { recoverExamAttempt };
