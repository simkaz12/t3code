import { resolveSidebarRowLayout, type SidebarRowLayout } from "../threadRowLayout.ts";
import type { ProjectIconColor, ThreadGroup, ThreadRole } from "@t3tools/contracts";
import { foldSearchText } from "@t3tools/shared/path";
import { msg } from "gt-i18n";
import {
  legacyThreadPullRequestKey,
  resolveThreadCurrentPullRequestLink,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { movedThreadCopyKeys } from "./movedThreadCopies.ts";
import type { ThreadListSection } from "./threadList.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
  type ThreadListStatus,
  type ThreadStateTab,
} from "./threadStatus.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { threadKey } from "./entities.ts";

type Grouped = { readonly group?: ThreadGroup | null | undefined };

export function threadGroupIcons(threads: readonly Listed[]) {
  const icons = new Map<string, NonNullable<ThreadGroup["icon"]>>();
  for (const { group, archivedAt } of threads) {
    if (archivedAt === null && group?.icon && !icons.has(group.id)) icons.set(group.id, group.icon);
  }
  return icons;
}

export function threadGroups<T extends Grouped>(threads: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const thread of threads) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  return groups;
}

// Each block takes its highest member's position in the shelf order. With `groupsFirst`, the
// blocks keep that order but list before every ungrouped thread. Pinned keeps the order of its
// pins, and Settled the order it pages in, so neither asks for it.
export function adjacentGroupMembers<T extends Grouped & Partial<GroupMainCandidate> & ThreadIds>(
  threads: readonly T[],
  groupsFirst = false,
  mainOf?: (groupId: string) => ThreadIdentity | null,
): readonly T[] {
  const groups = threadGroups(threads);
  if (groups.size === 0) return threads;
  for (const [id, members] of groups) {
    const main = mainOf ? mainOf(id) : resolveGroupMain(members);
    groups.set(id, mainFirst(members, main));
  }
  if (groupsFirst)
    return [...groups.values()].flat().concat(threads.filter((thread) => !thread.group));
  const result: T[] = [];
  for (const thread of threads) {
    if (!thread.group) result.push(thread);
    else {
      const members = groups.get(thread.group.id);
      if (members) result.push(...members);
      groups.delete(thread.group.id);
    }
  }
  return result;
}

function mainFirst<T extends ThreadIds>(members: T[], main: ThreadIds | null): T[] {
  const listed = main && members.find((thread) => isSameThread(thread, main));
  return listed ? [listed, ...members.filter((thread) => thread !== listed)] : members;
}

type ThreadIdentity = Pick<EnvironmentThreadShell, "environmentId" | "id">;
type ThreadIds = Partial<Readonly<Record<keyof ThreadIdentity, string>>>;

export function isSameThread(a: ThreadIds, b: ThreadIds) {
  return a.id === b.id && a.environmentId === b.environmentId;
}

// A pinned member keeps the whole group in Pinned. Snoozed and settled members are not passed in:
// those decisions stay per thread.
export function placePinnedGroups<T extends Grouped>(pinned: T[], active: T[]) {
  const pinnedGroups = new Set<string>();
  for (const thread of pinned) if (thread.group) pinnedGroups.add(thread.group.id);
  if (pinnedGroups.size === 0) return;
  const stay: T[] = [];
  for (const thread of active.splice(0)) {
    (thread.group && pinnedGroups.has(thread.group.id) ? pinned : stay).push(thread);
  }
  active.push(...stay);
}

type Pinnable = Grouped & {
  readonly archivedAt: string | null;
  readonly pinnedAt?: string | null | undefined;
};

const NO_PIN_TARGETS: readonly never[] = [];

/** Pinning promotes snoozed and settled threads, so those group headings do not offer it. */
export function threadGroupPinnable(section: ThreadListSection) {
  return section !== "snoozed" && section !== "settled";
}

/** Every unarchived pinned thread, by group. */
export function pinnedThreadsByGroup<T extends Pinnable>(threads: readonly T[]) {
  return threadGroups(
    threads.filter((thread) => thread.archivedAt === null && thread.pinnedAt != null),
  );
}

/**
 * What a group heading's Pin group acts on: the threads under it. Under Pinned it unpins, and also
 * reaches pinned members the list hides (other projects, snoozed, settled), since any of them would
 * bring the group back to Pinned.
 */
export function threadGroupPinTargets<T extends Pinnable>(
  heading: { readonly section: ThreadListSection; readonly groupId: string },
  members: readonly T[],
  pinnedByGroup: ReadonlyMap<string, readonly T[]>,
): readonly T[] {
  return heading.section === "pinned"
    ? (pinnedByGroup.get(heading.groupId) ?? NO_PIN_TARGETS)
    : members;
}

