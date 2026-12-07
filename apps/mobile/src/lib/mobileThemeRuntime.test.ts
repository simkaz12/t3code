import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import { resolveMobileFontId, resolveMobileMonoFontId } from "./fontFamilies";
import {
  createMobileThemeRuntimeOperations,
  getMobileUniwindThemeName,
  resolveMobileThemeRuntimeState,
  type MobileThemeRuntimeState,
} from "./mobileThemeRuntime";

const initialState: MobileThemeRuntimeState = {
  baseFontSize: 16,
  fontId: "dm-sans",
  monoFontId: "system",
  themeAppearance: "light",
  themeMode: "system",
};

describe("mobileThemeRuntime", () => {
  it("lets system appearance changes flow through the root ScopedTheme only", () => {
    const operations = createMobileThemeRuntimeOperations(initialState, {
      ...initialState,
      themeAppearance: "dark",
    });

    expect(operations).toEqual([]);
  });

  it("keeps the dark-only city palette on the dark Uniwind theme", () => {
    expect(getMobileUniwindThemeName("city", "light")).toBe("dark");
    expect(getMobileUniwindThemeName("city", "dark")).toBe("dark");
  });

  it("swaps the font family variables when the font changes", () => {
    const operations = createMobileThemeRuntimeOperations(initialState, {
      ...initialState,
      fontId: "system",
    });

    expect(operations[0]).toMatchObject({
      kind: "update-text-variables",
      variables: { "--font-sans": "System", "--font-medium": "System", "--font-bold": "System" },
    });
  });

  it("swaps the mono family variable when the mono font changes", () => {
    const operations = createMobileThemeRuntimeOperations(initialState, {
      ...initialState,
      monoFontId: "meslo",
    });

    expect(operations[0]).toMatchObject({
      kind: "update-text-variables",
      variables: { "--font-mono": "MesloLGS-NF-Regular" },
    });
  });

  it("re-applies fonts when an OS flip in System mode lands on a City appearance", () => {
    const operations = createMobileThemeRuntimeOperations(initialState, {
      ...initialState,
      fontId: "jetbrains-mono",
      monoFontId: "jetbrains-mono",
      themeAppearance: "dark",
    });

    expect(operations.length).toBeGreaterThan(0);
    expect(operations.every((operation) => operation.kind === "update-text-variables")).toBe(true);
    expect(operations[0]).toMatchObject({
      variables: { "--font-sans": "JetBrainsMono-Regular", "--font-mono": "JetBrainsMono-Regular" },
    });
  });

  it("re-resolves fonts when City is assigned after an OS flip in System mode", () => {
    const system = { themeMode: "system", lightThemeId: "city", darkThemeId: "t3-code" };
    const light = resolveMobileThemeRuntimeState(system, "light");
    const flipped = resolveMobileThemeRuntimeState(system, "dark");
    const assigned = resolveMobileThemeRuntimeState({ ...system, darkThemeId: "city" }, "dark");

    expect([light.fontId, flipped.fontId, assigned.fontId]).toEqual([
      "jetbrains-mono",
      "system",
      "jetbrains-mono",
    ]);
    expect(assigned).not.toEqual(flipped);
    expect(createMobileThemeRuntimeOperations(flipped, assigned)[0]).toMatchObject({
      variables: { "--font-sans": "JetBrainsMono-Regular" },
    });
  });

  it("emits text variables and the appearance reset when forced switches to System", () => {
    const operations = createMobileThemeRuntimeOperations(
      { ...initialState, themeMode: "dark", themeAppearance: "dark", fontId: "jetbrains-mono" },
      { ...initialState, themeMode: "system", themeAppearance: "light", fontId: "system" },
    );

    expect(operations.some((operation) => operation.kind === "update-text-variables")).toBe(true);
    expect(operations.at(-1)).toMatchObject({ kind: "set-appearance-mode", themeMode: "system" });
  });

  it("swaps the font variables to JetBrains Mono for both pickers", () => {
    const operations = createMobileThemeRuntimeOperations(initialState, {
      ...initialState,
      fontId: "jetbrains-mono",
      monoFontId: "jetbrains-mono",
    });

    expect(operations[0]).toMatchObject({
      kind: "update-text-variables",
      variables: {
        "--font-sans": "JetBrainsMono-Regular",
        "--font-medium": "JetBrainsMono-Medium",
        "--font-bold": "JetBrainsMono-Bold",
        "--font-mono": "JetBrainsMono-Regular",
      },
    });
  });

  it.each([
    { saved: undefined, themeId: "city", expected: "jetbrains-mono" },
    { saved: "bogus", themeId: "city", expected: "jetbrains-mono" },
    { saved: "dm-sans", themeId: "city", expected: "dm-sans" },
    { saved: "system", themeId: "city", expected: "system" },
    { saved: "jetbrains-mono", themeId: "t3-code", expected: "jetbrains-mono" },
    { saved: undefined, themeId: "t3-code", expected: "system" },
  ] as const)("resolves text font $saved under $themeId to $expected", (row) => {
    expect(resolveMobileFontId(row.saved, row.themeId)).toBe(row.expected);
  });

  it.each([
    { saved: undefined, themeId: "city", expected: "jetbrains-mono" },
    { saved: "meslo", themeId: "city", expected: "meslo" },
    { saved: "system", themeId: "city", expected: "system" },
    { saved: "jetbrains-mono", themeId: "t3-code", expected: "jetbrains-mono" },
    { saved: undefined, themeId: "t3-code", expected: "system" },
  ] as const)("resolves monospace font $saved under $themeId to $expected", (row) => {
    expect(resolveMobileMonoFontId(row.saved, row.themeId)).toBe(row.expected);
  });
});
