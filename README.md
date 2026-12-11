# Stelic Milestone Center: Vercel + Databricks Lakebase

The web app (frontend and API) runs on Vercel. All data lives in Databricks: a Lakebase project (Databricks managed Postgres) holds users, projects, team access, schedule uploads and the activity log.

```
Browser ──► Vercel (public/index.html + api/index.js) ──► Databricks Lakebase (Postgres)
```

## What is in this folder

| Path | Purpose |
|---|---|
| `public/index.html` | The Milestone Center app (same dashboard you use today) |
| `api/index.js` | Vercel serverless function; every `/api/*` call goes here |
| `server/app.js` | API: sign-in, approvals, admin, projects, team roles, uploads, activity log |
| `server/hub.js` | Access rules when running behind the Stelic Hub (`HUB_GATE=1`) |
| `server/db.js` | Lakebase connection (password role or service principal OAuth) |
| `sql/schema.sql` | Tables, created in schema `milestone_center` |
| `sql/grants.sql` | Permissions for the app's database role |
| `sql/2026-12-hub.sql` | Adds the Zoho project key to `projects` (run once before `HUB_GATE=1`) |
| `scripts/email-report.mjs` | Email reconciliation report before moving behind the Hub |
| `test/` | Tests (`npm test`); the files named `*.pg.test.js` also need a throwaway Postgres in `MC_TEST_DATABASE_URL` and are skipped without it |
| `serve.mjs` | Run the same app on any Node host or your computer |
| `Dockerfile`, `docker-compose.hub.yml` | The app as a container, behind the Stelic Hub gate on Dokploy |
| `.env.example` | The settings the app needs |

## How access works

* **Unique login ID.** Each person registers with a username (their login ID), work email, full name and password (10+ characters). Usernames and emails are unique. Passwords are stored only as scrypt hashes.
* **Admin approval.** A new registration is *pending* and cannot sign in until an administrator approves it on the **Admin** page (Approve, Approve as admin, or Reject). The very first account created becomes the administrator automatically. You can also list usernames in `ADMIN_USERNAMES` to auto-approve them as admins.
* **Project roles (group access).** Whoever creates a project is its **Owner**. On the project's **Team & Activity** tab, owners add approved colleagues as:
  * **Owner**: everything, including managing the team and deleting the project
  * **Editor**: upload schedules, change selections and the baseline
  * **Viewer**: see everything, change nothing

  People only see projects they belong to. Administrators see every project.
* **Activity log.** Uploads, configuration saves, baseline changes and team changes are recorded with who and when. The log shows on each project's **Team & Activity** tab.
* **Admin tools.** Disable or re-enable accounts, grant or remove admin, and reset a password (gives a one-time password; the person must set a new one at next sign-in). Eight wrong passwords lock an account for 15 minutes.

Every rule is enforced by the API, not just hidden in the page.

## Set up (about 30 minutes, all in web browsers)

### 1. Databricks: create the Lakebase database

1. In your Databricks workspace, open **Lakebase** from the app switcher and create a project, for example `milestone-center`. Pick the AWS region closest to where Vercel will run (for example us-east-1).
2. In the project's **Settings > Database connections**, tick **Password (Native Postgres roles)**. New Lakebase projects have password connections turned off by default.
3. In **Roles & Databases > Add role > Password**, create a role named `milestone_app`. Copy the generated password and keep it somewhere safe.
4. Open the Lakebase **SQL Editor** (connected as yourself) and run, in order:
   * the contents of `sql/schema.sql`
   * the contents of `sql/grants.sql`, after replacing `APP_ROLE` with `milestone_app`
5. Click **Connect**, choose the `milestone_app` role, turn on **Connection pooling**, and copy the connection string. It looks like
   `postgresql://milestone_app:PASSWORD@ep-....databricks.com/databricks_postgres?sslmode=require`

### 2. GitHub: put the code in a repository

1. Create a new **private** repository, for example `stelic-milestone-center`.
2. Use **Add file > Upload files** and drag in everything from this folder (not `node_modules` or `.env`). Commit.

### 3. Vercel: deploy

1. **Add New > Project**, import the repository.
2. Framework preset: **Other**. Leave build settings empty (`vercel.json` already sets them).
3. **Environment Variables**:
   * `DATABASE_URL` = the connection string from step 1.5
   * `ADMIN_USERNAMES` = your username, for example `siva` (optional; the first account is admin anyway)
4. Deploy. Then in **Settings > Functions**, set the function region to the same area as your Lakebase project and redeploy.
5. Open the Vercel URL, click **Request access**, and register. As the first user you are the administrator.
6. Share the URL with the team. Approve them on the Admin page, then add them to projects on each project's **Team & Activity** tab.

Note: Vercel's Hobby plan is for personal, non-commercial use. A company tool should run on a Vercel Pro (or Enterprise) team.

## Option: service principal instead of a password role

If Stelic prefers Databricks-managed identities over a database password:

