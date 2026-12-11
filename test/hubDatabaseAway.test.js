// A database that is away, behind the Hub and outside it (server/app.js). Behind the Hub every viewer, a client too,
// would read the app's own error text, so it must be one plain sentence with no address in it; the detail belongs in
// the server log. No database is needed here: DATABASE_URL points at a local port that nobody listens on.
//   npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const AWAY = 'Milestone Center cannot reach its database right now. Try again in a few minutes.';
const STAFF = { 'x-hub-email': 'person@stelic.com', 'x-hub-name': 'Some Person', 'x-hub-role': 'staff', 'x-hub-projects': 'ST-1' };
const CLIENT = { 'x-hub-email': 'client:42', 'x-hub-name': 'Acme%20team', 'x-hub-role': 'client', 'x-hub-projects': 'ST-1' };
const DB_VARS = ['DATABASE_URL', 'DATABRICKS_HOST', 'DATABRICKS_CLIENT_ID', 'DATABRICKS_CLIENT_SECRET', 'LAKEBASE_ENDPOINT', 'PGHOST'];
let server, base, getPool, closedPort;
const logged = []; // what the app wrote with console.error during the last call
const realError = console.error;

delete process.env.VERCEL; // hub mode is never on where VERCEL is set
const setHub = on => { if (on) process.env.HUB_GATE = '1'; else delete process.env.HUB_GATE; };
const freePort = () => new Promise(ok => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
async function call(method, path, headers = {}, body) {
  logged.length = 0;
  const r = await fetch(base + path, { method, headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  return { status: r.status, text, json: JSON.parse(text) };
}
const logText = () => logged.map(e => (e && e.message) || String(e)).join('\n');

before(async () => {
  closedPort = await freePort(); // opened and closed again: nothing listens there
  for (const k of DB_VARS) delete process.env[k];
  process.env.DATABASE_URL = `postgres://mc_app:not-a-real-password@127.0.0.1:${closedPort}/milestones`;
  ({ getPool } = await import('../server/db.js'));
  const { default: handler } = await import('../server/app.js');
  server = http.createServer(handler);
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  console.error = (...a) => { logged.push(...a); };
});

after(async () => {
  console.error = realError;
  setHub(false);
  await new Promise(ok => server.close(ok));
  await getPool().end();
});

test('behind the Hub a database that is away shows one plain sentence, with no address, to staff and to a client', async () => {
  setHub(true);
  for (const [who, path] of [[STAFF, '/api/auth/me'], [STAFF, '/api/projects'], [CLIENT, '/api/projects'], [CLIENT, '/api/uploads?projectId=p-1']]) {
    const r = await call('GET', path, who);
    const what = `${who['x-hub-role']} ${path}`;
    assert.equal(r.status, 500, what);
    assert.deepEqual(r.json, { error: AWAY }, what);
    for (const leak of ['ECONNREFUSED', '127.0.0.1', String(closedPort), 'mc_app', 'not-a-real-password', 'sql/schema.sql', 'Lakebase']) assert.ok(!r.text.includes(leak), `${what}: the answer holds "${leak}"`);
    // the detail is not lost: it is in the server log
    assert.match(logText(), new RegExp(`Could not create the database tables: connect ECONNREFUSED 127\\.0\\.0\\.1:${closedPort}`), what);
  }
});

test('outside the Hub the text is as it was', async () => {
  setHub(false);
  const r = await call('POST', '/api/auth/login', {}, { username: 'someone', password: 'whatever-1234' });
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { error: `Could not create the database tables: connect ECONNREFUSED 127.0.0.1:${closedPort}. Run sql/schema.sql in the Lakebase SQL editor.` });
});

test('behind the Hub, health answers 503 with the plain sentence while the database is away', async () => {
  setHub(true);
  const first = await call('GET', '/api/health');
  assert.equal(first.status, 503);
  assert.deepEqual(first.json, { app: 'stelic-milestone-center', ok: false, backend: 'lakebase', hubMode: true, reason: AWAY });
  assert.match(logText(), new RegExp(`ECONNREFUSED 127\\.0\\.0\\.1:${closedPort}`), 'the detail is in the server log');
  const again = await call('GET', '/api/health');
  assert.equal(again.status, 503);
  assert.equal(logText(), '', 'the same reason is not written to the log a second time');
});

test('outside the Hub, health is as it was: 200 with the same body, and no look at the database', async () => {
  setHub(false);
  const r = await call('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.text, '{"app":"stelic-milestone-center","ok":true,"backend":"lakebase"}');
  assert.equal(logText(), '');
});

// The app's other set-up messages are for whoever runs it too. One of them, with no database configured at all, needs
// a process of its own: the handler is called once, as Vercel calls it, and prints its answer.
test('no database configured: behind the Hub the viewer reads the plain sentence, outside the Hub the old text', () => {
  const once = (hubGate, req) => {
    const script = `const { default: handler } = await import('./server/app.js');
      await handler(${JSON.stringify(req)}, { setHeader() {}, end(body) { console.log(this.statusCode + ' ' + body); } });`;
    const env = { ...process.env, HUB_GATE: hubGate };
    for (const k of DB_VARS) delete env[k];
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const OLD = 'No database configured. Set DATABASE_URL, or the Databricks service principal variables (see README).';
  const hub = once('1', { url: '/api/auth/me', method: 'GET', headers: STAFF });
  assert.equal(hub.stdout.trim(), `500 ${JSON.stringify({ error: AWAY })}`);
  assert.match(hub.stderr, /No database configured/, 'the detail is in the server log');
  const old = once('', { url: '/api/auth/login', method: 'POST', headers: {}, body: { username: 'someone', password: 'whatever-1234' } });
  assert.equal(old.stdout.trim(), `500 ${JSON.stringify({ error: OLD })}`);
});
