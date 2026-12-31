import {
  CommandId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Notification,
  type OrchestrationV2Run,
  RunId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { cancelledBeforeStart, runOutcome } from "./RestartBackgroundNote.ts";
import * as ThreadAsks from "./ThreadAsks.ts";
import { isTerminalRunStatus } from "./ThreadManagementService.ts";

const SETTLE_DELAY = "2 seconds";

const REPLACED_RUN_MESSAGES = new Set([
  "Stopped to send a new message",
  "Stopped to apply /goal",
  "Skipped compaction to send a queued message",
]);

export class ThreadAskReactor extends Context.Service<
  ThreadAskReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadAskReactor") {}

const noticeMessageId = (key: string) => MessageId.make(`message:ask-notice:${key}`);

const closeNoticeKey = (ask: ThreadAsks.ThreadAsk) => `${ask.askedThreadId}:${ask.messageId}`;

const laterNoticeKey = (asked: ThreadId, asker: ThreadId, id: RunId | RuntimeRequestId | "") =>
  `${asked}:${asker}:${id}`;

const isHeld = (run: OrchestrationV2Run) => run.status === "queued" && run.queueHeld === true;

const latestEndedRun = (runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs
    .filter(
      (run) =>
        isTerminalRunStatus(run.status) &&
        run.status !== "rolled_back" &&
        !cancelledBeforeStart(run),
    )
    .toSorted((a, b) => (runRanAfter(a, b) ? -1 : 1))[0];

const isSentToThread = (message: OrchestrationV2ConversationMessage | undefined) =>
  message !== undefined &&
  (message.createdBy === "user" ||
    message.creationSource === "mcp" ||
    message.senderThreadId !== undefined ||
    message.linkedSender !== undefined);

const isSelfStarted = (
  run: OrchestrationV2Run,
  message: OrchestrationV2ConversationMessage | undefined,
) => {
  if (isSentToThread(message) || message?.scheduledTaskId !== undefined) return false;

  return (
    run.usageLimitContinuationOfRunId !== undefined ||
    message?.notification !== undefined ||
    message?.delegatedCompletion !== undefined
  );
};

const describeRun = (run: OrchestrationV2Run | undefined, wasStopped: boolean) => {
  const status = run === undefined || wasStopped ? "cancelled" : runOutcome(run);
  const stopped = status === "cancelled" || status === "interrupted";

  const outcome: OrchestrationV2Notification["outcome"] = stopped
    ? "cancelled"
    : status === "completed" || status === "failed"
      ? status
      : "unknown";

  return { status: stopped ? "stopped" : status, outcome };
};

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const asks = yield* ThreadAsks.ThreadAsks;

  const isGone = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* projections.getThread(threadId);
    return thread.archivedAt !== null || thread.deletedAt !== null;
  });

  const forgetGone = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* projections.getThread(threadId);
    if (thread.deletedAt !== null) yield* asks.forget(threadId);
    else if (thread.archivedAt !== null) yield* asks.forgetDelivered(threadId);
  });

  const sendNotice = Effect.fnUntraced(function* (
    ask: ThreadAsks.ThreadAsk,
    notice: {
      readonly key: string;
      readonly text: string;
      readonly outcome: OrchestrationV2Notification["outcome"];
      readonly summary: string;
    },
  ) {
    const asked = ask.askedThreadId;

    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:ask-notice:${notice.key}`),
      threadId: ask.askerThreadId,
      messageId: noticeMessageId(notice.key),
      text: `${notice.text} Read it with t3_thread_read threadId ${asked}.`,
      notification: {
        source: { kind: "system", launchedThreadId: asked },
        threads: [{ threadId: asked }],
        outcome: notice.outcome,
        summary: notice.summary,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const readRest = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { runs, runtimeRequests } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "runtimeRequests"],
      { runtimeRequestStatuses: ["pending"] },
    );
    if (runs.some((run) => !isTerminalRunStatus(run.status) && !isHeld(run))) return "busy";

    let stopped = false;
    if (runtimeRequests.length > 0 && !(yield* isGone(threadId))) {
      const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
      });
      const stops = turnItems.filter(
        (item) => item.type === "run_interrupt_request" && !REPLACED_RUN_MESSAGES.has(item.message),
      );
      const stoppedAt = Math.max(
        ...stops.map((stop) => DateTime.toEpochMillis(stop.startedAt ?? stop.updatedAt)),
      );
      const waitsOnAnswer = runtimeRequests.some(
        (request) => DateTime.toEpochMillis(request.createdAt) > stoppedAt,
      );
      if (waitsOnAnswer) return "busy";

      const latest = latestEndedRun(runs);
      stopped = stops.some((stop) => stop.runId === latest?.id);
    }

    if (yield* engine.delegatedTaskResultPending(threadId)) return "busy";
    if ((yield* asks.openByAsker(threadId)).length > 0) return "busy";

    return stopped ? "stopped" : "rested";
  });

  const threadsThatWoke = Effect.fnUntraced(function* (
    woken: ThreadId,
    starter: OrchestrationV2ConversationMessage | undefined,
  ) {
    const causes = new Set<ThreadId>();
    let thread = woken;
    let message = starter;

    while (message?.id.startsWith(noticeMessageId(""))) {
      const source = message.notification?.source;
      const cause = source?.kind === "system" ? source.launchedThreadId : undefined;
      if (cause === undefined || causes.has(cause)) break;
      causes.add(cause);

      const runPrefix = noticeMessageId(laterNoticeKey(cause, thread, ""));
      if (!message.id.startsWith(runPrefix)) break;

      const runId = RunId.make(message.id.slice(runPrefix.length));
      const { runs } = yield* projections.getThreadRecords(cause, ["runs"], { runIds: [runId] });
      const run = runs.find((candidate) => candidate.id === runId);
      if (run === undefined) break;

      const { messages } = yield* projections.getThreadRecords(cause, ["messages"], {
        messageIds: [run.userMessageId],
      });
      thread = cause;
      message = messages.find((candidate) => candidate.id === run.userMessageId);
    }

    return causes;
  });

  const reviewDelivered = Effect.fnUntraced(function* (asked: ThreadId) {
    const delivered = yield* asks.deliveredByAsked(asked);
    const reruns: Array<{ ask: ThreadAsks.ThreadAsk; run: OrchestrationV2Run }> = [];
    if (delivered.length === 0) return reruns;

    const askedGone = yield* isGone(asked);
    const { runs } = yield* projections.getThreadRecords(asked, ["runs"]);

    for (const ask of delivered) {
      const ref = { asker: ask.askerThreadId, asked, messageId: ask.messageId };
      if (askedGone || (yield* isGone(ask.askerThreadId))) {
        yield* forgetGone(askedGone ? asked : ask.askerThreadId);
        continue;
      }

      const {
        messages: [notice],
      } = yield* projections.getThreadRecords(ask.askerThreadId, ["messages"], {
        messageIds: [noticeMessageId(closeNoticeKey(ask))],
      });
      if (notice === undefined) {
        yield* asks.close(ref);
        continue;
      }

      const noticedAt = DateTime.toEpochMillis(notice.createdAt);
      const later = runs.filter(
        (run) =>
          run.status !== "rolled_back" &&
          !isHeld(run) &&
          !cancelledBeforeStart(run) &&
          (run.completedAt === null || DateTime.toEpochMillis(run.completedAt) > noticedAt),
      );
      if (later.length === 0) continue;

      const { messages } = yield* projections.getThreadRecords(asked, ["messages"], {
        messageIds: later.map((run) => run.userMessageId),
      });
      const starter = (run: OrchestrationV2Run) =>
        messages.find((message) => message.id === run.userMessageId);
      if (later.some((run) => isSentToThread(starter(run)))) {
        yield* asks.close(ref);
        continue;
      }

      const latest = latestEndedRun(later);
      if (latest === undefined || !isSelfStarted(latest, starter(latest))) continue;

      const wokenBy = yield* threadsThatWoke(asked, starter(latest));
      if (!wokenBy.has(ask.askerThreadId)) reruns.push({ ask, run: latest });
    }

    return reruns;
  });

  const readWaiting = Effect.fnUntraced(function* (asked: ThreadId) {
    const reruns = yield* reviewDelivered(asked);
    const open = yield* asks.openByAsked(asked);
    return { open, reruns };
  });

  const closeAsk = Effect.fnUntraced(function* (
    ask: ThreadAsks.ThreadAsk,
    latest: OrchestrationV2Run | undefined,
    wasStopped: boolean,
  ) {
    const ref = {
      asker: ask.askerThreadId,
      asked: ask.askedThreadId,
      messageId: ask.messageId,
    };
    if (yield* isGone(ask.askerThreadId)) {
      yield* asks.close(ref);
      yield* forgetGone(ask.askerThreadId);
      return;
    }

    if (latest !== undefined && ask.answeredRunId === latest.id) {
      yield* asks.close(ref);
      return;
    }

    const ended = describeRun(latest, wasStopped);
    yield* sendNotice(ask, {
      key: closeNoticeKey(ask),
      text: `The thread you asked, ${ask.askedThreadId}, ended: ${ended.status}.`,
      outcome: ended.outcome,
      summary: `Asked thread ${ended.status}`,
    });
    yield* asks.markDelivered(ref);
  });

  const logFailure =
    (message: string, threadId: ThreadId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) => Effect.logWarning(message, { threadId, cause })),
      );

  const settle: (asked: ThreadId) => Effect.Effect<void> = Effect.fn("ThreadAskReactor.settle")(
    function* (asked: ThreadId) {
      const before = yield* readWaiting(asked);
      if (before.open.length === 0 && before.reruns.length === 0) return;
      const restBefore = yield* readRest(asked);
      if (restBefore === "busy") return;

      yield* Effect.sleep(SETTLE_DELAY);
      const restAfter = yield* readRest(asked);
      if (restAfter === "busy") return;

      const wasStopped = restBefore === "stopped" || restAfter === "stopped";
      const { open, reruns } = yield* readWaiting(asked);
      const { runs } = yield* projections.getThreadRecords(asked, ["runs"]);

      for (const { ask, run } of reruns) {
        const ended = describeRun(run, wasStopped);
        yield* sendNotice(ask, {
          key: laterNoticeKey(asked, ask.askerThreadId, run.id),
          text: `The thread you asked, ${asked}, ran again and ended: ${ended.status}.`,
          outcome: ended.outcome,
          summary: `Asked thread ${ended.status}`,
        }).pipe(logFailure("telling an asker about a later run failed", asked));
      }

      const latest = latestEndedRun(runs);
      for (const ask of open) {
        yield* closeAsk(ask, latest, wasStopped).pipe(
          Effect.andThen(settle(ask.askerThreadId)),
          logFailure("closing a thread ask failed", asked),
        );
      }
      yield* forgetGone(asked);
    },
    (effect, asked) =>
      effect.pipe(logFailure("checking whether an asked thread is at rest failed", asked)),
  );

  const reportQuestion = Effect.fnUntraced(function* (
    asked: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const open = yield* asks.openByAsked(asked);
    if (open.length === 0) return;

    const request = yield* projections.getRuntimeRequest(asked, requestId);
    if (request?.status !== "pending") return;

    const waitsOn = request.kind === "user_input" ? "question" : "approval";
    for (const ask of open) {
      if (yield* isGone(ask.askerThreadId)) continue;
      yield* sendNotice(ask, {
        key: laterNoticeKey(asked, ask.askerThreadId, requestId),
        text: `The thread you asked, ${asked}, waits on an answer (${waitsOn}).`,
        outcome: "updated",
        summary: "Asked thread waiting on an answer",
      }).pipe(logFailure("telling an asker about a pending request failed", asked));
    }
  });

  const handle: ThreadAskReactor["Service"]["handle"] = (event) => {
    if (event.type === "runtime-request.updated") {
      return event.payload.status === "pending"
        ? reportQuestion(event.threadId, event.payload.id).pipe(
            logFailure("reporting a pending request to askers failed", event.threadId),
          )
        : settle(event.threadId);
    }

    if (event.type === "thread.archived" || event.type === "thread.deleted") {
      return settle(event.threadId).pipe(
        Effect.andThen(forgetGone(event.threadId)),
        logFailure("forgetting the asks of a gone thread failed", event.threadId),
      );
    }

    const changesRest =
      event.type === "run.created" ||
      event.type === "run.updated" ||
      event.type === "subagent.updated" ||
      event.type === "provider-thread.updated" ||
      event.type === "turn-item.updated" ||
      event.type.startsWith("thread.");

    return changesRest ? settle(event.threadId) : Effect.void;
  };

  const recheck = Effect.fnUntraced(function* (asked: ThreadId) {
    const { runtimeRequests } = yield* projections.getThreadRecords(asked, ["runtimeRequests"], {
      runtimeRequestStatuses: ["pending"],
    });
    for (const request of runtimeRequests) {
      yield* reportQuestion(asked, request.id);
    }
    yield* settle(asked);
  });

  const start: ThreadAskReactor["Service"]["start"] = Effect.fn("ThreadAskReactor.start")(
    function* () {
      const lanes = yield* KeyedLock.makeRunner<ThreadId>();

      yield* forkParked(
        Effect.gen(function* () {
          yield* Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
            event.type === "turn-item.updated" && event.payload.type !== "run_interrupt_request"
              ? Effect.void
              : lanes.run(event.threadId, handle(event)),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("thread ask event stream failed", { cause }),
            ),
            Effect.forkScoped({ startImmediately: true }),
          );

          yield* Stream.runForEach(asks.opened, (asked) => lanes.run(asked, settle(asked))).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );

          const stored = [...(yield* asks.listOpen), ...(yield* asks.listDelivered)];
          for (const asked of new Set(stored.map((ask) => ask.askedThreadId))) {
            yield* lanes.run(
              asked,
              recheck(asked).pipe(logFailure("re-checking a thread ask failed", asked)),
            );
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("re-checking open thread asks failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle } satisfies ThreadAskReactor["Service"];
});

export const layer = Layer.effect(ThreadAskReactor, make);
