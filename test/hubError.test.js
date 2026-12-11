// The app's general error, behind the Hub and outside it (server/app.js): what the browser gets when a request fails
// with anything that is not one of the app's own refusals. Outside the Hub it sends the reader to the server logs, as
// it always did. Behind the Hub every viewer, a client too, reads it and has no logs to look at, so it is one plain
// sentence. In both modes the status is 500, the fault goes to the server log and none of it to the browser.
// No database is needed: the fault here is made up (the answer cannot be written at the first try) and the handler is
// called as Vercel calls it. The real fault, a database that drops after a good start, is in
// hubDatabaseDrops.pg.test.js.
//   npm test
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const HUB_ERROR = 'Milestone Center could not answer just now. Try again in a few minutes. If it stays, tell the Reporting & Analytics team.';
const OLD_ERROR = 'Server error. Check the server logs.';
const CLIENT = { 'x-hub-email': 'client:42', 'x-hub-name': 'Acme%20team', 'x-hub-role': 'client', 'x-hub-projects': 'ST-1' };

delete process.env.VERCEL; // hub mode is never on where VERCEL is set
const { default: handler } = await import('../server/app.js');
const realError = console.error;
after(() => { console.error = realError; delete process.env.HUB_GATE; });

// One request whose answer cannot be written at the first try: what the browser gets, and what the app wrote to its log.
async function failing(hubGate, req) {
  if (hubGate) process.env.HUB_GATE = '1'; else delete process.env.HUB_GATE;
  const fault = new Error('connect ECONNREFUSED 127.0.0.1:5432'), logged = [];
  let first = true;
  const res = { setHeader() { if (first) { first = false; throw fault; } }, end(body) { this.body = body; } };
  console.error = (...a) => { logged.push(...a); };
  try { await handler(req, res); } finally { console.error = realError; }
  return { status: res.statusCode, body: res.body, logged, fault };
}

test('behind the Hub a request that fails for any other reason answers 500 with one plain sentence and no detail', async () => {
  const r = await failing(true, { url: '/api/auth/me', method: 'GET', headers: CLIENT }); // a client link: no database is asked
  assert.equal(r.status, 500);
  assert.equal(r.body, JSON.stringify({ error: HUB_ERROR })); // the whole answer: nothing of the fault is in it
  assert.deepEqual(r.logged, [r.fault], 'the fault goes to the server log, as before');
});

test('outside the Hub the general error is as it always was', async () => {
  const r = await failing(false, { url: '/api/health', method: 'GET', headers: {} });
  assert.equal(r.status, 500);
  assert.equal(r.body, JSON.stringify({ error: OLD_ERROR }));
  assert.deepEqual(r.logged, [r.fault], 'the fault goes to the server log, as before');
});
