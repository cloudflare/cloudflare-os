/**
 * What an agent passes `updateSpreadsheet()`, checked before anything is read: the checks that
 * need no spreadsheet. The session's `@validateRpc()` has checked every declared type and literal.
 */

import { checkEach, picked, refuse } from "./change-input";
import { isSheetColor, THEME_COLORS } from "./sheets-format";
import { REFUSED_FUNCTIONS, refusedFunction } from "./sheets-formula";
import { cellCount, cellName, columnNumber, isFormula, parseRange, type Rect } from "./sheets-model";
import type { SheetBorder, SheetColor, SheetNumberFormat } from "./sheets-read-types";
import type { SheetCellInput, SheetChange, SheetFormatChange } from "./sheets-types";

/** The most cells one change may address. */
const MAX_CHANGE_CELLS = 10_000;
/** The most cells one batch may address. */
const MAX_BATCH_CELLS = 20_000;
/** Google's limit on the characters in one cell. */
export const MAX_CELL_LENGTH = 50_000;
/** Google's limit on the characters in a sheet's title. */
export const MAX_TITLE_LENGTH = 100;
/** The most rows or columns one change may insert. */
const MAX_INSERTED_LINES = 1_000;
/** Google's limit on a sheet's columns: column ZZZ. */
export const MAX_COLUMNS = 18_278;
/** Google's limit on the cells of a spreadsheet, and so on a sheet's rows. */
export const MAX_SPREADSHEET_CELLS = 10_000_000;
/** The largest font size a change may set, in points. */
const MAX_FONT_SIZE = 400;
/** The longest number format pattern a change may set. */
const MAX_PATTERN_LENGTH = 200;
/** The most rows or columns one change may resize. */
const MAX_RESIZED_LINES = 10_000;
/** The largest height or width a change may give a row or column, in pixels. */
const MAX_LINE_SIZE = 10_000;

/** The changes that insert or delete rows or columns. */
export type LineOp = "insertRows" | "deleteRows" | "insertColumns" | "deleteColumns";

/** How a `mergeCells` change merges its range: whole, by row or by column. */
export type MergeType = "ALL" | "ROWS" | "COLUMNS";

/** The changes that resize rows or columns. */
export type ResizeOp = "resizeRows" | "resizeColumns";

/**
 * A change as checked: the title of the sheet it acts on, as given, a range's cells, and the first
 * line one inserts before or deletes, zero-based.
 */
export type PreparedChange =
  | { op: "writeCells"; sheet: string; rect: Rect; values: SheetCellInput[][] }
  | { op: "clearRange"; sheet: string; rect: Rect }
  | { op: "formatCells"; sheet: string; rect: Rect; format: SheetFormatChange }
  | { op: "mergeCells"; sheet: string; rect: Rect; merge: MergeType }
  | { op: "unmergeCells"; sheet: string; rect: Rect }
  | { op: "addSheet"; title: string; index?: number; rowCount?: number; columnCount?: number }
  | { op: "renameSheet"; sheet: string; title: string }
  | { op: "duplicateSheet"; sheet: string; title?: string; index?: number }
  | { op: "deleteSheet"; sheet: string }
  | { op: LineOp; sheet: string; start: number; count: number }
  | { op: ResizeOp; sheet: string; start: number; count: number; size: number }
  | { op: "freeze"; sheet: string; rows?: number; columns?: number };

// What each change declares, which alone is read.
const FIELDS: Record<SheetChange["op"], readonly string[]> = {
  writeCells: ["range", "values"],
  clearRange: ["range"],
  formatCells: ["range", "format"],
  mergeCells: ["range", "merge"],
  unmergeCells: ["range"],
  addSheet: ["title", "index", "rowCount", "columnCount"],
  renameSheet: ["sheet", "title"],
  duplicateSheet: ["sheet", "title", "index"],
  deleteSheet: ["sheet"],
  insertRows: ["sheet", "at", "count"],
  deleteRows: ["sheet", "at", "count"],
  insertColumns: ["sheet", "at", "count"],
  deleteColumns: ["sheet", "at", "count"],
  resizeRows: ["sheet", "at", "count", "height"],
  resizeColumns: ["sheet", "at", "count", "width"],
  freeze: ["sheet", "rows", "columns"],
};

