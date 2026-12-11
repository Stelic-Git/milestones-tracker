// A database that goes away after a good start, behind the Hub and outside it (server/app.js). The app cannot tell
// this fault from any other, so the browser gets its general error. Behind the Hub every viewer, a client too, reads
// that sentence: it must not send them to logs they cannot see, and it must hold no detail. The detail stays in the
// server log. Outside the Hub the words are as they always were.
// The app reaches the test Postgres through a relay on 127.0.0.1 that the test can cut and put back: that is the fault.
// Skipped unless MC_TEST_DATABASE_URL points at a throwaway Postgres (the same rule as hubActivation.pg.test.js). The
// relay passes bytes on as they are, so that Postgres must take connections without TLS (a local throwaway one does).
// Each run uses its own schema and drops it at the end. Never point it at Lakebase or any real database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import pg from 'pg';

const URL_ = process.env.MC_TEST_DATABASE_URL;
const SCHEMA = `mc_test_${process.pid}_${Date.now().toString(36)}`;
const skip = URL_ ? false : 'set MC_TEST_DATABASE_URL to run';
const HUB_ERROR = 'Milestone Center could not answer just now. Try again in a few minutes. If it stays, tell the Reporting & Analytics team.';
const OLD_ERROR = 'Server error. Check the server logs.';
const STAFF = { 'x-hub-email': 'staff-a@stelic.com', 'x-hub-name': 'Some%20Person', 'x-hub-role': 'staff', 'x-hub-projects': 'ST-1' };
const CLIENT = { 'x-hub-email': 'client:7', 'x-hub-name': 'Acme%20team', 'x-hub-role': 'client', 'x-hub-projects': 'ST-1' };
let relay, server, base, getPool, cookie;
const logged = []; // what the app wrote with console.error during the last call
const realError = console.error;

delete process.env.VERCEL; // hub mode is never on where VERCEL is set
const setHub = on => { if (on) process.env.HUB_GATE = '1'; else delete process.env.HUB_GATE; };
async function call(method, path, headers = {}, body) {
  logged.length = 0;
  const r = await fetch(base + path, { method, headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: r.status, text: await r.text() };
}
// The fault as the database driver gave it to the app: the app writes it to its log with console.error.
const fault = () => logged.find(e => e instanceof Error);

// The line between the app and its database. drop(): every connection ends, and a new one is ended at once, as when
// the database goes away. back(): the database is there again.
function relayTo(host, port) {
  const open = new Set();
  let up = true;
  const listener = net.createServer(app => {
    if (!up) return app.destroy();
    const db = net.connect(port, host);
    for (const [s, other] of [[app, db], [db, app]]) {
      open.add(s);
      s.on('error', () => {});
      s.on('close', () => { open.delete(s); other.destroy(); });
    }
    app.pipe(db); db.pipe(app);
  });
  return {
    listen: () => new Promise(ok => listener.listen(0, '127.0.0.1', () => ok(listener.address().port))),
    drop() { up = false; for (const s of open) s.destroy(); },
    back() { up = true; },
    close() { this.drop(); return new Promise(ok => listener.close(ok)); },
  };
}

before(async () => {
  if (skip) return;
  const db = new URL(URL_);
  relay = relayTo(db.hostname, Number(db.port) || 5432);
  db.hostname = '127.0.0.1'; db.port = String(await relay.listen());
  process.env.DATABASE_URL = db.href;
  process.env.PG_SCHEMA = SCHEMA;
  ({ getPool } = await import('../server/db.js'));
  const { default: handler } = await import('../server/app.js');
  server = http.createServer(handler);
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  // A good start in both modes. Old mode: the first account is an active admin with a session, and reads its projects.
  setHub(false);
  const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'old-admin', email: 'old-admin@stelic.com', name: 'Old Admin', password: 'old-admin-password' }) });
  assert.equal(reg.status, 200);
  cookie = (reg.headers.get('set-cookie') || '').split(';')[0];
  assert.equal((await call('GET', '/api/projects', { cookie })).status, 200);
  // Hub mode: a staff person and a client link read their projects.
  setHub(true);
  for (const who of [STAFF, CLIENT]) assert.equal((await call('GET', '/api/projects', who)).status, 200, who['x-hub-role']);
  console.error = (...a) => { logged.push(...a); };
});

after(async () => {
  console.error = realError;
  setHub(false);
  if (skip) return;
  if (server) await new Promise(ok => server.close(ok));
  if (getPool) await getPool().end();
  if (relay) await relay.close();
  const direct = new pg.Client({ connectionString: URL_ }); // straight to the test Postgres, not through the relay
  await direct.connect();
  try { await direct.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`); } finally { await direct.end(); }
});

test('behind the Hub, when the database drops after a good start, staff and a client read one plain sentence with no detail', { skip }, async () => {
  setHub(true);
  relay.drop();
  for (const [who, path] of [[STAFF, '/api/auth/me'], [STAFF, '/api/projects'], [CLIENT, '/api/projects'], [CLIENT, '/api/uploads?projectId=p-1']]) {
    const r = await call('GET', path, who);
    const what = `${who['x-hub-role']} ${path}`;
    assert.equal(r.status, 500, what);
    assert.equal(r.text, JSON.stringify({ error: HUB_ERROR }), what); // the whole answer: nothing of the fault is in it
    assert.ok(fault(), `${what}: the fault is not in the server log`);
  }
});

test('outside the Hub, when the database drops after a good start, the general error is as it always was', { skip }, async () => {
  setHub(false);
  relay.drop();
  for (const [method, path, headers, body] of [['GET', '/api/projects', { cookie }], ['POST', '/api/auth/login', {}, { username: 'old-admin', password: 'old-admin-password' }]]) {
    const r = await call(method, path, headers, body);
    assert.equal(r.status, 500, path);
    assert.equal(r.text, JSON.stringify({ error: OLD_ERROR }), path);
    assert.ok(fault(), `${path}: the fault is not in the server log`);
  }
});

test('when the database is back the app answers again, with no restart', { skip }, async () => {
  setHub(true);
  relay.drop();
  assert.equal((await call('GET', '/api/projects', STAFF)).status, 500);
  relay.back();
  const r = await call('GET', '/api/projects', STAFF);
  assert.equal(r.status, 200);
  assert.equal(r.text, '[]');
  setHub(false);
  assert.equal((await call('GET', '/api/projects', { cookie })).status, 200, 'and outside the Hub the old session still works');
});
