import { listActiveTenants, getTenantPool, closeTenantPools } from './src/config/tenantDatabase.js';
import { maturitySqlPredicate } from './src/config/leadMaturity.js';
try {
  const tenant = (await listActiveTenants())[0];
  const pool = await getTenantPool(tenant);
  const predicate = maturitySqlPredicate('l', 'e', 't');
  const [rows] = await pool.query(`SELECT CASE WHEN ${predicate} THEN 1 ELSE 0 END AS mature FROM (SELECT 'contacted' AS status, DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 3 MONTH) AS created_at, 6 AS english_test_overall_score) l CROSS JOIN (SELECT YEAR(CURRENT_DATE) AS year_awarded, MONTH(CURRENT_DATE) AS completion_month, '3.4/4.0' AS grades_cgpa) e CROSS JOIN (SELECT 'IELTS Academic' AS name) t`);
  if (Number(rows[0].mature) !== 1) throw new Error('SQL /4.0 threshold mismatch');
  console.log('SQL exact boundaries and /4.0 notation: pass');
} finally { await closeTenantPools(); }
