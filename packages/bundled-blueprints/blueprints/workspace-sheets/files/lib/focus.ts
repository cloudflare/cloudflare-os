// ---------------------------------------------------------------------------
// Where the user is in the workbook, as the Workshop's focus chip names it (see the `ui` library's
// `createFocusReporter`): an anchor in line ids (lib/lines.ts), so it leads back to the same cells
// however rows and columns are inserted, deleted or moved meanwhile; a label in A1, for people;
// and what is there, as text for the agent. Also how a selection follows its cells through such a
// change, which is the same naming by line ids. Pure: the grid passes in its lines and its cells.
//
// Anchors:
//   <sheetId>                          the sheet
//   <sheetId>#chart:<chartId>          a chart on it (its id escaped: escapeAnchorId)
//   <sheetId>!r<rowId>c<colId>         a cell, by its row's and column's ids
//   <sheetId>!r<id>c<id>:r<id>c<id>    a range, by its corners
//   ...,r<id>c<id>:r<id>c<id>          further ranges of a multi-range selection
// A1 (`<sheetId>!B7`, `<sheetId>!B7:D9`) is accepted in place of ids, for an anchor a person wrote.
// ---------------------------------------------------------------------------
import { type FocusSpot, MAX_FOCUS_ANCHOR_LENGTH, MAX_FOCUS_CONTEXT_LENGTH, escapeAnchorId, joinLabel, quote, seen, unescapeAnchorId } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { parseRef, rcToRef } from "./formula.ts";
import type { LineOrder, SheetOrder } from "./lines.ts";
import type { Chart } from "./protocol.ts";

/** A zero-based cell position. */
export interface RC { r: number; c: number }
/** A zero-based, inclusive rectangle of cells (r1 <= r2, c1 <= c2). */
export interface Area { r1: number; c1: number; r2: number; c2: number }

/** A range an anchor names: by its corners' line ids, or (written by a person) by A1 position. */
export type TargetRange = Area & { by: "ids" | "a1" };
/** What an anchor leads to: a sheet, a chart on it, or cells on it (the first range the one being selected). */
export interface FocusTarget { sheetId: string; chartId?: string; ranges?: TargetRange[] }
/** Where a target is on its sheet now: its chart, its cells as positions, or (neither) the sheet itself. */
export interface PlacedTarget { chartId?: string; areas?: Area[] }

// Sheet ids as the server accepts them (SHEET_ID in server.ts). A chart id is anything up to 80
// UTF-16 units, escaped (escapeAnchorId) so that nothing in it is white space, hence `\S+`.
const ANCHOR = /^([A-Za-z0-9_-]{1,64})(?:#chart:(\S+)|!(.+))?$/;
const ID_RANGE = /^r(\d{1,16})c(\d{1,16})(?::r(\d{1,16})c(\d{1,16}))?$/;
const A1_REF = "\\$?[A-Za-z]{1,3}\\$?\\d{1,7}";
const A1_RANGE = new RegExp(`^(${A1_REF})(?::(${A1_REF}))?$`);

/**
 * What an anchor names, or null when it isn't one. An anchor may come from anywhere (a pasted
 * link, a chip from before the sheet changed), so this checks its form only; resolveTarget says
 * whether what it names is still there.
 */
export function parseAnchor(anchor: string): FocusTarget | null {
  const m = anchor.length <= MAX_FOCUS_ANCHOR_LENGTH ? ANCHOR.exec(anchor) : null;
  if (!m) return null;
  const [, sheetId, chartId, cells] = m;
  if (chartId !== undefined) {
    const id = unescapeAnchorId(chartId);
    return id && id.length <= 80 ? { sheetId, chartId: id } : null;
  }
  if (cells === undefined) return { sheetId };
  const ranges: TargetRange[] = [];
  for (const part of cells.split(",")) {
    const range = parseRange(part);
    if (!range) return null;
    ranges.push(range);
  }
  return { sheetId, ranges };
}

function parseRange(text: string): TargetRange | null {
  const ids = ID_RANGE.exec(text);
  if (ids) {
    const [r1, c1, r2 = r1, c2 = c1] = ids.slice(1).filter((id) => id !== undefined).map(Number);
    return [r1, c1, r2, c2].every(Number.isSafeInteger) ? { by: "ids", r1, c1, r2, c2 } : null;
  }
  const a1 = A1_RANGE.exec(text);
  const a = a1 && parseRef(a1[1]), b = a1 && (a1[2] ? parseRef(a1[2]) : a);
  if (!a || !b || a.r < 0 || b.r < 0) return null;
  return { by: "a1", r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c) };
}