function rangeOf(range: string): { sheet: string; rect: Rect } {
  let parsed: ReturnType<typeof parseRange>;
  try {
    parsed = parseRange(range);
  } catch (error) {
    refuse((error as Error).message.replace(/\.$/, ""));
  }
  if (parsed.sheet === undefined) {
    refuse(`range "${range}" does not name its sheet; name it as in 'Sheet name'!A1:C3`);
  }
  return { sheet: parsed.sheet, rect: parsed.rect };
}

function checkValue(value: SheetCellInput, cell: string): void {
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) refuse(`the value for ${cell} is not a finite number`);
    return;
  }
  if (value === "") refuse(`the value for ${cell} is an empty string; use null to clear a cell`);
  if (value.length > MAX_CELL_LENGTH) {
    refuse(`the value for ${cell} has ${value.length.toLocaleString("en-US")} characters; a cell ` +
      `holds at most ${MAX_CELL_LENGTH.toLocaleString("en-US")}`);
  }
  if (!isFormula(value)) return;
  let refused = refusedFunction(value);
  if (refused !== undefined) {
    refuse(`the formula for ${cell} uses ${refused}, which cannot be used because ` +
      REFUSED_FUNCTIONS.get(refused));
  }
}

function checkValues(values: SheetCellInput[][], rect: Rect, range: string): SheetCellInput[][] {
  let rows = rect.endRow - rect.startRow;
  let columns = rect.endColumn - rect.startColumn;
  if (values.length !== rows || values.some(row => row.length !== columns)) {
    refuse(`values must be ${rows} ${rows === 1 ? "row" : "rows"} of ${columns} ` +
      `${columns === 1 ? "value" : "values"} each, the shape of ${range}`);
  }
  values.forEach((row, r) => row.forEach((value, c) =>
    checkValue(value, cellName(rect.startRow + r, rect.startColumn + c))));
  return values;
}

// "A, B or C".
function listed(names: readonly string[]): string {
  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

type SheetBorders = NonNullable<SheetFormatChange["borders"]>;

const COLORS = `#rrggbb or one of ${listed(THEME_COLORS)}`;
const BORDER_SIDES = ["top", "bottom", "left", "right", "innerHorizontal", "innerVertical"] as const;
const FORMAT_FIELDS = [
  "bold", "italic", "underline", "strikethrough", "fontSize", "textColor", "fillColor", "numberFormat",
  "horizontalAlignment", "verticalAlignment", "wrap", "borders",
] as const;
// Characters that are not text: C0 and C1 controls.
const CONTROL = /\p{Cc}/u;

// A colour as reads return it: `#rrggbb` in lower case.
function checkColor(name: string, color: SheetColor): SheetColor {
  if (!isSheetColor(color)) refuse(`${name} must be a colour, ${COLORS}`);
  return color.startsWith("#") ? color.toLowerCase() : color;
}

function checkBorder(name: string, { style, color }: SheetBorder): SheetBorder {
  let shown = color === undefined ? undefined : checkColor(`${name}.color`, color);
  // A border is black unless it names a colour, as reads show it.
  return { style, ...(shown === undefined || shown === "#000000" ? {} : { color: shown }) };
}

function checkBorders(borders: SheetBorders): SheetBorders {
  let given = Object.entries(picked(borders, BORDER_SIDES));
  if (given.length === 0) refuse(`borders must draw or remove at least one of ${listed(BORDER_SIDES)}`);
  return Object.fromEntries(given.map(([side, border]) =>
    [side, border && checkBorder(`borders.${side}`, border)]));
}

function checkNumberFormat({ type, pattern }: SheetNumberFormat): SheetNumberFormat {
  if (pattern === undefined) return { type };
  if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) {
    refuse(`numberFormat.pattern must be a string of 1 to ${MAX_PATTERN_LENGTH} characters; leave it ` +
      "out for the type's default");
  }
  if (CONTROL.test(pattern)) refuse("numberFormat.pattern must not hold control characters");
  return { type, pattern };
}

