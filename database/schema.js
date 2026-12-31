function initializeBaseSchema(db) {
  db.serialize(() => {
      // A. RESULTS & EXAMS
      db.run(
        `CREATE TABLE IF NOT EXISTS results (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          admission_no TEXT,
          surname TEXT,
          class TEXT,
          subject TEXT,
          score REAL,
          total INTEGER,
          weighted_score INTEGER,
          student_name TEXT,
          answer_details TEXT,
          paper_term TEXT,
          paper_id TEXT,
          paper_filename TEXT,
          integrity_signature TEXT,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
        )`
      );
      db.run(
        `CREATE TABLE IF NOT EXISTS completed_exams (
          admission_no TEXT,
          subject TEXT,
          class TEXT NOT NULL,
          paper_id TEXT,
          UNIQUE(admission_no, subject COLLATE NOCASE, class, paper_id)
        )`
      );
      db.run(
        `CREATE TABLE IF NOT EXISTS active_exams (subject TEXT, class TEXT, is_active INTEGER, PRIMARY KEY (subject, class))`
      );
      db.run(`CREATE TABLE IF NOT EXISTS exam_papers (
        paper_id TEXT PRIMARY KEY,
        academic_session TEXT NOT NULL,
        term TEXT NOT NULL,
        class TEXT NOT NULL,
        subject TEXT NOT NULL COLLATE NOCASE,
        duration_minutes INTEGER NOT NULL,
        questions_json TEXT NOT NULL,
        source_filename TEXT,
        lifecycle_status TEXT NOT NULL DEFAULT 'approved',
        approved_at TEXT,
        approved_by INTEGER,
        scheduled_start_at TEXT,
        scheduled_end_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(academic_session, term, class, subject COLLATE NOCASE)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS periodic_test_papers (
        paper_id TEXT PRIMARY KEY,
        academic_session TEXT NOT NULL,
        term TEXT NOT NULL,
        class TEXT NOT NULL,
        subject TEXT NOT NULL COLLATE NOCASE,
        test_number INTEGER NOT NULL CHECK(test_number > 0),
        duration_minutes INTEGER NOT NULL,
        maximum_marks REAL NOT NULL CHECK(maximum_marks > 0 AND maximum_marks <= 40),
        questions_per_student INTEGER NOT NULL,
        shuffle_questions INTEGER NOT NULL DEFAULT 0,
        shuffle_options INTEGER NOT NULL DEFAULT 0,
        questions_json TEXT NOT NULL,
        lifecycle_status TEXT NOT NULL DEFAULT 'submitted_for_review',
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(academic_session, term, class, subject COLLATE NOCASE, test_number)
      )`);
      db.run(`CREATE INDEX IF NOT EXISTS periodic_test_papers_active_class
        ON periodic_test_papers(class, is_active, term, test_number)`);
      db.run(
        `CREATE TABLE IF NOT EXISTS students (admission_no TEXT PRIMARY KEY, class TEXT, surname TEXT, subjects TEXT)`
      );
      db.run(`CREATE TABLE IF NOT EXISTS student_profiles (
        admission_no TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('active','withdrawn','graduated','inactive')),
        m_name TEXT,
        l_name TEXT,
        url TEXT,
        notes TEXT,
        status_changed_at TEXT,
        status_changed_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(admission_no) REFERENCES students(admission_no) ON UPDATE CASCADE,
        FOREIGN KEY(status_changed_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS academic_sessions (
        session_name TEXT PRIMARY KEY,
        start_year INTEGER NOT NULL,
        end_year INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'planned'
          CHECK(status IN ('planned','active','concluded','archived')),
        activated_at TEXT,
        concluded_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS academic_terms (
        academic_session TEXT NOT NULL,
        term TEXT NOT NULL CHECK(term IN ('First_term','Second_term','Third_term')),
        status TEXT NOT NULL DEFAULT 'locked'
          CHECK(status IN ('locked','active','concluded')),
        starts_at TEXT,
        concludes_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(academic_session, term),
        FOREIGN KEY(academic_session) REFERENCES academic_sessions(session_name) ON DELETE CASCADE
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS student_enrollments (
        admission_no TEXT NOT NULL,
        academic_session TEXT NOT NULL,
        class TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK(status IN ('active','promoted','withdrawn','graduated','repeated','manual_review')),
        promoted_from TEXT,
        source TEXT NOT NULL DEFAULT 'direct_registration'
          CHECK(source IN ('direct_registration','promotion','migration','manual_assignment')),
        effective_from TEXT,
        effective_to TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(admission_no, academic_session),
        FOREIGN KEY(admission_no) REFERENCES students(admission_no) ON UPDATE CASCADE ON DELETE RESTRICT,
        FOREIGN KEY(academic_session) REFERENCES academic_sessions(session_name)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS student_status_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admission_no TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        academic_session TEXT,
        reason TEXT,
        actor_staff_id INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(admission_no) REFERENCES students(admission_no) ON UPDATE CASCADE,
        FOREIGN KEY(academic_session) REFERENCES academic_sessions(session_name),
        FOREIGN KEY(actor_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS session_transition_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_session TEXT NOT NULL,
        target_session TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'previewed'
          CHECK(status IN ('previewed','confirmed','completed','failed')),
        preview_json TEXT NOT NULL,
        actor_staff_id INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        confirmed_at TEXT,
        completed_at TEXT,
        UNIQUE(source_session, target_session),
        FOREIGN KEY(source_session) REFERENCES academic_sessions(session_name),
        FOREIGN KEY(target_session) REFERENCES academic_sessions(session_name),
        FOREIGN KEY(actor_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS subject_catalog (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
        level_category TEXT NOT NULL CHECK(level_category IN ('JSS', 'SSS')),
        unit_weight INTEGER,
        UNIQUE(name COLLATE NOCASE, level_category),
        CHECK(unit_weight IS NULL OR unit_weight BETWEEN 1 AND 6)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS subject_catalog_migrations (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        migrated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_attempts (
        attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
        admission_no TEXT NOT NULL,
        class TEXT NOT NULL,
        subject TEXT NOT NULL COLLATE NOCASE,
        started_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        answers TEXT NOT NULL DEFAULT '{}',
        flags TEXT NOT NULL DEFAULT '[]',
        current_index INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        paper_snapshot TEXT,
        paper_filename TEXT,
        paper_term TEXT,
        paper_id TEXT
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS application_secrets (
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`);

      // B. STAFF AUTH (NEW)
      db.run(`CREATE TABLE IF NOT EXISTS staff (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staffId TEXT UNIQUE,
        surname TEXT,
        password TEXT,
        role TEXT,
        username TEXT,
        full_name TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT,
        last_login TEXT,
        password_case_insensitive INTEGER NOT NULL DEFAULT 1,
        auth_version INTEGER NOT NULL DEFAULT 0
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS staff_activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_staff_id INTEGER,
        target_staff_id INTEGER,
        action TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_staff_id INTEGER NOT NULL,
        paper_id TEXT,
        academic_session TEXT,
        term TEXT,
        class TEXT,
        subject TEXT,
        duration_minutes INTEGER,
        maximum_marks REAL,
        questions_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft',
        revision_no INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_by INTEGER NOT NULL,
        updated_by INTEGER NOT NULL,
        FOREIGN KEY(owner_staff_id) REFERENCES staff(id),
        FOREIGN KEY(created_by) REFERENCES staff(id),
        FOREIGN KEY(updated_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_draft_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id INTEGER NOT NULL,
        revision_no INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        changed_by INTEGER NOT NULL,
        change_reason TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(draft_id, revision_no),
        FOREIGN KEY(draft_id) REFERENCES exam_drafts(id) ON DELETE CASCADE,
        FOREIGN KEY(changed_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        comments TEXT,
        actor_staff_id INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(draft_id) REFERENCES exam_drafts(id) ON DELETE CASCADE,
        FOREIGN KEY(actor_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS question_banks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        owner_staff_id INTEGER NOT NULL,
        sharing_scope TEXT NOT NULL DEFAULT 'private',
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(owner_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS questions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bank_id INTEGER,
        question_text TEXT NOT NULL,
        marks REAL NOT NULL DEFAULT 1,
        subject TEXT,
        class TEXT,
        topic TEXT,
        subtopic TEXT,
        difficulty TEXT NOT NULL DEFAULT 'Medium',
        question_type TEXT NOT NULL DEFAULT 'Objective',
        tags TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        author_staff_id INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        archived_at TEXT,
        FOREIGN KEY(bank_id) REFERENCES question_banks(id),
        FOREIGN KEY(author_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS question_options (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        question_id INTEGER NOT NULL,
        option_order INTEGER NOT NULL,
        option_text TEXT NOT NULL,
        is_correct INTEGER NOT NULL DEFAULT 0,
        UNIQUE(question_id, option_order),
        FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS question_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        question_id INTEGER NOT NULL,
        tag TEXT NOT NULL,
        UNIQUE(question_id, tag COLLATE NOCASE),
        FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS question_bank_permissions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bank_id INTEGER NOT NULL,
        staff_id INTEGER NOT NULL,
        permission TEXT NOT NULL DEFAULT 'use',
        granted_by INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(bank_id, staff_id),
        FOREIGN KEY(bank_id) REFERENCES question_banks(id) ON DELETE CASCADE,
        FOREIGN KEY(staff_id) REFERENCES staff(id),
        FOREIGN KEY(granted_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS question_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        question_id INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        changed_by INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(question_id) REFERENCES questions(id) ON DELETE CASCADE,
        FOREIGN KEY(changed_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS question_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        question_id INTEGER NOT NULL,
        paper_id TEXT,
        attempt_id TEXT,
        used_by INTEGER,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(question_id) REFERENCES questions(id),
        FOREIGN KEY(used_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_sections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        paper_id TEXT NOT NULL,
        title TEXT NOT NULL,
        position INTEGER NOT NULL,
        question_count INTEGER,
        marks_per_question REAL,
        maximum_marks REAL,
        FOREIGN KEY(paper_id) REFERENCES exam_papers(paper_id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_question_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        paper_id TEXT NOT NULL,
        bank_id INTEGER,
        question_count INTEGER NOT NULL,
        shuffle_questions INTEGER NOT NULL DEFAULT 0,
        shuffle_options INTEGER NOT NULL DEFAULT 0,
        topic_quotas TEXT,
        difficulty_rules TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(paper_id) REFERENCES exam_papers(paper_id),
        FOREIGN KEY(bank_id) REFERENCES question_banks(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_paper_questions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        paper_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        question_id INTEGER,
        snapshot_json TEXT NOT NULL,
        UNIQUE(paper_id, position),
        FOREIGN KEY(paper_id) REFERENCES exam_papers(paper_id),
        FOREIGN KEY(question_id) REFERENCES questions(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_attempt_questions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admission_no TEXT NOT NULL,
        class TEXT NOT NULL,
        subject TEXT NOT NULL,
        paper_id TEXT,
        position INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(admission_no, class, subject, paper_id, position)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS question_import_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        import_type TEXT NOT NULL,
        operator_staff_id INTEGER NOT NULL,
        source_name TEXT,
        status TEXT NOT NULL DEFAULT 'preview',
        valid_count INTEGER NOT NULL DEFAULT 0,
        invalid_count INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        skipped_count INTEGER NOT NULL DEFAULT 0,
        error_report TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at TEXT,
        FOREIGN KEY(operator_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS exam_attempt_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        admission_no TEXT NOT NULL,
        class TEXT,
        subject TEXT,
        paper_id TEXT,
        event_type TEXT NOT NULL,
        details TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        actor_role TEXT,
        actor_id INTEGER,
        actor_name TEXT
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS new_setter_assets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_staff_id INTEGER NOT NULL,
        draft_id INTEGER,
        filename TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime_type TEXT,
        file_size INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(owner_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS new_setter_import_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        operator_staff_id INTEGER NOT NULL,
        import_type TEXT NOT NULL,
        source_name TEXT,
        status TEXT NOT NULL DEFAULT 'preview',
        valid_count INTEGER NOT NULL DEFAULT 0,
        invalid_count INTEGER NOT NULL DEFAULT 0,
        error_report TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        completed_at TEXT,
        FOREIGN KEY(operator_staff_id) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS new_setter_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_staff_id INTEGER NOT NULL,
        setting_method TEXT NOT NULL DEFAULT 'manual',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        configuration_json TEXT NOT NULL DEFAULT '{}',
        questions_json TEXT NOT NULL DEFAULT '[]',
        asset_manifest_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'draft',
        revision_no INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_by INTEGER,
        FOREIGN KEY(owner_staff_id) REFERENCES staff(id),
        FOREIGN KEY(updated_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS new_setter_draft_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id INTEGER NOT NULL,
        revision_no INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        changed_by INTEGER NOT NULL,
        change_reason TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(draft_id, revision_no),
        FOREIGN KEY(draft_id) REFERENCES new_setter_drafts(id) ON DELETE CASCADE,
        FOREIGN KEY(changed_by) REFERENCES staff(id)
      )`);
      db.run(`CREATE TABLE IF NOT EXISTS new_setter_draft_collaborators (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id INTEGER NOT NULL,
        staff_id INTEGER NOT NULL,
        access_level TEXT NOT NULL DEFAULT 'edit',
        last_opened_at TEXT,
        last_saved_at TEXT,
        UNIQUE(draft_id, staff_id),
        FOREIGN KEY(draft_id) REFERENCES new_setter_drafts(id) ON DELETE CASCADE,
        FOREIGN KEY(staff_id) REFERENCES staff(id)
      )`);

      // C. ACTIVE SESSIONS (NEW - PERSISTENT)
      db.run(`CREATE TABLE IF NOT EXISTS active_sessions (
        admission_no TEXT PRIMARY KEY,
        surname TEXT,
        subject TEXT,
        lastSeen INTEGER
      )`);

      // Staff accounts must be provisioned explicitly. Credentials are never
      // recreated from source-code defaults.

  });
}

module.exports = { initializeBaseSchema };
