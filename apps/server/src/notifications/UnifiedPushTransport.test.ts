import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as NetAddress from "effect/net/NetAddress";

import { sendUnifiedPush, subscriptionEndpoint } from "./UnifiedPushTransport.ts";

describe("UnifiedPush transport", () => {
  it("allows only a topic on the configured origin", () => {
    const origin = "http://10.8.0.1:2586";
    const endpoint = `${origin}/up0123456789ab?up=1`;
    expect(subscriptionEndpoint(origin, endpoint)).toBe(endpoint);
    for (const invalid of [
      "https://10.8.0.1:2586/up0123456789ab",
      "http://10.8.0.1:25860/up0123456789ab",
      "http://10.8.0.1:2586/other",
      "http://10.8.0.1:2586/up0123456789ab/publish",
      "http://user@10.8.0.1:2586/up0123456789ab",
      `${endpoint}#fragment`,
      `${endpoint}&email=outside@example.test`,
    ]) {
      expect(subscriptionEndpoint(origin, invalid)).toBeNull();
    }
  });

  it.live("sends an encrypted HTTP POST and leaves a redirect unfollowed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: Array<{
          method: string;
          path: string;
          headers: HttpServerRequest.HttpServerRequest["headers"];
          body: Buffer;
        }> = [];
        const server = yield* HttpServer.HttpServer;
        yield* server.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const body = Buffer.from(yield* request.arrayBuffer);
            requests.push({
              method: request.method,
              path: request.url,
              headers: request.headers,
              body,
            });
            return HttpServerResponse.redirect("/upredirected", { status: 307 });
          }),
        );
        if (!NetAddress.isInetAddress(server.address)) {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }
        const origin = `http://127.0.0.1:${server.address.port}`;
        const payload = '{"title":"T3 alert"}';
        const status = yield* sendUnifiedPush(
          {
            endpoint: `${origin}/up0123456789ab?up=1`,
            p256dh:
              "BEeLuYDe32qEYZUjBeXxgepzCeVS19Ilr_TrMJl6u3xXVTaOMCPYatBWe8vq7JxFegolKJ413J65ppkmQDO7Pjg",
            auth: "b-TXmA1pmvieFbE85fZB1A",
          },
          payload,
          123,
        ).pipe(Effect.provide(FetchHttpClient.layer));
        expect(status).toBe(307);
        expect(requests).toHaveLength(1);
        const [request] = requests;
        expect(request).toMatchObject({
          method: "POST",
          path: "/up0123456789ab?up=1",
          headers: { "content-encoding": "aes128gcm", "x-unifiedpush": "1", ttl: "123" },
        });
        expect(request?.body.length).toBeGreaterThan(Buffer.byteLength(payload));
        expect(request?.body.includes(payload)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
  );
});
