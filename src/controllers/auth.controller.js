// src/controllers/auth.controller.js
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { createHmac } from "node:crypto";
import db from "../models/mysql/index.js";
import { sendPasswordResetEmail } from "../services/email.service.js";

const TOKEN_EXPIRY = "2h";

const passwordResetSecret = (user) => createHmac("sha256", process.env.JWT_SECRET)
    .update(`${user.id}:${user.password_hash}:password-reset`)
    .digest("hex");

export async function requestPasswordReset(req, res) {
    const genericMessage = "If an account exists for that email, a password reset link will be sent shortly.";
    try {
        const email = String(req.body?.email || "").trim().toLowerCase();
        if (!/^\S+@\S+\.\S+$/.test(email)) {
            return res.status(400).json({ success: false, message: "Enter a valid email address." });
        }

        const user = await db.User.findOne({ where: { email } });
        if (user && user.password_hash && user.password_hash !== "PENDING_SETUP") {
            const token = jwt.sign(
                { id: user.id, email: user.email, purpose: "password_reset" },
                passwordResetSecret(user),
                { expiresIn: "20m" }
            );
            const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:5173").replace(/\/$/, "");
            await sendPasswordResetEmail({ name: user.name, email: user.email, resetLink: `${frontendUrl}/reset-password?token=${encodeURIComponent(token)}` });
        }

        return res.json({ success: true, message: genericMessage });
    } catch (error) {
        console.error("Password reset request failed:", error);
        // Keep the response generic so the endpoint does not reveal registered addresses.
        return res.json({ success: true, message: genericMessage });
    }
}

export async function verifyPasswordResetToken(req, res) {
    try {
        const { token } = req.query;
        if (!token) return res.status(400).json({ success: false, valid: false, message: "Reset link is missing." });
        const decoded = jwt.decode(token);
        if (!decoded?.id || decoded.purpose !== "password_reset") throw new Error("Invalid reset token");
        const user = await db.User.findByPk(decoded.id);
        if (!user || user.email !== decoded.email || !user.password_hash || user.password_hash === "PENDING_SETUP") throw new Error("Invalid reset token");
        jwt.verify(token, passwordResetSecret(user));
        return res.json({ success: true, valid: true, user: { name: user.name, email: user.email } });
    } catch {
        return res.status(400).json({ success: false, valid: false, message: "This password reset link is invalid, expired, or already used." });
    }
}

export async function resetPassword(req, res) {
    try {
        const { token, password } = req.body || {};
        if (!token || !password) return res.status(400).json({ success: false, message: "Reset link and new password are required." });
        if (typeof password !== "string" || password.length < 6) return res.status(400).json({ success: false, message: "Password must be at least 6 characters." });

        const decoded = jwt.decode(token);
        if (!decoded?.id || decoded.purpose !== "password_reset") throw new Error("Invalid reset token");
        const user = await db.User.findByPk(decoded.id);
        if (!user || user.email !== decoded.email || !user.password_hash || user.password_hash === "PENDING_SETUP") throw new Error("Invalid reset token");
        jwt.verify(token, passwordResetSecret(user));

        const passwordHash = await bcrypt.hash(password, 10);
        // Including the previous password hash makes token consumption atomic and one-time.
        const updated = await db.User.update(
            { password_hash: passwordHash },
            { where: { id: user.id, email: user.email, password_hash: user.password_hash } }
        );
        if (!updated) throw new Error("Reset link was already used");
        return res.json({ success: true, message: "Password reset successfully. You can now sign in." });
    } catch (error) {
        const message = error?.name === "TokenExpiredError"
            ? "This password reset link has expired. Request a new one."
            : "This password reset link is invalid, expired, or already used.";
        return res.status(400).json({ success: false, message });
    }
}

const generateToken = (user) => {
    return jwt.sign(
        { 
            id: user.id, 
            email: user.email, 
            role: user.role,
            name: user.name
        },
        process.env.JWT_SECRET,
        { expiresIn: TOKEN_EXPIRY }
    );
};

export async function login(req, res) {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: "Email and password are required."
            });
        }

        const user = await db.User.findOne({
            where: { email }
        });

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Invalid credentials"
            });
        }

        if (user.is_active === 0) {
            return res.status(401).json({
                success: false,
                message: "Account is deactivated."
            });
        }

        const isMatch = await bcrypt.compare(password, user.password_hash);
        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: "Invalid credentials"
            });
        }

        const token = generateToken(user);
        delete user.password_hash;

        res.json({
            success: true,
            data: {
                token,
                user: {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    is_active: user.is_active
                }
            }
        });

    } catch (error) {
        console.error("Login error:", error);
        res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message
        });
    }
}

