# Periodic Test Setter — Implementation Plan

**Project:** AnodaCBT (The Leaders Memorial Private School)  
**Repository:** https://github.com/idrismukthar/AnodaCBT_Again  
**Status:** Planning only — do not implement until this plan has been reviewed and approved.

## 1. Goal

Add a complete Periodic Test workflow alongside the existing examination workflow. Staff should be able to create, save, publish and manage multiple periodic tests for a class and subject during the same academic session and term. Students should take those tests through a dedicated student-facing route:

- Examination student experience: keep the existing route and behaviour unchanged.
- Periodic test student experience: `/periodic-test`.
- Periodic test setter: `/periodic-test/setter` (staff-only).

Periodic tests must be treated as a distinct assessment type throughout the application. Do not implement them as ordinary examination papers with a different label only.

## 2. Existing project features to preserve

The current repository is a Node.js + Express + EJS + SQLite LAN-based CBT application. The existing new examination setter at `/setter` includes:

- Manual question entry, including optional question images.
- JSON template download and JSON/ZIP import preview.
- Excel template download and Excel/ZIP import preview.
- Question validation and paper preview.
- Question count per student.
- Optional question shuffling and option shuffling.
- Draft saving, draft revisions and draft collaboration/access checks.
- Publication and the existing staff/superadmin approval behaviour.

The periodic test setter should reuse these capabilities and their existing validation wherever possible. Do not remove, regress, or silently change the examination setter. Do not reintroduce the retired legacy setter.

## 3. Admin navigation

Update the staff/admin sidebar navigation:

1. Rename the existing **Question Setter** link to **Examination Question Setter**, keeping its current destination `/setter`.
2. Add a separate **Periodic Test Setter** link beneath it, pointing to `/periodic-test/setter`.
3. Both entries should use the same staff authentication and role permissions as the current setter. Do not expose setter routes to students.
4. Make the active navigation state clear on each setter page. Preserve the existing responsive sidebar and theme behaviour.

The examination setter page heading and browser title should also say **Examination Question Setter** rather than the generic “New Question Setter”.

## 4. Periodic Test Setter workflow

Create a separate setter page and route, but reuse shared UI and server-side question-setting logic rather than copying a large amount of code.

The workflow should follow the examination setter's existing stages:

1. **Questions** — manual entry, JSON import, Excel import, image support and question preview.
2. **Configure** — academic session, term, class, subject, periodic test number/name, duration, total marks, questions per student and shuffle settings.
3. **Preview** — show the complete paper configuration and questions before saving/publishing.

Required academic fields:

- Academic session.
- Term.
- Class.
- Subject.
- Periodic test identifier/number, such as Test 1, Test 2 or Test 3.

A class/subject may have multiple periodic tests in the same session and term. Do not overwrite an earlier test when another is created. Give each published test a stable, unique paper/assessment ID. Prevent duplicate test identifiers for the same session + term + class + subject, but allow the same test number for a different class, subject, term or session.

Do not hard-code a maximum of three tests. Two or three may be typical, but the data model should allow the school to create another test if needed.

### Marks rule — mandatory

- The maximum total mark for a periodic test is **40**.
- The setter must reject any value greater than 40.
- Enforce this in both the browser UI and server-side publication/configuration validation. Client-side validation alone is insufficient.
- The maximum must be checked again when a paper is loaded or activated, so a malformed/imported record cannot bypass the rule.
- Preserve the existing examination setter's current marks behaviour and limit; do not lower examination marks to 40.
- Reuse the current question-mark allocation and rounding rules where suitable, and ensure the sum of question marks equals the configured periodic-test maximum.

All existing question input methods and supported question fields should behave the same way as in the examination setter. Do not add unrelated question metadata or remove existing supported fields.

## 5. Data model and migrations

The existing schema has important constraints that need to be addressed before implementation:

- `exam_papers` currently has a uniqueness constraint on academic session, term, class and subject. That prevents multiple papers for one class/subject/term.
- `active_exams` is keyed by subject and class and is designed around the current examination flow.
- Results and attempts currently refer to paper IDs, while result records do not yet have a first-class assessment type.

The implementation must introduce an explicit assessment identity. Recommended logical fields:

- `assessment_type`: `examination` or `periodic_test`.
- `periodic_test_number` (or a stable test identifier) for periodic tests; null for examinations.
- Keep the existing globally unique paper ID.
- Carry assessment type and test identity through paper metadata, attempt snapshots, completion tracking and result records.

