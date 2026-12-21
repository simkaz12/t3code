import {
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
  UnifiedPushAlert,
  type UnifiedPushAlertPhase,
} from "@t3tools/contracts";
import type { RelayAgentAwarenessPreferences } from "@t3tools/contracts/relay";
import {
  backgroundUserWait,
  projectThreadAwarenessV2,
  type AgentAwarenessState,
  type SubagentRequestAwareness,
} from "@t3tools/shared/agentAwareness";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  makeSubagentRequestTracker,
  shouldPublishAgentAwarenessEvent,
  snoozedCompletion,
} from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import * as UnifiedPushSubscriptions from "./UnifiedPushSubscriptions.ts";
import { sendUnifiedPush, subscriptionEndpoint } from "./UnifiedPushTransport.ts";

const TERMINAL_ALERT_AGE_MS = 2 * 60_000;
const ATTENTION_ALERT_AGE_MS = 10 * 60_000;

const encodeAlert = Schema.encodeEffect(Schema.fromJsonString(UnifiedPushAlert));

const phaseLabels = {
  completed: "Done",
  failed: "Failed",
  waiting_for_input: "Input",
  waiting_for_approval: "Approval",
} satisfies Record<UnifiedPushAlertPhase, string>;

function isTerminal(phase: AgentAwarenessState["phase"] | undefined) {
  return phase === "completed" || phase === "failed";
}

function isAttention(phase: AgentAwarenessState["phase"] | undefined) {
  return phase === "waiting_for_input" || phase === "waiting_for_approval";
}

type ActivityThread = Pick<
  AgentAwarenessThread,
  "latestRunCompletedAt" | "latestRunId" | "pendingBackgroundTasks" | "pendingRuntimeRequest"
>;

interface AttentionWait {
  readonly id: string;
  readonly startedAt: number | null;
  readonly isRuntimeRequest: boolean;
}

function attentionWait(
  thread: ActivityThread,
  subagentRequest: SubagentRequestAwareness | null,
): AttentionWait | null {
  const request = thread.pendingRuntimeRequest;
  if (request !== null && request.kind !== "auth_refresh") {
    return {
      id: request.id,
      startedAt: request.createdAt.epochMilliseconds,
      isRuntimeRequest: true,
    };
  }
  const background = backgroundUserWait(thread.pendingBackgroundTasks ?? []);
  if (background !== null) {
    const at = background.at === "" ? Number.NaN : Date.parse(background.at);
    return {
      id: background.id,
      startedAt: Number.isNaN(at) ? null : at,
      isRuntimeRequest: false,
    };
  }
  if (subagentRequest === null) return null;
  return {
    id: subagentRequest.requestId,
    startedAt: subagentRequest.updatedAt.epochMilliseconds,
    isRuntimeRequest: false,
  };
}

function alertKey(
  thread: ActivityThread,
  phase: UnifiedPushAlertPhase,
  subagentRequest: SubagentRequestAwareness | null,
) {
  if (!isTerminal(phase)) return attentionWait(thread, subagentRequest)?.id;
  if (thread.latestRunId == null || thread.latestRunCompletedAt == null) return undefined;
  return JSON.stringify([thread.latestRunId, thread.latestRunCompletedAt.epochMilliseconds]);
}

function allowsAlert(preferences: RelayAgentAwarenessPreferences, phase: UnifiedPushAlertPhase) {
  if (!preferences.notificationsEnabled) return false;
  switch (phase) {
    case "completed":
      return preferences.notifyOnCompletion;
    case "failed":
      return preferences.notifyOnFailure;
    case "waiting_for_input":
      return preferences.notifyOnInput;
    case "waiting_for_approval":
      return preferences.notifyOnApproval;
  }
}

interface ObservedPhase {
  readonly phase: AgentAwarenessState["phase"];
  readonly requestId: string | undefined;
}