export type GroupMainCandidate = Pick<EnvironmentThreadShell, "createdBy"> & {
  readonly role?: ThreadRole | null | undefined;
};

export function resolveGroupMain<T extends GroupMainCandidate>(members: readonly T[]): T | null {
  const explicit = members.filter((thread) => thread.role === "main");
  const candidates =
    explicit.length > 0 ? explicit : members.filter((thread) => thread.createdBy === "user");

  return candidates.length === 1 ? candidates[0]! : null;
}

type ShelfCandidate = Grouped &
  GroupMainCandidate &
  Parameters<typeof effectiveSnoozed>[0] &
  Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedAt" | "settledOverride"> & {
    readonly handoff?: EnvironmentThreadShell["handoff"];
  };

type ActionCandidate = ShelfCandidate & Pick<EnvironmentThreadShell, "pinnedAt">;

export type ThreadGroupShelf = "active" | "snoozed" | "settled";

function threadGroupShelf(
  thread: ShelfCandidate,
  now: string,
  queuedThreadKeys?: ReadonlySet<string> | undefined,
): ThreadGroupShelf {
  if (effectiveSnoozed(thread, { now })) return "snoozed";
  const settled =
    thread.settledOverride === "settled" &&
    queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) !== true;
  return settled ? "settled" : "active";
}

export function threadGroupSectionShelf(section: ThreadListSection): ThreadGroupShelf {
  return section === "snoozed" || section === "settled" ? section : "active";
}

function countedThreads<T extends ShelfCandidate>(threads: readonly T[]): readonly T[] {
  const unarchived = threads.filter((thread) => thread.archivedAt === null);
  const moved = movedThreadCopyKeys(unarchived);
  if (moved.size === 0) return unarchived;
  return unarchived.filter(
    (thread) => !moved.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
  );
}

export type ThreadGroupMains<T = ThreadIdentity> = (
  groupId: string,
  shelf: ThreadGroupShelf,
) => T | null;

export function threadGroupMains<T extends ShelfCandidate>(
  listThreads: () => readonly T[],
  now: string,
  queuedThreadKeys?: ReadonlySet<string> | undefined,
): ThreadGroupMains<T> {
  let mains: ReadonlyMap<string, T> | null = null;

  const resolve = () => {
    const resolved = new Map<string, T>();
    const grouped = countedThreads(listThreads()).filter((thread) => thread.group);
    for (const shelf of ["active", "snoozed", "settled"] as const) {
      const members = grouped.filter(
        (thread) => threadGroupShelf(thread, now, queuedThreadKeys) === shelf,
      );
      for (const [groupId, listed] of threadGroups(members)) {
        const main = resolveGroupMain(listed);
        if (main) resolved.set(`${shelf}:${groupId}`, main);
      }
    }
    return resolved;
  };

  return (groupId, shelf) => (mains ??= resolve()).get(`${shelf}:${groupId}`) ?? null;
}

export type ThreadGroupLoneMembers = (groupId: string, shelf: ThreadGroupShelf) => boolean;

export function threadGroupLoneMembers<T extends ShelfCandidate>(
  listThreads: () => readonly T[],
  now: string,
  queuedThreadKeys?: ReadonlySet<string> | undefined,
): ThreadGroupLoneMembers {
  let shared: ReadonlySet<string> | null = null;

  const resolve = () => {
    const seen = new Set<string>();
    const resolved = new Set<string>();
    for (const thread of countedThreads(listThreads())) {
      if (!thread.group) continue;
      const key = `${threadGroupShelf(thread, now, queuedThreadKeys)}:${thread.group.id}`;
      if (seen.has(key)) resolved.add(key);
      else seen.add(key);
    }
    return resolved;
  };

  return (groupId, shelf) => !(shared ??= resolve()).has(`${shelf}:${groupId}`);
}

export type ThreadGroupAction = "settle" | "unsettle" | "snooze" | "unsnooze" | "pin" | "unpin";

