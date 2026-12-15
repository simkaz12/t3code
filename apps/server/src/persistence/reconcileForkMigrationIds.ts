import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

const FORK_MIGRATION_NAME = "UnifiedPushSubscriptions";

const isFormerForkRow = (row: MigrationRow) =>
  (row.id === 134 || row.id === 136) && row.name === FORK_MIGRATION_NAME;

/** The history as startup's fork reconciliation leaves it. */
export const reconciledForkHistory = (history: ReadonlyArray<MigrationRow>) =>
  history.filter((row) => !isFormerForkRow(row));

export const reconcileForkMigrationIds = Effect.fn("reconcileForkMigrationIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const rows = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations
    WHERE migration_id IN (134, 136) AND name = ${FORK_MIGRATION_NAME}
  `;
  if (!rows.some(isFormerForkRow)) return;
  yield* sql`
    DELETE FROM effect_sql_migrations
    WHERE migration_id IN (134, 136) AND name = ${FORK_MIGRATION_NAME}
  `;
});

export const unifiedPushSchemaMissing = Effect.fn("unifiedPushSchemaMissing")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const present = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE name IN ('unified_push_subscriptions', 'revoke_unified_push_subscription')
  `;
  return present.length < 2;
});

export const ensureUnifiedPushSchema = Effect.fn("ensureUnifiedPushSchema")(function* () {
  if (!(yield* unifiedPushSchemaMissing())) return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS unified_push_subscriptions (
      session_id TEXT PRIMARY KEY REFERENCES auth_sessions(session_id) ON DELETE CASCADE,
      revision TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      preferences TEXT NOT NULL,
      registered_at INTEGER NOT NULL
    )
  `;
  yield* sql`
    CREATE TRIGGER IF NOT EXISTS revoke_unified_push_subscription
    AFTER UPDATE OF revoked_at ON auth_sessions
    WHEN NEW.revoked_at IS NOT NULL
    BEGIN
      DELETE FROM unified_push_subscriptions WHERE session_id = NEW.session_id;
    END
  `;
});
