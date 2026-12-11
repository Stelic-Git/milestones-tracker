// Stelic Milestone Center API. One handler used by Vercel (api/[...path].js) and by serve.mjs (local or any Node host).
import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { q, tx, hasZohoKey } from './db.js';
import { hubMode, hubGateIgnored, readHubIdentity, projectAccess, canCreateProject, canSeeTeam, canSetZohoKey, normZohoKey } from './hub.js';

// One line in the log at start-up (a Vercel cold start) when HUB_GATE=1 was set on Vercel, where hubMode() ignores it.
if (hubGateIgnored()) console.warn('HUB_GATE=1 is ignored on Vercel. Hub mode trusts the X-Hub-* headers, and nothing here removes forged ones, so the app keeps its own sign-in.');

const scrypt = promisify(scryptCb);
const SESSION_DAYS = 14;
const MAX_BODY = 25 * 1024 * 1024;
const COOKIE = 'smc_session';
const EDIT = new Set(['owner', 'editor', 'admin']);
const MANAGE = new Set(['owner', 'admin']);
const ADMIN_USERNAMES = new Set((process.env.ADMIN_USERNAMES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
const DB_AWAY = 'Milestone Center cannot reach its database right now. Try again in a few minutes.'; // what a viewer behind the Hub reads
const HUB_ERROR = 'Milestone Center could not answer just now. Try again in a few minutes. If it stays, tell the Reporting & Analytics team.'; // the same, for any other fault
const HUB_SQL_MISSING = 'Hub mode is on but sql/2026-12-hub.sql has not been run on this database.';

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const safeId = id => typeof id === 'string' && /^[A-Za-z0-9_.~-]{1,200}$/.test(id) && !/^\.+$/.test(id);
const isUuid = s => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/* ---------------- helpers ---------------- */
function send(res, code, obj) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
async function readBody(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body; // Vercel pre-parsed
  if (typeof req.body === 'string') { try { return JSON.parse(req.body || '{}'); } catch { fail(400, 'Invalid JSON'); } }
  // Behind the Hub a body over the limit is read to its end and dropped, and only then refused: the hub-gate in front
  // passes on only an answer that comes after the whole body, so an answer sent early reaches the person as "This
  // dashboard is not answering" and they try the same file again. Outside the Hub the request is refused and closed
  // at once, as it always was.
  const drain = hubMode();
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
      else if (drain) chunks.length = 0; // keep reading, keep nothing
      else { reject(new HttpError(413, 'Upload too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new HttpError(413, 'Upload too large'));
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}
function getCookie(req, name) { const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '=')); return m ? decodeURIComponent(m.slice(name.length + 1)) : null; }
const sha = s => createHash('sha256').update(s).digest('hex');
async function hashPassword(pw, salt) { salt = salt || randomBytes(16).toString('hex'); return { salt, hash: (await scrypt(pw, salt, 64)).toString('hex') }; }
async function checkPassword(pw, u) { const k = await scrypt(pw, u.pass_salt, 64); const w = Buffer.from(u.pass_hash, 'hex'); return w.length === k.length && timingSafeEqual(w, k); }
function isHttps(req) { return (req.headers['x-forwarded-proto'] || '').split(',')[0] === 'https' || !!req.socket?.encrypted; }
function setCookie(req, res, value, maxAge) {
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`);
}
async function startSession(req, res, userId) {
  const token = randomBytes(32).toString('hex');
  await q(`INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '${SESSION_DAYS} days')`, [sha(token), userId]);
  setCookie(req, res, token, SESSION_DAYS * 86400);
}
async function sessionUser(req) {
  if (hubMode()) return hubUser(req);
  const t = getCookie(req, COOKIE); if (!t) return null;
  const r = await q(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()`, [sha(t)]);
  const u = r.rows[0];
  return u && u.status === 'active' ? u : null;
}
/* Behind the Hub nobody signs in with a password, and old mode (Vercel) may still run on the same database, where
   anyone can ask for an account in a colleague's name with a password of their own. So every place where hub mode
   makes an account active uses hubActivate: a first visit through the Hub (hubUser) and Enable on the People page.
   An account that was not active also gets a fresh random salt and hash that nobody knows (noPassword) and loses
   must_change_pw, so the password its registrant chose never works. An account that is already active keeps its
   password. s and h are the numbers of the salt and hash parameters in the statement. */
const noPassword = () => ({ salt: randomBytes(16).toString('hex'), hash: randomBytes(64).toString('hex') });
const hubActivate = (s, h) => `status='active',
        pass_salt=CASE WHEN status<>'active' THEN $${s} ELSE pass_salt END,
        pass_hash=CASE WHEN status<>'active' THEN $${h} ELSE pass_hash END,
        must_change_pw=CASE WHEN status<>'active' THEN false ELSE must_change_pw END`;
/* Behind the Stelic Hub (HUB_GATE=1): the gate has signed the person in; take who they are from its X-Hub-* headers.
   Staff are matched to their account by email (created on first visit); clients get a read-only user that is never stored. */
async function hubUser(req) {
  const hub = readHubIdentity(req.headers); if (!hub) return null;
  if (hub.role === 'client') return { id: null, username: hub.email, name: hub.name, email: hub.email, is_admin: false, must_change_pw: false, status: 'active', hub };
  const isAdmin = hub.role === 'admin';
  let u = (await q(`SELECT * FROM users WHERE email_key=$1`, [hub.email])).rows[0] || await createHubUser(hub, isAdmin);
  const DISABLED = 'Your account has been disabled. Contact a Milestone Center administrator.';
  if (u.status === 'disabled') fail(403, DISABLED);
  // The Hub decides who gets in, so a pending or rejected request becomes active; name and admin flag follow the Hub.
  // Whoever registered that request chose its password, so activation also replaces it (hubActivate, above; Enable on
  // the People page does the same). An active account keeps its password.
  // A disabled account is never activated here, even one disabled after the read above: only Enable does that.
  // last_login (shown on the Admin page) is refreshed at most once an hour.
  const stale = !u.last_login || Date.now() - new Date(u.last_login).getTime() > 3600e3;
  if (u.name !== hub.name || u.is_admin !== isAdmin || u.status !== 'active' || stale) {
    const { salt, hash } = noPassword();
    u = (await q(`UPDATE users SET name=$2, is_admin=$3, last_login=now(), ${hubActivate(4, 5)}
      WHERE id=$1 AND status<>'disabled' RETURNING *`, [u.id, hub.name, isAdmin, salt, hash])).rows[0];
    if (!u) fail(403, DISABLED);
  }
  return { ...u, hub };
}
async function createHubUser(hub, isAdmin, addedBy = null) {
  const base = (hub.email.split('@')[0].replace(/[^a-z0-9._-]/g, '') || 'user').slice(0, 28);
  const { salt, hash } = noPassword(); // sign-in is through the Hub
  for (let n = 1; n <= 50; n++) {
    const username = n === 1 ? base : base + n; // username from the email, made unique with a number
    const r = await q(`INSERT INTO users(username,username_key,email,email_key,name,pass_salt,pass_hash,status,is_admin,approved_at)
      VALUES($1,$1,$2,$2,$3,$4,$5,'active',$6,now()) ON CONFLICT DO NOTHING RETURNING *`, [username, hub.email, hub.name, salt, hash, isAdmin]);
    if (r.rows[0]) {
      if (addedBy) await audit(addedBy.user, addedBy.projectId, 'account_added_by_email', { email: hub.email });
      else await audit(r.rows[0], null, 'account_created_from_hub', { email: hub.email, role: hub.role });
      return r.rows[0];
    }
    const same = (await q(`SELECT * FROM users WHERE email_key=$1`, [hub.email])).rows[0];
    if (same) return same; // a parallel request created it first
  }
  fail(500, 'Could not create an account for ' + hub.email);
}
/* Behind the Hub, an owner or administrator can add a colleague to a project by email before that colleague has ever
   opened Milestone Center. The account is made now, the same way a first visit makes it (createHubUser: active, no usable
   password, not an administrator); their first visit through the Hub finds it by email and sets their real name and
   administrator rights from the Hub. Only in hub mode: in old mode accounts come from Register and approval.
   A request made on the old site (pending or rejected) is not activated here, and a disabled account stays disabled. */
const EMAIL_RE = /^[^@\s:]+@[^@\s]+\.[^@\s]+$/;
const nameFromEmail = e => e.split('@')[0].split(/[._-]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ').slice(0, 80) || e;
async function addMemberByEmail(req, res, me, id) {
  if (!me.hub) fail(404, 'Adding people by email works only behind the Stelic Hub.');
  const role = await roleOf(me, id); if (!role) fail(404, 'Project not found, or you are not a member of it.');
  if (!MANAGE.has(role)) fail(403, 'Only project owners can change the team.');
  const b = await readBody(req);
  const email = String(b.email || '').trim().toLowerCase();
  const nr = b.role;
  if (!EMAIL_RE.test(email) || email.length > 254) fail(400, 'Enter a valid work email.');
  if (!['owner', 'editor', 'viewer'].includes(nr)) fail(400, 'Role must be owner, editor or viewer.');
  let u = (await q(`SELECT * FROM users WHERE email_key=$1`, [email])).rows[0];
  if (u && u.status === 'disabled') fail(400, 'That person is disabled in Milestone Center. An administrator can Enable them on the Admin page.');
  if (u && u.status !== 'active') fail(400, 'That person asked for access on the old site. They get in by opening Milestone Center from the Stelic Hub; add them after that.');
  const created = !u;
  if (!u) u = await createHubUser({ email, name: nameFromEmail(email), role: 'staff' }, false, { user: me, projectId: id });
  const cur = (await q(`SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2`, [id, u.id])).rows[0];
  if (cur) fail(409, 'That person is already on this project. Change their role in the list.');
  await q(`INSERT INTO project_members(project_id,user_id,role,added_by) VALUES($1,$2,$3,$4) ON CONFLICT (project_id,user_id) DO NOTHING`, [id, u.id, nr, me.id]);
  await audit(me, id, 'member_added', { user: u.username, role: nr });
  return send(res, 200, { ok: true, id: u.id, created });
}
async function audit(user, projectId, action, detail) {
  await q(`INSERT INTO audit_log(user_id,username,project_id,action,detail) VALUES($1,$2,$3,$4,$5)`,
    [user?.id || null, user?.username || null, projectId || null, action, detail ? JSON.stringify(detail) : null]).catch(() => {});
}
async function roleOf(user, projectId) {
  if (user.hub) {
    const r = await q(`SELECT p.zoho_key, pm.role FROM projects p LEFT JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$2 WHERE p.id=$1`, [projectId, user.id]);
    return r.rows[0] ? projectAccess(user.hub, r.rows[0].role, r.rows[0]) : null;
  }
  if (user.is_admin) return 'admin';
  const r = await q(`SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2`, [projectId, user.id]);
  return r.rows[0]?.role || null;
}
async function needRole(user, projectId, set, what) {
  const role = await roleOf(user, projectId);
  if (!role) fail(404, 'Project not found, or you are not a member of it.');
  if (!set.has(role)) fail(403, `You need ${what} access to this project. Ask a project owner.`);
  return role;
}
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, email: u.email, isAdmin: u.is_admin, mustChangePw: u.must_change_pw });
function projectOut(row) {
  const d = row.data || {};
  return { ...d, id: row.id, name: row.name, code: row.code || '', zohoKey: row.zoho_key || '', createdAt: row.created_at, createdBy: row.created_by_name || '', updatedAt: row.updated_at, updatedBy: row.updated_by_name || '', myRole: row.my_role, memberCount: Number(row.member_count || 0) };
}
function uploadOut(row) { return { ...row.data, id: row.id, projectId: row.project_id, uploadedBy: row.uploaded_by_name || row.data.uploadedBy || '', uploadedAt: row.uploaded_at }; }
const PROJECT_COLS = new Set(['id', 'name', 'code', 'zohoKey', 'myRole', 'memberCount', 'createdBy', 'createdAt', 'updatedBy', 'updatedAt']);