export function threadActionTargets<T extends ActionCandidate>(
  thread: T,
  threads: readonly T[],
  action: ThreadGroupAction,
  now: string,
  queuedThreadKeys?: ReadonlySet<string> | undefined,
): readonly T[] {
  const groupId = thread.group?.id;
  if (groupId === undefined) return [thread];

  const shelf = (member: T) => threadGroupShelf(member, now, queuedThreadKeys);
  const isThread = (member: T) => isSameThread(member, thread);

  const counted = countedThreads(threads);
  const main = threadGroupMains(() => counted, now, queuedThreadKeys)(groupId, shelf(thread));
  if (main === null || !isThread(main)) return [thread];

  const covers: Record<ThreadGroupAction, (member: T) => boolean> = {
    settle: (member) => member.settledOverride !== "settled",
    unsettle: (member) => member.settledOverride === "settled",
    snooze: (member) => shelf(member) === shelf(thread),
    unsnooze: (member) => shelf(member) === "snoozed",
    pin: (member) => shelf(member) === shelf(thread) && member.pinnedAt == null,
    unpin: (member) => member.pinnedAt != null,
  };
  return counted.filter(
    (member) => member.group?.id === groupId && (isThread(member) || covers[action](member)),
  );
}

export const threadRoleLabels = {
  main: msg({ context: "thread role" })`main`,
  ex: msg({ context: "thread role" })`ex`,
  do: msg({ context: "thread role" })`do`,
  rew: msg({ context: "thread role" })`rew`,
  none: msg({ context: "thread role" })`none`,
} as const;

export const threadRoleChoices: ReadonlyArray<{
  readonly role: ThreadRole | null;
  readonly label: (typeof threadRoleLabels)[keyof typeof threadRoleLabels];
}> = [
  { role: "main", label: threadRoleLabels.main },
  { role: "ex", label: threadRoleLabels.ex },
  { role: "do", label: threadRoleLabels.do },
  { role: "rew", label: threadRoleLabels.rew },
  { role: null, label: threadRoleLabels.none },
];

export type GroupSummaryMember = ThreadListRowStatusInput &
  Pick<EnvironmentThreadShell, "environmentId" | "id" | "goal" | "lastVisitedAt">;

export interface GroupStatus {
  readonly status: ThreadListStatus;
  readonly unread: boolean;
  readonly goal: boolean;
}

export interface GroupSummary {
  readonly count: number;
  /** The most urgent status among those members, or null when all are idle. */
  readonly status: GroupStatus | null;
}

const GROUP_STATUS_RANK: Partial<Record<ThreadListStatus, number>> = {
  input: 0,
  approval: 1,
  action: 2,
  request: 3,
  limited: 4,
  failed: 5,
  preparing: 6,
  working: 6,
  waiting: 7,
};
const UNREAD_DONE_RANK = 8;

function mostUrgentStatus<T extends GroupSummaryMember>(
  threads: readonly T[],
  lastVisitedAt: (thread: T) => string | null | undefined,
): GroupStatus | null {
  let best: GroupStatus | null = null;
  let bestRank = Number.POSITIVE_INFINITY;

  for (const thread of threads) {
    const row = { ...thread, lastVisitedAt: lastVisitedAt(thread) };
    const status = resolveThreadListRowStatus(row);
    const unread = status === "ready" && hasUnseenCompletion(row);
    const rank = unread ? UNREAD_DONE_RANK : GROUP_STATUS_RANK[status];

    if (rank !== undefined && rank < bestRank) {
      best = { status, unread, goal: thread.goal?.status === "active" };
      bestRank = rank;
    }
  }
  return best;
}

/**
 * What a group's heading says about its members besides main. `lastVisitedAt` lets a client merge
 * a visit only this device knows about.
 */
export function groupSummary<T extends GroupSummaryMember>(
  members: readonly T[],
  main: T | null,
  lastVisitedAt: (thread: T) => string | null | undefined = (thread) => thread.lastVisitedAt,
): GroupSummary {
  const others = members.filter(
    (thread) => thread.id !== main?.id || thread.environmentId !== main.environmentId,
  );

  return { count: others.length, status: mostUrgentStatus(others, lastVisitedAt) };
}

export interface GroupDisplayMember<T> {
  readonly member: T;
  readonly minimised: boolean;
}

/**
 * Orders a group for display: main, then full-size members, then minimised ones, each part in
 * the order given. `mainKey` and `openKey` use the same format as `keyOf`.
 */
export function groupDisplayMembers<T extends Pick<EnvironmentThreadShell, "createdBy">>(
  members: readonly T[],
  options: {
    readonly keyOf: (member: T) => string;
    readonly mainKey: string | null;
    readonly openKey: string | null;
    readonly tabOf: (member: T) => ThreadStateTab;
  },
): readonly GroupDisplayMember<T>[] {
  const main: GroupDisplayMember<T>[] = [];
  const full: GroupDisplayMember<T>[] = [];
  const minimised: GroupDisplayMember<T>[] = [];

  for (const member of members) {
    const key = options.keyOf(member);

    if (key === options.mainKey) {
      main.push({ member, minimised: false });
      continue;
    }

    const tab = options.tabOf(member);
    const idle = tab === "none" || tab === "done";

    if (idle && member.createdBy !== "user" && key !== options.openKey) {
      minimised.push({ member, minimised: true });
    } else {
      full.push({ member, minimised: false });
    }
  }

  return [...main, ...full, ...minimised];
}