function checkFormat(given: SheetFormatChange): SheetFormatChange {
  let format = picked(given, FORMAT_FIELDS);
  if (Object.keys(format).length === 0) refuse(`format must set or reset at least one of ${listed(FORMAT_FIELDS)}`);
  let { fontSize, textColor, fillColor, numberFormat, borders } = format;
  if (typeof fontSize === "number" && !(Number.isInteger(fontSize) && fontSize >= 1 && fontSize <= MAX_FONT_SIZE)) {
    refuse(`fontSize must be an integer from 1 to ${MAX_FONT_SIZE}, or null`);
  }
  if (typeof textColor === "string") format.textColor = checkColor("textColor", textColor);
  if (typeof fillColor === "string") format.fillColor = checkColor("fillColor", fillColor);
  if (numberFormat) format.numberFormat = checkNumberFormat(numberFormat);
  if (borders) format.borders = checkBorders(borders);
  return format;
}

function checkTitle(title: string): string {
  if (title.length === 0 || title.length > MAX_TITLE_LENGTH) {
    refuse(`title must be a string of 1 to ${MAX_TITLE_LENGTH} characters`);
  }
  return title;
}

function checkInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    let range = max === Number.MAX_SAFE_INTEGER
      ? `${min} or more` : `from ${min.toLocaleString("en-US")} to ${max.toLocaleString("en-US")}`;
    refuse(`${name} must be an integer ${range}`);
  }
  return value;
}

function checkIndex(index: number | undefined): number | undefined {
  return index === undefined ? undefined : checkInteger("index", index, 0, Number.MAX_SAFE_INTEGER);
}

function checkSheet(sheet: string): string {
  if (sheet.length === 0 || sheet.length > MAX_TITLE_LENGTH) {
    refuse(`sheet must be a sheet's title, a string of 1 to ${MAX_TITLE_LENGTH} characters`);
  }
  return sheet;
}

const COLUMN_LETTERS = /^[A-Za-z]{1,3}$/;

// The zero-based first line a change names in `at`: a row's number, or a column's letters.
function checkAt(at: number | string): number {
  if (typeof at === "number") return checkInteger("at", at, 1, Number.MAX_SAFE_INTEGER) - 1;
  if (!COLUMN_LETTERS.test(at)) refuse('at must be the letters of a column, such as "C"');
  return columnNumber(at) - 1;
}

function checkLines(
  change: Extract<SheetChange, { op: LineOp }>,
): Extract<PreparedChange, { op: LineOp }> {
  let sheet = checkSheet(change.sheet);
  let start = checkAt(change.at);
  let max = change.op.startsWith("insert") ? MAX_INSERTED_LINES
    : change.op === "deleteColumns" ? MAX_COLUMNS : MAX_SPREADSHEET_CELLS;
  let count = checkInteger("count", change.count ?? 1, 1, max);
  return { op: change.op, sheet, start, count };
}

function checkResize(
  change: Extract<SheetChange, { op: ResizeOp }>,
): Extract<PreparedChange, { op: ResizeOp }> {
  let sheet = checkSheet(change.sheet);
  let start = checkAt(change.at);
  let count = checkInteger("count", change.count ?? 1, 1, MAX_RESIZED_LINES);
  let size = change.op === "resizeColumns"
    ? checkInteger("width", change.width, 1, MAX_LINE_SIZE)
    : checkInteger("height", change.height, 1, MAX_LINE_SIZE);
  return { op: change.op, sheet, start, count, size };
}

function checkFreeze(change: Extract<SheetChange, { op: "freeze" }>): Extract<PreparedChange, { op: "freeze" }> {
  let sheet = checkSheet(change.sheet);
  if (change.rows === undefined && change.columns === undefined) refuse("freeze must give rows, columns or both");
  let rows = change.rows === undefined ? undefined : checkInteger("rows", change.rows, 0, MAX_SPREADSHEET_CELLS);
  let columns = change.columns === undefined ? undefined : checkInteger("columns", change.columns, 0, MAX_COLUMNS);
  return {
    op: change.op, sheet, ...(rows === undefined ? {} : { rows }), ...(columns === undefined ? {} : { columns }),
  };
}

