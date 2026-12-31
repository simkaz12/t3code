import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { openThreadAsk } from "../mcp/OrchestratorMcpService.ts";
import { makeProviderSession } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadAskReactor from "./ThreadAskReactor.ts";
import * as ThreadAsks from "./ThreadAsks.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for thread asks"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerRuntime = Layer.mergeAll(
  layerDatabase,
  ThreadAsks.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-asks" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
const layerTest = ThreadAskReactor.layer.pipe(Layer.provideMerge(layerRuntime));

const main = ThreadId.make("thread:ask-main");
const build = ThreadId.make("thread:ask-build");
const review = ThreadId.make("thread:ask-review");

type Message = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type Sent = Partial<
  Pick<
    Message,
    | "createdBy"
    | "creationSource"
    | "senderThreadId"
    | "notification"
    | "usageLimitContinuationOfRunId"
    | "text"
  >
>;

const byOwner: Sent = { createdBy: "user", creationSource: "web" };
const byAgent = (sender: ThreadId): Sent => ({
  createdBy: "agent",
  creationSource: "mcp",
  senderThreadId: sender,
});
const nativeWake: Sent = {
  createdBy: "agent",
  creationSource: "provider",
  notification: {
    source: { kind: "subagent" },
    outcome: "updated",
    summary: "Subagent finished",
  },
};
const commandWake: Sent = {
  createdBy: "agent",
  creationSource: "provider",
  notification: {
    source: { kind: "command" },
    outcome: "completed",
    summary: "Command finished",
  },
};

const createThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`${threadId}:create`),
    threadId,
    projectId: ProjectId.make("project:asks"),
    title: threadId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
});

const runsOf = Effect.fnUntraced(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return (yield* projections.getThreadRecords(threadId, ["runs"])).runs;
});

