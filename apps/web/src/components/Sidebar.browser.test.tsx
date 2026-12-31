import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  sortActiveThreadsByOrderKey,
  sortPinnedThreadsByOrderKey,
  pinOrderKeyBetween,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import * as shelfHooks from "../state/olderSettledShelf";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { toastManager } from "./ui/toast";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { readLocalApi } from "../localApi";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import {
  readEnvironmentServerConfigLoaded,
  readEnvironmentSupportsThreadRoles,
  readThreadShell,
  readNavigationThreadShells,
  readThreadShells,
  useProjects,
  useQuietAllThreadShells,
  useQuietThreadShells,
  useServerConfigEnvironmentIds,
} from "../state/entities";
import {
  readEnvironmentScope,
  readEnvironmentScopeDenied,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../state/session";
import { projectFaviconUrlAtom } from "../state/assets";
import { useConnectedEnvironmentIds, useEnvironmentIdentities } from "../state/environments";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { threadEnvironment } from "../state/threads";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/assets", { spy: true });
vi.mock("@t3tools/client-runtime/state/thread-sort", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

it("hides and restores an environment's threads and drafts from the project picker", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const ui = useUiStateStore.getState();
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(local.id, 0),
    { ...threadShell(remote.id, 1), environmentId: remote.environmentId },
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  const draftId = DraftId.make("studio-draft");
  drafts.setProjectDraftThreadId(scopeProjectRef(remote.environmentId, remote.id), draftId, {
    threadId: ThreadId.make("studio-thread"),
  });
  drafts.setPrompt(draftId, "Unsent on Studio");

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const draft = screen.getByTestId("sidebar-draft-row");
  const remoteThread = screen.getByText("Thread 1").first();
  await expect.element(draft).toBeInTheDocument();
  await expect.element(remoteThread).toBeInTheDocument();
  await screen.getByRole("combobox", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "All environments" }).click();
  await page.getByRole("checkbox", { name: "Studio" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(remoteThread).not.toBeInTheDocument();
  await expect.element(draft).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "All environments" }).click();
  await expect.element(remoteThread).toBeInTheDocument();
  await expect.element(draft).toBeInTheDocument();
});

it("offers a way back when the environment filter hides every thread", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [local.environmentId],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(local.id, 0)]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await expect
    .element(screen.getByText("No threads in the selected environments"))
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Show all environments" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual([]);
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("reuses the sorted Settled shelf while only an active thread changes", async () => {
    const activeProject = project("active");
    const active = threadShell(activeProject.id, 0);
    const settled = Array.from({ length: 40 }, (_, index) => ({
      ...threadShell(activeProject.id, index + 1),
      settledOverride: "settled" as const,
      settledAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([active, ...settled]);
    await using _restore = {
      [Symbol.asyncDispose]: async () => {
        vi.mocked(useNowMinute).mockReset();
        vi.mocked(useProjects).mockReset();
        vi.mocked(useQuietThreadShells).mockReset();
      },
    };
    const ui = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();

    const sortsBefore = vi.mocked(sortSettledThreads).mock.calls.length;
    const readsBefore = vi.mocked(useQuietThreadShells).mock.calls.length;
    for (let tick = 1; tick <= 5; tick += 1) {
      vi.mocked(useQuietThreadShells).mockReturnValue([
        { ...active, runningSubagentCount: tick },
        ...settled,
      ]);
      await screen.rerender(ui());
    }
    expect(vi.mocked(useQuietThreadShells).mock.calls.length - readsBefore).toBeGreaterThan(4);
    expect(
      vi.mocked(sortSettledThreads).mock.calls.length - sortsBefore,
      "redundant settled sorts while only an active thread changed",
    ).toBe(0);

    const resettled = { ...settled[0]!, settledAt: "2026-01-02T00:00:00.000Z" };
    vi.mocked(useQuietThreadShells).mockReturnValue([active, resettled, ...settled.slice(1)]);
    await screen.rerender(ui());
    const resorts = vi.mocked(sortSettledThreads).mock.results.slice(sortsBefore);
    expect(resorts).toHaveLength(1);
    expect(resorts[0]?.value[0]).toBe(resettled);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    await expect.element(page.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(page.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(page.getByText("project-095")).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });

  it("only re-renders the search results whose highlight changes", async () => {
    // Keep visibility subscriptions fixed while counting highlight-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 6 }, (_, index) => threadShell(activeProject.id, index));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    using _timers = fakeTimers();
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Threa");
    const results = screen
      .getByRole("listbox", { name: "Thread search results" })
      .getByRole("option");
    await expect.element(results).toHaveLength(6);
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    // The message search debounce renders the sidebar once; polling assertions advance fake
    // timers, so finish it before counting.
    vi.advanceTimersByTime(1_000);
    const untouched = new Set(threads.slice(4).map((thread) => thread.id));
    const rendersOfUntouched = () =>
      vi
        .mocked(useThreadRunningTerminalIds)
        .mock.calls.filter(([ref]) => ref.threadId !== null && untouched.has(ref.threadId)).length;

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(1)).toHaveAttribute("aria-selected", "true");
    // The first move renders the sidebar once, to lock the message order.
    vi.mocked(useQuietThreadShells).mockClear();
    await userEvent.hover(results.nth(2));
    await expect.element(results.nth(2)).toHaveAttribute("aria-selected", "true");
    expect(
      rendersOfUntouched(),
      "redundant search result renders while the highlight moved between other rows",
    ).toBe(0);

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(3)).toHaveAttribute("aria-selected", "true");
    expect(useQuietThreadShells, "sidebar renders while the highlight moved").toHaveBeenCalledTimes(
      0,
    );

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.fill(search, "Thread");
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    expect(rendersOfUntouched(), "redundant search result renders while typing").toBe(0);
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);
      if (!failing) loaded = Math.max(loaded, input.visibleCount);
      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);

    failing = true;
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(35);
  });

  // regression: #55393 one offline environment's failed page blocked revealing rows other environments already loaded
  it("reveals loaded rows while another environment's page has failed", async () => {
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      isListed: () => true,
      failed: true,
      retry: () => {},
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-row="settled:more"]')!;
    await expect.poll(() => more()).not.toBeNull();
    expect(settledRows()).toBe(10);

    await act(() => more().click());

    await expect.poll(settledRows).toBe(35);
  });
});

