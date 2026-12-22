const EVENT_TYPES = [
  "student_login",
  "student_reauthenticated",
  "paper_assigned",
  "attempt_started",
  "attempt_resumed",
  "answer_save",
  "connection_interrupted",
  "connection_reconnected",
  "exam_expired",
  "manual_submission",
  "automatic_submission",
  "admin_attempt_reset",
  "admin_incident_report",
  "server_restart_recovery",
];
const { formatNigeriaTimestamp } = require("../lib/audit-time");

function registerAdminAuditRoutes({ app, requireSuperadmin, allDb, runDb, now = () => new Date() }) {
  app.get("/admin/audit", requireSuperadmin, (req, res) => {
    return res.render("admin_audit", { user: req.session.teacher });
  });

  app.get("/admin/api/audit-events", requireSuperadmin, async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 50));
    const offset = (page - 1) * limit;
    const eventType = String(req.query.eventType || "").trim();
    const search = String(req.query.search || "").trim().slice(0, 100);
    if (eventType && !EVENT_TYPES.includes(eventType)) {
      return res.status(400).json({ success: false, message: "Choose a valid audit event type." });
    }

    const conditions = [];
    const params = [];
    if (eventType) {
      conditions.push("e.event_type = ?");
      params.push(eventType);
    }
    if (search) {
      const pattern = `%${search.replace(/[\\%_]/g, "\\$&")}%`;
      conditions.push(`(
        e.admission_no LIKE ? ESCAPE '\\'
        OR e.class LIKE ? ESCAPE '\\'
        OR e.subject LIKE ? ESCAPE '\\'
        OR e.paper_id LIKE ? ESCAPE '\\'
        OR e.details LIKE ? ESCAPE '\\'
        OR e.actor_name LIKE ? ESCAPE '\\'
        OR s.surname LIKE ? ESCAPE '\\'
      )`);
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

    try {
      const totalRow = await allDb(
        `SELECT COUNT(*) AS total
         FROM exam_attempt_events AS e
         LEFT JOIN students AS s ON s.admission_no = e.admission_no
         ${where}`,
        params
      );
      const events = await allDb(
        `SELECT e.id, e.admission_no AS admissionNo, s.surname,
                e.class AS className, e.subject, e.paper_id AS paperId,
                e.event_type AS eventType, e.details, e.created_at AS createdAt,
                e.actor_role AS actorRole, e.actor_name AS actorName
         FROM exam_attempt_events AS e
         LEFT JOIN students AS s ON s.admission_no = e.admission_no
         ${where}
         ORDER BY e.created_at DESC, e.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      return res.json({
        success: true,
        events: events.map((event) => ({
          ...event,
          displayTime: formatNigeriaTimestamp(event.createdAt),
        })),
        page,
        limit,
        total: totalRow[0]?.total || 0,
        timeZone: "Africa/Lagos",
      });
    } catch (error) {
      console.error("Examination audit trail load failed:", error);
      return res.status(500).json({
        success: false,
        message: "The audit trail could not be loaded.",
      });
    }
  });

  app.post("/admin/api/audit-incidents", requireSuperadmin, async (req, res) => {
    const details = String(req.body?.details || "").trim();
    if (details.length < 10 || details.length > 1000) {
      return res.status(400).json({
        success: false,
        message: "Enter an incident report between 10 and 1000 characters.",
      });
    }
    const admissionNo = String(req.body?.admissionNo || "").trim().slice(0, 80) || null;
    const studentClass = String(req.body?.className || "").trim().slice(0, 20) || null;
    const subject = String(req.body?.subject || "").trim().slice(0, 100) || null;
    const paperId = String(req.body?.paperId || "").trim().slice(0, 100) || null;
    const actor = req.session.teacher;
    try {
      await runDb(
        `INSERT INTO exam_attempt_events
         (admission_no, class, subject, paper_id, event_type, details, created_at,
          actor_role, actor_id, actor_name)
         VALUES (?, ?, ?, ?, 'admin_incident_report', ?, ?, ?, ?, ?)`,
        [
          admissionNo,
          studentClass,
          subject,
          paperId,
          details,
          now().toISOString(),
          actor.role,
          actor.id,
          actor.full_name || actor.surname || "Superadmin",
        ]
      );
      return res.status(201).json({ success: true, message: "Incident report recorded." });
    } catch (error) {
      console.error("Examination incident report could not be recorded:", error);
      return res.status(500).json({
        success: false,
        message: "The incident report could not be saved.",
      });
    }
  });
}

module.exports = { EVENT_TYPES, registerAdminAuditRoutes };