export async function getMe(req, res) {
    try {
        const userId = req.user.id;
        
        const user = await db.User.findByPk(userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found"
            });
        }

        res.json({
            success: true,
            data: user
        });

    } catch (error) {
        console.error("GetMe error:", error);
        res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message
        });
    }
}

export async function counsellorLogin(req, res) {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: "Email and password are required."
            });
        }

        const user = await db.User.findOne({
            where: { email, role: 'counsellor' }
        });

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Counsellor not found"
            });
        }

        if (user.is_active === 0) {
            return res.status(401).json({
                success: false,
                message: "Account is inactive."
            });
        }

        const isMatch = await bcrypt.compare(password, user.password_hash);
        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: "Invalid credentials"
            });
        }

        const token = generateToken(user);
        delete user.password_hash;

        res.json({
            success: true,
            data: {
                token,
                user: {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    is_active: user.is_active
                }
            }
        });

    } catch (error) {
        console.error("Counsellor login error:", error);
        res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message
        });
    }
}

export async function changePassword(req, res) {
    try {
        const { oldPassword, newPassword } = req.body;
        const userId = req.user.id;

        if (!oldPassword || !newPassword) {
            return res.status(400).json({
                success: false,
                message: "Old password and new password are required."
            });
        }

        if (newPassword.length < 6) {
            return res.status(400).json({
                success: false,
                message: "New password must be at least 6 characters."
            });
        }

        const user = await db.User.findByPk(userId);
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found."
            });
        }

        const isMatch = await bcrypt.compare(oldPassword, user.password_hash);
        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: "Old password is incorrect."
            });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        await db.User.update(
            { password_hash: hashedPassword },
            { where: { id: userId } }
        );

        return res.status(200).json({
            success: true,
            message: "Password changed successfully."
        });

    } catch (error) {
        console.error("Change password error:", error);
        return res.status(500).json({
            success: false,
            message: "An internal error occurred."
        });
    }
}

// Setup token functions (simplified)
export async function verifySetupToken(req, res) {
    try {
        const { token } = req.query;
        if (!token) {
            return res.status(400).json({
                success: false,
                message: "Token is required"
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded.role !== "student" || decoded.purpose !== "setup") {
            return res.status(400).json({
                success: false,
                valid: false,
                message: "Invalid setup link"
            });
        }

        const user = await db.User.findByPk(decoded.id);

        // Student setup links are single-use. The sentinel is replaced with
        // the password hash on first use, so old links stop validating.
        if (!user || user.role !== "student" || user.password_hash !== "PENDING_SETUP" || Number(user.is_active) !== 0) {
            return res.status(404).json({
                success: false,
                valid: false,
                message: "This setup link has already been used or is invalid."
            });
        }

        res.json({
            success: true,
            // SetupPassword reads `valid` and `user` from the response root.
            // Keep this shape consistent with the counsellor and officer
            // verification endpoints so a valid student token is accepted.
            valid: true,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role
            }
        });

    } catch (error) {
        res.status(400).json({
            success: false,
            message: "Invalid or expired token"
        });
    }
}

export async function setupPassword(req, res) {
    try {
        const { token, password } = req.body;

        if (!token || !password) {
            return res.status(400).json({
                success: false,
                message: "Token and password are required."
            });
        }

        if (password.length < 6) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 6 characters."
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded.role !== "student" || decoded.purpose !== "setup") {
            return res.status(400).json({
                success: false,
                message: "Invalid setup link"
            });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        // Conditional update makes consumption atomic: concurrent requests
        // using the same link can only set the password once.
        const updated = await db.User.update(
            { password_hash: hashedPassword, is_active: 1 },
            { where: { id: decoded.id, role: "student", password_hash: "PENDING_SETUP", is_active: 0 } }
        );

        if (updated === 0) {
            return res.status(400).json({
                success: false,
                message: "This setup link has already been used or is invalid."
            });
        }

        res.json({
            success: true,
            message: "Password set successfully."
        });

    } catch (error) {
        res.status(400).json({
            success: false,
            message: "Invalid or expired token"
        });
    }
}

// src/controllers/auth.controller.js

export async function verifyCounsellorSetupToken(req, res) {
    try {
        const { token } = req.query;
        
        if (!token) {
            return res.status(400).json({
                success: false,
                message: "Token is required"
            });
        }

        // ✅ Verify JWT token
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        // ✅ Find user
        const user = await db.User.findOne({
            where: { 
                id: decoded.id, 
                role: 'counsellor',
                is_deleted: 0
            }
        });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found. Please contact admin."
            });
        }

        // ✅ Return user data (without sensitive info)
        res.json({
            success: true,
            valid: true,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role
            }
        });

    } catch (error) {
        console.error("❌ Verify counsellor token error:", error);
        
        if (error.name === 'TokenExpiredError') {
            return res.status(400).json({
                success: false,
                valid: false,
                message: "Link has expired. Please contact admin for a new link."
            });
        }
        
        if (error.name === 'JsonWebTokenError') {
            return res.status(400).json({
                success: false,
                valid: false,
                message: "Invalid link. Please contact admin."
            });
        }
        
        res.status(400).json({
            success: false,
            valid: false,
            message: "Invalid or expired token"
        });
    }
}
// src/controllers/auth.controller.js

