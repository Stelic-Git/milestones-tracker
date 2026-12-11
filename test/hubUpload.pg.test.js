// A schedule over the size limit (MAX_BODY in server/app.js), behind the Hub and outside it, against a real Postgres.
// Behind the Hub the app must read the whole body and then answer 413 in its own words: the hub-gate in front passes
// on only an answer that comes after the body, so an answer sent early shows as "This dashboard is not answering".
// Skipped unless MC_TEST_DATABASE_URL points at a throwaway Postgres (the same rule as hubActivation.pg.test.js).
// Each run uses its own schema and drops it at the end. Never point it at Lakebase or any real database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const URL_ = process.env.MC_TEST_DATABASE_URL;
const SCHEMA = `mc_test_${process.pid}_${Date.now().toString(36)}`;
const skip = URL_ ? false : 'set MC_TEST_DATABASE_URL to run';
const LIMIT = 25 * 1024 * 1024; // MAX_BODY in server/app.js
const MB = 1024 * 1024;
let server, port, getPool, oldCookie;

delete process.env.VERCEL; // hub mode is never on where VERCEL is set
const setHub = on => { if (on) process.env.HUB_GATE = '1'; else delete process.env.HUB_GATE; };
const ADMIN = { 'x-hub-email': 'ana@stelic.com', 'x-hub-name': 'Ana', 'x-hub-role': 'admin', 'x-hub-projects': '*' };

// A JSON body of exactly `bytes` bytes: the fields, then a pad field that fills the rest.
function bodyOf(bytes, fields) {
  const head = Buffer.from(JSON.stringify({ ...fields, pad: '' }).slice(0, -2)); // ends with "pad":"
  return Buffer.concat([head, Buffer.alloc(bytes - head.length - 2, 'x'), Buffer.from('"}')]);
}

// A plain HTTP client that keeps sending: it writes the whole body whatever the server does in the meantime, as the
// hub-gate does. It gives the answer ({ status, json, early }), or the error that ended the exchange ({ error }).
// early is true when the answer began before the last of the body had been handed over.
function sendAll(method, path, headers, body) {
  return new Promise(resolve => {
    let at = 0;
    const req = http.request({ host: '127.0.0.1', port, method, path, agent: false, headers: { ...headers, 'content-type': 'application/json', 'content-length': body.length } }, res => {
      const early = at < body.length, chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let json; try { json = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json, early }); });
      res.on('error', error => resolve({ error }));
    });
    req.on('error', error => resolve({ error }));
    const pump = () => {
      while (at < body.length) { const more = req.write(body.subarray(at, at + MB)); at += MB; if (!more) return req.once('drain', pump); }
      req.end();
    };
    pump();
  });
}
const uploads = async id => (await getPool().query(`SELECT count(*)::int AS n FROM uploads WHERE id=$1`, [id])).rows[0].n;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = URL_;
  process.env.PG_SCHEMA = SCHEMA;
  ({ getPool } = await import('../server/db.js'));
  const { default: handler } = await import('../server/app.js');
  server = http.createServer(handler);
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  port = server.address().port;
  // Old mode first: the first account registered is an active admin with a session cookie.
  setHub(false);
  const reg = await fetch(`http://127.0.0.1:${port}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'old-admin', email: 'old-admin@stelic.com', name: 'Old Admin', password: 'old-admin-password' }) });
  assert.equal(reg.status, 200);
  oldCookie = (reg.headers.get('set-cookie') || '').split(';')[0];
  setHub(true);
  assert.equal((await sendAll('PUT', '/api/projects/p-up', ADMIN, Buffer.from(JSON.stringify({ name: 'Uploads' })))).status, 200);
});

after(async () => {
  setHub(false);
  if (skip) return;
  await new Promise(ok => server.close(ok));
  await getPool().query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await getPool().end();
});

test('behind the Hub a schedule over the limit is read to its end and then answered 413 in the app\'s own words', { skip }, async () => {
  setHub(true);
  const r = await sendAll('PUT', '/api/uploads/u-big', ADMIN, bodyOf(LIMIT + 8 * MB, { projectId: 'p-up', dataDate: '2026-12-01', fileName: 'big.xer', milestones: [] }));
  assert.equal(r.error, undefined, `the connection ended with no answer (${r.error?.code || r.error?.message})`);
  assert.equal(r.status, 413);
  assert.deepEqual(r.json, { error: 'Upload too large' });
  assert.equal(r.early, false, 'the answer comes only after the whole body was read');
  assert.equal(await uploads('u-big'), 0, 'nothing is stored');
  assert.equal((await sendAll('GET', '/api/uploads?projectId=p-up', ADMIN, Buffer.alloc(0))).status, 200, 'the app keeps answering');
});

test('behind the Hub a body of exactly the limit is still read', { skip }, async () => {
  setHub(true);
  // No such project, so nothing is stored: the answer is about the project, which shows the body was read and parsed.
  const r = await sendAll('PUT', '/api/uploads/u-edge', ADMIN, bodyOf(LIMIT, { projectId: 'p-none', dataDate: '2026-12-01', milestones: [] }));
  assert.equal(r.status, 404);
  assert.deepEqual(r.json, { error: 'Project not found, or you are not a member of it.' });
});

test('behind the Hub a schedule under the limit is saved as before', { skip }, async () => {
  setHub(true);
  const r = await sendAll('PUT', '/api/uploads/u-small', ADMIN, bodyOf(MB, { projectId: 'p-up', dataDate: '2026-12-01', fileName: 'small.xer', milestones: [] }));
  assert.equal(r.status, 200);
  assert.equal(await uploads('u-small'), 1);
  const got = await sendAll('GET', '/api/uploads/u-small', ADMIN, Buffer.alloc(0));
  assert.equal(got.json.fileName, 'small.xer');
  assert.equal(got.json.pad.length, MB - Buffer.byteLength(JSON.stringify({ projectId: 'p-up', dataDate: '2026-12-01', fileName: 'small.xer', milestones: [], pad: '' })));
});

test('outside the Hub nothing changed: a body over the limit is refused by closing the connection, with no answer', { skip }, async () => {
  setHub(false);
  const headers = { cookie: oldCookie };
  assert.equal((await sendAll('GET', '/api/auth/me', headers, Buffer.alloc(0))).status, 200, 'the old session works');
  const r = await sendAll('PUT', '/api/uploads/u-big-old', headers, bodyOf(LIMIT + 8 * MB, { projectId: 'p-up', dataDate: '2026-12-01', fileName: 'big.xer', milestones: [] }));
  assert.equal(r.status, undefined, 'no answer arrives');
  assert.ok(r.error, 'the connection is closed');
  assert.equal(await uploads('u-big-old'), 0);
  assert.equal((await sendAll('GET', '/api/auth/me', headers, Buffer.alloc(0))).status, 200, 'the app keeps answering');
});
