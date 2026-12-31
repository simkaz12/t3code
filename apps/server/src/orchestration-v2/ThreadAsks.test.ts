import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadAsks from "./ThreadAsks.ts";

const a = ThreadId.make("thread-a");
const b = ThreadId.make("thread-b");
const c = ThreadId.make("thread-c");
const first = MessageId.make("message-1");
const second = MessageId.make("message-2");
const runId = RunId.make("run-1");

const withStore = <A, E>(effect: Effect.Effect<A, E, ThreadAsks.ThreadAsks>) =>
  effect.pipe(Effect.provide(ThreadAsks.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))));

describe("ThreadAsks", () => {
  it.effect("keeps one row per asker and asked pair", () =>
    withStore(
      Effect.gen(function* () {
        const asks = yield* ThreadAsks.ThreadAsks;

        assert.strictEqual(yield* asks.open({ asker: a, asked: b, messageId: first }), "opened");
        assert.strictEqual(yield* asks.open({ asker: a, asked: b, messageId: second }), "opened");

        const open = yield* asks.listOpen;
        assert.strictEqual(open.length, 1);
        assert.strictEqual(open[0]?.messageId, second);
        assert.deepStrictEqual(yield* asks.openByAsker(a), open);
        assert.deepStrictEqual(yield* asks.openByAsked(b), open);
        assert.deepStrictEqual(yield* asks.openByAsked(a), []);
      }),
    ),
  );

  it.effect("refuses the reverse ask and a ring of three", () =>
    withStore(
      Effect.gen(function* () {
        const asks = yield* ThreadAsks.ThreadAsks;
        yield* asks.open({ asker: a, asked: b, messageId: first });

        assert.strictEqual(
          yield* asks.open({ asker: b, asked: a, messageId: second }),
          "refused_waiting_on_you",
        );

        yield* asks.open({ asker: b, asked: c, messageId: first });
        assert.strictEqual(
          yield* asks.open({ asker: c, asked: a, messageId: second }),
          "refused_ring",
        );
        assert.strictEqual((yield* asks.listOpen).length, 2);

        yield* asks.markDelivered({ asker: b, asked: c, messageId: first });
        assert.strictEqual(yield* asks.open({ asker: c, asked: a, messageId: second }), "opened");
      }),
    ),
  );

  it.effect("stamps only an open reverse ask and keeps a reopened ask from a late close", () =>
    withStore(
      Effect.gen(function* () {
        const asks = yield* ThreadAsks.ThreadAsks;
        yield* asks.open({ asker: a, asked: b, messageId: first });

        yield* asks.stampAnswer({ from: a, to: b, runId });
        assert.isNull((yield* asks.openByAsked(b))[0]?.answeredRunId);
        yield* asks.stampAnswer({ from: b, to: a, runId });
        assert.strictEqual((yield* asks.openByAsked(b))[0]?.answeredRunId, runId);

        yield* asks.markDelivered({ asker: a, asked: b, messageId: first });
        yield* asks.stampAnswer({ from: b, to: a, runId: RunId.make("run-2") });
        assert.deepStrictEqual(yield* asks.listOpen, []);
        assert.strictEqual((yield* asks.deliveredByAsked(b))[0]?.answeredRunId, runId);

        yield* asks.open({ asker: a, asked: b, messageId: second });
        assert.isNull((yield* asks.openByAsked(b))[0]?.answeredRunId);
        assert.deepStrictEqual(yield* asks.deliveredByAsked(b), []);

        yield* asks.markDelivered({ asker: a, asked: b, messageId: first });
        yield* asks.close({ asker: a, asked: b, messageId: first });
        assert.strictEqual((yield* asks.openByAsked(b))[0]?.messageId, second);

        yield* asks.close({ asker: a, asked: b, messageId: second });
        assert.deepStrictEqual(yield* asks.listOpen, []);
        assert.strictEqual((yield* asks.find({ asker: a, asked: b }))?.state, "closed");
      }),
    ),
  );
});
