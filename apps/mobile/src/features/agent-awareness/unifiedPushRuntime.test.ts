import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  RelayConnectionTarget,
  type ConnectionCatalogEntry,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import { refreshUnifiedPushRegistration, unifiedPushSettingsAtom } from "./unifiedPushRuntime";

const fixture = vi.hoisted(() => ({
  catalog: new Map<EnvironmentId, ConnectionCatalogEntry>(),
  prepared: new Map<EnvironmentId, PreparedConnection>(),
  capability: vi.fn(),
}));

vi.mock("../../connection/runtime", () => ({ connectionAtomRuntime: null }));
vi.mock("../../connection/catalog", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    environmentCatalog: {
      catalogValueAtom: Atom.make({ isReady: true, entries: fixture.catalog }),
      stateAtom: () => Atom.make(AsyncResult.success({ phase: "connected" })),
      sessionGenerationAtom: () => Atom.make(1),
    },
  };
});

vi.mock("../../state/session", async () => {
  const { Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  return {
    environmentSession: {
      preparedConnectionValueAtom: (environmentId: EnvironmentId) =>
        Atom.make(Option.fromNullishOr(fixture.prepared.get(environmentId))),
    },
  };
});

vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    mobilePreferencesAtom: Atom.make(
      AsyncResult.success({
        androidNotificationDelivery: "unified-push",
        unifiedPushNotificationsEnabled: true,
      }),
    ),
  };
});

vi.mock("@t3tools/client-runtime/rpc", async () => {
  const { Atom } = await import("effect/reactivity");
  const Effect = await import("effect/Effect");
  return {
    createUnifiedPushCommands: () => ({
      getCapability: {
        run: (_registry: unknown, input: { environmentId: EnvironmentId }) =>
          Effect.sync(() => {
            fixture.capability(input.environmentId);
            return { origin: null };
          }),
      },
      upsertSubscription: { permissionAtom: () => Atom.make(true) },
      removeSubscription: {},
    }),
  };
});

vi.mock("expo-notifications", () => ({ getPermissionsAsync: async () => ({ granted: true }) }));
vi.mock("react-native", () => ({ AppState: {} }));
vi.mock("../cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("./remoteRegistration", () => ({
  retryAndroidConnectDeviceRemoval: vi.fn(),
  setAndroidAgentNotificationDeliveryMode: vi.fn(),
}));
vi.mock("../../persistence/imperative", () => ({
  loadPreferences: async () => ({}),
  updatePreferences: vi.fn(),
}));
vi.mock("../../../modules/t3-agent-notifications", () => ({
  getUnifiedPushDistributor: () => "test.ntfy",
  getUnifiedPushDistributors: () => [{ packageName: "test.ntfy", label: "ntfy" }],
  getUnifiedPushRegistrations: () => [],
  registerUnifiedPushEnvironment: vi.fn(),
  selectUnifiedPushDistributor: vi.fn(),
  setFirebaseMessagingAutoInitEnabled: vi.fn(),
  subscribeUnifiedPushRegistrationChanges: vi.fn(),
  supportsUnifiedPushNotifications: () => true,
  unregisterUnifiedPushEnvironment: vi.fn(),
}));

function addEnvironment(name: string, options: { savedDirect: boolean; activeDirect: boolean }) {
  const environmentId = EnvironmentId.make(name);
  const label = name;
  const httpBaseUrl = "https://t3.example.test/";
  const wsBaseUrl = "wss://t3.example.test/ws";
  const direct = new BearerConnectionTarget({ environmentId, label, connectionId: name });
  const learned = new BearerConnectionTarget({
    environmentId,
    label,
    connectionId: `learned:${name}`,
  });
  const relay = new RelayConnectionTarget({ environmentId, label });
  fixture.catalog.set(environmentId, {
    enabled: true,
    target: options.savedDirect ? direct : relay,
    profile: options.savedDirect
      ? Option.some(
          new BearerConnectionProfile({
            environmentId,
            label,
            connectionId: direct.connectionId,
            httpBaseUrl,
            wsBaseUrl,
          }),
        )
      : Option.none(),
    alternateRoutes: [
      {
        target: learned,
        profile: Option.some(
          new BearerConnectionProfile({
            environmentId,
            label,
            connectionId: learned.connectionId,
            httpBaseUrl,
            wsBaseUrl,
            learned: true,
            authorization: "t3-connect",
          }),
        ),
      },
    ],
  });
  fixture.prepared.set(environmentId, {
    environmentId,
    label,
    httpBaseUrl,
    socketUrl: wsBaseUrl,
    target: options.activeDirect ? direct : learned,
    httpAuthorization: options.activeDirect
      ? { _tag: "Bearer", token: "test-token" }
      : { _tag: "Dpop", accessToken: "test-connect-dpop", expiresAtEpochMs: 10_000 },
  });
  return environmentId;
}

describe("UnifiedPush registration routes", () => {
  it("waits for the saved pairing when a learned route uses T3 Connect credentials", async () => {
    const direct = addEnvironment("direct", { savedDirect: true, activeDirect: true });
    const fallback = addEnvironment("fallback", { savedDirect: true, activeDirect: false });
    addEnvironment("cloud-only", { savedDirect: false, activeDirect: false });

    await refreshUnifiedPushRegistration();

    expect(fixture.capability).toHaveBeenCalledExactlyOnceWith(direct);
    expect(appAtomRegistry.get(unifiedPushSettingsAtom).environments).toMatchObject([
      { environmentId: direct, status: "unconfigured" },
      { environmentId: fallback, status: "offline" },
    ]);
  });
});
