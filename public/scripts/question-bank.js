(() => {
  const sessionSelect = document.getElementById("bankSession");
  const termSelect = document.getElementById("bankTerm");
  const classSelect = document.getElementById("bankClass");
  const subjectSelect = document.getElementById("bankSubject");
  const rows = document.getElementById("bankPaperRows");
  const countLabel = document.getElementById("bankResultCount");
  const bankMessage = document.getElementById("bankMessage");
  const editorDialog = document.getElementById("questionEditorDialog");
  const editorForm = document.getElementById("questionEditorForm");
  const editorList = document.getElementById("questionEditorList");
  const editorMessage = document.getElementById("questionEditorMessage");
  const saveQuestionsButton = document.getElementById("saveBankQuestions");
  const exportDialog = document.getElementById("exportDialog");
  const exportForm = document.getElementById("exportForm");
  const exportMessage = document.getElementById("exportMessage");
  let papers = [];
  let currentPaper = null;
  let exportingPaperId = null;
  let editorQuestionSerial = 0;
  let pendingImageUploads = 0;
  const FILTER_STORAGE_KEY = "tlmps-question-bank-filters-v1";

  function readSavedFilters() {
    try {
      const filters = JSON.parse(localStorage.getItem(FILTER_STORAGE_KEY) || "{}");
      return filters && typeof filters === "object" && !Array.isArray(filters) ? filters : {};
    } catch {
      return {};
    }
  }

  function saveFilters() {
    try {
      localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({
        session: sessionSelect.value,
        term: termSelect.value,
        className: classSelect.value,
      }));
    } catch (error) {
      console.warn("Question bank filters could not be saved:", error);
    }
  }

  function sortTerms(terms) {
    const order = ["First_term", "Second_term", "Third_term"];
    return [...terms].sort((left, right) => order.indexOf(left) - order.indexOf(right));
  }

  function setMessage(element, text, isError = false) {
    element.textContent = text;
    element.className = `form-message${text ? (isError ? " error" : " success") : ""}`;
  }

  async function readJson(response) {
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error("The server returned an unreadable response.");
    }
    if (!response.ok || result.success === false) {
      throw new Error(result.message || "The request could not be completed.");
    }
    return result;
  }

  function fillSelect(select, values, placeholder, selectedValue = "") {
    select.replaceChildren(new Option(placeholder, ""));
    values.forEach((value) => {
      const label = select === termSelect ? value.replace(/_/g, " ") : value;
      select.add(new Option(label, value));
    });
    select.disabled = values.length === 0;
    select.value = values.includes(selectedValue) ? selectedValue : "";
  }

  function updateFilters(changed) {
    if (changed === "session") {
      const matching = papers.filter((paper) => paper.academicSession === sessionSelect.value);
      fillSelect(termSelect, sortTerms(new Set(matching.map((paper) => paper.term))),
        sessionSelect.value ? "Choose a term" : "Choose a session first");
      fillSelect(classSelect, [], "Choose a term first");
      fillSelect(subjectSelect, [], "Choose a class first");
    } else if (changed === "term") {
      const matching = papers.filter((paper) =>
        paper.academicSession === sessionSelect.value && paper.term === termSelect.value
      );
      fillSelect(classSelect, [...new Set(matching.map((paper) => paper.className))]
        .sort((left, right) => left.localeCompare(right, undefined, { numeric: true })),
        termSelect.value ? "Choose a class" : "Choose a term first");
      fillSelect(subjectSelect, [], "Choose a class first");
    } else if (changed === "class") {
      const matching = papers.filter((paper) =>
        paper.academicSession === sessionSelect.value &&
        paper.term === termSelect.value &&
        paper.className === classSelect.value
      );
      fillSelect(subjectSelect, [...new Set(matching.map((paper) => paper.subject))]
        .sort((left, right) => left.localeCompare(right)),
      classSelect.value ? "Choose a subject" : "Choose a class first");
    }
    saveFilters();
    renderPapers();
  }

  function addActionButton(label, className, action, paper) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `button button-small ${className}`;
    button.textContent = label;
    button.addEventListener("click", () => action(paper));
    return button;
  }

  function renderPapers() {
    const selected = sessionSelect.value && termSelect.value && classSelect.value && subjectSelect.value;
    const matching = selected
      ? papers.filter((paper) =>
        paper.academicSession === sessionSelect.value &&
        paper.term === termSelect.value &&
        paper.className === classSelect.value &&
        paper.subject === subjectSelect.value
      )
      : [];
    countLabel.textContent = selected ? `${matching.length} exam${matching.length === 1 ? "" : "s"}` : "";
    rows.replaceChildren();
    if (!selected) {
      const row = rows.insertRow();
      const cell = row.insertCell();
      cell.colSpan = 5;
      cell.className = "empty-state";
      cell.textContent = "Choose all four filters to find exams.";
      return;
    }
    if (!matching.length) {
      const row = rows.insertRow();
      const cell = row.insertCell();
      cell.colSpan = 5;
      cell.className = "empty-state";
      cell.textContent = "No exam matches these filters.";
      return;
    }
    matching.forEach((paper) => {
      const row = rows.insertRow();
      const subjectCell = row.insertCell();
      subjectCell.className = "table-primary";
      subjectCell.textContent = paper.subject;
      const termCell = row.insertCell();
      termCell.textContent = `${paper.academicSession} · ${paper.term.replace(/_/g, " ")}`;
      row.insertCell().textContent = paper.className;
      row.insertCell().textContent = String(paper.questionCount);
      const actions = row.insertCell();
      const actionGroup = document.createElement("div");
      actionGroup.className = "table-actions question-bank-actions";
      actionGroup.append(
        addActionButton("Edit", "button-quiet", openEditor, paper),
        addActionButton("Download", "button-quiet", openExportDialog, paper),
        addActionButton("Delete exam", "button-danger", deletePaper, paper)
      );
      actions.appendChild(actionGroup);
    });
  }

  async function loadPapers() {
    const savedFilters = readSavedFilters();
    const previousFilters = {
      session: sessionSelect.value || savedFilters.session,
      term: termSelect.value || savedFilters.term,
      className: classSelect.value || savedFilters.className,
      subject: subjectSelect.value,
    };
    setMessage(bankMessage, "");
    try {
      const result = await readJson(await fetch("/question-bank/api/papers"));
      papers = result.papers;
      fillSelect(sessionSelect, [...new Set(papers.map((paper) => paper.academicSession))]
        .sort().reverse(), papers.length ? "Choose a session" : "No exams available", previousFilters.session);
      if (sessionSelect.value) {
        const sessionPapers = papers.filter((paper) => paper.academicSession === sessionSelect.value);
        fillSelect(termSelect, sortTerms(new Set(sessionPapers.map((paper) => paper.term))),
          "Choose a term", previousFilters.term);
      } else {
        fillSelect(termSelect, [], "Choose a session first");
      }
      if (termSelect.value) {
        const termPapers = papers.filter((paper) =>
          paper.academicSession === sessionSelect.value && paper.term === termSelect.value
        );
        fillSelect(classSelect, [...new Set(termPapers.map((paper) => paper.className))]
          .sort((left, right) => left.localeCompare(right, undefined, { numeric: true })),
          "Choose a class", previousFilters.className);
      } else {
        fillSelect(classSelect, [], "Choose a term first");
      }
      if (classSelect.value) {
        const classPapers = papers.filter((paper) =>
          paper.academicSession === sessionSelect.value &&
          paper.term === termSelect.value &&
          paper.className === classSelect.value
        );
        fillSelect(subjectSelect, [...new Set(classPapers.map((paper) => paper.subject))]
          .sort((left, right) => left.localeCompare(right)),
        "Choose a subject", previousFilters.subject);
      } else {
        fillSelect(subjectSelect, [], "Choose a class first");
      }
      saveFilters();
      renderPapers();
      if (!papers.length) setMessage(bankMessage, "No saved exams are available yet.");
    } catch (error) {
      fillSelect(sessionSelect, [], "Could not load exams");
      setMessage(bankMessage, error.message, true);
    }
  }

  function questionImagePath(image) {
    if (!image) return "";
    return image.startsWith("/") ? image : `/exam_images/${image}`;
  }

  function addQuestionCard(question = {}) {
    const card = document.createElement("section");
    const radioGroup = `correct-${++editorQuestionSerial}`;
    card.className = "question-editor-item";
    card.dataset.questionId = question.questionId || "";
    card.dataset.image = question.image || "";

    const header = document.createElement("div");
    header.className = "question-editor-item-heading";
    const title = document.createElement("h3");
    title.textContent = `Question ${editorList.children.length + 1}`;
    const removeButton = document.createElement("button");
    removeButton.type = "button";
    removeButton.className = "button button-danger button-small";
    removeButton.textContent = "Remove question";
    removeButton.addEventListener("click", () => {
      card.remove();
      updateQuestionNumbers();
    });
    header.append(title, removeButton);
    card.appendChild(header);

    const questionLabel = document.createElement("label");
    questionLabel.className = "bank-question-label";
    questionLabel.append(document.createTextNode("Question text"));
    const questionText = document.createElement("textarea");
    questionText.className = "field-input bank-question-text";
    questionText.rows = 3;
    questionText.maxLength = 5000;
    questionText.required = true;
    questionText.value = question.text || "";
    questionLabel.appendChild(questionText);
    card.appendChild(questionLabel);

    const details = document.createElement("div");
    details.className = "question-editor-details";
    const marksLabel = document.createElement("label");
    marksLabel.className = "bank-question-label";
    marksLabel.append(document.createTextNode("Marks"));
    const marks = document.createElement("input");
    marks.className = "field-input bank-question-marks";
    marks.type = "number";
    marks.min = "0.01";
    marks.max = "100";
    marks.step = "0.01";
    marks.required = true;
    marks.value = question.marks ?? 1;
    marksLabel.appendChild(marks);
    details.appendChild(marksLabel);

    const imageArea = document.createElement("div");
    imageArea.className = "question-image-area";
    const imageHeading = document.createElement("span");
    imageHeading.className = "bank-question-label";
    imageHeading.textContent = "Question image";
    const imageControls = document.createElement("div");
    imageControls.className = "question-image-controls";
    const uploadLabel = document.createElement("label");
    uploadLabel.className = "button button-quiet button-small";
    uploadLabel.textContent = "Add or replace image";
    const imageUpload = document.createElement("input");
    imageUpload.type = "file";
    imageUpload.accept = "image/jpeg,image/png,image/webp";
    imageUpload.className = "sr-only";
    uploadLabel.appendChild(imageUpload);
    const imagePreview = document.createElement("img");
    imagePreview.className = "bank-question-image";
    imagePreview.alt = "Question image preview";
    imagePreview.hidden = !question.image;
    if (question.image) imagePreview.src = questionImagePath(question.image);
    const removeImage = document.createElement("button");
    removeImage.type = "button";
    removeImage.className = "button button-quiet button-small";
    removeImage.textContent = "Remove image";
    removeImage.hidden = !question.image;
    removeImage.addEventListener("click", () => {
      card.dataset.image = "";
      imagePreview.removeAttribute("src");
      imagePreview.hidden = true;
      removeImage.hidden = true;
    });
    imageUpload.addEventListener("change", async () => {
      const file = imageUpload.files[0];
      if (!file) return;
      const formData = new FormData();
      formData.append("exam_image", file);
      imageUpload.disabled = true;
      pendingImageUploads += 1;
      saveQuestionsButton.disabled = true;
      setMessage(editorMessage, `Uploading image for ${title.textContent.toLowerCase()}…`);
      try {
        const result = await readJson(await fetch("/setter/new/api/upload-image", {
          method: "POST",
          body: formData,
        }));
        card.dataset.image = result.imageUrl;
        imagePreview.src = questionImagePath(result.imageUrl);
        imagePreview.hidden = false;
        removeImage.hidden = false;
        setMessage(editorMessage, "Image uploaded. Save changes to keep it on this exam.");
      } catch (error) {
        setMessage(editorMessage, error.message, true);
      } finally {
        imageUpload.disabled = false;
        imageUpload.value = "";
        pendingImageUploads -= 1;
        saveQuestionsButton.disabled = pendingImageUploads > 0;
      }
    });
    imageControls.append(uploadLabel, removeImage, imagePreview);
    imageArea.append(imageHeading, imageControls);
    details.appendChild(imageArea);
    card.appendChild(details);

    const optionGrid = document.createElement("div");
    optionGrid.className = "bank-option-grid";
    const options = Array.isArray(question.options) ? question.options : [];
    for (let index = 0; index < 4; index++) {
      const optionLabel = document.createElement("label");
      optionLabel.className = "bank-option";
      const optionTop = document.createElement("span");
      optionTop.className = "bank-option-top";
      const correct = document.createElement("input");
      correct.type = "radio";
      correct.name = radioGroup;
      correct.value = String(index);
      correct.checked = Number(question.correct || 0) === index;
      correct.setAttribute("aria-label", `Mark option ${String.fromCharCode(65 + index)} as correct`);
      const optionName = document.createElement("strong");
      optionName.textContent = `Option ${String.fromCharCode(65 + index)}`;
      optionTop.append(correct, optionName);
      const optionText = document.createElement("input");
      optionText.type = "text";
      optionText.className = "field-input bank-option-text";
      optionText.maxLength = 1000;
      optionText.required = true;
      optionText.value = options[index] || "";
      optionLabel.append(optionTop, optionText);
      optionGrid.appendChild(optionLabel);
    }
    card.appendChild(optionGrid);
    editorList.appendChild(card);
  }

  function updateQuestionNumbers() {
    [...editorList.children].forEach((card, index) => {
      card.querySelector(".question-editor-item-heading h3").textContent = `Question ${index + 1}`;
    });
  }

  async function openEditor(paper) {
    setMessage(editorMessage, "");
    editorList.replaceChildren();
    saveQuestionsButton.disabled = true;
    try {
      const result = await readJson(await fetch(
        `/question-bank/api/papers/${encodeURIComponent(paper.paperId)}`
      ));
      currentPaper = result.paper;
      document.getElementById("questionEditorTitle").textContent =
        `${currentPaper.subject} · ${currentPaper.className}`;
      currentPaper.questions.forEach((question) => addQuestionCard(question));
      updateQuestionNumbers();
      saveQuestionsButton.disabled = pendingImageUploads > 0;
      editorDialog.showModal();
    } catch (error) {
      setMessage(bankMessage, error.message, true);
    }
  }

  async function saveQuestions(event) {
    event.preventDefault();
    if (!currentPaper) return;
    if (pendingImageUploads > 0) {
      setMessage(editorMessage, "Wait for question image uploads to finish before saving.", true);
      return;
    }
    const questionCards = [...editorList.querySelectorAll(".question-editor-item")];
    if (!questionCards.length || questionCards.length > 500) {
      setMessage(editorMessage, "Keep between 1 and 500 questions in an exam.", true);
      return;
    }
    const questions = [];
    for (const [index, card] of questionCards.entries()) {
      const text = card.querySelector(".bank-question-text").value.trim();
      const options = [...card.querySelectorAll(".bank-option-text")].map((input) => input.value.trim());
      const correct = card.querySelector('input[type="radio"]:checked');
      const marks = Number(card.querySelector(".bank-question-marks").value);
      if (!text || options.length !== 4 || options.some((option) => !option) || !correct ||
          !Number.isFinite(marks) || marks <= 0 || marks > 100) {
        setMessage(editorMessage, `Complete the text, four options, correct answer, and valid marks for question ${index + 1}.`, true);
        return;
      }
      questions.push({
        questionId: card.dataset.questionId,
        text,
        options,
        correct: Number(correct.value),
        marks,
        image: card.dataset.image || "",
      });
    }
    saveQuestionsButton.disabled = true;
    setMessage(editorMessage, "Saving exam…");
    try {
      const result = await readJson(await fetch(
        `/question-bank/api/papers/${encodeURIComponent(currentPaper.paperId)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ questions }),
        }
      ));
      editorDialog.close();
      currentPaper = null;
      await loadPapers();
      setMessage(bankMessage, result.message || "Exam saved.");
    } catch (error) {
      setMessage(editorMessage, error.message, true);
    } finally {
      saveQuestionsButton.disabled = false;
    }
  }

  async function deletePaper(paper) {
    if (!window.confirm(
      `Delete the entire ${paper.subject} exam for ${paper.className} (${paper.academicSession}, ${paper.term.replace(/_/g, " ")})? Existing results will be kept.`
    )) return;
    try {
      const result = await readJson(await fetch(
        `/question-bank/api/papers/${encodeURIComponent(paper.paperId)}`,
        { method: "DELETE" }
      ));
      await loadPapers();
      setMessage(bankMessage, result.message || "Exam deleted.");
    } catch (error) {
      setMessage(bankMessage, error.message, true);
    }
  }

  function openExportDialog(paper) {
    exportingPaperId = paper.paperId;
    setMessage(exportMessage, "");
    exportDialog.showModal();
  }

  async function exportPaper(event) {
    event.preventDefault();
    if (!exportingPaperId) return;
    const button = document.getElementById("confirmExport");
    button.disabled = true;
    setMessage(exportMessage, "Preparing your download…");
    try {
      const response = await fetch(
        `/question-bank/api/papers/${encodeURIComponent(exportingPaperId)}/export?format=${encodeURIComponent(document.getElementById("exportFormat").value)}`
      );
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        throw new Error(result.message || "The exam could not be exported.");
      }
      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") || "";
      const fileMatch = disposition.match(/filename="([^"]+)"/i);
      const format = document.getElementById("exportFormat").value;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = fileMatch ? fileMatch[1] : `exam.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      exportDialog.close();
    } catch (error) {
      setMessage(exportMessage, error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  sessionSelect.addEventListener("change", () => updateFilters("session"));
  termSelect.addEventListener("change", () => updateFilters("term"));
  classSelect.addEventListener("change", () => updateFilters("class"));
  subjectSelect.addEventListener("change", renderPapers);
  document.getElementById("addBankQuestion").addEventListener("click", () => addQuestionCard());
  editorForm.addEventListener("submit", saveQuestions);
  exportForm.addEventListener("submit", exportPaper);
  document.querySelectorAll("[data-close-dialog]").forEach((button) => {
    button.addEventListener("click", () => document.getElementById(button.dataset.closeDialog).close());
  });
  loadPapers();
})();
