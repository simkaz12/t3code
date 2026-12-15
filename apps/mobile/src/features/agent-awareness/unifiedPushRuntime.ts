import { hasSavedBearerRoute } from "@t3tools/client-runtime/connection";
import { createUnifiedPushCommands } from "@t3tools/client-runtime/rpc";
import { type AtomCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Notifications from "expo-notifications";
import { mSource, msg } from "gt-react-native";
import { AppState } from "react-native";

import {
  getUnifiedPushDistributor,
  getUnifiedPushDistributors,
  getUnifiedPushRegistrations,
  registerUnifiedPushEnvironment,
  selectUnifiedPushDistributor,
  setFirebaseMessagingAutoInitEnabled,
  subscribeUnifiedPushRegistrationChanges,
  supportsUnifiedPushNotifications,
  unregisterUnifiedPushEnvironment,
} from "../../../modules/t3-agent-notifications";
import * as Dialog from "../../components/ui/Dialog";
import type { MessageResolver } from "../../i18n/messages";
import { environmentCatalog } from "../../connection/catalog";
import { connectionAtomRuntime } from "../../connection/runtime";
import { loadPreferences, updatePreferences } from "../../persistence/imperative";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentSession } from "../../state/session";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import {
  retryAndroidConnectDeviceRemoval,
  setAndroidAgentNotificationDeliveryMode,
} from "./remoteRegistration";
import {
  createUnifiedPushRegistration,
  emptyUnifiedPushSettings,
  UnifiedPushRevocationError,
  type UnifiedPushEnvironment,
} from "./unifiedPushRegistration";

const isRevocationError = Schema.is(UnifiedPushRevocationError);

const commands = createUnifiedPushCommands(connectionAtomRuntime);

const runCommand = <W, A, E>(command: AtomCommand<W, A, E>, input: W) =>
  runAtomCommand(appAtomRegistry, command, input, { reportFailure: false });

export const unifiedPushSettingsAtom = Atom.make(emptyUnifiedPushSettings).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:unified-push:settings"),
);

const connectionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): UnifiedPushEnvironment["connection"] => {
    const state = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => null,
    );
    if (
      state?.phase === "blocked" &&
      (state.lastFailure?.reason === "authentication" || state.lastFailure?.reason === "permission")
    ) {
      return "unauthorized";
    }
    if (state?.phase !== "connected") return "offline";

    const prepared = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    if (prepared?.httpAuthorization?._tag !== "Bearer") return "offline";
    if (get(commands.upsertSubscription.permissionAtom(environmentId))) return "connected";
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return AsyncResult.isSuccess(session) && !session.waiting ? "unauthorized" : "checking";
  }),
);

const configurationAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  const catalog = get(environmentCatalog.catalogValueAtom);
  const mode = AsyncResult.isSuccess(preferences)
    ? (preferences.value.androidNotificationDelivery ?? "connect")
    : null;
  const enabled =
    mode === "unified-push" &&
    AsyncResult.isSuccess(preferences) &&
    preferences.value.unifiedPushNotificationsEnabled === true;
  const environments = [...catalog.entries].flatMap(
    ([environmentId, entry]): UnifiedPushEnvironment[] => {
      if (!hasSavedBearerRoute(entry)) return [];
      return [
        {
          environmentId,
          label: entry.target.label,
          enabled: entry.enabled,
          connection: entry.enabled ? get(connectionAtom(environmentId)) : "offline",
          generation: entry.enabled
            ? get(environmentCatalog.sessionGenerationAtom(environmentId))
            : 0,
        },
      ];
    },
  );
  return { mode, enabled, catalogReady: catalog.isReady && mode !== null, environments };
}).pipe(Atom.withLabel("mobile:unified-push:configuration"));

