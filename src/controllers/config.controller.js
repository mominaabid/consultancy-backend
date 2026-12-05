// src/controllers/config.controller.js
import rawDb from "../config/db.js";

// Tenant-wide reference values (business_id NULL) remain available to every
// company. A business can add/maintain its own values without affecting peers.
const configScope = (req, alias = "") => {
    if (req.user?.businessId == null) {
        return { sql: "1 = 1", params: [] };
    }
    const prefix = alias ? `${alias}.` : "";
    return { sql: `(${prefix}business_id = ? OR ${prefix}business_id IS NULL)`, params: [Number(req.user.businessId)] };
};

const canManageConfig = (req, businessId) =>
    req.user?.role === "super_admin" ||
    (req.user?.role === "admin" && businessId != null && req.user?.businessId != null && Number(businessId) === Number(req.user.businessId));

// ✅ Get all configs (exclude soft deleted)
export async function getAllConfigs(req, res) {
    try {
        const scope = configScope(req, "cv");
        const [configs] = await rawDb.query(
            `SELECT cv.id, cv.name, cv.type, cv.is_active, cv.is_deleted, cv.sort_order, cv.business_id
             FROM config_values cv WHERE cv.is_deleted = 0 AND ${scope.sql}
             ORDER BY cv.type, (cv.business_id IS NULL), cv.sort_order, cv.name`, scope.params
        );
        
        // Group by type
        const grouped = {};
        configs.forEach(item => {
            if (!grouped[item.type]) {
                grouped[item.type] = [];
            }
            grouped[item.type].push(item);
        });
        
        res.json({
            success: true,
            data: grouped
        });
    } catch (error) {
        console.error("❌ Get configs error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch configs",
            error: error.message
        });
    }
}

// ✅ Get config by type (exclude soft deleted)
export async function getConfigByType(req, res) {
    try {
        const { type } = req.params;
        // Document checklists are business-owned. Do not merge shared or other
        // businesses' document types into student/staff upload selectors.
        const documentBusinessId = Number(req.user?.businessId ?? req.query.businessId);
        if (type === "document_type" && (!Number.isInteger(documentBusinessId) || documentBusinessId < 1)) {
            return res.json({ success: true, data: [] });
        }
        const scope = type === "document_type"
            ? { sql: "cv.business_id = ?", params: [documentBusinessId] }
            : configScope(req, "cv");
        const [configs] = await rawDb.query(
            `SELECT cv.id, cv.name, cv.type, cv.is_active, cv.is_deleted, cv.sort_order, cv.business_id
             FROM config_values cv WHERE cv.type = ? AND cv.is_deleted = 0 AND ${scope.sql}
             ORDER BY (cv.business_id IS NULL), cv.sort_order, cv.name`,
            [type, ...scope.params]
        );
        
        
        res.json({
            success: true,
            data: configs
        });
    } catch (error) {
        console.error("❌ Get config by type error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to fetch configs",
            error: error.message
        });
    }
}

// ✅ Create config
export async function createConfig(req, res) {
    try {
        const { name, type, is_active = 1, sort_order = 0 } = req.body;
        
        
        // Validate input
        if (!name || !name.trim()) {
            return res.status(400).json({
                success: false,
                message: "Config name is required"
            });
        }
        if (!type || !type.trim()) {
            return res.status(400).json({
                success: false,
                message: "Config type is required"
            });
        }
        
        const trimmedName = name.trim();
        const trimmedType = type.trim();
        if (!canManageConfig(req, req.user?.businessId ?? null)) {
            return res.status(403).json({ success: false, message: "Only an administrator can manage configuration values." });
        }
        const businessId = req.user?.businessId ?? null;
        
        // Check if config already exists with same name and type (excluding soft deleted)
        const [existingRows] = await rawDb.query(
            'SELECT id FROM config_values WHERE name = ? AND type = ? AND is_deleted = 0 AND business_id <=> ?',
            [trimmedName, trimmedType, businessId]
        );
        
        if (existingRows && existingRows.length > 0) {
            return res.status(400).json({
                success: false,
                message: `Config with name "${trimmedName}" and type "${trimmedType}" already exists`
            });
        }
        
        const result = await rawDb.query(
            'INSERT INTO config_values (name, type, is_active, is_deleted, sort_order, user_id, business_id) VALUES (?, ?, ?, 0, ?, ?, ?)',
            [trimmedName, trimmedType, is_active, sort_order, req.user.id, businessId]
        );
        
        // Get insert ID properly
        let insertId;
        if (Array.isArray(result) && result[0] && result[0].insertId) {
            insertId = result[0].insertId;
        } else if (result && result.insertId) {
            insertId = result.insertId;
        } else {
            const [lastInsert] = await rawDb.query('SELECT LAST_INSERT_ID() as id');
            insertId = lastInsert[0]?.id;
        }
        
        
        if (!insertId) {
            throw new Error("Failed to get inserted config ID");
        }
        
        const [newRows] = await rawDb.query(
            'SELECT id, name, type, is_active, is_deleted, sort_order FROM config_values WHERE id = ?',
            [insertId]
        );
        
        const newConfig = newRows[0];
        
        if (!newConfig) {
            throw new Error("Failed to retrieve newly created config");
        }
        
        
        res.status(201).json({
            success: true,
            message: "Config created successfully",
            data: newConfig
        });
    } catch (error) {
        console.error("❌ Create config error:", error);
        res.status(500).json({
            success: false,
            message: error.message || "Failed to create config",
            error: error.message
        });
    }
}