describe("sidebar settled placement", () => {
  // regression: #57384 a settled thread showed in Active while its environment's config was missing
  it("keeps a settled thread in Settled while its environment's config has not loaded", async () => {
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll(
            '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
          ).length,
      )
      .toBe(1);
  });

  // regression: #61399 Settled rows drew the project icon after the layout hid it
  it("hides the project icon on a settled row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());
    const settledRow = () =>
      screen.container.querySelector<HTMLElement>(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      );
    await expect.poll(settledRow).not.toBeNull();

    expect(settledRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"], bottom: ["environment:wide"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: [
          "branch",
          "spacer",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "environment:wide",
        ],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarRowLayout: layout });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "example",
              key: "ABCDE-1234",
              projectId: shortProject.id,
              url: "https://linear.app/example/issue/ABCDE-1234",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "ABCDE-1234",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId, remoteId]));
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;
      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      const issueKey = card.querySelector<HTMLElement>(
        '[aria-label^="Issue ABCDE-1234"] span > span',
      );
      if (issueKey) {
        const button = issueKey.closest("button")!;
        const siblings = [...button.parentElement!.children].filter((child) => child !== button);
        // Past its old 64px cap (78px with the icon) the key takes only room the line's other
        // text leaves over.
        const grown = button.getBoundingClientRect().width / scale - 78;
        const clippedText = siblings.filter(
          (child) =>
            child.classList.contains("basis-0") &&
            [child, ...child.querySelectorAll("*")].some(
              (node) => node.scrollWidth > node.clientWidth,
            ),
        );
        if (clippedText.length > 0)
          expect(grown, `${state}: issue key took a label's room`).toBeLessThan(1.5);
        // And it is clipped only when it got at least the spacers' share of that room.
        if (issueKey.scrollWidth > issueKey.clientWidth) {
          const freeRoom = siblings
            .filter((child) => child.classList.contains("flex-1"))
            .reduce((sum, child) => sum + child.getBoundingClientRect().width / scale, 0);
          expect(freeRoom, `${state}: issue key clipped beside free room`).toBeLessThanOrEqual(
            Math.max(grown, 0) + 1,
          );
        }
      }
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let working: Node | null = null;
        while (working === null && walker.nextNode()) {
          if (walker.currentNode.textContent === "Working") working = walker.currentNode;
        }
        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      // Hover swaps the status label for the row's controls.
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });

  it("shows the running subagents badge on a Working thread with no pending background tasks", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");
    const workingWithSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-subagents"),
      projectId: proj.id,
      title: "J: Three-Tier Telemetry Privacy Audit",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-active"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
      runningSubagentCount: 4,
    });
    const workingWithoutSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-solo"),
      projectId: proj.id,
      title: "Solo working thread",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-solo"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-solo"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      workingWithSubagents,
      workingWithoutSubagents,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const workingToggle = screen.getByRole("button", { name: /^Working\s*2$/ });
    if (workingToggle.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(workingToggle);
    }

    await expect.element(screen.getByText(workingWithSubagents.title)).toBeVisible();
    await expect.element(screen.getByText(workingWithoutSubagents.title)).toBeVisible();

    const withBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-subagents"]',
    )!;
    const withoutBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-solo"]',
    )!;

    const badge = withBadgeRow.querySelector('[role="img"][aria-label="4 subagents running"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("4");
    expect(withoutBadgeRow.querySelector('[role="img"][aria-label*="subagent"]')).toBeNull();
  });
});

