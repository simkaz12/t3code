import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { AuthOrchestrationReadScope, AuthSessionId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as UnifiedPushSubscriptions from "./UnifiedPushSubscriptions.ts";

const origin = "http://10.8.0.1:2586";
const config = ConfigProvider.fromUnknown({ T3CODE_UNIFIED_PUSH_ORIGIN: origin });
const layer = UnifiedPushSubscriptions.layer.pipe(
  Layer.provide(ConfigProvider.layer(config)),
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(Sqlite.layerMemory),
);

const register = (id: string, endpoint: string) => ({
  sessionId: AuthSessionId.make(id),
  input: {
    endpoint: `${origin}/up${endpoint}?up=1`,
    p256dh:
      "BEeLuYDe32qEYZUjBeXxgepzCeVS19Ilr_TrMJl6u3xXVTaOMCPYatBWe8vq7JxFegolKJ413J65ppkmQDO7Pjg",
    auth: "b-TXmA1pmvieFbE85fZB1A",
    preferences: {
      notificationsEnabled: true,
      notifyOnCompletion: true,
      notifyOnApproval: true,
      notifyOnInput: true,
      notifyOnFailure: false,
      liveActivitiesEnabled: false,
    },
  },
});

const addPairedSession = Effect.fn("UnifiedPushTest.addPairedSession")(function* (
  sessionId: AuthSessionId,
  ttlMs = 60_000,
  scopes: ReadonlyArray<string> = [AuthOrchestrationReadScope],
) {
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  yield* sql`
    INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
    VALUES (${sessionId}, 'mobile', ${JSON.stringify(scopes)}, 'bearer-access-token',
      ${DateTime.formatIso(now)}, ${DateTime.formatIso(DateTime.add(now, { milliseconds: ttlMs }))})
  `;
  return now.epochMilliseconds;
});

describe("UnifiedPush subscriptions", () => {
  it.effect("binds registration and removal to an active paired session", () =>
    Effect.gen(function* () {
      const subscriptions = yield* UnifiedPushSubscriptions.UnifiedPushSubscriptions;
      const one = register("one", "123");
      const two = register("two", "456");
      const replacement = register("replacement", "123");
      const denied = register("denied", "789");
      const eventAt = yield* addPairedSession(one.sessionId);
      yield* addPairedSession(two.sessionId);
      yield* addPairedSession(replacement.sessionId);
      yield* addPairedSession(denied.sessionId, 60_000, []);
      const failure = yield* subscriptions.upsert(denied.sessionId, denied.input).pipe(Effect.flip);
      expect(failure.reason).toBe("inactive-session");
      yield* subscriptions.upsert(one.sessionId, one.input);
      yield* subscriptions.upsert(two.sessionId, two.input);
      const original = (yield* subscriptions.list(eventAt)).find(
        (row) => row.sessionId === one.sessionId,
      );
      if (original === undefined) throw new Error("Missing original registration");
      yield* subscriptions.upsert(replacement.sessionId, {
        ...replacement.input,
        auth: "a-TXmA1pmvieFbE85fZB1A",
      });
      expect(yield* subscriptions.current(original, eventAt)).toBe(true);
      expect(yield* subscriptions.list(eventAt)).toHaveLength(3);
      yield* subscriptions.upsert(replacement.sessionId, replacement.input);
      expect(yield* subscriptions.current(original, eventAt)).toBe(false);
      yield* subscriptions.remove(one.sessionId);
      yield* subscriptions.remove(one.sessionId);
      expect((yield* subscriptions.list(eventAt)).map((row) => row.sessionId)).toEqual([
        two.sessionId,
        replacement.sessionId,
      ]);
      yield* subscriptions.remove(replacement.sessionId);
      expect((yield* subscriptions.list(eventAt)).map((row) => row.sessionId)).toEqual([
        two.sessionId,
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rechecks queued delivery after rotation, revocation and expiry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const subscriptions = yield* UnifiedPushSubscriptions.UnifiedPushSubscriptions;
      const one = register("one", "123");
      const two = register("two", "456");
      const eventAt = yield* addPairedSession(one.sessionId);
      yield* addPairedSession(two.sessionId, 1000);
      yield* subscriptions.upsert(one.sessionId, one.input);
      yield* subscriptions.upsert(two.sessionId, two.input);
      const rows = yield* subscriptions.list(eventAt);
      const queuedOne = rows.find((row) => row.sessionId === one.sessionId);
      const queuedTwo = rows.find((row) => row.sessionId === two.sessionId);
      if (queuedOne === undefined || queuedTwo === undefined)
        throw new Error("Missing test registration");

      yield* subscriptions.upsert(one.sessionId, one.input);
      expect(yield* subscriptions.current(queuedOne, eventAt)).toBe(true);
      yield* subscriptions.upsert(one.sessionId, { ...one.input, endpoint: `${origin}/up789` });
      expect(yield* subscriptions.current(queuedOne, eventAt)).toBe(false);
      yield* subscriptions.invalidate(queuedOne);
      expect(
        (yield* subscriptions.list(eventAt)).some((row) => row.sessionId === one.sessionId),
      ).toBe(true);

      yield* sql`UPDATE auth_sessions SET revoked_at = 'revoked' WHERE session_id = ${one.sessionId}`;
      expect(
        yield* sql`SELECT 1 FROM unified_push_subscriptions WHERE session_id = ${one.sessionId}`,
      ).toHaveLength(0);
      yield* TestClock.adjust("1 second");
      expect(yield* subscriptions.current(queuedTwo, eventAt)).toBe(false);
      expect(yield* subscriptions.list(eventAt)).toHaveLength(0);
    }).pipe(Effect.provide(layer)),
  );
});
