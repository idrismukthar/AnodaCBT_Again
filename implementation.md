
# Periodic Test Maker

The periodic-test workflow reuses the examination question editor and timed CBT player, while keeping test papers separate from examination papers. Each test is identified by academic session, term, class, subject, and a positive test number. A periodic test is limited to 40 marks, must be approved and activated by a superadmin, and can be taken once per student. In Results, scores from all periodic tests for the same student, class, subject, academic session, and term are summed into CA (40 marks). Each test's contribution is limited to that paper's maximum marks, and the combined CA is capped at 40; CA is included in the examination table and exports.

## Ideas for a future iteration

- Add written-response questions and a teacher-marking queue. The current setter and automatic marking workflow are for four-option multiple-choice questions.
- Add optional opening and closing times, plus per-test attempt limits, so tests can be scheduled in advance.
- Show an optional per-test breakdown alongside the cumulative CA score.
- Add test-paper versioning and an explicit archive action, preserving the original questions and audit trail for existing results.
- Add a preview-as-student step before approval, including a check that the configured question count and maximum marks match the intended test.

These are suggestions only; they are not part of the current implementation.

---

# Student Registration, Lifecycle, Promotion, and Academic Sessions

## Status and safety boundary

This section is an implementation plan only. No student-management routes, database migrations, student-data imports, session transitions, promotions, withdrawals, or graduations have been implemented or executed as part of this inspection. The supplied legacy EJS templates were read as references and were not modified.

The application currently contains student and academic-result data. Before any migration is run against a persistent application database, the migration design and a verified backup must be reviewed and explicitly approved. Any real student promotion, withdrawal, graduation, or bulk import must also require an explicit administrator preview and confirmation.

## Existing architecture findings

### Student identity, registration, and login

- The application uses SQLite through `database/connection.js`; foreign-key enforcement is enabled on its primary connection.
- The base schema in `database/schema.js` declares `students` with `admission_no` as its primary key and stores `class`, `surname`, and JSON `subjects` on the same row.
- The inspected local `data/school.db` has 50 student rows and the columns `admission_no`, `class`, `surname`, `m_name`, `l_name`, `url`, and `subjects`. The extra profile columns are present in that database even though they are not in the current base-schema declaration.
- Student login in `routes/student.routes.js` currently validates admission number, uppercase surname, and class. A class change therefore affects the current login check even though the admission number is the persistent key.
- No direct student registration or student-directory routes were found in the current application. Existing registration is provided by root-level class workbooks and the command-line `importer.js`.
- The existing importer validates workbook classes and admission-number duplicates, provides a preview, takes and verifies a database backup, requires interactive confirmation, and uses a transaction. However, applying the import deletes existing student rows for the selected classes (or all rows for a full import) before inserting workbook rows. It must not be used as the new permanent-record update mechanism without redesign.
- The database has no enrollment-history table, lifecycle-status table, or persisted academic-session/term tables. No attendance table or attendance module was found in the application schema or inspected local database.

### Academic records and session behavior

- The inspected local database has 74 results, 74 completed-exam records, 20 examination-paper rows, and 32 active-exam rows. Result rows retain admission number, class, subject, paper term, paper ID, and score, but do not have a student foreign key or a dedicated academic-session column.
- Examination and periodic-test papers are modeled separately in application code. The examination paper schema includes academic session, term, class, and subject. The source schema defines `periodic_test_papers`, but that table was absent from the inspected local database; reconcile the local database/version before designing any live migration or assessment backfill.
- Results and completed submissions are associated by admission-number text and paper ID, rather than foreign keys to a permanent student identity or enrollment. Existing result class and paper references are useful historical evidence, but must not be rewritten during promotion.
- `getCurrentAcademicSession()` derives the session from the machine calendar year; `getAcademicSessions()` generates a range from a hard-coded start year. Session advancement is not persisted and the calendar changing can change the selected session.
- Terms are stored on paper records, but there is no persisted term lifecycle enforcing start/conclusion order, and no session transition/promotion workflow.
- No current attendance schema or data source was identified. The reference `session-detail.ejs` displays attendance-derived school days, but there is no matching attendance backend in this application.