1. In Databricks, create a service principal with an OAuth secret and enable **Workspace access** for it. Note its client ID (a UUID).
2. In the Lakebase SQL Editor run:
   ```sql
   CREATE EXTENSION IF NOT EXISTS databricks_auth;
   SELECT databricks_create_role('<client-id>', 'SERVICE_PRINCIPAL');
   GRANT CONNECT ON DATABASE databricks_postgres TO "<client-id>";
   ```
   then `sql/grants.sql` with `APP_ROLE` replaced by `"<client-id>"` (with the double quotes).
3. In Vercel, leave `DATABASE_URL` empty and set `DATABRICKS_HOST`, `DATABRICKS_CLIENT_ID`, `DATABRICKS_CLIENT_SECRET`, `LAKEBASE_ENDPOINT` (from **Connect**, format `projects/.../branches/.../endpoints/...`) and `PGHOST`. The app exchanges the secret for a database token and refreshes it before the 60-minute expiry.

Lakebase connection pooling only works with password roles, so the password option is the better fit for Vercel's short-lived functions.

## Using the data in Databricks

Everything is in ordinary Postgres tables in schema `milestone_center`: `users`, `projects`, `project_members`, `uploads` (milestones as JSON), `upload_activities`, `audit_log`. You can register the Lakebase database in Unity Catalog to query these tables from Databricks SQL and dashboards alongside other project data.

## Run it on your own computer (optional)

Needs Node.js 18+ and a terminal:

```
npm install
copy .env.example .env      (Mac: cp .env.example .env) and fill in DATABASE_URL
node serve.mjs              then open http://localhost:5180
```

`serve.mjs` also works on any other Node host (a VM, Render, Databricks Apps) with the same environment variables.

## Running behind the Stelic Hub (`HUB_GATE=1`)

At Stelic the app runs on our own server at `milestones.d.stelic.io`, behind a **hub-gate** container. People open it from **Project dashboards** in the Stelic Hub (ops.stelic.io); the Hub signs them in and gives the gate a short-lived signed pass. The gate keeps its own session, removes any `X-Hub-*` headers the browser sent, and forwards every request with:

| Header | Value |
|---|---|
| `X-Hub-Email` | lower-cased email; for a Hub client link, `client:<link id>` (accepted only with `X-Hub-Role: client`) |
| `X-Hub-Name` | display name, UTF-8 percent-encoded with `encodeURIComponent` (for example `Zo%C3%AB%20Gon%C3%A7alves` for Zoë Gonçalves); the app decodes it and keeps the raw text if it is not valid |
| `X-Hub-Role` | `admin`, `all`, `staff` or `client` |
| `X-Hub-Projects` | comma list of Zoho project keys (for example `ST-436`), or `*` |

Set `HUB_GATE=1` in the app's environment to trust those headers. Without it (or with any other value) the app works exactly as described above, with its own accounts. Only turn it on when the gate is the only way in: the app container must not have a public address of its own. On Vercel `HUB_GATE=1` is ignored and the app writes one warning line to its log: nothing there stands in front of the app to remove forged headers (the app knows it is on Vercel by the `VERCEL` variable that Vercel sets).

What changes with `HUB_GATE=1`:

* **No sign-in in the app.** Register, sign in and change password are switched off (the API answers 404 "Sign-in is through the Stelic Hub."). Sign out goes to the gate's `/_hub/logout`. The `sessions` table is no longer used.
* **Accounts are matched by email.** Each person's first visit finds their account by email (case and spaces ignored) or creates one, active, with no usable password and a username from the email. Name and administrator rights follow the Hub (`X-Hub-Role: admin`). A pending or rejected access request becomes active, with a new random password that nobody knows (whoever registered it can no longer sign in with theirs in old mode); an account disabled on the Admin page stays blocked until an administrator presses Enable there. Enable follows the same rule as a first visit: whenever hub mode turns an account that was not active into an active one, the account gets a new random password, and an account that is already active keeps its own. Existing accounts keep their projects. Clients are never stored as accounts.
* **Projects get a Zoho project code** (Project settings, owners and admins). The code decides which Zoho team and which client links see the project, so an owner can set it only to a Zoho project they are on (in their `X-Hub-Projects`); `admin` and `all` can set any code. Owners and admins can always clear it. Anything else gets 403 "You can only link a Zoho project you are on." Codes are saved trimmed and upper-cased, and compared that way everywhere, so a code typed by SQL as `st-436 ` still matches `ST-436`.
* **Access to a project** is the union of the Hub role and the app's own team roles:
  * `admin`: every project, full rights.
  * `all` (PMO, partners, VP operations): read every project.
  * `staff`: read the projects whose Zoho code is in `X-Hub-Projects`.
  * `client`: read-only, only the one project in `X-Hub-Projects`, and only its milestone data: no team roles, no Team & Activity tab (the API refuses the team list, the activity log and the people search with 403).
  * An Owner, Editor or Viewer added on the project's **Team & Activity** tab keeps that role whatever the Hub role, even without a Zoho code.
  * **Adding someone before their first visit.** On **Team & Activity**, an owner or administrator types the person's full work email and picks **Add <email>**. The account is made then (active, no password, not an administrator), and their first visit through the Hub finds it by email and takes their name and administrator rights from the Hub. A disabled account, or a request made on the old site, is refused. `POST /api/projects/:id/members` with `{ email, role }`; hub mode only. Uploading and changing selections stay with owners and editors.
