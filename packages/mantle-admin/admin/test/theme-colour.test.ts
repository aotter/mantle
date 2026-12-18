import { describe, expect, it } from "vitest";
import { isThemeColour } from "../src/features/system/theme-settings";

describe("isThemeColour", () => {
  it("accepts the colour forms Core stores and refuses the others the browser paints", () => {
    for (const ok of [
      "#0f766e",
      "#FFF",
      "#0f766e80",
      "oklch(0.98 0.01 180)",
      "rgb(45 212 191 / 90%)",
      " hsl(0, 0%, 0%) ",
    ])
      expect(isThemeColour(ok)).toBe(true);
    for (const bad of [
      "red",
      "transparent",
      "var(--x)",
      "color-mix(in oklab, red, blue)",
      "#fff;}body{",
      "#12345",
    ])
      expect(isThemeColour(bad)).toBe(false);
  });
});