describe("sidebar thread group collapse", () => {
  // regression: #51884 toggling a group in Snoozed collapsed the same group in Active above it
  it("expands a group in Snoozed without collapsing it in Active", async () => {
    using stack = new DisposableStack();
    for (const key of ["t3code:sidebar:collapsed-groups", "t3code:sidebar:snoozed-expanded"]) {
      const previous = window.localStorage.getItem(key);
      stack.defer(() =>
        previous === null
          ? window.localStorage.removeItem(key)
          : window.localStorage.setItem(key, previous),
      );
    }
    window.localStorage.removeItem("t3code:sidebar:collapsed-groups");
    window.localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");

    const proj = project("t3code");
    const group = { id: "shared-group", name: "Shared Group" };
    const thread = (id: string, snoozed: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        group,
        ...(snoozed
          ? { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil: "2099-01-01T00:00:00.000Z" }
          : {}),
      });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("active-1", false),
      thread("active-2", false),
      thread("snoozed-1", true),
      thread("snoozed-2", true),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("sidebar thread group rows", () => {
  // regression: #62559 grouped rows drew the project icon after the layout hid it
  it("hides the project icon on a grouped row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(
      ["grouped-thread", "second-grouped-thread"].map((id) =>
        makeThreadFixture({
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
          id: ThreadId.make(id),
          title: id,
          group: { id: "icon-group", name: "Icon group" },
        }),
      ),
    );
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const groupedRow = () =>
      screen.container.querySelector<HTMLElement>('[data-testid="sidebar-row-outline"]');
    await expect.poll(groupedRow).not.toBeNull();

    expect(groupedRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });

  const groupProject = project("active");
  const group = { id: "crew", name: "Crew" };
  const member = (id: string, createdBy: "user" | "agent") =>
    makeThreadFixture({
      environmentId: groupProject.environmentId,
      projectId: groupProject.id,
      id: ThreadId.make(id),
      title: id,
      group,
      createdBy,
    });

  async function renderGroup(
    stack: DisposableStack,
    threads: EnvironmentThreadShell[],
    environmentIds: EnvironmentId[] = [groupProject.environmentId],
    hidden: EnvironmentThreadShell[] = [],
  ) {
    const key = "t3code:sidebar:collapsed-groups";
    const previous = window.localStorage.getItem(key);
    stack.defer(() =>
      previous === null
        ? window.localStorage.removeItem(key)
        : window.localStorage.setItem(key, previous),
    );
    window.localStorage.removeItem(key);
    vi.mocked(useProjects).mockReturnValue([groupProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useQuietAllThreadShells).mockReturnValue([...threads, ...hidden]);
    stack.defer(() => vi.mocked(useQuietAllThreadShells).mockRestore());
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set(environmentIds));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    const screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    stack.defer(() => void screen[Symbol.asyncDispose]());
    return screen;
  }

  it.each([
    { name: "with a main has no heading row", second: "agent", headings: 0 },
    { name: "without a main keeps its heading row", second: "user", headings: 1 },
  ] as const)("a group $name", async ({ second, headings }) => {
    using stack = new DisposableStack();
    const screen = await renderGroup(stack, [member("lead", "user"), member("helper", second)]);

    await expect.element(screen.getByText("helper").first()).toBeVisible();
    expect(screen.container.querySelectorAll('[data-sidebar-row^="group:"]')).toHaveLength(
      headings,
    );
    expect(screen.container.querySelectorAll("[data-sidebar-toggle]")).toHaveLength(1 - headings);
    expect(screen.container.querySelectorAll('[role="img"][aria-label="main"]')).toHaveLength(
      1 - headings,
    );
  });

  it.each([
    { name: "offers Set role with the capability", roles: true },
    { name: "leaves Set role out without it", roles: false },
  ])("main's menu carries the group's actions and $name", async ({ roles }) => {
    using stack = new DisposableStack();
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as never);
    vi.mocked(readEnvironmentSupportsThreadRoles).mockReturnValue(roles);
    stack.defer(() => vi.mocked(readLocalApi).mockRestore());
    stack.defer(() => vi.mocked(readEnvironmentSupportsThreadRoles).mockRestore());
    const screen = await renderGroup(stack, [member("lead", "user"), member("helper", "agent")]);
    const menuIds = async (title: string) => {
      show.mockClear();
      await userEvent.click(screen.getByText(title).first(), { button: "right" });
      await expect.poll(() => show.mock.calls.length).toBe(1);
      return (show.mock.calls[0]![0] as ReadonlyArray<{ id: string }>).map((item) => item.id);
    };

    const mainIds = await menuIds("lead");
    expect(mainIds).toContain("thread-group");
    expect(mainIds.includes("set-role")).toBe(roles);
    expect(await menuIds("helper")).not.toContain("thread-group");
  });

  it("keeps the heading row when an excluded environment hides a second main", async () => {
    using stack = new DisposableStack();
    const ui = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(ui, true));
    const excluded = EnvironmentId.make("remote");
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [excluded],
    });
    const screen = await renderGroup(stack, [
      member("lead", "user"),
      member("helper", "agent"),
      { ...member("elsewhere", "user"), environmentId: excluded },
    ]);

    await expect.element(screen.getByText("helper").first()).toBeVisible();
    await expect.element(screen.getByText("elsewhere")).not.toBeInTheDocument();
    expect(screen.container.querySelectorAll('[data-sidebar-row^="group:"]')).toHaveLength(1);
    expect(screen.container.querySelectorAll("[data-sidebar-toggle]")).toHaveLength(0);
  });

  async function renderSettleGroup(
    stack: DisposableStack,
    threads: EnvironmentThreadShell[],
    offline: readonly EnvironmentId[] = [],
  ) {
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    const unsettle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    const sent = {
      snooze: vi.fn().mockResolvedValue(AsyncResult.success(undefined)),
      unsnooze: vi.fn().mockResolvedValue(AsyncResult.success(undefined)),
      pin: vi.fn().mockResolvedValue(AsyncResult.success(undefined)),
      unpin: vi.fn().mockResolvedValue(AsyncResult.success(undefined)),
      reorderPin: vi.fn().mockResolvedValue(AsyncResult.success(undefined)),
      reorderActive: vi.fn().mockResolvedValue(AsyncResult.success(undefined)),
    };
    const other = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    const mocks = new Map<unknown, typeof other>([
      [threadEnvironment.settle, settle],
      [threadEnvironment.unsettle, unsettle],
      [threadEnvironment.snooze, sent.snooze],
      [threadEnvironment.unsnooze, sent.unsnooze],
      [threadEnvironment.pin, sent.pin],
      [threadEnvironment.unpin, sent.unpin],
      [threadEnvironment.reorderPin, sent.reorderPin],
      [threadEnvironment.reorderActive, sent.reorderActive],
    ]);
    vi.mocked(useOrchestrationCommand).mockImplementation(
      ((command: unknown) => mocks.get(command) ?? other) as never,
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(readNavigationThreadShells).mockReturnValue(threads);
    vi.mocked(readThreadShells).mockReturnValue(threads);
    vi.mocked(readThreadShell).mockImplementation(
      (ref) => threads.find((thread) => thread.id === ref.threadId) ?? null,
    );
    stack.defer(() => {
      for (const thread of threads) {
        ThreadUndo.invalidate(
          "settle",
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
        );
      }
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(readNavigationThreadShells).mockReset();
      vi.mocked(readThreadShells).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });
    const environmentIds = [...new Set(threads.map((thread) => thread.environmentId))];
    const connected = environmentIds.filter((id) => !offline.includes(id));
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue(connected);
    vi.mocked(useEnvironmentsWithScope).mockImplementation(
      (environments) =>
        new Set(
          environments
            .map(({ environmentId }) => environmentId)
            .filter((id) => readEnvironmentScope(id, "orchestration:operate")),
        ),
    );
    vi.mocked(readEnvironmentScope).mockReturnValue(true);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    stack.defer(() => vi.mocked(useEnvironmentScope).mockRestore());
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    stack.defer(() => vi.mocked(useEnvironmentsWithScope).mockRestore());
    const screen = await renderGroup(stack, threads, environmentIds);
    const click = async (title: string, name: string) => {
      const row = screen.container.querySelector<HTMLElement>(`[data-thread-item$=":${title}"]`)!;
      await userEvent.hover(row);
      await userEvent.click(page.elementLocator(row).getByRole("button", { name, exact: true }));
    };
    const ids = (command: typeof settle) =>
      command.mock.calls.map(([call]) => (call as { input: { threadId: string } }).input.threadId);
    const show = vi.fn();
    const confirm = vi.fn().mockResolvedValue(true);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show },
      dialogs: { confirm },
    } as never);
    stack.defer(() => vi.mocked(readLocalApi).mockRestore());
    stack.defer(() => vi.mocked(readEnvironmentScope).mockReset());
    const choose = async (title: string, action: string) => {
      show.mockResolvedValueOnce(action);
      await userEvent.click(screen.getByText(title).first(), { button: "right" });
    };
    return {
      screen,
      click,
      choose,
      sent: (action: keyof typeof sent) => () => ids(sent[action]).toSorted(),
      settled: () => ids(settle),
      reopened: () => ids(unsettle),
      inputs: (action: keyof typeof sent) =>
        sent[action].mock.calls.map(
          ([call]) => (call as { input: { threadId: string; orderKey?: string } }).input,
        ),
    };
  }

  const settledMember = (id: string) => ({
    ...member(id, "agent"),
    settledOverride: "settled" as const,
    settledAt: "2026-01-01T00:00:00.000Z",
  });

  it("settling main settles every member, and undo leaves an earlier settled one", async () => {
    using stack = new DisposableStack();
    const { click, settled, reopened } = await renderSettleGroup(stack, [
      member("lead", "user"),
      member("helper", "agent"),
      member("second", "agent"),
      settledMember("earlier"),
    ]);

    await click("lead", "Settle thread");
    await expect.poll(settled).toEqual(["lead", "helper", "second"]);

    await expect.poll(() => useThreadUndoNotice.getState().notice).not.toBeNull();
    await act(() => useThreadUndoNotice.getState().notice!.undo());
    await expect.poll(() => reopened().toSorted()).toEqual(["helper", "lead", "second"]);
  });

  it("settling another member settles only it", async () => {
    using stack = new DisposableStack();
    const { click, settled } = await renderSettleGroup(stack, [
      member("lead", "user"),
      member("helper", "agent"),
      member("second", "agent"),
    ]);

    await click("helper", "Settle thread");

    await expect.poll(settled).toEqual(["helper"]);
  });

  it("reopening main reopens every member", async () => {
    using stack = new DisposableStack();
    const settledMain = {
      ...member("lead", "user"),
      settledOverride: "settled" as const,
      settledAt: "2026-01-01T00:00:00.000Z",
    };
    const { click, reopened } = await renderSettleGroup(stack, [
      settledMain,
      settledMember("helper"),
      settledMember("second"),
    ]);

    await click("lead", "Un-settle thread");

    await expect.poll(() => reopened().toSorted()).toEqual(["helper", "lead", "second"]);
  });

  const snoozedUntil = "2999-01-01T00:00:00.000Z";
  it.each([
    { action: "snooze", choice: "snooze:indefinite", state: {} },
    {
      action: "unsnooze",
      choice: "unsnooze",
      state: { snoozedUntil, snoozedAt: "2026-01-01T00:00:00.000Z" },
    },
    { action: "pin", choice: "pin", state: {} },
    { action: "unpin", choice: "unpin", state: { pinnedAt: "2026-01-01T00:00:00.000Z" } },
  ] as const)(
    "$action on main covers every member, on another member only itself",
    async ({ action, choice, state }) => {
      using stack = new DisposableStack();
      const threads = [
        member("lead", "user"),
        member("helper", "agent"),
        member("second", "agent"),
      ].map((thread) => ({ ...thread, ...state }));
      const { choose, sent } = await renderSettleGroup(stack, threads);
      if (action === "unsnooze") {
        await userEvent.click(page.getByRole("button", { name: /Snoozed/ }).first());
        await userEvent.click(page.getByRole("button", { name: "Expand group" }));
      }

      await choose("helper", choice);
      await expect.poll(sent(action)).toEqual(["helper"]);

      await choose("lead", choice);
      await expect.poll(sent(action)).toEqual(["helper", "helper", "lead", "second"]);
    },
  );

  async function dragRow(
    screen: Awaited<ReturnType<typeof renderGroup>>,
    title: string,
    selector: string,
    beforeDrop?: () => void,
  ) {
    await expect.element(screen.getByText(title).first()).toBeVisible();
    const row = screen.container.querySelector<HTMLElement>(`[data-thread-item$=":${title}"]`)!;
    const start = row.getBoundingClientRect();
    const x = start.x + 40;
    let y = start.y + start.height / 2;
    const pointer = (target: EventTarget, type: string, buttons: number) =>
      act(() => {
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            isPrimary: true,
            pointerId: 1,
            button: 0,
            buttons,
            clientX: x,
            clientY: y,
          }),
        );
      });
    const moveTo = async (targetY: () => number) => {
      for (let step = 0; step < 8; step += 1) {
        y += (targetY() - y) / (8 - step);
        await pointer(document, "pointermove", 1);
      }
    };
    await pointer(document.elementFromPoint(x, y) ?? row, "pointerdown", 1);
    y -= 12;
    await pointer(document, "pointermove", 1);
    await moveTo(() => {
      const rect = screen.container.querySelector(selector)!.getBoundingClientRect();
      return rect.y + rect.height / 2;
    });
    beforeDrop?.();
    await pointer(document, "pointerup", 0);
  }

  const dragMain = (screen: Awaited<ReturnType<typeof renderGroup>>, testId: string) =>
    dragRow(screen, "lead", `[data-testid="${testId}"]`);

  const crew = () => [
    member("lead", "user"),
    member("helper", "agent"),
    member("second", "agent"),
    { ...member("loose", "user"), group: null },
  ];

  it("pins every member when main is dropped on Pinned", async () => {
    using stack = new DisposableStack();
    const { screen, sent, settled } = await renderSettleGroup(stack, crew());

    await dragMain(screen, "sidebar-pinned-header");

    await expect.poll(sent("pin")).toEqual(["helper", "lead", "second"]);
    expect(settled()).toEqual([]);
  });

  it("settles every member when main is dropped on Settled", async () => {
    using stack = new DisposableStack();
    const { screen, sent, settled } = await renderSettleGroup(stack, crew());

    await dragMain(screen, "sidebar-settled-header");

    await expect.poll(() => settled().toSorted()).toEqual(["helper", "lead", "second"]);
    expect(sent("pin")()).toEqual([]);
  });

  it("refuses the whole drop of main when a member's machine denies it", async () => {
    using stack = new DisposableStack();
    const denied = EnvironmentId.make("denied");
    const threads = crew().map((thread) =>
      thread.id === "second" ? { ...thread, environmentId: denied } : thread,
    );
    const { screen, sent, settled } = await renderSettleGroup(stack, threads);
    vi.mocked(readEnvironmentScope).mockImplementation((id) => id !== denied);
    vi.mocked(readEnvironmentScopeDenied).mockImplementation((id) => id === denied);
    stack.defer(() => vi.mocked(readEnvironmentScopeDenied).mockReset());
    const order = () =>
      [...screen.container.querySelectorAll<HTMLElement>("li[data-thread-item]")].map(
        (row) => row.dataset.threadItem,
      );
    const before = order();

    await dragMain(screen, "sidebar-pinned-header");
    await dragMain(screen, "sidebar-settled-header");

    expect(sent("pin")()).toEqual([]);
    expect(settled()).toEqual([]);
    await expect.poll(order).toEqual(before);
  });

  const elsewhere = EnvironmentId.make("elsewhere");
  const rowSelector = (title: string) => `[data-thread-item$=":${title}"]`;
  const pinned = (id: string, pinOrderKey: string | null) => ({
    ...member(id, "user"),
    group: null,
    pinnedAt: "2026-01-01T00:00:00.000Z",
    pinOrderKey,
  });
  const duo = () => ({ id: "duo", name: "Duo" });
  const beside = () => [
    ...crew().filter((thread) => thread.id !== "loose"),
    pinned("p", "f"),
    { ...member("duo-main", "user"), group: duo() },
    { ...member("duo-helper", "agent"), group: duo(), ...pinnedState("m") },
    pinned("q", "t"),
  ];
  const pinnedState = (pinOrderKey: string) => ({
    pinnedAt: "2026-01-01T00:00:00.000Z",
    pinOrderKey,
  });

  function useAppStyles(stack: DisposableStack) {
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
  }

  function excludeElsewhere(stack: DisposableStack) {
    const ui = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(ui, true));
    useUiStateStore.setState({
      sidebarProjectScopeKeys: [],
      sidebarExcludedEnvironmentIds: [elsewhere],
    });
  }

  function pinnedOrderAfter(
    threads: EnvironmentThreadShell[],
    inputs: Awaited<ReturnType<typeof renderSettleGroup>>["inputs"],
  ) {
    const writes = new Map(
      [...inputs("pin"), ...inputs("reorderPin")].map((input) => [input.threadId, input.orderKey]),
    );
    const applied = threads.map((thread) =>
      writes.has(thread.id)
        ? {
            ...thread,
            pinnedAt: thread.pinnedAt ?? "2026-01-02T00:00:00.000Z",
            pinOrderKey: writes.get(thread.id) ?? pinOrderKeyBetween(null, "f"),
          }
        : thread,
    );
    const sorted = sortPinnedThreadsByOrderKey(applied.filter((thread) => thread.pinnedAt != null));
    return adjacentGroupMembers(sorted, false, () => null)
      .map((thread) => (thread.group?.id === "duo" ? "duo" : thread.id))
      .filter((id, index, ids) => id !== ids[index - 1]);
  }

  it("lands main between two pins with a member the list leaves out", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    excludeElsewhere(stack);
    const threads = [
      ...crew().filter((thread) => thread.id !== "loose"),
      { ...member("hidden", "agent"), environmentId: elsewhere },
      pinned("p", "f"),
      pinned("q", "t"),
    ];
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "lead", rowSelector("q"));

    await expect.poll(() => inputs("pin")).toHaveLength(4);
    expect(pinnedOrderAfter(threads, inputs)).toEqual([
      "p",
      "lead",
      "helper",
      "second",
      "hidden",
      "q",
    ]);
  });

  it("reopens a group where main is dropped, with its unlisted oldest member", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    excludeElsewhere(stack);
    const settledState = {
      settledOverride: "settled" as const,
      settledAt: "2026-01-01T00:00:00.000Z",
    };
    const placed = (id: string, groupId: string, activeOrderKey: string) => ({
      ...member(id, id.endsWith("main") ? "user" : "agent"),
      group: { id: groupId, name: groupId },
      activeOrderKey,
      activeOrderAt: "2999-01-01T00:00:00.000Z",
    });
    const threads = [
      placed("a-main", "alpha", "f"),
      placed("a-helper", "alpha", "g"),
      placed("b-main", "beta", "t"),
      placed("b-helper", "beta", "u"),
      { ...member("lead", "user"), ...settledState },
      settledMember("helper"),
      {
        ...settledMember("oldest"),
        createdAt: "2020-01-01T00:00:00.000Z",
        environmentId: elsewhere,
      },
    ];
    const settledKey = "t3code:sidebar:settled-expanded";
    const previous = window.localStorage.getItem(settledKey);
    stack.defer(() =>
      previous === null
        ? window.localStorage.removeItem(settledKey)
        : window.localStorage.setItem(settledKey, previous),
    );
    window.localStorage.setItem(settledKey, "true");
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "lead", rowSelector("b-main"));

    await expect.poll(() => inputs("reorderActive")).toHaveLength(3);
    const writes = new Map(
      inputs("reorderActive").map((input) => [input.threadId, input.orderKey!]),
    );
    const applied = threads.map((thread) => ({
      ...thread,
      settledOverride: null,
      activeOrderKey: writes.get(thread.id) ?? thread.activeOrderKey,
      activeOrderAt: "2999-01-01T00:00:00.000Z",
    }));
    const sorted = sortActiveThreadsByOrderKey(applied);
    expect(adjacentGroupMembers(sorted, true, () => null).map((thread) => thread.id)).toEqual([
      "a-main",
      "a-helper",
      "lead",
      "helper",
      "oldest",
      "b-main",
      "b-helper",
    ]);
  });

  function expandSettled(stack: DisposableStack) {
    const key = "t3code:sidebar:settled-expanded";
    const previous = window.localStorage.getItem(key);
    stack.defer(() =>
      previous === null
        ? window.localStorage.removeItem(key)
        : window.localStorage.setItem(key, previous),
    );
    window.localStorage.setItem(key, "true");
  }

  const activePlaced = (id: string, groupId: string, activeOrderKey: string) => ({
    ...member(id, id.endsWith("main") ? "user" : "agent"),
    group: { id: groupId, name: groupId },
    activeOrderKey,
    activeOrderAt: "2999-01-01T00:00:00.000Z",
  });

  const settledCrew = (helperState: Partial<EnvironmentThreadShell>) => [
    {
      ...member("lead", "user"),
      settledOverride: "settled" as const,
      settledAt: "2026-01-01T00:00:00.000Z",
    },
    { ...member("helper", "agent"), ...helperState },
    settledMember("second"),
    pinned("p", "f"),
    pinned("q", "t"),
    activePlaced("a-main", "alpha", "f"),
    activePlaced("a-helper", "alpha", "g"),
    activePlaced("b-main", "beta", "t"),
    activePlaced("b-helper", "beta", "u"),
  ];

  it("reopens a group where main is dropped, with its member already in Active", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    expandSettled(stack);
    const threads = settledCrew({ activeOrderKey: "c", activeOrderAt: "2999-01-01T00:00:00.000Z" });
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "lead", rowSelector("b-main"));

    await expect.poll(() => inputs("reorderActive")).toHaveLength(3);
    const writes = new Map(
      inputs("reorderActive").map((input) => [input.threadId, input.orderKey!]),
    );
    const applied = threads
      .filter((thread) => thread.pinnedAt == null)
      .map((thread) => ({
        ...thread,
        settledOverride: null,
        activeOrderKey: writes.get(thread.id) ?? thread.activeOrderKey,
        activeOrderAt: "2999-01-01T00:00:00.000Z",
      }));
    const sorted = sortActiveThreadsByOrderKey(applied);
    expect(adjacentGroupMembers(sorted, true, () => null).map((thread) => thread.id)).toEqual([
      "a-main",
      "a-helper",
      "lead",
      "second",
      "helper",
      "b-main",
      "b-helper",
    ]);
  });

  it("pins a settled group where main is dropped, moving its pinned member", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    expandSettled(stack);
    const threads = settledCrew(pinnedState("c"));
    const { screen, inputs, sent } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "lead", rowSelector("q"));

    await expect.poll(sent("pin")).toEqual(["lead", "second"]);
    await expect.poll(sent("reorderPin")).toEqual(["helper"]);
    expect(
      pinnedOrderAfter(threads, inputs)
        .map((id) => (["lead", "helper", "second"].includes(id) ? "crew" : id))
        .filter((id, index, ids) => id !== ids[index - 1]),
    ).toEqual(["p", "crew", "q"]);
  });

  it("does not offer Active to a settled group while a member is pinned", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    expandSettled(stack);
    const threads = settledCrew(pinnedState("c"));
    const { screen, sent, reopened } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "lead", rowSelector("b-main"));

    expect(reopened()).toEqual([]);
    expect(sent("reorderActive")()).toEqual([]);
    expect(sent("pin")()).toEqual([]);
  });

  it.each([
    { state: "denied", over: "q", resident: pinnedState("c"), toasts: 1 },
    { state: "denied", over: "b-main", resident: { activeOrderKey: "c" }, toasts: 1 },
    { state: "offline", over: "q", resident: pinnedState("c"), toasts: 0 },
    { state: "offline", over: "b-main", resident: { activeOrderKey: "c" }, toasts: 0 },
  ])("sends nothing over $over when a member already there is $state", async (drop) => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    expandSettled(stack);
    const environmentId = EnvironmentId.make(drop.state);
    const threads = settledCrew({ ...drop.resident, environmentId });
    const { screen, sent, reopened } = await renderSettleGroup(
      stack,
      threads,
      drop.state === "offline" ? [environmentId] : [],
    );
    if (drop.state === "denied") {
      vi.mocked(readEnvironmentScope).mockImplementation((id) => id !== environmentId);
      vi.mocked(readEnvironmentScopeDenied).mockImplementation((id) => id === environmentId);
      stack.defer(() => vi.mocked(readEnvironmentScopeDenied).mockReset());
    }
    const toast = vi.spyOn(toastManager, "add");
    stack.defer(() => toast.mockRestore());

    await dragRow(screen, "lead", rowSelector(drop.over));

    expect(sent("pin")()).toEqual([]);
    expect(sent("reorderPin")()).toEqual([]);
    expect(sent("reorderActive")()).toEqual([]);
    expect(reopened()).toEqual([]);
    expect(toast).toHaveBeenCalledTimes(drop.toasts);
  });

  it("pins only the members it has keys for when one joins during the drag", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const threads = [
      ...crew().filter((thread) => thread.id !== "loose"),
      pinned("p", "f"),
      pinned("q", "t"),
    ];
    const { screen, sent, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "lead", rowSelector("q"), () => threads.push(member("third", "agent")));

    await expect.poll(sent("pin")).toEqual(["helper", "lead", "second"]);
    expect(
      pinnedOrderAfter(threads, inputs)
        .map((id) => (["lead", "helper", "second"].includes(id) ? "crew" : id))
        .filter((id, index, ids) => id !== ids[index - 1]),
    ).toEqual(["p", "crew", "q"]);
  });

  it("places a helper dragged into the next group by its own group's place", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const threads = [
      { ...member("lead", "user"), ...pinnedState("x") },
      { ...member("helper", "agent"), ...pinnedState("b") },
      { ...member("second", "agent"), ...pinnedState("c") },
      { ...member("duo-main", "user"), group: duo(), ...pinnedState("h") },
      { ...member("duo-helper", "agent"), group: duo(), ...pinnedState("m") },
    ];
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "second", rowSelector("duo-main"));

    await expect.poll(() => inputs("reorderPin")).toHaveLength(1);
    const [write] = inputs("reorderPin");
    expect(write!.threadId).toBe("second");
    expect([write!.orderKey! > "b", write!.orderKey! < "m"]).toEqual([true, true]);
  });

  it.each([
    { side: "above", over: "duo-main", order: ["p", "crew", "duo", "q"] },
    { side: "below", over: "q", order: ["p", "duo", "crew", "q"] },
  ])("lands main $side a group only a helper pins", async ({ over, order }) => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const threads = beside();
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "lead", rowSelector(over));

    await expect.poll(() => inputs("pin")).toHaveLength(3);
    const crewIds = new Set(["lead", "helper", "second"]);
    expect(
      pinnedOrderAfter(threads, inputs)
        .map((id) => (crewIds.has(id) ? "crew" : id))
        .filter((id, index, ids) => id !== ids[index - 1]),
    ).toEqual(order);
  });

  it.each([
    { side: "above", row: "above", over: "p", order: ["p", "above", "duo", "q"] },
    { side: "below", row: "loose", over: "q", order: ["p", "duo", "loose", "q"] },
  ])("lands a plain row $side a group only a helper pins", async ({ side, row, over, order }) => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const others = beside().filter((thread) => thread.group?.id !== "crew");
    const threads =
      side === "above"
        ? [pinned("above", "b"), ...others]
        : [...others, { ...member("loose", "user"), group: null }];
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, row, rowSelector(over));

    await expect.poll(() => [...inputs("pin"), ...inputs("reorderPin")]).toHaveLength(1);
    expect(pinnedOrderAfter(threads, inputs)).toEqual(order);
  });

  it.each([
    {
      side: "above",
      row: "q",
      over: '[data-testid="sidebar-pinned-header"]',
      others: [pinned("q", "t")],
      order: ["q", "crew"],
    },
    {
      side: "below",
      row: "p",
      over: rowSelector("helper"),
      others: [pinned("p", "f"), pinned("q", "t")],
      order: ["crew", "p", "q"],
    },
  ])("lands a plain row $side a group whose main has a later pin", async (drop) => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const threads = [
      { ...member("lead", "user"), ...pinnedState("x") },
      { ...member("helper", "agent"), ...pinnedState("h") },
      ...drop.others,
    ];
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, drop.row, drop.over);

    await expect.poll(() => inputs("reorderPin")).toHaveLength(1);
    expect(
      pinnedOrderAfter(threads, inputs)
        .map((id) => (id === "lead" || id === "helper" ? "crew" : id))
        .filter((id, index, ids) => id !== ids[index - 1]),
    ).toEqual(drop.order);
  });

  it.each([
    { side: "above", row: "c-main", over: "a-main", order: ["b", "c", "a"] },
    { side: "below", row: "b-main", over: "a-main", order: ["a", "b", "c"] },
  ])("lands a group $side an Active group whose main has a later key", async (drop) => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const placed = (id: string, activeOrderKey: string) => ({
      ...member(id, id.endsWith("main") ? "user" : "agent"),
      group: { id: id[0]!, name: id[0]! },
      activeOrderKey,
      activeOrderAt: "2999-01-01T00:00:00.000Z",
    });
    const threads = [
      placed("a-main", "x"),
      placed("a-helper", "h"),
      placed("b-main", "c"),
      placed("b-helper", "d"),
      placed("c-main", "t"),
      placed("c-helper", "u"),
    ];
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, drop.row, rowSelector(drop.over));

    await expect.poll(() => inputs("reorderActive")).toHaveLength(2);
    const writes = new Map(
      inputs("reorderActive").map((input) => [input.threadId, input.orderKey!]),
    );
    const applied = threads.map((thread) => ({
      ...thread,
      activeOrderKey: writes.get(thread.id) ?? thread.activeOrderKey,
    }));
    const sorted = sortActiveThreadsByOrderKey(applied);
    expect(
      adjacentGroupMembers(sorted, true, () => null)
        .map((thread) => thread.group!.id)
        .filter((id, index, ids) => id !== ids[index - 1]),
    ).toEqual(drop.order);
  });

  it("moves a pinned row below a group only a helper pins", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const threads = beside().filter((thread) => thread.group?.id !== "crew");
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "p", rowSelector("duo-helper"));

    await expect.poll(() => inputs("reorderPin")).toHaveLength(1);
    expect(pinnedOrderAfter(threads, inputs)).toEqual(["duo", "p", "q"]);
  });

  it("moves a helper below another in a group whose main is not pinned", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    const helper = (id: string, pinOrderKey: string) => ({
      ...member(id, "agent"),
      pinnedAt: "2026-01-01T00:00:00.000Z",
      pinOrderKey,
    });
    const threads = [member("lead", "user"), helper("helper", "h"), helper("second", "p")];
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "helper", rowSelector("second"));

    await expect.poll(() => inputs("reorderPin")).toHaveLength(2);
    expect(pinnedOrderAfter(threads, inputs)).toEqual(["second", "helper"]);
  });

  it("does not offer main's drop while a member's machine is offline", async () => {
    using stack = new DisposableStack();
    const threads = crew().map((thread) =>
      thread.id === "second" ? { ...thread, environmentId: elsewhere } : thread,
    );
    const { screen, sent } = await renderSettleGroup(stack, threads, [elsewhere]);
    const order = () =>
      [...screen.container.querySelectorAll<HTMLElement>("li[data-thread-item]")].map(
        (row) => row.dataset.threadItem,
      );
    const before = order();

    await dragMain(screen, "sidebar-pinned-header");

    expect(sent("pin")()).toEqual([]);
    expect(sent("reorderPin")()).toEqual([]);
    await expect.poll(order).toEqual(before);
  });

  function useTheme(stack: DisposableStack, themeId: string) {
    const root = document.documentElement;
    const previous = root.dataset.themeId;
    stack.defer(() => {
      if (previous === undefined) delete root.dataset.themeId;
      else root.dataset.themeId = previous;
    });
    root.dataset.themeId = themeId;
  }

  const mixed = () => [
    member("lead", "user"),
    member("idle", "agent"),
    { ...member("work", "agent"), hasPendingUserInput: true },
  ];

  it.each([
    { theme: "city-783", order: ["lead", "work", "idle"], minimised: ["idle"] },
    { theme: "t3-chat", order: ["lead", "idle", "work"], minimised: [] },
  ])("in $theme draws $order", async ({ theme, order, minimised }) => {
    using stack = new DisposableStack();
    useTheme(stack, theme);
    const screen = await renderGroup(stack, mixed());
    const rows = () => [...screen.container.querySelectorAll<HTMLElement>("li[data-thread-item]")];
    const title = (row: HTMLElement) => row.dataset.threadItem!.split(":").at(-1)!;

    await expect.poll(() => rows().map(title)).toEqual(order);
    expect(rows().map((row) => row.dataset.groupPanel)).toEqual(["first", "middle", "last"]);
    expect(
      rows()
        .filter((row) => row.querySelector("[data-minimised]"))
        .map(title),
    ).toEqual(minimised);
  });

  it("writes no key from the drawn order in City 783", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    useTheme(stack, "city-783");
    const threads = [
      { ...member("lead", "user"), ...pinnedState("b") },
      { ...member("idle", "agent"), ...pinnedState("c") },
      { ...member("busy", "agent"), ...pinnedState("x"), hasPendingUserInput: true },
      pinned("loose", "z"),
    ];
    const { screen, inputs } = await renderSettleGroup(stack, threads);

    await dragRow(screen, "idle", rowSelector("busy"));
    expect(inputs("reorderPin")).toEqual([]);

    await dragRow(screen, "loose", rowSelector("busy"));
    await expect.poll(() => inputs("reorderPin")).toHaveLength(1);
    const { threadId, orderKey } = inputs("reorderPin")[0]!;
    expect(threadId).toBe("loose");
    expect(orderKey! < "c").toBe(true);
  });

  it("moves the rows below a helper that shrinks in place in City 783", async () => {
    using stack = new DisposableStack();
    useAppStyles(stack);
    useTheme(stack, "city-783");
    const threads = (needsInput: boolean) => [
      member("lead", "user"),
      { ...member("helper", "agent"), hasPendingUserInput: needsInput },
      { ...member("below", "user"), group: null },
    ];
    const screen = await renderGroup(stack, threads(true));
    const row = (title: string) =>
      screen.container.querySelector<HTMLElement>(`[data-thread-item$=":${title}"]`)!;
    await expect.poll(() => row("below")).not.toBeNull();
    const animate = vi.spyOn(Element.prototype, "animate");
    stack.defer(() => animate.mockRestore());

    vi.mocked(useQuietThreadShells).mockReturnValue(threads(false));
    await screen.rerender(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: "shrink" }} />
      </SidebarProvider>,
    );

    await expect.poll(() => row("helper").querySelector("[data-minimised]")).not.toBeNull();
    expect(animate.mock.contexts).toContain(row("below"));
  });

  it("gives a closed group's main one tab for all members", async () => {
    using stack = new DisposableStack();
    useTheme(stack, "city-783");
    const screen = await renderGroup(stack, mixed());
    const tab = () =>
      screen.container
        .querySelector('[data-thread-item$=":lead"] [data-state-tab]')
        ?.getAttribute("data-state-tab");
    await expect.poll(tab).toBe("none");

    await userEvent.click(screen.getByRole("button", { name: "Collapse group" }));

    await expect.poll(tab).toBe("needs");
  });

  it.each(["lead", "helper"])(
    "draws both rows plain, with no heading, once %s is settled",
    async (settled) => {
      using stack = new DisposableStack();
      const key = "t3code:sidebar:settled-expanded";
      stack.defer(() => window.localStorage.removeItem(key));
      window.localStorage.setItem(key, "true");
      const screen = await renderGroup(
        stack,
        [member("lead", "user"), member("helper", "agent")].map((thread) =>
          thread.id === settled
            ? { ...thread, settledOverride: "settled", settledAt: "2026-01-01T00:00:00Z" }
            : thread,
        ),
      );
      const rows = () => [...screen.container.querySelectorAll("[data-thread-item]")];

      await expect.poll(() => rows().length).toBe(2);
      for (const row of rows()) {
        expect(row.hasAttribute("data-group-heading")).toBe(false);
        expect(row.hasAttribute("data-group-panel")).toBe(false);
      }
      expect(screen.container.querySelector('[data-testid="sidebar-row-outline"]')).toBeNull();
      expect(screen.container.querySelector("[data-sidebar-row^='group:']")).toBeNull();
    },
  );

  it("keeps the group panel when the other member is hidden from the list", async () => {
    using stack = new DisposableStack();
    const screen = await renderGroup(
      stack,
      [member("lead", "user")],
      [groupProject.environmentId],
      [member("helper", "agent")],
    );
    const lead = () => screen.container.querySelector('[data-thread-item$=":lead"]');

    await expect.poll(() => lead()?.hasAttribute("data-group-heading")).toBe(true);
  });

  it("closes from main's chevron without opening it, then counts and sums the others", async () => {
    using stack = new DisposableStack();
    const screen = await renderGroup(stack, [
      member("lead", "user"),
      { ...member("helper", "agent"), hasPendingUserInput: true },
      member("second", "agent"),
    ]);
    const path = screen.router!.state.location.pathname;

    await userEvent.click(screen.getByRole("button", { name: "Collapse group" }));

    await expect.element(screen.getByRole("button", { name: "Expand group" })).toBeVisible();
    await expect.element(screen.getByText("helper")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("img", { name: "Other threads in group: 2" }))
      .toHaveTextContent("2");
    await expect.element(screen.getByRole("img", { name: "Input" })).toBeInTheDocument();
    expect(screen.router!.state.location.pathname).toBe(path);

    const main = screen.container.querySelector<HTMLElement>('[data-thread-item$=":lead"] [role]')!;
    main.focus();
    await userEvent.keyboard("{ArrowRight}");
    await expect.element(screen.getByText("helper").first()).toBeVisible();
  });
});