// src/controllers/auth.controller.js

export async function setupCounsellorPassword(req, res) {
    try {
        const { token, password } = req.body;

        if (!token || !password) {
            return res.status(400).json({
                success: false,
                message: "Token and password are required."
            });
        }

        if (password.length < 6) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 6 characters."
            });
        }

        // ✅ Verify JWT token
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        // ✅ Find user
        const user = await db.User.findOne({
            where: { 
                id: decoded.id, 
                role: 'counsellor',
                is_deleted: 0
            }
        });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found. Please contact admin."
            });
        }

        // ✅ Hash and set password
        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        await db.User.update(
            { 
                password_hash: hashedPassword, 
                is_active: 1 
            },
            { where: { id: decoded.id, role: 'counsellor' } }
        );

        res.json({
            success: true,
            message: "Counsellor password set successfully. You can now login."
        });

    } catch (error) {
        console.error("❌ Setup counsellor password error:", error);
        
        if (error.name === 'TokenExpiredError') {
            return res.status(400).json({
                success: false,
                message: "Link has expired. Please contact admin for a new link."
            });
        }
        
        if (error.name === 'JsonWebTokenError') {
            return res.status(400).json({
                success: false,
                message: "Invalid link. Please contact admin."
            });
        }
        
        res.status(400).json({
            success: false,
            message: "Invalid or expired token"
        });
    }
}
export async function processingOfficerLogin(req, res) {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: "Email and password are required."
            });
        }

        const user = await db.User.findOne({
            where: { email, role: 'processing_officer' }
        });

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Processing officer not found"
            });
        }

        if (user.is_active === 0) {
            return res.status(401).json({
                success: false,
                message: "Account is inactive."
            });
        }

        const isMatch = await bcrypt.compare(password, user.password_hash);
        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: "Invalid credentials"
            });
        }

        const token = generateToken(user);
        delete user.password_hash;

        res.json({
            success: true,
            data: {
                token,
                user: {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    is_active: user.is_active
                }
            }
        });

    } catch (error) {
        console.error("Processing officer login error:", error);
        res.status(500).json({
            success: false,
            message: "Server error",
            error: error.message
        });
    }
}

export async function verifyProcessingOfficerSetupToken(req, res) {
    try {
        const { token } = req.query;

        if (!token) {
            return res.status(400).json({
                success: false,
                message: "Token is required"
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        const user = await db.User.findOne({
            where: {
                id: decoded.id,
                role: 'processing_officer',
                is_deleted: 0
            }
        });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found. Please contact admin."
            });
        }

        res.json({
            success: true,
            valid: true,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role
            }
        });

    } catch (error) {
        console.error("Verify processing officer token error:", error);

        if (error.name === 'TokenExpiredError') {
            return res.status(400).json({
                success: false,
                valid: false,
                message: "Link has expired. Please contact admin for a new link."
            });
        }

        if (error.name === 'JsonWebTokenError') {
            return res.status(400).json({
                success: false,
                valid: false,
                message: "Invalid link. Please contact admin."
            });
        }

        res.status(400).json({
            success: false,
            valid: false,
            message: "Invalid or expired token"
        });
    }
}

export async function setupProcessingOfficerPassword(req, res) {
    try {
        const { token, password } = req.body;

        if (!token || !password) {
            return res.status(400).json({
                success: false,
                message: "Token and password are required."
            });
        }

        if (password.length < 6) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 6 characters."
            });
        }

        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        const user = await db.User.findOne({
            where: {
                id: decoded.id,
                role: 'processing_officer',
                is_deleted: 0
            }
        });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found. Please contact admin."
            });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        await db.User.update(
            {
                password_hash: hashedPassword,
                is_active: 1
            },
            { where: { id: decoded.id, role: 'processing_officer' } }
        );

        res.json({
            success: true,
            message: "Processing officer password set successfully. You can now login."
        });

    } catch (error) {
        console.error("Setup processing officer password error:", error);

        if (error.name === 'TokenExpiredError') {
            return res.status(400).json({
                success: false,
                message: "Link has expired. Please contact admin for a new link."
            });
        }

        if (error.name === 'JsonWebTokenError') {
            return res.status(400).json({
                success: false,
                message: "Invalid link. Please contact admin."
            });
        }

        res.status(400).json({
            success: false,
            message: "Invalid or expired token"
        });
    }
}
