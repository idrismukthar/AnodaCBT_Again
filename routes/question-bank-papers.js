const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const ExcelJS = require("exceljs");
const JSZip = require("jszip");

function registerQuestionBankPaperRoutes({
    app,
    requireStaff,
    allDb,
    getDb,
    persistExamPaperWithSubjectCheck,
    deleteExamPaperRecord,
    projectRoot,
  }) {
  app.get("/question-bank/api/papers", requireStaff, async (req, res) => {
    try {
      const papers = await allDb(
        `SELECT paper_id AS paperId, academic_session AS academicSession, term,
                class AS className, subject, duration_minutes AS duration,
                updated_at AS updatedAt,
                (SELECT COUNT(*) FROM json_each(exam_papers.questions_json)) AS questionCount
         FROM exam_papers
         ORDER BY academic_session DESC, term, class, subject COLLATE NOCASE`
      );
      return res.json({ success: true, papers });
    } catch (error) {
      console.error("Question bank paper list failed:", error);
      return res.status(500).json({ success: false, message: "Exams could not be loaded." });
    }
  });

  app.get("/question-bank/api/papers/:paperId", requireStaff, async (req, res) => {
    try {
      const paper = await getDb(
        `SELECT paper_id AS paperId, academic_session AS academicSession, term,
                class AS className, subject, duration_minutes AS duration, questions_json
         FROM exam_papers WHERE paper_id = ?`,
        [req.params.paperId]
      );
      if (!paper) return res.status(404).json({ success: false, message: "That exam paper was not found." });
      let questions;
      try {
        questions = JSON.parse(paper.questions_json);
      } catch (error) {
        console.error(`Question bank paper ${paper.paperId} contains invalid JSON:`, error);
        return res.status(500).json({ success: false, message: "This exam contains invalid question data." });
      }
      return res.json({
        success: true,
        paper: {
          paperId: paper.paperId,
          academicSession: paper.academicSession,
          term: paper.term,
          className: paper.className,
          subject: paper.subject,
          duration: paper.duration,
          questions,
        },
      });
    } catch (error) {
      console.error("Question bank paper load failed:", error);
      return res.status(500).json({ success: false, message: "The exam could not be loaded." });
    }
  });

  app.put("/question-bank/api/papers/:paperId", requireStaff, async (req, res) => {
    const questions = req.body?.questions;
    if (!Array.isArray(questions) || !questions.length || questions.length > 500) {
      return res.status(400).json({ success: false, message: "An exam must contain between 1 and 500 questions." });
    }
    try {
      const paper = await getDb(
        `SELECT paper_id, academic_session, term, class, subject, duration_minutes
         FROM exam_papers WHERE paper_id = ?`,
        [req.params.paperId]
      );
      if (!paper) return res.status(404).json({ success: false, message: "That exam paper was not found." });

      const activeExam = await getDb(
        `SELECT 1 FROM active_exams WHERE paper_id = ? AND is_active = 1 LIMIT 1`,
        [paper.paper_id]
      );
      if (activeExam) {
        return res.status(409).json({ success: false, message: "Turn off this exam before editing its questions." });
      }
      const unfinishedAttempt = await getDb(
        `SELECT 1 FROM exam_attempts WHERE paper_id = ? LIMIT 1`,
        [paper.paper_id]
      );
      if (unfinishedAttempt) {
        return res.status(409).json({
          success: false,
          message: "A student has an unfinished attempt. Wait for it to finish before editing this exam.",
        });
      }
      const questionRule = await getDb(
        `SELECT question_count, bank_id FROM exam_question_rules WHERE paper_id = ? ORDER BY id DESC LIMIT 1`,
        [paper.paper_id]
      );
      const perStudentCountReduced = Boolean(questionRule && questionRule.question_count > questions.length);

      const saved = await persistExamPaperWithSubjectCheck({
        paperId: paper.paper_id,
        academicSession: paper.academic_session,
        term: paper.term,
        studentClass: paper.class,
        subject: paper.subject,
        duration: paper.duration_minutes,
        questions: questions.map((question) => question?.questionId
          ? question
          : { ...question, questionId: crypto.randomUUID() }),
        detachFromBank: true,
        lifecycleStatus: "submitted_for_review",
      });
      return res.json({
        success: true,
        message: questionRule?.bank_id
          ? perStudentCountReduced
            ? `Exam saved as a fixed question set. The per-student question count was reduced to ${saved.questions.length} to match the available questions.`
            : "Exam saved as a fixed question set; it no longer draws random questions from its bank."
          : perStudentCountReduced
          ? `Exam saved. The per-student question count was reduced to ${saved.questions.length} to match the available questions.`
          : "Exam questions saved.",
        questionCount: saved.questions.length,
      });
    } catch (error) {
      console.error("Question bank paper update failed:", error);
      return res.status(error.status || 400).json({
        success: false,
        message: error.message || "The exam could not be updated.",
      });
    }
  });

  app.delete("/question-bank/api/papers/:paperId", requireStaff, async (req, res) => {
    try {
      const message = await deleteExamPaperRecord(req.params.paperId);
      return res.json({ success: true, message });
    } catch (error) {
      console.error("Question bank exam deletion failed:", error);
      return res.status(error.status || 500).json({
        success: false,
        message: error.message || "The exam could not be deleted.",
      });
    }
  });

  app.get("/question-bank/api/papers/:paperId/export", requireStaff, async (req, res) => {
    const format = String(req.query.format || "").toLowerCase();
    if (!["json", "xlsx", "docx"].includes(format)) {
      return res.status(400).json({ success: false, message: "Choose JSON, Excel, or Word format." });
    }
    try {
      const paper = await getDb(
        `SELECT paper_id, academic_session, term, class, subject, duration_minutes, questions_json
         FROM exam_papers WHERE paper_id = ?`,
        [req.params.paperId]
      );
      if (!paper) return res.status(404).json({ success: false, message: "That exam paper was not found." });
      const questions = JSON.parse(paper.questions_json);
      const baseName = `${paper.academic_session}_${paper.term}_${paper.class}_${paper.subject}`
        .replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
      const exportedPaper = {
        schemaVersion: 1,
        paperId: paper.paper_id,
        academicSession: paper.academic_session,
        term: paper.term,
        class: paper.class,
        subject: paper.subject,
        durationMinutes: paper.duration_minutes,
        questions,
      };
      if (format === "json") {
        res.set({
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${baseName}.json"`,
        });
        return res.send(JSON.stringify(exportedPaper, null, 2));
      }
      if (format === "xlsx") {
        const workbook = new ExcelJS.Workbook();
        const details = workbook.addWorksheet("Exam details");
        details.addRows([
          ["Academic session", paper.academic_session],
          ["Term", paper.term.replace(/_/g, " ")],
          ["Class", paper.class],
          ["Subject", paper.subject],
          ["Duration (minutes)", paper.duration_minutes],
        ]);
        details.getColumn(1).width = 24;
        details.getColumn(2).width = 32;
        const sheet = workbook.addWorksheet("Questions");
        sheet.columns = [
          { header: "Question", key: "text", width: 55 },
          { header: "Option A", key: "optionA", width: 30 },
          { header: "Option B", key: "optionB", width: 30 },
          { header: "Option C", key: "optionC", width: 30 },
          { header: "Option D", key: "optionD", width: 30 },
          { header: "Correct option", key: "correct", width: 16 },
          { header: "Marks", key: "marks", width: 10 },
          { header: "Image", key: "image", width: 35 },
        ];
        sheet.addRows(questions.map((question) => ({
          text: question.text,
          optionA: question.options?.[0] || "",
          optionB: question.options?.[1] || "",
          optionC: question.options?.[2] || "",
          optionD: question.options?.[3] || "",
          correct: ["A", "B", "C", "D"][question.correct] || "",
          marks: question.marks || 1,
          image: typeof question.image === "string" ? question.image : "",
        })));
        sheet.getRow(1).font = { bold: true };
        const workbookBuffer = await workbook.xlsx.writeBuffer();
        res.set({
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${baseName}.xlsx"`,
        });
        return res.send(Buffer.from(workbookBuffer));
      }

      const escapeXml = (value) => String(value ?? "").replace(/[<>&'"]/g, (character) => ({
        "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;",
      })[character]);
      const paragraph = (text, bold = false) =>
        `<w:p><w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
      const imageParagraph = (id, fileName) =>
        `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="4572000" cy="2743200"/><wp:docPr id="${id}" name="${escapeXml(fileName)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${escapeXml(fileName)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImage${id}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4572000" cy="2743200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
      const imageRelationships = [];
      const mediaFiles = [];
      const imageContentTypes = new Map();
      const documentBody = [
        paragraph(`${paper.subject} — ${paper.class}`, true),
        paragraph(`${paper.academic_session} · ${paper.term.replace(/_/g, " ")} · ${paper.duration_minutes} minutes`),
      ];
      for (const [index, question] of questions.entries()) {
        documentBody.push(
          paragraph(`${index + 1}. ${question.text} (${question.marks || 1} mark${Number(question.marks || 1) === 1 ? "" : "s"})`, true)
        );
        if (typeof question.image === "string" && question.image) {
          const imageName = path.basename(question.image.replace(/\\/g, "/"));
          const extension = path.extname(imageName).toLowerCase();
          const contentType = {
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
            ".webp": "image/webp",
          }[extension];
          if (contentType && !/^https?:\/\//i.test(question.image)) {
            const imageDirectory = path.resolve(projectRoot, "public", "exam_images");
            const imagePath = path.resolve(imageDirectory, imageName);
            if (!imagePath.startsWith(`${imageDirectory}${path.sep}`)) {
              throw Object.assign(new Error("An exam image has an invalid file path."), { status: 422 });
            }
            let imageBuffer;
            try {
              imageBuffer = await fs.promises.readFile(imagePath);
            } catch (error) {
              console.error(`Question ${index + 1} image could not be read for Word export:`, error);
              throw Object.assign(
                new Error(`The image for question ${index + 1} could not be included in the Word document.`),
                { status: 422 }
              );
            }
            const imageId = imageRelationships.length + 1;
            const extensionName = extension.slice(1);
            const mediaName = `image-${imageId}.${extensionName}`;
            imageRelationships.push(
              `<Relationship Id="rIdImage${imageId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${mediaName}"/>`
            );
            mediaFiles.push({ name: mediaName, buffer: imageBuffer });
            imageContentTypes.set(extensionName, contentType);
            documentBody.push(imageParagraph(imageId, imageName));
          } else {
            const imageReference = /^https?:\/\//i.test(question.image)
              ? question.image
              : question.image.startsWith("/") ? question.image : `/exam_images/${question.image}`;
            documentBody.push(paragraph(
              `Image: ${imageReference}`
            ));
          }
        }
        (Array.isArray(question.options) ? question.options : []).forEach((option, optionIndex) => {
          documentBody.push(
            paragraph(`${String.fromCharCode(65 + optionIndex)}. ${option}${question.correct === optionIndex ? " (Correct answer)" : ""}`)
          );
        });
      }
      const zip = new JSZip();
      zip.file("[Content_Types].xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[...imageContentTypes].map(([extension, contentType]) => `<Default Extension="${extension}" ContentType="${contentType}"/>`).join("")}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
      zip.file("_rels/.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
      zip.file("word/_rels/document.xml.rels",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${imageRelationships.join("")}</Relationships>`);
      mediaFiles.forEach((image) => zip.file(`word/media/${image.name}`, image.buffer));
      zip.file("word/document.xml",
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${documentBody.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`);
      const documentBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
      res.set({
        "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "Content-Disposition": `attachment; filename="${baseName}.docx"`,
      });
      return res.send(documentBuffer);
    } catch (error) {
      console.error("Question bank export failed:", error);
      return res.status(error.status || 500).json({
        success: false,
        message: error.status ? error.message : "The exam could not be exported.",
      });
    }
  });


}

module.exports = { registerQuestionBankPaperRoutes };
