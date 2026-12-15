// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  type FocusSpot,
  type GadgetFocus,
  type GadgetHost,
  MAX_FOCUS_ANCHOR_LENGTH,
  MAX_FOCUS_CONTEXT_LENGTH,
  MAX_FOCUS_LABEL_LENGTH,
  createFocusReporter,
  cut,
  escapeAnchorId,
  fitLabel,
  joinLabel,
  normalizeFocus,
  quote,
  seen,
  unescapeAnchorId,
} from "../src/focus.ts";

describe("seen", () => {
  it("drops controls and bidi marks, and keeps tab, newline and ordinary text", () => {
    expect(seen("a\u0000b\u0007c\u007fd\u009be")).toBe("abcde");
    expect(seen("\u202eevil\u202c \u2066x\u2069\u200e\u200f\u061c")).toBe("evil x");
    expect(seen("tab\there\nline")).toBe("tab\there\nline");
    expect(seen("café ✓ 😀")).toBe("café ✓ 😀");
  });
});

describe("cut", () => {
  it("leaves text that fits, and ends a cut one in an ellipsis within the limit", () => {
    expect(cut("hello", 5)).toBe("hello");
    expect(cut("hello world", 8)).toBe("hello w…");
    expect(cut("hello world", 7)).toBe("hello…");
    expect(cut("hello", 1)).toBe("…");
    expect(cut("hello", 0)).toBe("");
  });

  it("never splits a surrogate pair", () => {
    // "ab😀c": the emoji is two units, at indexes 2 and 3.
    expect(cut("ab😀cd", 4)).toBe("ab…");
    expect(cut("ab😀cd", 5)).toBe("ab😀…");
    for (let max = 0; max <= 6; max++) {
      const result = cut("ab😀cd", max);
      expect(result.length).toBeLessThanOrEqual(max);
      expect(result.isWellFormed()).toBe(true);
    }
  });
});

describe("fitLabel", () => {
  it("cleans, trims and cuts to the host's label limit by default", () => {
    expect(fitLabel("  \u202eSheet 1\u0000  ")).toBe("Sheet 1");
    const long = fitLabel("x".repeat(500));
    expect(long).toHaveLength(MAX_FOCUS_LABEL_LENGTH);
    expect(long.endsWith("…")).toBe(true);
    expect(fitLabel("abcdef", 4)).toBe("abc…");
  });
});

describe("quote", () => {
  it("puts text on one line in curly quotes, cut to the limit", () => {
    expect(quote("  Revenue\n\tby   quarter ")).toBe("“Revenue by quarter”");
    expect(quote("a".repeat(50))).toBe(`“${"a".repeat(39)}…”`);
    expect(quote("abcdef", 4)).toBe("“abc…”");
  });

  it("is empty for nothing to quote", () => {
    expect(quote("")).toBe("");
    expect(quote(" \n\t\u0000 ")).toBe("");
  });
});

describe("joinLabel", () => {
  it("joins prefix and suffix, or keeps whichever is there", () => {
    expect(joinLabel("Q3", "cell B7")).toBe("Q3 › cell B7");
    expect(joinLabel(null, "cell B7")).toBe("cell B7");
    expect(joinLabel("Q3", undefined)).toBe("Q3");
    expect(joinLabel(false, false)).toBe("");
    expect(joinLabel("  ", "cell B7")).toBe("cell B7");
  });

  it("shortens a long prefix and keeps the suffix whole", () => {
    const label = joinLabel("p".repeat(200), "cell B7");
    expect(label).toHaveLength(MAX_FOCUS_LABEL_LENGTH);
    expect(label.endsWith("… › cell B7")).toBe(true);
    expect(joinLabel("Quarterly", "B7", 10)).toBe("Quar… › B7");
  });

  it("drops the prefix when the suffix leaves it a character or less", () => {
    expect(joinLabel("Quarterly", "cell", 8)).toBe("cell");
    expect(joinLabel("Quarterly", "cell", 9)).toBe("Q… › cell");
    expect(joinLabel("Quarterly", "cell", 10)).toBe("Qu… › cell");
    expect(joinLabel("Quarterly", "s".repeat(200))).toHaveLength(MAX_FOCUS_LABEL_LENGTH);
    // Room for two, but the first character is a surrogate pair: the prefix would be a lone "…".
    expect(joinLabel("😀abc", "S", 6)).toBe("S");
  });
});