* **Creating projects** is for `admin` and `all` roles; the creator becomes the Owner, as before.
* **Admin page**: people come from the Stelic Hub, so Approve, Reset password and Make / Remove admin are gone. Disable / Enable still block someone in Milestone Center only. A pending or rejected request made on the old site shows as `Asked on the old site` and has no Enable button: that person gets in by opening Milestone Center from the Hub.
* **When the database is not ready**, `/api/health` answers 503 with `{ "ok": false, "reason": "..." }` and the page shows the reason in place of the app. There are two reasons:
  * `Hub mode is on but sql/2026-12-hub.sql has not been run on this database.` The app also writes this line to its log once, when it starts. Run the file (step 1 below) and reload the page.
  * `Milestone Center cannot reach its database right now. Try again in a few minutes.` Until the app has reached its database once, every other call answers with this sentence too. The detail, the database's address among it, is only in the app's log.

  While health answers 503 the app looks at the database again on every health call, so it comes back with no restart. Once health has answered 200 it does not look again. Without `HUB_GATE=1`, `/api/health` and the error texts are as they always were.
* **Any other fault** answers 500 with `Milestone Center could not answer just now. Try again in a few minutes. If it stays, tell the Reporting & Analytics team.` The likeliest is a database that drops for a moment after a good start: the app answers again as soon as the database is back, with no restart. The detail is only in the app's log. Without `HUB_GATE=1` the text is `Server error. Check the server logs.`, as it always was.

Before switching an existing database:

1. Run `sql/2026-12-hub.sql` in the Lakebase SQL editor as the role that owns the tables. (The app adds the column itself at start-up only if its own role owns the tables. Without `HUB_GATE=1` the app does not need it.) If this step is missed, the app says so in its log and on the page, and `/api/health` answers 503 until the file is run (see "When the database is not ready" above).
2. Run the email report and fix any email that is not the person's Stelic email at the source (in the app's `users` table, or in the Hub / Zoho):
   ```
   node --env-file=.env scripts/email-report.mjs > emails.csv
   ```
   It prints `email_key, username, status, is_admin, project_count` for every account and changes nothing. The status is `active`, `pending`, `rejected` or `disabled`: reject or delete any pending or rejected account that is not a known person before switching.
3. Once it runs with `HUB_GATE=1`, an admin fills in each project's Zoho project code (**Project settings** on the project page), as written in Zoho Projects, for example `ST-436`. Until then a project is seen only by its own team and by `admin` / `all` roles.

To try hub mode on your computer without the gate, run `HUB_GATE=1 node serve.mjs` and send the headers yourself, for example:

```
curl -H 'X-Hub-Email: you@stelic.com' -H 'X-Hub-Name: You' -H 'X-Hub-Role: staff' -H 'X-Hub-Projects: ST-436' http://localhost:5180/api/projects
```

## Run behind the Hub (Dokploy)

`docker-compose.hub.yml` runs two services, built from this folder's `Dockerfile`:
* `hub-gate`, the Hub's gate image. It is the only service Dokploy routes to: the domain `https://milestones.d.stelic.io` goes to `hub-gate`, port `8080`.
* `milestones-web`, this app (`node serve.mjs` on port 5180, as user `node`). It has no published port and is reached only through the gate. Its `HUB_GATE` comes from the Environment and is `1` when not set; setting `HUB_GATE=0` and redeploying is the last-resort way back to the app's own accounts (an empty value still means `1`).

In Dokploy, create a Compose app from this repository with compose path `docker-compose.hub.yml`, then fill its Environment (names only here; values from the Hub and Lakebase):
* For the gate: `HUB_PASS_SECRET` (shown by the Hub when the dashboard is registered), and optionally `HUB_URL` (default `https://ops.stelic.io`) and `HUB_GATE_IMAGE` (default `ghcr.io/stelic-git/hub-gate:1.0.0`).
* For the app: `DATABASE_URL`, or the service principal set `DATABRICKS_HOST`, `DATABRICKS_CLIENT_ID`, `DATABRICKS_CLIENT_SECRET`, `LAKEBASE_ENDPOINT`, `PGHOST` (and optionally `PGPORT`, `PGDATABASE`, `PGUSER`). Optional: `PG_SCHEMA`, `PG_POOL_MAX`, `PGSSL`, `ADMIN_USERNAMES`.

`HUB_PASS_SECRET` is given to the gate only. Run `sql/2026-12-hub.sql` on the database **before** the first start with `HUB_GATE=1` (see the steps above). Then open the dashboard from the Hub; `https://milestones.d.stelic.io` on its own shows "This dashboard needs a fresh pass from the Hub".

## Moving projects from the local version

The earlier local version stored data in its own `data` folder. Re-create each project and use **Upload Schedule** with several files selected (bulk upload) to load its past updates, then select milestones once.