// ✅ Update config
export async function updateConfig(req, res) {
    try {
        const { id } = req.params;
        const { name, type, is_active, sort_order } = req.body;
        
        
        // Validate input
        if (!name || !name.trim()) {
            return res.status(400).json({
                success: false,
                message: "Config name is required"
            });
        }
        if (!type || !type.trim()) {
            return res.status(400).json({
                success: false,
                message: "Config type is required"
            });
        }
        
        const trimmedName = name.trim();
        const trimmedType = type.trim();
        
        // Check if config exists and not deleted
        const [existingRows] = await rawDb.query(
            'SELECT id, business_id FROM config_values WHERE id = ? AND is_deleted = 0',
            [id]
        );
        
        if (!existingRows || existingRows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Config not found"
            });
        }
        if (!canManageConfig(req, existingRows[0].business_id)) {
            return res.status(403).json({ success: false, message: "You cannot edit shared or another business's configuration." });
        }
        
        // Check if another config has the same name and type
        const [duplicateRows] = await rawDb.query(
            'SELECT id FROM config_values WHERE name = ? AND type = ? AND id != ? AND is_deleted = 0 AND business_id <=> ?',
            [trimmedName, trimmedType, id, existingRows[0].business_id]
        );
        
        if (duplicateRows && duplicateRows.length > 0) {
            return res.status(400).json({
                success: false,
                message: `Another config with name "${trimmedName}" and type "${trimmedType}" already exists`
            });
        }
        
        await rawDb.query(
            'UPDATE config_values SET name = ?, type = ?, is_active = ?, sort_order = ? WHERE id = ? AND business_id <=> ?',
            [trimmedName, trimmedType, is_active, sort_order, id, existingRows[0].business_id]
        );
        
        const [updatedRows] = await rawDb.query(
            'SELECT id, name, type, is_active, is_deleted, sort_order FROM config_values WHERE id = ?',
            [id]
        );
        
        res.json({
            success: true,
            message: "Config updated successfully",
            data: updatedRows[0]
        });
    } catch (error) {
        console.error("❌ Update config error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to update config",
            error: error.message
        });
    }
}

// ✅ Soft Delete config (sets is_deleted = 1)
export async function deleteConfig(req, res) {
    try {
        const { id } = req.params;
        
        
        // Check if config exists and not already deleted
        const [existingRows] = await rawDb.query(
            'SELECT id, is_deleted, business_id FROM config_values WHERE id = ? AND is_deleted = 0',
            [id]
        );
        
        if (!existingRows || existingRows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Config not found or already deleted"
            });
        }
        if (!canManageConfig(req, existingRows[0].business_id)) {
            return res.status(403).json({ success: false, message: "You cannot delete shared or another business's configuration." });
        }
        
        // ✅ SOFT DELETE - Set is_deleted = 1 and is_active = 0
        await rawDb.query(
            'UPDATE config_values SET is_deleted = 1, is_active = 0 WHERE id = ? AND business_id <=> ?',
            [id, existingRows[0].business_id]
        );
        
        res.json({
            success: true,
            message: "Config deleted successfully",
            data: { id, is_deleted: 1, is_active: 0 }
        });
    } catch (error) {
        console.error("❌ Delete config error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to delete config",
            error: error.message
        });
    }
}

// ✅ Restore soft deleted config
export async function restoreConfig(req, res) {
    try {
        const { id } = req.params;
        
        
        const [existingRows] = await rawDb.query(
            'SELECT id, business_id FROM config_values WHERE id = ? AND is_deleted = 1',
            [id]
        );
        
        if (!existingRows || existingRows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Deleted config not found"
            });
        }
        if (!canManageConfig(req, existingRows[0].business_id)) {
            return res.status(403).json({ success: false, message: "You cannot restore shared or another business's configuration." });
        }
        
        // ✅ RESTORE - Set is_deleted = 0 and is_active = 1
        await rawDb.query(
            'UPDATE config_values SET is_deleted = 0, is_active = 1 WHERE id = ? AND business_id <=> ?',
            [id, existingRows[0].business_id]
        );
        
        res.json({
            success: true,
            message: "Config restored successfully",
            data: { id, is_deleted: 0, is_active: 1 }
        });
    } catch (error) {
        console.error("❌ Restore config error:", error);
        res.status(500).json({
            success: false,
            message: "Failed to restore config",
            error: error.message
        });
    }
}
