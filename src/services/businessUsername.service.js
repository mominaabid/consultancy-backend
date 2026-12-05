import mysqlDb from "../config/db.js";

export function normalizeBusinessAbbreviation(value) {
  return String(value || "").trim().toUpperCase();
}

export function validateBusinessAbbreviation(value) {
  const abbreviation = normalizeBusinessAbbreviation(value);
  if (!/^[A-Z]{3,4}$/.test(abbreviation)) {
    const error = new Error("Business abbreviation must contain 3 or 4 letters (A-Z).");
    error.status = 400;
    error.code = "INVALID_BUSINESS_ABBREVIATION";
    throw error;
  }
  return abbreviation;
}

async function allocateBusinessUsername(connection, businessId) {
  if (!Number.isInteger(Number(businessId)) || Number(businessId) < 1) {
    const error = new Error("A valid business is required to generate a username.");
    error.status = 400;
    throw error;
  }
  const [businesses] = await connection.execute(
    "SELECT id, business_abbreviation, next_user_number FROM businesses WHERE id = ? FOR UPDATE",
    [Number(businessId)],
  );
  const business = businesses?.[0];
  if (!business) {
    const error = new Error("The assigned business does not exist.");
    error.status = 400;
    throw error;
  }
  const abbreviation = validateBusinessAbbreviation(business.business_abbreviation);
  const nextNumber = Math.max(1, Number(business.next_user_number) || 1);
  await connection.execute("UPDATE businesses SET next_user_number = ? WHERE id = ?", [nextNumber + 1, business.id]);
  return `${abbreviation}USER${nextNumber}`;
}

export async function moveUserToBusiness(connection, userId, businessId) {
  const username = await allocateBusinessUsername(connection, businessId);
  await connection.execute("UPDATE users SET business_id = ?, username = ? WHERE id = ?", [Number(businessId), username, Number(userId)]);
  return username;
}

// The caller owns the transaction. The locked business row serializes account
// allocation for this business; different businesses keep independent counters.
export async function insertUserWithUsername(connection, data) {
  const { username: _ignoredUsername, ...userData } = data || {};
  const businessId = userData.business_id == null ? null : Number(userData.business_id);
  let username = businessId == null ? null : await allocateBusinessUsername(connection, businessId);
  const keys = Object.keys(userData);
  if (!keys.length) throw new Error("User fields are required.");
  const values = keys.map((key) => userData[key]);
  const placeholders = keys.map(() => "?").join(", ");
  const [result] = await connection.execute(
    `INSERT INTO users (${keys.join(", ")}, username) VALUES (${placeholders}, ?)` ,
    [...values, username],
  );
  if (username == null) {
    // Global accounts (including Super Admin) remain unassigned to a business.
    // Their stable username is derived from the immutable tenant-local user ID.
    username = `GLOBALUSER${result.insertId}`;
    await connection.execute("UPDATE users SET username = ? WHERE id = ?", [username, result.insertId]);
  }
  return { id: result.insertId, ...userData, username };
}

export async function createUserWithUsername(data) {
  const connection = await mysqlDb.getConnection();
  try {
    await connection.beginTransaction();
    const user = await insertUserWithUsername(connection, data);
    await connection.commit();
    return user;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}
