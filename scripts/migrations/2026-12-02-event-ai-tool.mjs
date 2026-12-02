// One-off migration for an already-provisioned database: adds the nullable
// `activity_events.ai_tool` column that schema.sql now includes for fresh
// installs. Existing rows stay NULL ("no AI tool"), so no AI time is
// attributed before the rollout. Adding a nullable column without a default
// is a metadata-only change in Postgres (no table rewrite), and the pre-v1.35
// server keeps working against it, since its INSERT doesn't name the column.
// Safe to re-run. Run it before deploying v1.35 (whose INSERT and SELECTs
// name the column).
// Usage: DATABASE_URL=... node scripts/migrations/2026-12-02-event-ai-tool.mjs
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

try {
  await pool.query(`
    ALTER TABLE activity_events
      ADD COLUMN IF NOT EXISTS ai_tool text CHECK (char_length(ai_tool) BETWEEN 1 AND 40)
  `);
  const counts = await pool.query(
    `SELECT count(*)::int AS total, count(ai_tool)::int AS tagged FROM activity_events`,
  );
  const { total, tagged } = counts.rows[0];
  console.log(`Migration applied: activity_events.ai_tool (${total} events, ${tagged} with an AI tool)`);
} finally {
  await pool.end();
}
