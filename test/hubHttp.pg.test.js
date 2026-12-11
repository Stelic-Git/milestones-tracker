// Hub gate mode over HTTP, against a real Postgres: every request goes through server/app.js with the headers the
// hub-gate sends. server/hub.js holds the access rules and has its own tests (hub.test.js); this file checks that the
// routes call them: who is let in at all, what a client link may read, what staff and the all role may do, who may
// set a project's Zoho key, and that sign-in and approvals are off.
// Skipped unless MC_TEST_DATABASE_URL points at a throwaway Postgres (the same rule as hubActivation.pg.test.js).
// Each run uses its own schema and drops it at the end. Never point it at Lakebase or any real database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const URL_ = process.env.MC_TEST_DATABASE_URL;
const SCHEMA = `mc_test_${process.pid}_${Date.now().toString(36)}`;
const skip = URL_ ? false : 'set MC_TEST_DATABASE_URL to run';
let server, base, getPool, oldCookie;

// The app reads HUB_GATE on every request, so a test can switch between old mode (accounts) and hub mode.
// Hub mode is never on where VERCEL is set, so a VERCEL left in the shell must not switch it off here.
delete process.env.VERCEL;
const setHub = on => { if (on) process.env.HUB_GATE = '1'; else delete process.env.HUB_GATE; };
const hub = (email, role, projects = '*', name = 'Some Person') => ({ 'x-hub-email': email, 'x-hub-name': encodeURIComponent(name), 'x-hub-role': role, 'x-hub-projects': projects });
const ADMIN = hub('ana@stelic.com', 'admin');
const ALL = hub('all-access@stelic.com', 'all');
const STAFF_A = hub('staff-a@stelic.com', 'staff', 'ST-2'); // on Zoho project ST-2
const STAFF_B = hub('staff-b@stelic.com', 'staff', 'ST-2');
const CLIENT = hub('client:7', 'client', 'ST-1', 'Acme team'); // a client link for Zoho project ST-1

async function call(method, path, headers = {}, body) {
  const r = await fetch(base + path, { method, headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, json, text };
}
const ids = r => r.json.map(p => p.id).sort();
const userRow = async email => (await getPool().query(`SELECT * FROM users WHERE email_key=$1`, [email])).rows[0];
// The account of a person behind the Hub; it is made on their first request.
const idOf = async who => { await call('GET', '/api/auth/me', who); return (await userRow(who['x-hub-email'])).id; };

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = URL_;
  process.env.PG_SCHEMA = SCHEMA;
  ({ getPool } = await import('../server/db.js'));
  const { default: handler } = await import('../server/app.js');
  server = http.createServer(handler);
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  // Old mode first: the first account is an active admin with a session cookie (as on Vercel before the switch).
  setHub(false);
  const reg = await fetch(base + '/api/auth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'old-admin', email: 'old-admin@stelic.com', name: 'Old Admin', password: 'old-admin-password' }) });
  assert.equal(reg.status, 200);
  oldCookie = (reg.headers.get('set-cookie') || '').split(';')[0];
  assert.match(oldCookie, /^smc_session=.+/);
  assert.equal((await call('GET', '/api/auth/me', { cookie: oldCookie })).status, 200, 'the old session works in old mode');

  setHub(true);
  for (const [id, name, zohoKey] of [['p-alpha', 'Alpha', 'ST-1'], ['p-beta', 'Beta', 'ST-2']]) {
    assert.equal((await call('PUT', `/api/projects/${id}`, ADMIN, { name, zohoKey })).status, 200);
    assert.equal((await call('PUT', `/api/uploads/u-${id}`, ADMIN, { projectId: id, dataDate: '2026-12-01', fileName: `${id}.xer`, milestones: [] })).status, 200);
  }
});

after(async () => {
  setHub(false);
  if (skip) return;
  await new Promise(ok => server.close(ok));
  await getPool().query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await getPool().end();
});

