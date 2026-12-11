// The page (public/index.html) has no build step and no browser test. A few of its decisions are small functions;
// this file takes those functions out of the page's own script (the file in this repository, nothing else) and runs
// each in a context that holds only what the test hands it: nothing at all for most, a few stand-ins for the rest. So
// a function that starts to lean on more of the page fails here. No browser and no database needed.
//   npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

// One top-level function of the page, by name: from "function name(" at the start of a line to the first line that is
// only "}". It sees what is in context and nothing else of the page.
function pageFunction(name, context = {}) {
  const m = page.match(new RegExp(`^function ${name}\\([^)]*\\)\\{\\n[\\s\\S]*?\\n\\}$`, 'm'));
  assert.ok(m, `function ${name} was not found in public/index.html`);
  return runInNewContext(`(${m[0]})`, context);
}

const adminRow = pageFunction('adminRow');
const ID = '11111111-2222-3333-4444-555555555555';
const person = (status, is_admin = false) => ({ id: ID, status, is_admin });
const buttons = html => [...html.matchAll(/data-adm="([a-z_]+)"/g)].map(m => m[1]);

test('People page behind the Hub: a pending or rejected row is "Asked on the old site" and has no Enable', () => {
  for (const status of ['pending', 'rejected']) {
    const { label, acts } = adminRow(person(status), true, false);
    assert.equal(label, 'Asked on the old site', status);
    assert.deepEqual(buttons(acts), [], status);
  }
});

test('People page behind the Hub: Enable stays for a disabled row, Disable for an active one', () => {
  const disabled = adminRow(person('disabled'), true, false);
  assert.equal(disabled.label, 'Disabled');
  assert.equal(disabled.acts.trim(), `<button class="btn small" data-adm="enable" data-uid="${ID}">Enable</button>`);
  assert.equal(adminRow(person('active'), true, false).label, 'Active');
  assert.deepEqual(buttons(adminRow(person('active'), true, false).acts), ['disable']);
  assert.deepEqual(buttons(adminRow(person('active', true), true, true).acts), []); // your own row: nothing to press
});

test('Admin page outside the Hub is as it was: every status keeps its label and its buttons', () => {
  const row = (status, is_admin, self) => { const { label, acts } = adminRow(person(status, is_admin), false, self); return [label, ...buttons(acts)]; };
  assert.deepEqual(row('pending', false, false), ['Pending', 'approve', 'approve_admin', 'reject']);
  assert.deepEqual(row('rejected', false, false), ['Rejected', 'enable', 'reset_password']);
  assert.deepEqual(row('disabled', false, false), ['Disabled', 'enable', 'reset_password']);
  assert.deepEqual(row('disabled', true, false), ['Disabled', 'enable', 'remove_admin', 'reset_password']);
  assert.deepEqual(row('active', false, false), ['Active', 'disable', 'make_admin', 'reset_password']);
  assert.deepEqual(row('active', true, false), ['Active', 'disable', 'remove_admin', 'reset_password']);
  assert.deepEqual(row('active', true, true), ['Active', 'reset_password']); // your own row
  // The exact text of one row, so a change in the markup is seen too.
  assert.equal(adminRow(person('pending'), false, false).acts,
    `<button class="btn small primary" data-adm="approve" data-uid="${ID}">Approve</button> <button class="btn small" data-adm="approve_admin" data-uid="${ID}">Approve as admin</button> <button class="btn small danger" data-adm="reject" data-uid="${ID}">Reject</button>`);
});

// Behind the Hub the server can say it is not ready: /api/health answers 503 with a reason (a missed SQL step, or a
// database that is away). The page then shows the reason; any other answer is handled as before.
const REASON = 'Hub mode is on but sql/2026-12-hub.sql has not been run on this database.';
const notReady = { app: 'stelic-milestone-center', ok: false, backend: 'lakebase', hubMode: true, reason: REASON };
const hubDownReason = pageFunction('hubDownReason');

test('the page takes "not ready" only from the app\'s own 503 behind the Hub', () => {
  assert.equal(hubDownReason(503, notReady), notReady.reason);
  // Everything else is not that answer.
  assert.equal(hubDownReason(200, { app: 'stelic-milestone-center', ok: true, backend: 'lakebase', hubMode: true }), ''); // behind the Hub, ready
  assert.equal(hubDownReason(200, { app: 'stelic-milestone-center', ok: true, backend: 'lakebase' }), '');                // outside the Hub
  assert.equal(hubDownReason(503, null), '');                                  // a 503 with no JSON
  assert.equal(hubDownReason(503, { error: 'Service Unavailable' }), '');      // some proxy's 503
  assert.equal(hubDownReason(503, { ...notReady, app: 'another-app' }), '');
  assert.equal(hubDownReason(503, { ...notReady, hubMode: undefined }), '');
  assert.equal(hubDownReason(503, { ...notReady, reason: undefined }), '');
  assert.equal(hubDownReason(500, notReady), '');
});