### Authorization and dashboard integration

- `middleware/staff-auth.js` centralizes staff authentication and provides `requireStaff`, `requireStaffPage`, `requireSuperadmin`, and `requireSuperadminPage`. Only the superadmin check is explicitly distinguished by the current middleware; the student-management permission set for ordinary staff is not yet defined.
- `views/partials/admin_header.ejs` builds the existing admin navigation. Superadmin-only navigation is rendered separately from staff question-bank/setter navigation.
- New student-management pages and mutations should use the existing middleware and a clearly defined student-management capability. Do not widen staff access or rely only on hiding navigation links.

### Reference templates reviewed

- `register-student.ejs` demonstrates a structured profile form, admission-number uniqueness feedback, class and subject selection, edit mode, duplicate warnings, image input, and browser draft recovery. It also collects fields such as NIN, LASSRA, date of birth, phone, address, state/LGA, and extracurricular interests; these are reference-only fields and must not be copied into the database without an agreed data-minimization decision.
- `session-detail.ejs` demonstrates three sequential term cards, term status indicators, a roster grouped by class, repeat/promotion indicators, and review/override controls. Its `/superadmin/...` form endpoints are not implemented in the current application.
- `sessions.ejs` demonstrates a session directory, session workspaces, archival controls, and a manual `YYYY/YYYY` session-creation form. Its session routes are not implemented in the current application. The reference hard-codes a 2025/2026 preset, which conflicts with the requested initial session 2026/2027 and must not be copied.
- Reuse the useful interaction patterns (directory, grouped roster, visible lifecycle status, three-term sequence, and reviewable transitions), not the legacy route assumptions, database model, or unsupported fields.

## Proposed architecture

### Permanent student identity and session enrollment

1. Keep `students.admission_no` as the permanent student identity and never change it during class movement. Preserve the existing `students` table and its legacy columns for compatibility with the CBT routes while migrating consumers gradually.
2. Introduce an `academic_sessions` table with a unique normalized session name, explicit status (`planned`, `active`, `concluded`, or `archived`), and created/activated/concluded audit metadata. Session names should be generated as consecutive years (for example, `2026/2027` then `2027/2028`), not inferred as the active session from today's date.
3. Introduce a `student_enrollments` table keyed by student and academic session, recording that session's class, enrollment status, effective/closing dates, and creation source. Preserve existing class assignments as the compatibility projection used by current CBT features during a staged rollout; enrollment mutations should update both representations in one transaction until all affected routes have been migrated to the enrollment source of truth.
4. Record lifecycle changes in an append-only student status/audit history. Current status should distinguish at least active, withdrawn, and graduated. Withdrawal closes the current enrollment and disables active student access without deleting the student or any academic record. Graduation likewise closes enrollment and preserves the permanent account and history.
5. Add uniqueness and validation for normalized admission numbers. Existing identifiers must remain unchanged; duplicate or ambiguous legacy records must be reported for review rather than silently merged.
6. Preserve result rows and their historical class/paper data. Add the new student/enrollment relationships without rewriting result IDs or deleting legacy rows. Any later result foreign-key backfill must be proven unambiguous in a dry run first.

### Academic session and term lifecycle

1. Add `academic_terms`, linked to an academic session, with the three required terms, an explicit status, and optional calendar fields. Enforce one active term per session and sequential start/conclusion in the service layer and transaction boundaries.
2. The superadmin starts and concludes each term explicitly. Date changes alone must not activate a session or term.
3. Concluding the third term makes the next consecutive session available as a planned session; it does not automatically make that session active or alter student enrollments.
4. Keep old sessions and terms read-only after conclusion except for explicitly authorized administrative corrections. Any reopening must be audited and must not erase the conclusion or transition history.

### Promotion and transition safety

