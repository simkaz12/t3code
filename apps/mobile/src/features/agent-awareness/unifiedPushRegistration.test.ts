import { EnvironmentId, UnifiedPushSubscriptionInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import type { UnifiedPushRegistration } from "../../../modules/t3-agent-notifications";
import {
  createUnifiedPushRegistration,
  emptyUnifiedPushSettings,
  UnifiedPushRevocationError,
  type UnifiedPushEnvironment,
} from "./unifiedPushRegistration";

const host = EnvironmentId.make("test-host");
const otherHost = EnvironmentId.make("other-host");
const origin = "http://ntfy.test:2586";
const ntfy = { packageName: "test.ntfy", label: "ntfy" };
const decodeSubscription = Schema.decodeUnknownSync(UnifiedPushSubscriptionInput);

function endpoint(environmentId: EnvironmentId, topic: string): UnifiedPushRegistration {
  return {
    environmentId,
    state: "registered",
    endpoint: `${origin}/up${topic}?value=1`,
    p256dh: "a".repeat(87),
    auth: "b".repeat(22),
  };
}

function environment(environmentId: EnvironmentId): UnifiedPushEnvironment {
  return {
    environmentId,
    label: environmentId,
    enabled: true,
    connection: "connected",
    generation: 1,
  };
}

function setup() {
  let snapshot = emptyUnifiedPushSettings;
  const local = new Map<string, UnifiedPushRegistration>();
  const posted = new Map<EnvironmentId, UnifiedPushSubscriptionInput>();
  const pendingRemoval = new Set<EnvironmentId>();
  const input = {
    enabled: true,
    catalogReady: true,
    environments: [environment(host), environment(otherHost)],
  };
  const device = {
    selected: ntfy.packageName as string | null,
    installed: [ntfy],
    permission: true,
  };
  const dependencies = {
    hasNotificationPermission: async () => device.permission,
    selectedDistributor: () => device.selected,
    distributors: () => device.installed,
    selectDistributor: (packageName: string | null) => {
      device.selected = packageName;
      local.clear();
      return true;
    },
    registrations: () => [...local.values()],
    register: vi.fn((environmentId: EnvironmentId) => {
      const pending = { environmentId, state: "pending" } as const;
      local.set(environmentId, pending);
      return pending;
    }),
    unregister: (environmentId: EnvironmentId) => {
      local.delete(environmentId);
    },
    getCapability: vi.fn(async (environmentId: EnvironmentId) => ({
      origin: environmentId === host ? origin : null,
    })),
    upsertSubscription: vi.fn(
      async (environmentId: EnvironmentId, subscription: UnifiedPushSubscriptionInput) => {
        posted.set(environmentId, decodeSubscription(subscription));
        return true;
      },
    ),
    removeSubscription: vi.fn(async (environmentId: EnvironmentId) => {
      posted.delete(environmentId);
      return true;
    }),
    loadPendingRemovals: async () => [...pendingRemoval],
    setPendingRemoval: async (environmentId: EnvironmentId, pending: boolean) => {
      if (pending) pendingRemoval.add(environmentId);
      else pendingRemoval.delete(environmentId);
    },
    publish: (value: typeof snapshot) => {
      snapshot = value;
    },
  };
  let coordinator = createUnifiedPushRegistration(dependencies);
  return {
    get coordinator() {
      return coordinator;
    },
    dependencies,
    device,
    input,
    local,
    pendingRemoval,
    posted,
    restart: () => {
      coordinator = createUnifiedPushRegistration(dependencies);
    },
    reconcile: () => coordinator.reconcile(() => input),
    status: (environmentId: EnvironmentId) =>
      snapshot.environments.find((entry) => entry.environmentId === environmentId)?.status,
  };
}

describe("UnifiedPush registration", () => {
  it.each(["disable alerts", "lose distributor"] as const)(
    "revokes on reconnection after an app restart when offline to %s",
    async (change) => {
      const fixture = setup();
      fixture.local.set(host, endpoint(host, "before-restart"));
      await fixture.reconcile();

      fixture.input.environments = [{ ...environment(host), connection: "offline" }];
      if (change === "disable alerts") fixture.input.enabled = false;
      else fixture.device.installed = [];
      await fixture.reconcile();
      expect(fixture.local.has(host)).toBe(false);
      expect(fixture.posted.has(host)).toBe(true);

      fixture.restart();
      await fixture.reconcile();
      expect(fixture.dependencies.removeSubscription).not.toHaveBeenCalled();
      fixture.input.environments = [{ ...environment(host), generation: 2 }];
      await fixture.reconcile();
      await fixture.reconcile();
      expect(fixture.dependencies.removeSubscription).toHaveBeenCalledExactlyOnceWith(host);
      expect(fixture.posted.has(host)).toBe(false);
      expect(fixture.pendingRemoval.size).toBe(0);
    },
  );

  it("keeps a failed revocation across restart and clears it before posting a fresh endpoint", async () => {
    const fixture = setup();
    fixture.local.set(host, endpoint(host, "before-restart"));
    await fixture.reconcile();

    fixture.input.enabled = false;
    fixture.dependencies.removeSubscription.mockResolvedValueOnce(false);
    await fixture.reconcile();
    expect(fixture.local.has(host)).toBe(false);
    expect(fixture.pendingRemoval.has(host)).toBe(true);

    fixture.restart();
    fixture.input.enabled = true;
    fixture.dependencies.removeSubscription.mockResolvedValueOnce(false);
    await fixture.reconcile();
    expect(fixture.dependencies.register).not.toHaveBeenCalled();

    await fixture.reconcile();
    expect(fixture.status(host)).toBe("pending");
    expect(fixture.pendingRemoval.size).toBe(0);
    expect(fixture.posted.has(host)).toBe(false);
    fixture.local.set(host, endpoint(host, "fresh"));
    await fixture.reconcile();
    await fixture.reconcile();
    expect(fixture.dependencies.removeSubscription).toHaveBeenCalledTimes(3);
    expect(fixture.posted.get(host)?.endpoint).toBe(`${origin}/upfresh?value=1`);
  });

  it("registers on a configured paired host, rolls the endpoint, and disables and re-enables alerts", async () => {
    const fixture = setup();
    await fixture.reconcile();
    expect(fixture.status(host)).toBe("pending");
    expect(fixture.status(otherHost)).toBe("unconfigured");
    expect(fixture.posted.size).toBe(0);
    expect(fixture.dependencies.register).toHaveBeenCalledExactlyOnceWith(host, false);

    fixture.local.set(host, endpoint(host, "first"));
    await fixture.reconcile();
    expect(fixture.status(host)).toBe("registered");
    expect(fixture.posted.get(host)).toEqual({
      endpoint: `${origin}/upfirst?value=1`,
      p256dh: "a".repeat(87),
      auth: "b".repeat(22),
      preferences: {
        liveActivitiesEnabled: false,
        notificationsEnabled: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
      },
    });

    fixture.local.set(host, endpoint(host, "rotated"));
    await fixture.reconcile();
    await fixture.reconcile();
    expect(fixture.dependencies.upsertSubscription).toHaveBeenCalledTimes(2);
    expect(fixture.posted.get(host)?.endpoint).toBe(`${origin}/uprotated?value=1`);

    fixture.input.enabled = false;
    await fixture.reconcile();
    expect(fixture.status(host)).toBe("disabled");
    expect(fixture.local.has(host)).toBe(false);
    expect(fixture.posted.has(host)).toBe(false);

    fixture.input.enabled = true;
    await fixture.reconcile();
    expect(fixture.status(host)).toBe("pending");
    fixture.local.set(host, endpoint(host, "enabled-again"));
    await fixture.reconcile();
    expect(fixture.posted.get(host)?.endpoint).toBe(`${origin}/upenabled-again?value=1`);
  });

  it.each(["disable", "remove"] as const)(
    "revokes the subscription before environment %s",
    async (operation) => {
      const fixture = setup();
      fixture.local.set(host, endpoint(host, "saved"));
      await fixture.reconcile();
      const mutate = vi.fn(async () => {
        expect(fixture.local.has(host)).toBe(false);
        expect(fixture.posted.has(host)).toBe(false);
        fixture.input.environments =
          operation === "remove"
            ? [environment(otherHost)]
            : [{ ...environment(host), enabled: false }, environment(otherHost)];
      });

      await fixture.coordinator.beforeDisconnect(host, operation, () => true, mutate);
      await fixture.reconcile();
      expect(mutate).toHaveBeenCalledOnce();
      expect(fixture.dependencies.removeSubscription).toHaveBeenCalledExactlyOnceWith(host);
    },
  );

  it("blocks removal while the host rejects revocation until it is forced", async () => {
    const fixture = setup();
    fixture.local.set(host, endpoint(host, "saved"));
    await fixture.reconcile();
    fixture.dependencies.removeSubscription.mockResolvedValue(false);
    const mutate = vi.fn(async () => {});

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(
        fixture.coordinator.beforeDisconnect(host, "remove", () => true, mutate),
      ).rejects.toThrow(UnifiedPushRevocationError);
    }
    expect(mutate).not.toHaveBeenCalled();
    expect(fixture.pendingRemoval.has(host)).toBe(true);

    await fixture.coordinator.beforeDisconnect(host, "remove", () => true, mutate, true);
    expect(mutate).toHaveBeenCalledOnce();
    expect(fixture.pendingRemoval.has(host)).toBe(false);
  });

  it("blocks offline removal of a registered environment until it is forced", async () => {
    const fixture = setup();
    fixture.local.set(host, endpoint(host, "saved"));
    await fixture.reconcile();
    const mutate = vi.fn(async () => {});

    await expect(
      fixture.coordinator.beforeDisconnect(host, "remove", () => false, mutate),
    ).rejects.toThrow(UnifiedPushRevocationError);
    expect(mutate).not.toHaveBeenCalled();
    expect(fixture.dependencies.removeSubscription).not.toHaveBeenCalled();

    await fixture.coordinator.beforeDisconnect(host, "remove", () => false, mutate, true);
    expect(mutate).toHaveBeenCalledOnce();
    expect(fixture.pendingRemoval.has(host)).toBe(false);
  });

  it("removes a never-registered environment without prompting while offline", async () => {
    const fixture = setup();
    const mutate = vi.fn(async () => {});

    await fixture.coordinator.beforeDisconnect(host, "remove", () => false, mutate);
    expect(mutate).toHaveBeenCalledOnce();
  });

  it("retries removal after a rejected revocation once the host accepts it", async () => {
    const fixture = setup();
    fixture.local.set(host, endpoint(host, "saved"));
    await fixture.reconcile();
    fixture.dependencies.removeSubscription.mockResolvedValueOnce(false);
    const mutate = vi.fn(async () => {});

    await expect(
      fixture.coordinator.beforeDisconnect(host, "remove", () => true, mutate),
    ).rejects.toThrow(UnifiedPushRevocationError);
    await fixture.coordinator.beforeDisconnect(host, "remove", () => true, mutate);
    expect(mutate).toHaveBeenCalledOnce();
    expect(fixture.dependencies.removeSubscription).toHaveBeenCalledTimes(2);
  });

  it("disables even when the host rejects revocation and retries it on a later reconcile", async () => {
    const fixture = setup();
    fixture.local.set(host, endpoint(host, "saved"));
    await fixture.reconcile();
    fixture.dependencies.removeSubscription.mockResolvedValue(false);
    const mutate = vi.fn(async () => {
      fixture.input.environments = [{ ...environment(host), enabled: false }];
    });

    await fixture.coordinator.beforeDisconnect(host, "disable", () => true, mutate);
    expect(mutate).toHaveBeenCalledOnce();
    expect(fixture.pendingRemoval.has(host)).toBe(true);

    fixture.dependencies.removeSubscription.mockResolvedValue(true);
    fixture.input.environments = [environment(host)];
    await fixture.reconcile();
    expect(fixture.dependencies.removeSubscription).toHaveBeenCalledTimes(2);
    expect(fixture.pendingRemoval.has(host)).toBe(false);
  });

  it("withholds registration on permission denial and revokes it if permission is removed later", async () => {
    const fixture = setup();
    fixture.device.permission = false;
    await fixture.reconcile();
    expect(fixture.status(host)).toBe("permission-denied");
    expect(fixture.dependencies.register).not.toHaveBeenCalled();

    fixture.device.permission = true;
    fixture.local.set(host, endpoint(host, "saved"));
    await fixture.reconcile();
    fixture.device.permission = false;
    await fixture.reconcile();
    expect(fixture.status(host)).toBe("permission-denied");
    expect(fixture.local.has(host)).toBe(false);
    expect(fixture.posted.has(host)).toBe(false);
  });

  it("revokes a retained registration when its distributor disappears", async () => {
    const fixture = setup();
    fixture.local.set(host, endpoint(host, "saved"));
    await fixture.reconcile();

    fixture.device.installed = [];
    await fixture.reconcile();
    expect(fixture.device.selected).toBeNull();
    expect(fixture.status(host)).toBe("missing-distributor");
    expect(fixture.posted.has(host)).toBe(false);
    expect(fixture.dependencies.register).not.toHaveBeenCalled();
  });

  it("blocks delivery after pairing authorization is lost", async () => {
    const fixture = setup();
    fixture.local.set(host, endpoint(host, "saved"));
    await fixture.reconcile();

    fixture.input.environments = [{ ...environment(host), connection: "unauthorized" }];
    await fixture.reconcile();
    expect(fixture.status(host)).toBe("unauthorized");
    expect(fixture.local.has(host)).toBe(false);
    expect(fixture.dependencies.removeSubscription).not.toHaveBeenCalled();

    fixture.input.environments = [{ ...environment(host), generation: 2 }];
    await fixture.reconcile();
    expect(fixture.dependencies.removeSubscription).toHaveBeenCalledExactlyOnceWith(host);
    expect(fixture.status(host)).toBe("pending");
  });
});
