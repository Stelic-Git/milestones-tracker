// Unit tests for server/hub.js (running behind the Stelic Hub gate). No database needed.
//   npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hubMode, hubGateIgnored, readHubIdentity, projectAccess, canCreateProject, canSeeTeam, canSetZohoKey, normZohoKey } from '../server/hub.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Node hands headers to the app with lower-cased names, as the gate sends them.
const headers = (email, role, projects, name = 'Test Person') =>
  ({ 'x-hub-email': email, 'x-hub-name': name, 'x-hub-role': role, 'x-hub-projects': projects });
const who = (role, projects) => readHubIdentity(headers('person@stelic.com', role, projects));
const P436 = { zoho_key: 'ST-436' }, P500 = { zoho_key: 'ST-500' }, NOKEY = { zoho_key: null };

test('finds user by lower-cased email', () => {
  const id = readHubIdentity(headers('MBograd@Stelic.com ', 'staff', 'ST-436, st-500'));
  assert.equal(id.email, 'mbograd@stelic.com');
  assert.equal(id.name, 'Test Person');
  assert.equal(id.role, 'staff');
  assert.deepEqual(id.projects, ['ST-436', 'ST-500']);
  assert.equal(who('admin', '*').projects, '*');
});

test('reads the headers whatever their case', () => {
  const id = readHubIdentity({ 'X-Hub-Email': 'Ana@Stelic.com', 'X-Hub-Role': 'all', 'X-Hub-Projects': '*' });
  assert.equal(id.email, 'ana@stelic.com');
  assert.equal(id.name, 'ana@stelic.com'); // no name header: falls back to the email
});

test('decodes the percent-encoded name the gate sends', () => {
  assert.equal(readHubIdentity(headers('zoe@stelic.com', 'staff', 'ST-436', 'Zo%C3%AB%20Gon%C3%A7alves')).name, 'Zoë Gonçalves');
  assert.equal(readHubIdentity(headers('zoe@stelic.com', 'staff', 'ST-436', '%E0%A4%A')).name, '%E0%A4%A'); // bad sequence: raw text
});

test('returns null without headers', () => {
  assert.equal(readHubIdentity({}), null);
  assert.equal(readHubIdentity(undefined), null);
  assert.equal(readHubIdentity({ 'x-hub-role': 'admin', 'x-hub-projects': '*' }), null); // no email
  assert.equal(readHubIdentity(headers('a@stelic.com', '', '*')), null); // no role
  assert.equal(readHubIdentity(headers('a@stelic.com', 'superuser', '*')), null); // unknown role
  assert.equal(readHubIdentity(headers('not-an-email', 'staff', 'ST-436')), null);
});

test('projectAccess: staff on the project key reads it', () => {
  assert.equal(projectAccess(who('staff', 'ST-436'), null, P436), 'viewer');
  assert.equal(projectAccess(who('staff', 'ST-436'), null, P500), null);
  assert.equal(projectAccess(who('staff', 'ST-436'), null, NOKEY), null);
});

test('projectAccess: staff keeps an in-app editor role without the key', () => {
  assert.equal(projectAccess(who('staff', 'ST-436'), 'editor', P500), 'editor');
  assert.equal(projectAccess(who('staff', 'ST-436'), 'owner', NOKEY), 'owner');
  assert.equal(projectAccess(who('staff', 'ST-436'), 'editor', P436), 'editor'); // in-app edit beats the gate's read
});

test('projectAccess: all reads every project and keeps its own owner role', () => {
  assert.equal(projectAccess(who('all', '*'), null, P436), 'viewer');
  assert.equal(projectAccess(who('all', '*'), null, NOKEY), 'viewer');
  assert.equal(projectAccess(who('all', '*'), 'owner', P500), 'owner');
});

test('projectAccess: client reads only its key, never member roles', () => {
  assert.equal(projectAccess(who('client', 'ST-436'), null, P436), 'viewer');
  assert.equal(projectAccess(who('client', 'ST-436'), null, P500), null);
  assert.equal(projectAccess(who('client', 'ST-436'), 'owner', P500), null); // a member row does not count
  assert.equal(projectAccess(who('client', 'ST-436'), 'editor', P436), 'viewer'); // still read-only
  assert.equal(projectAccess(who('client', '*'), null, P436), null); // a client never sees everything
});

test('projectAccess: admin has full rights everywhere', () => {
  assert.equal(projectAccess(who('admin', '*'), null, P436), 'admin');
  assert.equal(projectAccess(who('admin', '*'), 'viewer', NOKEY), 'admin');
});

test('canCreateProject: admin and all only', () => {
  assert.equal(canCreateProject(who('admin', '*')), true);
  assert.equal(canCreateProject(who('all', '*')), true);
  assert.equal(canCreateProject(who('staff', 'ST-436')), false);
  assert.equal(canCreateProject(who('client', 'ST-436')), false);
  assert.equal(canCreateProject(null), false);
});

test('canSeeTeam: everyone but clients sees team, activity and people', () => {
  assert.equal(canSeeTeam(who('admin', '*')), true);
  assert.equal(canSeeTeam(who('all', '*')), true);
  assert.equal(canSeeTeam(who('staff', 'ST-436')), true);
  assert.equal(canSeeTeam(who('client', 'ST-436')), false);
  assert.equal(canSeeTeam(undefined), true); // without HUB_GATE there is no Hub identity: unchanged
});

