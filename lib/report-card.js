function reportCardMarkSplit(examMaximumMarks) {
  const mcqMarks = Number(examMaximumMarks);
  if (!Number.isFinite(mcqMarks) || mcqMarks < 0 || mcqMarks > 60) {
    throw new Error("The configured exam mark must be between 0 and 60.");
  }
  const hundredths = Math.round(mcqMarks * 100);
  return {
    continuousAssessmentMarks: 40,
    mcqMarks: hundredths / 100,
    theoryMarks: Math.round((6000 - hundredths)) / 100,
    totalMarks: 100,
  };
}

function reportCardColumnHeaders(markSplit) {
  const format = (marks) => Number(marks).toString();
  return [
    `CA (${format(markSplit.continuousAssessmentMarks)} MARKS)`,
    `MCQ (${format(markSplit.mcqMarks)} MARKS)`,
    `THEORY (${format(markSplit.theoryMarks)} MARKS)`,
    `TOTAL (${format(markSplit.totalMarks)})`,
  ];
}

const REPORT_RESULTS_FOR_PAPER_QUERY = `
  SELECT
    s.admission_no,
    s.surname,
    s.class,
    r.id AS result_id,
    r.score,
    r.total,
    r.weighted_score,
    MIN(40, COALESCE((
      SELECT SUM(
        CASE
          WHEN COALESCE(test_result.weighted_score, test_result.score, 0) < 0 THEN 0
          WHEN COALESCE(test_result.weighted_score, test_result.score, 0) > test_paper.maximum_marks
            THEN test_paper.maximum_marks
          ELSE COALESCE(test_result.weighted_score, test_result.score, 0)
        END
      )
      FROM results AS test_result
      INNER JOIN periodic_test_papers AS test_paper
        ON test_paper.paper_id = test_result.paper_id
      WHERE test_result.admission_no = s.admission_no
        AND test_result.class = s.class
        AND test_result.subject = ? COLLATE NOCASE
        AND test_paper.academic_session = ?
        AND test_paper.term = ?
    ), 0)) AS continuous_assessment_score,
    r.student_name,
    r.paper_term,
    r.timestamp,
    CASE
      WHEN r.answer_details IS NOT NULL AND r.integrity_signature IS NOT NULL THEN 1
      ELSE 0
    END AS answer_available
  FROM students s
  LEFT JOIN results r ON r.id = (
    SELECT candidate.id
    FROM results AS candidate
    WHERE candidate.admission_no = s.admission_no
      AND candidate.class = s.class
      AND candidate.subject = ? COLLATE NOCASE
      AND candidate.paper_id = ?
    ORDER BY candidate.timestamp DESC, candidate.id DESC
    LIMIT 1
  )
  WHERE s.class = ?
  ORDER BY s.surname ASC
`;

module.exports = {
  reportCardMarkSplit,
  reportCardColumnHeaders,
  REPORT_RESULTS_FOR_PAPER_QUERY,
};
