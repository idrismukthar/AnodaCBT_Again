function registerAdminResultsRoutes({
  app,
  requireSuperadmin,
  normalizeAcademicSession,
  subjectLevelForClass,
  subjectNameIsValid,
  subjectNamesMatch,
  getAcademicSessions,
  getDb,
  allDb,
  calculateMaximumMarks,
  reportCardMarkSplit,
  reportCardColumnHeaders,
  REPORT_RESULTS_FOR_PAPER_QUERY,
  SCORECARD_HEADERS,
  signScorecard,
  signScorecardAnalytics,
  scorecardSignaturesMatch,
  scorecardAnalyticsRows,
  scorecardDifferences,
  scorecardUpload,
  ExcelJS,
  path,
}) {
  async function getReportPaperContext({
    academicSession,
    term,
    studentClass,
    subject,
  }) {
    let normalizedSession;
    try {
      normalizedSession = normalizeAcademicSession(academicSession);
    } catch (error) {
      throw Object.assign(error, { status: 400 });
    }
    if (!["First_term", "Second_term", "Third_term"].includes(term)) {
      throw Object.assign(new Error("Choose a valid examination term."), { status: 400 });
    }
    if (!subjectLevelForClass(studentClass) || !subjectNameIsValid(subject)) {
      throw Object.assign(new Error("Choose a valid class and subject."), { status: 400 });
    }
    const registeredSubject = await getDb(
      `SELECT 1 FROM subject_catalog WHERE name = ? COLLATE NOCASE AND level_category = ?`,
      [subject.trim(), subjectLevelForClass(studentClass)]
    );
    if (!registeredSubject) {
      throw Object.assign(
        new Error("Choose a subject registered for the selected class."),
        { status: 400 }
      );
    }
  
    const paper = await getDb(
      `SELECT paper_id, academic_session, term, class, subject, questions_json
       FROM exam_papers
       WHERE academic_session = ? AND term = ? AND class = ? AND subject = ? COLLATE NOCASE`,
      [normalizedSession, term, studentClass, subject.trim()]
    );
    if (!paper) {
      return {
        academicSession: normalizedSession,
        paper: null,
        examMaximumMarks: null,
        markSplit: null,
        marksError: "",
      };
    }
  
    let questions;
    try {
      questions = JSON.parse(paper.questions_json);
    } catch (error) {
      console.error(`Report paper ${paper.paper_id} contains invalid question JSON:`, error);
      throw Object.assign(new Error("The selected exam contains invalid question data."), { status: 500 });
    }
    if (!Array.isArray(questions) || !questions.length) {
      throw Object.assign(new Error("The selected exam does not contain any questions."), { status: 500 });
    }
  
    const rule = await getDb(
      `SELECT question_count FROM exam_question_rules
       WHERE paper_id = ? ORDER BY id DESC LIMIT 1`,
      [paper.paper_id]
    );
    const configuredQuestionCount = Number.isSafeInteger(Number(rule?.question_count))
      ? Math.min(Number(rule.question_count), questions.length)
      : questions.length;
    const examMaximumMarks = calculateMaximumMarks(questions.slice(0, configuredQuestionCount));
    let markSplit = null;
    let marksError = "";
    try {
      markSplit = reportCardMarkSplit(examMaximumMarks);
    } catch (error) {
      marksError = error.message;
    }
    return {
      academicSession: normalizedSession,
      paper,
      examMaximumMarks,
      markSplit,
      marksError,
    };
  }
  
  app.get("/admin/api/results-data", requireSuperadmin, async (req, res) => {
    try {
      const context = await getReportPaperContext({
        academicSession: req.query.academicSession,
        term: String(req.query.term || ""),
        studentClass: String(req.query.class || ""),
        subject: String(req.query.subject || ""),
      });
      const rows = await allDb(
        REPORT_RESULTS_FOR_PAPER_QUERY,
        [
          String(req.query.subject).trim(),
          context.academicSession,
          String(req.query.term || ""),
          String(req.query.subject).trim(),
          context.paper?.paper_id || null,
          String(req.query.class),
        ]
      );
      const answerRows = await allDb(
        `SELECT audit_result.id AS result_id,
                audit_result.admission_no,
                CASE WHEN test_paper.paper_id IS NULL THEN 'examination' ELSE 'periodic_test' END AS paper_type,
                test_paper.test_number,
                CASE
                  WHEN audit_result.answer_details IS NOT NULL
                   AND audit_result.integrity_signature IS NOT NULL THEN 1
                  ELSE 0
                END AS answer_available
         FROM results AS audit_result
         LEFT JOIN exam_papers AS exam_paper
           ON exam_paper.paper_id = audit_result.paper_id
         LEFT JOIN periodic_test_papers AS test_paper
           ON test_paper.paper_id = audit_result.paper_id
         WHERE audit_result.class = ?
           AND audit_result.subject = ? COLLATE NOCASE
           AND COALESCE(test_paper.academic_session, exam_paper.academic_session) = ?
           AND COALESCE(test_paper.term, exam_paper.term, audit_result.paper_term) = ?
           AND (exam_paper.paper_id IS NOT NULL OR test_paper.paper_id IS NOT NULL)
         ORDER BY CASE WHEN test_paper.paper_id IS NULL THEN 0 ELSE 1 END,
                  test_paper.test_number,
                  audit_result.id`,
        [
          String(req.query.class),
          String(req.query.subject).trim(),
          context.academicSession,
          String(req.query.term || ""),
        ]
      );
      const answerOptionsByAdmission = new Map();
      answerRows.forEach((answerRow) => {
        if (!answerOptionsByAdmission.has(answerRow.admission_no)) {
          answerOptionsByAdmission.set(answerRow.admission_no, []);
        }
        answerOptionsByAdmission.get(answerRow.admission_no).push({
          resultId: answerRow.result_id,
          paperType: answerRow.paper_type,
          testNumber: answerRow.test_number,
          available: Boolean(answerRow.answer_available),
        });
      });
      rows.forEach((row) => {
        row.answer_options = answerOptionsByAdmission.get(row.admission_no) || [];
      });
      return res.json({
        success: true,
        rows,
        academicSession: context.academicSession,
        paperId: context.paper?.paper_id || null,
        examMaximumMarks: context.examMaximumMarks,
        markSplit: context.markSplit,
        marksError: context.marksError,
      });
    } catch (error) {
      console.error("Results data query failed:", error);
      return res.status(error.status || 500).json({
        success: false,
        message: error.status ? error.message : "Results could not be loaded.",
      });
    }
  });
  
  app.get("/admin/api/student-scorecard/:resultId", requireSuperadmin, async (req, res) => {
    const resultId = Number(req.params.resultId);
    const requestedSession = String(req.query.academicSession || "");
    const requestedTerm = String(req.query.term || "");
    const requestedClass = String(req.query.class || "");
    const requestedSubject = String(req.query.subject || "");
    if (!Number.isSafeInteger(resultId) || resultId < 1 ||
        !getAcademicSessions().includes(requestedSession) ||
        !["First_term", "Second_term", "Third_term"].includes(requestedTerm) ||
        !subjectLevelForClass(requestedClass) ||
        !subjectNameIsValid(requestedSubject)) {
      return res.status(400).json({
        success: false,
        message: "Choose a valid student result and report term.",
      });
    }
  
    try {
      const result = await getDb(
        `SELECT r.*, s.surname AS student_surname,
                COALESCE(test_paper.academic_session, exam_paper.academic_session) AS paper_academic_session,
                COALESCE(test_paper.term, exam_paper.term) AS paper_term_from_paper,
                CASE WHEN test_paper.paper_id IS NULL THEN 'examination' ELSE 'periodic_test' END AS paper_type,
                test_paper.test_number
         FROM results AS r
         LEFT JOIN students AS s ON s.admission_no = r.admission_no
         LEFT JOIN exam_papers AS exam_paper ON exam_paper.paper_id = r.paper_id
         LEFT JOIN periodic_test_papers AS test_paper ON test_paper.paper_id = r.paper_id
         WHERE r.id = ?`,
        [resultId]
      );
      if (!result ||
          result.paper_academic_session !== requestedSession ||
          (result.paper_term || result.paper_term_from_paper) !== requestedTerm ||
          result.class !== requestedClass ||
          !subjectNamesMatch(result.subject, requestedSubject)) {
        return res.status(404).json({
          success: false,
          message: "That result is not part of the selected class and subject.",
        });
      }
      if (!result.answer_details || !result.integrity_signature) {
        return res.status(410).json({
          success: false,
          code: "ANSWER_DETAILS_UNAVAILABLE",
          message: "Question-level answers were not retained for this older submission. Its score remains unchanged.",
        });
      }
      let details;
      try {
        details = JSON.parse(result.answer_details);
      } catch (error) {
        throw new Error(`Saved answer audit JSON is invalid: ${error.message}`);
      }
      if (details.version !== 1 ||
          !Array.isArray(details.answers) ||
          !Number.isSafeInteger(details.totalQuestions) ||
          details.totalQuestions !== details.answers.length ||
          details.answers.some((row) =>
            !Array.isArray(row) ||
            row.length !== SCORECARD_HEADERS.length ||
            row.some((value) => typeof value !== "string")
          )) {
        throw new Error("Saved answer audit data has an invalid format.");
      }
  
      const studentName = result.student_name ||
        result.student_surname ||
        result.surname ||
        "Student";
      const metadata = {
        resultId: result.id,
        admissionNo: result.admission_no,
        studentName,
        studentClass: result.class,
        term: result.paper_term || result.paper_term_from_paper || "",
        subject: result.subject,
        paperFilename: result.paper_filename || "",
        submittedAt: result.timestamp,
        rawScore: result.score,
        totalQuestions: details.totalQuestions,
        weightedScore: result.weighted_score,
      };
      const expectedSignature = await signScorecard(metadata, details.answers);
      if (!scorecardSignaturesMatch(result.integrity_signature, expectedSignature)) {
        console.error(`Saved scorecard integrity verification failed for result ${result.id}.`);
        return res.status(409).json({
          success: false,
          code: "RESULT_INTEGRITY_FAILED",
          message: "The saved answer audit does not match its integrity signature. Do not export this result; contact the administrator.",
        });
      }
  
      const workbook = new ExcelJS.Workbook();
      workbook.creator = "TLMPS Examination System";
      workbook.subject = "Student answer audit";
      const paperLabel = result.paper_type === "periodic_test"
        ? `Periodic Test ${result.test_number}`
        : "Examination";
      workbook.title = `${studentName} ${result.class} ${requestedTerm} ${result.subject} ${paperLabel}`;
      const answersSheet = workbook.addWorksheet("Answers");
      answersSheet.addRow(SCORECARD_HEADERS);
      answersSheet.addRows(details.answers);
      answersSheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
      answersSheet.getRow(1).fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF3B1C56" },
      };
      answersSheet.views = [{ state: "frozen", ySplit: 1 }];
      answersSheet.columns = [
        { width: 10 },
        { width: 60 },
        { width: 55 },
        { width: 55 },
        { width: 18 },
      ];
      answersSheet.eachRow((row, rowNumber) => {
        if (rowNumber > 1) row.alignment = { vertical: "top", wrapText: true };
      });
  
      const analyticsRows = scorecardAnalyticsRows({
        studentName,
        studentClass: result.class,
        session: requestedSession,
        term: requestedTerm,
        subject: result.subject,
        rawScore: result.score,
        maximumMarks: result.total,
        weightedScore: result.weighted_score,
      }, details.answers);
      const analyticsSignature = await signScorecardAnalytics(analyticsRows);
      const integritySheet = workbook.addWorksheet("Integrity");
      integritySheet.addRows([
        ["TLMPS signed student answer audit", "Version 1"],
        ["Result ID", String(metadata.resultId)],
        ["Admission Number", String(metadata.admissionNo)],
        ["Student Name", String(metadata.studentName)],
        ["Class", String(metadata.studentClass)],
        ["Term", String(metadata.term)],
        ["Subject", String(metadata.subject)],
        ["Paper Filename", String(metadata.paperFilename)],
        ["Submitted At", String(metadata.submittedAt)],
        ["Raw Score", String(metadata.rawScore)],
        ["Total Questions", String(metadata.totalQuestions)],
        ["Weighted Score", String(metadata.weightedScore)],
        ["HMAC-SHA256", result.integrity_signature],
        ["Analytics HMAC-SHA256", analyticsSignature],
        ["Verification", "Use Results Manager > Verify signed scorecard to check for edits."],
      ]);
      integritySheet.getColumn(1).width = 28;
      integritySheet.getColumn(2).width = 90;
      integritySheet.getColumn(1).font = { bold: true };
      integritySheet.getRow(13).font = { bold: true };
      integritySheet.getRow(14).font = { bold: true };
  
      const analyticsSheet = workbook.addWorksheet("Analytics");
      analyticsSheet.addRows(analyticsRows);
      analyticsSheet.getColumn(1).width = 24;
      analyticsSheet.getColumn(2).width = 48;
      analyticsSheet.getColumn(1).font = { bold: true };
      analyticsSheet.getRow(1).font = { bold: true, color: { argb: "FF3B1C56" }, size: 14 };
      analyticsSheet.getCell("B10").numFmt = "0.0%";
      analyticsSheet.getCell("B11").numFmt = "0.0%";
  
      const safePart = (value) => String(value)
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^A-Za-z0-9-]+/g, "_")
        .replace(/^_+|_+$/g, "");
      const fileName = [
        safePart(studentName),
        safePart(result.class),
        safePart(requestedTerm),
        safePart(result.subject),
        result.paper_type === "periodic_test"
          ? `test_${safePart(result.test_number)}.xlsx`
          : "exam.xlsx",
      ].join("_");
      const file = await workbook.xlsx.writeBuffer();
      res.set({
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fileName}"`,
      });
      return res.send(Buffer.from(file));
    } catch (error) {
      console.error("Student answer scorecard export failed:", error);
      return res.status(500).json({
        success: false,
        message: "The signed student answer scorecard could not be created.",
      });
    }
  });
  
  app.post(
    "/admin/api/verify-scorecard",
    requireSuperadmin,
    scorecardUpload.single("scorecard"),
    async (req, res) => {
      if (!req.file || path.extname(req.file.originalname).toLocaleLowerCase() !== ".xlsx") {
        return res.status(400).json({
          success: false,
          message: "Choose an exported .xlsx scorecard file to verify.",
        });
      }
  
      try {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.load(req.file.buffer);
        const answersSheet = workbook.getWorksheet("Answers");
        const integritySheet = workbook.getWorksheet("Integrity");
        const analyticsSheet = workbook.getWorksheet("Analytics");
        if (!answersSheet || !integritySheet) {
          return res.status(400).json({
            success: false,
            message: "This workbook is missing the signed answer audit or Integrity sheet.",
          });
        }
  
        const readTextCell = (cell) => {
          const value = cell.value;
          if (value === null || value === undefined) return "";
          if (typeof value === "string" || typeof value === "number") return String(value);
          throw new Error("The workbook contains a formula or unsupported cell value.");
        };
        const headers = SCORECARD_HEADERS.map((_, index) =>
          readTextCell(answersSheet.getCell(1, index + 1))
        );
        if (headers.some((header, index) => header !== SCORECARD_HEADERS[index])) {
          return res.status(400).json({
            success: false,
            message: "The workbook answer columns do not match a TLMPS signed scorecard.",
          });
        }
  
        const answerRows = [];
        for (let rowNumber = 2; rowNumber <= answersSheet.rowCount; rowNumber++) {
          const row = answersSheet.getRow(rowNumber);
          const values = SCORECARD_HEADERS.map((_, index) =>
            readTextCell(row.getCell(index + 1))
          );
          if (values.every((value) => value === "")) continue;
          if (row.cellCount > SCORECARD_HEADERS.length) {
            for (let column = SCORECARD_HEADERS.length + 1; column <= row.cellCount; column++) {
              if (readTextCell(row.getCell(column)) !== "") {
                return res.status(400).json({
                  success: false,
                  message: "The workbook has unexpected answer columns.",
                });
              }
            }
          }
          answerRows.push(values);
        }
  
        const analyticsRows = [];
        if (analyticsSheet) {
          for (let rowNumber = 1; rowNumber <= analyticsSheet.rowCount; rowNumber++) {
            const row = analyticsSheet.getRow(rowNumber);
            const values = [readTextCell(row.getCell(1)), readTextCell(row.getCell(2))];
            if (values.every((value) => value === "")) continue;
            analyticsRows.push(values);
          }
        }
  
        const integrityValues = new Map();
        for (let rowNumber = 1; rowNumber <= integritySheet.rowCount; rowNumber++) {
          const row = integritySheet.getRow(rowNumber);
          const label = readTextCell(row.getCell(1));
          if (label) integrityValues.set(label, readTextCell(row.getCell(2)));
        }
        const metadata = {
          resultId: integrityValues.get("Result ID"),
          admissionNo: integrityValues.get("Admission Number"),
          studentName: integrityValues.get("Student Name"),
          studentClass: integrityValues.get("Class"),
          term: integrityValues.get("Term"),
          subject: integrityValues.get("Subject"),
          paperFilename: integrityValues.get("Paper Filename"),
          submittedAt: integrityValues.get("Submitted At"),
          rawScore: integrityValues.get("Raw Score"),
          totalQuestions: integrityValues.get("Total Questions"),
          weightedScore: integrityValues.get("Weighted Score"),
        };
        const signature = integrityValues.get("HMAC-SHA256");
        const analyticsSignature = integrityValues.get("Analytics HMAC-SHA256");
        if (integrityValues.get("TLMPS signed student answer audit") !== "Version 1" ||
            Object.values(metadata).some((value) => value === undefined) ||
            !signature) {
          return res.status(400).json({
            success: false,
            message: "The workbook is missing required signed scorecard details.",
          });
        }
  
        const expectedSignature = await signScorecard(metadata, answerRows);
        const signatureValid = scorecardSignaturesMatch(signature, expectedSignature);
        const analyticsSignatureValid = !analyticsSheet ||
          scorecardSignaturesMatch(
            analyticsSignature,
            await signScorecardAnalytics(analyticsRows)
          );
        const valid = signatureValid && analyticsSignatureValid;
        const changes = [];
        const resultId = Number(metadata.resultId);
        let originalResult = null;
        let originalAuditTrusted = false;
        if (Number.isSafeInteger(resultId) && resultId > 0) {
          originalResult = await getDb(
            `SELECT r.*, s.surname AS student_surname,
                    p.academic_session AS paper_academic_session
             FROM results AS r
             LEFT JOIN students AS s ON s.admission_no = r.admission_no
             LEFT JOIN exam_papers AS p ON p.paper_id = r.paper_id
             WHERE r.id = ?`,
            [resultId]
          );
        }
  
        if (originalResult?.answer_details && originalResult.integrity_signature) {
          let originalDetails;
          try {
            originalDetails = JSON.parse(originalResult.answer_details);
          } catch (error) {
            console.error(`Saved answer audit JSON is invalid for result ${resultId}:`, error);
          }
          if (originalDetails?.version === 1 &&
              Array.isArray(originalDetails.answers) &&
              Number.isSafeInteger(originalDetails.totalQuestions) &&
              originalDetails.totalQuestions === originalDetails.answers.length &&
              originalDetails.answers.every((row) =>
                Array.isArray(row) &&
                row.length === SCORECARD_HEADERS.length &&
                row.every((value) => typeof value === "string")
              )) {
            const originalName = originalResult.student_name ||
              originalResult.student_surname ||
              originalResult.surname ||
              "Student";
            const originalMetadata = {
              resultId: originalResult.id,
              admissionNo: originalResult.admission_no,
              studentName: originalName,
              studentClass: originalResult.class,
              term: originalResult.paper_term || "",
              subject: originalResult.subject,
              paperFilename: originalResult.paper_filename || "",
              submittedAt: originalResult.timestamp,
              rawScore: originalResult.score,
              totalQuestions: originalDetails.totalQuestions,
              weightedScore: originalResult.weighted_score,
            };
            originalAuditTrusted = scorecardSignaturesMatch(
              originalResult.integrity_signature,
              await signScorecard(originalMetadata, originalDetails.answers)
            );
            if (originalAuditTrusted) {
              const originalAnalyticsRows = scorecardAnalyticsRows({
                studentName: originalName,
                studentClass: originalResult.class,
                session: originalResult.paper_academic_session || "",
                term: originalResult.paper_term || "",
                subject: originalResult.subject,
                rawScore: originalResult.score,
                maximumMarks: originalResult.total,
                weightedScore: originalResult.weighted_score,
              }, originalDetails.answers);
              changes.push(...scorecardDifferences(
                originalMetadata,
                metadata,
                originalDetails.answers,
                answerRows,
                SCORECARD_HEADERS,
                originalAnalyticsRows,
                analyticsRows
              ));
              if (analyticsSheet &&
                  !scorecardSignaturesMatch(
                    analyticsSignature,
                    await signScorecardAnalytics(originalAnalyticsRows)
                  )) {
                changes.push({
                  field: "Analytics HMAC-SHA256",
                  original: "Matches the saved result",
                  file: "Does not match the saved result",
                });
              }
              if (String(originalResult.integrity_signature) !== String(signature)) {
                changes.push({
                  field: "HMAC-SHA256",
                  original: originalResult.integrity_signature,
                  file: signature,
                });
              }
            }
          }
        }
  
        if (analyticsSheet && !analyticsSignatureValid && !originalAuditTrusted) {
          changes.push({
            field: "Analytics signature",
            original: "Valid signed analytics",
            file: "Invalid or missing",
          });
        }
  
        return res.json({
          success: true,
          valid,
          sourceRecordFound: Boolean(originalResult),
          originalAuditTrusted,
          changes,
          message: valid
            ? "Signature valid. The exported answers and score details match the signed report."
            : changes.length
              ? `Signature invalid. ${changes.length} changed field${changes.length === 1 ? "" : "s"} found against the saved original.`
              : originalResult && !originalAuditTrusted
                ? "Signature invalid. The saved source audit could not be verified, so it cannot be used as a trusted comparison."
                : originalResult
                  ? "Signature invalid, but the saved report fields match. Check the signature field or signing-key configuration."
                  : "Signature invalid. The original database record is unavailable for a field-by-field comparison.",
        });
      } catch (error) {
        console.error("Student scorecard verification failed:", error);
        return res.status(400).json({
          success: false,
          message: "The file could not be read as a valid TLMPS scorecard workbook.",
        });
      }
    }
  );

  app.post("/admin/save-excel-to-folder", requireSuperadmin, async (req, res) => {
    try {
      const context = await getReportPaperContext({
        academicSession: String(req.body?.academicSession || ""),
        term: String(req.body?.term || ""),
        studentClass: String(req.body?.class || ""),
        subject: String(req.body?.subject || ""),
      });
      if (!context.paper) {
        return res.status(404).json({
          success: false,
          message: "No exam paper is configured for this session, term, class, and subject.",
        });
      }
      if (!context.markSplit) {
        return res.status(422).json({ success: false, message: context.marksError });
      }
      const rows = await allDb(
        REPORT_RESULTS_FOR_PAPER_QUERY,
        [
          context.paper.subject,
          context.academicSession,
          context.paper.term,
          context.paper.subject,
          context.paper.paper_id,
          context.paper.class,
        ]
      );
  
      const workbook = new ExcelJS.Workbook();
      workbook.calcProperties.fullCalcOnLoad = true;
      const sheet = workbook.addWorksheet("Results");
      const [caHeader, mcqHeader, theoryHeader, totalHeader] =
        reportCardColumnHeaders(context.markSplit);
      sheet.columns = [
        { header: "Admission_no", key: "admission_no", width: 20 },
        { header: "SURNAME", key: "surname", width: 25 },
        { header: caHeader, key: "ca", width: 18 },
        { header: mcqHeader, key: "mcq", width: 18 },
        { header: theoryHeader, key: "theory", width: 20 },
        { header: totalHeader, key: "total", width: 15 },
      ];
      rows.forEach((student, index) => {
        const rowNumber = index + 2;
        sheet.addRow({
          admission_no: student.admission_no,
          surname: student.surname,
          ca: student.continuous_assessment_score,
          mcq: student.weighted_score ?? "",
          theory: "",
          total: { formula: `SUM(C${rowNumber}:E${rowNumber})` },
        });
      });
  
      const safeSubject = context.paper.subject.trim().replace(/[^A-Za-z0-9_-]+/g, "_");
      const safeSession = context.academicSession.replace("/", "-");
      const fileName = `${safeSession}_${context.paper.term}_${context.paper.class}_${safeSubject}.xlsx`;
      const workbookBuffer = await workbook.xlsx.writeBuffer();
      res.set({
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${fileName}"`,
      });
      return res.send(Buffer.from(workbookBuffer));
    } catch (error) {
      console.error("Report card Excel export failed:", error);
      return res.status(error.status || 500).json({
        success: false,
        message: error.status ? error.message : "The Excel report could not be generated.",
      });
    }
  });
}

module.exports = { registerAdminResultsRoutes };
