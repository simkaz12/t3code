import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

// Fork builds recorded UnifiedPushSubscriptions as 134 before upstream took that id. Dropping the
// row lets upstream's 134 onwards run; the fork migration is idempotent under its new id.
const isFormerForkRow = (row: MigrationRow) =>
  row.id === 134 && row.name === "UnifiedPushSubscriptions";

/** The history as startup's fork reconciliation leaves it. */
export const reconciledForkHistory = (history: ReadonlyArray<MigrationRow>) =>
  history.filter((row) => !isFormerForkRow(row));

export const reconcileForkMigrationIds = Effect.fn("reconcileForkMigrationIds")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 134 AND name = 'UnifiedPushSubscriptions'`;
});
