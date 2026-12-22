function createStaffAuthMiddleware({
  db,
  superadminSessionMaxAge,
  staffIdleTimeout,
  clock = Date.now,
  logger = console,
}) {
  function setStaffSessionUser(req, staff) {
    const now = clock();
    if (!req.session.staffAuthenticatedAt) {
      req.session.staffAuthenticatedAt = now;
      req.session.staffLastActivityAt = now;
    }
    if (staff.role === "superadmin") {
      if (req.session.cookie.maxAge !== superadminSessionMaxAge) {
        req.session.cookie.maxAge = superadminSessionMaxAge;
      }
    }
    req.session.teacher = {
      id: staff.id,
      staffId: staff.staffId,
      username: staff.username,
      full_name: staff.full_name,
      surname: staff.surname,
      role: staff.role,
      auth_version: staff.auth_version,
    };
  }

  function checkStaffAccess(req, res, next, options = {}) {
    if (!req.session.teacher) {
      if (options.page) return res.redirect("/teacher");
      return res.sendStatus(401);
    }

    const now = clock();
    const authenticatedAt = Number(req.session.staffAuthenticatedAt);
    const lastActivityAt = Number(req.session.staffLastActivityAt);
    if (
      !Number.isFinite(authenticatedAt) ||
      !Number.isFinite(lastActivityAt) ||
      now - authenticatedAt >= superadminSessionMaxAge ||
      now - lastActivityAt >= staffIdleTimeout
    ) {
      return req.session.destroy((error) => {
        if (error) logger.error("Expired staff session could not be destroyed:", error);
        if (options.page) return res.redirect("/teacher");
        return res.sendStatus(401);
      });
    }

    db.get(
      `SELECT id, staffId, username, full_name, surname, role, is_active, auth_version
       FROM staff WHERE id = ?`,
      [req.session.teacher.id],
      (error, staff) => {
        if (error) {
          logger.error("Staff authorization lookup failed:", error);
          return res.status(500).send("Unable to verify staff account.");
        }

        if (
          !staff ||
          staff.is_active !== 1 ||
          staff.auth_version !== req.session.teacher.auth_version
        ) {
          return req.session.destroy(() => {
            if (options.page) return res.redirect("/teacher");
            res.sendStatus(401);
          });
        }

        if (options.superadmin && staff.role !== "superadmin") {
          if (options.page) return res.redirect("/setter");
          return res.sendStatus(403);
        }

        req.session.staffLastActivityAt = now;
        setStaffSessionUser(req, staff);
        next();
      }
    );
  }

  return {
    setStaffSessionUser,
    requireStaff(req, res, next) {
      checkStaffAccess(req, res, next);
    },
    requireStaffPage(req, res, next) {
      checkStaffAccess(req, res, next, { page: true });
    },
    requireSuperadmin(req, res, next) {
      checkStaffAccess(req, res, next, { superadmin: true });
    },
    requireSuperadminPage(req, res, next) {
      checkStaffAccess(req, res, next, { superadmin: true, page: true });
    },
  };
}

module.exports = { createStaffAuthMiddleware };
