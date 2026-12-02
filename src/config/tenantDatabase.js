import mysql from "mysql2/promise";
import { createDecipheriv } from "node:crypto";
import masterDb from "./masterDb.js";

const MAX_POOLS = Math.max(1, Number(process.env.TENANT_POOL_MAX || 50));
const IDLE_TTL_MS = Math.max(60_000, Number(process.env.TENANT_POOL_IDLE_TTL_MS || 15 * 60_000));
const pools = new Map();
const pendingPools = new Map();

function decryptPassword(value) {
  if (!value) return "";
  // Accept plain values for deployments that manage their master DB with
  // suitable access controls. Encrypted values remain supported for existing
  // rows and deployments that prefer encryption at rest.
  if (!String(value).startsWith("enc:v1:")) return String(value);
  const key = Buffer.from(process.env.TENANT_DB_ENCRYPTION_KEY || "", "base64");
  if (key.length !== 32) throw new Error("Tenant database encryption is not configured");
  const [, , ivHex, tagHex, ciphertextHex] = String(value).split(":");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertextHex, "hex")), decipher.final()]).toString("utf8");
}

function isIdle(pool) {
  return !pool?._allConnections || pool._allConnections.length === pool._freeConnections.length;
}

async function evictPoolIfNeeded() {
  if (pools.size + pendingPools.size < MAX_POOLS) return;
  const candidates = [...pools.entries()].filter(([, item]) => isIdle(item.pool)).sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
  const candidate = candidates[0];
  if (!candidate) throw new Error("Tenant connection capacity is temporarily full");
  pools.delete(candidate[0]);
  await candidate[1].pool.end().catch(() => {});
}

export async function findTenantByCode(code) {
  const normalized = String(code || "").trim();
  if (!normalized) return null;
  const [rows] = await masterDb.execute(
    "SELECT id, name, code, db_host, db_port, db_name, db_username, db_password, is_active FROM companies WHERE code = ? LIMIT 1",
    [normalized],
  );
  return rows[0] || null;
}

export async function findActiveTenantById(id) {
  const [rows] = await masterDb.execute(
    "SELECT id, name, code, db_host, db_port, db_name, db_username, db_password, is_active FROM companies WHERE id = ? LIMIT 1",
    [id],
  );
  return rows[0] || null;
}

export async function listActiveTenants() {
  const [rows] = await masterDb.execute(
    "SELECT id, name, code, db_host, db_port, db_name, db_username, db_password, is_active FROM companies WHERE is_active = 1 ORDER BY id",
  );
  return rows;
}

export async function getTenantPool(tenant) {
  if (!tenant || !tenant.id || Number(tenant.is_active) !== 1) throw new Error("Tenant is unavailable");
  const key = String(tenant.id);
  let entry = pools.get(key);
  if (entry) {
    entry.lastUsedAt = Date.now();
    return entry.pool;
  }
  if (pendingPools.has(key)) return pendingPools.get(key);
  const { db_host: host, db_name: database, db_username: user, db_port: rawPort } = tenant;
  if (!host || !database || !user) throw new Error("Tenant database configuration is incomplete");
  const creation = (async () => {
    await evictPoolIfNeeded();
    const pool = mysql.createPool({
      host,
      port: Number(rawPort) || 3306,
      database,
      user,
      password: decryptPassword(tenant.db_password),
      waitForConnections: true,
      connectionLimit: Math.max(1, Number(process.env.TENANT_DB_CONNECTION_LIMIT || 8)),
      queueLimit: Number(process.env.TENANT_DB_QUEUE_LIMIT || 50),
      charset: "utf8mb4",
      enableKeepAlive: true,
      keepAliveInitialDelay: 0,
    });
    try {
      await pool.query("SELECT 1");
    } catch (error) {
      await pool.end().catch(() => {});
      throw error;
    }
    entry = { pool, lastUsedAt: Date.now() };
    pools.set(key, entry);
    return pool;
  })();
  pendingPools.set(key, creation);
  try { return await creation; }
  finally { pendingPools.delete(key); }
}

export async function closeIdleTenantPools() {
  const cutoff = Date.now() - IDLE_TTL_MS;
  for (const [id, entry] of pools) {
    if (entry.lastUsedAt < cutoff && isIdle(entry.pool)) {
      pools.delete(id);
      await entry.pool.end().catch(() => {});
    }
  }
}

export const tenantPoolCount = () => pools.size;
export async function closeTenantPools() {
  const current = [...pools.values()];
  pools.clear();
  await Promise.all(current.map(({ pool }) => pool.end().catch(() => {})));
}

const cleanupTimer = setInterval(() => { closeIdleTenantPools().catch(() => {}); }, Math.min(IDLE_TTL_MS, 60_000));
cleanupTimer.unref?.();

