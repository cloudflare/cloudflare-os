// @vitest-environment node
// Anchors, labels and context for the Workshop's focus chip (lib/focus.ts), and how a selection
// follows its cells by line id.
import { describe, expect, it } from "vitest";
import { normalizeFocus } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type Area, type FocusSheet, cellsAnchor, cellsFocus, chartFocus, holdSelection, parseAnchor, placeSelection, rangeContext, resolveTarget } from "../files/lib/focus.ts";
import { SheetOrder } from "../files/lib/lines.ts";
import type { Chart } from "../files/lib/protocol.ts";

const NEW = 2 ** 32;
const at = (r1: number, c1: number, r2 = r1, c2 = c1): Area => ({ r1, c1, r2, c2 });
function chart(rest: Partial<Chart> = {}): Chart {
  return { id: "chart_1", type: "line", range: "A1:B4", title: "", xAxisTitle: "", yAxisTitle: "", legend: true, firstRowHeaders: true, firstColLabels: true, smooth: false, x: 0, y: 0, width: 520, height: 320, ...rest };
}
/** A sheet of `cells` (A1 ref -> [value, shown]) in identity order. */
function sheetOf(cells: Record<string, [string, string]>, rows = 100, cols = 26, order = SheetOrder.from(null, rows, cols)): FocusSheet {
  const byPos = new Map(Object.entries(cells).map(([ref, [value, shown]]) => {
    const m = /^([A-Z]+)(\d+)$/.exec(ref)!;
    return [`${Number(m[2]) - 1}:${m[1].charCodeAt(0) - 65}`, { value, shown }];
  }));
  return {
    id: "s1", name: "Sheet1", order,
    cell: (r, c) => byPos.get(`${r}:${c}`) ?? null,
    filled: () => [...byPos.keys()].map((key) => { const [r, c] = key.split(":").map(Number); return { r, c }; }),
  };
}

