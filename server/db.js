// Database connection to Databricks Lakebase (Postgres).
// Two ways to connect, picked from environment variables:
//   1. DATABASE_URL  - a native Postgres password role (simplest; works with Lakebase connection pooling).
//   2. Service principal OAuth - DATABRICKS_HOST, DATABRICKS_CLIENT_ID, DATABRICKS_CLIENT_SECRET,
//      LAKEBASE_ENDPOINT, PGHOST (+ optional PGDATABASE, PGPORT). Tokens are refreshed automatically (60 min life).
import pg from 'pg';
import SCHEMA_SQL from './schema.js';

const SCHEMA = process.env.PG_SCHEMA || 'milestone_center';
if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA)) throw new Error('PG_SCHEMA must be a simple lower-case identifier');
let pool = null;
let ready = null;

/* ---------- OAuth token rotation for a service principal ---------- */
function cached(fetchFn) {
  let cache = null, inflight = null;
  return async () => {
    if (cache && Date.now() < cache.expires - 5 * 60 * 1000) return cache.token;
    if (!inflight) inflight = fetchFn().then(v => { cache = v; inflight = null; return v; }, e => { inflight = null; throw e; });
    return (await inflight).token;
  };
}
async function workspaceToken() {
  const host = process.env.DATABRICKS_HOST.replace(/\/$/, '');
  const auth = Buffer.from(`${process.env.DATABRICKS_CLIENT_ID}:${process.env.DATABRICKS_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`${host}/oidc/v1/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${auth}` },
    body: 'grant_type=client_credentials&scope=all-apis',
  });
  if (!res.ok) throw new Error(`Databricks OAuth failed (${res.status}). Check DATABRICKS_HOST, DATABRICKS_CLIENT_ID and DATABRICKS_CLIENT_SECRET.`);
  const d = await res.json();
  return { token: d.access_token, expires: Date.now() + (d.expires_in || 3600) * 1000 };
}
const getWorkspaceToken = cached(workspaceToken);
const getDbToken = cached(async () => {
  const host = process.env.DATABRICKS_HOST.replace(/\/$/, '');
  const res = await fetch(`${host}/api/2.0/postgres/credentials`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await getWorkspaceToken()}` },
    body: JSON.stringify({ endpoint: process.env.LAKEBASE_ENDPOINT }),
  });
  if (!res.ok) throw new Error(`Lakebase credential request failed (${res.status}). Check LAKEBASE_ENDPOINT and the service principal's access.`);
  const d = await res.json();
  return { token: d.token, expires: d.expire_time ? new Date(d.expire_time).getTime() : Date.now() + 3600 * 1000 };
});

function sslFor(urlOrHost) {
  if (process.env.PGSSL === 'disable') return false;
  if (/localhost|127\.0\.0\.1|sslmode=disable/.test(urlOrHost || '')) return false;
  return { rejectUnauthorized: true };
}

export function getPool() {
  if (pool) return pool;
  const max = Number(process.env.PG_POOL_MAX) || (process.env.VERCEL ? 2 : 8);
  const common = { max, idleTimeoutMillis: 30000, connectionTimeoutMillis: 60000 };
  if (process.env.DATABASE_URL) {
    const url = process.env.DATABASE_URL;
    pool = new pg.Pool({ connectionString: url.replace(/([?&])sslmode=[^&]*/,'$1').replace(/[?&]$/,''), ssl: sslFor(url), ...common });
  } else if (process.env.DATABRICKS_HOST && process.env.DATABRICKS_CLIENT_ID && process.env.LAKEBASE_ENDPOINT && process.env.PGHOST) {
    pool = new pg.Pool({
      host: process.env.PGHOST, port: Number(process.env.PGPORT) || 5432,
      database: process.env.PGDATABASE || 'databricks_postgres',
      user: process.env.PGUSER || process.env.DATABRICKS_CLIENT_ID,
      password: getDbToken, // node-postgres calls this for every new connection
      ssl: sslFor(process.env.PGHOST), ...common,
    });
  } else {
    throw new Error('No database configured. Set DATABASE_URL, or the Databricks service principal variables (see README).');
  }
  pool.on('connect', c => { c.query(`SET search_path TO ${SCHEMA}, public`).catch(() => {}); });
  pool.on('error', e => console.error('Postgres pool error:', e.message));
  return pool;
}

// Create tables on first use (safe to repeat). If the app's role cannot create them, run sql/schema.sql by hand.
export async function ensureSchema() {
  if (!ready) ready = (async () => {
    const sql = SCHEMA_SQL.replace(/milestone_center/g, SCHEMA);
    try { await getPool().query(sql); }
    catch (e) {
      // Tables may already exist and belong to another role; only fail if they are really missing.
      const r = await getPool().query(`SELECT to_regclass($1) AS t`, [`${SCHEMA}.users`]).catch(() => ({ rows: [{}] }));
      if (!r.rows[0].t) { ready = null; throw new Error('Could not create the database tables: ' + e.message + '. Run sql/schema.sql in the Lakebase SQL editor.'); }
    }
  })();
  return ready;
}

export async function q(text, params) { await ensureSchema(); return getPool().query(text, params); }
export async function tx(fn) {
  await ensureSchema();
  const c = await getPool().connect();
  try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
  catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
  finally { c.release(); }
}

// Has sql/2026-12-hub.sql been run on this database? It adds projects.zoho_key, which every project call needs behind
// the Stelic Hub. ensureSchema adds the column too, but only when the app's role may alter the tables: when it may
// not, the whole start-up step fails and is passed over above, so hub mode asks here (server/app.js, hubProblem).
export async function hasZohoKey() {
  const r = await q(`SELECT 1 FROM pg_attribute WHERE attrelid=to_regclass($1) AND attname='zoho_key' AND NOT attisdropped`, [`${SCHEMA}.projects`]);
  return r.rows.length > 0;
}