type GroupMember = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "projectId"
  | "modelSelection"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
>;

function pullRequestIdentity(thread: GroupMember) {
  // Every shown link counts: a row with a second pull request shows a badge its sibling does not.
  if (thread.pullRequests && resolveThreadCurrentPullRequestLink(thread.pullRequests)) {
    return visibleThreadPullRequests(thread.pullRequests)
      .map(threadPullRequestKeyOf)
      .sort()
      .join("\n");
  }
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
  return legacy ? threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)) : null;
}

/** The traits that differ between the members of a group. */
export interface GroupDifferences {
  readonly environment: boolean;
  readonly model: boolean;
  readonly pullRequest: boolean;
  readonly project: boolean;
  readonly multiline: boolean;
  readonly layout: SidebarRowLayout;
}

// One shared object for each combination, so a row re-renders only when its traits change.
const DIFFERENCES: readonly GroupDifferences[] = Array.from({ length: 16 }, (_, mask) => {
  const [environment, model, pullRequest, project] = [1, 2, 4, 8].map((bit) => (mask & bit) !== 0);
  const top = [
    ...(project ? ["projectIcon"] : []),
    "title",
    ...(pullRequest ? ["pullRequest"] : []),
  ];
  const detail = [
    "role",
    "model",
    ...(environment ? ["environment:wide"] : []),
    "spacer",
    "subagents",
    ...(model ? ["agents"] : []),
  ];
  return {
    environment: environment!,
    model: model!,
    pullRequest: pullRequest!,
    project: project!,
    multiline: true,
    // An item takes its first place, so a trait placed above is not hidden.
    layout: resolveSidebarRowLayout({
      top,
      bottom: detail,
      keep: ["bottom"],
      hidden: [
        "projectIcon",
        "projectName",
        "environment",
        "branch",
        "terminals",
        "pullRequest",
        "issues",
        "agents",
        "time",
      ],
    }),
  };
});

function groupDifferences<T extends GroupMember>(
  members: readonly T[],
  projectKey: (thread: T) => string,
): GroupDifferences {
  const first = members[0]!;
  const pullRequest = pullRequestIdentity(first);
  const differs = (same: (thread: T) => boolean) => members.some((thread) => !same(thread));
  return DIFFERENCES[
    (differs((t) => t.environmentId === first.environmentId) ? 1 : 0) |
      (differs(
        (t) =>
          t.modelSelection.model === first.modelSelection.model &&
          t.modelSelection.instanceId === first.modelSelection.instanceId,
      )
        ? 2
        : 0) |
      (differs((t) => pullRequestIdentity(t) === pullRequest) ? 4 : 0) |
      (differs((t) => projectKey(t) === projectKey(first)) ? 8 : 0)
  ]!;
}

export interface ThreadGroupRow {
  /** The group name and member count, on the first row of the group only. */
  readonly heading: string | null;
  readonly differences: GroupDifferences;
  readonly color: ProjectIconColor | undefined;
}

export function groupRowsEqual(a: ThreadGroupRow | undefined, b: ThreadGroupRow | undefined) {
  return (
    a === b ||
    (a?.heading === b?.heading && a?.differences === b?.differences && a?.color === b?.color)
  );
}

// Native virtual lists render a heading with the first row so that shelf offsets
// and swipe targets still refer to individual threads. `loaded` is every loaded thread of the
// shelf when `threads` is one page of it: a group with members below the page counts as "3+".
export function threadGroupRows(
  threads: readonly EnvironmentThreadShell[],
  icons: ReturnType<typeof threadGroupIcons>,
  loaded: readonly EnvironmentThreadShell[] = threads,
) {
  const rows = new Map<EnvironmentThreadShell, ThreadGroupRow>();
  const loadedGroups = loaded === threads ? null : threadGroups(loaded);
  for (const [id, members] of threadGroups(threads)) {
    const icon = icons.get(id);
    const differences = groupDifferences(members, (t) => `${t.environmentId}:${t.projectId}`);
    const more = (loadedGroups?.get(id)?.length ?? 0) > members.length ? "+" : "";
    for (const thread of members) {
      rows.set(thread, {
        heading:
          thread === members[0] ? `${thread.group!.name}  ·  ${members.length}${more}` : null,
        differences,
        color: icon && icon.kind !== "emoji" ? icon.color : undefined,
      });
    }
  }
  return rows;
}

