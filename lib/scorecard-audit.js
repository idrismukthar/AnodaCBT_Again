function scorecardAnalyticsRows(metadata, answerRows) {
  const answeredCount = answerRows.filter((row) => row[2] !== "No answer").length;
  const correctCount = answerRows.filter((row) => row[4] === "Correct").length;
  const incorrectCount = answerRows.filter((row) => row[4] === "Wrong").length;
  return [
    ["Student answer analytics", `${metadata.studentName} · ${metadata.studentClass}`],
    ["Session", metadata.session],
    ["Term", metadata.term],
    ["Subject", metadata.subject],
    ["Questions", answerRows.length],
    ["Answered", answeredCount],
    ["Unanswered", answerRows.length - answeredCount],
    ["Correct", correctCount],
    ["Incorrect", incorrectCount],
    ["Accuracy", answeredCount ? correctCount / answeredCount : 0],
    ["Completion rate", answerRows.length ? answeredCount / answerRows.length : 0],
    ["Raw marks", metadata.rawScore],
    ["Available marks", metadata.maximumMarks],
    ["Weighted score", metadata.weightedScore],
  ];
}

function scorecardDifferences(
  originalMetadata,
  fileMetadata,
  originalAnswers,
  fileAnswers,
  headers,
  originalAnalytics = [],
  fileAnalytics = []
) {
  const changes = [];
  const metadataFields = [
    ["Result ID", "resultId"],
    ["Admission Number", "admissionNo"],
    ["Student Name", "studentName"],
    ["Class", "studentClass"],
    ["Term", "term"],
    ["Subject", "subject"],
    ["Paper Filename", "paperFilename"],
    ["Submitted At", "submittedAt"],
    ["Raw Score", "rawScore"],
    ["Total Questions", "totalQuestions"],
    ["Weighted Score", "weightedScore"],
  ];

  metadataFields.forEach(([label, key]) => {
    const original = String(originalMetadata[key] ?? "");
    const file = String(fileMetadata[key] ?? "");
    if (original !== file) changes.push({ field: label, original, file });
  });

  const rowCount = Math.max(originalAnswers.length, fileAnswers.length);
  for (let rowIndex = 0; rowIndex < rowCount; rowIndex++) {
    const originalRow = originalAnswers[rowIndex] || [];
    const fileRow = fileAnswers[rowIndex] || [];
    headers.forEach((header, columnIndex) => {
      const original = String(originalRow[columnIndex] ?? "");
      const file = String(fileRow[columnIndex] ?? "");
      if (original !== file) {
        changes.push({
          field: `Question ${rowIndex + 1} · ${header}`,
          original: original || "(missing)",
          file: file || "(missing)",
        });
      }
    });
  }

  const analyticsRowCount = Math.max(originalAnalytics.length, fileAnalytics.length);
  for (let rowIndex = 0; rowIndex < analyticsRowCount; rowIndex++) {
    const originalRow = originalAnalytics[rowIndex] || [];
    const fileRow = fileAnalytics[rowIndex] || [];
    const label = String(originalRow[0] ?? fileRow[0] ?? `Row ${rowIndex + 1}`);
    for (let columnIndex = 0; columnIndex < 2; columnIndex++) {
      const original = String(originalRow[columnIndex] ?? "");
      const file = String(fileRow[columnIndex] ?? "");
      if (original !== file) {
        changes.push({
          field: `Analytics · ${label}`,
          original: original || "(missing)",
          file: file || "(missing)",
        });
      }
    }
  }

  return changes;
}

module.exports = { scorecardAnalyticsRows, scorecardDifferences };
