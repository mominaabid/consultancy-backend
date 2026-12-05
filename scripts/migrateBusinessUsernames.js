import { getTenantPool, listActiveTenants, closeTenantPools } from "../src/config/tenantDatabase.js";
import masterDb from "../src/config/masterDb.js";

const apply = process.argv.includes("--apply");
const abbreviationPattern = /^[A-Z]{3,4}$/;

async function migrateTenant(tenant) {
  const pool = await getTenantPool(tenant);
  const [tables] = await pool.execute(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name IN ('businesses','users')`,
  );
  const tableNames = new Set(tables.map((table) => String(table.table_name ?? table.TABLE_NAME).toLowerCase()));
  const missingTables = ["businesses", "users"].filter((table) => !tableNames.has(table));
  if (missingTables.length) throw new Error(`Initialize this tenant first; missing table(s): ${missingTables.join(", ")}.`);
  const [columns] = await pool.execute(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = DATABASE() AND ((table_name='businesses' AND column_name IN ('business_abbreviation','next_user_number'))
       OR (table_name='users' AND column_name='username'))`,
  );
  const present = new Set(columns.map((column) => `${String(column.table_name ?? column.TABLE_NAME).toLowerCase()}.${String(column.column_name ?? column.COLUMN_NAME).toLowerCase()}`));
  for (const required of ["businesses.business_abbreviation", "businesses.next_user_number", "users.username"]) {
    if (!present.has(required)) throw new Error(`Run the tenant schema migration first; missing ${required}.`);
  }

  const [businesses] = await pool.execute("SELECT id, business_name, business_abbreviation, next_user_number FROM businesses ORDER BY id");
  const invalid = businesses.filter((business) => !abbreviationPattern.test(String(business.business_abbreviation || "").trim().toUpperCase()));
  const abbreviationOwners = new Map();
  for (const business of businesses) {
    const abbreviation = String(business.business_abbreviation || "").trim().toUpperCase();
    if (!abbreviationPattern.test(abbreviation)) continue;
    const owners = abbreviationOwners.get(abbreviation) || [];
    owners.push(business.id);
    abbreviationOwners.set(abbreviation, owners);
  }
  const duplicates = [...abbreviationOwners.entries()].filter(([, owners]) => owners.length > 1);
  if (invalid.length || duplicates.length) {
    throw new Error(`Resolve business abbreviations first. Invalid: ${invalid.map((row) => `${row.id}:${row.business_name}`).join(", ") || "none"}; duplicates: ${duplicates.map(([abbr, ids]) => `${abbr} (${ids.join(",")})`).join(", ") || "none"}.`);
  }

  const [users] = await pool.execute("SELECT id, role, business_id, username FROM users ORDER BY id");
  const usernameOwners = new Map();
  for (const user of users) {
    const username = String(user.username || "").trim();
    if (!username) continue;
    const key = username.toLowerCase();
    if (usernameOwners.has(key)) throw new Error(`Existing usernames collide: user IDs ${usernameOwners.get(key)} and ${user.id}.`);
    usernameOwners.set(key, user.id);
  }

  const byBusiness = new Map(businesses.map((business) => [Number(business.id), business]));
  const updates = [];
  const counterUpdates = [];
  for (const business of businesses) {
    const abbreviation = String(business.business_abbreviation).trim().toUpperCase();
    const assigned = users.filter((user) => Number(user.business_id) === Number(business.id));
    const suffixPattern = new RegExp(`^${abbreviation}USER([0-9]+)$`, "i");
    const largestUsed = assigned.reduce((max, user) => {
      const match = String(user.username || "").match(suffixPattern);
      return match ? Math.max(max, Number(match[1]) || 0) : max;
    }, 0);
    let next = Math.max(1, Number(business.next_user_number) || 1, largestUsed + 1);
    for (const user of assigned) {
      if (String(user.username || "").trim()) continue;
      let username;
      do { username = `${abbreviation}USER${next++}`; } while (usernameOwners.has(username.toLowerCase()));
      usernameOwners.set(username.toLowerCase(), user.id);
      updates.push({ id: user.id, username });
    }
    counterUpdates.push({ id: business.id, next: Math.max(next, largestUsed + 1, Number(business.next_user_number) || 1) });
  }

  const unresolvedBusinessUsers = [];
  for (const user of users) {
    if (user.business_id != null || String(user.username || "").trim()) continue;
    if (byBusiness.has(Number(user.business_id))) continue;
    const username = `GLOBALUSER${user.id}`;
    if (usernameOwners.has(username.toLowerCase())) throw new Error(`Cannot assign ${username}; it is already in use.`);
    usernameOwners.set(username.toLowerCase(), user.id);
    // Keep Super Admin globally unassigned. Other unassigned legacy records
    // are reported for manual review and are not silently attached to a business.
    if (user.role === "super_admin") updates.push({ id: user.id, username });
    else unresolvedBusinessUsers.push({ id: user.id, role: user.role });
  }

  if (apply) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      // Check collisions again while holding row locks before applying the plan.
      await connection.query("SELECT id FROM businesses ORDER BY id FOR UPDATE");
      for (const update of updates) {
        await connection.execute("UPDATE users SET username = ? WHERE id = ? AND (username IS NULL OR TRIM(username) = '')", [update.username, update.id]);
      }
      for (const update of counterUpdates) {
        await connection.execute("UPDATE businesses SET next_user_number = GREATEST(next_user_number, ?) WHERE id = ?", [update.next, update.id]);
      }
      await connection.commit();
    } catch (error) {
      await connection.rollback().catch(() => {});
      throw error;
    } finally { connection.release(); }
    await pool.execute("ALTER TABLE businesses MODIFY COLUMN business_abbreviation VARCHAR(4) NOT NULL");
  }
  return { businesses: businesses.length, generatedUsernames: updates.length, unresolvedBusinessUsers };
}

try {
  const tenants = await listActiveTenants();
  if (!tenants.length) throw new Error("No active tenant databases were found in masterdb.");
  console.log(`Business username migration ${apply ? "APPLY" : "DRY RUN"}; ${tenants.length} active tenant(s).`);
  let failures = 0;
  for (const tenant of tenants) {
    try {
      const summary = await migrateTenant(tenant);
      console.log(`${tenant.code}: businesses=${summary.businesses}, usernames=${summary.generatedUsernames}, unassigned-for-review=${summary.unresolvedBusinessUsers.length}`);
      for (const row of summary.unresolvedBusinessUsers) console.log(`  Review user ${row.id} (${row.role}): no business assigned; username left blank.`);
    } catch (error) {
      failures += 1;
      console.error(`${tenant.code}: skipped — ${error.message}`);
    }
  }
  if (failures) process.exitCode = 1;
} catch (error) {
  console.error(`Migration stopped: ${error.message}`);
  process.exitCode = 1;
} finally {
  await closeTenantPools();
  await masterDb.end().catch(() => {});
}
