import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

export interface UnifiedPushDistributor {
  readonly packageName: string;
  readonly label: string;
}

export type UnifiedPushRegistration = { readonly environmentId: string } & (
  | {
      readonly state: "registered";
      readonly endpoint: string;
      readonly p256dh: string;
      readonly auth: string;
    }
  | { readonly state: "failed"; readonly error: string }
  | { readonly state: "pending" | "unregistered" | "unavailable" }
);

export interface UnifiedPushRegistrationChange {
  readonly environmentId: string;
}

interface NativeUnifiedPushNotifications {
  setFirebaseMessagingAutoInitEnabled?(enabled: boolean): boolean;
  getUnifiedPushDistributors?(): UnifiedPushDistributor[];
  getUnifiedPushDistributor?(): string | null;
  selectUnifiedPushDistributor?(packageName: string | null): boolean;
  getUnifiedPushRegistrations?(): UnifiedPushRegistration[];
  getUnifiedPushRegistration?(environmentId: string): UnifiedPushRegistration | null;
  registerUnifiedPushEnvironment?(
    environmentId: string,
    scheme: string,
    retry: boolean,
  ): UnifiedPushRegistration | null;
  unregisterUnifiedPushEnvironment?(environmentId: string): void;
  addListener?(
    eventName: "onUnifiedPushRegistrationChange",
    listener: (event: UnifiedPushRegistrationChange) => void,
  ): { remove(): void };
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<NativeUnifiedPushNotifications>("T3AgentNotifications")
    : null;

export function setFirebaseMessagingAutoInitEnabled(enabled: boolean): boolean {
  return native?.setFirebaseMessagingAutoInitEnabled?.(enabled) ?? false;
}

export function supportsUnifiedPushNotifications(): boolean {
  return typeof native?.registerUnifiedPushEnvironment === "function";
}

export function getUnifiedPushDistributors(): UnifiedPushDistributor[] {
  return native?.getUnifiedPushDistributors?.() ?? [];
}

export function getUnifiedPushDistributor(): string | null {
  return native?.getUnifiedPushDistributor?.() ?? null;
}

export function selectUnifiedPushDistributor(packageName: string | null): boolean {
  return native?.selectUnifiedPushDistributor?.(packageName) ?? false;
}

export function getUnifiedPushRegistrations(): UnifiedPushRegistration[] {
  return native?.getUnifiedPushRegistrations?.() ?? [];
}

export function getUnifiedPushRegistration(environmentId: string): UnifiedPushRegistration | null {
  return native?.getUnifiedPushRegistration?.(environmentId) ?? null;
}

export function registerUnifiedPushEnvironment(
  environmentId: string,
  retry = false,
): UnifiedPushRegistration | null {
  const scheme = Constants.expoConfig?.scheme;
  const appScheme = (Array.isArray(scheme) ? scheme[0] : scheme) ?? "t3code";
  return native?.registerUnifiedPushEnvironment?.(environmentId, appScheme, retry) ?? null;
}

export function unregisterUnifiedPushEnvironment(environmentId: string): void {
  native?.unregisterUnifiedPushEnvironment?.(environmentId);
}

export function subscribeUnifiedPushRegistrationChanges(
  listener: (event: UnifiedPushRegistrationChange) => void,
): () => void {
  const subscription = supportsUnifiedPushNotifications()
    ? native?.addListener?.("onUnifiedPushRegistrationChange", listener)
    : undefined;
  return () => subscription?.remove();
}
