(() => {
  const assessmentType = document.body.dataset.assessmentType || "examination";
  const maximumMark = assessmentType === "periodic-test" ? 40 : 60;
  const state = {
    questions: [],
    editingIndex: null,
    importedQuestions: [],
    importedExcelQuestions: [],
    configuration: null,
    draftId: null,
    revisionNo: 1,
    activeMethod: "manual",
    draftNameTouched: false,
  };

  const elements = {
    questionList: document.getElementById("newSetterQuestionList"),
    questionCount: document.getElementById("newSetterQuestionCount"),
    sidebarCount: document.getElementById("sidebarQuestionCount"),
    message: document.getElementById("newSetterMessage"),
    text: document.getElementById("newQText"),
    image: document.getElementById("newQImage"),
    imagePreview: document.getElementById("newQImagePreview"),
    imageValue: null,
    addButton: document.getElementById("addQuestionButton"),
    cancelButton: document.getElementById("cancelEditButton"),
    position: document.getElementById("questionEditorPosition"),
    previewButton: document.getElementById("previewButton"),
    previewDialog: document.getElementById("questionPreviewDialog"),
    previewContent: document.getElementById("previewContent"),
    manualWorkspace: document.getElementById("manualWorkspace"),
    jsonWorkspace: document.getElementById("jsonWorkspace"),
    excelWorkspace: document.getElementById("excelWorkspace"),
    configureWorkspace: document.getElementById("configureWorkspace"),
    jsonFile: document.getElementById("jsonImportFile"),
    jsonMessage: document.getElementById("jsonImportMessage"),
    jsonPreviewList: document.getElementById("jsonPreviewList"),
    useJsonButton: document.getElementById("useJsonQuestionsButton"),
    excelFile: document.getElementById("excelImportFile"),
    excelMessage: document.getElementById("excelImportMessage"),
    excelPreviewList: document.getElementById("excelPreviewList"),
    useExcelButton: document.getElementById("useExcelQuestionsButton"),
    saveStatus: document.getElementById("newSetterSaveStatus"),
    saveButton: document.getElementById("newSetterSaveButton"),
    draftsButton: document.getElementById("newSetterDraftsButton"),
    draftDialog: document.getElementById("draftListDialog"),
    draftListContent: document.getElementById("draftListContent"),
    publishButton: document.getElementById("publishNewSetterButton"),
  };

  function setMessage(text, isError = false) {
    elements.message.textContent = text;
    elements.message.className = `form-message ${isError ? "error" : "success"}`;
  }

  let draftSaveTimer = null;

  function draftPayload(changeReason = "Autosave") {
    const metadata = {
      academicSession: document.getElementById("examAcademicSession").value,
      term: document.getElementById("examTerm").value,
      className: document.getElementById("examClass").value,
      subject: document.getElementById("subjectName").value,
      duration: Number(document.getElementById("examDuration").value),
      assessmentType,
      testNumber: document.getElementById("periodicTestNumber")?.value || "",
    };
    const nameField = document.getElementById("draftName");
    const defaultName = [
      metadata.subject,
      metadata.className,
      String(metadata.term || "").replace(/_/g, " "),
      metadata.academicSession,
      ...(assessmentType === "periodic-test" ? [`Test_${metadata.testNumber || 1}`] : []),
    ].filter(Boolean).join("_").replace(/\s+/g, "_");
    if (!nameField.value.trim() && defaultName) nameField.value = defaultName;
    metadata.title = nameField.value.trim() || defaultName || "Untitled examination draft";
    return {
      revisionNo: state.revisionNo,
      settingMethod: state.activeMethod,
      metadata,
      configuration: state.configuration || {},
      questions: state.questions,
      assets: [],
      changeReason,
    };
  }

  function getDraftDefaultName() {
    const subject = document.getElementById("subjectName").value.trim();
    const studentClass = document.getElementById("examClass").value;
    const term = document.getElementById("examTerm").value;
    const session = document.getElementById("examAcademicSession").value;
    return [
      subject,
      studentClass,
      term,
      session,
      ...(assessmentType === "periodic-test"
        ? [`Test_${document.getElementById("periodicTestNumber")?.value || 1}`]
        : []),
    ]
      .filter(Boolean)
      .join("_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_");
  }

  function updateDraftNameFromSelection() {
    if (state.draftNameTouched) return;
    document.getElementById("draftName").value = getDraftDefaultName();
  }

  function setDraftSaveStatus(text, saved = false) {
    elements.saveStatus.textContent = text;
    elements.saveStatus.className = `save-status ${saved ? "saved" : ""}`;
  }

  async function saveDraft(changeReason = "Manual save") {
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    const academicSession = document.getElementById("examAcademicSession").value;
    const term = document.getElementById("examTerm").value;
    const studentClass = document.getElementById("examClass").value;
    const subject = document.getElementById("subjectName").value.trim();
    if (!academicSession || !term || !studentClass || !subject) {
      setDraftSaveStatus("Save stopped");
      setMessage("Select the academic session, term, class, and subject before saving the draft.", true);
      return;
    }
    const payload = draftPayload(changeReason);
    setDraftSaveStatus("Saving…");
    try {
      if (!state.draftId) {
        const createResponse = await fetch("/setter/new/api/drafts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const created = await createResponse.json();
        if (!createResponse.ok || !created.success) throw new Error(created.message || "Draft could not be created.");
        state.draftId = created.draftId;
        state.revisionNo = created.revisionNo;
      }
      const saveResponse = await fetch(`/setter/new/api/drafts/${encodeURIComponent(state.draftId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const saved = await saveResponse.json();
      if (!saveResponse.ok || !saved.success) {
        if (saved.code === "REVISION_CONFLICT") state.revisionNo = saved.revisionNo;
        throw new Error(saved.message || "Draft could not be saved.");
      }
      state.revisionNo = saved.revisionNo;
      setDraftSaveStatus("Saved", true);
    } catch (error) {
      setDraftSaveStatus("Save failed");
      setMessage(error.message || "Draft could not be saved.", true);
    }
  }

  function scheduleDraftSave() {
    setDraftSaveStatus("Unsaved");
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => saveDraft("Autosave"), 1200);
  }

  function escapeText(value) {
    return String(value || "");
  }

  function readOptions() {
    return [0, 1, 2, 3].map((index) => ({
      text: document.getElementById(`newOption${index}`).value.trim(),
      image: "",
    }));
  }

  function readCorrectIndex() {
    const selected = document.querySelector('input[name="newCorrectOption"]:checked');
    return selected ? Number(selected.value) : 0;
  }

  function resetEditor() {
    state.editingIndex = null;
    elements.text.value = "";
    elements.image.value = "";
    elements.imageValue = null;
    elements.imagePreview.classList.add("hidden");
    elements.imagePreview.removeAttribute("src");
    [0, 1, 2, 3].forEach((index) => {
      document.getElementById(`newOption${index}`).value = "";
    });
    document.querySelector('input[name="newCorrectOption"][value="0"]').checked = true;
    elements.addButton.textContent = "Add question";
    elements.cancelButton.classList.add("hidden");
    elements.position.textContent = "New question";
    setMessage("");
  }

  function render() {
    const count = state.questions.length;
    if (count) scheduleDraftSave();
    elements.questionCount.textContent = count;
    elements.sidebarCount.textContent = `${count} added`;
    elements.previewButton.disabled = count === 0;
    elements.questionList.replaceChildren();

    if (!count) {
      const empty = document.createElement("div");
      empty.className = "empty-question-state";
      const strong = document.createElement("strong");
      strong.textContent = "No questions yet";
      const copy = document.createElement("p");
      copy.textContent = "Use the editor above to add your first question.";
      empty.append(strong, copy);
      elements.questionList.appendChild(empty);
      return;
    }

    state.questions.forEach((question, index) => {
      const card = document.createElement("article");
      card.className = "setter-question-card";

      const number = document.createElement("span");
      number.className = "setter-question-number";
      number.textContent = index + 1;

      const copy = document.createElement("div");
      copy.className = "setter-question-copy";
      const title = document.createElement("strong");
      title.textContent = question.text;
      copy.appendChild(title);

      const options = document.createElement("div");
      options.className = "setter-question-options";
      question.options.forEach((option, optionIndex) => {
        const line = document.createElement("span");
        line.textContent = `${String.fromCharCode(65 + optionIndex)}. ${option.text}`;
        if (optionIndex === question.correct) line.classList.add("correct");
        options.appendChild(line);
      });
      copy.appendChild(options);

      const actions = document.createElement("div");
      actions.className = "setter-question-actions";

      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "button button-quiet";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => editQuestion(index));

      const duplicate = document.createElement("button");
      duplicate.type = "button";
      duplicate.className = "button button-quiet";
      duplicate.textContent = "Duplicate";
      duplicate.addEventListener("click", () => {
        const copyQuestion = JSON.parse(JSON.stringify(state.questions[index]));
        delete copyQuestion.questionId;
        state.questions.splice(index + 1, 0, copyQuestion);
        render();
      });

      if (index > 0) {
        const up = document.createElement("button");
        up.type = "button";
        up.className = "button button-quiet";
        up.textContent = "Up";
        up.addEventListener("click", () => moveQuestion(index, -1));
        actions.appendChild(up);
      }
      if (index < count - 1) {
        const down = document.createElement("button");
        down.type = "button";
        down.className = "button button-quiet";
        down.textContent = "Down";
        down.addEventListener("click", () => moveQuestion(index, 1));
        actions.appendChild(down);
      }

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button button-danger";
      remove.textContent = "Delete";
      remove.addEventListener("click", () => {
        if (!confirm(`Delete question ${index + 1}?`)) return;
        state.questions.splice(index, 1);
        if (state.editingIndex === index) resetEditor();
        render();
      });

      actions.prepend(edit, duplicate);
      actions.appendChild(remove);
      card.append(number, copy, actions);
      elements.questionList.appendChild(card);
    });
    window.typesetMathSafely(elements.questionList).catch(error => {
      console.error("Question list math typesetting failed:", error);
    });
  }

  function moveQuestion(index, offset) {
    const target = index + offset;
    if (target < 0 || target >= state.questions.length) return;
    [state.questions[index], state.questions[target]] = [state.questions[target], state.questions[index]];
    render();
  }

  function editQuestion(index) {
    const question = state.questions[index];
    state.editingIndex = index;
    elements.text.value = question.text;
    elements.imageValue = question.image || null;
    if (elements.imageValue) {
      elements.imagePreview.src = `/exam_images/${encodeURIComponent(elements.imageValue)}`;
      elements.imagePreview.classList.remove("hidden");
    } else {
      elements.imagePreview.classList.add("hidden");
    }
    question.options.forEach((option, optionIndex) => {
      document.getElementById(`newOption${optionIndex}`).value = option.text;
    });
    document.querySelector(`input[name="newCorrectOption"][value="${question.correct}"]`).checked = true;
    elements.addButton.textContent = "Save changes";
    elements.cancelButton.classList.remove("hidden");
    elements.position.textContent = `Editing question ${index + 1}`;
    elements.text.focus();
  }

  async function uploadQuestionImage(file) {
    if (!file) return;
    const form = new FormData();
    form.append("exam_image", file);
    setMessage("Uploading image…");
    try {
      const response = await fetch("/setter/new/api/upload-image", { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok || !result.imageUrl) throw new Error(result.message || "Image upload failed.");
      elements.imageValue = result.imageUrl;
      elements.imagePreview.src = `/exam_images/${encodeURIComponent(result.imageUrl)}`;
      elements.imagePreview.classList.remove("hidden");
      setMessage("Image uploaded.");
    } catch (error) {
      setMessage(error.message || "Image upload failed.", true);
    }
  }

  async function addQuestion() {
    const text = elements.text.value.trim();
    const options = readOptions();
    if (!text) {
      setMessage("Enter the question text.", true);
      elements.text.focus();
      return;
    }
    if (options.some((option) => !option.text)) {
      setMessage("Enter all four answer options.", true);
      return;
    }
    const question = {
      text,
      options,
      correct: readCorrectIndex(),
      image: elements.imageValue || "",
    };
    if (state.editingIndex !== null) {
      question.questionId = state.questions[state.editingIndex].questionId;
      state.questions[state.editingIndex] = question;
    } else {
      state.questions.push(question);
    }

    resetEditor();
    render();
  }

  async function validateQuestions() {
    const response = await fetch("/setter/new/api/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ questions: state.questions }),
    });
    const result = await response.json();
    if (!response.ok || !result.valid) throw new Error(result.message || "Questions are invalid.");
    return result;
  }

  function preview() {
    if (!state.questions.length) return;
    elements.previewContent.replaceChildren();
    state.questions.forEach((question, index) => {
      const article = document.createElement("article");
      article.className = "preview-question";
      const title = document.createElement("strong");
      title.textContent = `${index + 1}. ${escapeText(question.text)}`;
      article.appendChild(title);
      if (question.image) {
        const image = document.createElement("img");
        image.src = `/exam_images/${encodeURIComponent(question.image)}`;
        image.alt = "Question illustration";
        article.appendChild(image);
      }
      question.options.forEach((option, optionIndex) => {
        const line = document.createElement("div");
        line.textContent = `${String.fromCharCode(65 + optionIndex)}. ${option.text}`;
        if (optionIndex === question.correct) line.style.fontWeight = "800";
        article.appendChild(line);
      });
      elements.previewContent.appendChild(article);
    });
    elements.previewDialog.showModal();
    window.typesetMathSafely(elements.previewContent).catch(error => {
      console.error("Question preview math typesetting failed:", error);
    });
  }

  elements.addButton.addEventListener("click", addQuestion);
  elements.cancelButton.addEventListener("click", resetEditor);
  elements.image.addEventListener("change", (event) => uploadQuestionImage(event.target.files[0]));
  elements.previewButton.addEventListener("click", async () => {
    try {
      await validateQuestions();
      preview();
    } catch (error) {
      setMessage(error.message || "The questions could not be previewed.", true);
    }
  });
  document.getElementById("closePreviewButton").addEventListener("click", () => elements.previewDialog.close());

  document.querySelectorAll(".method-card").forEach((card) => {
    card.addEventListener("click", () => {
      if (card.disabled) return;
      document.querySelectorAll(".method-card").forEach((item) => {
        item.classList.toggle("active", item === card);
        item.setAttribute("aria-selected", String(item === card));
      });
      const method = card.dataset.method;
      state.activeMethod = method;
      elements.manualWorkspace.classList.toggle("hidden", method !== "manual");
      elements.jsonWorkspace.classList.toggle("hidden", method !== "json");
      elements.excelWorkspace.classList.toggle("hidden", method !== "excel");
      elements.configureWorkspace.classList.add("hidden");
    });
  });

  document.querySelectorAll(".setter-step").forEach((step) => {
    step.addEventListener("click", () => {
      document.querySelectorAll(".setter-step").forEach((item) => item.classList.toggle("active", item === step));
      if (step.dataset.step === "questions") {
        elements.manualWorkspace.classList.remove("hidden");
        elements.jsonWorkspace.classList.add("hidden");
        elements.excelWorkspace.classList.add("hidden");
        elements.configureWorkspace.classList.add("hidden");
      } else if (step.dataset.step === "configure") {
        if (!state.questions.length) {
          setMessage("Add or import at least one question before configuring.", true);
          return;
        }
        elements.manualWorkspace.classList.add("hidden");
        elements.jsonWorkspace.classList.add("hidden");
        elements.excelWorkspace.classList.add("hidden");
        elements.configureWorkspace.classList.remove("hidden");
        document.getElementById("availableQuestionCount").textContent =
          `${state.questions.length} questions available`;
        document.getElementById("questionsPerStudent").max = state.questions.length;
        updateMarkSummary();
      } else if (step.dataset.step === "preview") {
        if (!state.configuration) {
          document.getElementById("configurationMessage").textContent =
            "Validate the examination configuration first.";
          document.getElementById("configurationMessage").className = "form-message error";
          step.classList.remove("active");
          document.querySelector('[data-step="configure"]').classList.add("active");
          return;
        }
        preview();
      }
    });
  });

  document.querySelectorAll('input[name="randomizeQuestions"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      document.getElementById("randomizeOptions").classList.toggle(
        "hidden",
        radio.value !== "yes" || !radio.checked
      );
      if (radio.value === "no" && radio.checked) {
        document.getElementById("shuffleQuestionsCheckbox").checked = false;
        document.getElementById("shuffleOptionsCheckbox").checked = false;
      }
    });
  });

  function updateMarkSummary() {
    const questions = Number(document.getElementById("questionsPerStudent").value);
    const total = Number(document.getElementById("totalExamMark").value);
    const summary = document.getElementById("markPerQuestion");
    const totalCents = Math.round(total * 100);
    if (Number.isSafeInteger(questions) && questions > 0 &&
        Number.isFinite(total) && total > 0 && total <= maximumMark &&
        totalCents % questions === 0) {
      const marks = (totalCents / questions) / 100;
      summary.textContent = `${marks.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")} marks`;
    } else {
      summary.textContent = "Not divisible";
    }
  }

  document.getElementById("questionsPerStudent").addEventListener("input", updateMarkSummary);
  document.getElementById("totalExamMark").addEventListener("input", updateMarkSummary);

  document.getElementById("validateConfigurationButton").addEventListener("click", async () => {
    const randomizeValue = document.querySelector('input[name="randomizeQuestions"]:checked')?.value || "no";
    const payload = {
      questionsAvailable: state.questions.length,
      questionsPerStudent: Number(document.getElementById("questionsPerStudent").value),
      totalMark: Number(document.getElementById("totalExamMark").value),
      assessmentType,
      randomize: randomizeValue === "yes",
      shuffleQuestions: document.getElementById("shuffleQuestionsCheckbox").checked,
      shuffleOptions: document.getElementById("shuffleOptionsCheckbox").checked,
    };
    const message = document.getElementById("configurationMessage");
    try {
      const response = await fetch("/setter/new/api/configuration/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Configuration is invalid.");
      state.configuration = result;
      scheduleDraftSave();
      message.textContent =
        `Valid: ${result.questionsPerStudent} questions × ${result.marksPerQuestion} marks = ${result.totalMark} marks.`;
      message.className = "form-message success";
      document.getElementById("markPerQuestion").textContent =
        `${result.marksPerQuestion} marks`;
      document.querySelector('[data-step="preview"]').classList.remove("hidden");
      elements.publishButton.disabled = false;
    } catch (error) {
      state.configuration = null;
      elements.publishButton.disabled = true;
      message.textContent = error.message || "Configuration is invalid.";
      message.className = "form-message error";
    }
  });

  document.getElementById("downloadJsonTemplate").addEventListener("click", () => {
    window.location.href = "/setter/new/api/json/template";
  });

  elements.jsonFile.addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const form = new FormData();
    form.append("importFile", file);
    elements.jsonMessage.textContent = "Validating JSON…";
    elements.jsonMessage.className = "form-message";
    elements.jsonPreviewList.replaceChildren();
    elements.useJsonButton.classList.add("hidden");
    try {
      const response = await fetch("/setter/new/api/json/preview", { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "The JSON could not be validated.");
      state.importedQuestions = result.questions;
      elements.jsonMessage.textContent =
        `${result.validCount} valid questions${result.invalidCount ? `; ${result.invalidCount} validation issues` : ""}.`;
      elements.jsonMessage.className = `form-message ${result.invalidCount ? "error" : "success"}`;
      state.importedQuestions.forEach((question, index) => {
        const item = document.createElement("article");
        item.className = "json-preview-item";
        const title = document.createElement("strong");
        title.textContent = `${index + 1}. ${question.text}`;
        item.appendChild(title);
        question.options.forEach((option, optionIndex) => {
          const line = document.createElement("div");
          line.textContent = `${String.fromCharCode(65 + optionIndex)}. ${option.text}`;
          if (optionIndex === question.correct) line.style.fontWeight = "800";
          item.appendChild(line);
        });
        elements.jsonPreviewList.appendChild(item);
      });
      if (result.errors?.length) {
        const errorList = document.createElement("pre");
        errorList.textContent = result.errors.join("\n");
        elements.jsonPreviewList.appendChild(errorList);
      }
      if (state.importedQuestions.length) elements.useJsonButton.classList.remove("hidden");
    } catch (error) {
      elements.jsonMessage.textContent = error.message || "The JSON could not be validated.";
      elements.jsonMessage.className = "form-message error";
    } finally {
      event.target.value = "";
    }
  });

  elements.useJsonButton.addEventListener("click", () => {
    state.questions = state.importedQuestions.map((question) => JSON.parse(JSON.stringify(question)));
    render();
    document.querySelector('.method-card[data-method="manual"]').click();
  });

  document.getElementById("downloadExcelTemplate").addEventListener("click", () => {
    window.location.href = "/setter/new/api/excel/template";
  });

  elements.excelFile.addEventListener("change", async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const form = new FormData();
    form.append("importFile", file);
    elements.excelMessage.textContent = "Validating spreadsheet…";
    elements.excelMessage.className = "form-message";
    elements.excelPreviewList.replaceChildren();
    elements.useExcelButton.classList.add("hidden");
    try {
      const response = await fetch("/setter/new/api/excel/preview", { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "The Excel file could not be validated.");
      state.importedExcelQuestions = result.questions;
      elements.excelMessage.textContent =
        `${result.validCount} valid questions${result.invalidCount ? `; ${result.invalidCount} validation issues` : ""}.`;
      elements.excelMessage.className = `form-message ${result.invalidCount ? "error" : "success"}`;
      state.importedExcelQuestions.forEach((question, index) => {
        const item = document.createElement("article");
        item.className = "json-preview-item";
        const title = document.createElement("strong");
        title.textContent = `${index + 1}. ${question.text}`;
        item.appendChild(title);
        question.options.forEach((option, optionIndex) => {
          const line = document.createElement("div");
          line.textContent = `${String.fromCharCode(65 + optionIndex)}. ${option.text}`;
          if (optionIndex === question.correct) line.style.fontWeight = "800";
          item.appendChild(line);
        });
        elements.excelPreviewList.appendChild(item);
      });
      if (result.errors?.length) {
        const errorList = document.createElement("pre");
        errorList.textContent = result.errors.join("\n");
        elements.excelPreviewList.appendChild(errorList);
      }
      if (state.importedExcelQuestions.length) elements.useExcelButton.classList.remove("hidden");
    } catch (error) {
      elements.excelMessage.textContent = error.message || "The Excel file could not be validated.";
      elements.excelMessage.className = "form-message error";
    } finally {
      event.target.value = "";
    }
  });

  elements.useExcelButton.addEventListener("click", () => {
    state.questions = state.importedExcelQuestions.map((question) => JSON.parse(JSON.stringify(question)));
    render();
    document.querySelector('.method-card[data-method="manual"]').click();
  });

  elements.publishButton.addEventListener("click", async () => {
    if (!state.configuration) {
      setMessage("Validate the examination configuration before publishing.", true);
      return;
    }
    const subject = document.getElementById("subjectName").value;
    if (!subject) {
      setMessage("Choose a subject before publishing.", true);
      return;
    }
    const testNumber = document.getElementById("periodicTestNumber")?.value;
    if (assessmentType === "periodic-test" &&
        (!Number.isSafeInteger(Number(testNumber)) || Number(testNumber) < 1)) {
      setMessage("Enter a positive whole-number test number.", true);
      return;
    }
    if (!confirm(`Publish this ${assessmentType === "periodic-test" ? "periodic test" : "examination"} paper now?`)) return;
    elements.publishButton.disabled = true;
    setDraftSaveStatus("Publishing…");
    try {
      const response = await fetch("/setter/new/api/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          draftId: state.draftId,
          assessmentType,
          testNumber: testNumber ? Number(testNumber) : undefined,
          academicSession: document.getElementById("examAcademicSession").value,
          term: document.getElementById("examTerm").value,
          className: document.getElementById("examClass").value,
          subject,
          duration: Number(document.getElementById("examDuration").value),
          questions: state.questions,
          questionsPerStudent: state.configuration.questionsPerStudent,
          totalMark: state.configuration.totalMark,
          shuffleQuestions: state.configuration.shuffleQuestions,
          shuffleOptions: state.configuration.shuffleOptions,
        }),
      });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "The paper could not be published.");
      setDraftSaveStatus("Published", true);
      setMessage(
        result.message ||
          `Published ${result.questionsAvailable} questions; ${result.questionsPerStudent} per student × ${result.marksPerQuestion} marks.`,
        false
      );
    } catch (error) {
      setDraftSaveStatus("Publish failed");
      setMessage(error.message || "The paper could not be published.", true);
      elements.publishButton.disabled = false;
    }
  });

  elements.saveButton.addEventListener("click", () => saveDraft("Manual save"));

  ["examAcademicSession", "examTerm", "examClass", "subjectName", "examDuration"].forEach((id) => {
    const element = document.getElementById(id);
    if (element) element.addEventListener("change", () => {
      updateDraftNameFromSelection();
      scheduleDraftSave();
    });
    document.getElementById("periodicTestNumber")?.addEventListener("change", () => {
      updateDraftNameFromSelection();
      scheduleDraftSave();
    });
  });
  document.getElementById("draftName").addEventListener("input", (event) => {
    state.draftNameTouched = Boolean(event.target.value.trim());
  });

  async function loadDrafts() {
    elements.draftListContent.replaceChildren();
    try {
      const response = await fetch("/setter/new/api/drafts");
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Drafts could not be loaded.");
      const compatibleDrafts = result.drafts.filter((draft) => {
        try {
          const metadata = JSON.parse(draft.metadata_json || "{}");
          return (metadata.assessmentType || "examination") === assessmentType;
        } catch (error) {
          console.error(`Draft ${draft.id} metadata could not be read:`, error);
          return false;
        }
      });
      if (!compatibleDrafts.length) {
        const empty = document.createElement("p");
        empty.textContent = `No ${assessmentType === "periodic-test" ? "periodic test" : "examination"} drafts yet.`;
        elements.draftListContent.appendChild(empty);
        return;
      }
      compatibleDrafts.forEach((draft) => {
        const card = document.createElement("article");
        card.className = "draft-card";
        const copy = document.createElement("div");
        const title = document.createElement("strong");
        let draftTitle = "";
        try {
          draftTitle = JSON.parse(draft.metadata_json || "{}").title || "";
        } catch (_) {}
        title.textContent = draftTitle ||
          `${draft.setting_method} draft · Revision ${draft.revision_no}`;
        const meta = document.createElement("small");
        meta.textContent = `${draft.full_name || draft.username || "Staff"} · Updated ${draft.updated_at}`;
        copy.append(title, meta);
        const resume = document.createElement("button");
        resume.type = "button";
        resume.className = "button button-primary";
        resume.textContent = "Resume";
        resume.addEventListener("click", () => resumeDraft(draft.id));
        card.append(copy, resume);
        elements.draftListContent.appendChild(card);
      });
    } catch (error) {
      elements.draftListContent.textContent = error.message || "Drafts could not be loaded.";
    }
  }

  async function resumeDraft(draftId) {
    try {
      const response = await fetch(`/setter/new/api/drafts/${encodeURIComponent(draftId)}`);
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Draft could not be loaded.");
      state.draftId = result.draft.id;
      state.revisionNo = result.draft.revision_no;
      state.activeMethod = result.snapshot.settingMethod || "manual";
      state.questions = Array.isArray(result.snapshot.questions) ? result.snapshot.questions : [];
      state.configuration = result.snapshot.configuration?.questionsPerStudent
        ? result.snapshot.configuration
        : null;
      elements.publishButton.disabled = !state.configuration;
      const metadata = result.snapshot.metadata || {};
      document.getElementById("examAcademicSession").value =
        metadata.academicSession || document.getElementById("examAcademicSession").value;
      document.getElementById("examTerm").value =
        metadata.term || document.getElementById("examTerm").value;
      document.getElementById("examClass").value =
        metadata.className || document.getElementById("examClass").value;
      document.getElementById("examClass").dispatchEvent(new Event("change"));
      const subjectSelect = document.getElementById("subjectName");
      subjectSelect.dataset.selectedValue = metadata.subject || "";
      document.getElementById("examDuration").value = metadata.duration || 40;
      if (document.getElementById("periodicTestNumber")) {
        document.getElementById("periodicTestNumber").value = metadata.testNumber || 1;
      }
      const draftNameField = document.getElementById("draftName");
      draftNameField.value = metadata.title || getDraftDefaultName();
      state.draftNameTouched = Boolean(metadata.title);
      resetEditor();
      render();
      elements.draftDialog.close();
      setDraftSaveStatus(`Loaded revision ${state.revisionNo}`, true);
    } catch (error) {
      setDraftSaveStatus("Load failed");
      setMessage(error.message || "Draft could not be loaded.", true);
    }
  }

  elements.draftsButton.addEventListener("click", () => {
    elements.draftDialog.showModal();
    loadDrafts();
  });
  document.getElementById("closeDraftListButton").addEventListener("click", () => elements.draftDialog.close());

  resetEditor();
  render();
})();