describe("parseAnchor", () => {
  it("reads a sheet, a chart, a cell, a range and several ranges", () => {
    expect(parseAnchor("s_ab12")).toEqual({ sheetId: "s_ab12" });
    expect(parseAnchor("s1#chart:chart_x9")).toEqual({ sheetId: "s1", chartId: "chart_x9" });
    expect(parseAnchor("s1!r6c1")).toEqual({ sheetId: "s1", ranges: [{ by: "ids", r1: 6, c1: 1, r2: 6, c2: 1 }] });
    expect(parseAnchor(`s1!r0c0:r${NEW}c2,r5c0`)).toEqual({ sheetId: "s1", ranges: [{ by: "ids", r1: 0, c1: 0, r2: NEW, c2: 2 }, { by: "ids", r1: 5, c1: 0, r2: 5, c2: 0 }] });
  });

  it("reads back any chart id through a link's query string", () => {
    const ids = ["imported\nchart\r1\u2028\u2029", "a".repeat(79) + "\uD83D", "\uDC00 50% #2 &+=😀\u200d", "%u0041%41"];
    for (const id of ids) {
      const { anchor } = chartFocus("s1", "Sheet1", chart({ id }));
      expect(anchor).toMatch(/^s1#chart:\S+$/);
      const query = new URLSearchParams({ at: anchor }).toString();
      expect(parseAnchor(new URLSearchParams(query).get("at")!), JSON.stringify(id)).toEqual({ sheetId: "s1", chartId: id });
    }
  });

  it("names the sheet instead when an escaped chart id makes too long an anchor", () => {
    expect(chartFocus("s".repeat(64), "Sheet1", chart({ id: "\n".repeat(80) })).anchor).toBe("s".repeat(64));
  });

  it("takes A1 a person wrote, either way round", () => {
    expect(parseAnchor("s1!B7")).toEqual({ sheetId: "s1", ranges: [{ by: "a1", r1: 6, c1: 1, r2: 6, c2: 1 }] });
    expect(parseAnchor("s1!$D$9:b7")).toEqual({ sheetId: "s1", ranges: [{ by: "a1", r1: 6, c1: 1, r2: 8, c2: 3 }] });
  });

  it("refuses anything else", () => {
    for (const anchor of ["", "s1!", "s1!A0", "s1!R1C1", "s1!r1c1:", "s1!A1,", "s1#chart:", "s1#chart:%ZZ", "s1#chart:%uZZZZ", "s1#chart:a%", "s1#chart:%E2%80", `s1#chart:${"a".repeat(81)}`, "s 1", "s1!<img>", "s1!r99999999999999999c0", "x".repeat(65), `s1!${"r1c1,".repeat(60)}r1c1`]) {
      expect(parseAnchor(anchor), anchor).toBeNull();
    }
  });
});

describe("resolveTarget", () => {
  it("finds cells by their line ids wherever the lines went", () => {
    const order = SheetOrder.from(null, 10, 5);
    order.rows.apply({ kind: "insert", sheetId: "s1", axis: "rows", ids: [NEW], before: 0 });
    expect(resolveTarget(parseAnchor("s1!r6c1:r2c3")!, {}, order)).toEqual({ areas: [at(3, 1, 7, 3)] });
  });

  it("is null when a line, the sheet or the chart is gone, or A1 runs off the sheet", () => {
    const order = SheetOrder.from(null, 10, 5);
    order.rows.apply({ kind: "delete", sheetId: "s1", axis: "rows", ids: [2] });
    expect(resolveTarget(parseAnchor("s1!r2c0")!, {}, order)).toBeNull();
    expect(resolveTarget(parseAnchor("s1!r0c0:r99c0")!, {}, order)).toBeNull();
    expect(resolveTarget(parseAnchor("s1!A1")!, undefined, undefined)).toBeNull();
    expect(resolveTarget(parseAnchor("s1!F1")!, {}, order)).toBeNull();
    expect(resolveTarget(parseAnchor("s1!E9")!, {}, order)).toEqual({ areas: [at(8, 4)] });
    expect(resolveTarget(parseAnchor("s1#chart:gone")!, { charts: [chart()] }, order)).toBeNull();
    expect(resolveTarget(parseAnchor("s1#chart:chart_1")!, { charts: [chart()] }, order)).toEqual({ chartId: "chart_1" });
    expect(resolveTarget(parseAnchor("s1")!, {}, order)).toEqual({});
  });
});

describe("cellsAnchor", () => {
  it("names cells by line id, the range being selected first", () => {
    const order = SheetOrder.from(null, 10, 5);
    order.cols.apply({ kind: "move", sheetId: "s1", axis: "cols", ids: [4], before: 0 });
    expect(cellsAnchor("s1", order, [at(0, 0)])).toBe("s1!r0c4");
    expect(cellsAnchor("s1", order, [at(0, 0, 2, 2), at(5, 1)])).toBe("s1!r0c4:r2c1,r5c0");
    expect(cellsAnchor("s1", order, [at(20, 0)])).toBeNull();
  });

  it("keeps the ranges that fit an anchor, and always the first", () => {
    const order = SheetOrder.from(null, 100, 26);
    const ranges = Array.from({ length: 40 }, (_, i) => at(i, 0, i, 25));
    const anchor = cellsAnchor("s1", order, ranges)!;
    expect(anchor.length).toBeLessThanOrEqual(256);
    expect(anchor.startsWith("s1!r0c0:r0c25,r1c0:r1c25,")).toBe(true);
    expect(parseAnchor(anchor)!.ranges!.length).toBeGreaterThan(5);
  });
});

describe("cellsFocus", () => {
  it("labels a cell in A1 and gives a formula with what it shows", () => {
    const sheet = sheetOf({ B7: ["=SUM(B1:B6)", "1,200"], C1: ["12", "$12.00"], D1: ["=A1", ""] });
    expect(cellsFocus(sheet, [at(6, 1)])).toEqual({ anchor: "s1!r6c1", label: "Sheet1 › B7", context: "=SUM(B1:B6) → 1,200" });
    expect(cellsFocus(sheet, [at(0, 2)])!.context).toBe("$12.00");
    expect(cellsFocus(sheet, [at(0, 3)])!.context).toBe("=A1");
    expect(cellsFocus(sheet, [at(0, 0)])!.context).toBeUndefined();
  });

  it("keeps the A1 reference whole when the sheet's name is long", () => {
    const sheet = { ...sheetOf({}), name: "Quarterly revenue ".repeat(10) };
    expect(cellsFocus(sheet, [at(6, 1)])!.label).toMatch(/… › B7$/);
  });

  it("reads a range as tab-separated rows, line breaks inside cells flattened", () => {
    const sheet = sheetOf({ A1: ["Region", "Region"], B1: ["Q1", "Q1"], A2: ["North\nwest", "North\nwest"], B2: ["=1+1", "2"] });
    expect(cellsFocus(sheet, [at(0, 0, 1, 1)])).toEqual({ anchor: "s1!r0c0:r1c1", label: "Sheet1 › A1:B2", context: "Region\tQ1\nNorth west\t2" });
    expect(cellsFocus(sheet, [at(5, 5, 6, 6)])!.context).toBe("");
  });

  it("reads past cells that show only blanks or invisible marks, keeping each row in place", () => {
    const context = (a1: string) => normalizeFocus(cellsFocus(sheetOf({ A1: [a1, a1], A2: ["Total", "Total"] }), [at(0, 0, 1, 0)]))?.context;
    expect(context(" ".repeat(2100))).toBe("\nTotal");
    expect(context("\u200e".repeat(2100))).toBe("\nTotal");
    expect(context(" ".repeat(2100) + "42")).toBe("42\nTotal");
    expect(normalizeFocus(cellsFocus(sheetOf({ A1: ["   ", "   "], A2: ["\u200e", "\u200e"] }), [at(0, 0, 1, 0)]))?.context).toBeUndefined();
  });

  it("keeps the spaces that tell one value from another, unless they would push the rest out", () => {
    const sheet = sheetOf({ A1: ["SKU", "SKU"], B1: ['=" AX42"', " AX42"], C1: ["AX42", "AX42"] });
    expect(normalizeFocus(cellsFocus(sheet, [at(0, 0, 0, 2)]))?.context).toBe("SKU\t AX42\tAX42");
    const padded = " ".repeat(1000) + "42";
    expect(normalizeFocus(cellsFocus(sheetOf({ A1: [padded, padded], A2: [padded, padded], A3: ["Total", "Total"] }), [at(0, 0, 2, 0)]))?.context).toBe("42\n42\nTotal");
    // Spaces kept up to exactly the limit, as shown, then all trimmed.
    const edge = (pad: number) => rangeContext(at(0, 0, 0, 1), (_, c) => (c ? "y" : " ".repeat(pad) + "x"), () => []);
    expect(edge(1997)).toBe(" ".repeat(1997) + "x\ty");
    expect(edge(1998)).toBe("x\ty");
  });

  it("counts the further ranges of a multi-range selection", () => {
    expect(cellsFocus(sheetOf({}), [at(2, 2), at(0, 0), at(5, 0, 6, 1)])!.label).toBe("Sheet1 › C3 (+2 more)");
  });

  it("leaves out the rows a filter hides, saying where the values shown are", () => {
    const sheet = { ...sheetOf({ A2: ["keep", "keep"], A3: ["hide", "hide"], A4: ["keep", "keep"] }), rowVisible: (r: number) => r !== 2 };
    expect(cellsFocus(sheet, [at(1, 0, 3, 0)])).toEqual({ anchor: "s1!r1c0:r3c0", label: "Sheet1 › A2:A4", context: "A2: keep\nA4: keep" });
    expect(cellsFocus(sheet, [at(2, 0)])).toEqual({ anchor: "s1!r2c0", label: "Sheet1 › A3", context: undefined });
    expect(cellsFocus(sheet, [at(2, 0, 2, 1)])!.context).toBe("");
  });

  it("keeps a small range's rows in place around those a filter hides", () => {
    const cells: Record<string, [string, string]> = { A2: ["Item", "Item"], B2: ["10", "10"], A3: ["x", "x"], B3: ["20", "20"], A4: ["Total", "Total"], B4: ["30", "30"] };
    let filledReads = 0;
    const sheet = sheetOf(cells);
    const hiding = (row: number): FocusSheet => ({ ...sheet, filled: () => { filledReads++; return sheet.filled(); }, rowVisible: (r) => r !== row });
    expect(cellsFocus(hiding(2), [at(1, 1, 3, 1)])!.context).toBe("B2: 10\nB4: 30");
    expect(cellsFocus(hiding(2), [at(1, 0, 3, 1)])!.context).toBe("A2: Item\tB2: 10\nA4: Total\tB4: 30");
    expect(cellsFocus(hiding(1), [at(1, 1, 3, 1)])!.context).toBe("B3: 20\nB4: 30");
    expect(cellsFocus(hiding(3), [at(1, 1, 3, 1)])!.context).toBe("B2: 10\nB3: 20");
    // No row of the range hidden: plain rows, as without a filter.
    expect(cellsFocus(hiding(9), [at(1, 1, 3, 1)])!.context).toBe("10\n20\n30");
    expect(filledReads).toBe(0);
    const marks = { ...sheetOf({ A2: ["\u200e".repeat(2000), "\u200e".repeat(2000)], B2: ["42", "42"] }), rowVisible: (r: number) => r !== 2 };
    expect(normalizeFocus(cellsFocus(marks, [at(1, 0, 2, 1)]))?.context).toBe("B2: 42");
  });

  it("says where each value of a big range is, as its label names the whole range", () => {
    const context = (cells: Record<string, [string, string]>) => normalizeFocus(cellsFocus(sheetOf(cells), [at(0, 0, 99, 2)]))?.context;
    expect(context({ C61: ["42", "42"] })).toBe("C61: 42");
    expect(context({ A1: ["42", "42"] })).toBe("A1: 42");
    expect(context({ A1: ["Item", "Item"], C1: ["Total", "Total"], A2: ["North", "North"], C2: ["6", "6"], B2: ["=\"\"", ""] })).toBe("A1: Item\tC1: Total\nA2: North\tC2: 6");
    const blanks: Record<string, [string, string]> = { C100: ["Total", "Total"] };
    for (let r = 1; r <= 99; r++) for (const col of "ABC") blanks[col + r] = ['=" "', " "];
    expect(context(blanks)).toBe("C100: Total");
    expect(context({ A1: ['=REPT(" ", 2048) & "42"', " ".repeat(2048) + "42"] })).toBe("A1: 42");
  });
});

describe("rangeContext", () => {
  it("reads a whole column through its filled cells only, in row order", () => {
    const cells: Record<string, [string, string]> = { A3: ["c", "c"], A1: ["a", "a"], A2: ["b", "b"], B1: ["out", "out"] };
    const sheet = sheetOf(cells, 50000);
    let reads = 0;
    const context = rangeContext(at(0, 0, 49999, 0), (r, c) => { reads++; return sheet.cell(r, c)?.shown ?? ""; }, sheet.filled);
    expect(context).toBe("A1: a\nA2: b\nA3: c");
    expect(reads).toBe(3);
  });

  it("stops at the length a focus context can have", () => {
    const cells: Record<string, [string, string]> = {};
    for (let r = 1; r <= 5000; r++) cells["A" + r] = ["value " + r, "value " + r];
    const sheet = sheetOf(cells, 50000);
    const context = rangeContext(at(0, 0, 49999, 25), (r, c) => sheet.cell(r, c)?.shown ?? "", sheet.filled);
    expect(context.startsWith("A1: value 1\nA2: value 2\n")).toBe(true);
    expect(context.length).toBeLessThan(2100);
  });

  it("stops within a row as wide as the sheet, reading no further than it writes", () => {
    let reads = 0;
    const row = Array.from({ length: 10000 }, (_, c) => ({ r: 0, c }));
    const context = rangeContext(at(0, 0, 0, 9999), () => { reads++; return "value"; }, () => row);
    expect(context.startsWith("A1: value\tB1: value\t")).toBe(true);
    expect(context).not.toContain("\n");
    expect(context.length).toBeLessThan(2100);
    expect(reads).toBeLessThan(300);
  });

  it("leaves the rows a filter hides out of a big range", () => {
    const sheet = sheetOf({ A1: ["keep", "keep"], A2: ["hidden", "hidden"], D2: ["secret", "secret"], A3: ["also", "also"] });
    expect(rangeContext(at(0, 0, 99, 25), (r, c) => sheet.cell(r, c)?.shown ?? "", sheet.filled, (r) => r !== 1)).toBe("A1: keep\nA3: also");
    expect(rangeContext(at(0, 0, 99, 25), (r, c) => sheet.cell(r, c)?.shown ?? "", sheet.filled, () => false)).toBe("");
    expect(rangeContext(at(0, 0, 99, 25), () => "", sheet.filled)).toBe("");
  });
});

describe("chartFocus", () => {
  it("names a chart by its title, or its range", () => {
    expect(chartFocus("s1", "Sheet1", chart({ title: "Revenue", yAxisTitle: "USD" }))).toEqual({
      anchor: "s1#chart:chart_1", label: "Sheet1 › Chart: “Revenue”", context: "Chart (line): A1:B4\nTitle: Revenue\nVertical axis: USD",
    });
    expect(chartFocus("s1", "Sheet1", chart()).label).toBe("Sheet1 › Chart (A1:B4)");
  });

  it("leaves out a pie's axis titles, kept from when it was another type", () => {
    const axes = { xAxisTitle: "Month", yAxisTitle: "USD" };
    expect(chartFocus("s1", "Sheet1", chart({ ...axes, type: "pie" })).context).toBe("Chart (pie): A1:B4");
    for (const type of ["line", "area", "stackedBar"] as const) {
      expect(chartFocus("s1", "Sheet1", chart({ ...axes, type })).context).toBe(`Chart (${type}): A1:B4\nHorizontal axis: Month\nVertical axis: USD`);
    }
  });

  it("says a chart plots nothing, with no axes, when nothing is drawn", () => {
    const axes = { xAxisTitle: "Month", yAxisTitle: "USD" };
    expect(chartFocus("s1", "Sheet1", chart({ ...axes, title: "Revenue" }), false).context).toBe("Chart (line): A1:B4\nTitle: Revenue\nNo data plotted");
    expect(chartFocus("s1", "Sheet1", chart({ ...axes, range: "" }), false).context).toBe("Chart (line): no data range\nNo data plotted");
  });
});

describe("holdSelection / placeSelection", () => {
  it("keeps a selection on its cells through inserts, moves and deletes", () => {
    const before = SheetOrder.from(null, 10, 5);
    const held = holdSelection(before, { r: 6, c: 1 }, { r: 2, c: 3 }, [at(8, 0)])!;
    const after = before.clone();
    after.rows.apply({ kind: "insert", sheetId: "s1", axis: "rows", ids: [NEW], before: 0 });
    after.cols.apply({ kind: "move", sheetId: "s1", axis: "cols", ids: [3], before: 0 });
    expect(placeSelection(after, held)).toEqual({ anchor: { r: 7, c: 2 }, focus: { r: 3, c: 0 }, extra: [at(9, 1)] });
    // A deleted end walks inward; a deleted single cell goes to the line that took its place.
    after.rows.apply({ kind: "delete", sheetId: "s1", axis: "rows", ids: [6, 8] });
    expect(placeSelection(after, held)).toEqual({ anchor: { r: 6, c: 2 }, focus: { r: 3, c: 0 }, extra: [at(8, 1)] });
  });

  it("preserves and clamps selection by position when a sheet is renumbered (regenerated)", () => {
    const before = SheetOrder.from(null, 10, 5);
    before.rows.apply({ kind: "insert", sheetId: "s1", axis: "rows", ids: [NEW], before: 2 });
    // Selected on the inserted row (index 2, id NEW) and an extra range at row 8.
    const held = holdSelection(before, { r: 2, c: 1 }, { r: 2, c: 1 }, [at(8, 0)])!;
    // Regeneration resets to fresh identity order (fewer rows: 5), where id NEW never existed.
    const regenerated = SheetOrder.from(null, 5, 5);
    expect(placeSelection(regenerated, held)).toEqual({
      anchor: { r: 2, c: 1 }, focus: { r: 2, c: 1 }, extra: [at(4, 0)],
    });
  });
});