/* Behind the Hub every project call needs projects.zoho_key, which sql/2026-12-hub.sql adds. When that step was missed
   and the app's role may not alter the tables, the app used to look healthy while every project call answered 500.
   hubProblem() gives the reason hub mode cannot work yet, or null. While there is a reason the look at the database is
   made again on every call, so running the SQL file mends the app with no restart; once it has passed it is not made
   again. Each reason is written to the log once. serve.mjs calls hubStartCheck() when the server starts, so a missed
   step is in the log from the first minute; /api/health answers 503 with the reason until it is gone. */
let hubReady = false, hubLogged = null;
async function hubProblem() {
  if (hubReady) return null;
  let reason = HUB_SQL_MISSING, detail = HUB_SQL_MISSING;
  try { if (await hasZohoKey()) { hubReady = true; return null; } }
  catch (err) { reason = DB_AWAY; detail = err; } // the look itself failed: the database is away or not set up
  if (hubLogged !== reason) { hubLogged = reason; console.error(detail); }
  return reason;
}
export function hubStartCheck() { if (hubMode()) hubProblem(); }

/* ---------------- routes ---------------- */
async function route(req, res, url) {
  const p = url.pathname.replace(/\/+$/, ''), m = req.method;
  if (p === '/api/health') {
    const health = { app: 'stelic-milestone-center', ok: true, backend: 'lakebase' };
    if (!hubMode()) return send(res, 200, health); // outside the Hub: as it always was, with no look at the database
    const reason = await hubProblem();
    return reason ? send(res, 503, { ...health, ok: false, hubMode: true, reason }) : send(res, 200, { ...health, hubMode: true });
  }
  if (hubMode() && ['/api/auth/register', '/api/auth/login', '/api/auth/password'].includes(p)) fail(404, 'Sign-in is through the Stelic Hub.');
  if (hubMode() && p === '/api/auth/logout') return send(res, 200, { redirect: '/_hub/logout' });

  /* ----- accounts ----- */
  if (p === '/api/auth/register' && m === 'POST') {
    const b = await readBody(req);
    const username = String(b.username || '').trim(), key = username.toLowerCase();
    const email = String(b.email || '').trim(), emailKey = email.toLowerCase();
    const name = String(b.name || '').trim().slice(0, 80);
    if (!/^[a-z0-9._-]{3,32}$/.test(key)) fail(400, 'Usernames are 3 to 32 characters: letters, numbers, dots, dashes or underscores.');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'Enter a valid work email.');
    if (!name) fail(400, 'Enter your full name.');
    if (typeof b.password !== 'string' || b.password.length < 10) fail(400, 'Use at least 10 characters for the password.');
    const { salt, hash } = await hashPassword(b.password);
    const out = await tx(async c => {
      await c.query('LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE');
      const dup = await c.query(`SELECT username_key, email_key FROM users WHERE username_key=$1 OR email_key=$2`, [key, emailKey]);
      if (dup.rows.some(r => r.username_key === key)) fail(409, 'That username is taken. Pick another.');
      if (dup.rows.length) fail(409, 'An account with this email already exists. Sign in, or ask an administrator.');
      const first = (await c.query(`SELECT count(*)::int AS n FROM users`)).rows[0].n === 0;
      const auto = first || ADMIN_USERNAMES.has(key);
      const r = await c.query(`INSERT INTO users(username,username_key,email,email_key,name,pass_salt,pass_hash,status,is_admin,approved_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`, [username, key, email, emailKey, name, salt, hash, auto ? 'active' : 'pending', auto, auto ? new Date() : null]);
      return { u: r.rows[0], first, auto };
    });
    await audit(out.u, null, out.auto ? 'account_created_admin' : 'access_requested', { username, email });
    if (out.auto) { await startSession(req, res, out.u.id); return send(res, 200, { ...publicUser(out.u), firstAdmin: out.first }); }
    return send(res, 202, { pending: true });
  }
  if (p === '/api/auth/login' && m === 'POST') {
    const b = await readBody(req);
    const key = String(b.username || '').trim().toLowerCase();
    const r = await q(`SELECT * FROM users WHERE username_key=$1 OR email_key=$1`, [key]);
    const u = r.rows[0];
    if (u && u.locked_until && new Date(u.locked_until) > new Date()) fail(429, 'Too many failed attempts. Wait 15 minutes and try again.');
    if (!u || typeof b.password !== 'string' || !(await checkPassword(b.password, u))) {
      if (u) await q(`UPDATE users SET failed_logins=failed_logins+1, locked_until=CASE WHEN failed_logins+1>=8 THEN now()+interval '15 minutes' ELSE locked_until END WHERE id=$1`, [u.id]);
      fail(401, 'Username or password is incorrect.');
    }
    if (u.status === 'pending') fail(403, 'Your account is waiting for administrator approval.');
    if (u.status === 'rejected') fail(403, 'Your access request was not approved. Contact a Milestone Center administrator.');
    if (u.status === 'disabled') fail(403, 'Your account has been disabled. Contact a Milestone Center administrator.');
    await q(`UPDATE users SET failed_logins=0, locked_until=NULL, last_login=now() WHERE id=$1`, [u.id]);
    await startSession(req, res, u.id);
    return send(res, 200, publicUser(u));
  }
  if (p === '/api/auth/logout' && m === 'POST') {
    const t = getCookie(req, COOKIE); if (t) await q(`DELETE FROM sessions WHERE token_hash=$1`, [sha(t)]);
    setCookie(req, res, '', 0);
    return send(res, 200, { ok: true });
  }

  const me = await sessionUser(req);
  if (p === '/api/auth/me') {
    if (!me) return send(res, 401, { error: 'Not signed in' });
    if (me.hub) return send(res, 200, { ...publicUser(me), mustChangePw: false, pendingCount: 0, hubMode: true, hubRole: me.hub.role, canCreateProjects: canCreateProject(me.hub) });
    const pend = me.is_admin ? (await q(`SELECT count(*)::int AS n FROM users WHERE status='pending'`)).rows[0].n : 0;
    return send(res, 200, { ...publicUser(me), pendingCount: pend });
  }
  if (!me) fail(401, 'Sign in first.');

  if (p === '/api/auth/password' && m === 'POST') {
    const b = await readBody(req);
    if (!me.must_change_pw && !(await checkPassword(String(b.current || ''), me))) fail(400, 'Your current password is incorrect.');
    if (typeof b.next !== 'string' || b.next.length < 10) fail(400, 'Use at least 10 characters for the new password.');
    const { salt, hash } = await hashPassword(b.next);
    await q(`UPDATE users SET pass_salt=$1, pass_hash=$2, must_change_pw=false WHERE id=$3`, [salt, hash, me.id]);
    await q(`DELETE FROM sessions WHERE user_id=$1 AND token_hash<>$2`, [me.id, sha(getCookie(req, COOKIE) || '')]);
    await audit(me, null, 'password_changed');
    return send(res, 200, { ok: true });
  }

  /* ----- people search (to add project members) ----- */
  if (p === '/api/users' && m === 'GET') {
    if (!canSeeTeam(me.hub)) fail(403, 'Not available with a client link.');
    const s = `%${(url.searchParams.get('q') || '').trim().toLowerCase()}%`;
    const r = await q(`SELECT id, username, name, email FROM users WHERE status='active' AND (username_key LIKE $1 OR lower(name) LIKE $1 OR email_key LIKE $1) ORDER BY name LIMIT 20`, [s]);
    return send(res, 200, r.rows);
  }

  /* ----- administration ----- */
  if (p.startsWith('/api/admin/')) {
    if (!me.is_admin) fail(403, 'Administrators only.');
    if (p === '/api/admin/users' && m === 'GET') {
      const r = await q(`SELECT u.id,u.username,u.name,u.email,u.status,u.is_admin,u.created_at,u.approved_at,u.last_login,a.username AS approved_by_name,
          (SELECT count(*) FROM project_members pm WHERE pm.user_id=u.id)::int AS projects
        FROM users u LEFT JOIN users a ON a.id=u.approved_by ORDER BY (u.status='pending') DESC, u.created_at DESC`);
      return send(res, 200, r.rows);
    }
    const mm = p.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (mm && m === 'POST') {
      const id = mm[1]; if (!isUuid(id)) fail(400, 'Invalid user');
      const { action } = await readBody(req);
      // Behind the Hub, approvals, passwords and admin rights come from the Hub; only the local Disable / Enable switch stays.
      if (hubMode() && !['disable', 'enable'].includes(action)) fail(400, 'People come from the Stelic Hub. Only Disable and Enable work here.');
      const t = (await q(`SELECT * FROM users WHERE id=$1`, [id])).rows[0]; if (!t) fail(404, 'User not found');
      const admins = (await q(`SELECT count(*)::int AS n FROM users WHERE is_admin AND status='active'`)).rows[0].n;
      const lastAdmin = t.is_admin && t.status === 'active' && admins <= 1;
      let extra = {};
      switch (action) {
        case 'approve': await q(`UPDATE users SET status='active', approved_by=$2, approved_at=now() WHERE id=$1`, [id, me.id]); break;
        case 'approve_admin': await q(`UPDATE users SET status='active', is_admin=true, approved_by=$2, approved_at=now() WHERE id=$1`, [id, me.id]); break;
        case 'reject': if (t.id === me.id) fail(400, 'You cannot reject yourself.'); await q(`UPDATE users SET status='rejected' WHERE id=$1`, [id]); await q(`DELETE FROM sessions WHERE user_id=$1`, [id]); break;
        case 'disable': if (t.id === me.id || lastAdmin) fail(400, lastAdmin ? 'There must be at least one active administrator.' : 'You cannot disable yourself.'); await q(`UPDATE users SET status='disabled' WHERE id=$1`, [id]); await q(`DELETE FROM sessions WHERE user_id=$1`, [id]); break;
        case 'enable':
          // Behind the Hub, Enable activates as a first visit through the Hub does (hubActivate): an account that was not
          // active, a request made on the old site among them, never comes back with the password its registrant chose.
          if (hubMode()) { const { salt, hash } = noPassword(); await q(`UPDATE users SET ${hubActivate(2, 3)}, failed_logins=0, locked_until=NULL WHERE id=$1`, [id, salt, hash]); }
          else await q(`UPDATE users SET status='active', failed_logins=0, locked_until=NULL WHERE id=$1`, [id]);
          break;
        case 'make_admin': await q(`UPDATE users SET is_admin=true WHERE id=$1`, [id]); break;
        case 'remove_admin': if (lastAdmin) fail(400, 'There must be at least one active administrator.'); await q(`UPDATE users SET is_admin=false WHERE id=$1`, [id]); break;
        case 'reset_password': {
          const temp = randomBytes(9).toString('base64').replace(/[+/=]/g, 'x');
          const { salt, hash } = await hashPassword(temp);
          await q(`UPDATE users SET pass_salt=$1, pass_hash=$2, must_change_pw=true, failed_logins=0, locked_until=NULL WHERE id=$3`, [salt, hash, id]);
          await q(`DELETE FROM sessions WHERE user_id=$1`, [id]);
          extra = { tempPassword: temp }; break; }
        default: fail(400, 'Unknown action');
      }
      await audit(me, null, 'admin_' + action, { user: t.username });
      return send(res, 200, { ok: true, ...extra });
    }
    fail(404, 'Not found');
  }

  /* ----- projects ----- */
  if (p === '/api/projects' && m === 'GET') {
    if (me.hub) {
      // Behind the Hub: the candidates are the projects this person is a member of plus those whose Zoho key the gate
      // lists (every project for admin, all or *); projectAccess then decides each one, the same rule as roleOf.
      // Keys are compared trimmed and upper-cased on both sides, so a key typed by SQL as "st-436 " still matches.
      const h = me.hub, every = h.role === 'admin' || h.role === 'all' || h.projects === '*';
      const keys = (Array.isArray(h.projects) ? h.projects : []).map(normZohoKey).filter(Boolean);
      const r = await q(`SELECT p.*, cu.username AS created_by_name, uu.username AS updated_by_name, pm.role AS member_role,
          (SELECT count(*) FROM project_members x WHERE x.project_id=p.id) AS member_count
        FROM projects p
        LEFT JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$1
        LEFT JOIN users cu ON cu.id=p.created_by LEFT JOIN users uu ON uu.id=p.updated_by
        WHERE $2 OR pm.user_id IS NOT NULL OR upper(btrim(p.zoho_key)) = ANY($3) ORDER BY p.updated_at DESC`, [me.id, every, keys]);
      const mine = r.rows.map(row => ({ ...row, my_role: projectAccess(h, row.member_role, row) })).filter(row => row.my_role);
      return send(res, 200, mine.map(projectOut));
    }
    const r = await q(`SELECT p.*, cu.username AS created_by_name, uu.username AS updated_by_name,
        CASE WHEN $2 THEN COALESCE(pm.role,'admin') ELSE pm.role END AS my_role,
        (SELECT count(*) FROM project_members x WHERE x.project_id=p.id) AS member_count
      FROM projects p
      LEFT JOIN project_members pm ON pm.project_id=p.id AND pm.user_id=$1
      LEFT JOIN users cu ON cu.id=p.created_by LEFT JOIN users uu ON uu.id=p.updated_by
      WHERE $2 OR pm.user_id IS NOT NULL ORDER BY p.updated_at DESC`, [me.id, me.is_admin]);
    return send(res, 200, r.rows.map(projectOut));
  }
  let mm = p.match(/^\/api\/projects\/([^/]+)$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]); if (!safeId(id)) fail(400, 'Invalid id');
    const exists = (await q(`SELECT * FROM projects WHERE id=$1`, [id])).rows[0];
    if (m === 'PUT') {
      const b = await readBody(req);
      const name = String(b.name || '').trim().slice(0, 200) || (exists && exists.name);
      if (!name) fail(400, 'Project name is required.');
      const data = {}; for (const [k, v] of Object.entries(b)) if (!PROJECT_COLS.has(k)) data[k] = v;
      if (!exists) {
        if (me.hub && !canCreateProject(me.hub)) fail(403, 'Only administrators and all-access Hub roles can create projects.');
        const zk = me.hub ? normZohoKey(b.zohoKey) : null;
        if (zk && !canSetZohoKey(me.hub, zk, 'owner')) fail(403, 'You can only link a Zoho project you are on.'); // the creator becomes owner
        await tx(async c => {
          await c.query(`INSERT INTO projects(id,name,code,data,created_by,updated_by) VALUES($1,$2,$3,$4,$5,$5)`, [id, name, b.code || null, JSON.stringify(data), me.id]);
          await c.query(`INSERT INTO project_members(project_id,user_id,role,added_by) VALUES($1,$2,'owner',$2)`, [id, me.id]);
          if (zk) await c.query(`UPDATE projects SET zoho_key=$2 WHERE id=$1`, [id, zk]);
        });
        await audit(me, id, 'project_created', { name });
        return send(res, 200, { ok: true });
      }
      const role = await needRole(me, id, EDIT, 'Editor');
      // Behind the Hub the Zoho project code decides who sees the project (its Zoho team and its client links), so only
      // owners and admins may change it, and only to a Zoho project they are on (any for admin and all); they may clear it.
      // A save that sends the unchanged key passes as before.
      const zk = me.hub && 'zohoKey' in b ? normZohoKey(b.zohoKey) : undefined;
      const keyChanged = zk !== undefined && zk !== normZohoKey(exists.zoho_key);
      if (keyChanged && !MANAGE.has(role)) fail(403, 'Only project owners can change the Zoho project code.');
      if (keyChanged && !canSetZohoKey(me.hub, zk, role)) fail(403, 'You can only link a Zoho project you are on.');
      await q(`UPDATE projects SET name=$2, code=$3, data=$4, updated_by=$5, updated_at=now() WHERE id=$1`, [id, name, b.code || null, JSON.stringify(data), me.id]);
      if (keyChanged) { await q(`UPDATE projects SET zoho_key=$2 WHERE id=$1`, [id, zk]); await audit(me, id, 'zoho_key_changed', { zohoKey: zk }); }
      const before = exists.data || {};
      const ks = o => Object.keys(o.selections || {}).sort().join('|');
      if (ks(before) !== ks(data)) await audit(me, id, 'configuration_saved', { tracked: Object.keys(data.selections || {}).length });
      if ((before.baselineUploadId || null) !== (data.baselineUploadId || null)) await audit(me, id, 'baseline_changed', { uploadId: data.baselineUploadId || null });
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      if (!exists) return send(res, 200, { ok: true });
      await needRole(me, id, MANAGE, 'Owner');
      await q(`DELETE FROM projects WHERE id=$1`, [id]);
      await audit(me, id, 'project_deleted', { name: exists.name });
      return send(res, 200, { ok: true });
    }
    fail(405, 'Method not allowed');
  }
  mm = p.match(/^\/api\/projects\/([^/]+)\/members(?:\/([^/]+))?$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]), uid = mm[2]; if (!safeId(id)) fail(400, 'Invalid id');
    if (!canSeeTeam(me.hub)) fail(403, 'Not available with a client link.'); // names and emails of the team
    if (m === 'GET' && !uid) {
      await needRole(me, id, new Set(['owner', 'editor', 'viewer', 'admin']), 'Viewer');
      const r = await q(`SELECT u.id, u.username, u.name, u.email, pm.role, pm.added_at, a.username AS added_by FROM project_members pm JOIN users u ON u.id=pm.user_id LEFT JOIN users a ON a.id=pm.added_by WHERE pm.project_id=$1 ORDER BY CASE pm.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, u.name`, [id]);
      return send(res, 200, r.rows);
    }
    if (m === 'POST' && !uid) return addMemberByEmail(req, res, me, id);
    if (!isUuid(uid)) fail(400, 'Invalid user');
    const role = await roleOf(me, id); if (!role) fail(404, 'Project not found, or you are not a member of it.');
    const self = uid === me.id;
    if (!MANAGE.has(role) && !(self && m === 'DELETE')) fail(403, 'Only project owners can change the team.');
    const owners = (await q(`SELECT count(*)::int AS n FROM project_members WHERE project_id=$1 AND role='owner'`, [id])).rows[0].n;
    const cur = (await q(`SELECT role FROM project_members WHERE project_id=$1 AND user_id=$2`, [id, uid])).rows[0];
    const t = (await q(`SELECT username, status FROM users WHERE id=$1`, [uid])).rows[0]; if (!t) fail(404, 'User not found');
    if (m === 'PUT') {
      const { role: nr } = await readBody(req);
      if (!['owner', 'editor', 'viewer'].includes(nr)) fail(400, 'Role must be owner, editor or viewer.');
      if (t.status !== 'active') fail(400, 'That person does not have an active account yet.');
      if (cur?.role === 'owner' && nr !== 'owner' && owners <= 1) fail(400, 'A project needs at least one owner.');
      await q(`INSERT INTO project_members(project_id,user_id,role,added_by) VALUES($1,$2,$3,$4) ON CONFLICT (project_id,user_id) DO UPDATE SET role=EXCLUDED.role`, [id, uid, nr, me.id]);
      await audit(me, id, cur ? 'member_role_changed' : 'member_added', { user: t.username, role: nr });
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      if (cur?.role === 'owner' && owners <= 1) fail(400, 'A project needs at least one owner. Add another owner first.');
      await q(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [id, uid]);
      await audit(me, id, self ? 'member_left' : 'member_removed', { user: t.username });
      return send(res, 200, { ok: true });
    }
    fail(405, 'Method not allowed');
  }
  mm = p.match(/^\/api\/projects\/([^/]+)\/activity$/);
  if (mm && m === 'GET') {
    const id = decodeURIComponent(mm[1]); if (!safeId(id)) fail(400, 'Invalid id');
    if (!canSeeTeam(me.hub)) fail(403, 'Not available with a client link.'); // the audit trail
    await needRole(me, id, new Set(['owner', 'editor', 'viewer', 'admin']), 'Viewer');
    const r = await q(`SELECT at, username, action, detail FROM audit_log WHERE project_id=$1 ORDER BY at DESC LIMIT 200`, [id]);
    return send(res, 200, r.rows);
  }

  /* ----- schedule uploads ----- */
  if (p === '/api/uploads' && m === 'GET') {
    const pid = url.searchParams.get('projectId'); if (!safeId(pid || '')) fail(400, 'projectId is required');
    await needRole(me, pid, new Set(['owner', 'editor', 'viewer', 'admin']), 'Viewer');
    const r = await q(`SELECT up.*, u.username AS uploaded_by_name FROM uploads up LEFT JOIN users u ON u.id=up.uploaded_by WHERE up.project_id=$1 ORDER BY up.data_date`, [pid]);
    return send(res, 200, r.rows.map(uploadOut));
  }
  mm = p.match(/^\/api\/uploads\/([^/]+)$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]); if (!safeId(id)) fail(400, 'Invalid id');
    const row = (await q(`SELECT id, project_id, data FROM uploads WHERE id=$1`, [id])).rows[0];
    if (m === 'GET') { if (!row) fail(404, 'Not found'); await needRole(me, row.project_id, new Set(['owner', 'editor', 'viewer', 'admin']), 'Viewer'); return send(res, 200, uploadOut(row)); }
    if (m === 'PUT') {
      const b = await readBody(req);
      const pid = b.projectId; if (!safeId(pid || '')) fail(400, 'projectId is required');
      if (row && row.project_id !== pid) fail(409, 'This upload belongs to another project.');
      await needRole(me, pid, EDIT, 'Editor');
      const data = { ...b }; delete data.id; delete data.uploadedBy; data.uploadedBy = me.username;
      const dd = /^\d{4}-\d{2}-\d{2}$/.test(b.dataDate || '') ? b.dataDate : null;
      await q(`INSERT INTO uploads(id,project_id,data_date,data,uploaded_by,uploaded_at) VALUES($1,$2,$3,$4,$5,now())
        ON CONFLICT (id) DO UPDATE SET data_date=EXCLUDED.data_date, data=EXCLUDED.data, uploaded_by=EXCLUDED.uploaded_by, uploaded_at=now()`, [id, pid, dd, JSON.stringify(data), me.id]);
      await audit(me, pid, row ? 'schedule_replaced' : 'schedule_uploaded', { file: b.fileName, dataDate: dd, milestones: (b.milestones || []).length });
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      if (!row) return send(res, 200, { ok: true });
      await needRole(me, row.project_id, EDIT, 'Editor');
      await q(`DELETE FROM uploads WHERE id=$1`, [id]);
      await q(`DELETE FROM upload_activities WHERE upload_id=$1`, [id]);
      await audit(me, row.project_id, 'schedule_deleted', { file: row.data?.fileName, dataDate: row.data?.dataDate });
      return send(res, 200, { ok: true });
    }
    fail(405, 'Method not allowed');
  }
  mm = p.match(/^\/api\/acts\/([^/]+)$/);
  if (mm) {
    const id = decodeURIComponent(mm[1]); if (!safeId(id)) fail(400, 'Invalid id');
    const row = (await q(`SELECT project_id FROM upload_activities WHERE upload_id=$1`, [id])).rows[0];
    if (m === 'GET') {
      if (!row) return send(res, 200, { items: [] });
      await needRole(me, row.project_id, new Set(['owner', 'editor', 'viewer', 'admin']), 'Viewer');
      const r = await q(`SELECT items FROM upload_activities WHERE upload_id=$1`, [id]);
      return send(res, 200, { items: r.rows[0]?.items || [] });
    }
    if (m === 'PUT') {
      const b = await readBody(req);
      const pid = b.projectId; if (!safeId(pid || '')) fail(400, 'projectId is required');
      if (row && row.project_id !== pid) fail(409, 'These activities belong to another project.');
      await needRole(me, pid, EDIT, 'Editor');
      await q(`INSERT INTO upload_activities(upload_id,project_id,items) VALUES($1,$2,$3) ON CONFLICT (upload_id) DO UPDATE SET items=EXCLUDED.items`, [id, pid, JSON.stringify(b.items || [])]);
      return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') {
      if (!row) return send(res, 200, { ok: true });
      await needRole(me, row.project_id, EDIT, 'Editor');
      await q(`DELETE FROM upload_activities WHERE upload_id=$1`, [id]);
      return send(res, 200, { ok: true });
    }
    fail(405, 'Method not allowed');
  }
  fail(404, 'Not found');
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  try { await route(req, res, url); }
  catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error(err);
    // The set-up messages (no database configured, the tables could not be made, a Databricks sign-in that failed) are
    // written for whoever runs the app and can hold the database's address. Outside the Hub they go to the browser, as
    // they always did. Behind the Hub every viewer, a client too, would read them, so the browser gets one plain
    // sentence and the detail stays in the log line above.
    // Every other fault (a database that drops after a good start is the likeliest) answers "Check the server logs"
    // outside the Hub, as it always did. Behind the Hub the people who read that cannot see those logs, so there it
    // is one plain sentence too. The status and the log line are the same in both.
    const setUp = /No database configured|Could not create the database tables|OAuth|credential/.test(err.message);
    send(res, 500, { error: setUp ? (hubMode() ? DB_AWAY : err.message) : (hubMode() ? HUB_ERROR : 'Server error. Check the server logs.') });
  }
}
