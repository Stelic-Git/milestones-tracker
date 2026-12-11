-- Stelic Milestone Center: Zoho project key on projects, for running behind the Stelic Hub (HUB_GATE=1).
-- Run once in the Lakebase SQL editor, as the role that owns the tables, before turning on HUB_GATE=1.
-- Safe to re-run. sql/schema.sql has the same two statements for new databases.

SET search_path TO milestone_center;

ALTER TABLE projects ADD COLUMN IF NOT EXISTS zoho_key text;
CREATE INDEX IF NOT EXISTS projects_zoho_key_idx ON projects(zoho_key);
