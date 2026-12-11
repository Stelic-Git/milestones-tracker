// A missed SQL step behind the Hub, against a real Postgres (serve.mjs, server/app.js, server/db.js): HUB_GATE=1 is
// on, sql/2026-12-hub.sql was not run, and the app's role does not own the tables, so the app cannot add
// projects.zoho_key itself. Before, health stayed green while every project call answered 500.
// Skipped unless MC_TEST_DATABASE_URL points at a throwaway Postgres (the same rule as hubActivation.pg.test.js).
// Each run makes its own schema and its own app role and drops both at the end, so the role in MC_TEST_DATABASE_URL
// must be allowed to create roles (the postgres role of the throwaway container is). Never point it at a real database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const URL_ = process.env.MC_TEST_DATABASE_URL;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCHEMA = `mc_test_${process.pid}_${Date.now().toString(36)}`;
const ROLE = `${SCHEMA}_app`;
const skip = URL_ ? false : 'set MC_TEST_DATABASE_URL to run';
const MISSING = 'Hub mode is on but sql/2026-12-hub.sql has not been run on this database.';
const ADMIN = { 'x-hub-email': 'ana@stelic.com', 'x-hub-name': 'Ana', 'x-hub-role': 'admin', 'x-hub-projects': '*' };
let owner, child, base, log = ''; // log: everything the server wrote, stdout and stderr

const sqlFile = name => readFileSync(new URL(`../sql/${name}`, import.meta.url), 'utf8').replace(/milestone_center/g, SCHEMA);
const health = async () => { const r = await fetch(base + '/api/health'); return { status: r.status, json: await r.json() }; };
async function until(what, ok) {
  for (let i = 0; i < 100; i++) { if (ok()) return; await new Promise(r => setTimeout(r, 50)); }
  assert.fail(`${what}. The server wrote:\n${log}`);
}

before(async () => {
  if (skip) return;
  owner = new pg.Pool({ connectionString: URL_, max: 1 });
  // The database as it was before the Hub: sql/schema.sql without its two zoho_key statements ...
  let old = sqlFile('schema.sql');
  for (const s of ['ALTER TABLE projects ADD COLUMN IF NOT EXISTS zoho_key text;', 'CREATE INDEX IF NOT EXISTS projects_zoho_key_idx ON projects(zoho_key);']) {
    assert.ok(old.includes(s), `sql/schema.sql no longer holds: ${s}`);
    old = old.replace(s, '');
  }
  await owner.query(old);
  // ... and an app role that owns nothing there and has what sql/grants.sql gives.
  const password = randomBytes(18).toString('hex');
  await owner.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${password}'`);
  await owner.query(sqlFile('grants.sql').replace(/APP_ROLE/g, ROLE));
  const url = new URL(URL_); url.username = ROLE; url.password = password;

  // Port 0: the system picks a free port, and the start line names it.
  child = spawn(process.execPath, ['serve.mjs'], { cwd: ROOT, env: { ...process.env, PORT: '0', HOST: '127.0.0.1', HUB_GATE: '1', VERCEL: '', DATABASE_URL: url.href, PG_SCHEMA: SCHEMA }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  const started = /running at http:\/\/localhost:(\d+)/;
  await until('serve.mjs did not start', () => started.test(log));
  base = `http://127.0.0.1:${log.match(started)[1]}`;
});

after(async () => {
  if (skip) return;
  if (child && child.exitCode === null) { const gone = new Promise(ok => child.on('exit', ok)); child.kill(); await gone; }
  await owner.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await owner.query(`DROP OWNED BY ${ROLE}`).catch(() => {}); // the role may not have been made
  await owner.query(`DROP ROLE IF EXISTS ${ROLE}`);
  await owner.end();
});

test('hub mode where sql/2026-12-hub.sql was not run: one clear line in the log at start-up, and health answers 503 with the reason', { skip }, async () => {
  await until('nothing was written about the missing SQL step at start-up', () => log.includes(MISSING));
  for (let i = 0; i < 3; i++) {
    const h = await health();
    assert.equal(h.status, 503);
    assert.deepEqual(h.json, { app: 'stelic-milestone-center', ok: false, backend: 'lakebase', hubMode: true, reason: MISSING });
  }
  assert.deepEqual(log.split('\n').filter(l => l.includes('2026-12-hub.sql')), [MISSING], 'the line is written once, however often health is asked');
  // What the missed step breaks: a person gets in, and every project call fails.
  assert.equal((await fetch(base + '/api/auth/me', { headers: ADMIN })).status, 200);
  assert.equal((await fetch(base + '/api/projects', { headers: ADMIN })).status, 500);
});

test('once sql/2026-12-hub.sql is run, health answers 200 and projects load, with no restart', { skip }, async () => {
  await owner.query(sqlFile('2026-12-hub.sql'));
  const h = await health();
  assert.equal(h.status, 200);
  assert.deepEqual(h.json, { app: 'stelic-milestone-center', ok: true, backend: 'lakebase', hubMode: true });
  const list = await fetch(base + '/api/projects', { headers: ADMIN });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), []);
  assert.equal(child.exitCode, null, 'the same process is still running');
});