describe("sidebar thread hover card", () => {
  it("lays a right-to-left machine name out right to left", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const machineName = "حاسوب المكتب الرئيسي في الطابق الثاني";
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(activeProject.id, 0)]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: activeProject.environmentId, label: machineName },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    await userEvent.hover(screen.getByText("Thread 0").first());

    const cardLine = () =>
      Array.from(document.querySelectorAll('[data-slot="tooltip-popup"] .truncate')).find(
        (element) => element.textContent === machineName,
      );
    await expect.poll(() => cardLine()?.getAttribute("dir")).toBe("rtl");
  });
});

describe("sidebar thread project name", () => {
  // regression: #57096 a thread in a repository's subfolder project showed the repository's name
  it("names a subfolder project, not its repository group, on the thread row", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example-org/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example-org/demo-repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "example-org",
      name: "demo-repo",
      displayName: "example-org/demo-repo",
      rootPath: "/projects/demo-repo",
    };
    const root = {
      ...project("demo-repo"),
      workspaceRoot: "/projects/demo-repo",
      repositoryIdentity,
    };
    const storefront = {
      ...project("storefront"),
      workspaceRoot: "/projects/demo-repo/apps/storefront",
      repositoryIdentity,
    };
    vi.mocked(useProjects).mockReturnValue([root, storefront]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(storefront.id, 0)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Thread 0, storefront" }))
      .toBeInTheDocument();
  });
});
