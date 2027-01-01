import { listActiveTenants, getTenantPool, closeTenantPools } from './src/config/tenantDatabase.js';
try {
  const tenants = await listActiveTenants();
  for (const tenant of tenants) {
    const pool = await getTenantPool(tenant);
    const [columns] = await pool.query('SHOW COLUMNS FROM lead_educations');
    console.log(`tenant ${tenant.id}: ${columns.map((column) => column.Field).join(', ')}`);
  }
} finally { await closeTenantPools(); }