test('hub mode trusts only the gate headers: no headers is 401, and an old session cookie no longer counts', { skip }, async () => {
  setHub(true);
  for (const path of ['/api/auth/me', '/api/projects', '/api/uploads?projectId=p-alpha', '/api/users?q=a', '/api/admin/users']) {
    assert.equal((await call('GET', path)).status, 401, `${path} with no gate headers`);
    assert.equal((await call('GET', path, { cookie: oldCookie })).status, 401, `${path} with only the old session cookie`);
  }
  // headers the gate would never send are not an identity either
  assert.equal((await call('GET', '/api/projects', { 'x-hub-email': 'ana@stelic.com', 'x-hub-role': 'owner' })).status, 401);
  assert.equal((await call('GET', '/api/projects', { 'x-hub-email': 'client:7', 'x-hub-role': 'staff', 'x-hub-projects': '*' })).status, 401);
});

test('a client sees its one project and nothing else, read-only, and is never stored as an account', { skip }, async () => {
  setHub(true);
  const me = await call('GET', '/api/auth/me', CLIENT);
  assert.equal(me.status, 200);
  assert.equal(me.json.hubRole, 'client');
  assert.equal(me.json.isAdmin, false);
  assert.equal(me.json.canCreateProjects, false);
  const list = await call('GET', '/api/projects', CLIENT);
  assert.equal(list.status, 200);
  assert.deepEqual(ids(list), ['p-alpha']);
  assert.equal(list.json[0].myRole, 'viewer');
  assert.equal((await call('GET', '/api/uploads?projectId=p-alpha', CLIENT)).json.length, 1);
  assert.equal((await call('GET', '/api/uploads/u-p-alpha', CLIENT)).status, 200);
  // the other client's project does not exist for this link
  assert.equal((await call('GET', '/api/uploads?projectId=p-beta', CLIENT)).status, 404);
  assert.equal((await call('GET', '/api/uploads/u-p-beta', CLIENT)).status, 404);
  assert.equal((await call('GET', '/api/acts/u-p-beta', CLIENT)).status, 200); // no activities stored: an empty list, no project data
  // no team, no activity, no people search (names and emails)
  for (const path of ['/api/users?q=a', '/api/projects/p-alpha/members', '/api/projects/p-alpha/activity']) {
    assert.equal((await call('GET', path, CLIENT)).status, 403, path);
  }
  // no writes at all
  assert.equal((await call('PUT', '/api/projects/p-alpha', CLIENT, { name: 'Renamed' })).status, 403);
  assert.equal((await call('PUT', '/api/projects/p-new', CLIENT, { name: 'New' })).status, 403);
  assert.equal((await call('DELETE', '/api/projects/p-alpha', CLIENT)).status, 403);
  assert.equal((await call('PUT', '/api/uploads/u-new', CLIENT, { projectId: 'p-alpha', dataDate: '2026-12-02', milestones: [] })).status, 403);
  assert.equal((await call('DELETE', '/api/uploads/u-p-alpha', CLIENT)).status, 403);
  assert.equal((await call('PUT', '/api/acts/u-p-alpha', CLIENT, { projectId: 'p-alpha', items: [] })).status, 403);
  assert.equal((await call('GET', '/api/admin/users', CLIENT)).status, 403);
  assert.equal((await call('GET', '/api/projects', ADMIN)).json.find(p => p.id === 'p-alpha').name, 'Alpha');
  assert.equal((await call('GET', '/api/uploads?projectId=p-alpha', ADMIN)).json.length, 1, 'the upload is still there, and no other was added');
  assert.equal(await userRow('client:7'), undefined, 'a client link never becomes a users row');
});