function checkChange(change: SheetChange): PreparedChange {
  switch (change.op) {
    case "writeCells":
    case "clearRange":
    case "formatCells":
    case "mergeCells":
    case "unmergeCells": {
      let { sheet, rect } = rangeOf(change.range);
      let cells = cellCount(rect);
      if (cells > MAX_CHANGE_CELLS) {
        refuse(`${change.range} has ${cells.toLocaleString("en-US")} cells; a change may address at ` +
          `most ${MAX_CHANGE_CELLS.toLocaleString("en-US")}`);
      }
      if (change.op === "clearRange" || change.op === "unmergeCells") return { op: change.op, sheet, rect };
      if (change.op === "mergeCells") {
        let merge = change.merge ?? "ALL";
        let rows = rect.endRow - rect.startRow;
        let columns = rect.endColumn - rect.startColumn;
        if (merge === "ALL" ? rows * columns === 1 : merge === "ROWS" ? columns === 1 : rows === 1) {
          refuse(`${change.range} merged ${merge === "ALL" ? "whole" : `by ${merge.toLowerCase()}`} leaves ` +
            "each cell alone, so nothing would be merged");
        }
        return { op: change.op, sheet, rect, merge };
      }
      if (change.op === "formatCells") return { op: change.op, sheet, rect, format: checkFormat(change.format) };
      return { op: change.op, sheet, rect, values: checkValues(change.values, rect, change.range) };
    }
    case "addSheet": {
      let title = checkTitle(change.title);
      let index = checkIndex(change.index);
      let rowCount = change.rowCount === undefined ? undefined
        : checkInteger("rowCount", change.rowCount, 1, MAX_SPREADSHEET_CELLS);
      let columnCount = change.columnCount === undefined ? undefined
        : checkInteger("columnCount", change.columnCount, 1, MAX_COLUMNS);
      return {
        op: change.op, title,
        ...(index === undefined ? {} : { index }),
        ...(rowCount === undefined ? {} : { rowCount }),
        ...(columnCount === undefined ? {} : { columnCount }),
      };
    }
    case "renameSheet":
      return { op: change.op, sheet: checkSheet(change.sheet), title: checkTitle(change.title) };
    case "duplicateSheet": {
      let sheet = checkSheet(change.sheet);
      let title = change.title === undefined ? undefined : checkTitle(change.title);
      let index = checkIndex(change.index);
      return {
        op: change.op, sheet,
        ...(title === undefined ? {} : { title }),
        ...(index === undefined ? {} : { index }),
      };
    }
    case "deleteSheet":
      return { op: change.op, sheet: checkSheet(change.sheet) };
    case "resizeRows":
    case "resizeColumns":
      return checkResize(change);
    case "freeze":
      return checkFreeze(change);
    default:
      return checkLines(change);
  }
}

/** Whether a change enters values in cells, writing or clearing them. */
export function isCellChange<C extends { op: string }>(
  change: C,
): change is Extract<C, { op: "writeCells" | "clearRange" }> {
  return change.op === "writeCells" || change.op === "clearRange";
}

/**
 * Whether a change acts on a range of cells, their values, their formatting or how they are merged,
 * rather than on rows, columns or sheets.
 */
export function isRangeChange<C extends { op: string }>(
  change: C,
): change is Extract<C, { op: "writeCells" | "clearRange" | "formatCells" | "mergeCells" | "unmergeCells" }> {
  return isCellChange(change) || change.op === "formatCells" || change.op === "mergeCells" ||
    change.op === "unmergeCells";
}

/**
 * Whether a change sets how a sheet's lines look, their sizes or which are frozen, moving no cell
 * and adding or removing no row, column or sheet.
 */
export function isLayoutChange<C extends { op: string }>(
  change: C,
): change is Extract<C, { op: ResizeOp | "freeze" }> {
  return change.op === "resizeRows" || change.op === "resizeColumns" || change.op === "freeze";
}

/** Checks `changes` as far as they can be without the spreadsheet. Throws `Error`. */
export function prepareChanges(changes: SheetChange[]): PreparedChange[] {
  let prepared = checkEach(changes, given =>
    checkChange(picked(given, ["op", ...FIELDS[given.op]]) as SheetChange));
  let cells = prepared.reduce((total, change) => total + (isRangeChange(change) ? cellCount(change.rect) : 0), 0);
  if (cells > MAX_BATCH_CELLS) {
    throw new Error(`These changes address ${cells.toLocaleString("en-US")} cells; one batch may ` +
      `address at most ${MAX_BATCH_CELLS.toLocaleString("en-US")}.`);
  }
  return prepared;
}
