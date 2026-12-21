import * as Schema from "effect/Schema";
import { EnvironmentId, type UnifiedPushSubscriptionInput } from "@t3tools/contracts";
import { resolveThreadAlertKinds } from "@t3tools/client-runtime/state/thread-alert-kinds";
import type {
  UnifiedPushDistributor,
  UnifiedPushRegistration,
} from "../../../modules/t3-agent-notifications";

export interface UnifiedPushEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly enabled: boolean;
  readonly connection: "offline" | "checking" | "unauthorized" | "connected";
  readonly generation: number;
}

export type UnifiedPushEnvironmentStatus =
  | "disabled"
  | "offline"
  | "checking"
  | "unauthorized"
  | "unconfigured"
  | "missing-distributor"
  | "permission-denied"
  | "pending"
  | "distributor-failed"
  | "origin-mismatch"
  | "host-failed"
  | "registered";

export interface UnifiedPushSettingsSnapshot {
  readonly distributors: ReadonlyArray<UnifiedPushDistributor>;
  readonly selectedDistributor: string | null;
  readonly environments: ReadonlyArray<
    UnifiedPushEnvironment & { status: UnifiedPushEnvironmentStatus }
  >;
}

export const emptyUnifiedPushSettings: UnifiedPushSettingsSnapshot = {
  distributors: [],
  selectedDistributor: null,
  environments: [],
};

interface RegistrationInput {
  readonly enabled: boolean;
  readonly catalogReady: boolean;
  readonly environments: ReadonlyArray<UnifiedPushEnvironment>;
}

interface RegistrationDependencies {
  readonly hasNotificationPermission: () => Promise<boolean>;
  readonly distributors: () => ReadonlyArray<UnifiedPushDistributor>;
  readonly selectedDistributor: () => string | null;
  readonly selectDistributor: (packageName: string | null) => boolean;
  readonly registrations: () => ReadonlyArray<UnifiedPushRegistration>;
  readonly register: (
    environmentId: EnvironmentId,
    retry: boolean,
  ) => UnifiedPushRegistration | null;
  readonly unregister: (environmentId: EnvironmentId) => void;
  readonly getCapability: (
    environmentId: EnvironmentId,
  ) => Promise<{ origin: string | null } | null>;
  readonly upsertSubscription: (
    environmentId: EnvironmentId,
    input: UnifiedPushSubscriptionInput,
  ) => Promise<boolean>;
  readonly removeSubscription: (environmentId: EnvironmentId) => Promise<boolean>;
  readonly loadPendingRemovals: () => Promise<ReadonlyArray<EnvironmentId>>;
  readonly setPendingRemoval: (environmentId: EnvironmentId, pending: boolean) => Promise<void>;
  readonly publish: (snapshot: UnifiedPushSettingsSnapshot) => void;
}

type Registered = Extract<UnifiedPushRegistration, { state: "registered" }>;

function sameEndpoint(a: Registered, b: Registered) {
  return a.endpoint === b.endpoint && a.p256dh === b.p256dh && a.auth === b.auth;
}

function matchesOrigin(endpoint: string, origin: string): boolean {
  try {
    return new URL(endpoint).origin === origin;
  } catch {
    return false;
  }
}

export class UnifiedPushRevocationError extends Schema.TaggedError<UnifiedPushRevocationError>()(
  "UnifiedPushRevocationError",
  {},
) {}

