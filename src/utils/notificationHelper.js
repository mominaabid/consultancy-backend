// src/utils/notificationHelper.js
import db from "../models/mysql/index.js";
import rawDb from "../config/db.js";

export async function storeNotification(userId, type, message, metadata = {}) {
    if (!userId) {
        throw new Error("User ID is required to store notification");
    }

    try {
        const [users] = await rawDb.query("SELECT business_id FROM users WHERE id = ? LIMIT 1", [userId]);
        const businessId = users?.[0]?.business_id ?? metadata.businessId ?? null;
        const notification = await db.Notification.create({
            user_id: userId,
            business_id: businessId,
            type,
            message,
            metadata: JSON.stringify(metadata),
            is_read: 0,
            created_at: new Date()
        });

        return notification;
    } catch (err) {
        console.error("Failed to store notification:", err);
        throw err;
    }
}
