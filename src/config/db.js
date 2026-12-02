import { getTenantContext } from "./tenantContext.js";
import masterDb from "./masterDb.js";

function currentPool() {
  const context = getTenantContext();
  if (!context?.db) throw new Error("Tenant database context is required for this operation");
  return context.db;
}

// Existing controllers and model helpers import this object. Routing their
// calls through AsyncLocalStorage keeps the established query code intact
// while ensuring every request uses the verified tenant's pool.
const db = {
  query: (...args) => currentPool().query(...args),
  execute: (...args) => currentPool().execute(...args),
  getConnection: (...args) => currentPool().getConnection(...args),
  get tenantContext() { return getTenantContext(); },
  // Exposed only for startup health checks; business queries cannot use this.
  master: masterDb,
};

export default db;