const registration = createUnifiedPushRegistration({
  hasNotificationPermission: async () =>
    (await Notifications.getPermissionsAsync().catch(() => null))?.granted === true,
  distributors: getUnifiedPushDistributors,
  selectedDistributor: getUnifiedPushDistributor,
  selectDistributor: selectUnifiedPushDistributor,
  registrations: getUnifiedPushRegistrations,
  register: registerUnifiedPushEnvironment,
  unregister: unregisterUnifiedPushEnvironment,
  getCapability: async (environmentId) => {
    const result = await runCommand(commands.getCapability, { environmentId, input: {} });
    return result._tag === "Success" ? result.value : null;
  },
  upsertSubscription: async (environmentId, input) => {
    const result = await runCommand(commands.upsertSubscription, { environmentId, input });
    return result._tag === "Success";
  },
  removeSubscription: async (environmentId) => {
    const result = await runCommand(commands.removeSubscription, { environmentId, input: {} });
    return result._tag === "Success";
  },
  loadPendingRemovals: async () => (await loadPreferences()).unifiedPushPendingRemovals ?? [],
  setPendingRemoval: async (environmentId, pending) => {
    await updatePreferences((preferences) => {
      const removals = new Set(preferences.unifiedPushPendingRemovals);
      if (pending) removals.add(environmentId);
      else removals.delete(environmentId);
      return { unifiedPushPendingRemovals: [...removals] };
    });
  },
  publish: (snapshot) => appAtomRegistry.set(unifiedPushSettingsAtom, snapshot),
});

const readConfiguration = () => appAtomRegistry.get(configurationAtom);

export function refreshUnifiedPushRegistration(retry = false): Promise<void> {
  return registration.reconcile(readConfiguration, { refresh: true, retry });
}

export async function chooseUnifiedPushDistributor(packageName: string): Promise<boolean> {
  if (!(await registration.selectDistributor(packageName))) return false;
  await refreshUnifiedPushRegistration();
  return true;
}

function retryDisconnect<A>(
  environmentId: EnvironmentId,
  kind: "disable" | "remove",
  mutate: () => Promise<A>,
  forceRemoval: boolean,
  m: MessageResolver,
) {
  beforeUnifiedPushEnvironmentDisconnect(environmentId, kind, mutate, forceRemoval, m).catch(() =>
    Dialog.alert(m(msg("Could not remove UnifiedPush alerts")), m(msg("Try again."))),
  );
}

export async function beforeUnifiedPushEnvironmentDisconnect<A>(
  environmentId: EnvironmentId,
  kind: "disable" | "remove",
  mutate: () => Promise<A>,
  forceRemoval = false,
  m: MessageResolver = mSource,
): Promise<A | undefined> {
  if (!supportsUnifiedPushNotifications()) return mutate();
  try {
    return await registration.beforeDisconnect(
      environmentId,
      kind,
      () => appAtomRegistry.get(connectionAtom(environmentId)) === "connected",
      mutate,
      forceRemoval,
    );
  } catch (error) {
    if (!isRevocationError(error)) throw error;
    Dialog.alert(
      m(msg("Could not remove UnifiedPush alerts")),
      m(
        msg(
          "The removal could not be confirmed with the host. Try again, or remove anyway and revoke this pairing on the host manually.",
        ),
      ),
      [
        { text: m(msg("Cancel")), style: "cancel" },
        {
          text: m(msg("Try again")),
          onPress: () => retryDisconnect(environmentId, kind, mutate, false, m),
        },
        {
          text: m(msg("Remove anyway")),
          style: "destructive",
          onPress: () => retryDisconnect(environmentId, kind, mutate, true, m),
        },
      ],
    );
    return undefined;
  }
}

export function installUnifiedPushRegistration(): () => void {
  if (!supportsUnifiedPushNotifications()) return () => {};
  let lastMode: ReturnType<typeof readConfiguration>["mode"] = null;
  const stopConfiguration = appAtomRegistry.subscribe(
    configurationAtom,
    ({ mode }) => {
      if (mode !== null && mode !== lastMode) {
        lastMode = mode;
        setFirebaseMessagingAutoInitEnabled(mode === "connect" && hasCloudPublicConfig());
        setAndroidAgentNotificationDeliveryMode(mode);
      }
      void registration.reconcile(readConfiguration).catch(() => {});
    },
    { immediate: true },
  );
  const stopNative = subscribeUnifiedPushRegistrationChanges(() => {
    void registration.reconcile(readConfiguration).catch(() => {});
  });
  const appState = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    retryAndroidConnectDeviceRemoval();
    void refreshUnifiedPushRegistration().catch(() => {});
  });
  return () => {
    stopConfiguration();
    stopNative();
    appState.remove();
  };
}