export function threadGroupPullRequestCount(members: readonly GroupMember[]) {
  // A fork keeps its source's pull requests, so count each one once.
  const keys = new Set<string>();
  for (const thread of members) {
    const visible = visibleThreadPullRequests(thread.pullRequests);
    for (const link of visible) keys.add(threadPullRequestKeyOf(link));
    const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
    if (visible.length === 0 && legacy) {
      keys.add(threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)));
    }
  }
  return keys.size;
}

// Snoozed and Settled hold threads set aside, so their groups start collapsed.
const threadGroupStartsCollapsed = (section: ThreadListSection) =>
  section === "snoozed" || section === "settled";

// A saved key is a group toggled away from how its section starts. Pinned and Active cannot
// list the same group together, so sharing the bare group id preserves the state across
// pin/unpin. Parked shelves keep section-scoped keys so toggling there never collapses or
// expands the same group above.
function threadGroupCollapseKey(section: ThreadListSection, groupId: string) {
  return threadGroupStartsCollapsed(section) ? `${section}:${groupId}` : groupId;
}

export function threadGroupCollapsed(
  section: ThreadListSection,
  groupId: string,
  toggled: ReadonlySet<string> | undefined,
) {
  return (
    (toggled?.has(threadGroupCollapseKey(section, groupId)) ?? false) !==
    threadGroupStartsCollapsed(section)
  );
}

const MAX_TOGGLED_THREAD_GROUPS = 200;

/** Flips a group's saved toggle. Ids the list does not show stay saved; the cap bounds storage. */
export function toggleThreadGroupCollapse(
  toggled: readonly string[],
  section: ThreadListSection,
  groupId: string,
): string[] {
  const key = threadGroupCollapseKey(section, groupId);
  return toggled.includes(key)
    ? toggled.filter((id) => id !== key)
    : [...toggled, key].slice(-MAX_TOGGLED_THREAD_GROUPS);
}

type Listed = Grouped & {
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
};

/**
 * The groups a thread can join: one per id among the unarchived `threads`, by name. A group
 * whose members have all settled is left out; reopen it to add threads again.
 */
function listedThreadGroups(threads: readonly Listed[]): ThreadGroup[] {
  // A member that joined from an older client may lack the icon.
  return [...threadGroups(threads.filter((thread) => thread.archivedAt === null)).values()]
    .filter((members) => members.some((thread) => thread.settledOverride !== "settled"))
    .map((members) => (members.find((thread) => thread.group?.icon) ?? members[0]!).group!)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * `listedThreadGroups` that returns the previous array while the groups and their names stay
 * the same, so list rows that take it re-render only when a group changes.
 */
export function createListedThreadGroupsCache() {
  let previous: ThreadGroup[] = [];
  let previousKey = "";
  return (threads: readonly Listed[]) => {
    const groups = listedThreadGroups(threads);
    const key = groups
      .map((group) => `${group.id}\u0000${group.name}\u0000${JSON.stringify(group.icon ?? null)}`)
      .join("\n");
    if (key !== previousKey) {
      previous = groups;
      previousKey = key;
    }
    return previous;
  };
}

/** A rename or ungroup covers every member, including threads a filter hides. */
export function threadGroupEditTargets<T extends Listed>(
  threads: readonly T[],
  groupId: string,
): T[] {
  return threads.filter((thread) => thread.group?.id === groupId && thread.archivedAt === null);
}

/** A typed group name the contract accepts, or null when nothing is left. */
export function threadGroupName(raw: string) {
  const name = raw
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 80)
    .replace(/\p{Surrogate}$/u, "")
    .trim();
  return name.length > 0 ? name : null;
}

/** Groups with their names prepared for `threadGroupSearch`, so typing does not fold them again. */
export function searchableThreadGroups(groups: readonly ThreadGroup[]) {
  return groups.map((group) => {
    const lowercaseName = group.name.toLowerCase();
    const foldedName = foldSearchText(group.name);
    // Null when folding changes nothing, so most names need only one search.
    return { group, lowercaseName, foldedName: foldedName === lowercaseName ? null : foldedName };
  });
}

/** Whether a group's name contains `query`, as typed or without Latin accents, ignoring case. */
export function threadGroupSearch(query: string) {
  const lowercaseQuery = query.toLowerCase();
  const foldedQuery = foldSearchText(query);
  return ({
    lowercaseName,
    foldedName,
  }: ReturnType<typeof searchableThreadGroups>[number]): boolean =>
    foldedName === null
      ? lowercaseName.includes(foldedQuery)
      : // Folding composes か + U+3099 into が, which alone would hide it from か.
        lowercaseName.includes(lowercaseQuery) || foldedName.includes(foldedQuery);
}
