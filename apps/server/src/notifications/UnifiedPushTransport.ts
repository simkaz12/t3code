import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import { encrypt } from "web-push";

import type { UnifiedPushSubscriptionInput } from "@t3tools/contracts";

export function configuredOrigin(value: string | undefined): string | null {
  const url = value === undefined ? null : URL.parse(value);
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.origin;
}

export function subscriptionEndpoint(origin: string, endpoint: string): string | null {
  const url = URL.parse(endpoint);
  if (
    url === null ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    endpoint.includes("#") ||
    (url.search !== "" && url.search !== "?up=1") ||
    Buffer.byteLength(endpoint) > 1000 ||
    !/^\/up[A-Za-z0-9_-]{1,62}$/.test(url.pathname)
  ) {
    return null;
  }
  return url.href;
}

export function subscriptionKeys(input: Pick<UnifiedPushSubscriptionInput, "p256dh" | "auth">) {
  const bytes = Buffer.from(input.p256dh, "base64url");
  const auth = Buffer.from(input.auth, "base64url");
  if (bytes.length !== 65 || bytes[0] !== 4 || auth.length !== 16) return null;
  try {
    const keys = { p256dh: bytes.toString("base64url"), auth: auth.toString("base64url") };
    encrypt(keys.p256dh, keys.auth, "", "aes128gcm");
    return keys;
  } catch {
    return null;
  }
}

class UnifiedPushTransportError extends Schema.TaggedError<UnifiedPushTransportError>()(
  "UnifiedPushTransportError",
  { reason: Schema.Literals(["encryption", "request"]) },
) {}

export const sendUnifiedPush = Effect.fn("UnifiedPush.send")(function* (
  subscription: Pick<UnifiedPushSubscriptionInput, "endpoint" | "p256dh" | "auth">,
  payload: string,
  ttl: number,
) {
  const body = yield* Effect.try({
    try: () => encrypt(subscription.p256dh, subscription.auth, payload, "aes128gcm").cipherText,
    catch: () => new UnifiedPushTransportError({ reason: "encryption" }),
  });
  if (body.byteLength > 4096) {
    return yield* new UnifiedPushTransportError({ reason: "encryption" });
  }
  const httpClient = yield* HttpClient.HttpClient;
  return yield* HttpClient.withScope(httpClient)
    .post(subscription.endpoint, {
      body: HttpBody.uint8Array(body, "application/octet-stream"),
      headers: {
        "content-encoding": "aes128gcm",
        "x-unifiedpush": "1",
        ttl: String(ttl),
      },
    })
    .pipe(
      Effect.map((response) => response.status),
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.withTracerEnabled(false),
      Effect.timeout("5 seconds"),
      Effect.mapError(() => new UnifiedPushTransportError({ reason: "request" })),
    );
});