export function unifiedPushActivityAlert(input: {
  readonly event: OrchestrationV2DomainEvent;
  readonly thread: ActivityThread;
  readonly state: AgentAwarenessState;
  readonly previous: ObservedPhase | undefined;
  readonly pendingSubagentRequest?: SubagentRequestAwareness | null;
  readonly startedAt: number;
  readonly now: number;
}): UnifiedPushAlert | null {
  const { event, thread, state, previous, startedAt, now } = input;
  const subagentRequest = input.pendingSubagentRequest ?? null;
  const phase = state.phase;
  const eventAt = event.occurredAt.epochMilliseconds;
  if (eventAt < startedAt) return null;

  let maxAge: number;
  switch (phase) {
    case "completed":
    case "failed": {
      const committedCompletion =
        event.type === "run.updated" &&
        event.payload.id === thread.latestRunId &&
        event.payload.status === phase &&
        event.payload.completedAt !== null &&
        event.payload.completedAt.epochMilliseconds >= startedAt &&
        now - event.payload.completedAt.epochMilliseconds < TERMINAL_ALERT_AGE_MS;
      if ((previous === undefined || isTerminal(previous.phase)) && !committedCompletion) {
        return null;
      }
      maxAge = TERMINAL_ALERT_AGE_MS;
      break;
    }
    case "waiting_for_input":
    case "waiting_for_approval": {
      const wait = attentionWait(thread, subagentRequest);
      if (wait === null) return null;
      if (wait.startedAt === null ? previous === undefined : wait.startedAt < startedAt)
        return null;
      const committedWait = wait.isRuntimeRequest
        ? event.type === "runtime-request.updated" &&
          event.payload.id === wait.id &&
          event.payload.status === "pending"
        : previous?.requestId !== wait.id;
      if (previous === undefined && !committedWait) return null;
      if (isAttention(previous?.phase) && (previous?.requestId !== wait.id || !committedWait))
        return null;
      maxAge = ATTENTION_ALERT_AGE_MS;
      break;
    }
    default:
      return null;
  }

  const expiresAt = eventAt + maxAge;
  if (expiresAt <= now) return null;
  const key = alertKey(thread, phase, subagentRequest);
  if (key === undefined) return null;
  return {
    version: 1,
    source: "unified-push",
    environmentId: state.environmentId,
    threadId: state.threadId,
    phase,
    alert_id: JSON.stringify([state.environmentId, state.threadId, phase, key]),
    alert_title: state.threadTitle.slice(0, 160).trim() || "Agent activity",
    alert_body: `${phaseLabels[phase]}: ${state.projectTitle.slice(0, 160)}`.trim(),
    emittedAt: eventAt,
    expiresAt,
  };
}

export function unifiedPushActivityState(input: {
  readonly environmentId: EnvironmentId;
  readonly project: Parameters<typeof projectThreadAwarenessV2>[0]["project"];
  readonly thread: Parameters<typeof projectThreadAwarenessV2>[0]["thread"] &
    Parameters<typeof snoozedCompletion>[0];
  readonly pendingSubagentRequest: SubagentRequestAwareness | null;
  readonly includeSettledCompletion: boolean;
}): AgentAwarenessState | null {
  const { includeSettledCompletion, thread, ...rest } = input;
  const state = projectThreadAwarenessV2({
    ...rest,
    thread: includeSettledCompletion ? { ...thread, settledOverride: null } : thread,
  });
  return snoozedCompletion(thread, state) ? null : state;
}