// The rest of that path leans on the page: the card (S, esc), render() (the page's #app element) and the start-up
// code (fetch, the stores). Each runs with stand-ins for exactly those.
const esc = runInNewContext(`(${page.match(/^const esc = (.*);$/m)[1]})`);
const SIGN_IN = 'Sign-in is through the Stelic Hub. Open Milestone Center from Project dashboards in the Hub.';
const card = S => pageFunction('hubOutHTML', { S, esc })();
const cardText = html => html.match(/<h2>.*<\/p>/)[0];

test('the not-ready card has its own heading and shows the server\'s reason; the sign-in card is as it was', () => {
  assert.equal(cardText(card({ hubDown: REASON, hubError: '' })), `<h2>Milestone Center is not ready</h2><p class="sub">${REASON}</p>`);
  assert.equal(cardText(card({ hubDown: 'a <b>reason</b>', hubError: 'Not signed in' })), '<h2>Milestone Center is not ready</h2><p class="sub">a &lt;b&gt;reason&lt;/b&gt;</p>');
  // Not down: what a person sees who opens the app outside the Hub, or whose account is blocked.
  assert.equal(cardText(card({ hubDown: '', hubError: '' })), `<h2>Open it from the Stelic Hub</h2><p class="sub">${SIGN_IN}</p>`);
  assert.equal(cardText(card({ hubDown: '', hubError: 'Not signed in' })), `<h2>Open it from the Stelic Hub</h2><p class="sub">${SIGN_IN}</p>`);
  assert.equal(cardText(card({ hubDown: '', hubError: 'Your account has been disabled.' })), '<h2>Open it from the Stelic Hub</h2><p class="sub">Your account has been disabled.</p>');
});

test('render shows the not-ready card before anything else on the page', () => {
  // Everything else is loaded and a person is signed in: the card still wins, and nothing else of the page is asked for.
  const app = { dataset: {}, innerHTML: '' };
  const S = { hubDown: REASON, hubMode: true, store: {}, loaded: true, authChecked: true, user: { isAdmin: true }, view: 'home' };
  pageFunction('render', { S, $: what => (what === '#app' ? app : null), hubOutHTML: () => 'the card' })();
  assert.deepEqual([app.dataset.view, app.innerHTML], ['hubdown', 'the card']);
  // Not down and nothing loaded yet: the loading view, as before.
  const app2 = { dataset: {}, innerHTML: '' };
  pageFunction('render', { S: { hubDown: '', store: null }, $: what => (what === '#app' ? app2 : null) })();
  assert.equal(app2.dataset.view, 'loading');
});

// The page's start-up code, from "(async function boot(){" to its closing line, run once with the given answer of
// /api/health. It gives the page's state afterwards and what was done: each render, and which store was started.
async function boot(answer) {
  const m = page.match(/^\((async function boot\(\)\{\n[\s\S]*?\n\})\)\(\);$/m);
  assert.ok(m, 'the start-up code was not found in public/index.html');
  const S = { hubMode: false, hubDown: '' }, did = [], asked = [];
  class ApiStore {} class LocalStore {} class DbStore {}
  await runInNewContext(`(${m[1]})`, {
    S, hubDownReason, ApiStore, LocalStore, DbStore, location: { protocol: 'https:' }, window: {},
    render: () => did.push('render'), startWith: store => did.push(`start ${store.constructor.name}`),
    fetch: async url => { asked.push(url); return answer; },
    setTimeout: fn => fn(), // the page waits two seconds for another kind of host; a test does not
  })();
  assert.deepEqual(asked, ['/api/health']);
  return { hubMode: S.hubMode, hubDown: S.hubDown, did };
}
const answer = (status, json) => ({ status, ok: status >= 200 && status < 300, json: async () => { if (json === undefined) throw new SyntaxError('not JSON'); return json; } });

test('start-up: a "not ready" answer from health shows the reason and starts nothing', async () => {
  assert.deepEqual(await boot(answer(503, notReady)), { hubMode: true, hubDown: REASON, did: ['render', 'render'] });
});

test('start-up: every other answer from health is handled as before', async () => {
  // The app's own server, outside the Hub and behind it: the page works with the server.
  const ours = { app: 'stelic-milestone-center', ok: true, backend: 'lakebase' };
  assert.deepEqual(await boot(answer(200, ours)), { hubMode: false, hubDown: '', did: ['render', 'start ApiStore'] });
  assert.deepEqual(await boot(answer(200, { ...ours, hubMode: true })), { hubMode: true, hubDown: '', did: ['render', 'start ApiStore'] });
  // No server of ours answers there: the page runs on its own in the browser. A 503 from anything else is one of these.
  for (const other of [answer(503), answer(503, { error: 'Service Unavailable' }), answer(503, { ...notReady, hubMode: undefined }), answer(404, {}), answer(500, notReady), answer(200, { app: 'another-app' })]) {
    assert.deepEqual(await boot(other), { hubMode: false, hubDown: '', did: ['render', 'start LocalStore'] }, `health ${other.status}`);
  }
});
