// Email reconciliation report, for moving behind the Stelic Hub.
// Behind the Hub, people are matched to their Milestone Center account by email, so every account's email must be
// the one the Hub and Zoho know (for example mbaig@ and not mabaig@). Fix mismatches at the source before switching.
//   node --env-file=.env scripts/email-report.mjs      (or set DATABASE_URL / the Databricks variables first)
// Prints CSV: email_key, username, status (active, pending, rejected or disabled), is_admin, project count.
// Use the status to find pending or rejected accounts that are not a known person, and reject or delete them before
// going live behind the Hub. Reads only (it skips the start-up table creation).
import { getPool } from '../server/db.js';

const r = await getPool().query(`SELECT u.email_key, u.username, u.status, u.is_admin,
    (SELECT count(*) FROM project_members pm WHERE pm.user_id=u.id)::int AS project_count
  FROM users u ORDER BY u.email_key`);
console.log('email_key,username,status,is_admin,project_count');
for (const u of r.rows) console.log([u.email_key, u.username, u.status, u.is_admin, u.project_count].join(','));
await getPool().end();