const send = Effect.fnUntraced(function* (threadId: ThreadId, id: string, sent: Sent = byOwner) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const messageId = MessageId.make(id);
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:${id}`),
    threadId,
    messageId,
    text: id,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
    ...sent,
  });
  return (yield* runsOf(threadId)).find((run) => run.userMessageId === messageId)!;
});

const write = Effect.fnUntraced(function* (event: object) {
  const eventSink = yield* EventSink.EventSinkV2;
  const occurredAt = yield* DateTime.now;
  const id = EventId.make(`event:${yield* eventSink.latestSequence()}`);
  yield* eventSink.write({
    events: [{ id, occurredAt, ...event } as OrchestrationV2DomainEvent],
  });
});

const setRun = Effect.fnUntraced(function* (
  run: OrchestrationV2Run,
  status: OrchestrationV2Run["status"],
) {
  const now = yield* DateTime.now;
  yield* write({
    type: "run.updated",
    threadId: run.threadId,
    runId: run.id,
    payload: {
      ...run,
      status,
      startedAt: now,
      completedAt: status === "running" ? null : now,
    },
  });
});

const handle = Effect.fnUntraced(function* (threadId: ThreadId, type = "run.updated") {
  const reactor = yield* ThreadAskReactor.ThreadAskReactor;
  const fiber = yield* reactor
    .handle({ type, threadId } as OrchestrationV2DomainEvent)
    .pipe(Effect.forkChild({ startImmediately: true }));
  yield* TestClock.adjust("1 minute");
  yield* Fiber.join(fiber);
});

const finish = Effect.fnUntraced(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"] = "completed",
) {
  const active = (yield* runsOf(threadId)).find(
    (run) => run.status === "starting" || run.status === "running",
  )!;
  yield* setRun(active, status);
  yield* handle(threadId);
});

const archive = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.archive",
    commandId: CommandId.make(`archive:${threadId}`),
    threadId,
  });
});

const notices = Effect.fnUntraced(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
  return messages.filter((message) => message.id.startsWith("message:ask-notice:"));
});

const noticeSummaries = (threadId: ThreadId) =>
  notices(threadId).pipe(
    Effect.map((messages) => messages.map((message) => message.notification?.summary)),
  );

const ask = Effect.fnUntraced(function* (asker: ThreadId, asked: ThreadId, id: string) {
  const asks = yield* ThreadAsks.ThreadAsks;
  const run = yield* send(asked, id, byAgent(asker));
  yield* asks.open({ asker, asked, messageId: MessageId.make(id) });
  return run;
});

const askOnce = Effect.fnUntraced(function* () {
  yield* createThread(main);
  yield* createThread(build);
  return yield* ask(main, build, "message:first");
});

const openAsks = Effect.gen(function* () {
  return yield* (yield* ThreadAsks.ThreadAsks).listOpen;
});

it.effect("wakes main once after the build and review fix loop", () =>
  Effect.gen(function* () {
    const asks = yield* ThreadAsks.ThreadAsks;
    yield* createThread(main);
    yield* createThread(build);
    yield* createThread(review);

    const buildFirst = yield* ask(main, build, "message:launch-build");
    yield* ask(build, review, "message:to-review");
    yield* finish(build);
    assert.deepEqual(yield* noticeSummaries(main), []);
    assert.strictEqual((yield* openAsks).length, 2);

    const reviewFirst = (yield* runsOf(review))[0]!;
    const findings = yield* send(build, "message:findings", byAgent(review));
    yield* asks.stampAnswer({ from: review, to: build, runId: reviewFirst.id });
    yield* finish(review);
    assert.deepEqual(yield* noticeSummaries(build), []);
    assert.deepEqual(yield* noticeSummaries(main), []);

    yield* ask(build, review, "message:check-again");
    yield* asks.stampAnswer({ from: build, to: review, runId: findings.id });
    yield* finish(build);
    assert.deepEqual(yield* noticeSummaries(main), []);

    const reviewSecond = (yield* runsOf(review)).find((run) => run.status === "starting")!;
    yield* send(build, "message:pass", byAgent(review));
    yield* asks.stampAnswer({ from: review, to: build, runId: reviewSecond.id });
    yield* finish(review);
    assert.deepEqual(yield* noticeSummaries(build), []);

    yield* finish(build);
    const [notice, ...rest] = yield* notices(main);
    assert.deepEqual(rest, []);
    assert.strictEqual(
      notice?.text,
      `The thread you asked, ${build}, ended: completed. Read it with t3_thread_read threadId ${build}.`,
    );
    assert.deepEqual(notice?.notification?.source, {
      kind: "system",
      launchedThreadId: build,
    });
    assert.deepEqual(yield* noticeSummaries(build), []);
    assert.deepEqual(yield* noticeSummaries(review), []);
    assert.deepEqual(yield* openAsks, []);
    assert.notStrictEqual(buildFirst.id, findings.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("never closes a thread that has an open ask of its own", () =>
  Effect.gen(function* () {
    yield* askOnce();
    yield* createThread(review);
    yield* ask(build, review, "message:second");

    yield* finish(build);

    assert.deepEqual(yield* noticeSummaries(main), []);
    assert.strictEqual((yield* openAsks).length, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancels the close when a run is queued within the settle delay", () =>
  Effect.gen(function* () {
    const reactor = yield* ThreadAskReactor.ThreadAskReactor;
    const run = yield* askOnce();
    yield* setRun(run, "completed");

    const fiber = yield* reactor
      .handle({ type: "run.updated", threadId: build } as OrchestrationV2DomainEvent)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* send(build, "message:wake", nativeWake);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(fiber);

    assert.deepEqual(yield* noticeSummaries(main), []);
    assert.strictEqual((yield* openAsks).length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancels the close when a sub-agent result is held within the settle delay", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* ThreadAskReactor.ThreadAskReactor;
    const run = yield* askOnce();
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate"),
      parentThreadId: build,
      parentRunId: run.id,
      parentNodeId: run.rootNodeId!,
      task: "Research",
      completionWake: "settled_only",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(build)).subagents[0]!;
    const setTask = (change: Partial<OrchestrationV2Subagent>) =>
      write({ type: "subagent.updated", threadId: build, payload: { ...task, ...change } });
    yield* setTask({ status: "idle" });
    yield* setRun(run, "completed");

    const fiber = yield* reactor
      .handle({ type: "run.updated", threadId: build } as OrchestrationV2DomainEvent)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* setTask({
      status: "completed",
      completionDelivery: { state: "pending", observedByRunId: null },
    });
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(fiber);

    assert.deepEqual(yield* noticeSummaries(main), []);
    assert.strictEqual((yield* openAsks).length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { status: "failed" as const, word: "failed", outcome: "failed" },
  { status: "interrupted" as const, word: "stopped", outcome: "cancelled" },
])("closes a $status thread as $word", ({ status, word, outcome }) =>
  Effect.gen(function* () {
    yield* askOnce();

    yield* finish(build, status);

    const [notice] = yield* notices(main);
    assert.strictEqual(notice?.notification?.summary, `Asked thread ${word}`);
    assert.strictEqual(notice?.notification?.outcome, outcome);
    assert.include(notice?.text ?? "", `ended: ${word}.`);
    assert.deepEqual(yield* openAsks, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("closes an answered ask without a notice", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const asks = yield* ThreadAsks.ThreadAsks;
    const run = yield* askOnce();
    yield* asks.stampAnswer({ from: build, to: main, runId: run.id });

    yield* finish(build);

    assert.deepEqual(yield* noticeSummaries(main), []);
    assert.strictEqual((yield* asks.find({ asker: main, asked: build }))?.state, "closed");

    yield* orchestrator.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("delete-build"),
      threadId: build,
    });
    yield* handle(build, "thread.deleted");
    assert.isUndefined(yield* asks.find({ asker: main, asked: build }));
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { side: "asked", archived: build },
  { side: "asker", archived: main },
])(
  "a resend after the $side thread is archived and restored leaves an answered ask closed",
  ({ archived }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const asks = yield* ThreadAsks.ThreadAsks;
      const run = yield* askOnce();
      yield* asks.stampAnswer({ from: build, to: main, runId: run.id });
      yield* finish(build);

      yield* archive(archived);
      yield* handle(archived, "thread.archived");
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("restore"),
        threadId: archived,
      });
      yield* handle(archived, "thread.unarchived");

      const resend = { asker: main, asked: build, messageId: MessageId.make("message:first") };
      assert.isUndefined(yield* openThreadAsk(asks, resend, {}));
      yield* handle(build);
      assert.deepEqual(yield* openAsks, []);
      assert.deepEqual(yield* noticeSummaries(main), []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("sends an archived asker nothing and closes its ask", () =>
  Effect.gen(function* () {
    const asks = yield* ThreadAsks.ThreadAsks;
    yield* askOnce();
    yield* archive(main);

    yield* finish(build);

    assert.deepEqual(yield* noticeSummaries(main), []);
    assert.strictEqual((yield* asks.find({ asker: main, asked: build }))?.state, "closed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not send a second notice for a repeated completed update", () =>
  Effect.gen(function* () {
    yield* askOnce();
    yield* finish(build);

    yield* setRun((yield* runsOf(build))[0]!, "completed");
    yield* handle(build);

    assert.strictEqual((yield* notices(main)).length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([{ resolution: "answers" }, { resolution: "dismisses" }])(
  "keeps the ask past a run that ends on a question, until the owner $resolution it",
  ({ resolution }) =>
    Effect.gen(function* () {
      const reactor = yield* ThreadAskReactor.ThreadAskReactor;
      const run = yield* askOnce();
      yield* setRun(run, "running");
      const request = {
        id: RuntimeRequestId.make("request:question"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "message" as const },
        createdAt: yield* DateTime.now,
        resolvedAt: null,
      };
      const updateRequest = Effect.fnUntraced(function* (change: object) {
        const event = {
          type: "runtime-request.updated",
          threadId: build,
          runId: run.id,
          payload: { ...request, ...change },
        };
        yield* write(event);
        const fiber = yield* reactor
          .handle(event as unknown as OrchestrationV2DomainEvent)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 minute");
        yield* Fiber.join(fiber);
      });
      yield* updateRequest({});
      yield* updateRequest({});
      yield* finish(build);

      const [asking, ...early] = yield* notices(main);
      assert.deepEqual(early, []);
      assert.include(asking?.text ?? "", "waits on an answer (question).");
      assert.strictEqual((yield* openAsks).length, 1);

      const resolvedAt = yield* DateTime.now;
      if (resolution === "answers") {
        yield* send(build, "message:answer", byOwner);
        yield* updateRequest({ status: "resolved", resolvedAt });
        assert.strictEqual((yield* openAsks).length, 1);
        yield* finish(build);
      } else {
        yield* updateRequest({ status: "cancelled", resolvedAt });
      }

      const [, ended, ...rest] = yield* notices(main);
      assert.deepEqual(rest, []);
      assert.include(ended?.text ?? "", "ended: completed.");
      assert.deepEqual(yield* openAsks, []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { kind: "a native sub-agent wake", sent: nativeWake },
  { kind: "a background command", sent: commandWake },
  { kind: "a usage-limit resume", sent: undefined },
])("tells the asker again after $kind", ({ sent }) =>
  Effect.gen(function* () {
    const asks = yield* ThreadAsks.ThreadAsks;
    const first = yield* askOnce();
    yield* finish(build, sent === undefined ? "failed" : "completed");
    yield* TestClock.adjust("1 minute");

    const eventSink = yield* EventSink.EventSinkV2;
    if (sent === undefined) {
      const run: OrchestrationV2Run = {
        ...(yield* runsOf(build))[0]!,
        id: RunId.make("run:resume"),
        ordinal: 2,
        userMessageId: MessageId.make("limit-resume:build"),
        usageLimitContinuationOfRunId: first.id,
        status: "starting",
        startedAt: null,
        completedAt: null,
      };
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:resume"),
            type: "run.created",
            threadId: build,
            runId: run.id,
            occurredAt: now,
            payload: run,
          },
        ],
      });
    } else {
      yield* send(build, "message:wake", sent);
    }
    yield* handle(build, "run.created");
    yield* finish(build);
    yield* handle(build);

    const [, again, ...rest] = yield* notices(main);
    assert.deepEqual(rest, []);
    assert.include(again?.text ?? "", "ran again and ended: completed.");
    assert.strictEqual((yield* asks.deliveredByAsked(build)).length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { sender: "the owner", sent: byOwner },
  { sender: "another agent", sent: byAgent(review) },
])("drops a delivered ask when $sender starts a run", ({ sent }) =>
  Effect.gen(function* () {
    const asks = yield* ThreadAsks.ThreadAsks;
    yield* askOnce();
    yield* finish(build);
    yield* TestClock.adjust("1 minute");

    yield* send(build, "message:next", sent);
    yield* handle(build, "run.created");
    assert.deepEqual(yield* asks.deliveredByAsked(build), []);
    yield* finish(build);

    assert.strictEqual((yield* notices(main)).length, 1);
  }).pipe(Effect.provide(layerTest)),
);

const noticed = Effect.fnUntraced(function* (key: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* orchestrator.streamDomainEvents.pipe(
    Stream.filter(
      (event) =>
        event.type === "message.updated" && event.payload.id === `message:ask-notice:${key}`,
    ),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped({ startImmediately: true }),
  );
});

it.effect("re-checks open asks at start, then follows events and newly opened asks", () =>
  Effect.gen(function* () {
    const reactor = yield* ThreadAskReactor.ThreadAskReactor;
    const rested = yield* askOnce();
    yield* setRun(rested, "completed");
    yield* createThread(review);
    const working = yield* ask(main, review, "message:later");
    const atStart = yield* noticed(`${build}:message:first`);
    const fromStream = yield* noticed(`${review}:message:later`);

    yield* reactor.start();
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(atStart);
    yield* setRun(working, "completed");
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(fromStream);

    const asks = yield* ThreadAsks.ThreadAsks;
    const ended = ThreadId.make("thread:ask-ended");
    yield* createThread(ended);
    yield* setRun(yield* send(ended, "message:ended", byAgent(main)), "failed");
    yield* TestClock.adjust("1 minute");
    const afterOpen = yield* noticed(`${ended}:message:ended`);
    yield* asks.open({ asker: main, asked: ended, messageId: MessageId.make("message:ended") });
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(afterOpen);

    assert.strictEqual((yield* notices(main)).length, 3);
    assert.deepEqual(yield* openAsks, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("tells the asker at start about a later run that ended while the server was down", () =>
  Effect.gen(function* () {
    const reactor = yield* ThreadAskReactor.ThreadAskReactor;
    yield* askOnce();
    yield* finish(build);
    yield* TestClock.adjust("1 minute");
    const wake = yield* send(build, "message:wake", nativeWake);
    yield* setRun(wake, "completed");
    const again = yield* noticed(`${build}:${main}:${wake.id}`);

    yield* reactor.start();
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(again);

    assert.strictEqual((yield* notices(main)).length, 2);
  }).pipe(Effect.provide(layerTest)),
);

const finishRounds = Effect.fnUntraced(function* (threads: ReadonlyArray<ThreadId>) {
  for (const threadId of Array.from({ length: 6 }, () => threads).flat()) {
    const active = (yield* runsOf(threadId)).some((run) => run.status === "starting");
    if (active) yield* finish(threadId);
  }
});

it.effect("two threads with delivered asks in both directions stop waking each other", () =>
  Effect.gen(function* () {
    yield* askOnce();
    yield* finish(build);
    yield* finish(main);

    yield* send(build, "message:wake", nativeWake);
    yield* ask(build, main, "message:back");
    yield* finish(build);
    yield* finishRounds([main, build]);

    assert.strictEqual((yield* notices(main)).length, 1);
    assert.strictEqual((yield* notices(build)).length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a later run travels a ring of delivered asks once", () =>
  Effect.gen(function* () {
    yield* askOnce();
    yield* createThread(review);
    yield* finish(build);
    yield* finish(main);

    yield* ask(build, review, "message:to-review");
    yield* finishRounds([review, build, main]);
    assert.strictEqual((yield* notices(build)).length, 1);
    assert.strictEqual((yield* notices(main)).length, 2);

    yield* ask(review, main, "message:to-main");
    yield* finishRounds([main, review, build]);

    assert.strictEqual((yield* notices(review)).length, 1);
    assert.strictEqual((yield* notices(build)).length, 2);
    assert.strictEqual((yield* notices(main)).length, 2);
  }).pipe(Effect.provide(layerTest)),
);

const questionId = RuntimeRequestId.make("request:question");

const raiseQuestion = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
  yield* write({
    type: "runtime-request.updated",
    threadId: run.threadId,
    runId: run.id,
    payload: {
      id: questionId,
      nodeId: run.rootNodeId!,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: yield* DateTime.now,
      resolvedAt: null,
    },
  });
});

const resolveQuestion = Effect.fnUntraced(function* (
  run: OrchestrationV2Run,
  status: "resolved" | "cancelled",
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* write({
    type: "runtime-request.updated",
    threadId: run.threadId,
    runId: run.id,
    payload: {
      ...(yield* projections.getRuntimeRequest(run.threadId, questionId))!,
      status,
      resolvedAt: yield* DateTime.now,
    },
  });
});

const stop = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.stop",
    commandId: CommandId.make(`stop:${threadId}`),
    threadId,
  });
});

it.effect.each([{ resolution: "answers" }, { resolution: "dismisses" }])(
  "a stop on an open question tells the asker stopped once, also when the owner later $resolution it",
  ({ resolution }) =>
    Effect.gen(function* () {
      const reactor = yield* ThreadAskReactor.ThreadAskReactor;
      const run = yield* askOnce();
      yield* setRun(run, "running");
      yield* raiseQuestion(run);
      yield* setRun(run, "completed");
      const asking = yield* noticed(`${build}:${main}:${questionId}`);
      yield* reactor.start();
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(asking);
      assert.strictEqual((yield* openAsks).length, 1);

      const stopped = yield* noticed(`${build}:message:first`);
      yield* stop(build);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(stopped);

      if (resolution === "answers") {
        const answer = yield* send(build, "message:answer", byOwner);
        yield* setRun(answer, "completed");
      }
      yield* resolveQuestion(run, resolution === "answers" ? "resolved" : "cancelled");
      yield* TestClock.adjust("1 minute");
      yield* handle(build);

      assert.deepEqual(yield* noticeSummaries(main), [
        "Asked thread waiting on an answer",
        "Asked thread stopped",
      ]);
      assert.deepEqual(yield* openAsks, []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a question left open by a stop does not hold a later ask", () =>
  Effect.gen(function* () {
    const run = yield* askOnce();
    yield* raiseQuestion(run);
    yield* finish(build);
    assert.deepEqual(yield* noticeSummaries(main), []);
    yield* stop(build);
    yield* handle(build, "turn-item.updated");

    yield* ask(main, build, "message:again");
    yield* finish(build);

    assert.deepEqual(yield* noticeSummaries(main), [
      "Asked thread stopped",
      "Asked thread completed",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a stopped thread that waits on another thread tells its asker once, at the end", () =>
  Effect.gen(function* () {
    const run = yield* askOnce();
    yield* createThread(review);
    yield* ask(build, review, "message:to-review");
    yield* raiseQuestion(run);
    yield* finish(build);
    yield* stop(build);
    yield* handle(build, "turn-item.updated");
    assert.deepEqual(yield* noticeSummaries(main), []);

    yield* finish(review);
    assert.deepEqual(yield* noticeSummaries(build), ["Asked thread completed"]);
    yield* finish(build);

    assert.deepEqual(yield* noticeSummaries(main), ["Asked thread completed"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  {
    replacement: "a restart send",
    running: "Carry on",
    text: "Do this instead",
    reason: "Stopped to send a new message",
  },
  {
    replacement: "/goal",
    running: "Carry on",
    text: "/goal Ship the export",
    reason: "Stopped to apply /goal",
  },
  {
    replacement: "a queued message that skips compaction",
    running: "/compact",
    text: "Do this next",
    reason: "Skipped compaction to send a queued message",
    promoted: true,
  },
])(
  "a run replaced by $replacement leaves an earlier question holding the ask",
  ({ running, text, reason, promoted }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const asking = yield* askOnce();
      yield* raiseQuestion(asking);
      yield* finish(build);

      const replaced = yield* send(build, "message:owner", { ...byOwner, text: running });
      yield* setRun(replaced, "running");
      const sessionId = ProviderSessionId.make("session:build");
      const now = yield* DateTime.now;
      yield* write({
        type: "provider-session.attached",
        threadId: build,
        payload: makeProviderSession(sessionId, now, {
          driver: adapter.driver,
          providerInstanceId: instanceId,
          capabilities: {
            ...CodexProviderCapabilities,
            turns: {
              ...CodexProviderCapabilities.turns,
              supportsSteeringByInterruptRestart: false,
            },
          },
        }),
      });
      const { providerThreads } = yield* projections.getThreadRecords(build, ["providerThreads"]);
      yield* write({
        type: "provider-thread.updated",
        threadId: build,
        payload: { ...providerThreads[0]!, providerSessionId: sessionId },
      });
      if (promoted === true) {
        const queued = yield* send(build, "message:replacement", { ...byOwner, text });
        yield* orchestrator.dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("replace"),
          threadId: build,
          queuedRunId: queued.id,
          targetRunId: replaced.id,
        });
      } else {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("replace"),
          threadId: build,
          messageId: MessageId.make("message:replacement"),
          text,
          attachments: [],
          dispatchMode: { type: "restart_active", targetRunId: replaced.id },
          createdBy: "user",
          creationSource: "web",
        });
      }
      const { turnItems } = yield* projections.getThreadRecords(build, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
      });
      assert.deepEqual(
        turnItems.map((item) => item.type === "run_interrupt_request" && item.message),
        [reason],
      );

      yield* setRun(replaced, "interrupted");
      const replacement = (yield* runsOf(build)).find(
        (run) => run.userMessageId === "message:replacement",
      )!;
      yield* setRun(replacement, "completed");
      yield* handle(build);
      assert.deepEqual(yield* noticeSummaries(main), []);
      assert.strictEqual((yield* openAsks).length, 1);

      yield* resolveQuestion(asking, "cancelled");
      yield* handle(build);
      assert.deepEqual(yield* noticeSummaries(main), ["Asked thread completed"]);
    }).pipe(Effect.provide(layerTest)),
);
