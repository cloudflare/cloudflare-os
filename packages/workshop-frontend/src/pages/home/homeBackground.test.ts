import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HOME_BACKGROUND,
  MAX_BACKGROUND_IMAGE_BYTES,
  homeBackgroundStorageKey,
  parseHomeBackground,
  readHomeBackground,
  showsHomeContentPanel,
} from "./homeBackgroundPreference";

afterEach(() => vi.unstubAllGlobals());

describe("home background preferences", () => {
  it("accepts flat colors and local raster images", () => {
    expect(parseHomeBackground({ mode: "color", color: "#aAbB00" }))
      .toEqual({ mode: "color", color: "#aAbB00" });
    for (const type of ["png", "jpeg", "webp"]) {
      const value = { mode: "image", image: `data:image/${type};base64,AAAA` };
      expect(parseHomeBackground(value)).toEqual(value);
    }
  });

  it("preserves explicit panel choices and migrates legacy defaults", () => {
    const backgrounds = [
      { mode: "mesh" },
      { mode: "color", color: "#112233" },
      { mode: "image", image: "data:image/png;base64,AAAA" },
    ];
    for (const background of backgrounds) {
      expect(showsHomeContentPanel(parseHomeBackground(background)))
        .toBe(background.mode !== "mesh");
      for (const showPanel of [true, false]) {
        const parsed = parseHomeBackground({ ...background, showPanel });
        expect(parsed).toEqual({ ...background, showPanel });
        expect(showsHomeContentPanel(parsed)).toBe(showPanel);
      }
      expect(parseHomeBackground({ ...background, showPanel: "false" })).toEqual(background);
    }
  });

  it("rejects remote URLs, SVG, malformed data, oversized images, and CSS injection", () => {
    for (const value of [
      null, [], "color", { mode: "other" },
      { mode: "color", color: "red;background:url(https://example.com)" },
      { mode: "color", color: "#abc" },
      { mode: "image", image: "https://example.com/photo.png" },
      { mode: "image", image: "data:image/svg+xml;base64,AAAA" },
      { mode: "image", image: "data:image/png;base64,invalid!" },
      { mode: "image", image: `data:image/png;base64,${"A".repeat(MAX_BACKGROUND_IMAGE_BYTES * 2)}` },
    ]) expect(parseHomeBackground(value)).toEqual(DEFAULT_HOME_BACKGROUND);
  });

  it("reads only the confirmed user's preference", () => {
    const getItem = vi.fn<(key: string) => string | null>((key) => key === homeBackgroundStorageKey("alice")
      ? JSON.stringify({ mode: "color", color: "#112233" }) : null);
    vi.stubGlobal("localStorage", { getItem });
    expect(readHomeBackground()).toEqual(DEFAULT_HOME_BACKGROUND);
    expect(getItem).not.toHaveBeenCalled();
    expect(readHomeBackground("alice")).toEqual({ mode: "color", color: "#112233" });
    expect(readHomeBackground("bob")).toEqual(DEFAULT_HOME_BACKGROUND);
  });

  it("falls back safely for unavailable storage and corrupt preferences", () => {
    vi.stubGlobal("localStorage", { getItem: () => "not JSON" });
    expect(readHomeBackground("alice")).toEqual(DEFAULT_HOME_BACKGROUND);
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); } });
    expect(readHomeBackground("alice")).toEqual(DEFAULT_HOME_BACKGROUND);
  });
});