// Run fn with these environment variables (undefined removes one), then put them back as they were.
function withEnv(vars, fn) {
  const set = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  const before = Object.keys(vars).map(k => [k, process.env[k]]);
  try { for (const [k, v] of Object.entries(vars)) set(k, v); return fn(); }
  finally { for (const [k, v] of before) set(k, v); }
}

test('hubMode is on only when HUB_GATE is 1', () => {
  withEnv({ HUB_GATE: undefined, VERCEL: undefined }, () => assert.equal(hubMode(), false));
  withEnv({ HUB_GATE: 'true', VERCEL: undefined }, () => assert.equal(hubMode(), false));
  withEnv({ HUB_GATE: '1', VERCEL: undefined }, () => assert.equal(hubMode(), true));
});

test('hubMode is never on at Vercel: HUB_GATE=1 with VERCEL set gives false', () => {
  withEnv({ HUB_GATE: '1', VERCEL: '1' }, () => { assert.equal(hubMode(), false); assert.equal(hubGateIgnored(), true); });
  withEnv({ HUB_GATE: '1', VERCEL: '' }, () => { assert.equal(hubMode(), true); assert.equal(hubGateIgnored(), false); }); // an empty value is not Vercel
  withEnv({ HUB_GATE: '1', VERCEL: undefined }, () => assert.equal(hubGateIgnored(), false));
  withEnv({ HUB_GATE: undefined, VERCEL: '1' }, () => { assert.equal(hubMode(), false); assert.equal(hubGateIgnored(), false); }); // plain Vercel, as before
});

test('the app writes one warning line at start-up when HUB_GATE=1 is set on Vercel, and none otherwise', () => {
  // Start-up is the moment server/app.js is loaded (a Vercel cold start, or node serve.mjs). No database is touched.
  const warnings = env => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./server/app.js')"],
      { cwd: ROOT, env: { ...process.env, HUB_GATE: '', VERCEL: '', DATABASE_URL: '', ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stderr.split('\n').filter(line => line.includes('HUB_GATE'));
  };
  assert.deepEqual(warnings({ HUB_GATE: '1', VERCEL: '1' }),
    ['HUB_GATE=1 is ignored on Vercel. Hub mode trusts the X-Hub-* headers, and nothing here removes forged ones, so the app keeps its own sign-in.']);
  assert.deepEqual(warnings({ HUB_GATE: '1' }), []);
  assert.deepEqual(warnings({ VERCEL: '1' }), []);
  assert.deepEqual(warnings({}), []);
});

test('canSetZohoKey: a new key must be a Zoho project the setter is on; * (admin, all) may set any', () => {
  const staff = who('staff', 'ST-1');
  assert.equal(canSetZohoKey(staff, 'ST-1', 'owner'), true);
  assert.equal(canSetZohoKey(staff, 'st-1 ', 'owner'), true); // compared normalized
  assert.equal(canSetZohoKey(staff, 'ST-2', 'owner'), false); // a typo or another client's project
  assert.equal(canSetZohoKey(who('all', '*'), 'ST-2', 'owner'), true);
  assert.equal(canSetZohoKey(who('admin', '*'), 'ST-2', 'admin'), true);
});

test('canSetZohoKey: owners and admins may clear the key; editors, viewers and clients may not change it', () => {
  assert.equal(canSetZohoKey(who('staff', 'ST-1'), '', 'owner'), true);
  assert.equal(canSetZohoKey(who('staff', ''), null, 'owner'), true);
  assert.equal(canSetZohoKey(who('admin', '*'), '  ', 'admin'), true);
  assert.equal(canSetZohoKey(who('staff', 'ST-1'), 'ST-1', 'editor'), false);
  assert.equal(canSetZohoKey(who('staff', 'ST-1'), '', 'editor'), false);
  assert.equal(canSetZohoKey(who('client', 'ST-1'), 'ST-1', 'viewer'), false);
  assert.equal(canSetZohoKey(who('client', 'ST-1'), 'ST-1', 'owner'), false); // never, whatever role is passed
  assert.equal(canSetZohoKey(who('client', 'ST-1'), '', 'owner'), false);
});

test('Zoho keys are compared normalized on both sides', () => {
  assert.equal(normZohoKey(' st-436 '), 'ST-436');
  assert.equal(normZohoKey('   '), null);
  assert.equal(projectAccess(who('staff', 'ST-1'), null, { zoho_key: ' st-1' }), 'viewer'); // typed by SQL during rollout
  assert.equal(projectAccess(who('client', 'ST-1'), null, { zoho_key: 'st-1 ' }), 'viewer');
  assert.equal(projectAccess(who('client', 'ST-1'), null, { zoho_key: 'ST-10' }), null);
});

test('a Hub client link sends client:<link id> as X-Hub-Email; only the client role may use that form', () => {
  const c = readHubIdentity(headers('client:42', 'client', 'ST-436', 'Acme%20Client'));
  assert.equal(c?.email, 'client:42');
  assert.equal(c?.name, 'Acme Client');
  assert.deepEqual(c?.projects, ['ST-436']);
  assert.equal(projectAccess(c, null, P436), 'viewer');
  assert.equal(projectAccess(c, null, P500), null);
  assert.equal(canSeeTeam(c), false);
  assert.equal(readHubIdentity(headers('client:42', 'staff', 'ST-436')), null); // staff, all and admin need an email
  assert.equal(readHubIdentity(headers('client:a@b.com', 'admin', '*')), null);
  assert.equal(readHubIdentity(headers('client:', 'client', 'ST-436')), null);
  assert.equal(readHubIdentity(headers('client:4 2', 'client', 'ST-436')), null);
});
