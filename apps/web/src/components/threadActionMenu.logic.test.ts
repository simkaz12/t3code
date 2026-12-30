import { describe, expect, it } from "vite-plus/test";

import type { ContextMenuItem } from "@t3tools/contracts";

import {
  buildSidebarThreadMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
  });
});

describe("buildSidebarThreadMenuItems", () => {
  it("offers Set role only where the environment stores roles, with the current one checked", () => {
    const state = { ...baseState, grouped: false, confirmsDelete: true };
    const roleMenu = (items: ReadonlyArray<ContextMenuItem>) =>
      items.find((item) => item.id === "set-role");

    expect(roleMenu(buildSidebarThreadMenuItems(state))).toBeUndefined();
    const menu = roleMenu(buildSidebarThreadMenuItems({ ...state, role: "do" }));
    expect(menu?.children?.map((child) => [child.label, child.checked])).toEqual([
      ["main", false],
      ["ex", false],
      ["do", true],
      ["rew", false],
      ["none", false],
    ]);
    expect(
      roleMenu(buildSidebarThreadMenuItems({ ...state, role: null, canOperate: false }))?.disabled,
    ).toBe(true);
  });

  it("keeps New thread in group open when main's machine is read-only", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: false,
      grouped: true,
      confirmsDelete: true,
      group: { canEdit: false, destinations: [{ label: "Writable", detail: null }] },
    });
    const group = items.find((item) => item.id === "thread-group");

    expect(group?.disabled).toBeFalsy();
    expect(group?.children?.map((item) => [item.id, item.disabled === true])).toEqual([
      ["thread-group:new-thread", false],
      ["thread-group:edit", true],
      ["thread-group:dissolve", true],
    ]);
  });

  it.each([true, false])(
    "gates main's own Pin by the permission of every thread it pins (%s)",
    (permitted) => {
      const items = buildSidebarThreadMenuItems({
        ...baseState,
        canOperate: !permitted,
        grouped: true,
        confirmsDelete: true,
        permitted: { pin: permitted },
      });

      expect(items.find((item) => item.id === "pin")?.disabled === true).toBe(!permitted);
    },
  );

  it("keeps guest sharing, copying and triage open to read-only clients", () => {
    const items = buildSidebarThreadMenuItems({
      ...baseState,
      canOperate: false,
      canTriage: true,
      grouped: false,
      branch: "main",
      canShareWithGuest: true,
      canContinueElsewhere: true,
      canMoveWorkspace: true,
      confirmsDelete: true,
    });
    const disabled = (list: ReadonlyArray<ContextMenuItem>): string[] =>
      list.flatMap((item) => [
        ...(item.disabled ? [item.id] : []),
        ...disabled(item.children ?? []),
      ]);
    expect(disabled(items)).toEqual([
      "pin",
      "rename",
      "regenerate-title",
      "organize",
      "group",
      "move-workspace",
      "continue-elsewhere",
      "archive",
      "delete",
    ]);
  });
});
