// Run the Milestone Center on any Node host (your computer, a VM, Render, Databricks Apps...).
//   node serve.mjs          then open http://localhost:5180
// Reads settings from environment variables, or from a .env file next to this script.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { readFileSync, existsSync } from 'node:fs';
import { join, extname, normalize, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
// minimal .env loader (no dependency)
const envFile = join(ROOT, '.env');
if (existsSync(envFile)) for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (!m || process.env[m[1]] !== undefined) continue;
  process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const { default: handler, hubStartCheck } = await import('./server/app.js');
const PUBLIC = join(ROOT, 'public');
// PORT (or DATABRICKS_APP_PORT), 5180 when not set. PORT=0 means any free port, picked by the system: the tests start
// the server that way, so two runs never ask for the same number. The start line names the port really in use.
const WANTED = process.env.PORT || process.env.DATABRICKS_APP_PORT;
const PORT = WANTED === '0' ? 0 : Number(WANTED) || 5180;
const HOST = process.env.HOST || (process.env.DATABRICKS_APP_PORT ? '0.0.0.0' : '127.0.0.1');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };

const server = http.createServer(async (req, res) => {
  try { // one bad request must never end the process (an unhandled rejection here would stop the whole app)
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await handler(req, res);
    let path; try { path = decodeURIComponent(url.pathname); } catch { res.writeHead(400).end(); return; } // malformed %-sequence
    let file = normalize(join(PUBLIC, path));
    if (!(file + sep).startsWith(PUBLIC + sep)) { res.writeHead(403).end(); return; } // only files inside public/
    let ok = false; try { ok = (await stat(file)).isFile(); } catch {}
    if (!ok) file = join(PUBLIC, 'index.html');
    res.writeHead(200, { 'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(await readFile(file));
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(PORT, HOST, () => {
  console.log(`Stelic Milestone Center running at http://localhost:${server.address().port}  (Ctrl+C to stop)`);
  hubStartCheck(); // behind the Stelic Hub: say in the log, now, if sql/2026-12-hub.sql was not run (nothing happens outside the Hub)
});
