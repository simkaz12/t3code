import { IsoDateTime, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";

export class ThreadAsksError extends Schema.TaggedError<ThreadAsksError>()("ThreadAsksError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Thread ask operation '${this.operation}' failed.`;
  }
}

const ThreadAsk = Schema.Struct({
  askerThreadId: ThreadId,
  askedThreadId: ThreadId,
  messageId: MessageId,
  state: Schema.Literals(["open", "delivered", "closed"]),
  answeredRunId: Schema.NullOr(RunId),
  openedAt: IsoDateTime,
});
export type ThreadAsk = typeof ThreadAsk.Type;

export interface ThreadAskPair {
  readonly asker: ThreadId;
  readonly asked: ThreadId;
}

export interface ThreadAskRef extends ThreadAskPair {
  readonly messageId: MessageId;
}

export type ThreadAskOpenResult = "opened" | "refused_waiting_on_you" | "refused_ring";

export class ThreadAsks extends Context.Service<
  ThreadAsks,
  {
    readonly open: (input: ThreadAskRef) => Effect.Effect<ThreadAskOpenResult, ThreadAsksError>;
    readonly stampAnswer: (input: {
      readonly from: ThreadId;
      readonly to: ThreadId;
      readonly runId: RunId;
    }) => Effect.Effect<void, ThreadAsksError>;
    readonly close: (ask: ThreadAskRef) => Effect.Effect<void, ThreadAsksError>;
    readonly markDelivered: (ask: ThreadAskRef) => Effect.Effect<void, ThreadAsksError>;
    readonly forget: (threadId: ThreadId) => Effect.Effect<void, ThreadAsksError>;
    readonly forgetDelivered: (threadId: ThreadId) => Effect.Effect<void, ThreadAsksError>;
    readonly find: (pair: ThreadAskPair) => Effect.Effect<ThreadAsk | undefined, ThreadAsksError>;
    readonly opened: Stream.Stream<ThreadId>;
    readonly listOpen: Effect.Effect<ReadonlyArray<ThreadAsk>, ThreadAsksError>;
    readonly listDelivered: Effect.Effect<ReadonlyArray<ThreadAsk>, ThreadAsksError>;
    readonly openByAsker: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadAsk>, ThreadAsksError>;
    readonly openByAsked: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadAsk>, ThreadAsksError>;
    readonly deliveredByAsked: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<ThreadAsk>, ThreadAsksError>;
  }