1. Add configurable class progression rules, initially defaulting to `JSS1 → JSS2 → JSS3 → SSS1 → SSS2 → SSS3 → Graduated`. New entrants may be registered directly into any approved intake class, including JSS1 and SSS1, without pretending that they were enrolled in earlier classes.
2. Exclude withdrawn/graduated students from promotion. Flag incomplete profiles, invalid class/status combinations, missing subject compatibility, duplicate enrollments, or other conflicts for manual review.
3. After Third Term is concluded, generate a promotion preview only. Show counts by destination class, SS3 graduation count, withdrawn exclusions, exceptions, and the proposed next session.
4. Require a second explicit superadmin confirmation. Store a transition record with source/target sessions, preview summary, actor, timestamps, and a unique idempotency constraint.
5. Apply the confirmed transition in one `BEGIN IMMEDIATE` transaction: create the next session as planned, close old enrollments, insert next-session enrollments for eligible students, mark SS3 graduates, and update the compatibility class/status fields. Roll back the complete transition on any failure. A repeated request must return the existing transition result rather than promote twice.

### Direct student registration and directory

1. Add a dedicated Student Registration navigation entry and a role-protected student directory with search, class/session filters, profile/status views, and active/withdrawn/graduated views.
2. Build direct create/edit/profile flows using the permanent admission number, names and the currently supported class/subject fields. Validate required values server-side, check subject eligibility against `subject_catalog`, enforce unique IDs, and rely on SQLite constraints as well as friendly UI validation.
3. Register a student identity once and create an enrollment for the selected active/planned session. Allow a new student to enter any valid school class; JSS1 is a normal new-intake path each session, not a reason to recreate returning student identities.
4. Keep the existing student authentication contract during the first implementation phase unless a separate authentication change is approved. Review the current admission-number/surname/class login interaction with promotion before changing how credentials are issued.
5. Use a single application service for registration, profile edits, withdrawal, enrollment, and promotion so validation, audit, compatibility writes, and transactions stay consistent.
6. Identify the exact ordinary-staff permission model before exposing writes. Superadmin access remains restricted; staff access is granted only to roles explicitly assigned student-management capability.
7. Treat sensitive fields in the reference template (NIN, LASSRA, date of birth, address, contact details, and photos) as opt-in scope requiring a documented purpose, validation, access rules, and retention policy. Do not store them merely because they appear in the reference.

### Existing student and workbook migration

1. Reconcile the live/development database schema with the checked-in base schema first, especially the absent `periodic_test_papers` table and legacy student columns. Record schema version and integrity without reading or exporting unnecessary personal values.
2. Create and verify a full application backup using the existing `node scripts/backup-database.js` workflow (including a private backup-encryption key when `.env` is included). Work on a separate database copy for all backfill trials.
3. Produce a read-only migration report from the current database and all six class workbooks. Match on normalized admission number; do not auto-merge on surname/name alone. List exact duplicates, conflicting classes/names, blank identifiers, and workbook-only records.
4. Preserve every existing student row and student-linked result during import. Replace the current delete-and-reinsert behavior with an idempotent, previewed upsert/merge process; do not import withdrawn/graduated status or infer a historical promotion without evidence.
5. Backfill one current enrollment per existing student only after the superadmin confirms which session represents the current roster. Treat older session/class history as unknown unless a paper/session link proves it. Do not claim that result class alone proves a historical enrollment.
6. Keep the workbook importer available as a controlled migration/import utility. Do not remove it, run it against the live database, or permit destructive replacement once permanent student identities are in use.
7. Resolve conflicting or ambiguous records manually and record the disposition. Re-run the preview against an unchanged source fingerprint before any approved import.

## Implementation stages and approval gates

### Stage 0 — Plan review and requirements confirmation

- Confirm this plan before implementation.
- Confirm which student profile fields are required; exclude sensitive legacy-reference fields unless expressly approved.
- Confirm which staff roles receive student read/create/edit/withdraw permissions.
- Confirm whether new JSS1 and other intake-class entrants are enrolled in the already-active session or may be registered for the next planned session.
- Confirm the current-roster session for the existing 50 local student records and the authoritative source of older enrollment/attendance history.

### Stage 1 — Isolated schema and migration prototype