test('staff read the projects whose Zoho key the gate lists; all reads every project and is not an app administrator', { skip }, async () => {
  setHub(true);
  const mine = await call('GET', '/api/projects', STAFF_A);
  assert.deepEqual(ids(mine), ['p-beta']);
  assert.equal(mine.json[0].myRole, 'viewer');
  assert.equal((await call('GET', '/api/uploads?projectId=p-beta', STAFF_A)).status, 200);
  assert.equal((await call('GET', '/api/uploads?projectId=p-alpha', STAFF_A)).status, 404);
  assert.equal((await call('PUT', '/api/projects/p-beta', STAFF_A, { name: 'Beta renamed' })).status, 403);
  assert.equal((await call('PUT', '/api/projects/p-staff', STAFF_A, { name: 'Staff make one' })).status, 403, 'staff do not create projects');
  assert.equal((await call('GET', '/api/admin/users', STAFF_A)).status, 403);

  const every = await call('GET', '/api/projects', ALL);
  assert.deepEqual(ids(every), ['p-alpha', 'p-beta']);
  const me = await call('GET', '/api/auth/me', ALL);
  assert.equal(me.json.isAdmin, false, 'the all role reads everything but is not an administrator of the app');
  assert.equal(me.json.canCreateProjects, true);
  assert.equal((await call('GET', '/api/admin/users', ALL)).status, 403);
  assert.equal((await call('PUT', '/api/projects/p-alpha', ALL, { name: 'Alpha renamed' })).status, 403, 'all is a viewer of projects it does not own');
  assert.equal((await call('PUT', '/api/projects/p-gamma', ALL, { name: 'Gamma', zohoKey: 'ST-3' })).status, 200, 'all may create, and becomes owner');
  assert.equal((await call('GET', '/api/projects', ALL)).json.find(p => p.id === 'p-gamma').myRole, 'owner');
});

test('the Zoho key of a project: owners and admins only, and only to a key the gate lists for them', { skip }, async () => {
  setHub(true);
  const [aId, bId] = [await idOf(STAFF_A), await idOf(STAFF_B)];
  assert.equal((await call('PUT', `/api/projects/p-beta/members/${aId}`, ADMIN, { role: 'owner' })).status, 200);
  assert.equal((await call('PUT', `/api/projects/p-beta/members/${bId}`, ADMIN, { role: 'editor' })).status, 200);
  assert.equal((await call('PUT', '/api/projects/p-beta', STAFF_A, { name: 'Beta', zohoKey: 'ST-9' })).status, 403, 'an owner cannot link a Zoho project they are not on');
  assert.equal((await call('PUT', '/api/projects/p-beta', STAFF_A, { name: 'Beta', zohoKey: 'st-2 ' })).status, 200, 'the unchanged key passes');
  assert.equal((await call('PUT', '/api/projects/p-beta', STAFF_B, { name: 'Beta', zohoKey: 'ST-2' })).status, 200, 'an editor saves with the unchanged key');
  assert.equal((await call('PUT', '/api/projects/p-beta', STAFF_B, { name: 'Beta', zohoKey: 'ST-1' })).status, 403, 'an editor cannot change the key');
  const row = (await getPool().query(`SELECT zoho_key FROM projects WHERE id='p-beta'`)).rows[0];
  assert.equal(row.zoho_key, 'ST-2');
  assert.deepEqual(ids(await call('GET', '/api/projects', CLIENT)), ['p-alpha'], 'the client link still sees only its project');
});

test('sign-in routes are off, and an administrator can only disable and enable people', { skip }, async () => {
  setHub(true);
  for (const path of ['/api/auth/register', '/api/auth/login', '/api/auth/password']) {
    assert.equal((await call('POST', path, ADMIN, { username: 'x', password: 'whatever-1234' })).status, 404, path);
  }
  const aId = await idOf(STAFF_A);
  for (const action of ['reset_password', 'make_admin', 'approve_admin', 'approve', 'reject', 'remove_admin']) {
    assert.equal((await call('POST', `/api/admin/users/${aId}`, ADMIN, { action })).status, 400, action);
  }
  assert.equal((await userRow('staff-a@stelic.com')).is_admin, false);
  assert.equal((await call('POST', `/api/admin/users/${aId}`, ADMIN, { action: 'disable' })).status, 200);
  assert.equal((await call('GET', '/api/projects', STAFF_A)).status, 403, 'a disabled person is refused even with good gate headers');
  assert.equal((await call('POST', `/api/admin/users/${aId}`, ADMIN, { action: 'enable' })).status, 200);
  assert.equal((await call('GET', '/api/projects', STAFF_A)).status, 200);
});

