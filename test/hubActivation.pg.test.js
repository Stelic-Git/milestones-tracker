// Hub activation against a real Postgres (server/app.js and scripts/email-report.mjs).
// Skipped unless MC_TEST_DATABASE_URL points at a throwaway Postgres, for example:
//   docker run -d --name mc-test-pg -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=mctest -p 127.0.0.1:55470:5432 postgres:16-alpine
//   MC_TEST_DATABASE_URL=postgres://postgres:pg@127.0.0.1:55470/mctest npm test
// Each run uses its own schema and drops it at the end. Never point it at Lakebase or any real database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const URL_ = process.env.MC_TEST_DATABASE_URL;
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCHEMA = `mc_test_${process.pid}_${Date.now().toString(36)}`;
const skip = URL_ ? false : 'set MC_TEST_DATABASE_URL to run';
let server, base, getPool;

// The app reads HUB_GATE on every request, so a test can switch between old mode (accounts) and hub mode.
// Hub mode is never on where VERCEL is set, so a VERCEL left in the shell must not switch it off here.
delete process.env.VERCEL;
const setHub = on => { if (on) process.env.HUB_GATE = '1'; else delete process.env.HUB_GATE; };
const hubHeaders = (email, role, name = 'Real Person') => ({ 'x-hub-email': email, 'x-hub-name': name, 'x-hub-role': role, 'x-hub-projects': '*' });
const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const userRow = async emailKey => (await getPool().query(`SELECT * FROM users WHERE email_key=$1`, [emailKey])).rows[0];
async function register(username, email, password) {
  setHub(false);
  const r = await post('/api/auth/register', { username, email, name: username, password });
  return r.status;
}

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = URL_;
  process.env.PG_SCHEMA = SCHEMA;
  ({ getPool } = await import('../server/db.js'));
  const { default: handler } = await import('../server/app.js');
  server = http.createServer(handler);
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  base = `http://127.0.0.1:${server.address().port}`;
  // The first account registered is made admin and active; every later one waits as pending.
  assert.equal(await register('first-admin', 'first-admin@stelic.com', 'first-admin-password'), 200);
});

after(async () => {
  setHub(false);
  if (skip) return;
  await new Promise(ok => server.close(ok));
  await getPool().query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await getPool().end();
});

for (const status of ['pending', 'rejected']) {
  test(`a ${status} account activated through the Hub loses the password its registrant chose`, { skip }, async () => {
    const email = `partner-${status}@stelic.com`, password = 'chosen-by-whoever-registered';
    assert.equal(await register(`squatter-${status}`, email, password), 202); // pending
    if (status === 'rejected') await getPool().query(`UPDATE users SET status='rejected' WHERE email_key=$1`, [email]);
    await getPool().query(`UPDATE users SET must_change_pw=true WHERE email_key=$1`, [email]);
    // Before: the registrant's password is right (the account is just not active yet).
    assert.equal((await post('/api/auth/login', { username: email, password })).status, 403);

    setHub(true); // the real person opens Milestone Center from the Hub
    const me = await fetch(base + '/api/auth/me', { headers: hubHeaders(email, 'admin') });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).isAdmin, true);
    const u = await userRow(email);
    assert.equal(u.status, 'active');
    assert.equal(u.must_change_pw, false);

    setHub(false); // Vercel (old mode) on the same database: the registrant's password no longer signs in
    for (const username of [email, `squatter-${status}`]) {
      const r = await post('/api/auth/login', { username, password });
      assert.equal(r.status, 401, `login as ${username}`);
    }
  });
}

test('an active account keeps its password when it opens through the Hub', { skip }, async () => {
  const before_ = await userRow('first-admin@stelic.com');
  setHub(true);
  assert.equal((await fetch(base + '/api/auth/me', { headers: hubHeaders('first-admin@stelic.com', 'staff') })).status, 200);
  const after_ = await userRow('first-admin@stelic.com');
  assert.equal(after_.is_admin, false); // the admin flag follows the Hub
  assert.equal(after_.pass_hash, before_.pass_hash);
  setHub(false);
  assert.equal((await post('/api/auth/login', { username: 'first-admin', password: 'first-admin-password' })).status, 200);
  await getPool().query(`UPDATE users SET is_admin=true WHERE email_key='first-admin@stelic.com'`);
});

test('a disabled account is never activated through the Hub', { skip }, async () => {
  const email = 'blocked@stelic.com';
  assert.equal(await register('blocked', email, 'blocked-password-1'), 202);
  await getPool().query(`UPDATE users SET status='disabled' WHERE email_key=$1`, [email]);
  setHub(true);
  assert.equal((await fetch(base + '/api/auth/me', { headers: hubHeaders(email, 'admin') })).status, 403);
  const u = await userRow(email);
  assert.equal(u.status, 'disabled');
  assert.equal(u.is_admin, false);
});