/**
 * Where `target` is now on its sheet (`sheet` and `order` are that sheet's, absent when it was
 * deleted), or null when it no longer resolves: the sheet or chart is gone, a range's corner is
 * on a deleted line, or an A1 range runs past the sheet's edge.
 */
export function resolveTarget(target: FocusTarget, sheet: { charts?: Chart[] } | undefined, order: SheetOrder | undefined): PlacedTarget | null {
  if (!sheet || !order) return null;
  const { chartId, ranges } = target;
  if (chartId !== undefined) return (sheet.charts || []).some((chart) => chart.id === chartId) ? { chartId } : null;
  if (!ranges) return {};
  const areas: Area[] = [];
  for (const range of ranges) {
    const area = range.by === "ids" ? areaAt(order, range) : range.r2 < order.rows.size && range.c2 < order.cols.size ? range : null;
    if (!area) return null;
    areas.push({ r1: area.r1, c1: area.c1, r2: area.r2, c2: area.c2 });
  }
  return { areas };
}

// ── Line ids ────────────────────────────────────────────────────────────────
// Below, an Area or RC whose fields are line ids rather than positions says so.

/** The line ids at an area's corners (in the corners' order, not sorted), or null past the sheet's edge. */
function areaIds(order: SheetOrder, area: Area): Area | null {
  const r1 = order.rows.idAt(area.r1), c1 = order.cols.idAt(area.c1), r2 = order.rows.idAt(area.r2), c2 = order.cols.idAt(area.c2);
  return r1 === undefined || c1 === undefined || r2 === undefined || c2 === undefined ? null : { r1, c1, r2, c2 };
}

/** Where the area with these corner ids is now, or null when a corner's line is deleted. */
function areaAt(order: SheetOrder, ids: Area): Area | null {
  const r1 = order.rows.indexOf(ids.r1), c1 = order.cols.indexOf(ids.c1), r2 = order.rows.indexOf(ids.r2), c2 = order.cols.indexOf(ids.c2);
  if (r1 < 0 || c1 < 0 || r2 < 0 || c2 < 0) return null;
  return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
}

/**
 * Where lines `a` and `b` are now, each as its own end of the span between them: a deleted end
 * walks inward to the nearest live line between them (as a range does, see LineOrder.span), and
 * with none left between them both are the live line that took `a`'s place. When either id is
 * absent from the order entirely (neither live nor tombstoned, e.g. a regenerated pivot sheet),
 * preserves and clamps the fallback positions instead of jumping to line 0.
 */
function followEnds(line: LineOrder, a: number, b: number, fallbackA?: number, fallbackB?: number): [number, number] {
  const max = Math.max(0, line.size - 1);
  if ((!line.has(a) || !line.has(b)) && fallbackA !== undefined && fallbackB !== undefined) {
    return [Math.max(0, Math.min(max, fallbackA)), Math.max(0, Math.min(max, fallbackB))];
  }
  const span = line.span(a, b);
  if (span) return line.before(b, a) ? [span[1], span[0]] : span;
  const at = Math.max(0, Math.min(max, line.liveFrom(a) ?? 0));
  return [at, at];
}

/** A selection by line ids (its RC and Area fields hold ids), held across a change of lines. */
export interface HeldSelection {
  anchor: RC;
  focus: RC;
  extra: Area[];
  /** Original positions, clamped if the sheet is renumbered and old line ids disappear. */
  fallback?: { anchor: RC; focus: RC; extra: Area[] };
}

/** The selection's cells by line ids, or null when it isn't on the sheet these lines are. */
export function holdSelection(order: SheetOrder | undefined, anchor: RC, focus: RC, extra: Area[]): HeldSelection | null {
  const primary = order && areaIds(order, { r1: anchor.r, c1: anchor.c, r2: focus.r, c2: focus.c });
  if (!primary) return null;
  const kept: Area[] = [], fallbackExtra: Area[] = [];
  for (const area of extra) {
    const ids = areaIds(order, area);
    if (ids) { kept.push(ids); fallbackExtra.push({ ...area }); }
  }
  return {
    anchor: { r: primary.r1, c: primary.c1 },
    focus: { r: primary.r2, c: primary.c2 },
    extra: kept,
    fallback: { anchor: { ...anchor }, focus: { ...focus }, extra: fallbackExtra },
  };
}

