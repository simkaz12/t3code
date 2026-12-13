import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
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