- Add only additive tables/indexes in an idempotent migration, exercised against an isolated copy and SQLite fixture tests.
- Create dry-run backfills and conflict reports; do not point at or modify the persistent school database.
- Review rollback behavior and verify that result IDs, result rows, answer evidence, and completed submissions remain unchanged.
- Obtain explicit approval before applying any migration to a persistent database.

### Stage 2 — Student directory and registration

- Implement protected directory/profile/create/edit routes and the new navigation.
- Add server-side validation, duplicate handling, audit events, and regression tests.
- Keep current Excel import available but eliminate row replacement as the normal registration/update path.

### Stage 3 — Withdrawal and historical records

- Add reversible-with-audit withdrawal and graduated status management; no hard-delete workflow.
- Verify withdrawn students disappear from current active populations while their old results remain queryable by student identity and historical class.

### Stage 4 — Persisted terms, sessions, and transition preview

- Add superadmin session/term controls with explicit start/conclude and sequential state enforcement.
- Build the read-only promotion preview and exception review before enabling transition writes.
- Obtain explicit approval of the preview and promotion rules before enabling actual promotion/graduation writes.

### Stage 5 — Confirmed promotion and session activation

- Enable transactionally applied, idempotent transitions only after the preview has been validated.
- Require separate confirmation before activating the next session; never advance solely because a date changed.
- Test repeated requests, concurrent confirmation attempts, rollback, and the SS3/withdrawn cases against fixtures.

### Stage 6 — Controlled migration and rollout

- Run the workbook/database migration against a verified copy, compare row counts and identity/result relationships, and publish unresolved conflicts.
- Obtain explicit approval before running the migration against the persistent school database.
- Preserve the backup and rollback instructions until post-migration integrity and user acceptance checks pass.

## Testing and acceptance strategy

- Database tests: constraints, case-normalized unique admission numbers, foreign keys, additive/idempotent migrations, rollback, and preservation of existing rows.
- Registration tests: valid direct creation, duplicate rejection, invalid subject/class rejection, correct role enforcement, and profile edits that do not alter identity.
- Enrollment tests: same admission number across sessions, history retains old class, new intake allowed in JSS1 or SSS1, and no duplicate enrollment per session.
- Lifecycle tests: withdrawal closes enrollment and preserves results; withdrawn and graduated identities are excluded from active rosters and promotion.
- Promotion tests: each configured class transition, SS3 graduation, manual-review exceptions, subject compatibility, preview counts, required confirmation, idempotency, and atomic rollback.
- Session tests: explicit session creation/activation, exactly three ordered terms, sequential term lifecycle, no calendar-triggered activation, and historical session read access.
- Migration tests: duplicate/conflicting workbook rows, exact admission-number matching, unmatched records, source fingerprint changes, preservation of result/completion rows, verified backup, and restoration from a test copy.
- Regression tests: existing login, exam, periodic-test, results/export, subject, and student-importer behavior remains compatible.
- Security tests: unauthenticated access denied, only authorized staff roles can mutate student/session records, superadmin-only transition controls, same-origin protection for mutations, and audit attribution.
- Attendance acceptance remains blocked pending identification of an actual existing attendance data source/module; none was found in the inspected application schema or local database.

## Risks and rollback

- The current importer can replace student rows. Do not run it during or after the identity migration until its behavior has been changed and reviewed.
- Existing result/enrollment history is not protected by student foreign keys, and historical session assignment may be ambiguous. Never fabricate history or merge by name alone.
- The checked-in schema and inspected local database differ. Reconcile schema versions and backups before applying any migration.
- Promotion touches many student rows. Use a preview, immutable transition record, idempotency constraint, one database transaction, and a verified backup.
- Student profile data may include sensitive identifiers and photos. Collect only approved fields and restrict access by role.
- Roll back by restoring the verified pre-migration database snapshot if a persistent migration fails; do not attempt an improvised reverse migration that could discard new student activity.

## Approval requested before implementation

Please review this plan and confirm whether to begin Stage 1 using only an isolated test database. No live migration, student import, promotion, graduation, or withdrawal will be run without separate explicit approval.