export function createUnifiedPushRegistration(deps: RegistrationDependencies) {
  const acknowledged = new Map<EnvironmentId, { generation: number; registration: Registered }>();
  const pendingRemoval = new Set<EnvironmentId>();
  let removalsLoaded = false;
  let operations = Promise.resolve();

  function runSerial<A>(operation: () => Promise<A>): Promise<A> {
    const next = operations.then(operation);
    operations = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async function loadPendingRemovals() {
    if (removalsLoaded) return;
    for (const environmentId of await deps.loadPendingRemovals()) {
      pendingRemoval.add(environmentId);
    }
    removalsLoaded = true;
  }

  async function rememberRemoval(environmentId: EnvironmentId) {
    if (!pendingRemoval.has(environmentId)) {
      await deps.setPendingRemoval(environmentId, true);
      pendingRemoval.add(environmentId);
    }
    acknowledged.delete(environmentId);
  }

  async function forgetRemoval(environmentId: EnvironmentId) {
    await deps.setPendingRemoval(environmentId, false);
    pendingRemoval.delete(environmentId);
  }

  async function revokePending(environmentId: EnvironmentId, canReachHost: boolean) {
    if (!pendingRemoval.has(environmentId)) return true;
    if (!canReachHost || !(await deps.removeSubscription(environmentId))) return false;
    await forgetRemoval(environmentId);
    return true;
  }

  async function clearRegistration(
    environmentId: EnvironmentId,
    registration: UnifiedPushRegistration | undefined,
    canReachHost: boolean,
  ) {
    if (registration || acknowledged.has(environmentId)) await rememberRemoval(environmentId);
    if (registration) deps.unregister(environmentId);
    return revokePending(environmentId, canReachHost);
  }

  async function reconcileEnvironment(
    environment: UnifiedPushEnvironment,
    registration: UnifiedPushRegistration | undefined,
    options: {
      readonly enabled: boolean;
      readonly granted: boolean;
      readonly hasDistributor: boolean;
      readonly refresh: boolean;
      readonly retry: boolean;
    },
  ): Promise<UnifiedPushEnvironmentStatus> {
    const { environmentId, connection } = environment;
    const canReachHost = connection === "connected";
    const clear = () => clearRegistration(environmentId, registration, canReachHost);

    if (!options.enabled || !environment.enabled) {
      await clear();
      return "disabled";
    }
    if (!options.granted || !options.hasDistributor) {
      await clear();
      return options.granted ? "missing-distributor" : "permission-denied";
    }
    if (connection === "unauthorized") {
      await clear();
      return "unauthorized";
    }
    if (registration === undefined && acknowledged.has(environmentId)) {
      await rememberRemoval(environmentId);
    }
    if (!canReachHost) return connection;

    if (!(await revokePending(environmentId, true))) return "host-failed";
    const previous = acknowledged.get(environmentId);
    if (
      !options.refresh &&
      previous?.generation === environment.generation &&
      registration?.state === "registered" &&
      sameEndpoint(previous.registration, registration)
    ) {
      return "registered";
    }

    const capability = await deps.getCapability(environmentId);
    if (capability === null) return "host-failed";
    if (capability.origin === null) {
      await clear();
      return "unconfigured";
    }

    const originMismatch =
      registration?.state === "registered" &&
      !matchesOrigin(registration.endpoint, capability.origin);
    const replaceRegistration = originMismatch && options.retry;
    if (replaceRegistration && !(await clear())) return "host-failed";
    const retry =
      (options.retry && (registration?.state !== "registered" || originMismatch)) ||
      registration?.state === "unregistered";
    const current =
      registration === undefined || retry ? deps.register(environmentId, retry) : registration;
    if (current?.state !== "registered") {
      if (
        !replaceRegistration &&
        (previous || (registration && registration.state !== "pending"))
      ) {
        await rememberRemoval(environmentId);
        await revokePending(environmentId, true);
      }
      return current?.state === "pending" ? "pending" : "distributor-failed";
    }
    if (!matchesOrigin(current.endpoint, capability.origin)) {
      await rememberRemoval(environmentId);
      await revokePending(environmentId, true);
      return "origin-mismatch";
    }

    const accepted = await deps.upsertSubscription(environmentId, {
      endpoint: current.endpoint,
      p256dh: current.p256dh,
      auth: current.auth,
      preferences: {
        ...resolveThreadAlertKinds(false),
        notificationsEnabled: true,
        liveActivitiesEnabled: false,
      },
    });
    if (accepted) {
      acknowledged.set(environmentId, {
        generation: environment.generation,
        registration: current,
      });
    }
    return accepted ? "registered" : "host-failed";
  }

  return {
    reconcile(
      readInput: () => RegistrationInput,
      options: { readonly refresh?: boolean; readonly retry?: boolean } = {},
    ) {
      return runSerial(async () => {
        const input = readInput();
        if (!input.catalogReady) return;
        await loadPendingRemovals();

        const granted = input.enabled && (await deps.hasNotificationPermission());
        const distributors = deps.distributors();
        let selected = deps.selectedDistributor();
        const registrations = new Map(
          deps
            .registrations()
            .map((registration) => [EnvironmentId.make(registration.environmentId), registration]),
        );
        if (
          selected !== null &&
          !distributors.some(({ packageName }) => packageName === selected)
        ) {
          for (const environmentId of registrations.keys()) await rememberRemoval(environmentId);
          deps.selectDistributor(null);
          selected = null;
        }

        const known = new Set(input.environments.map(({ environmentId }) => environmentId));
        for (const environmentId of registrations.keys()) {
          if (known.has(environmentId)) continue;
          deps.unregister(environmentId);
          acknowledged.delete(environmentId);
        }
        for (const environmentId of pendingRemoval) {
          if (!known.has(environmentId)) await forgetRemoval(environmentId);
        }

        const settled = await Promise.allSettled(
          input.environments.map(async (environment) => ({
            ...environment,
            status: await reconcileEnvironment(
              environment,
              registrations.get(environment.environmentId),
              {
                enabled: input.enabled,
                granted,
                hasDistributor: selected !== null,
                refresh: options.refresh === true,
                retry: options.retry === true,
              },
            ),
          })),
        );
        const environments = settled.map((result) => {
          if (result.status === "rejected") throw result.reason;
          return result.value;
        });
        deps.publish({ distributors, selectedDistributor: selected, environments });
      });
    },
    selectDistributor(packageName: string) {
      return runSerial(async () => {
        if (packageName === deps.selectedDistributor()) return true;
        if (!deps.distributors().some((distributor) => distributor.packageName === packageName))
          return false;
        await loadPendingRemovals();
        for (const { environmentId } of deps.registrations()) {
          await rememberRemoval(EnvironmentId.make(environmentId));
        }
        return deps.selectDistributor(packageName);
      });
    },
    beforeDisconnect<A>(
      environmentId: EnvironmentId,
      kind: "disable" | "remove",
      canReachHost: () => boolean,
      mutate: () => Promise<A>,
      forceRemoval = false,
    ) {
      return runSerial(async () => {
        await loadPendingRemovals();
        const registration = deps
          .registrations()
          .find((entry) => entry.environmentId === environmentId);
        const reachable = canReachHost();
        const revoked = await clearRegistration(environmentId, registration, reachable);
        if (kind === "remove") {
          if (!revoked && !forceRemoval) throw new UnifiedPushRevocationError();
          if (!revoked) await forgetRemoval(environmentId);
        }
        return mutate();
      });
    },
  };
}
