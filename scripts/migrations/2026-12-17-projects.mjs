// One-off migration for an already-provisioned database: adds the projects
// table, the default-project history and the two nullable project columns on
// `activity_events` that schema.sql now includes for fresh installs
// (docs/PLAN_PROJECT_TRACKING.md). Existing events get NULL/NULL ("follow the
// default"), and with an empty history that resolves to "no project", so all
// numbers stay as they are. Adding nullable columns without a default is a
// metadata-only change in Postgres (no table rewrite); the old server keeps
// working, since its INSERT doesn't name the new columns. Safe to re-run. Run
// it before deploying the server version that names them.
// Usage: DATABASE_URL=... node scripts/migrations/2026-12-17-projects.mjs
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`
      CREATE TABLE IF NOT EXISTS projects (
        id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
        color       text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
        sort_order  integer NOT NULL DEFAULT 0,
        archived_at timestamptz,
        created_at  timestamptz NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS projects_active_name_idx ON projects (lower(name)) WHERE archived_at IS NULL
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS default_project_history (
        id             bigserial PRIMARY KEY,
        project_id     uuid REFERENCES projects (id) ON DELETE SET NULL,
        effective_from timestamptz NOT NULL,
        created_at     timestamptz NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS default_project_history_effective_idx ON default_project_history (effective_from)
    `);
    await client.query(`
      ALTER TABLE activity_events
        ADD COLUMN IF NOT EXISTS project_mode text CHECK (project_mode IN ('none', 'project')),
        ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES projects (id) ON DELETE SET NULL
    `);
    const constraint = await client.query(
      `SELECT 1 FROM pg_constraint WHERE conname = 'activity_events_project_chk'`,
    );
    if (constraint.rowCount === 0) {
      // NOT VALID skips scanning the existing rows (all NULL, so they pass anyway);
      // new and updated rows are checked from now on.
      await client.query(`
        ALTER TABLE activity_events ADD CONSTRAINT activity_events_project_chk
          CHECK (project_id IS NULL OR project_mode = 'project') NOT VALID
      `);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  const counts = await pool.query(
    `SELECT count(*)::int AS total, count(project_mode)::int AS stamped FROM activity_events`,
  );
  const { total, stamped } = counts.rows[0];
  console.log(`Migration applied: projects (${total} events, ${stamped} with a project choice)`);
} finally {
  await pool.end();
}
