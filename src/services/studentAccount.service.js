import rawDb from "../config/db.js";
import { User } from "../models/mysql/index.js";

const emailConflict = (email, reason) => {
  const error = new Error(reason || `The email ${email} is already linked to another account. Use a different email or ask an administrator to review the existing account.`);
  error.statusCode = 409;
  error.code = "STUDENT_EMAIL_CONFLICT";
  return error;
};

async function findUserByEmail(email) {
  const [rows] = await rawDb.query(
    "SELECT id, name, email, role, password_hash, is_active, is_deleted FROM users WHERE email = ? LIMIT 1",
    [String(email || "").trim().toLowerCase()],
  );
  return rows[0] || null;
}

export async function assertStudentEmailAvailable(email) {
  const existing = await findUserByEmail(email);
  if (!existing) return;
  if (existing.role !== "student") throw emailConflict(email);
  if (Number(existing.is_deleted) === 1) {
    throw emailConflict(email, "This email belongs to a deleted student account. Ask an administrator to review or restore that account before continuing.");
  }
}

export async function findOrCreateStudentAccount({ name, email }) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) throw new Error("A student email is required to create the student account.");
  let existing = await findUserByEmail(normalizedEmail);
  if (existing) {
    await assertStudentEmailAvailable(normalizedEmail);
    return { student: existing, created: false };
  }

  try {
    const student = await User.create({
      name,
      email: normalizedEmail,
      password_hash: "PENDING_SETUP",
      role: "student",
      is_active: false,
    });
    return { student, created: true };
  } catch (error) {
    // An account may be inserted between the lookup and INSERT. Re-read it
    // after a unique-key race and only reuse it if it is a live student.
    if (error.code !== "ER_DUP_ENTRY" && Number(error.errno) !== 1062) throw error;
    existing = await findUserByEmail(normalizedEmail);
    if (!existing) throw error;
    await assertStudentEmailAvailable(normalizedEmail);
    return { student: existing, created: false };
  }
}
