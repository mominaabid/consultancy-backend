import { listActiveTenants, getTenantPool, closeTenantPools } from './src/config/tenantDatabase.js';
try {
  const tenants = await listActiveTenants();
  for (const tenant of tenants) {
    const pool = await getTenantPool(tenant);
    const [rows] = await pool.query('SHOW COLUMNS FROM lead_educations LIKE ?', ['completion_month']);
    if (!rows.length) await pool.query('ALTER TABLE lead_educations ADD COLUMN completion_month TINYINT UNSIGNED NULL AFTER year_awarded');
    const [verify] = await pool.query('SHOW COLUMNS FROM lead_educations LIKE ?', ['completion_month']);
    console.log(`tenant ${tenant.id}: ${verify.length ? 'ready' : 'missing'}`);
  }
} finally { await closeTenantPools(); }
