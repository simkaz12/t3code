import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

export function createUnifiedPushCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    getCapability: createEnvironmentRpcCommand(runtime, {
      label: "unified-push:get-capability",
      tag: WS_METHODS.unifiedPushGetCapability,
    }),
    upsertSubscription: createEnvironmentRpcCommand(runtime, {
      label: "unified-push:upsert-subscription",
      tag: WS_METHODS.unifiedPushUpsertSubscription,
    }),
    removeSubscription: createEnvironmentRpcCommand(runtime, {
      label: "unified-push:remove-subscription",
      tag: WS_METHODS.unifiedPushRemoveSubscription,
    }),
  };
}
