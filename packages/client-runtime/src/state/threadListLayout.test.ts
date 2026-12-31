import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { mSource, type M } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import {
  adjacentGroupMembers,
  groupDisplayMembers,
  groupSummary,
  resolveGroupMain,
  threadGroupEditTargets,
  threadGroupRows,
  threadActionTargets,
} from "./threadGroups.ts";
import { mostUrgentStateTab, threadStateTab, type ThreadStateTab } from "./threadStatus.ts";
import { sortActiveThreadsByOrderKey } from "./threadSort.ts";
// Import through the same entry as the apps so threadList.ts initializes before threadListLayout.ts.
import {
  buildThreadListItems,
  buildThreadListRowItems,
  changeThreadSwipe,
  DEFAULT_THREAD_SWIPES,
  getThreadListOrderedSection,
  partitionThreadList,
  resolveThreadGroupHeadingAction,
  resolveThreadSwipeButtons,
  threadGroupHeadingsEqual,
  threadListRowsAreEqual,
  threadTitleActions,
  type ThreadListItem,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("offers the matching pin action in the title menu only for eligible threads", () => {
  const thread = active!;
  expect(threadTitleActions(thread, NOW)?.pin).toBe("pinThread");
  expect(threadTitleActions({ ...thread, pinnedAt: NOW }, NOW)?.pin).toBe("unpinThread");
  expect(threadTitleActions({ ...thread, archivedAt: NOW }, NOW)).toBeNull();
});

it("keeps flat project-folder rows in send order when threads share a hidden group", () => {
  const group = { id: "group-a", name: "Alpha" };
  const at = (minute: number) => `2026-06-01T00:0${minute}:00.000Z`;
  const thread = (id: string, sentAt: string, inGroup: boolean) => ({
    ...active!,
    id: ThreadId.make(id),
    createdAt: at(0),
    latestUserAuthoredMessageAt: sentAt,
    group: inGroup ? group : null,
  });
  const { activeThreads } = partitionThreadList({
    threads: [
      thread("older-grouped", at(1), true),
      thread("latest", at(3), false),
      thread("middle-grouped", at(2), true),
    ],
    now: NOW,
    sortActiveBySend: true,
    isWorking: () => false,
  });
  expect(activeThreads.map((row) => row.id)).toEqual(["latest", "middle-grouped", "older-grouped"]);
});

it("swaps Snooze into full swipe without promoting the second button when snooze is gated", () => {
  const swipes = changeThreadSwipe(DEFAULT_THREAD_SWIPES, "full", "snooze");
  expect(swipes).toEqual({ full: "snooze", secondary: "settle" });
  const defaults = { primary: "settle", secondary: "snooze" } as const;
  expect(resolveThreadSwipeButtons(defaults, swipes, active!, true, true)).toEqual({
    primary: "snooze",
    secondary: "settle",
  });
  const copy = changeThreadSwipe(swipes, "secondary", "copy-thread");
  const gated = { primary: "settle", secondary: null } as const;
  expect(resolveThreadSwipeButtons(gated, copy, active!, true, true)).toEqual({
    primary: null,
    secondary: "copy-thread",
  });
  expect(resolveThreadSwipeButtons(gated, copy, active!, false, true)).toEqual({
    primary: null,
    secondary: null,
  });
  const wake = { primary: "unsnooze", secondary: null } as const;
  expect(resolveThreadSwipeButtons(wake, swipes, active!, true, true)).toEqual(wake);
});

describe("buildThreadListItems", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "list-thread" ? row.item.thread.id : row.type))).toEqual(
      [
        pinned!.id,
        active!.id,
        "list-working-shelf",
        working!.id,
        "list-settled-shelf",
        settledOpen!.id,
      ],
    );
  });

  it("lays out collapsible group headings and shares snooze wake labels", () => {
    const groupA = { id: "group-a", name: "Alpha" };
    const icon = { kind: "lucide", name: "bug", color: "red" } as const;
    const groupB = { id: "group-b", name: "Beta" };
    const wakeAt = "2026-06-03T09:00:00.000Z";
    const threads = [
      {
        ...settledOther!,
        id: ThreadId.make("archived"),
        archivedAt: NOW,
        group: { ...groupA, icon: { ...icon, name: "star" } },
      },
      {
        ...settledOther!,
        id: ThreadId.make("hidden"),
        environmentId: EnvironmentId.make("hidden"),
        group: { ...groupA, icon },
      },
      { ...active!, group: groupA, pullRequests: working!.pullRequests },
      {
        ...working!,
        group: groupA,
        pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
      },
      { ...pinned!, pinnedAt: null, group: null },
      {
        ...settledOther!,
        id: settledOpen!.id,
        snoozedUntil: wakeAt,
        group: groupB,
      },
      {
        ...settledOther!,
        snoozedUntil: wakeAt,
        group: groupB,
      },
    ];
    const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
    const layout = buildThreadListItems({
      threads,
      environmentId: active!.environmentId,
      searchQuery: "",
      now: NOW,
      snoozedShelfExpanded: true,
      selectedThreadKey: selectedKey,
      toggledGroupKeys: new Set([groupA.id]),
    });

    const rows = buildThreadListRowItems({
      ...layout,
      pendingTasks: [],
      snoozedShelfExpanded: true,
      snoozeLabelNow: NOW,
    });

    const heading = layout.groupHeadings![0]!.heading;

    expect(heading.group.icon).toEqual(icon);
    expect(threadGroupEditTargets(threads, groupA.id).map((thread) => thread.id)).toEqual([
      "hidden",
      active!.id,
      working!.id,
    ]);
    const draft = groupDraft(groupA, threads);
    expect(editedThreadGroup({ ...draft, name: "Renamed" })?.icon).toEqual(icon);
    expect(editedThreadGroup({ ...draft, iconName: undefined })).toEqual(groupA);
    const live = { ...groupA, name: "Remote", icon: { ...icon, name: "star" } };
    const members = [{ ...active!, group: live }];
    expect(threadGroupEdits({ ...draft, name: "Local" }, members)[0]?.group).toEqual({
      ...live,
      name: "Local",
    });
    expect(threadGroupEdits({ ...draft, iconName: undefined }, members)[0]?.group).toEqual({
      id: groupA.id,
      name: live.name,
    });
    expect(threadGroupHeadingsEqual(heading, { ...heading, group: groupA })).toBe(false);
    expect(rows[0]).toMatchObject({ heading: { pullRequestCount: 2 } });
    // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
    // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
    expect(
      rows.map((row) =>
        row.type === "list-group"
          ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
          : row.type === "list-thread"
            ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
            : row.type,
      ),
    ).toEqual([
      "group:active:group-a:true:false",
      `${pinned!.id}:end=false:active=false:wake=false:div=false`,
      "list-snoozed-shelf",
      "group:snoozed:group-b:true:true",
      `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
    ]);
  });

  it("sorts pinned and active threads once per shell update for move order and layout", () => {
    const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
    // Only the section sorts read order keys here, so key reads count sort passes.
    const keyReads = { pinned: 0, active: 0 };
    const threads = Array.from({ length: 12 }, (_, index) =>
      Object.defineProperties(
        {
          ...active!,
          id: ThreadId.make(`thread-${index}`),
          createdAt: at(index),
          updatedAt: at(index),
          pinnedAt: index < 4 ? at(index) : null,
          settledOverride: index >= 9 ? ("settled" as const) : null,
        },
        {
          pinOrderKey: { get: () => (keyReads.pinned++, null) },
          activeOrderKey: { get: () => (keyReads.active++, null) },
        },
      ),
    );
    const shellUpdate = (input: typeof threads) => {
      keyReads.pinned = 0;
      keyReads.active = 0;
      const order = [
        ...getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW }),
        ...getThreadListOrderedSection({ threads: input, section: "active", now: NOW }),
      ];
      const layout = buildThreadListItems({
        threads: input,
        environmentId: null,
        searchQuery: "",
        now: NOW,
      });
      return { order, layout, reads: { ...keyReads } };
    };
    shellUpdate(threads);
    const updated = threads.map((thread) =>
      thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
    );
    const { order, layout, reads } = shellUpdate(updated);
    keyReads.active = 0;
    sortActiveThreadsByOrderKey(updated.slice(4, 9), undefined, updated);
    expect(
      [reads.pinned, reads.active],
      "order key reads by pinned and active sorts for one shell update",
    ).toEqual([0, keyReads.active]);
    expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
  });
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads the clock and the shell's status on every build", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const ago = (clock: string) => `2026-06-01T${clock}:00.000Z`;
    const thread = {
      ...settledOther!,
      latestRun: null,
      runtime: null,
      settledAt: ago("22:30"),
      latestUserMessageAt: null,
      updatedAt: ago("23:55"),
    };
    const row = (
      shell: ThreadListItem["thread"],
      extra: Partial<ThreadListItem> = {},
    ): ThreadListItem => ({
      thread: shell,
      variant: "card",
      snoozed: false,
      pinned: false,
      wokeAt: null,
      isLast: false,
      ...extra,
    });
    const labels = (items: ReadonlyArray<ThreadListItem>, resolve: M = mSource) =>
      buildThreadListRowItems({ items, pendingTasks: [], resolve }).map((entry) =>
        entry.type === "list-thread" ? entry.timeLabel : entry.type,
      );

    expect(
      labels([
        row(thread),
        row(thread, { variant: "slim" }),
        row(thread, { variant: "slim", snoozed: true }),
        row(thread, { wokeAt: ago("23:59") }),
        row({ ...thread, updatedAt: "", createdAt: "bad" }),
      ]),
    ).toEqual(["5m", "1h", "5m", "", ""]);

    vi.setSystemTime(Date.parse(NOW) + 60_000);
    expect(labels([row(thread)])).toEqual(["6m"]);
    expect(labels([row(thread)], ((message) => `x${mSource(message)}`) as M)).toEqual(["x6m"]);
    expect(labels([row({ ...thread, hasPendingApprovals: true })])).toEqual([""]);
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});

describe("resolveGroupMain", () => {
  const member = (id: string, createdBy: "user" | "agent", role?: "main" | "do" | null) => ({
    id,
    createdBy,
    ...(role === undefined ? {} : { role }),
  });

  it.each([
    {
      name: "the explicit main over the user's thread",
      members: [member("a", "user"), member("b", "agent", "main")],
      main: "b",
    },
    {
      name: "the only user-created member",
      members: [member("a", "agent", "do"), member("b", "user", null)],
      main: "b",
    },
    {
      name: "no one of two user-created members",
      members: [member("a", "user"), member("b", "user")],
      main: null,
    },
    {
      name: "no one when the user created none",
      members: [member("a", "agent"), member("b", "agent", null)],
      main: null,
    },
    {
      name: "no one of two explicit mains",
      members: [member("a", "user"), member("b", "agent", "main"), member("c", "agent", "main")],
      main: null,
    },
  ])("picks $name", ({ members, main }) => {
    expect(resolveGroupMain(members)?.id ?? null).toBe(main);
  });
});

describe("groupSummary", () => {
  const main = { ...active!, id: ThreadId.make("main"), hasPendingUserInput: true };
  const idle = {
    ...active!,
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    source: { ...active!.source, pendingRuntimeRequest: null },
    pendingBackgroundTasks: [],
    remoteWorking: false,
  };
  const working = { ...idle, id: ThreadId.make("working"), remoteWorking: true };
  const done = {
    ...idle,
    id: ThreadId.make("done"),
    latestRun: { ...pinned!.latestRun!, status: "completed" as const, completedAt: NOW },
    lastVisitedAt: "2026-06-01T00:00:00.000Z",
  };
  const needsInput = { ...idle, id: ThreadId.make("input"), hasPendingUserInput: true };
  const needsAction = {
    ...needsInput,
    pendingBackgroundTasks: [
      { taskId: "task-1", kind: "command" as const, needsUserAction: true as const },
    ],
  };

  it.each([
    { name: "needs-input over working", members: [working, needsInput, done], status: "input" },
    { name: "a user action as needs-input", members: [working, needsAction], status: "action" },
    { name: "working over done", members: [done, working], status: "working" },
    { name: "unread done alone", members: [done, idle], status: "ready" },
  ])("sums $name", ({ members, status }) => {
    expect(groupSummary([main, ...members], main).status?.status).toBe(status);
  });

  it("counts the members other than main and says nothing when they are idle", () => {
    const others = [idle, { ...idle, id: ThreadId.make("other") }];
    expect(groupSummary([main, ...others], main)).toEqual({ count: 2, status: null });
  });

  it("takes the visit time a client passes in", () => {
    expect(groupSummary([main, done], main, () => NOW).status).toBeNull();
  });
});

describe("threadStateTab", () => {
  const read = { isUnread: false, isWoke: false, isSnoozed: false, isSettled: false };

  it.each([
    { status: "preparing", tab: "working" },
    { status: "working", tab: "working" },
    { status: "waiting", tab: "waiting" },
    { status: "approval", tab: "needs" },
    { status: "input", tab: "needs" },
    { status: "action", tab: "needs" },
    { status: "request", tab: "needs" },
    { status: "failed", tab: "failed" },
    { status: "limited", tab: "failed" },
    { status: "connecting", tab: "none" },
    { status: "reconnecting", tab: "none" },
    { status: "offline", tab: "none" },
    { status: "ready", tab: "none" },
  ] as const)("shows $tab for $status", ({ status, tab }) => {
    expect(threadStateTab({ ...read, status })).toBe(tab);
  });

  it("marks a ready thread done when unread or woke, and lets the status win otherwise", () => {
    expect(threadStateTab({ ...read, status: "ready", isUnread: true })).toBe("done");
    expect(threadStateTab({ ...read, status: "ready", isWoke: true })).toBe("done");
    expect(threadStateTab({ ...read, status: "working", isUnread: true })).toBe("working");
    expect(threadStateTab({ ...read, status: "offline", isUnread: true })).toBe("none");
    expect(threadStateTab({ ...read, status: "approval", isSnoozed: true })).toBe("snoozed");
  });

  it("shows no tab for a settled thread", () => {
    const settled = { ...read, isSettled: true };
    expect(threadStateTab({ ...settled, status: "ready", isUnread: true })).toBe("none");
    expect(threadStateTab({ ...settled, status: "failed" })).toBe("none");
  });

  it.each<{ tabs: ThreadStateTab[]; tab: ThreadStateTab }>([
    { tabs: ["failed", "needs", "working"], tab: "needs" },
    { tabs: ["working", "failed"], tab: "failed" },
    { tabs: ["waiting", "working"], tab: "working" },
    { tabs: ["done", "waiting"], tab: "waiting" },
    { tabs: ["snoozed", "none", "done"], tab: "done" },
    { tabs: ["snoozed", "snoozed"], tab: "snoozed" },
    { tabs: ["snoozed", "none"], tab: "none" },
    { tabs: [], tab: "none" },
  ])("sums $tabs to $tab", ({ tabs, tab }) => {
    expect(mostUrgentStateTab(tabs)).toBe(tab);
  });
});

describe("groupDisplayMembers", () => {
  const member = (id: string, tab: ThreadStateTab, createdBy: "user" | "agent" = "agent") => ({
    id,
    tab,
    createdBy,
  });
  const display = (
    members: ReturnType<typeof member>[],
    mainKey: string | null = null,
    openKey: string | null = null,
  ) =>
    groupDisplayMembers(members, {
      keyOf: (thread) => thread.id,
      mainKey,
      openKey,
      tabOf: (thread) => thread.tab,
    });

  it.each([
    { name: "an idle agent thread", thread: member("a", "none"), minimised: true },
    { name: "a done agent thread", thread: member("a", "done"), minimised: true },
    { name: "a working thread", thread: member("a", "working"), minimised: false },
    { name: "a waiting thread", thread: member("a", "waiting"), minimised: false },
    { name: "a thread that needs the owner", thread: member("a", "needs"), minimised: false },
    { name: "a failed thread", thread: member("a", "failed"), minimised: false },
    { name: "a snoozed thread", thread: member("a", "snoozed"), minimised: false },
    { name: "a user's thread", thread: member("a", "none", "user"), minimised: false },
    { name: "the main", thread: member("a", "none"), mainKey: "a", minimised: false },
    { name: "the open thread", thread: member("a", "none"), openKey: "a", minimised: false },
  ])("minimises $name: $minimised", ({ thread, mainKey, openKey, minimised }) => {
    expect(display([thread], mainKey, openKey)).toEqual([{ member: thread, minimised }]);
  });

  it("lists main, full-size, then minimised members, each in the order given", () => {
    const members = [
      member("idle-1", "none"),
      member("busy-1", "working"),
      member("idle-2", "done"),
      member("main", "none"),
      member("busy-2", "needs"),
    ];
    const listed = display(members, "main");

    expect(listed.map((row) => row.member.id)).toEqual([
      "main",
      "busy-1",
      "busy-2",
      "idle-1",
      "idle-2",
    ]);
    expect(listed[0]!.member).toBe(members[3]);
  });

  it("keeps the order when main is not among the members", () => {
    const members = [member("idle", "none"), member("busy", "working")];
    expect(display(members, "settled-main").map((row) => row.member.id)).toEqual(["busy", "idle"]);
  });
});

describe("threadActionTargets", () => {
  const group = { id: "group-a", name: "Alpha" };
  const member = (id: string, createdBy: "user" | "agent" = "agent") => ({
    ...active!,
    id: ThreadId.make(id),
    group,
    createdBy,
  });
  const settled = (thread: ReturnType<typeof member>) => ({
    ...thread,
    settledOverride: "settled" as const,
  });
  const main = member("main", "user");
  const step = member("step");
  const ids = (threads: ReadonlyArray<{ readonly id: ThreadId }>) =>
    threads.map((thread) => thread.id);

  it("covers every unsettled member from main, snoozed and pinned ones included", () => {
    const snoozed = { ...member("snoozed"), snoozedUntil: "2026-07-01T00:00:00.000Z" };
    const kept = { ...member("pinned"), pinnedAt: NOW };
    const done = settled(member("done"));
    const loose = { ...member("loose"), group: null };
    const threads = [main, step, snoozed, kept, done, loose];

    expect(ids(threadActionTargets(main, threads, "settle", NOW))).toEqual([
      "main",
      "step",
      "snoozed",
      "pinned",
    ]);
  });

  it("covers only a member other than main", () => {
    expect(ids(threadActionTargets(step, [main, step], "settle", NOW))).toEqual(["step"]);
  });

  it("reopens every settled member from main", () => {
    const threads = [settled(main), settled(step), member("open")];

    expect(ids(threadActionTargets(threads[0]!, threads, "unsettle", NOW))).toEqual([
      "main",
      "step",
    ]);
  });

  const until = "2099-01-01T00:00:00.000Z";
  const snoozed = <T extends object>(thread: T) => ({
    ...thread,
    snoozedUntil: until,
    snoozedAt: NOW,
  });
  const pinned = <T extends object>(thread: T) => ({ ...thread, pinnedAt: NOW });

  it.each([
    { action: "snooze", threads: [main, step], others: [snoozed(member("away"))] },
    { action: "unsnooze", threads: [snoozed(main), snoozed(step)], others: [member("open")] },
    { action: "pin", threads: [main, step], others: [snoozed(member("away"))] },
    { action: "unpin", threads: [pinned(main), pinned(step)], others: [member("open")] },
  ] as const)("covers the group from main, and one thread otherwise: $action", (row) => {
    const all = [...row.threads, ...row.others, settled(member("done"))];
    const [first, second] = row.threads;

    expect(ids(threadActionTargets(first, all, row.action, NOW))).toEqual(["main", "step"]);
    expect(ids(threadActionTargets(second, all, row.action, NOW))).toEqual(["step"]);
  });

  it("covers only the thread in a group with no main", () => {
    const other = member("other");

    expect(ids(threadActionTargets(step, [step, other], "settle", NOW))).toEqual(["step"]);
  });

  it("covers an ungrouped thread alone", () => {
    const loose = { ...member("loose", "user"), group: null };

    expect(ids(threadActionTargets(loose, [loose, main, step], "settle", NOW))).toEqual(["loose"]);
  });

  it("covers a member on another machine, even one sharing main's thread id", () => {
    const remote = { ...member("main"), environmentId: EnvironmentId.make("other") };

    expect(threadActionTargets(main, [main, remote], "settle", NOW)).toEqual([main, remote]);
    expect(threadActionTargets(remote, [main, remote], "settle", NOW)).toEqual([remote]);
  });

  it("leaves archived members out", () => {
    const archived = { ...member("archived"), archivedAt: NOW };

    expect(ids(threadActionTargets(main, [main, step, archived], "settle", NOW))).toEqual([
      "main",
      "step",
    ]);
  });

  it("wakes every member that was settled and then snoozed", () => {
    const snoozed = (thread: ReturnType<typeof member>) => ({
      ...settled(thread),
      snoozedUntil: "2026-07-01T00:00:00.000Z",
      snoozedAt: NOW,
    });
    const threads = [snoozed(main), snoozed(step), snoozed(member("other"))];

    expect(ids(threadActionTargets(threads[0]!, threads, "unsnooze", NOW))).toEqual([
      "main",
      "step",
      "other",
    ]);
    expect(ids(threadActionTargets(threads[0]!, threads, "unsettle", NOW))).toEqual([
      "main",
      "step",
      "other",
    ]);
  });

  it.each(["settle", "snooze", "pin"] as const)(
    "%s from a moved main covers the group without the copy it left",
    (action) => {
      const moved = {
        ...main,
        environmentId: EnvironmentId.make("other"),
        createdBy: "agent" as const,
        role: "main" as const,
      };
      const source = {
        ...main,
        role: "main" as const,
        handoff: {
          state: "departed" as const,
          handoffId: "handoff-1",
          label: "Studio",
          environmentId: moved.environmentId,
          threadId: moved.id,
        },
      };

      expect(threadActionTargets(moved, [moved, source, step], action, NOW)).toEqual([moved, step]);
    },
  );
});

it("gives grouped mobile rows role and model, and the machine only when members differ", () => {
  const group = { id: "group-a", name: "Alpha" };
  const bottom = (threads: ReadonlyArray<typeof active & {}>) =>
    [...threadGroupRows(threads, new Map()).values()][0]!.differences.layout.bottom.map(
      (token) => token.id,
    );
  const first = { ...active!, group };

  expect(bottom([first, first])).toEqual(["role", "model", "spacer", "subagents"]);
  expect(bottom([first, { ...first, environmentId: EnvironmentId.make("other") }])).toEqual([
    "role",
    "model",
    "environment",
    "spacer",
    "subagents",
  ]);
});

describe("a group with a main", () => {
  const group = { id: "group-a", name: "Alpha" };
  const idle = {
    ...active!,
    group,
    runtime: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    source: { ...active!.source, pendingRuntimeRequest: null },
    pendingBackgroundTasks: [],
    remoteWorking: false,
  };
  const member = (id: string, createdBy: "user" | "agent") => ({
    ...idle,
    id: ThreadId.make(id),
    createdBy,
  });
  const main = member("main", "user");
  const first = member("first", "agent");
  const second = member("second", "agent");
  const loose = { ...member("loose", "user"), group: null };
  const keyOf = (thread: typeof main) => `${thread.environmentId}:${thread.id}`;
  const build = (
    threads: ReadonlyArray<typeof main | typeof loose>,
    options: { readonly collapsed?: boolean; readonly selected?: typeof main } = {},
  ) =>
    buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      toggledGroupKeys: new Set(options.collapsed ? [group.id] : []),
      selectedThreadKey: options.selected ? keyOf(options.selected) : null,
    });
  const listed = (layout: ReturnType<typeof build>) =>
    layout.items.map((item) => [item.thread.id, item.groupEnd === true]);

  it("lists main first in its block and leaves the other members in order", () => {
    const threads = [first, loose, main, second];
    const ids = (list: ReadonlyArray<typeof main | typeof loose>) =>
      list.map((thread) => thread.id);

    expect(ids(adjacentGroupMembers(threads))).toEqual(["main", "first", "second", "loose"]);
    expect(ids(adjacentGroupMembers([loose, first, main], true))).toEqual([
      "main",
      "first",
      "loose",
    ]);
    expect(ids(adjacentGroupMembers([second, loose, first]))).toEqual(["second", "first", "loose"]);
    const ungrouped = [loose];
    expect(adjacentGroupMembers(ungrouped)).toBe(ungrouped);
  });

  const projectId = ProjectId.make("project-elsewhere");
  it.each([
    {
      name: "a second user-created member",
      threads: [main, first, { ...member("other", "user"), projectId }],
      unfiltered: null,
    },
    {
      name: "the main itself",
      threads: [main, first, { ...member("lead", "agent"), role: "main" as const, projectId }],
      unfiltered: "lead",
    },
  ])("keeps the old heading when a project filter hides $name", ({ threads, unfiltered }) => {
    const filtered = buildThreadListItems({
      threads: [first, ...threads.filter((thread) => thread !== first)],
      environmentId: null,
      projectRefs: [{ environmentId: main.environmentId, projectId: main.projectId }],
      searchQuery: "",
      now: NOW,
    });

    expect(filtered.items.map((item) => item.thread.id)).toEqual(["first", "main"]);
    expect(filtered.items.some((item) => item.groupHeading)).toBe(false);
    expect(filtered.groupHeadings).toHaveLength(1);

    const whole = build(threads);
    const headed = whole.items.find((item) => item.groupHeading)?.thread;
    expect(headed?.id ?? null).toBe(unfiltered);
    for (const thread of threads) {
      expect(threadActionTargets(thread, threads, "settle", NOW).length > 1).toBe(
        thread === headed,
      );
    }
  });

  it("carries the heading on main's row instead of a heading of its own", () => {
    const layout = build([first, main, second]);
    const [heading] = layout.items;

    expect(layout.groupHeadings).toEqual([]);
    expect(layout.items.map((item) => item.groupHeading !== undefined)).toEqual([
      true,
      false,
      false,
    ]);
    expect(heading!.groupHeading).toMatchObject({
      key: "group:active:group-a",
      count: 3,
      collapsed: false,
      dot: null,
      summary: null,
    });
    expect(buildThreadListRowItems({ ...layout, pendingTasks: [] }).map((row) => row.type)).toEqual(
      ["list-thread", "list-thread", "list-thread"],
    );
  });

  it("draws a member alone on its shelf as a plain row, also in a new one-member group", () => {
    const layout = buildThreadListItems({
      threads: [main, { ...first, settledOverride: "settled" as const }],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.groupHeadings).toEqual([]);
    expect(layout.items.map((item) => [item.thread.id, item.groupHeading, item.outline])).toEqual([
      ["main", undefined, undefined],
      ["first", undefined, undefined],
    ]);
    expect(layout.items.map((item) => item.loneGroupHeading?.key)).toEqual([
      "group:active:group-a",
      "group:settled:group-a",
    ]);
    expect(build([main]).items[0]!.groupHeading).toBeUndefined();
    expect(build([main]).items[0]!.loneGroupHeading).toMatchObject({ count: 1 });
  });

  it("keeps the group drawing when a tag filter hides the other member on the shelf", () => {
    const layout = buildThreadListItems({
      threads: [main],
      groupThreads: [main, first],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });

    expect(layout.items[0]!.groupHeading).toMatchObject({ count: 1 });
    expect(layout.items[0]!.loneGroupHeading).toBeUndefined();
  });

  it("keeps a settled main with a queued message heading its active group", () => {
    const settledMain = { ...main, settledOverride: "settled" as const };
    const threads = [first, settledMain, second];
    const queuedThreadKeys = new Set([keyOf(main)]);

    const layout = buildThreadListItems({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      queuedThreadKeys,
    });

    expect(layout.groupHeadings).toEqual([]);
    expect(layout.items.map((item) => [item.thread.id, item.groupHeading !== undefined])).toEqual([
      ["main", true],
      ["first", false],
      ["second", false],
    ]);
    expect(
      threadActionTargets(settledMain, threads, "snooze", NOW, queuedThreadKeys).map(
        (thread) => thread.id,
      ),
    ).toEqual(["first", "main", "second"]);
  });

  it("keeps the separate heading for a group with no main", () => {
    const layout = build([first, second], { collapsed: true });

    expect(layout.items).toEqual([]);
    expect(layout.groupHeadings![0]!.heading).toMatchObject({ count: 2, summary: null });
  });

  it("collapses to main, plus the selected member, with the others summed", () => {
    const working = { ...second, remoteWorking: true };
    const waiting = { ...main, hasPendingUserInput: true };

    const closed = build([first, waiting, working], { collapsed: true });
    expect(listed(closed)).toEqual([["main", true]]);
    expect(closed.items[0]!.groupHeading!.summary).toMatchObject({
      count: 2,
      status: { status: "working" },
    });

    expect(listed(build([first, main, second], { collapsed: true, selected: second }))).toEqual([
      ["main", false],
      ["second", true],
    ]);
    expect(listed(build([first, main], { collapsed: true, selected: main }))).toEqual([
      ["main", true],
    ]);
  });

  it("keeps main's row equal while its closed summary is unchanged", () => {
    const row = (threads: ReadonlyArray<typeof main>, collapsed = true) =>
      buildThreadListRowItems({ ...build(threads, { collapsed }), pendingTasks: [] })[0]!;
    const before = row([main, first, second]);

    expect(threadListRowsAreEqual(before, row([main, first, second]))).toBe(true);
    expect(
      threadListRowsAreEqual(before, row([main, first, { ...second, remoteWorking: true }])),
    ).toBe(false);
    expect(threadListRowsAreEqual(before, row([main, first]))).toBe(false);
    expect(threadListRowsAreEqual(before, row([main, first, second], false))).toBe(false);
  });

  it("chooses a paged shelf's main from every loaded member, not only the page", () => {
    const settled = (thread: typeof main, day: number) => ({
      ...thread,
      settledOverride: "settled" as const,
      settledAt: `2026-05-0${day}T00:00:00.000Z`,
    });
    const page = (
      threads: Parameters<typeof buildThreadListItems>[0]["threads"],
      settledLimit: number,
    ) =>
      buildThreadListItems({
        threads: [...threads],
        environmentId: null,
        searchQuery: "",
        now: NOW,
        settledLimit,
        toggledGroupKeys: new Set([`settled:${group.id}`]),
      });
    const oldMain = [settled(main, 1), settled(first, 3), settled(second, 2)];
    const twoByUser = [settled(main, 2), settled(member("other", "user"), 1)];

    expect(page(oldMain, 2).groupHeadings).toHaveLength(1);
    expect(page(oldMain, 3).groupHeadings).toEqual([]);
    expect(page(oldMain, 3).items[0]!.groupHeading).toMatchObject({ count: 3 });
    expect(page(twoByUser, 1).groupHeadings).toHaveLength(1);
    expect(page(twoByUser, 1).items[0]!.groupHeading).toBeUndefined();
  });
});
