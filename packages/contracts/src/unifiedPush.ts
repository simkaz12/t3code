import * as Schema from "effect/Schema";

import { EnvironmentId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { RelayAgentAwarenessPreferences } from "./relay.ts";

export const UnifiedPushCapability = Schema.Struct({
  origin: Schema.NullOr(TrimmedNonEmptyString),
});

export const UnifiedPushSubscriptionInput = Schema.Struct({
  endpoint: TrimmedNonEmptyString.check(Schema.isMaxLength(1000)),
  p256dh: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{87}=?$/)),
  auth: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}={0,2}$/)),
  preferences: RelayAgentAwarenessPreferences,
});
export type UnifiedPushSubscriptionInput = typeof UnifiedPushSubscriptionInput.Type;

export const UnifiedPushAlertPhase = Schema.Literals([
  "completed",
  "failed",
  "waiting_for_input",
  "waiting_for_approval",
]);
export type UnifiedPushAlertPhase = typeof UnifiedPushAlertPhase.Type;

export const UnifiedPushAlert = Schema.Struct({
  version: Schema.Literal(1),
  source: Schema.Literal("unified-push"),
  environmentId: EnvironmentId,
  threadId: ThreadId,
  phase: UnifiedPushAlertPhase,
  alert_id: TrimmedNonEmptyString,
  alert_title: TrimmedNonEmptyString,
  alert_body: TrimmedNonEmptyString,
  emittedAt: Schema.Int,
  expiresAt: Schema.Int,
});
export type UnifiedPushAlert = typeof UnifiedPushAlert.Type;

export class UnifiedPushSubscriptionError extends Schema.TaggedError<UnifiedPushSubscriptionError>()(
  "UnifiedPushSubscriptionError",
  {
    reason: Schema.Literals([
      "unconfigured",
      "invalid-subscription",
      "inactive-session",
      "storage",
    ]),
  },
) {
  override get message() {
    switch (this.reason) {
      case "unconfigured":
        return "Direct notifications are unavailable on this environment.";
      case "invalid-subscription":
        return "The UnifiedPush subscription does not match this environment's ntfy setup.";
      case "inactive-session":
        return "This pairing cannot register direct notifications.";
      case "storage":
        return "Could not save direct notifications.";
    }
  }
}
