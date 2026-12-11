// Running behind the Stelic Hub (HUB_GATE=1).
// A hub-gate container in front of the app signs people in through the Hub, removes any X-Hub-* headers
// the browser sent, and forwards each request with:
//   X-Hub-Email     lower-cased email; for a Hub client link, client:<link id>
//   X-Hub-Name      display name, UTF-8 percent-encoded (encodeURIComponent) so any name fits in a header
//   X-Hub-Role      admin | all | staff | client
//   X-Hub-Projects  comma list of Zoho project keys (for example ST-436), or * for every project
// This file is pure (no database) so the access rules can be tested on their own: npm test.

const ROLES = new Set(['admin', 'all', 'staff', 'client']);

// Hub mode trusts whatever X-Hub-* headers arrive, so it is on only where a hub-gate is the one way in: HUB_GATE must
// be exactly 1, and never on Vercel. Vercel sets VERCEL in every deployment and has no gate in front, so there anyone
// could send the headers. hubGateIgnored() is true when HUB_GATE=1 was set on Vercel anyway (the app then warns once).
export function hubMode() { return process.env.HUB_GATE === '1' && !process.env.VERCEL; }
export function hubGateIgnored() { return process.env.HUB_GATE === '1' && !!process.env.VERCEL; }

// Zoho project keys are stored and compared trimmed and upper-cased ("st-436 " becomes "ST-436").
export function normZohoKey(s) { return String(s ?? '').trim().toUpperCase().slice(0, 64) || null; }

function header(headers, name) {
  for (const [k, v] of Object.entries(headers || {})) if (k.toLowerCase() === name) return String(Array.isArray(v) ? v[0] : v ?? '').trim();
  return '';
}

function decodeName(raw) { try { return decodeURIComponent(raw); } catch { return raw; } } // a bad sequence keeps the raw text

const EMAIL = /^[^@\s]+@[^@\s]+$/;
const CLIENT_LINK = /^client:[\x21-\x7e]{1,200}$/; // a Hub client link: the pass sub is client:<link id>

// Who the gate says this is, or null when the headers are missing or not usable.
// admin, all and staff are people with an email; a client comes as client:<link id> (or an email).
export function readHubIdentity(headers) {
  const raw = header(headers, 'x-hub-email');
  const role = header(headers, 'x-hub-role').toLowerCase();
  if (!ROLES.has(role)) return null;
  const clientLink = role === 'client' && CLIENT_LINK.test(raw);
  const email = clientLink ? raw : raw.toLowerCase();
  if (!clientLink && (!EMAIL.test(email) || email.startsWith('client:'))) return null;
  const list = header(headers, 'x-hub-projects');
  const projects = list === '*' ? '*' : list.split(',').map(normZohoKey).filter(Boolean);
  return { email, name: decodeName(header(headers, 'x-hub-name')).trim().slice(0, 80) || email, role, projects };
}

// What this person may do in one project: the union of the gate role and their own project_members role.
//   admin  -> 'admin' (full rights everywhere)
//   client -> 'viewer' on the one project the gate lists, nothing else; in-app roles never count
//   all    -> 'viewer' on every project; staff -> 'viewer' on projects whose Zoho key the gate lists
//   an in-app owner / editor / viewer keeps that role whatever the gate says
export function projectAccess(identity, memberRole, project) {
  if (!identity) return null;
  const key = normZohoKey(project?.zoho_key); // a key typed by SQL as "st-436 " still matches ST-436
  const listed = !!key && Array.isArray(identity.projects) && identity.projects.includes(key);
  if (identity.role === 'admin') return 'admin';
  if (identity.role === 'client') return listed ? 'viewer' : null;
  if (memberRole) return memberRole;
  if (identity.role === 'all' || identity.projects === '*' || listed) return 'viewer';
  return null;
}

export function canCreateProject(identity) { return identity?.role === 'admin' || identity?.role === 'all'; }

// May this person link a project to Zoho key newKey? role is their projectAccess role on the project.
// The key decides which Zoho team and which client links see the project, so only owners and admins change it,
// and a new key must be a Zoho project the gate lists for them (* for admin and all). Clearing it is always allowed
// to owners and admins; a client never changes it. Callers skip this when the key is unchanged.
export function canSetZohoKey(identity, newKey, role) {
  if (!identity || identity.role === 'client' || (role !== 'owner' && role !== 'admin')) return false;
  const key = normZohoKey(newKey);
  if (!key) return true;
  return identity.role === 'admin' || identity.role === 'all' || identity.projects === '*'
    || (Array.isArray(identity.projects) && identity.projects.includes(key));
}

// A client sees only its project's milestone data: no team list, no activity log, no people search (their emails).
// Without the Hub (identity undefined) nothing changes.
export function canSeeTeam(identity) { return identity?.role !== 'client'; }