The coding agent must inspect all foreign keys, indexes, queries, caches and paper persistence services before selecting the physical migration approach. The migration must remove or replace the current uniqueness restriction in a safe way. Do not simply add columns while leaving the old uniqueness constraint in place, because that would still prevent Test 1, Test 2 and Test 3 from coexisting.

Prefer a carefully tested additive migration or a safe SQLite table rebuild that preserves all existing examination papers, attempts, results, draft history and relationships. Take a verified backup before any table rebuild. Do not delete, rename destructively, or regenerate existing school data. Migrations must be idempotent and safe to run on an existing installation.

### Active periodic tests

Do not force periodic tests into the current `active_exams` subject/class primary key. Introduce a periodic-test activation model or a well-designed shared activation model that identifies the exact periodic-test paper by its unique paper ID. It must allow multiple periodic test papers to exist independently and be activated/deactivated without replacing the examination paper or another periodic test record.

The student experience must never receive an unapproved, inactive, wrong-class, wrong-subject or wrong-term paper. Preserve the current paper approval rules for staff and superadmin.

## 6. Student-facing periodic test experience

Create a dedicated entry page at:

`http://localhost:3000/periodic-test`

This is the student-facing periodic test area, not the staff setter. It should:

- Use the existing student authentication/session and student identity. Do not create a separate student account system.
- Identify the logged-in student's class and eligible subjects using the same trusted server-side checks as the examination flow.
- Display only periodic tests that are available to that student, with clear subject and test number/name.
- Allow the student to start the selected active periodic test.
- Keep periodic-test attempt state separate from examination attempt state.
- Use the same proven question rendering, navigation, answer saving, timer, resume/recovery and submission behaviour as the examination experience wherever appropriate.
- Show a clear message if no periodic test is available, a test is not active, the student has already submitted it, or the paper is unavailable.
- Prevent a student from changing the URL or request payload to access another class's paper or another student's attempt.
- Preserve the existing examination landing page and exam routes.

Use a dedicated launch route such as `/periodic-test/start/:paperId` (or an equivalent route chosen after inspecting the current route design). The server must resolve the paper ID and verify its assessment type, active state, approval state, class, subject and student eligibility. Never trust assessment type, class or subject supplied only by the browser.

## 7. Results integration

Periodic-test marks must be saved as a **Test** assessment result. They must not be written into or displayed as MCQ or Theory marks, and must not overwrite the student's examination result.

Update the results pipeline end-to-end:

- Persist `assessment_type = periodic_test` and the periodic test identity with the result.
- Keep the raw score and maximum marks (up to 40) for that particular test.
- Keep the result linked to the exact periodic-test paper ID.
- Ensure one student's submission for Test 1 cannot overwrite their result for Test 2 or their examination result.
- Preserve the existing signed scorecard/audit integrity behaviour, including assessment identity in the signed metadata where appropriate.
- Update admin results queries and UI so the superadmin can select/view periodic-test results separately from examination results.
- Provide a clear **Test** category/section in the results interface, with a way to distinguish Test 1, Test 2, etc. for the selected session, term, class and subject.
- Ensure absent/not-yet-submitted students are distinguishable from students who scored zero.
- Update exports and report queries so periodic-test results are labelled as Test and do not get mixed into MCQ/Theory or examination marks.

Before implementation, inspect how `REPORT_RESULTS_FOR_PAPER_QUERY`, report-card mark calculations and result exports currently map scores to report categories. If the report-card database has a dedicated Test field, map periodic-test marks to that field. If it does not, propose the smallest compatible change and document it before changing report-card calculations. Do not silently alter existing MCQ, Theory or examination aggregation.

## 8. Shared code and architecture

Avoid maintaining two diverging copies of the same question setter and exam-taking logic. Extract or extend shared components/services where this can be done without destabilising the existing examination flow.

At minimum, review these integration points:

- `routes/new-setter.routes.js`
- `views/new-setter.ejs`
- `public/scripts/new-setter.js`
- `public/styles/new-setter.css`
- `views/partials/admin_header.ejs`
- `database/schema.js` and `database/migrations.js`
- `services/exam-paper.service.js`
- `routes/exam-start.routes.js` and the student dashboard/landing routes
- `routes/admin-results.routes.js`
- `views/admin_results.ejs`
- `server.js` result finalisation and route registration
- Result/report query definitions, scorecard signing and export code
- Existing setter, exam-attempt, result, migration and permission tests

