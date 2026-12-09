import {
  AuthOrchestrationReadScope,
  AuthSessionId,
  UnifiedPushSubscriptionError,
  type UnifiedPushSubscriptionInput,
} from "@t3tools/contracts";
import { RelayAgentAwarenessPreferences } from "@t3tools/contracts/relay";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  configuredOrigin,
  subscriptionEndpoint,
  subscriptionKeys,
} from "./UnifiedPushTransport.ts";

const Subscription = Schema.Struct({
  sessionId: AuthSessionId,
  revision: Schema.String,
  endpoint: Schema.String,
  p256dh: Schema.String,
  auth: Schema.String,
  preferences: Schema.fromJsonString(RelayAgentAwarenessPreferences),
});
type Subscription = typeof Subscription.Type;

export class UnifiedPushSubscriptions extends Context.Service<
  UnifiedPushSubscriptions,
  {
    readonly origin: string | null;
    readonly upsert: (
      sessionId: AuthSessionId,
      subscription: UnifiedPushSubscriptionInput,
    ) => Effect.Effect<void, UnifiedPushSubscriptionError>;
    readonly remove: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<void, UnifiedPushSubscriptionError>;
    readonly list: (
      eventAt: number,
    ) => Effect.Effect<ReadonlyArray<Subscription>, UnifiedPushSubscriptionError>;
    readonly current: (
      subscription: Subscription,
      eventAt: number,
    ) => Effect.Effect<boolean, UnifiedPushSubscriptionError>;
    readonly invalidate: (
      subscription: Subscription,
    ) => Effect.Effect<void, UnifiedPushSubscriptionError>;
  }
>()("t3/notifications/UnifiedPushSubscriptions") {}

const storageError = () => new UnifiedPushSubscriptionError({ reason: "storage" });
const inactiveSession = () => new UnifiedPushSubscriptionError({ reason: "inactive-session" });
const encodePreferences = Schema.encodeEffect(
  Schema.fromJsonString(RelayAgentAwarenessPreferences),
);
const decodeSubscriptions = Schema.decodeUnknownEffect(Schema.Array(Subscription));

const make = Effect.gen(function* () {
  const origin = configuredOrigin(
    yield* Config.schema(Schema.String, "T3CODE_UNIFIED_PUSH_ORIGIN").pipe(
      Config.withDefault(""),
      Effect.orElseSucceed(() => ""),
    ),
  );
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const allowedSession = (now: DateTime.Utc) => sql`
    session.revoked_at IS NULL
    AND session.expires_at > ${DateTime.formatIso(now)}
    AND session.method IN ('bearer-access-token', 'dpop-access-token')
    AND ${AuthOrchestrationReadScope} IN (SELECT value FROM json_each(session.scopes))
  `;

  return UnifiedPushSubscriptions.of({
    origin,
    upsert: Effect.fn("UnifiedPushSubscriptions.upsert")(function* (sessionId, input) {
      if (origin === null) {
        return yield* new UnifiedPushSubscriptionError({ reason: "unconfigured" });
      }
      const endpoint = subscriptionEndpoint(origin, input.endpoint);
      const keys = subscriptionKeys(input);
      if (endpoint === null || keys === null) {
        return yield* new UnifiedPushSubscriptionError({ reason: "invalid-subscription" });
      }
      const now = yield* DateTime.now;
      const revision = yield* random.uuidV4();
      const preferences = yield* encodePreferences(input.preferences).pipe(
        Effect.mapError(storageError),
      );
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const active = yield* sql`
          SELECT 1 FROM auth_sessions AS session
          WHERE session.session_id = ${sessionId} AND ${allowedSession(now)}
        `;
            if (active.length === 0) return yield* inactiveSession();
            yield* sql`
          DELETE FROM unified_push_subscriptions
          WHERE session_id <> ${sessionId} AND endpoint = ${endpoint}
            AND p256dh = ${keys.p256dh} AND auth = ${keys.auth}
        `;
            yield* sql`
          INSERT INTO unified_push_subscriptions
            (session_id, revision, endpoint, p256dh, auth, preferences, registered_at)
          VALUES (${sessionId}, ${revision}, ${endpoint}, ${keys.p256dh}, ${keys.auth},
            ${preferences}, ${now.epochMilliseconds})
          ON CONFLICT(session_id) DO UPDATE SET
            revision = excluded.revision,
            endpoint = excluded.endpoint,
            p256dh = excluded.p256dh,
            auth = excluded.auth,
            preferences = excluded.preferences,
            registered_at = excluded.registered_at
          WHERE endpoint IS NOT excluded.endpoint OR p256dh IS NOT excluded.p256dh
            OR auth IS NOT excluded.auth OR preferences IS NOT excluded.preferences
        `;
          }),
        )
        .pipe(
          Effect.mapError((error) =>
            error._tag === "UnifiedPushSubscriptionError" ? error : storageError(),
          ),
        );
    }),
    remove: Effect.fn("UnifiedPushSubscriptions.remove")(function* (sessionId) {
      yield* sql`DELETE FROM unified_push_subscriptions WHERE session_id = ${sessionId}`.pipe(
        Effect.mapError(storageError),
      );
    }),
    list: Effect.fn("UnifiedPushSubscriptions.list")(function* (eventAt) {
      if (origin === null) return [];
      const now = yield* DateTime.now;
      return yield* sql`
        SELECT push.session_id AS "sessionId", push.revision, push.endpoint, push.p256dh, push.auth,
          push.preferences FROM unified_push_subscriptions AS push
        INNER JOIN auth_sessions AS session ON session.session_id = push.session_id
        WHERE push.registered_at <= ${eventAt} AND ${allowedSession(now)}
      `.pipe(Effect.flatMap(decodeSubscriptions), Effect.mapError(storageError));
    }),
    current: Effect.fn("UnifiedPushSubscriptions.current")(function* (subscription, eventAt) {
      const now = yield* DateTime.now;
      const rows = yield* sql`
        SELECT 1 FROM unified_push_subscriptions AS push
        INNER JOIN auth_sessions AS session ON session.session_id = push.session_id
        WHERE push.session_id = ${subscription.sessionId} AND push.revision = ${subscription.revision}
          AND push.registered_at <= ${eventAt} AND ${allowedSession(now)}
      `.pipe(Effect.mapError(storageError));
      return rows.length > 0;
    }),
    invalidate: Effect.fn("UnifiedPushSubscriptions.invalidate")(function* (subscription) {
      yield* sql`
        DELETE FROM unified_push_subscriptions
        WHERE session_id = ${subscription.sessionId} AND revision = ${subscription.revision}
      `.pipe(Effect.mapError(storageError));
    }),
  });
});

export const layer = Layer.effect(UnifiedPushSubscriptions, make);