const contextOf = (text: string) =>
  normalizeFocus({ anchor: "range:A1:B2", label: "A1:B2", context: text })?.context;

describe("normalizeFocus", () => {
  it("cleans the label and context, and leaves out an empty context", () => {
    expect(normalizeFocus({ anchor: "cell:B7", label: " B7\u202e ", context: " 42\u0000 " }))
      .toEqual({ anchor: "cell:B7", label: "B7", context: "42" });
    expect(normalizeFocus({ anchor: "cell:B7", label: "B7", context: " \u200e " }))
      .toStrictEqual({ anchor: "cell:B7", label: "B7" });
    expect(normalizeFocus({ anchor: "cell:B7", label: "B7" }))
      .toStrictEqual({ anchor: "cell:B7", label: "B7" });
  });

  it("keeps tabs and newlines at the context's ends, which are blank cells in a TSV", () => {
    expect(contextOf("\tTotal\nNorth\t6")).toBe("\tTotal\nNorth\t6");
    expect(contextOf("\t\nNorth\t6")).toBe("\t\nNorth\t6");
    expect(contextOf("North\t\nSouth\t")).toBe("North\t\nSouth\t");
    expect(contextOf(" \u00a0\tTotal\nNorth\t6\r ")).toBe("\tTotal\nNorth\t6");
    expect(contextOf("\t\n \t")).toBeUndefined();
  });

  it("keeps tabs and newlines at both ends of a cut context", () => {
    const b1 = "b".repeat(MAX_FOCUS_CONTEXT_LENGTH - 3);
    // A1 blank, B1 long, C1 cut off: the tab before C1 stays, so B1 does not look shortened.
    expect(contextOf(`\t${b1}\tok`)).toBe(`\t${b1}\t…`);
    expect(contextOf(`\t${b1.slice(1)} \tok`)).toBe(`\t${b1.slice(1)} \t…`);
    expect(contextOf(`\t${b1}  ok`)).toBe(`\t${b1}…`);
  });

  it("trims long runs of spaces in linear time", () => {
    expect(contextOf(`${" ".repeat(20_000)}x`)).toBe("x");
    expect(contextOf(`a${" ".repeat(20_000)}x`)).toBe("a…");
  });

  it("cuts the label and context to the host's limits", () => {
    const focus = normalizeFocus({
      anchor: "a",
      label: "l".repeat(MAX_FOCUS_LABEL_LENGTH + 1),
      context: "c".repeat(MAX_FOCUS_CONTEXT_LENGTH + 1),
    });
    expect(focus?.label).toHaveLength(MAX_FOCUS_LABEL_LENGTH);
    expect(focus?.context).toHaveLength(MAX_FOCUS_CONTEXT_LENGTH);
  });

  it("is null without a spot, an anchor that fits, or a label", () => {
    expect(normalizeFocus(null)).toBeNull();
    expect(normalizeFocus(undefined)).toBeNull();
    expect(normalizeFocus({ anchor: "", label: "B7" })).toBeNull();
    expect(normalizeFocus({ anchor: "a".repeat(MAX_FOCUS_ANCHOR_LENGTH + 1), label: "B7" }))
      .toBeNull();
    expect(normalizeFocus({ anchor: "a".repeat(MAX_FOCUS_ANCHOR_LENGTH), label: "B7" }))
      .not.toBeNull();
    expect(normalizeFocus({ anchor: "cell:B7" })).toBeNull();
    expect(normalizeFocus({ anchor: "cell:B7", label: " \u202e\u0000 " })).toBeNull();
  });
});

// Through a query string and back, the way an anchor travels in a link.
const viaUrl = (at: string) =>
  new URLSearchParams(new URLSearchParams({ at }).toString()).get("at");

