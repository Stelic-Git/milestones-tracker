// The static side of serve.mjs (the container's entry point). Starts it on port 0, where the system picks a free port,
// and reads the port from its start line; no database is touched.
//   npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
let child, base, errors = ''; // errors: what the server wrote to stderr

// Starts serve.mjs on port 0, outside the Hub and with no database. running gives its address once it is up.
function start() {
  const c = spawn(process.execPath, ['serve.mjs'], { cwd: ROOT, env: { ...process.env, PORT: '0', HOST: '127.0.0.1', HUB_GATE: '', DATABASE_URL: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const running = new Promise((ok, fail) => {
    let out = '';
    c.stdout.on('data', d => { out += d; const m = out.match(/running at http:\/\/localhost:(\d+)/); if (m) ok(`http://127.0.0.1:${m[1]}`); });
    c.on('exit', code => fail(new Error('serve.mjs exited with ' + code)));
  });
  return { child: c, running };
}

before(async () => {
  const s = start();
  child = s.child;
  child.stderr.on('data', d => { errors += d; });
  base = await s.running;
});
after(() => child?.kill());

test('a malformed URL gets 400 and the server keeps running', async () => {
  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400);
  assert.equal((await fetch(`${base}/`)).status, 200);
});

test('files outside public/ are never served: /package.json and /.env get the page', async () => {
  const page = await (await fetch(`${base}/`)).text();
  for (const p of ['/package.json', '/.env', '/.env.example', '/serve.mjs', '/server/app.js']) {
    const r = await fetch(base + p);
    assert.match(r.headers.get('content-type'), /^text\/html/, p);
    assert.equal(await r.text(), page, p); // the app page (public/index.html), not the file
  }
  assert.equal((await fetch(`${base}/..%2fpackage.json`)).status, 403);
});

test('PORT=0 means a free port picked by the system and named in the start line: two servers run side by side', async () => {
  const second = start();
  try {
    const other = await second.running;
    assert.notEqual(other, base);
    assert.equal((await fetch(`${other}/`)).status, 200);
    assert.equal((await fetch(`${base}/`)).status, 200);
  } finally { second.child.kill(); }
});

// Runs last, after the requests above. No database is configured here, so any look at one would be in the error log.
test('outside the Hub the server looks at no database when it starts or serves the page', () => {
  assert.doesNotMatch(errors, /database|Hub mode/i);
});