test('a pending account disabled while the Hub activates it stays disabled', { skip }, async () => {
  // The app reads the account (pending), then updates it. An admin disables it in between: the update must not win.
  const email = 'raced@stelic.com';
  assert.equal(await register('raced', email, 'raced-password-12'), 202);
  const admin = await getPool().connect();
  try {
    await admin.query(`SET search_path TO ${SCHEMA}`);
    await admin.query('BEGIN');
    await admin.query(`UPDATE users SET status='disabled' WHERE email_key=$1`, [email]); // holds the row lock, not committed
    setHub(true);
    const pending = fetch(base + '/api/auth/me', { headers: hubHeaders(email, 'admin') });
    // Wait until the app's UPDATE is blocked on that row lock, so its read saw the old 'pending' row.
    for (let i = 0; ; i++) {
      const w = await getPool().query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'UPDATE users SET name=%'`);
      if (w.rows[0].n > 0) break;
      if (i > 200) throw new Error('the app never reached its UPDATE');
      await new Promise(ok => setTimeout(ok, 25));
    }
    await admin.query('COMMIT');
    assert.equal((await pending).status, 403);
  } finally {
    await admin.query('ROLLBACK').catch(() => {});
    admin.release();
  }
  const u = await userRow(email);
  assert.equal(u.status, 'disabled');
  assert.equal(u.is_admin, false);
});

// Enable on the People page (behind the Hub the page is open to whoever the Hub says is an admin).
const asHubAdmin = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...hubHeaders('first-admin@stelic.com', 'admin') }, body: JSON.stringify(body) });

for (const status of ['pending', 'rejected']) {
  test(`Enable behind the Hub on a ${status} account does not keep the password its registrant chose`, { skip }, async () => {
    const email = `asked-${status}@stelic.com`, username = `asked-${status}`, password = 'chosen-on-the-old-site';
    assert.equal(await register(username, email, password), 202); // pending
    if (status === 'rejected') await getPool().query(`UPDATE users SET status='rejected' WHERE email_key=$1`, [email]);
    await getPool().query(`UPDATE users SET must_change_pw=true WHERE email_key=$1`, [email]);
    const asked = await userRow(email);

    setHub(true); // a Hub admin posts Enable for that row
    assert.equal((await asHubAdmin('/api/admin/users/' + asked.id, { action: 'enable' })).status, 200);
    assert.equal((await userRow(email)).status, 'active');

    setHub(false); // the old site on the same database: the registrant's password does not sign in
    for (const name of [email, username]) {
      assert.equal((await post('/api/auth/login', { username: name, password })).status, 401, `login as ${name}`);
    }
    const u = await userRow(email);
    assert.notEqual(u.pass_salt, asked.pass_salt);
    assert.notEqual(u.pass_hash, asked.pass_hash);
    assert.equal(u.must_change_pw, false);
  });
}

test('pending, then Disable, then Enable behind the Hub: the old password still does not sign in', { skip }, async () => {
  const email = 'asked-then-disabled@stelic.com', password = 'chosen-on-the-old-site';
  assert.equal(await register('asked-then-disabled', email, password), 202);
  const { id } = await userRow(email);
  setHub(true);
  assert.equal((await asHubAdmin('/api/admin/users/' + id, { action: 'disable' })).status, 200);
  assert.equal((await userRow(email)).status, 'disabled');
  assert.equal((await asHubAdmin('/api/admin/users/' + id, { action: 'enable' })).status, 200);
  assert.equal((await userRow(email)).status, 'active');
  setHub(false);
  assert.equal((await post('/api/auth/login', { username: email, password })).status, 401);
});

test('Enable behind the Hub leaves the password of an account that is already active alone', { skip }, async () => {
  const before_ = await userRow('first-admin@stelic.com');
  assert.equal(before_.status, 'active');
  setHub(true);
  assert.equal((await asHubAdmin('/api/admin/users/' + before_.id, { action: 'enable' })).status, 200);
  const after_ = await userRow('first-admin@stelic.com');
  assert.equal(after_.pass_salt, before_.pass_salt);
  assert.equal(after_.pass_hash, before_.pass_hash);
  setHub(false);
  assert.equal((await post('/api/auth/login', { username: 'first-admin', password: 'first-admin-password' })).status, 200);
});

test('outside the Hub, Enable works as before: the account keeps its password', { skip }, async () => {
  const email = 'old-site-person@stelic.com', password = 'their-own-password';
  setHub(false);
  const signIn = await post('/api/auth/login', { username: 'first-admin', password: 'first-admin-password' });
  assert.equal(signIn.status, 200);
  const cookie = signIn.headers.get('set-cookie').split(';')[0];
  const asAdmin = (id, action) => fetch(`${base}/api/admin/users/${id}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ action }) });
  const login = async () => (await post('/api/auth/login', { username: email, password })).status;

  assert.equal(await register('old-site-person', email, password), 202);
  const asked = await userRow(email);
  assert.equal((await asAdmin(asked.id, 'approve')).status, 200);
  assert.equal(await login(), 200);
  assert.equal((await asAdmin(asked.id, 'disable')).status, 200);
  assert.equal(await login(), 403);
  assert.equal((await asAdmin(asked.id, 'enable')).status, 200);
  assert.equal(await login(), 200); // the same password, after Disable and Enable
  const u = await userRow(email);
  assert.equal(u.pass_salt, asked.pass_salt);
  assert.equal(u.pass_hash, asked.pass_hash);
});

test('the email report prints each account with its status', { skip }, async () => {
  assert.equal(await register('still-waiting', 'still-waiting@stelic.com', 'still-waiting-pw'), 202);
  const child = spawn(process.execPath, ['scripts/email-report.mjs'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: URL_, PG_SCHEMA: SCHEMA }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const code = await new Promise(ok => child.on('exit', ok));
  assert.equal(code, 0, err);
  const lines = out.trim().split('\n');
  assert.equal(lines[0], 'email_key,username,status,is_admin,project_count');
  assert.ok(lines.includes('first-admin@stelic.com,first-admin,active,true,0'), out);
  assert.ok(lines.includes('blocked@stelic.com,blocked,disabled,false,0'), out);
  assert.ok(lines.includes('partner-pending@stelic.com,squatter-pending,active,true,0'), out);
  assert.ok(lines.includes('still-waiting@stelic.com,still-waiting,pending,false,0'), out);
});
