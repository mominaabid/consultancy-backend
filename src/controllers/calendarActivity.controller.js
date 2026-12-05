import rawDb from "../config/db.js";

export async function listCalendarActivities(req, res) {
  try {
    const { month } = req.query;
    const monthStart = /^\d{4}-\d{2}$/.test(month || "") ? `${month}-01` : new Date().toISOString().slice(0, 7) + "-01";
    const isGlobalAdmin = req.user.role === "super_admin" && req.user.businessId == null;
    const isBusinessAdmin = req.user.role === "admin";
    const scope = isGlobalAdmin ? "" : " AND business_id = ?";
    const creatorScope = isGlobalAdmin || isBusinessAdmin ? "" : " AND created_by = ?";
    const params = [monthStart, monthStart, ...(isGlobalAdmin ? [] : [req.user.businessId]), ...(creatorScope ? [req.user.id] : [])];
    const [rows] = await rawDb.query(
      `SELECT id, title, description, DATE_FORMAT(activity_date, '%Y-%m-%d') AS activity_date, is_completed, lead_id, created_by, created_by_name
       FROM calendar_activities WHERE activity_date >= ? AND activity_date < DATE_ADD(?, INTERVAL 1 MONTH)${scope}${creatorScope}
       ORDER BY activity_date ASC, id DESC`,
      params,
    );
    res.json({ success: true, activities: rows });
  } catch (error) {
    console.error("Calendar activities list failed:", error);
    res.status(500).json({ success: false, message: "Could not load calendar activities." });
  }
}

export async function updateCalendarActivityCompletion(req, res) {
  try {
    const id = Number(req.params.id);
    const completed = req.body?.is_completed === true || req.body?.is_completed === 1;
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ success: false, message: "Invalid activity id." });
    }

    const isGlobalAdmin = req.user.role === "super_admin" && req.user.businessId == null;
    const isBusinessAdmin = req.user.role === "admin";
    const scope = isGlobalAdmin ? "" : " AND business_id = ?";
    const creatorScope = isGlobalAdmin || isBusinessAdmin ? "" : " AND created_by = ?";
    const params = [id, ...(isGlobalAdmin ? [] : [req.user.businessId]), ...(creatorScope ? [req.user.id] : [])];
    const [existing] = await rawDb.query(
      `SELECT id FROM calendar_activities WHERE id = ?${scope}${creatorScope} LIMIT 1`,
      params,
    );
    if (!existing.length) {
      return res.status(404).json({ success: false, message: "Activity not found." });
    }

    await rawDb.query(
      `UPDATE calendar_activities SET is_completed = ? WHERE id = ?${scope}${creatorScope}`,
      [completed ? 1 : 0, ...params],
    );
    const [rows] = await rawDb.query(
      `SELECT id, title, DATE_FORMAT(activity_date, '%Y-%m-%d') AS activity_date, is_completed FROM calendar_activities WHERE id = ?${scope}${creatorScope} LIMIT 1`,
      [id, ...(isGlobalAdmin ? [] : [req.user.businessId]), ...(creatorScope ? [req.user.id] : [])],
    );
    return res.json({ success: true, activity: rows[0] });
  } catch (error) {
    console.error("Calendar activity completion update failed:", error);
    return res.status(500).json({ success: false, message: "Could not update activity." });
  }
}