/** Where a held selection's cells are now: on their lines wherever those went, a deleted line's next. */
export function placeSelection(order: SheetOrder, held: HeldSelection): { anchor: RC; focus: RC; extra: Area[] } {
  const fb = held.fallback;
  const [ar, fr] = followEnds(order.rows, held.anchor.r, held.focus.r, fb?.anchor.r, fb?.focus.r);
  const [ac, fc] = followEnds(order.cols, held.anchor.c, held.focus.c, fb?.anchor.c, fb?.focus.c);
  const extra = held.extra.map((ids, i) => {
    const prev = fb?.extra[i];
    const [r1, r2] = followEnds(order.rows, ids.r1, ids.r2, prev?.r1, prev?.r2);
    const [c1, c2] = followEnds(order.cols, ids.c1, ids.c2, prev?.c1, prev?.c2);
    return { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
  });
  return { anchor: { r: ar, c: ac }, focus: { r: fr, c: fc }, extra };
}

// ── Focus ───────────────────────────────────────────────────────────────────

const idCell = (row: number, col: number) => `r${row}c${col}`;

/**
 * The anchor of selected cells: the first range always, then as many more as fit an anchor. Null
 * when the first range is past the sheet's edge.
 */
export function cellsAnchor(sheetId: string, order: SheetOrder, ranges: Area[]): string | null {
  let anchor = "";
  for (const area of ranges) {
    const ids = areaIds(order, area);
    if (!ids) { if (anchor) continue; return null; }
    const part = ids.r1 === ids.r2 && ids.c1 === ids.c2 ? idCell(ids.r1, ids.c1) : `${idCell(ids.r1, ids.c1)}:${idCell(ids.r2, ids.c2)}`;
    const next = anchor ? `${anchor},${part}` : `${sheetId}!${part}`;
    if (next.length > MAX_FOCUS_ANCHOR_LENGTH) break;
    anchor = next;
  }
  return anchor || null;
}

/** A cell's text for the agent: a formula with what it shows (`=SUM(B2:B9) → 1,200`), any other value as it shows. */
export function cellContext(value: string, shown: string): string {
  if (!value.startsWith("=")) return shown || value;
  return shown && shown !== value ? `${value} → ${shown}` : value;
}

// A range up to this size is read cell by cell; a bigger one (a whole column, the whole sheet)
// only through its filled cells, so its cost follows what is in it rather than its size.
const WALK_ROWS = 50, WALK_COLS = 25;
const TSV_BREAKS = /[\t\r\n]+/g;

/**
 * A range as text for the agent, up to about the length a focus context can have; "" when
 * nothing in it shows. Each cell is read on one line, without invisible marks. A small range is
 * read whole, as tab-separated rows of what its cells show (blank cells kept, so columns line up;
 * a cell's spaces kept, as they tell `" AX42"` from `"AX42"`, unless they would push the rest
 * out). A big one, or a small one with rows `rowVisible` hides (a filter's, off screen and left
 * out), lists each cell that shows something as `B7: text`, trimmed, tab-separated within a row
 * and a row per line, so where a value is stays known; a big one is read through its filled
 * cells only.
 */
export function rangeContext(area: Area, shown: (r: number, c: number) => string, filled: () => Iterable<RC>, rowVisible?: (r: number) => boolean): string {
  if (area.r2 - area.r1 < WALK_ROWS && area.c2 - area.c1 < WALK_COLS) {
    const rows = Array.from({ length: area.r2 - area.r1 + 1 }, (_, i) => area.r1 + i);
    if (rowVisible && !rows.every(rowVisible)) return labelledContext(cellsIn(rows.filter(rowVisible), area), shown);
    // Each cell trimmed, and as shown until that would run past the limit.
    const trimmedRows: string[][] = [];
    let rawRows: string[][] | null = [], length = 0, rawLength = -1, any = false;
    for (const r of rows) {
      const trimmedCells: string[] = [], rawCells: string[] = [];
      for (let c = area.c1; c <= area.c2; c++) {
        const clean = seen(shown(r, c).replace(TSV_BREAKS, " ")), trimmed = clean.trim();
        if (trimmed) any = true;
        trimmedCells.push(trimmed);
        length += trimmed.length + 1;
        if (!rawRows) continue;
        const raw = trimmed ? clean : "";
        rawLength += raw.length + 1; // with the tab or line break before it
        if (rawLength > MAX_FOCUS_CONTEXT_LENGTH) rawRows = null;
        else rawCells.push(raw);
      }
      trimmedRows.push(trimmedCells);
      rawRows?.push(rawCells);
      if (length > MAX_FOCUS_CONTEXT_LENGTH) break;
    }
    return any ? (rawRows ?? trimmedRows).map((cells) => cells.join("\t")).join("\n") : "";
  }
  const inside: RC[] = [];
  for (const at of filled()) {
    const { r, c } = at;
    if (r >= area.r1 && r <= area.r2 && c >= area.c1 && c <= area.c2 && (!rowVisible || rowVisible(r))) inside.push(at);
  }
  return labelledContext(inside.sort((a, b) => a.r - b.r || a.c - b.c), shown);
}

/** Each of `rows`' cells across `area`'s columns, row by row. */
function* cellsIn(rows: number[], area: Area): Generator<RC> {
  for (const r of rows) for (let c = area.c1; c <= area.c2; c++) yield { r, c };
}

/** Cells in row-major order as `B7: text`, tab-separated within a row and a row per line, those showing nothing left out. */
function labelledContext(cells: Iterable<RC>, shown: (r: number, c: number) => string): string {
  let context = "", row = -1;
  for (const { r, c } of cells) {
    const text = seen(shown(r, c).replace(TSV_BREAKS, " ")).trim();
    if (!text) continue;
    context += `${context ? (r === row ? "\t" : "\n") : ""}${rcToRef(r, c)}: ${text}`;
    row = r;
    if (context.length > MAX_FOCUS_CONTEXT_LENGTH) break;
  }
  return context;
}

/** A sheet as the focus reads it: its id, name and lines, and how its cells read. */
export interface FocusSheet {
  id: string;
  name: string;
  order: SheetOrder;
  /** The cell at a position, as stored (a formula's text) and as shown; null when it holds nothing. */
  cell(r: number, c: number): { value: string; shown: string } | null;
  /** Every filled cell's position, in no particular order. */
  filled(): Iterable<RC>;
  /** Whether a row shows (a filter hides those it doesn't); absent when every row does. */
  rowVisible?: (r: number) => boolean;
}

/**
 * The focus on selected cells, `ranges[0]` the range being selected and the rest added to it:
 * labelled in A1 after the sheet's name, with a cell's value or a range's cells as context. Null
 * past the sheet's edge.
 */
export function cellsFocus(sheet: FocusSheet, ranges: Area[]): FocusSpot | null {
  const anchor = cellsAnchor(sheet.id, sheet.order, ranges);
  if (!anchor) return null;
  const [area] = ranges, more = ranges.length - 1;
  const single = area.r1 === area.r2 && area.c1 === area.c2;
  if (single && !more) {
    const cell = sheet.rowVisible && !sheet.rowVisible(area.r1) ? null : sheet.cell(area.r1, area.c1);
    return { anchor, label: joinLabel(sheet.name, rcToRef(area.r1, area.c1)), context: cell ? cellContext(cell.value, cell.shown) : undefined };
  }
  const ref = single ? rcToRef(area.r1, area.c1) : `${rcToRef(area.r1, area.c1)}:${rcToRef(area.r2, area.c2)}`;
  return {
    anchor,
    label: joinLabel(sheet.name, more ? `${ref} (+${more} more)` : ref),
    context: rangeContext(area, (r, c) => sheet.cell(r, c)?.shown ?? "", () => sheet.filled(), sheet.rowVisible),
  };
}

/**
 * The focus on a chart: its title (or range) after the sheet's name, and what it plots as context,
 * or that it plots nothing (`plotted` false: no range, or nothing in it to draw). Its anchor is the
 * sheet's when the chart's id, escaped, makes too long a one.
 */
export function chartFocus(sheetId: string, sheetName: string, chart: Chart, plotted = true): FocusSpot {
  const context = [`Chart (${chart.type}): ${chart.range || "no data range"}`];
  if (chart.title) context.push(`Title: ${chart.title}`);
  // Nothing plotted, the card asks for a data range: no axes are drawn. A pie has none either,
  // though it keeps the titles it had as another type.
  if (!plotted) context.push("No data plotted");
  else if (chart.type !== "pie") {
    if (chart.xAxisTitle) context.push(`Horizontal axis: ${chart.xAxisTitle}`);
    if (chart.yAxisTitle) context.push(`Vertical axis: ${chart.yAxisTitle}`);
  }
  const name = chart.title ? `Chart: ${quote(chart.title)}` : chart.range ? `Chart (${chart.range})` : "Chart";
  const anchor = `${sheetId}#chart:${escapeAnchorId(chart.id)}`;
  return { anchor: anchor.length <= MAX_FOCUS_ANCHOR_LENGTH ? anchor : sheetId, label: joinLabel(sheetName, name), context: context.join("\n") };
}