Use the existing async database helpers and transaction conventions. Keep writes atomic: publishing a paper, saving its question rules and creating its activation record should not leave a partially published paper if one step fails. Ensure concurrent staff saves/publications cannot silently overwrite another test.

## 9. Security and permissions

- Reuse existing staff authentication and draft access checks.
- Apply the same teacher/superadmin access rules as the current examination setter unless the current code explicitly requires a stricter permission.
- Students must never be able to access setter, draft, import or publication APIs.
- Validate every paper/test ID and academic field on the server.
- Do not trust marks, question IDs, correct answers, paper type or student identity submitted by the client.
- Keep correct answers server-side during the student attempt.
- Keep audit events and result integrity protections.
- Preserve the LAN-only deployment model; the feature must work without depending on external services.

## 10. Testing requirements

Add automated tests before declaring the feature complete.

### Setter tests
- Staff can open the periodic test setter; unauthenticated users and students cannot.
- The examination setter remains available and unchanged.
- Manual, JSON and Excel question workflows work in the periodic test setter.
- A test can be saved as a draft, reopened and published.
- Test 1 and Test 2 can both be created for the same session/term/class/subject.
- A duplicate test number for the same context is rejected with a clear message.
- The same test number can be used in a different class, subject, term or session.
- Marks of 40 are accepted; marks above 40 are rejected by the server even if client validation is bypassed.
- Invalid questions, question counts and mark allocations are rejected.

### Student tests
- `/periodic-test` uses the existing student session and only lists eligible active tests.
- Students cannot open another class's or another student's paper/attempt.
- Periodic test attempts are separate from examination attempts.
- Resume, timer expiry, submission and duplicate-submission prevention work.
- A submitted Test 1 does not block Test 2.

### Results and regression tests
- A periodic-test score appears under **Test**, not MCQ, Theory or Examination.
- Test 1 and Test 2 results remain distinct.
- Periodic-test results do not overwrite examination results.
- Result maximum marks never exceed 40.
- Existing examination scoring, results, scorecard verification, exports and report-card behaviour remain unchanged.
- Existing databases migrate without losing papers, results, drafts, attempts or audit data.
- Run the complete existing test suite and add relevant concurrent-publication/attempt tests.

## 11. Implementation order

1. **Read-only audit:** trace the complete examination setter → paper storage → activation → student attempt → result finalisation → admin results/report-card pipeline. Identify all constraints and query dependencies.
2. **Migration design:** document the exact schema changes and backup/rollback strategy. Do not run destructive migrations.
3. **Assessment identity:** implement assessment type and periodic-test identity in a backwards-compatible way.
4. **Setter:** add the separate periodic-test setter, navigation and server-side 40-mark validation.
5. **Publication and activation:** support multiple independently identified periodic-test papers.
6. **Student route:** add `/periodic-test` and the dedicated start flow, reusing safe exam-taking components.
7. **Results:** store and display periodic-test scores in the Test category, including exports and integrity checks.
8. **Automated tests:** add the new tests and run the full suite.
9. **Manual LAN verification:** test on the Windows host and multiple student devices on the school LAN. Check simultaneous starts/submissions and ensure the normal examination flow still works.
10. **Delivery report:** list files changed, migrations, tests run, results, known limitations and any action requiring owner approval.

## 12. Acceptance criteria

The feature is complete only when all of the following are true:

- The sidebar shows **Examination Question Setter** and **Periodic Test Setter** as separate entries.
- Staff can create multiple periodic tests for the same class/subject/session/term without overwriting one another.
- The periodic test maximum is 40 marks and cannot be bypassed through direct API requests.
- Students access periodic tests through `/periodic-test`, while the normal examination experience remains intact.
- Each test has its own activation state, paper ID, attempt and result.
- Periodic-test marks appear under **Test**, never MCQ or Theory.
- Existing examination papers, attempts, results and report-card calculations are preserved.
- Automated tests pass and the feature has been checked on the intended Windows/LAN environment.

## 13. Agent operating instructions

This document is a specification, not permission to immediately rewrite the application or alter live school data.

The coding agent must:
- First report its read-only findings and proposed file/migration changes.
- Ask for approval before database migrations, bulk data changes, deleting/renaming files, changing authentication, or altering the existing examination workflow.
- Make small, reviewable changes and run targeted tests after each stage.
- Never use real student records in test fixtures or logs.
- Never claim a feature is complete unless the relevant tests and manual checks have actually been run.
