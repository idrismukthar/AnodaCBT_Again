function registerNewSetterRoutes({
  app,
  allDb,
  getDb,
  runDb,
  requireStaff,
  requireStaffPage,
  jsonImportUpload,
  excelImportUpload,
  fs,
  path,
  crypto,
  XLSX,
  ExcelJS,
  JSZip,
  getAcademicSessions,
  getCurrentAcademicSession,
  normalizeAcademicSession,
  subjectLevelForClass,
  subjectNameIsValid,
  subjectNamesMatch,
  normalizeTraditionalQuestions,
  calculateMaximumMarks,
  validateNewSetterConfiguration,
  remapShuffledOptions,
  canAccessNewSetterDraft,
  getNewSetterDraftAccessScope,
  persistExamPaperWithSubjectCheck,
  projectRoot,
}) {
  app.get("/setter", requireStaffPage, (req, res) => {
      res.render("new-setter", {
        user: req.session.teacher,
        assessmentType: "examination",
        bulkMode: req.session.teacher.role === "superadmin" && req.query.mode === "bulk",
        academicSessions: getAcademicSessions(),
        currentAcademicSession: getCurrentAcademicSession(),
      });
    });
    
    app.get("/setter/legacy", requireStaffPage, (req, res) => {
      res.render("setter", {
        user: req.session.teacher,
        bulkMode: req.session.teacher.role === "superadmin" && req.query.mode === "bulk",
        academicSessions: getAcademicSessions(),
        currentAcademicSession: getCurrentAcademicSession(),
      });
    });
    
    app.get("/setter/new", requireStaffPage, (req, res) => {
      res.render("new-setter", {
        user: req.session.teacher,
        assessmentType: "examination",
        academicSessions: getAcademicSessions(),
        currentAcademicSession: getCurrentAcademicSession(),
      });
    });

    app.get("/periodic-test/setter", requireStaffPage, (req, res) => {
      res.render("new-setter", {
        user: req.session.teacher,
        assessmentType: "periodic-test",
        academicSessions: getAcademicSessions(),
        currentAcademicSession: getCurrentAcademicSession(),
      });
    });
    
    app.get("/question-bank", requireStaffPage, (req, res) => {
      res.render("question_bank", { user: req.session.teacher });
    });
    
    app.get("/setter/new/api/json/template", requireStaff, (req, res) => {
      const template = {
        schemaVersion: 1,
        questions: [
          {
            text: "Example: Which organelle is responsible for aerobic respiration?",
            options: ["Ribosome", "Mitochondrion", "Golgi apparatus", "Lysosome"],
            correct: 1,
            image: null,
          },
        ],
      };
      res.set({
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="anoda-cbt-question-template.json"',
      });
      return res.send(JSON.stringify(template, null, 2));
    });
    
    app.post(
      "/setter/new/api/json/preview",
      requireStaff,
      jsonImportUpload.single("importFile"),
      async (req, res) => {
        if (!req.file) {
          return res.status(400).json({ success: false, message: "Choose a JSON or ZIP file." });
        }
        const staff = req.session.teacher;
        const extension = path.extname(req.file.originalname).toLowerCase();
        let jsonText;
        const extractedAssets = [];
        const errors = [];
    
        try {
          if (extension === ".json") {
            jsonText = req.file.buffer.toString("utf8");
          } else {
            const zip = await JSZip.loadAsync(req.file.buffer);
            const jsonNames = Object.keys(zip.files).filter((name) =>
              !zip.files[name].dir &&
              path.extname(name).toLowerCase() === ".json"
            );
            if (jsonNames.length !== 1) {
              throw new Error(`ZIP must contain exactly one JSON file; found ${jsonNames.length}.`);
            }
            jsonText = await zip.files[jsonNames[0]].async("string");
    
            const imageEntries = Object.entries(zip.files).filter(([name, entry]) =>
              !entry.dir &&
              [".jpg", ".jpeg", ".png", ".webp"].includes(path.extname(name).toLowerCase())
            );
            if (imageEntries.length > 200) {
              throw new Error("ZIP contains more than 200 images.");
            }
            for (const [entryName, entry] of imageEntries) {
              const data = await entry.async("nodebuffer");
              if (data.length > 5 * 1024 * 1024) {
                errors.push(`${entryName}: image exceeds 5 MB.`);
                continue;
              }
              const extensionName = path.extname(entryName).toLowerCase();
              const baseName = path.basename(entryName).replace(/[^A-Za-z0-9._-]/g, "_");
              const storedName = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${baseName}`;
              fs.writeFileSync(path.join(projectRoot, "public", "exam_images", storedName), data);
              await runDb(
                `INSERT INTO new_setter_assets
                 (owner_staff_id, filename, stored_name, mime_type, file_size)
                 VALUES (?, ?, ?, ?, ?)`,
                [
                  staff.id,
                  baseName,
                  storedName,
                  extensionName === ".png" ? "image/png" :
                    extensionName === ".jpg" || extensionName === ".jpeg" ? "image/jpeg" : "image/webp",
                  data.length,
                ]
              );
              extractedAssets.push({ filename: baseName, storedName });
            }
          }
    
          let payload;
          try {
            payload = JSON.parse(jsonText);
          } catch (error) {
            throw new Error(`Invalid JSON: ${error.message}`);
          }
          if (!payload || typeof payload !== "object") {
            throw new Error("JSON must contain an object.");
          }
          if (payload.schemaVersion !== undefined && Number(payload.schemaVersion) !== 1) {
            throw new Error("Unsupported JSON schemaVersion. Supported version: 1.");
          }
          if (!Array.isArray(payload.questions)) {
            throw new Error("JSON must contain a questions array.");
          }
          if (!payload.questions.length || payload.questions.length > 500) {
            throw new Error("JSON must contain between 1 and 500 questions.");
          }
    
          const validQuestions = [];
          payload.questions.forEach((question, index) => {
            const rowNumber = index + 1;
            const text = typeof question?.text === "string" ? question.text.trim() : "";
            const options = Array.isArray(question?.options)
              ? question.options.map((option) => typeof option === "string" ? option.trim() : "")
              : [];
            const correct = Number(question?.correct);
            const imageName = typeof question?.image === "string" ? path.basename(question.image.trim()) : "";
            if (!text) errors.push(`Question ${rowNumber}: missing question text.`);
            if (options.length !== 4 || options.some((option) => !option)) {
              errors.push(`Question ${rowNumber}: exactly four non-empty options are required.`);
            }
            if (!Number.isSafeInteger(correct) || correct < 0 || correct > 3) {
              errors.push(`Question ${rowNumber}: correct must be 0, 1, 2, or 3.`);
            }
            if (imageName && !extractedAssets.some((asset) => asset.filename === imageName)) {
              errors.push(`Question ${rowNumber}: image "${imageName}" was not found in the ZIP.`);
            }
            if (text && options.length === 4 && options.every(Boolean) &&
                Number.isSafeInteger(correct) && correct >= 0 && correct <= 3 &&
                (!imageName || extractedAssets.some((asset) => asset.filename === imageName))) {
              const asset = extractedAssets.find((item) => item.filename === imageName);
              validQuestions.push({
                text,
                options: options.map((optionText) => ({ text: optionText, image: "" })),
                correct,
                image: asset?.storedName || "",
              });
            }
          });
    
          await runDb(
            `INSERT INTO new_setter_import_jobs
             (operator_staff_id, import_type, source_name, status, valid_count,
              invalid_count, error_report, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [
              staff.id,
              extension === ".zip" ? "json-zip" : "json",
              req.file.originalname,
              errors.length ? "preview-with-errors" : "previewed",
              validQuestions.length,
              errors.length,
              errors.length ? errors.join("\n") : null,
            ]
          );
          return res.json({
            success: true,
            questions: validQuestions,
            validCount: validQuestions.length,
            invalidCount: errors.length,
            errors,
          });
        } catch (error) {
          await runDb(
            `INSERT INTO new_setter_import_jobs
             (operator_staff_id, import_type, source_name, status, valid_count,
              invalid_count, error_report, completed_at)
             VALUES (?, ?, ?, 'failed', 0, 1, ?, CURRENT_TIMESTAMP)`,
            [staff.id, extension === ".zip" ? "json-zip" : "json", req.file.originalname, error.message]
          ).catch(() => {});
          return res.status(400).json({ success: false, message: error.message });
        }
      }
    );
    
    app.get("/setter/new/api/excel/template", requireStaff, async (req, res) => {
      try {
        const workbook = new ExcelJS.Workbook();
        workbook.creator = "Anoda CBT";
        const sheet = workbook.addWorksheet("Questions");
        sheet.columns = [
          { header: "Question", key: "question", width: 55 },
          { header: "Option A", key: "optionA", width: 24 },
          { header: "Option B", key: "optionB", width: 24 },
          { header: "Option C", key: "optionC", width: 24 },
          { header: "Option D", key: "optionD", width: 24 },
          { header: "Correct", key: "correct", width: 12 },
          { header: "Image Filename", key: "image", width: 24 },
        ];
        sheet.addRow({
          question: "Example: Which organelle is responsible for aerobic respiration?",
          optionA: "Ribosome",
          optionB: "Mitochondrion",
          optionC: "Golgi apparatus",
          optionD: "Lysosome",
          correct: "B",
          image: "",
        });
        sheet.getRow(1).font = { bold: true };
        sheet.views = [{ state: "frozen", ySplit: 1 }];
        const buffer = await workbook.xlsx.writeBuffer();
        res.set({
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": 'attachment; filename="anoda-cbt-excel-template.xlsx"',
        });
        return res.send(Buffer.from(buffer));
      } catch (error) {
        console.error("Excel template creation failed:", error);
        return res.status(500).json({ success: false, message: "The Excel template could not be created." });
      }
    });
    
    app.post(
      "/setter/new/api/excel/preview",
      requireStaff,
      excelImportUpload.single("importFile"),
      async (req, res) => {
        if (!req.file) {
          return res.status(400).json({ success: false, message: "Choose an XLSX workbook or ZIP file." });
        }
        const staff = req.session.teacher;
        const extension = path.extname(req.file.originalname).toLowerCase();
        let workbookBuffer = req.file.buffer;
        const extractedAssets = [];
        const errors = [];
    
        try {
          if (extension === ".zip") {
            const zip = await JSZip.loadAsync(req.file.buffer);
            const workbookNames = Object.keys(zip.files).filter((name) =>
              !zip.files[name].dir &&
              path.extname(name).toLowerCase() === ".xlsx"
            );
            if (workbookNames.length !== 1) {
              throw new Error(`ZIP must contain exactly one XLSX workbook; found ${workbookNames.length}.`);
            }
            workbookBuffer = await zip.files[workbookNames[0]].async("nodebuffer");
    
            const imageEntries = Object.entries(zip.files).filter(([name, entry]) =>
              !entry.dir &&
              [".jpg", ".jpeg", ".png", ".webp"].includes(path.extname(name).toLowerCase())
            );
            if (imageEntries.length > 200) throw new Error("ZIP contains more than 200 images.");
            for (const [entryName, entry] of imageEntries) {
              const data = await entry.async("nodebuffer");
              if (data.length > 5 * 1024 * 1024) {
                errors.push(`${entryName}: image exceeds 5 MB.`);
                continue;
              }
              const imageExtension = path.extname(entryName).toLowerCase();
              const baseName = path.basename(entryName).replace(/[^A-Za-z0-9._-]/g, "_");
              const storedName = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${baseName}`;
              fs.writeFileSync(path.join(projectRoot, "public", "exam_images", storedName), data);
              await runDb(
                `INSERT INTO new_setter_assets
                 (owner_staff_id, filename, stored_name, mime_type, file_size)
                 VALUES (?, ?, ?, ?, ?)`,
                [
                  staff.id,
                  baseName,
                  storedName,
                  imageExtension === ".png" ? "image/png" :
                    imageExtension === ".jpg" || imageExtension === ".jpeg" ? "image/jpeg" : "image/webp",
                  data.length,
                ]
              );
              extractedAssets.push({ filename: baseName, storedName });
            }
          }
    
          let workbook;
          try {
            workbook = XLSX.read(workbookBuffer, { type: "buffer" });
          } catch (error) {
            throw new Error(`Invalid XLSX workbook: ${error.message}`);
          }
          if (!workbook.SheetNames.length) throw new Error("The workbook has no worksheets.");
    
          const validQuestions = [];
          for (const sheetName of workbook.SheetNames) {
            const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], {
              defval: "",
              raw: true,
            });
            if (!rows.length) continue;
            const normalizedHeaders = Object.keys(rows[0]).map((header) => header.trim().toLowerCase());
            const requiredHeaders = ["question", "option a", "option b", "option c", "option d", "correct"];
            const missingHeaders = requiredHeaders.filter((header) => !normalizedHeaders.includes(header));
            if (missingHeaders.length) {
              errors.push(`Worksheet "${sheetName}": missing columns ${missingHeaders.join(", ")}.`);
              continue;
            }
    
            rows.forEach((row, index) => {
              if (Object.values(row).every((value) => String(value ?? "").trim() === "")) return;
              const rowNumber = index + 2;
              const values = Object.fromEntries(
                Object.entries(row).map(([key, value]) => [key.trim().toLowerCase(), value])
              );
              const text = String(values.question ?? "").trim();
              const options = [
                String(values["option a"] ?? "").trim(),
                String(values["option b"] ?? "").trim(),
                String(values["option c"] ?? "").trim(),
                String(values["option d"] ?? "").trim(),
              ];
              const correctValue = String(values.correct ?? "").trim().toUpperCase();
              const correctLetters = { A: 0, B: 1, C: 2, D: 3 };
              let correct = /^[0-3]$/.test(correctValue) ? Number(correctValue) : correctLetters[correctValue];
              const imageName = String(values["image filename"] ?? "").trim();
    
              if (!text) errors.push(`Worksheet "${sheetName}", row ${rowNumber}: missing question.`);
              if (options.some((option) => !option)) {
                errors.push(`Worksheet "${sheetName}", row ${rowNumber}: all four options are required.`);
              }
              if (!Number.isSafeInteger(correct) || correct < 0 || correct > 3) {
                errors.push(`Worksheet "${sheetName}", row ${rowNumber}: correct must be A, B, C, D, 0, 1, 2, or 3.`);
              }
    
              let image = "";
              if (imageName) {
                const basename = path.basename(imageName);
                const asset = extractedAssets.find((item) => item.filename === basename);
                const existingPath = path.join(projectRoot, "public", "exam_images", basename);
                if (asset) {
                  image = asset.storedName;
                } else if (fs.existsSync(existingPath)) {
                  image = basename;
                } else {
                  errors.push(`Worksheet "${sheetName}", row ${rowNumber}: image "${basename}" was not found.`);
                }
              }
    
              if (text && options.every(Boolean) &&
                  Number.isSafeInteger(correct) && correct >= 0 && correct <= 3 &&
                  (!imageName || image)) {
                validQuestions.push({
                  text,
                  options: options.map((optionText) => ({ text: optionText, image: "" })),
                  correct,
                  image,
                });
              }
            });
          }
    
          await runDb(
            `INSERT INTO new_setter_import_jobs
             (operator_staff_id, import_type, source_name, status, valid_count,
              invalid_count, error_report, completed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
            [
              staff.id,
              extension === ".zip" ? "excel-zip" : "excel",
              req.file.originalname,
              errors.length ? "preview-with-errors" : "previewed",
              validQuestions.length,
              errors.length,
              errors.length ? errors.join("\n") : null,
            ]
          );
          return res.json({
            success: true,
            questions: validQuestions,
            validCount: validQuestions.length,
            invalidCount: errors.length,
            errors,
          });
        } catch (error) {
          await runDb(
            `INSERT INTO new_setter_import_jobs
             (operator_staff_id, import_type, source_name, status, valid_count,
              invalid_count, error_report, completed_at)
             VALUES (?, ?, ?, 'failed', 0, 1, ?, CURRENT_TIMESTAMP)`,
            [staff.id, extension === ".zip" ? "excel-zip" : "excel", req.file.originalname, error.message]
          ).catch(() => {});
          return res.status(400).json({ success: false, message: error.message });
        }
      }
    );
    
    app.post("/setter/new/api/publish", requireStaff, async (req, res) => {
      try {
        const isPeriodicTest = req.body.assessmentType === "periodic-test";
        const maximumMark = isPeriodicTest ? 40 : 60;
        const questionsAvailable = Array.isArray(req.body.questions) ? req.body.questions : [];
        const questionsPerStudent = Number(req.body.questionsPerStudent);
        const totalMark = Number(req.body.totalMark);
        const testNumber = Number(req.body.testNumber);
        if (!questionsAvailable.length || questionsAvailable.length > 500) {
          return res.status(400).json({ success: false, message: "Add between 1 and 500 valid questions." });
        }
        if (!Number.isSafeInteger(questionsPerStudent) ||
            questionsPerStudent < 1 ||
            questionsPerStudent > questionsAvailable.length) {
          return res.status(400).json({
            success: false,
            message: `Questions per student must be between 1 and ${questionsAvailable.length}.`,
          });
        }
        const totalCents = Math.round(totalMark * 100);
        if (!Number.isFinite(totalMark) || totalMark <= 0 || totalMark > maximumMark ||
            totalCents % questionsPerStudent !== 0) {
          return res.status(400).json({
            success: false,
            code: "MARK_NOT_DIVISIBLE",
            message: `The total mark must be from 0.01 to ${maximumMark} and divide exactly among the questions.`,
          });
        }
    
        const marksPerQuestion = (totalCents / questionsPerStudent) / 100;
        const normalized = questionsAvailable.map((question, index) => {
          const text = typeof question?.text === "string" ? question.text.trim() : "";
          const options = Array.isArray(question?.options)
            ? question.options.map((option) => typeof option?.text === "string"
                ? option.text.trim()
                : String(option || "").trim())
            : [];
          const correct = Number(question?.correct);
          if (!text || options.length !== 4 || options.some((option) => !option) ||
              !Number.isSafeInteger(correct) || correct < 0 || correct > 3) {
            throw new Error(`Question ${index + 1} is incomplete.`);
          }
          return {
            questionId: crypto.randomUUID(),
            text,
            options,
            correct,
            marks: marksPerQuestion,
            image: typeof question.image === "string" ? question.image.trim() : "",
          };
        });
    
        const academicSession = String(req.body.academicSession || "").trim();
        const term = String(req.body.term || "").trim();
        const studentClass = String(req.body.className || "").trim();
        const subject = String(req.body.subject || "").trim();
        const duration = Number(req.body.duration);
        if (isPeriodicTest) {
          if (!Number.isSafeInteger(testNumber) || testNumber < 1) {
            return res.status(400).json({ success: false, message: "Test number must be a positive whole number." });
          }
          let normalizedSession;
          try {
            normalizedSession = normalizeAcademicSession(academicSession);
          } catch (error) {
            return res.status(400).json({ success: false, message: error.message });
          }
          if (!["First_term", "Second_term", "Third_term"].includes(term) ||
              !subjectLevelForClass(studentClass) || !subjectNameIsValid(subject) ||
              !Number.isSafeInteger(duration) || duration < 1 || duration > 300) {
            return res.status(400).json({ success: false, message: "Choose valid test details and a duration between 1 and 300 minutes." });
          }
          const registeredSubject = await getDb(
            `SELECT 1 FROM subject_catalog WHERE name = ? COLLATE NOCASE AND level_category = ?`,
            [subject, subjectLevelForClass(studentClass)]
          );
          if (!registeredSubject) {
            return res.status(400).json({ success: false, message: "Choose a subject registered for the selected class." });
          }
          const existingTest = await getDb(
            `SELECT paper_id, is_active FROM periodic_test_papers
             WHERE academic_session = ? AND term = ? AND class = ?
               AND subject = ? COLLATE NOCASE AND test_number = ?`,
            [normalizedSession, term, studentClass, subject, testNumber]
          );
          if (existingTest?.is_active) {
            return res.status(409).json({ success: false, message: "Deactivate this periodic test before editing it." });
          }
          if (existingTest) {
            const existingAttempt = await getDb(
              `SELECT 1 FROM exam_attempts WHERE paper_id = ?
               UNION ALL SELECT 1 FROM results WHERE paper_id = ? LIMIT 1`,
              [existingTest.paper_id, existingTest.paper_id]
            );
            if (existingAttempt) {
              return res.status(409).json({ success: false, message: "This periodic test already has student attempts or results and can no longer be edited." });
            }
          }
          const paperId = existingTest?.paper_id || crypto.randomUUID();
          const status = req.session.teacher.role === "superadmin" ? "approved" : "submitted_for_review";
          await runDb(
            `INSERT INTO periodic_test_papers
             (paper_id, academic_session, term, class, subject, test_number, duration_minutes,
              maximum_marks, questions_per_student, shuffle_questions, shuffle_options,
              questions_json, lifecycle_status, is_active, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, CURRENT_TIMESTAMP)
             ON CONFLICT(academic_session, term, class, subject, test_number) DO UPDATE SET
               duration_minutes = excluded.duration_minutes,
               maximum_marks = excluded.maximum_marks,
               questions_per_student = excluded.questions_per_student,
               shuffle_questions = excluded.shuffle_questions,
               shuffle_options = excluded.shuffle_options,
               questions_json = excluded.questions_json,
               lifecycle_status = excluded.lifecycle_status,
               is_active = 0,
               updated_at = CURRENT_TIMESTAMP`,
            [
              paperId, normalizedSession, term, studentClass, subject.trim(), testNumber,
              duration, totalCents / 100, questionsPerStudent,
              req.body.shuffleQuestions ? 1 : 0, req.body.shuffleOptions ? 1 : 0,
              JSON.stringify(normalized), status,
            ]
          );
          if (Number.isSafeInteger(Number(req.body.draftId))) {
            await runDb(
              `UPDATE new_setter_drafts
               SET status = 'published', updated_at = CURRENT_TIMESTAMP
               WHERE id = ?`,
              [Number(req.body.draftId)]
            );
          }
          return res.status(201).json({
            success: true,
            paperId,
            questionsAvailable: normalized.length,
            questionsPerStudent,
            totalMark,
            marksPerQuestion,
            assessmentType: "periodic-test",
            testNumber,
            message: status === "approved"
              ? "Periodic test saved. Activate it from Periodic Test Management when students are ready."
              : "Periodic test submitted for review.",
          });
        }
        const paper = await persistExamPaperWithSubjectCheck({
          academicSession,
          term,
          studentClass,
          subject,
          duration,
          questions: normalized,
          lifecycleStatus: req.session.teacher.role === "superadmin"
            ? "approved"
            : "submitted_for_review",
          approvedBy: req.session.teacher.role === "superadmin"
            ? req.session.teacher.id
            : null,
        });
    
        await runDb(`DELETE FROM exam_question_rules WHERE paper_id = ?`, [paper.paperId]);
        await runDb(
          `INSERT INTO exam_question_rules
           (paper_id, bank_id, question_count, shuffle_questions, shuffle_options, topic_quotas, difficulty_rules)
           VALUES (?, NULL, ?, ?, ?, '{}', '{}')`,
          [
            paper.paperId,
            questionsPerStudent,
            req.body.shuffleQuestions ? 1 : 0,
            req.body.shuffleOptions ? 1 : 0,
          ]
        );
        await runDb(
          `INSERT INTO active_exams (subject, class, is_active, paper_id)
           VALUES (?, ?, 0, ?)
           ON CONFLICT(subject, class) DO UPDATE SET
             is_active = 0,
             paper_id = excluded.paper_id`,
          [subject, studentClass, paper.paperId]
        );
        if (Number.isSafeInteger(Number(req.body.draftId))) {
          await runDb(
            `UPDATE new_setter_drafts
             SET status = 'published', updated_at = CURRENT_TIMESTAMP
             WHERE id = ?`,
            [Number(req.body.draftId)]
          );
        }
    
        return res.status(201).json({
          success: true,
          paperId: paper.paperId,
          questionsAvailable: normalized.length,
          questionsPerStudent,
          totalMark,
          marksPerQuestion,
        });
      } catch (error) {
        console.error("Fresh setter paper publication failed:", error);
        return res.status(error.status || 400).json({
          success: false,
          message: error.message || "The examination could not be published.",
        });
      }
    });
    
    app.post("/setter/new/api/configuration/validate", requireStaff, (req, res) => {
      const questionsAvailable = Number(req.body.questionsAvailable);
      const questionsPerStudent = Number(req.body.questionsPerStudent);
      const totalMark = Number(req.body.totalMark);
      const maximumMark = req.body.assessmentType === "periodic-test" ? 40 : 60;
      const randomize = req.body.randomize === true || req.body.randomize === "yes";
      const shuffleQuestions = randomize &&
        (req.body.shuffleQuestions === true || req.body.shuffleQuestions === "yes");
      const shuffleOptions = randomize &&
        (req.body.shuffleOptions === true || req.body.shuffleOptions === "yes");
      try {
        const configuration = validateNewSetterConfiguration(
          questionsAvailable,
          questionsPerStudent,
          totalMark,
          maximumMark
        );
        return res.json({
          success: true,
          ...configuration,
          randomize,
          shuffleQuestions,
          shuffleOptions,
        });
      } catch (error) {
        return res.status(400).json({
          success: false,
          code: "MARK_NOT_DIVISIBLE",
          message: error.message,
        });
      }
    });
    
    app.post("/setter/new/api/drafts", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      try {
        const metadata = req.body.metadata || {};
        const defaultTitle = [
          String(metadata.subject || "").trim(),
          String(metadata.className || "").trim(),
          String(metadata.term || "").trim(),
          String(metadata.academicSession || "").trim(),
        ].filter(Boolean).join("_").replace(/\s+/g, "_") || "Untitled examination draft";
        const draftTitle = String(metadata.title || "").trim() || defaultTitle;
        metadata.title = draftTitle;
        const snapshot = JSON.stringify({
          settingMethod: ["manual", "json", "excel"].includes(req.body.settingMethod)
            ? req.body.settingMethod
            : "manual",
          metadata,
          configuration: req.body.configuration || {},
          questions: Array.isArray(req.body.questions) ? req.body.questions : [],
          assets: Array.isArray(req.body.assets) ? req.body.assets : [],
        });
        const created = await runDb(
          `INSERT INTO new_setter_drafts
           (owner_staff_id, setting_method, metadata_json, configuration_json, questions_json,
            asset_manifest_json, status, revision_no, updated_by)
           VALUES (?, ?, ?, ?, ?, ?, 'draft', 1, ?)`,
          [
            staff.id,
            JSON.parse(snapshot).settingMethod,
            JSON.stringify(metadata),
            JSON.stringify(req.body.configuration || {}),
            JSON.stringify(Array.isArray(req.body.questions) ? req.body.questions : []),
            JSON.stringify(Array.isArray(req.body.assets) ? req.body.assets : []),
            staff.id,
          ]
        );
        await runDb(
          `INSERT INTO new_setter_draft_revisions
           (draft_id, revision_no, snapshot_json, changed_by, change_reason)
           VALUES (?, 1, ?, ?, 'Draft created')`,
          [created.lastID, snapshot, staff.id]
        );
        await runDb(
          `INSERT OR IGNORE INTO new_setter_draft_collaborators
           (draft_id, staff_id, access_level, last_opened_at, last_saved_at)
           VALUES (?, ?, 'owner', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          [created.lastID, staff.id]
        );
        return res.status(201).json({ success: true, draftId: created.lastID, revisionNo: 1 });
      } catch (error) {
        console.error("Fresh setter draft creation failed:", error);
        return res.status(500).json({ success: false, message: "The draft could not be created." });
      }
    });
    
    app.get("/setter/new/api/drafts", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      try {
        const accessScope = getNewSetterDraftAccessScope(staff);
        const drafts = await allDb(
          `SELECT d.*, s.full_name, s.username
           FROM new_setter_drafts d
           LEFT JOIN staff s ON s.id = d.owner_staff_id
           WHERE d.status != 'archived' AND ${accessScope.clause}
           ORDER BY d.updated_at DESC`,
          accessScope.params
        );
        return res.json({ success: true, drafts });
      } catch (error) {
        console.error("Fresh setter draft list failed:", error);
        return res.status(500).json({ success: false, message: "Drafts could not be loaded." });
      }
    });
    
    app.get("/setter/new/api/drafts/:draftId", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      const draftId = Number(req.params.draftId);
      try {
        const draft = await getDb(`SELECT * FROM new_setter_drafts WHERE id = ?`, [draftId]);
        if (!draft) return res.status(404).json({ success: false, message: "Draft not found." });
        if (!canAccessNewSetterDraft(draft, staff)) {
          return res.status(404).json({ success: false, message: "Draft not found." });
        }
        let questions;
        try {
          questions = JSON.parse(draft.questions_json || "[]");
        } catch (_) {
          questions = [];
        }
        let configuration;
        try {
          configuration = JSON.parse(draft.configuration_json || "{}");
        } catch (_) {
          configuration = {};
        }
        let metadata;
        try {
          metadata = JSON.parse(draft.metadata_json || "{}");
        } catch (_) {
          metadata = {};
        }
        let assets;
        try {
          assets = JSON.parse(draft.asset_manifest_json || "[]");
        } catch (_) {
          assets = [];
        }
        return res.json({
          success: true,
          draft,
          snapshot: { settingMethod: draft.setting_method, metadata, configuration, questions, assets },
        });
      } catch (error) {
        console.error("Fresh setter draft load failed:", error);
        return res.status(500).json({ success: false, message: "The draft could not be loaded." });
      }
    });
    
    app.put("/setter/new/api/drafts/:draftId", requireStaff, async (req, res) => {
      const staff = req.session.teacher;
      const draftId = Number(req.params.draftId);
      const requestedRevision = Number(req.body.revisionNo);
      try {
        await runDb("BEGIN IMMEDIATE");
        const draft = await getDb(`SELECT * FROM new_setter_drafts WHERE id = ?`, [draftId]);
        if (!draft) {
          await runDb("ROLLBACK");
          return res.status(404).json({ success: false, message: "Draft not found." });
        }
        if (!canAccessNewSetterDraft(draft, staff)) {
          await runDb("ROLLBACK");
          return res.status(404).json({ success: false, message: "Draft not found." });
        }
        if (!Number.isSafeInteger(requestedRevision) || requestedRevision !== draft.revision_no) {
          await runDb("ROLLBACK");
          return res.status(409).json({
            success: false,
            code: "REVISION_CONFLICT",
            revisionNo: draft.revision_no,
            message: `This draft changed to revision ${draft.revision_no}. Reload it before saving.`,
          });
        }
    
        const settingMethod = ["manual", "json", "excel"].includes(req.body.settingMethod)
          ? req.body.settingMethod
          : "manual";
        const snapshot = JSON.stringify({
          settingMethod,
          metadata: req.body.metadata || {},
          configuration: req.body.configuration || {},
          questions: Array.isArray(req.body.questions) ? req.body.questions : [],
          assets: Array.isArray(req.body.assets) ? req.body.assets : [],
        });
        const nextRevision = draft.revision_no + 1;
        await runDb(
          `UPDATE new_setter_drafts
           SET setting_method = ?, metadata_json = ?, configuration_json = ?, questions_json = ?,
               asset_manifest_json = ?, revision_no = ?, updated_at = CURRENT_TIMESTAMP, updated_by = ?
           WHERE id = ?`,
          [
            settingMethod,
            JSON.stringify(req.body.metadata || {}),
            JSON.stringify(req.body.configuration || {}),
            JSON.stringify(Array.isArray(req.body.questions) ? req.body.questions : []),
            JSON.stringify(Array.isArray(req.body.assets) ? req.body.assets : []),
            nextRevision,
            staff.id,
            draftId,
          ]
        );
        await runDb(
          `INSERT INTO new_setter_draft_revisions
           (draft_id, revision_no, snapshot_json, changed_by, change_reason)
           VALUES (?, ?, ?, ?, ?)`,
          [draftId, nextRevision, snapshot, staff.id, req.body.changeReason || "Autosave"]
        );
        await runDb(
          `UPDATE new_setter_draft_collaborators
           SET last_saved_at = CURRENT_TIMESTAMP
           WHERE draft_id = ? AND staff_id = ?`,
          [draftId, staff.id]
        );
        await runDb("COMMIT");
        return res.json({ success: true, revisionNo: nextRevision });
      } catch (error) {
        try { await runDb("ROLLBACK"); } catch (_) {}
        console.error("Fresh setter draft save failed:", error);
        return res.status(500).json({ success: false, message: "The draft could not be saved." });
      }
    });
    
    app.post("/setter/new/api/validate", requireStaff, async (req, res) => {
      try {
        const questions = Array.isArray(req.body.questions) ? req.body.questions : [];
        if (!questions.length || questions.length > 500) {
          return res.status(400).json({
            valid: false,
            message: "Add between 1 and 500 questions.",
          });
        }
    
        const normalized = questions.map((question, index) => {
          const text = typeof question?.text === "string" ? question.text.trim() : "";
          const options = Array.isArray(question?.options)
            ? question.options.map((option) => typeof option?.text === "string"
                ? option.text.trim()
                : "")
            : [];
          const correct = Number(question?.correct);
          if (!text) throw new Error(`Question ${index + 1} needs question text.`);
          if (options.length !== 4 || options.some((option) => !option)) {
            throw new Error(`Question ${index + 1} needs all four answer options.`);
          }
          if (!Number.isSafeInteger(correct) || correct < 0 || correct > 3) {
            throw new Error(`Question ${index + 1} needs a valid correct answer.`);
          }
          return {
            text,
            options,
            correct,
            image: typeof question.image === "string" ? question.image.trim() : "",
          };
        });
    
        return res.json({ valid: true, questions: normalized });
      } catch (error) {
        return res.status(400).json({ valid: false, message: error.message });
      }
    });
}

module.exports = { registerNewSetterRoutes: registerNewSetterRoutes };