test('Enable behind the Hub gives an account that was not active a new password; an active account keeps its own', { skip }, async () => {
  setHub(true);
  // The account made on the old site in before(), with a password its owner chose there.
  const before_ = await userRow('old-admin@stelic.com');
  const act = action => call('POST', `/api/admin/users/${before_.id}`, ADMIN, { action });
  const oldSiteLogin = async () => { setHub(false); try { return (await call('POST', '/api/auth/login', {}, { username: 'old-admin', password: 'old-admin-password' })).status; } finally { setHub(true); } };
  assert.equal((await act('enable')).status, 200); // already active: nothing to do
  let now = await userRow('old-admin@stelic.com');
  assert.deepEqual([now.pass_salt, now.pass_hash], [before_.pass_salt, before_.pass_hash]);
  assert.equal(await oldSiteLogin(), 200);

  assert.equal((await act('disable')).status, 200);
  assert.equal((await act('enable')).status, 200);
  now = await userRow('old-admin@stelic.com');
  assert.equal(now.status, 'active');
  assert.notEqual(now.pass_salt, before_.pass_salt);
  assert.notEqual(now.pass_hash, before_.pass_hash);
  assert.equal(await oldSiteLogin(), 401, 'the password chosen on the old site no longer signs in there');
});

test('an owner adds a colleague by email before their first visit; the first visit finds that account', { skip }, async () => {
  setHub(true);
  const NEW = hub('new.colleague@stelic.com', 'staff', 'ST-9', 'New Colleague'); // not on Zoho project ST-2
  const add = (who, body, project = 'p-beta') => call('POST', `/api/projects/${project}/members`, who, body);
  assert.equal((await add(STAFF_B, { email: 'x@stelic.com', role: 'viewer' })).status, 403, 'an editor cannot add people');
  assert.equal((await add(CLIENT, { email: 'x@stelic.com', role: 'viewer' })).status, 403, 'a client link cannot');
  assert.equal((await add(ADMIN, { email: 'not-an-email', role: 'viewer' })).status, 400);
  assert.equal((await add(ADMIN, { email: 'client:7@x.com', role: 'viewer' })).status, 400, 'never a client identity');
  assert.equal((await add(ADMIN, { email: 'a@stelic.com', role: 'admin' })).status, 400, 'role must be a project role');

  const r = await add(STAFF_A, { email: ' New.Colleague@Stelic.com ', role: 'editor' }); // STAFF_A owns p-beta (earlier test)
  assert.equal(r.status, 200); assert.equal(r.json.created, true);
  const made = await userRow('new.colleague@stelic.com');
  assert.equal(made.status, 'active'); assert.equal(made.is_admin, false); assert.equal(made.name, 'New Colleague');
  assert.equal((await add(ADMIN, { email: 'new.colleague@stelic.com', role: 'viewer' })).status, 409, 'already on the project');

  // First visit: same account, the Hub's name, and the project shows although the Zoho key is not theirs.
  const list = await call('GET', '/api/projects', NEW);
  assert.equal(list.status, 200);
  assert.equal((await userRow('new.colleague@stelic.com')).id, made.id);
  assert.equal(list.json.find(p => p.id === 'p-beta')?.myRole, 'editor');
  const acts = (await call('GET', '/api/projects/p-beta/activity', ADMIN)).json.map(a => a.action);
  assert.ok(acts.includes('account_added_by_email') && acts.includes('member_added'));

  // An existing account is reused; a disabled one is refused.
  const aId = await idOf(STAFF_A);
  assert.equal((await add(ADMIN, { email: 'staff-a@stelic.com', role: 'viewer' }, 'p-alpha')).json.created, false);
  assert.equal((await call('POST', `/api/admin/users/${aId}`, ADMIN, { action: 'disable' })).status, 200);
  assert.equal((await add(ADMIN, { email: 'staff-a@stelic.com', role: 'viewer' }, 'p-gamma')).status, 400);
  assert.equal((await call('POST', `/api/admin/users/${aId}`, ADMIN, { action: 'enable' })).status, 200);

  setHub(false);
  try { // the old session may be gone after the Enable test, so check the outcome: never 200, no account made
    assert.notEqual((await call('POST', '/api/projects/p-beta/members', { cookie: oldCookie }, { email: 'y@stelic.com', role: 'viewer' })).status, 200, 'old mode has no add-by-email');
    assert.equal(await userRow('y@stelic.com'), undefined);
  } finally { setHub(true); }
});