describe("escapeAnchorId / unescapeAnchorId", () => {
  it("leaves ordinary and non-ASCII text as written", () => {
    expect(escapeAnchorId("block-42_A")).toBe("block-42_A");
    expect(escapeAnchorId("日本語 😀")).toBe("日本語%20😀");
    const accents = escapeAnchorId("é".repeat(90));
    expect(accents).toHaveLength(90);
    expect(unescapeAnchorId(accents)).toBe("é".repeat(90));
  });

  it("escapes only %, the delimiters, whitespace, controls and invisible formatting", () => {
    expect(escapeAnchorId("a.b#c,d%e", ".#")).toBe("a%2Eb%23c,d%25e");
    expect(escapeAnchorId("a b\nc\u2028d\u2029e\u0000f\u200bg\ufeffh"))
      .toBe("a%20b%0Ac%E2%80%A8d%E2%80%A9e%00f%E2%80%8Bg%EF%BB%BFh");
    expect(escapeAnchorId("\ud800x\udc00")).toBe("%uD800x%uDC00");
  });

  it.each([
    ["plain", "plain", ""],
    ["docs delimiters", "p.1#h2.x", ".#"],
    ["slides delimiters", "slide#3,block,7", "#,"],
    ["percent", "100%", ""],
    ["whitespace", " a\tb\nc\r\u2028\u2029 ", ""],
    ["a lone high surrogate", "a\ud83d", ""],
    ["a lone low surrogate", "\ude00b", ""],
    ["a low then a high surrogate", "\ude00\ud83d", ""],
    ["emoji with a joiner", "👩‍👩‍👧 😀", ""],
    ["escapes written literally", "%u0041%41", ""],
    ["invisible formatting", "\u200e\u202e\u2066\ufeff", ""],
  ])("round-trips %s, through a URL too", (_name, id, delimiters) => {
    const at = escapeAnchorId(id, delimiters);
    for (const delimiter of delimiters) expect(at).not.toContain(delimiter);
    expect(at.isWellFormed()).toBe(true);
    expect(unescapeAnchorId(at)).toBe(id);
    expect(unescapeAnchorId(viaUrl(at)!)).toBe(id);
  });

  it.each(["%ZZ", "%uZZZZ", "abc%", "%E0%A4%A", "%u12", "%ED%A0%80"])(
    "is null for the malformed escape %s",
    raw => {
      expect(unescapeAnchorId(raw)).toBeNull();
    },
  );
});