>()("t3/orchestration-v2/ThreadAsks") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const openedAsks = yield* PubSub.unbounded<ThreadId>();

  const selectRows = SqlSchema.findAll({
    Request: Schema.Struct({
      state: Schema.optional(ThreadAsk.fields.state),
      asker: Schema.optional(ThreadId),
      asked: Schema.optional(ThreadId),
    }),
    Result: ThreadAsk,
    execute: (request) => sql`
      SELECT
        asker_thread_id AS "askerThreadId",
        asked_thread_id AS "askedThreadId",
        message_id AS "messageId",
        state,
        answered_run_id AS "answeredRunId",
        opened_at AS "openedAt"
      FROM thread_asks
      WHERE ${sql.and([
        ...(request.state === undefined ? [] : [sql`state = ${request.state}`]),
        ...(request.asker === undefined ? [] : [sql`asker_thread_id = ${request.asker}`]),
        ...(request.asked === undefined ? [] : [sql`asked_thread_id = ${request.asked}`]),
      ])}
      ORDER BY opened_at ASC, asker_thread_id ASC, asked_thread_id ASC
    `,
  });

  const failAs = (operation: string) =>
    Effect.mapError((cause: unknown) => new ThreadAsksError({ operation, cause }));

  const isWaitingOn = Effect.fnUntraced(function* (waiter: ThreadId, target: ThreadId) {
    const rows = yield* sql`
      SELECT 1 FROM thread_asks
      WHERE asker_thread_id = ${waiter} AND asked_thread_id = ${target} AND state = 'open'
    `;
    return rows.length > 0;
  });

  const isWaitingThroughOthersOn = Effect.fnUntraced(function* (
    waiter: ThreadId,
    target: ThreadId,
  ) {
    const rows = yield* sql`
      WITH RECURSIVE awaited(thread_id) AS (
        SELECT asked_thread_id FROM thread_asks
        WHERE asker_thread_id = ${waiter} AND state = 'open'
        UNION
        SELECT thread_asks.asked_thread_id FROM thread_asks
        JOIN awaited ON thread_asks.asker_thread_id = awaited.thread_id
        WHERE thread_asks.state = 'open'
      )
      SELECT 1 FROM awaited WHERE thread_id = ${target}
    `;
    return rows.length > 0;
  });

  const insertUnlessCircular = Effect.fnUntraced(function* ({
    asker,
    asked,
    messageId,
  }: ThreadAskRef) {
    if (yield* isWaitingOn(asked, asker)) return "refused_waiting_on_you" as const;
    if (yield* isWaitingThroughOthersOn(asked, asker)) return "refused_ring" as const;

    const openedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO thread_asks (
        asker_thread_id,
        asked_thread_id,
        message_id,
        state,
        answered_run_id,
        opened_at
      )
      VALUES (${asker}, ${asked}, ${messageId}, 'open', NULL, ${openedAt})
      ON CONFLICT (asker_thread_id, asked_thread_id) DO UPDATE SET
        message_id = excluded.message_id,
        state = 'open',
        answered_run_id = NULL,
        opened_at = excluded.opened_at
    `;
    return "opened" as const;
  });

  return ThreadAsks.of({
    open: Effect.fn("ThreadAsks.open")(function* (input) {
      const result = yield* sql.withTransaction(insertUnlessCircular(input)).pipe(failAs("open"));
      if (result === "opened") yield* PubSub.publish(openedAsks, input.asked);
      return result;
    }),
    stampAnswer: Effect.fn("ThreadAsks.stampAnswer")(function* ({ from, to, runId }) {
      yield* sql`
        UPDATE thread_asks SET answered_run_id = ${runId}
        WHERE asker_thread_id = ${to} AND asked_thread_id = ${from} AND state = 'open'
      `.pipe(failAs("stampAnswer"));
    }),
    close: Effect.fn("ThreadAsks.close")(function* ({ asker, asked, messageId }) {
      yield* sql`
        UPDATE thread_asks SET state = 'closed'
        WHERE asker_thread_id = ${asker}
          AND asked_thread_id = ${asked}
          AND message_id = ${messageId}
      `.pipe(failAs("close"));
    }),
    markDelivered: Effect.fn("ThreadAsks.markDelivered")(function* ({ asker, asked, messageId }) {
      yield* sql`
        UPDATE thread_asks SET state = 'delivered'
        WHERE asker_thread_id = ${asker}
          AND asked_thread_id = ${asked}
          AND message_id = ${messageId}
          AND state = 'open'
      `.pipe(failAs("markDelivered"));
    }),
    forget: Effect.fn("ThreadAsks.forget")(function* (threadId) {
      yield* sql`
        DELETE FROM thread_asks
        WHERE (asker_thread_id = ${threadId} OR asked_thread_id = ${threadId})
          AND state <> 'open'
      `.pipe(failAs("forget"));
    }),
    forgetDelivered: Effect.fn("ThreadAsks.forgetDelivered")(function* (threadId) {
      yield* sql`
        DELETE FROM thread_asks
        WHERE (asker_thread_id = ${threadId} OR asked_thread_id = ${threadId})
          AND state = 'delivered'
      `.pipe(failAs("forgetDelivered"));
    }),
    find: Effect.fn("ThreadAsks.find")(function* ({ asker, asked }) {
      const [row] = yield* selectRows({ asker, asked }).pipe(failAs("find"));
      return row;
    }),
    opened: Stream.fromPubSub(openedAsks),
    listOpen: selectRows({ state: "open" }).pipe(
      failAs("listOpen"),
      Effect.withSpan("ThreadAsks.listOpen"),
    ),
    listDelivered: selectRows({ state: "delivered" }).pipe(
      failAs("listDelivered"),
      Effect.withSpan("ThreadAsks.listDelivered"),
    ),
    openByAsker: Effect.fn("ThreadAsks.openByAsker")(function* (threadId) {
      return yield* selectRows({ state: "open", asker: threadId }).pipe(failAs("openByAsker"));
    }),
    openByAsked: Effect.fn("ThreadAsks.openByAsked")(function* (threadId) {
      return yield* selectRows({ state: "open", asked: threadId }).pipe(failAs("openByAsked"));
    }),
    deliveredByAsked: Effect.fn("ThreadAsks.deliveredByAsked")(function* (threadId) {
      return yield* selectRows({ state: "delivered", asked: threadId }).pipe(
        failAs("deliveredByAsked"),
      );
    }),
  });
});

export const layer = Layer.effect(ThreadAsks, make);
