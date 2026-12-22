function registerAdminManagementRoutes({
    app, db, requireStaff, requireStaffPage, requireSuperadmin, requireSuperadminPage,
    getDb, allDb, runDb, logStaffActivity, setStaffSessionUser,
    subjectNameIsValid, subjectLevelForClass, subjectNamesMatch, bcrypt,
    getAcademicSessions, getCurrentAcademicSession,
  }) {
  app.get("/admin/subjects", requireSuperadminPage, (req, res) => {
    db.all(
      `SELECT id, name, level_category, unit_weight
       FROM subject_catalog
       ORDER BY level_category, name COLLATE NOCASE`,
      (err, subjects) => {
      if (err) {
        console.error("Subject catalog load failed:", err);
        return res.status(500).send("Unable to load the subject manager.");
      }
      res.render("admin_subjects", {
        user: req.session.teacher,
        subjects,
      });
    });
  });

  app.get("/admin/api/subjects", requireStaff, (req, res) => {
    const studentClass = String(req.query.class || "");
    const level = subjectLevelForClass(studentClass);
    if (!level) {
      return res.status(400).json({
        success: false,
        message: "Choose a valid class to load its subjects.",
      });
    }

    db.all(
      `SELECT id, name, unit_weight FROM subject_catalog
       WHERE level_category = ? ORDER BY name COLLATE NOCASE`,
      [level],
      (err, subjects) => {
        if (err) {
          console.error("Class subject list load failed:", err);
          return res.status(500).json({
            success: false,
            message: "The subjects for this class could not be loaded.",
          });
        }
        res.json({ success: true, subjects });
      }
    );
  });

  app.post("/admin/subjects", requireSuperadmin, (req, res) => {
    const name = String(req.body.subject_name || "").trim();
    const level = String(req.body.level_category || "");
    const rawWeight = req.body.unit_weight;
    const unitWeight = level === "SSS" ? Number(rawWeight) : null;

    if (!subjectNameIsValid(name)) {
      return res.status(400).json({
        success: false,
        message: "Enter a subject name of up to 80 characters using letters, numbers, spaces, or basic punctuation.",
      });
    }
    if (!["JSS", "SSS"].includes(level)) {
      return res.status(400).json({
        success: false,
        message: "Choose Junior Secondary (JSS) or Senior Secondary (SSS).",
      });
    }
    if (level === "SSS" && (!Number.isInteger(unitWeight) || unitWeight < 1 || unitWeight > 6)) {
      return res.status(400).json({
        success: false,
        message: "Senior subject units must be a whole number from 1 to 6.",
      });
    }

    db.run(
      `INSERT INTO subject_catalog (name, level_category, unit_weight) VALUES (?, ?, ?)`,
      [name, level, unitWeight],
      (err) => {
        if (err) {
          if (err.code === "SQLITE_CONSTRAINT") {
            return res.status(409).json({
              success: false,
              message: `“${name}” is already registered for ${level}. The same subject name can be registered separately for the other level.`,
            });
          }
          console.error("Subject creation failed:", err);
          return res.status(500).json({
            success: false,
            message: "The subject could not be added. Check the server log and try again.",
          });
        }
        res.status(201).json({ success: true, message: `${name} added to ${level} subjects.` });
      }
    );
  });

  app.post("/admin/subjects/:id/unit-weight", requireSuperadmin, (req, res) => {
    const id = Number(req.params.id);
    const unitWeight = Number(req.body.unit_weight);
    if (!Number.isSafeInteger(id) || id < 1 || !Number.isInteger(unitWeight) || unitWeight < 1 || unitWeight > 6) {
      return res.status(400).json({
        success: false,
        message: "Subject units must be a whole number from 1 to 6.",
      });
    }

    db.run(
      `UPDATE subject_catalog SET unit_weight = ?
       WHERE id = ? AND level_category = 'SSS'`,
      [unitWeight, id],
      function (err) {
        if (err) {
          console.error("Subject unit update failed:", err);
          return res.status(500).json({
            success: false,
            message: "The subject units could not be updated.",
          });
        }
        if (!this.changes) {
          return res.status(404).json({
            success: false,
            message: "That senior subject was not found. Refresh the page and try again.",
          });
        }
        res.json({ success: true, message: "Subject units updated." });
      }
    );
  });

  app.delete("/admin/subjects/:id", requireSuperadmin, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      return res.status(400).json({ success: false, message: "Invalid subject ID." });
    }

    try {
      await runDb("BEGIN IMMEDIATE");
      const subjects = await allDb(
        `SELECT name, level_category FROM subject_catalog WHERE id = ?`,
        [id]
      );
      if (!subjects.length) {
        await runDb("ROLLBACK");
        return res.status(404).json({
          success: false,
          message: "That subject was not found. Refresh the page and try again.",
        });
      }
      const [subject] = subjects;
      await runDb(`DELETE FROM subject_catalog WHERE id = ?`, [id]);
      await runDb("COMMIT");
      res.json({
        success: true,
        message: `${subject.name} was removed from ${subject.level_category} subject choices. Existing student records, submissions, and results were kept.`,
      });
    } catch (error) {
      try {
        await runDb("ROLLBACK");
      } catch (rollbackError) {
        console.error("Subject deletion rollback failed:", rollbackError);
      }
      console.error("Subject deletion failed:", error);
      res.status(500).json({
        success: false,
        message: "The subject could not be deleted. No subject records were removed.",
      });
    }
  });

  app.get("/admin", requireSuperadminPage, (req, res) => {
    db.all(
      `SELECT paper_id, academic_session, term, class, subject, duration_minutes,
              source_filename, lifecycle_status
       FROM exam_papers ORDER BY academic_session, term, class, subject COLLATE NOCASE`,
      (paperErr, papers) => {
        if (paperErr) {
          console.error("Exam paper list load failed:", paperErr);
          return res.status(500).send("Unable to load examination papers.");
        }
        db.all(`SELECT * FROM active_exams`, (err, activeExams) => {
      if (err) {
        console.error("Active exam list load failed:", err);
        return res.status(500).send("Unable to load the admin control panel.");
      }
      res.render("superadmin", {
        user: req.session.teacher,
        papers,
        activeExams,
        academicSessions: getAcademicSessions(),
        currentAcademicSession: getCurrentAcademicSession(),
      });
        });
    });
  });

  app.get("/admin/staff", requireSuperadmin, (req, res) => {
    db.all(
      `SELECT id, username, full_name, role, is_active, created_at, last_login
       FROM staff ORDER BY is_active DESC, full_name COLLATE NOCASE`,
      (staffErr, staffList) => {
        if (staffErr) {
          console.error("Staff list load failed:", staffErr);
          return res.status(500).send("Unable to load staff accounts.");
        }

        db.all(
          `SELECT a.action, a.created_at,
                  actor.username AS actor_username,
                  target.username AS target_username
           FROM staff_activity a
           LEFT JOIN staff actor ON actor.id = a.actor_staff_id
           LEFT JOIN staff target ON target.id = a.target_staff_id
           ORDER BY a.id DESC LIMIT 50`,
          (activityErr, activity) => {
            if (activityErr) {
              console.error("Staff activity load failed:", activityErr);
              return res.status(500).send("Unable to load staff account activity.");
            }
            res.render("admin_staff", {
              user: req.session.teacher,
              staffList,
              activity,
            });
          }
        );
      }
    );
  });

  app.post("/admin/staff", requireSuperadmin, async (req, res) => {
    const username = String(req.body.username || "").trim().toLowerCase();
    const fullName = String(req.body.full_name || "").trim();
    const password = String(req.body.password || "");
    const confirmPassword = String(req.body.confirm_password || "");
    const role = String(req.body.role || "");

    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username)) {
      return res.status(400).json({
        success: false,
        message: "Username must be 3–32 characters and contain only letters, numbers, dots, underscores or hyphens.",
        action: "Correct the username and submit the form again.",
      });
    }
    if (!fullName || fullName.length > 120) {
      return res.status(400).json({
        success: false,
        message: "Enter the staff member's full name (up to 120 characters).",
        action: "Correct the full name and submit the form again.",
      });
    }
    if (password.length < 12 || password.length > 128) {
      return res.status(400).json({
        success: false,
        message: "The password must be between 12 and 128 characters.",
        action: "Choose a longer password and submit the form again.",
      });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: "The password and confirmation do not match.",
        action: "Enter the same password in both fields.",
      });
    }
    if (!["admin", "superadmin"].includes(role)) {
      return res.status(400).json({
        success: false,
        message: "Choose a valid staff role.",
        action: "Select Teacher or Superadmin and submit the form again.",
      });
    }

    try {
      const hash = await bcrypt.hash(password, 12);
      db.run(
        `INSERT INTO staff
         (staffId, surname, password, role, username, full_name, is_active,
          created_at, password_case_insensitive, auth_version)
         VALUES (?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, 0, 0)`,
        [username, fullName, hash, role, username, fullName],
        function (err) {
          if (err) {
            if (err.code === "SQLITE_CONSTRAINT") {
              return res.status(409).json({
                success: false,
                message: "That username is already in use.",
                action: "Choose a different username and try again.",
              });
            }
            console.error("Staff account creation failed:", err);
            return res.status(500).json({
              success: false,
              message: "The staff account could not be created.",
              action: "Check the server log and try again.",
            });
          }
          logStaffChangeResponse(
            res,
            req.session.teacher.id,
            this.lastID,
            "account-created",
            "Staff account created. Give the username and password directly to the staff member."
          );
        }
      );
    } catch (err) {
      console.error("Staff password hashing failed:", err);
      res.status(500).json({
        success: false,
        message: "A secure password hash could not be created.",
        action: "Try again. The password was not stored.",
      });
    }
  });

  app.post("/admin/staff/:id", requireSuperadmin, (req, res) => {
    const staffId = Number(req.params.id);
    const username = String(req.body.username || "").trim().toLowerCase();
    const fullName = String(req.body.full_name || "").trim();
    const role = String(req.body.role || "");

    if (!Number.isSafeInteger(staffId) || staffId < 1) {
      return res.status(400).json({ success: false, message: "Invalid staff account ID." });
    }
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(username) || !fullName || fullName.length > 120) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid username and full name.",
        action: "Use a 3–32 character username and a full name of no more than 120 characters.",
      });
    }
    if (!["admin", "superadmin"].includes(role)) {
      return res.status(400).json({ success: false, message: "Choose a valid staff role." });
    }
    if (staffId === req.session.teacher.id && role !== "superadmin") {
      return res.status(400).json({
        success: false,
        message: "You cannot change your own superadmin role.",
        action: "Ask another active superadmin to change your role if required.",
      });
    }

    protectLastActiveSuperadmin(staffId, role, 1, (guardErr, issue) => {
      if (guardErr) {
        console.error("Staff role protection check failed:", guardErr);
        return res.status(500).json({ success: false, message: "Unable to verify superadmin access." });
      }
      if (issue === "not-found") return res.status(404).json({ success: false, message: "Staff account not found." });
      if (issue === "last-superadmin") {
        return res.status(400).json({
          success: false,
          message: "The last active superadmin cannot be demoted.",
          action: "Create or activate another superadmin first.",
        });
      }

      db.run(
        `UPDATE staff
         SET staffId = ?, username = ?, surname = ?, full_name = ?, role = ?,
             auth_version = auth_version + CASE WHEN role <> ? THEN 1 ELSE 0 END
         WHERE id = ?`,
        [username, username, fullName, fullName, role, role, staffId],
        function (err) {
          if (err) {
            if (err.code === "SQLITE_CONSTRAINT") {
              return res.status(409).json({ success: false, message: "That username is already in use." });
            }
            console.error("Staff account update failed:", err);
            return res.status(500).json({ success: false, message: "The staff account could not be updated." });
          }
          if (!this.changes) return res.status(404).json({ success: false, message: "Staff account not found." });
          logStaffChangeResponse(
            res,
            req.session.teacher.id,
            staffId,
            "account-updated",
            "Staff account details updated."
          );
        }
      );
    });
  });

  app.post("/admin/staff/:id/status", requireSuperadmin, (req, res) => {
    const staffId = Number(req.params.id);
    if (!Number.isSafeInteger(staffId) || staffId < 1 || typeof req.body.active !== "boolean") {
      return res.status(400).json({ success: false, message: "Provide a valid staff account and active status." });
    }
    const nextActive = req.body.active ? 1 : 0;
    if (staffId === req.session.teacher.id && nextActive === 0) {
      return res.status(400).json({
        success: false,
        message: "You cannot deactivate your own account.",
        action: "Ask another active superadmin to manage your account.",
      });
    }

    protectLastActiveSuperadmin(staffId, "superadmin", nextActive, (guardErr, issue) => {
      if (guardErr) {
        console.error("Staff deactivation check failed:", guardErr);
        return res.status(500).json({ success: false, message: "Unable to verify superadmin access." });
      }
      if (issue === "not-found") return res.status(404).json({ success: false, message: "Staff account not found." });
      if (issue === "last-superadmin") {
        return res.status(400).json({
          success: false,
          message: "The last active superadmin cannot be deactivated.",
          action: "Create or activate another superadmin first.",
        });
      }

      db.run(
        `UPDATE staff SET is_active = ?, auth_version = auth_version + 1 WHERE id = ?`,
        [nextActive, staffId],
        function (err) {
          if (err) {
            console.error("Staff account status update failed:", err);
            return res.status(500).json({ success: false, message: "The account status could not be changed." });
          }
          if (!this.changes) return res.status(404).json({ success: false, message: "Staff account not found." });
          logStaffChangeResponse(
            res,
            req.session.teacher.id,
            staffId,
            nextActive ? "account-activated" : "account-deactivated",
            nextActive ? "Staff account activated." : "Staff account deactivated."
          );
        }
      );
    });
  });

  app.post("/admin/staff/:id/password", requireSuperadmin, async (req, res) => {
    const staffId = Number(req.params.id);
    const password = String(req.body.password || "");
    const confirmPassword = String(req.body.confirm_password || "");
    if (!Number.isSafeInteger(staffId) || staffId < 1) {
      return res.status(400).json({ success: false, message: "Invalid staff account ID." });
    }
    if (staffId === req.session.teacher.id) {
      return res.status(400).json({
        success: false,
        message: "Use your own account page to change your password.",
        action: "Open My Account and submit your current password with the new password.",
      });
    }
    if (password.length < 12 || password.length > 128) {
      return res.status(400).json({
        success: false,
        message: "The password must be between 12 and 128 characters.",
        action: "Choose a longer password and try again.",
      });
    }
    if (password !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: "The password and confirmation do not match.",
        action: "Enter the same password in both fields.",
      });
    }

    try {
      const hash = await bcrypt.hash(password, 12);
      db.run(
        `UPDATE staff SET password = ?, password_case_insensitive = 0,
         auth_version = auth_version + 1 WHERE id = ?`,
        [hash, staffId],
        function (err) {
          if (err) {
            console.error("Staff password reset failed:", err);
            return res.status(500).json({ success: false, message: "The password could not be reset." });
          }
          if (!this.changes) return res.status(404).json({ success: false, message: "Staff account not found." });
          logStaffChangeResponse(
            res,
            req.session.teacher.id,
            staffId,
            "password-reset",
            "Password reset. Give the new password directly to the staff member."
          );
        }
      );
    } catch (err) {
      console.error("Staff password hashing failed:", err);
      res.status(500).json({ success: false, message: "A secure password hash could not be created." });
    }
  });

  app.get("/staff/account", requireStaffPage, (req, res) => {
    res.render("staff_account", { user: req.session.teacher, error: null });
  });

  app.post("/staff/account/password", requireStaff, async (req, res) => {
    const currentPassword = String(req.body.current_password || "");
    const newPassword = String(req.body.new_password || "");
    const confirmPassword = String(req.body.confirm_password || "");
    if (newPassword.length < 12 || newPassword.length > 128) {
      return res.status(400).json({
        success: false,
        message: "The new password must be between 12 and 128 characters.",
        action: "Choose a longer password and try again.",
      });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message: "The new password and confirmation do not match.",
        action: "Enter the same new password in both fields.",
      });
    }

    db.get(
      `SELECT password, password_case_insensitive FROM staff WHERE id = ? AND is_active = 1`,
      [req.session.teacher.id],
      async (selectErr, staff) => {
        if (selectErr || !staff) {
          if (selectErr) console.error("Own password lookup failed:", selectErr);
          return res.status(500).json({ success: false, message: "Unable to verify your current account." });
        }

        try {
          let currentMatches = await bcrypt.compare(currentPassword, staff.password);
          if (!currentMatches && staff.password_case_insensitive === 1) {
            currentMatches = await bcrypt.compare(currentPassword.toUpperCase(), staff.password);
          }
          if (!currentMatches) {
            return res.status(400).json({
              success: false,
              message: "The current password is incorrect.",
              action: "Check your current password and try again.",
            });
          }

          const hash = await bcrypt.hash(newPassword, 12);
          db.run(
            `UPDATE staff SET password = ?, password_case_insensitive = 0,
             auth_version = auth_version + 1 WHERE id = ?`,
            [hash, req.session.teacher.id],
            (updateErr) => {
              if (updateErr) {
                console.error("Own password update failed:", updateErr);
                return res.status(500).json({ success: false, message: "Your password could not be changed." });
              }
              logStaffActivity(
                req.session.teacher.id,
                req.session.teacher.id,
                "password-changed",
                (activityErr) => {
                  if (activityErr) {
                    console.error("Own password change audit failed:", activityErr);
                    return res.status(500).json({
                      success: false,
                      message: "Your password was changed, but the activity record could not be written.",
                      action: "Do not repeat the change. Sign in with your new password and contact support.",
                    });
                  }
                  db.get(
                    `SELECT id, staffId, username, full_name, surname, role, auth_version
                     FROM staff WHERE id = ?`,
                    [req.session.teacher.id],
                    (sessionErr, updatedStaff) => {
                      if (sessionErr || !updatedStaff) {
                        if (sessionErr) console.error("Updated staff session lookup failed:", sessionErr);
                        return res.status(500).json({ success: false, message: "Password changed; sign in again to continue." });
                      }
                      setStaffSessionUser(req, updatedStaff);
                      req.session.save((saveErr) => {
                        if (saveErr) {
                          console.error("Updated staff session save failed:", saveErr);
                          return res.status(500).json({ success: false, message: "Password changed; sign in again to continue." });
                        }
                        res.json({ success: true, message: "Your password has been changed." });
                      });
                    }
                  );
                }
              );
            }
          );
        } catch (err) {
          console.error("Own password verification failed:", err);
          res.status(500).json({ success: false, message: "The password could not be verified securely." });
        }
      }
    );
  });

  // Add this so the Results link works!

}

module.exports = { registerAdminManagementRoutes };
