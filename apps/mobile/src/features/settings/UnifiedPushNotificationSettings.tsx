import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted, settleAsyncResult } from "@t3tools/client-runtime/state/runtime";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Linking } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { runtime } from "../../lib/runtime";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  getAgentAwarenessRegistrationStatus,
  retryAndroidConnectDeviceRemoval,
  subscribeAgentAwarenessRegistrationStatus,
} from "../agent-awareness/remoteRegistration";
import type { UnifiedPushEnvironmentStatus } from "../agent-awareness/unifiedPushRegistration";
import {
  chooseUnifiedPushDistributor,
  refreshUnifiedPushRegistration,
  unifiedPushSettingsAtom,
} from "../agent-awareness/unifiedPushRuntime";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const environmentStatusText = {
  disabled: msg("Off"),
  offline: msg("Waiting for a direct connection"),
  checking: msg("Checking pairing permissions"),
  unauthorized: msg("Pair again with permission to read agent activity"),
  unconfigured: msg("UnifiedPush is not configured on this host"),
  "missing-distributor": msg("Choose an installed distributor"),
  "permission-denied": msg("Allow notifications in Android Settings"),
  pending: msg("Waiting for the distributor"),
  "distributor-failed": msg("Distributor registration failed"),
  "origin-mismatch": msg("The ntfy server must match the host's UnifiedPush configuration"),
  "host-failed": msg("Could not register with this host"),
  registered: msg("Registered"),
} satisfies Record<UnifiedPushEnvironmentStatus, string | Msg>;

export function UnifiedPushNotificationSettings({ enabled }: { readonly enabled: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const settings = useAtomValue(unifiedPushSettingsAtom);
  const connectStatus = useSyncExternalStore(
    subscribeAgentAwarenessRegistrationStatus,
    getAgentAwarenessRegistrationStatus,
  );
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const [busy, setBusy] = useState(false);

  const run = (operation: () => Promise<void>) => {
    setBusy(true);
    return operation()
      .catch(() => Dialog.alert(gt`Could not update UnifiedPush`, gt`Try again.`))
      .finally(() => setBusy(false));
  };

  const requestPermission = async () => {
    const result = await settleAsyncResult(() =>
      runtime.runPromiseExit(requestAgentNotificationPermission),
    );
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt`Notification permission unavailable`,
          gt`Allow ${{ product: "T3 Code" }} notifications in Android Settings.`,
        );
      }
      return;
    }
    if (result.value.type === "denied" && !result.value.canAskAgain) {
      Dialog.alert(
        gt`Notification permission needed`,
        gt`Allow ${{ product: "T3 Code" }} notifications in Android Settings.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
        ],
      );
    }
  };

  const setEnabled = async (value: boolean) => {
    if (value) await requestPermission();
    const saved = await savePreferences({ unifiedPushNotificationsEnabled: value });
    if (saved._tag === "Failure") {
      if (!isAtomCommandInterrupted(saved)) {
        throw new Error("Could not save notification settings.");
      }
      return;
    }
    await refreshUnifiedPushRegistration(value);
  };

  const needsPermission = settings.environments.some(
    ({ status }) => status === "permission-denied",
  );
  const canRetry = settings.environments.some(
    ({ status }) =>
      status === "pending" ||
      status === "distributor-failed" ||
      status === "origin-mismatch" ||
      status === "host-failed",
  );

  return (
    <>
      <SettingsSection
        title={gt`UnifiedPush`}
        footer={gt`Get alerts from supported environments paired directly with this phone.`}
      >
        <SettingsSwitchRow
          icon="bell.badge"
          label={gt`Device Notifications`}
          value={enabled}
          disabled={busy}
          onValueChange={(value) => void run(() => setEnabled(value))}
        />
        {needsPermission ? (
          <SettingsRow
            icon="bell.badge"
            label={gt`Allow notifications`}
            disabled={busy}
            onPress={() =>
              void run(async () => {
                await requestPermission();
                await refreshUnifiedPushRegistration();
              })
            }
          />
        ) : null}
        {connectStatus === "removing-connect" || connectStatus === "connect-removal-failed" ? (
          <SettingsRow
            icon="arrow.clockwise"
            label={
              connectStatus === "removing-connect"
                ? gt`Removing ${{ product: "T3 Connect" }} registration`
                : gt`Retry ${{ product: "T3 Connect" }} removal`
            }
            value={gt`${{ product: "T3 Connect" }} can still send alerts through Firebase until removal succeeds.`}
            disabled={connectStatus === "removing-connect"}
            onPress={retryAndroidConnectDeviceRemoval}
          />
        ) : null}
      </SettingsSection>
      <SettingsSection
        title={gt`Distributor`}
        footer={
          settings.distributors.length === 0
            ? gt`Install ntfy, set its default server to your private ntfy server, then return here.`
            : gt`Set the selected distributor to use the ntfy server configured on your ${{ product: "T3 Code" }} host.`
        }
      >
        {settings.distributors.map(({ packageName, label }) => (
          <SettingsRow
            key={packageName}
            icon="wifi"
            label={label}
            value={settings.selectedDistributor === packageName ? gt`Selected` : undefined}
            disabled={busy || settings.selectedDistributor === packageName}
            onPress={() =>
              void run(async () => {
                if (!(await chooseUnifiedPushDistributor(packageName))) {
                  Dialog.alert(
                    gt`Distributor unavailable`,
                    gt`Check that the distributor is installed.`,
                  );
                }
              })
            }
          />
        ))}
      </SettingsSection>
      {enabled ? (
        <SettingsSection
          title={gt`Environments`}
          footer={
            settings.environments.length === 0
              ? gt`Pair with an environment using a direct connection.`
              : undefined
          }
        >
          {settings.environments.map(({ environmentId, label, status }) => (
            <SettingsRow
              key={environmentId}
              icon="desktopcomputer"
              label={label}
              value={m(environmentStatusText[status])}
              disabled
            />
          ))}
          {canRetry ? (
            <SettingsRow
              icon="arrow.clockwise"
              label={gt`Retry registration`}
              disabled={busy}
              onPress={() => void run(() => refreshUnifiedPushRegistration(true))}
            />
          ) : null}
        </SettingsSection>
      ) : null}
    </>
  );
}