describe("createFocusReporter", () => {
  let reported: (GadgetFocus | null)[];
  let disposed: number;
  let host: GadgetHost;
  let current: FocusSpot | null | undefined | false;

  beforeEach(() => {
    vi.useFakeTimers();
    reported = [];
    disposed = 0;
    current = { anchor: "cell:A1", label: "A1" };
    host = {
      reportFocus(focus) {
        reported.push(focus);
        // As a call through an RPC stub does, hand back something to dispose.
        return { [Symbol.dispose]: () => void disposed++ };
      },
      onNavigate: async () => {},
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports a changed spot once, and disposes what the host returns", () => {
    const reporter = createFocusReporter(host, () => current);
    reporter.report();
    reporter.report();
    expect(reported).toEqual([{ anchor: "cell:A1", label: "A1" }]);
    expect(disposed).toBe(1);

    current = { anchor: "cell:A1", label: " A1\u200e " };
    reporter.report();
    expect(reported).toHaveLength(1);

    current = { anchor: "cell:B2", label: "B2" };
    reporter.report();
    current = null;
    reporter.report();
    expect(reported).toEqual([
      { anchor: "cell:A1", label: "A1" },
      { anchor: "cell:B2", label: "B2" },
      null,
    ]);
    expect(disposed).toBe(3);
  });

  it("starts from no focus, so nothing is reported until there is a spot", () => {
    current = undefined;
    const reporter = createFocusReporter(host, () => current);
    reporter.report();
    expect(reported).toEqual([]);
  });

  it("passes a context's leading tab and newline through to the host", () => {
    current = { anchor: "range:A1:B2", label: "A1:B2", context: "\t\nNorth\t6" };
    createFocusReporter(host, () => current).report();
    expect(reported).toEqual([{ anchor: "range:A1:B2", label: "A1:B2", context: "\t\nNorth\t6" }]);
  });

  it("leaves the last report standing while spot() returns false", () => {
    const reporter = createFocusReporter(host, () => current);
    reporter.report();
    current = false;
    reporter.report();
    expect(reported).toEqual([{ anchor: "cell:A1", label: "A1" }]);

    current = { anchor: "cell:A1", label: "A1" };
    reporter.report();
    expect(reported).toHaveLength(1);
  });

  it("sends an unchanged spot, or the first null, when forced", () => {
    const reporter = createFocusReporter(host, () => current);
    reporter.report();
    reporter.report(true);
    expect(reported).toEqual([
      { anchor: "cell:A1", label: "A1" },
      { anchor: "cell:A1", label: "A1" },
    ]);
    expect(disposed).toBe(2);

    current = null;
    const cold = createFocusReporter(host, () => current);
    cold.report();
    expect(reported).toHaveLength(2);
    cold.report(true);
    expect(reported).toEqual([
      { anchor: "cell:A1", label: "A1" },
      { anchor: "cell:A1", label: "A1" },
      null,
    ]);
  });

  it("still holds the last report when forced while spot() returns false", () => {
    const reporter = createFocusReporter(host, () => current);
    reporter.report();
    current = false;
    reporter.report(true);
    expect(reported).toEqual([{ anchor: "cell:A1", label: "A1" }]);
  });

  it("debounces schedule(), restarting the wait on each call", () => {
    const spot = vi.fn(() => current);
    const reporter = createFocusReporter(host, spot, { defaultDelayMs: 100 });
    reporter.schedule();
    vi.advanceTimersByTime(60);
    reporter.schedule();
    vi.advanceTimersByTime(60);
    expect(spot).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40);
    expect(spot).toHaveBeenCalledOnce();
    expect(reported).toHaveLength(1);

    current = { anchor: "cell:B2", label: "B2" };
    reporter.schedule(10);
    vi.advanceTimersByTime(10);
    expect(reported).toHaveLength(2);
  });

  it("drops a scheduled report on cancel(), and sends it at once on report()", () => {
    const spot = vi.fn(() => current);
    const reporter = createFocusReporter(host, spot);
    reporter.schedule();
    reporter.cancel();
    vi.runAllTimers();
    expect(spot).not.toHaveBeenCalled();

    reporter.schedule();
    reporter.report();
    expect(reported).toHaveLength(1);
    vi.runAllTimers();
    expect(spot).toHaveBeenCalledOnce();
  });

  it.each([null, undefined])("reads no spot and sets no timer with host %s", missing => {
    const spot = vi.fn(() => current);
    const reporter = createFocusReporter(missing, spot);
    reporter.report();
    reporter.report(true);
    reporter.schedule();
    expect(vi.getTimerCount()).toBe(0);
    reporter.cancel();
    expect(spot).not.toHaveBeenCalled();
  });

  it("retries a report the host threw on", () => {
    let fail = true;
    const flaky: GadgetHost = {
      reportFocus(focus) {
        if (fail) throw new Error("frame gone");
        reported.push(focus);
      },
      onNavigate: async () => {},
    };
    const reporter = createFocusReporter(flaky, () => current);
    expect(() => reporter.report()).toThrow("frame gone");
    fail = false;
    reporter.report();
    expect(reported).toEqual([{ anchor: "cell:A1", label: "A1" }]);
  });

  it("disposes nothing when the host returns nothing", () => {
    const plain: GadgetHost = {
      reportFocus: focus => void reported.push(focus),
      onNavigate: async () => {},
    };
    createFocusReporter(plain, () => current).report();
    expect(reported).toEqual([{ anchor: "cell:A1", label: "A1" }]);
    expect(disposed).toBe(0);
  });

  it("re-sends an unchanged spot after forget()", () => {
    const reporter = createFocusReporter(host, () => current);
    reporter.report();
    expect(reported).toHaveLength(1);
    reporter.report();
    expect(reported).toHaveLength(1);
    reporter.forget();
    reporter.schedule(10);
    vi.advanceTimersByTime(10);
    expect(reported).toHaveLength(2);
    expect(reported[1]).toEqual(reported[0]);
  });
});