const run = Effect.gen(function* () {
  const subscriptions = yield* UnifiedPushSubscriptions.UnifiedPushSubscriptions;
  const origin = subscriptions.origin;
  if (origin === null) return;

  const scope = yield* Effect.scope;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;

  const readThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));
  const subagents = makeSubagentRequestTracker(readThread);

  const readActivity = Effect.fn("UnifiedPush.readActivity")(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    includeSettledCompletion: boolean,
    notifyTopLevel: Parameters<typeof subagents.track>[2] | null,
  ) {
    const thread = yield* readThread(threadId);
    if (notifyTopLevel !== null) {
      yield* subagents.track(threadId, thread, notifyTopLevel);
    }
    if (thread === null || thread.archivedAt !== null) return null;
    const project = yield* projects.getById(thread.projectId);
    if (Option.isNone(project)) return null;
    const pendingSubagentRequest = yield* subagents.current(threadId);
    return {
      thread,
      pendingSubagentRequest,
      state: unifiedPushActivityState({
        environmentId,
        project: project.value,
        thread,
        pendingSubagentRequest,
        includeSettledCompletion,
      }),
    };
  });

  type Delivery = { readonly alert: UnifiedPushAlert; readonly key: string | undefined };
  const stillCurrent = Effect.fn("UnifiedPush.stillCurrent")(function* ({ alert, key }: Delivery) {
    const activity = yield* readActivity(
      alert.environmentId,
      alert.threadId,
      alert.phase === "completed",
      null,
    );
    return (
      activity !== null &&
      activity.state?.phase === alert.phase &&
      alertKey(activity.thread, alert.phase, activity.pendingSubagentRequest) === key
    );
  });

  const deliver = Effect.fn("UnifiedPush.deliver")(function* (delivery: Delivery) {
    const { alert } = delivery;
    const payload = yield* encodeAlert(alert);
    const recipients = yield* subscriptions.list(alert.emittedAt);
    yield* Effect.forEach(
      recipients.filter((row) => allowsAlert(row.preferences, alert.phase)),
      (row) => {
        const endpoint = subscriptionEndpoint(origin, row.endpoint);
        if (endpoint === null) return Effect.void;
        const attempt = Effect.gen(function* () {
          const now = yield* DateTime.now;
          const ttl = Math.ceil((alert.expiresAt - now.epochMilliseconds) / 1000);
          if (ttl <= 0 || !(yield* stillCurrent(delivery))) return undefined;
          if (!(yield* subscriptions.current(row, alert.emittedAt))) return undefined;
          return yield* sendUnifiedPush({ ...row, endpoint }, payload, ttl).pipe(
            Effect.orElseSucceed(() => null),
          );
        });
        return Effect.gen(function* () {
          let status = yield* attempt;
          if (status === null || status === 429 || (status !== undefined && status >= 500)) {
            status = yield* Effect.sleep("1 second").pipe(Effect.andThen(attempt));
          }
          if (status === 404 || status === 410) {
            yield* subscriptions.invalidate(row);
          } else if (status === null || (status !== undefined && (status < 200 || status >= 300))) {
            yield* Effect.logWarning("UnifiedPush delivery failed", { status });
          }
        });
      },
      { concurrency: 4, discard: true },
    );
  });

  const worker = yield* makeDrainableWorker(deliver);
  yield* forkParked(
    Effect.gen(function* () {
      const environmentId = yield* environment.getEnvironmentId;
      const startedAt = (yield* DateTime.now).epochMilliseconds;
      const observed = new Map<ThreadId, ObservedPhase>();
      const published = new Map<ThreadId, string>();
      const observeThread = Effect.fn("UnifiedPush.observeThread")(function* (
        event: OrchestrationV2DomainEvent,
        threadId: ThreadId,
        notifyTopLevel: Parameters<typeof subagents.track>[2] | null,
      ) {
        const activity = yield* readActivity(environmentId, threadId, false, notifyTopLevel);
        if (!activity?.state) {
          observed.delete(threadId);
          return;
        }
        const previous = observed.get(threadId);
        const wait = attentionWait(activity.thread, activity.pendingSubagentRequest);
        observed.set(threadId, { phase: activity.state.phase, requestId: wait?.id });
        const now = (yield* DateTime.now).epochMilliseconds;
        const alert = unifiedPushActivityAlert({
          event,
          thread: activity.thread,
          state: activity.state,
          previous,
          pendingSubagentRequest: activity.pendingSubagentRequest,
          startedAt,
          now,
        });
        if (alert === null || published.get(threadId) === alert.alert_id) return;
        published.set(threadId, alert.alert_id);
        const delivery = {
          alert,
          key: alertKey(activity.thread, alert.phase, activity.pendingSubagentRequest),
        };
        if (alert.phase === "completed") {
          yield* Effect.sleep("5 seconds").pipe(
            Effect.andThen(worker.enqueue(delivery)),
            Effect.forkIn(scope),
          );
        } else {
          yield* worker.enqueue(delivery);
        }
      });
      const observe = Effect.fn("UnifiedPush.observe")(function* (
        event: OrchestrationV2DomainEvent,
      ) {
        const { threadId } = event;
        if (event.type === "thread.deleted") published.delete(threadId);
        const topLevelThreadIds = new Set<ThreadId>();
        yield* observeThread(event, threadId, (topLevelThreadId) =>
          Effect.sync(() => void topLevelThreadIds.add(topLevelThreadId)),
        );
        topLevelThreadIds.delete(threadId);
        yield* Effect.forEach(topLevelThreadIds, (id) => observeThread(event, id, null), {
          discard: true,
        });
      });
      const isForegroundItem = makeForegroundWorkTracker();
      yield* Stream.runForEach(
        threads.streamReactorEvents("withTurnItems").pipe(
          Stream.filter((event) =>
            shouldPublishAgentAwarenessEvent(event, isForegroundItem(event)),
          ),
        ),
        (event) =>
          observe(event).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logWarning("Could not project a UnifiedPush alert"),
            ),
          ),
      );
    }).pipe(Effect.catch((_) => Effect.logWarning("UnifiedPush event stream stopped"))),
  );
});

export const layer = Layer.effectDiscard(run).pipe(Layer.provide(FetchHttpClient.layer));
