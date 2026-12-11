-- Run in the Lakebase SQL editor AFTER schema.sql, replacing APP_ROLE with the Postgres role the app connects as:
--   * a native password role you created under Roles & Databases (for example: milestone_app), or
--   * the service principal's client ID (a UUID, in double quotes) if you use OAuth.
-- If you created the app role yourself and let the app create the tables, you can skip this file.

GRANT USAGE, CREATE ON SCHEMA milestone_center TO APP_ROLE;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA milestone_center TO APP_ROLE;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA milestone_center TO APP_ROLE;
ALTER DEFAULT PRIVILEGES IN SCHEMA milestone_center GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO APP_ROLE;
ALTER DEFAULT PRIVILEGES IN SCHEMA milestone_center GRANT USAGE, SELECT ON SEQUENCES TO APP_ROLE;
