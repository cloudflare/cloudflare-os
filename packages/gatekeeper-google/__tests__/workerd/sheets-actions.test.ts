import { env } from "cloudflare:test";
import { ActionJournal, APPLY_OUTCOME_UNKNOWN_MESSAGE } from "@gadgets/gatekeeper-kit/actions";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionDescription, ActionField, ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import { EDIT_OUT_OF_ORDER, SHEETS_STATE_PREFIX } from "../../src/drive-editors";
import { editorCost } from "../../src/editor-cost";
import { DRIVE_WRITES_GRANT, GOOGLE_DRIVE_RESOURCE } from "../../src/resources";
import { DriveFiles, DOC_MIME, FOLDER_MIME, SHEET_MIME } from "../drive-files";
import { DRIVE_DOCS_KINDS, DRIVE_SHEETS_KINDS, DRIVE_SLIDES_KINDS } from "../drive-edit-kinds";
import { GoogleSpreadsheetReadSessionImpl, GoogleSpreadsheetSessionImpl } from "../../src/sheets";
import { MARKER_RETENTION_MS, SHEETS_ACTIONS, type MarkerEntry } from "../../src/sheets-actions";
import { MAX_QUEUED_ENTRIES } from "../../src/sheets-plan";
import { GoogleSheetsApi } from "../../src/sheets-api";
import { combinedDrawing, type RestDrawnCell } from "../../src/sheets-drawing";
import type { RestCellFormat } from "../../src/sheets-format";
import { rewriteFormula, type RewriteStep } from "../../src/sheets-formula";
import { a1Of, enteredOf, intersection, parseRange, type EnteredValue, type Rect } from "../../src/sheets-model";
import type {
  SpreadsheetFormats, SpreadsheetInfo, SpreadsheetRange, SpreadsheetValueMode,
} from "../../src/sheets-read-types";
import type { SheetMeta, SheetsAction } from "../../src/sheets-simulation";
import type { SpreadsheetDrawing } from "../../src/sheets-rendering-types";
import type {
  SheetCellInput, SheetChange, SpreadsheetPendingChanges,
} from "../../src/sheets-types";
import { meterFetches, printedAsGoogle, serveFakes, type ProviderFake } from "../slides-provider";
import {
  gridRangeOf, protectedRange, rect as rectOf, sheet as sheetMeta, spreadsheetMetadata, WHITESPACE_DRIFT, type FixtureGridRange,
} from "../sheets-fixture";

type BatchRequest = Record<string, any>;

class Invalid extends Error {}

/**
 * A sheet of the fake spreadsheet, the ranges it protects, and the size in pixels of each line
 * resized from Google's 21 a row and 100 a column.
 */
type ProviderSheet = SheetMeta & {
  protectedRanges?: ReturnType<typeof protectedRange>[];
  rowHeights?: Record<number, number>;
  columnWidths?: Record<number, number>;
};

/** `body` as Google answers a request: indented two spaces a level unless it asks `prettyPrint=false`. */
function jsonAnswer(url: URL, body: unknown): Response {
  let text = url.searchParams.get("prettyPrint") === "false" ? JSON.stringify(body) : JSON.stringify(body, null, 2);
  return new Response(text, { headers: { "Content-Type": "application/json; charset=UTF-8" } });
}

/** Whether `outer` holds every cell of `inner`. */
function holds(outer: Rect, inner: Rect): boolean {
  return inner.startRow >= outer.startRow && inner.endRow <= outer.endRow &&
    inner.startColumn >= outer.startColumn && inner.endColumn <= outer.endColumn;
}

/** The size of line `index` of `sheet` along an axis. */
function sizeOf(sheet: ProviderSheet, rows: boolean, index: number): number {
  return (rows ? sheet.rowHeights : sheet.columnWidths)?.[index] ?? (rows ? 21 : 100);
}

/** What a batch changes, committed only if every request applies. */
type ProviderState = {
  cells: Map<string, EnteredValue>;
  formats: Map<string, RestCellFormat>;
  markers: Map<number, { metadataKey: string; metadataValue: string }>;
  sheets: ProviderSheet[];
};

const key = (sheetId: number, row: number, column: number) => `${sheetId}:${row}:${column}`;

/** A cell's `userEnteredValue`, as Google returns it. */
function userEnteredValue(value: Exclude<EnteredValue, null>): Record<string, unknown> {
  if (typeof value === "object") {
    return "formula" in value ? { formulaValue: value.formula } : { errorValue: { type: value.error } };
  }
  // Google returns empty text entered in a cell as a value of no kind.
  if (value === "") return {};
  return typeof value === "string" ? { stringValue: value }
    : typeof value === "number" ? { numberValue: value } : { boolValue: value };
}

const MAX_SHEET_ID = 2 ** 31 - 1;

const CHANGED = "This change no longer applies: cells it overwrites or deletes, or a sheet it changes, " +
  "changed since it was queued.";

const EDIT_SPREADSHEET = { tag: "edit-spreadsheet", label: "Spreadsheet edits that keep every sheet, row and column" };
const LAYOUT_SPREADSHEET = {
  tag: "layout-spreadsheet", label: "Spreadsheet edits that resize rows or columns, freeze lines or unmerge cells",
};
const DELETE_SPREADSHEET_CONTENT = {
  tag: "delete-spreadsheet-content", label: "Spreadsheet changes that delete sheets, rows, columns or merged cells' values",
};
/** The kind of every change a user cannot let apply without asking. */
const UPDATE_SPREADSHEET = {
  tag: "update-spreadsheet", label: "Spreadsheet changes that run unchecked formulas",
};
/** The kinds of change a user may let apply without asking. */
const AUTO_APPROVABLE = [
  { tag: "editSheetValues", label: "Sheet value edits" },
  { tag: "formatSheets", label: "Sheet formatting" },
  EDIT_SPREADSHEET,
  LAYOUT_SPREADSHEET,
  DELETE_SPREADSHEET_CONTENT,
];

/** Fields of a cell's value, which no format read may ask for. */
const VALUE_FIELDS = ["formattedValue", "effectiveValue", "userEnteredValue", "hyperlink", "note"];

const BORDER_SIDES = ["top", "bottom", "left", "right", "innerHorizontal", "innerVertical"];

/** The paths a field mask names: `a(b,c(d)),e` names `a.b`, `a.c.d` and `e`. */
function maskPaths(mask: string, prefix = ""): string[] {
  let parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= mask.length; i++) {
    if (mask[i] === "(") depth++;
    else if (mask[i] === ")") depth--;
    else if (i === mask.length || (mask[i] === "," && depth === 0)) {
      parts.push(mask.slice(start, i));
      start = i + 1;
    }
  }
  return parts.flatMap(part => {
    let open = part.indexOf("(");
    return open < 0 ? [prefix + part] : maskPaths(part.slice(open + 1, -1), `${prefix}${part.slice(0, open)}.`);
  });
}

/** Sets `path` of `format` to `value`, or removes it when `value` is undefined, dropping emptied groups. */
function setPath(format: Record<string, any>, path: string[], value: unknown): void {
  let [head, ...rest] = path;
  if (rest.length === 0) {
    if (value === undefined) delete format[head];
    else format[head] = structuredClone(value);
    return;
  }
  let group = format[head] ?? {};
  setPath(group, rest, value);
  if (Object.keys(group).length > 0) format[head] = group;
  else delete format[head];
}

/** The metadata of lines `from` to `to - 1`: what `held` has of each, or a line of `pixelSize`. */
const lineMetadata = (from: number, to: number, held: Record<number, object> | undefined, pixelSize: number) =>
  Array.from({ length: to - from }, (_line, n) => held?.[from + n] ?? { pixelSize });

/** The provider of the test running, whose requests `afterEach` checks. */
let current: SheetsProvider | undefined;

/**
 * Google Sheets as far as these tests need it: metadata honouring its field mask, value reads in
 * each mode, data-filter reads answered out of order, typed grid reads by data filter, developer metadata, Drive's `canEdit`, and
 * an atomic `batchUpdate` of the requests the gatekeeper sends, changes to rows, columns and sheets
 * included, rewriting formulas as Google does and refusing what Google refuses.
 */
/** Google's refusal of a request the token's scopes do not allow, as it refuses one that may only read. */
const SCOPE_INSUFFICIENT = () => Response.json({
  error: {
    code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED",
    details: [{
      "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
      domain: "googleapis.com", metadata: { service: "sheets.googleapis.com" },
    }],
  },
}, { status: 403 });

class SheetsProvider {
  title = "Budget";
  cells = new Map<string, EnteredValue>();
  /** What each cell has set of its formatting, as Google stores it. */
  formats = new Map<string, RestCellFormat>();
  /** The results of formulas, by their text; any other formula computes 0. */
  results: Record<string, number | string> = {};
  /**
   * Values Google fills cells holding nothing entered with, as an array formula's result spills
   * into them, by cell. Value reads show them; reads of what cells hold as entered do not.
   */
  spills = new Map<string, number>();
  markers = new Map<number, { metadataKey: string; metadataValue: string }>();
  /** Every `batchUpdate` sent, committed or not. */
  batches: BatchRequest[][] = [];
  commits = 0;
  /** Every request, in order. */
  requests: URL[] = [];
  /** The reads answered indented, as `METHOD path`: those that did not ask for compact JSON. */
  indented: string[] = [];
  canEdit = true;
  /**
   * Whether the token may only read: Google refuses `spreadsheets:getByDataFilter`, which needs a
   * grant that may edit, with 403, and answers `spreadsheets.get`.
   */
  readOnlyGrant = false;
  /**
   * Lands once, just before a drawing is answered, as a collaborator's edit would; a response
   * it returns is Google's answer to that read.
   */
  beforeDrawingByRange?: () => Response | void;
  /** Lands once, just before the next batch is checked, as a collaborator's edit would. */
  beforeNextBatch?: () => void;
  /** Lands once, just after the next batch is answered. */
  afterNextBatch?: () => void;
  /**
   * `lost` commits the next batch and answers 503; `dropped` answers 503 and commits nothing;
   * `inflight` answers 503 and commits it just before the batch after it is checked; `quota`
   * answers 429 and `forbidden` 403, committing nothing.
   */
  nextFailure?: "lost" | "dropped" | "inflight" | "quota" | "forbidden";
  /** Requests Google would refuse that the gatekeeper should never send, whatever the spreadsheet holds. */
  violations: string[] = [];
  #inflight?: BatchRequest[];

  constructor(
    public sheets: ProviderSheet[], cells: Record<string, SheetCellInput> = {},
    readonly spreadsheetId = "sheet-1",
  ) {
    for (let [name, value] of Object.entries(cells)) this.set(name, value);
  }

  /**
   * Fakes that answer requests beside the spreadsheet's own, such as Drive's when a test reaches
   * the spreadsheet through a Drive binding; each provider installed serves them too.
   */
  static companions: ProviderFake[] = [];

  /** Serves this spreadsheet, and every one of `others`, as `fetch`. */
  install(...others: ProviderFake[]): this {
    serveFakes([this, ...others, ...SheetsProvider.companions]);
    return this;
  }

  /**
   * Google's answer to `request`, a Sheets answer printed as Google prints it, or `undefined` for a
   * request about another file.
   */
  async handle(request: Request): Promise<Response | undefined> {
    let url = new URL(request.url);
    let answer = await this.#answer(request, url);
    if (!answer || url.hostname !== "sheets.googleapis.com") return answer;
    let printed = await printedAsGoogle(url, answer);
    if (printed !== answer && !url.pathname.endsWith(":batchUpdate")) {
      this.indented.push(`${request.method} ${url.pathname}`);
    }
    return printed;
  }

  async #answer(request: Request, url: URL): Promise<Response | undefined> {
    let base = `/v4/spreadsheets/${this.spreadsheetId}`;
    let drive = url.hostname === "www.googleapis.com" &&
      url.pathname === `/drive/v3/files/${this.spreadsheetId}`;
    // Drive's other reads of the file are a companion's to answer.
    if (drive && url.searchParams.get("fields") !== "capabilities(canEdit)") return undefined;
    let mine = url.hostname === "sheets.googleapis.com" && (url.pathname === base ||
      url.pathname.startsWith(`${base}:`) || url.pathname.startsWith(`${base}/`));
    if (!drive && !mine) return undefined;
    this.requests.push(url);
    // Google answers a URL of some 16,500 characters so, as a scratch spreadsheet showed.
    if (url.href.length > 16_000) return new Response("<html><title>Error 400 (Bad Request)</title></html>", { status: 400 });
    if (drive) return Response.json({ capabilities: { canEdit: this.canEdit } });
    let path = url.pathname.slice(base.length);
    if (path === ":batchUpdate") return this.#batch((await request.json() as { requests: BatchRequest[] }).requests);
    // A drawing, entered values for the guard, merges, or formats: the field mask says which.
    if (path === ":getByDataFilter") {
      if (this.readOnlyGrant) return SCOPE_INSUFFICIENT();
      let fields = url.searchParams.get("fields") ?? "";
      if (fields.includes("effectiveFormat")) {
        this.beforeDrawingByRange?.();
        this.beforeDrawingByRange = undefined;
        let { dataFilters } = await request.json() as { dataFilters: { gridRange: Required<FixtureGridRange> }[] };
        return this.#drawing(dataFilters.map(({ gridRange }) => gridRange));
      }
      if (fields.includes("userEnteredValue")) return this.#gridData(url, await request.json());
      if (!fields.includes("data(")) return this.#mergesByDataFilter(url, await request.json());
      return this.#formatsByDataFilter(url, await request.json());
    }
    let fields = url.searchParams.get("fields") ?? "";
    if (path === "" && fields === "properties(spreadsheetTheme(themeColors))") {
      this.themeReads++;
      return Response.json(this.#theme());
    }
    // A drawing by A1 range, which a grant that may only read is answered.
    if (path === "" && fields.includes("effectiveFormat")) {
      let before = this.beforeDrawingByRange;
      this.beforeDrawingByRange = undefined;
      let landed = before?.();
      if (landed) return landed;
      let asked = url.searchParams.getAll("ranges").map(range => {
        let { sheet: title, rect } = parseRange(range);
        let sheet = this.sheets.find(candidate => candidate.title === title);
        return sheet && {
          sheetId: sheet.id, startRowIndex: rect.startRow, endRowIndex: rect.endRow,
          startColumnIndex: rect.startColumn, endColumnIndex: rect.endColumn,
        };
      });
      // Google can parse no range that names a sheet it does not have.
      if (asked.includes(undefined)) return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
      return this.#drawing(asked.flatMap(range => range ?? []));
    }
    if (path === "" && url.searchParams.has("ranges")) return this.#formatRead(url);
    if (path === "/values:batchGetByDataFilter") return this.#byDataFilter(await request.json());
    if (path === "/values:batchGet") return this.#batchGet(url);
    let metadataId = path.match(/^\/developerMetadata\/(\d+)$/)?.[1];
    if (metadataId !== undefined) {
      let marker = this.markers.get(Number(metadataId));
      return marker
        ? Response.json({ metadataId: Number(metadataId), ...marker })
        : Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
    }
    if (path === "") return this.#metadata(url);
    throw new Error(`Unexpected provider request: ${url.href}`);
  }

  /** A collaborator's edit of one cell, named as in `Sales!B2`, input starting `=` a formula. */
  set(name: string, value: SheetCellInput): void {
    this.enter(name, enteredOf(value));
  }

  /** A collaborator's edit of one cell, entered as `value`. */
  enter(name: string, value: EnteredValue): void {
    let { sheet: title, rect } = parseRange(name);
    let id = this.sheets.find(s => s.title === title)!.id;
    if (value === null) this.cells.delete(key(id, rect.startRow, rect.startColumn));
    else this.cells.set(key(id, rect.startRow, rect.startColumn), value);
  }

  /** A value Google fills the cell named as in `Sales!B2` with, nothing being entered in it. */
  spill(name: string, value: number): void {
    let { sheet: title, rect } = parseRange(name);
    let id = this.sheets.find(s => s.title === title)!.id;
    this.spills.set(key(id, rect.startRow, rect.startColumn), value);
  }

  get(name: string): EnteredValue {
    let { sheet: title, rect } = parseRange(name);
    let id = this.sheets.find(s => s.title === title)!.id;
    return this.cells.get(key(id, rect.startRow, rect.startColumn)) ?? null;
  }

  /** A collaborator's formatting of one cell, named as in `Sales!B2`. */
  setFormat(name: string, format: RestCellFormat): void {
    let { sheet: title, rect } = parseRange(name);
    let id = this.sheets.find(s => s.title === title)!.id;
    this.formats.set(key(id, rect.startRow, rect.startColumn), format);
  }

  getFormat(name: string): RestCellFormat | undefined {
    let { sheet: title, rect } = parseRange(name);
    let id = this.sheets.find(s => s.title === title)!.id;
    return this.formats.get(key(id, rect.startRow, rect.startColumn));
  }

  /** The `fields` masks of every format read. */
  formatMasks: string[] = [];

  /**
   * The paths of a cell's formatting a format read's mask names, below `userEnteredFormat`. A
   * format read must ask for no cell's value.
   */
  #formatPaths(fields: string): string[][] {
    this.formatMasks.push(fields);
    for (let field of VALUE_FIELDS) {
      if (fields.includes(field)) this.violations.push(`a format read asks for ${field}`);
    }
    let prefix = "sheets.data.rowData.values.userEnteredFormat.";
    return maskPaths(fields).flatMap(path => path.startsWith(prefix) ? [path.slice(prefix.length).split(".")] : []);
  }

  /**
   * `sheet` with the formats and line sizes of each of `rects`, and the merges overlapping them, as
   * a format read returns it, only the formats `paths` name.
   */
  #formatSheet(sheet: ProviderSheet, rects: Rect[], paths: string[][]) {
    let masked = (format: RestCellFormat) => {
      let shown: Record<string, any> = {};
      for (let path of paths) setPath(shown, path, path.reduce<any>((at, part) => at?.[part], format));
      return shown;
    };
    let merges = (sheet.merges ?? []).filter(merge => rects.some(rect => intersection(merge, rect)));
    return {
      properties: {
        sheetId: sheet.id, title: sheet.title, index: sheet.index,
        gridProperties: { rowCount: sheet.rowCount, columnCount: sheet.columnCount },
      },
      ...(merges.length > 0 ? { merges: merges.map(merge => gridRangeOf(sheet.id, merge)) } : {}),
      data: rects.map(rect => ({
        startRow: rect.startRow,
        startColumn: rect.startColumn,
        rowMetadata: Array.from({ length: rect.endRow - rect.startRow }, (_row, r) =>
          ({ pixelSize: sizeOf(sheet, true, rect.startRow + r) })),
        columnMetadata: Array.from({ length: rect.endColumn - rect.startColumn }, (_column, c) =>
          ({ pixelSize: sizeOf(sheet, false, rect.startColumn + c) })),
        rowData: Array.from({ length: rect.endRow - rect.startRow }, (_row, r) => ({
          values: Array.from({ length: rect.endColumn - rect.startColumn }, (_column, c) => {
            let format = this.formats.get(key(sheet.id, rect.startRow + r, rect.startColumn + c));
            return format ? { userEnteredFormat: masked(format) } : {};
          }),
        })),
      })),
    };
  }

  /** `spreadsheets.get` with one A1 range and grid data. */
  #formatRead(url: URL): Response {
    let paths = this.#formatPaths(url.searchParams.get("fields") ?? "");
    let ranges = url.searchParams.getAll("ranges");
    if (ranges.length !== 1) this.violations.push(`a format read asks for ${ranges.length} ranges`);
    let parsed = parseRange(ranges[0]);
    let sheet = parsed.sheet === undefined
      ? this.sheets.toSorted((a, b) => a.index - b.index).find(s => !s.hidden)
      : this.sheets.find(s => s.title.toLowerCase() === parsed.sheet!.toLowerCase());
    if (!sheet || parsed.rect.startRow >= sheet.rowCount || parsed.rect.startColumn >= sheet.columnCount) {
      return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
    }
    let rect = {
      ...parsed.rect,
      endRow: Math.min(parsed.rect.endRow, sheet.rowCount),
      endColumn: Math.min(parsed.rect.endColumn, sheet.columnCount),
    };
    return Response.json({ sheets: [this.#formatSheet(sheet, [rect], paths)] });
  }

  /** `spreadsheets:getByDataFilter` by grid range, with grid data, each sheet once. */
  #formatsByDataFilter(
    url: URL, body: { dataFilters: { gridRange: Required<FixtureGridRange> }[]; includeGridData?: boolean },
  ): Response {
    let paths = this.#formatPaths(url.searchParams.get("fields") ?? "");
    if (body.includeGridData !== true) this.violations.push("a format read leaves out grid data");
    let bySheet = new Map<ProviderSheet, Rect[]>();
    for (let { gridRange } of body.dataFilters) {
      let sheet = this.sheets.find(s => s.id === gridRange.sheetId);
      if (!sheet || gridRange.endRowIndex > sheet.rowCount || gridRange.endColumnIndex > sheet.columnCount) {
        return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
      }
      bySheet.set(sheet, [...bySheet.get(sheet) ?? [], {
        startRow: gridRange.startRowIndex, endRow: gridRange.endRowIndex,
        startColumn: gridRange.startColumnIndex, endColumn: gridRange.endColumnIndex,
      }]);
    }
    // Not in the order asked.
    return Response.json({ sheets: [...bySheet].map(([sheet, rects]) => this.#formatSheet(sheet, rects, paths)).toReversed() });
  }

  /** The `fields` masks of every metadata read. */
  get masks(): string[] {
    return this.requests.flatMap(url => url.searchParams.getAll("fields"));
  }

  #metadata(url: URL): Response {
    let fields = url.searchParams.get("fields") ?? "";
    let body = spreadsheetMetadata(this.spreadsheetId, this.title, this.sheets);
    // A field the mask does not name is left out, as Google leaves it out.
    for (let sheet of body.sheets) {
      if (!fields.includes("merges")) delete (sheet as { merges?: unknown }).merges;
      if (!fields.includes("protectedRanges")) delete sheet.protectedRanges;
      for (let range of sheet.protectedRanges ?? []) {
        if (!fields.includes("editors")) delete (range as Partial<typeof range>).editors;
      }
    }
    return jsonAnswer(url, body);
  }

  /** The sheet IDs each read of merges named, in order. */
  mergeReads: number[][] = [];

  /**
   * `spreadsheets:getByDataFilter` for the merges of whole sheets, each named by its ID alone: one
   * entry per sheet named, in the spreadsheet's order, its ID left out when 0.
   */
  #mergesByDataFilter(url: URL, body: { dataFilters: { gridRange: FixtureGridRange }[]; includeGridData?: boolean }): Response {
    if (url.searchParams.get("fields") !== "sheets(properties(sheetId),merges)") {
      this.violations.push(`a merges read asks for ${url.searchParams.get("fields")}`);
    }
    if (body.includeGridData) this.violations.push("a merges read asks for grid data");
    if (body.dataFilters.some(({ gridRange }) => Object.keys(gridRange).join() !== "sheetId")) {
      this.violations.push("a merges read names part of a sheet");
    }
    let ids = body.dataFilters.map(({ gridRange }) => gridRange.sheetId);
    this.mergeReads.push(ids);
    if (ids.some(id => !this.sheets.some(sheet => sheet.id === id))) {
      return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
    }
    return jsonAnswer(url, {
      sheets: this.sheets.filter(sheet => ids.includes(sheet.id)).toSorted((a, b) => a.index - b.index)
        .map(sheet => ({
          properties: sheet.id === 0 ? {} : { sheetId: sheet.id },
          ...(sheet.merges?.length ? { merges: sheet.merges.map(merge => gridRangeOf(sheet.id, merge)) } : {}),
        })),
    });
  }

  #shown(value: EnteredValue, mode: string): SheetCellInput {
    if (value !== null && typeof value === "object") {
      if ("error" in value) return `#${value.error} ()`;
      if (mode === "FORMULA") return value.formula;
      value = this.results[value.formula] ?? 0;
    }
    if (mode !== "FORMATTED_VALUE") return value;
    return typeof value === "boolean" ? String(value).toUpperCase() : value === null ? null : String(value);
  }

  /** The cells of `rect` of a sheet, clipped to its grid, with trailing blanks trimmed. */
  #values(sheet: ProviderSheet, rect: Rect, mode: string): { rect: Rect; values?: unknown[][] } {
    let clipped = {
      ...rect, endRow: Math.min(rect.endRow, sheet.rowCount), endColumn: Math.min(rect.endColumn, sheet.columnCount),
    };
    let values: unknown[][] = [];
    for (let row = clipped.startRow; row < clipped.endRow; row++) {
      let line: unknown[] = [];
      for (let column = clipped.startColumn; column < clipped.endColumn; column++) {
        let value = this.cells.get(key(sheet.id, row, column)) ?? this.spills.get(key(sheet.id, row, column)) ?? null;
        line.push(value === null ? "" : this.#shown(value, mode));
      }
      while (line.length > 0 && line.at(-1) === "") line.pop();
      values.push(line);
    }
    while (values.length > 0 && values.at(-1)!.length === 0) values.pop();
    return { rect: clipped, ...(values.length > 0 ? { values } : {}) };
  }

  #batchGet(url: URL): Response {
    let mode = url.searchParams.get("valueRenderOption")!;
    let ranges = url.searchParams.getAll("ranges").map(range => {
      let parsed = parseRange(range);
      let sheet = parsed.sheet === undefined
        ? this.sheets.toSorted((a, b) => a.index - b.index).find(s => !s.hidden)
        : this.sheets.find(s => s.title.toLowerCase() === parsed.sheet!.toLowerCase());
      return sheet && { sheet, rect: parsed.rect };
    });
    // Google refuses a range naming a sheet it does not have, or lying wholly outside its grid.
    if (ranges.some(range => !range || range.rect.startRow >= range.sheet.rowCount ||
      range.rect.startColumn >= range.sheet.columnCount)) {
      return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
    }
    return Response.json({
      valueRanges: ranges.map(range => {
        let { sheet } = range!;
        let { rect, values } = this.#values(sheet, range!.rect, mode);
        return { range: a1Of(sheet.title, rect), majorDimension: "ROWS", ...(values ? { values } : {}) };
      }),
    });
  }

  /** The grid ranges of every data-filter read, in the order asked. */
  dataFilterReads: { mode: string; gridRanges: Required<FixtureGridRange>[] }[] = [];

  #byDataFilter(body: { dataFilters: { gridRange: Required<FixtureGridRange> }[]; valueRenderOption: string }): Response {
    let mode = body.valueRenderOption;
    this.dataFilterReads.push({ mode, gridRanges: body.dataFilters.map(({ gridRange }) => gridRange) });
    let sheets = body.dataFilters.map(({ gridRange }) => this.sheets.find(s => s.id === gridRange.sheetId));
    if (body.dataFilters.some(({ gridRange }, i) => !sheets[i] || gridRange.startRowIndex >= sheets[i].rowCount ||
      gridRange.startColumnIndex >= sheets[i].columnCount)) {
      return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
    }
    let answers = body.dataFilters.map(({ gridRange }, i) => {
      let sheet = sheets[i]!;
      let { rect, values } = this.#values(sheet, {
        startRow: gridRange.startRowIndex, endRow: gridRange.endRowIndex,
        startColumn: gridRange.startColumnIndex, endColumn: gridRange.endColumnIndex,
      }, mode);
      return {
        valueRange: { range: a1Of(sheet.title, rect), majorDimension: "ROWS", ...(values ? { values } : {}) },
        // Echoed with its zero fields left out.
        dataFilters: [{ gridRange: Object.fromEntries(Object.entries(gridRange).filter(([, v]) => v !== 0)) }],
      };
    });
    // Not in the order asked.
    return Response.json({ valueRanges: answers.toReversed() });
  }

  /**
   * One entry per sheet a filter names, in the spreadsheet's order rather than the order asked,
   * with a block of typed cells per filter. A start of 0 and blanks at the end are left out.
   */
  #gridData(url: URL, body: { dataFilters: { gridRange: Required<FixtureGridRange> }[]; includeGridData: boolean }): Response {
    expect(url.searchParams.get("fields"))
      .toBe("sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue))))");
    expect(body.includeGridData).toBe(true);
    this.dataFilterReads.push({ mode: "ENTERED", gridRanges: body.dataFilters.map(({ gridRange }) => gridRange) });
    let sheets = this.sheets.toSorted((a, b) => a.index - b.index).flatMap(sheet => {
      let blocks = body.dataFilters.filter(({ gridRange }) => gridRange.sheetId === sheet.id).map(({ gridRange }) => {
        let rowData: { values?: Record<string, unknown>[] }[] = [];
        for (let row = gridRange.startRowIndex; row < Math.min(gridRange.endRowIndex, sheet.rowCount); row++) {
          let values: Record<string, unknown>[] = [];
          for (let column = gridRange.startColumnIndex; column < Math.min(gridRange.endColumnIndex, sheet.columnCount); column++) {
            let value = this.cells.get(key(sheet.id, row, column)) ?? null;
            values.push(value === null ? {} : { userEnteredValue: userEnteredValue(value) });
          }
          while (values.length > 0 && !values.at(-1)!.userEnteredValue) values.pop();
          rowData.push(values.length > 0 ? { values } : {});
        }
        while (rowData.length > 0 && !rowData.at(-1)!.values) rowData.pop();
        return {
          ...(gridRange.startRowIndex ? { startRow: gridRange.startRowIndex } : {}),
          ...(gridRange.startColumnIndex ? { startColumn: gridRange.startColumnIndex } : {}),
          ...(rowData.length > 0 ? { rowData } : {}),
        };
      });
      return blocks.length > 0 ? [{ properties: sheet.id === 0 ? {} : { sheetId: sheet.id }, data: blocks }] : [];
    });
    return Response.json({ sheets });
  }

  /** What a sheet has of its own layout beside its merges, by its ID: lines by zero-based index. */
  layouts = new Map<number, {
    rows?: Record<number, object>; columns?: Record<number, object>; hideGridlines?: boolean;
    conditionalFormats?: { ranges: FixtureGridRange[] }[]; bandedRanges?: { range: FixtureGridRange }[];
  }>();
  /** The format in effect where conditional formatting makes it differ from the one set, by cell. */
  effective = new Map<string, NonNullable<RestDrawnCell["effectiveFormat"]>>();
  /** The runs of a cell whose text is formatted in parts, by cell. */
  runs = new Map<string, NonNullable<RestDrawnCell["textFormatRuns"]>>();
  /** The grid ranges of every drawing read. */
  drawingReads: Required<FixtureGridRange>[][] = [];
  /** The spreadsheet's theme colours, by name. */
  theme: Record<string, object> = {};
  /** How many reads asked for the theme alone. */
  themeReads = 0;

  #theme() {
    let themeColors = Object.entries(this.theme).map(([colorType, rgbColor]) => ({ colorType, color: { rgbColor } }));
    return { properties: { spreadsheetTheme: { themeColors } } };
  }

  /** What a drawing asks of `asked`, by grid range or by A1 range: what each cell shows, holds and looks like. */
  #drawing(asked: Required<FixtureGridRange>[]): Response {
    this.drawingReads.push(asked);
    // Cells the sheet does not have are refused, as its formats are.
    if (asked.some(({ sheetId, endRowIndex, endColumnIndex }) => {
      let sheet = this.sheets.find(s => s.id === sheetId);
      return !sheet || endRowIndex > sheet.rowCount || endColumnIndex > sheet.columnCount;
    })) return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
    let sheets = this.sheets.flatMap(sheet => {
      let ranges = asked.filter(range => range.sheetId === sheet.id);
      if (ranges.length === 0) return [];
      let layout = this.layouts.get(sheet.id) ?? {};
      // Of a sheet's merges, rules and bands, Google answers those overlapping the cells asked for.
      let asks = (held: FixtureGridRange | Rect) => {
        let rect = "startRow" in held ? held : {
          startRow: held.startRowIndex ?? 0, endRow: held.endRowIndex ?? sheet.rowCount,
          startColumn: held.startColumnIndex ?? 0, endColumn: held.endColumnIndex ?? sheet.columnCount,
        };
        return ranges.some(range => intersection(rect, {
          startRow: range.startRowIndex, endRow: range.endRowIndex,
          startColumn: range.startColumnIndex, endColumn: range.endColumnIndex,
        }));
      };
      let merges = (sheet.merges ?? []).filter(asks);
      let rules = (layout.conditionalFormats ?? []).filter(rule => rule.ranges.some(asks));
      let bands = (layout.bandedRanges ?? []).filter(band => asks(band.range));
      // It leaves out a zero, an empty cell with none after it in its row, and such a row.
      let trimmed = <T extends object>(list: T[], empty: (entry: T) => boolean) => list.slice(0, list.findLastIndex(entry => !empty(entry)) + 1);
      return [{
        properties: { sheetId: sheet.id, gridProperties: {
          rowCount: sheet.rowCount, columnCount: sheet.columnCount,
          ...(sheet.frozenRowCount ? { frozenRowCount: sheet.frozenRowCount } : {}),
          ...(sheet.frozenColumnCount ? { frozenColumnCount: sheet.frozenColumnCount } : {}),
          ...(layout.hideGridlines ? { hideGridlines: true } : {}),
        } },
        ...(merges.length > 0 ? { merges: merges.map(merge => gridRangeOf(sheet.id, merge)) } : {}),
        ...(rules.length > 0 ? { conditionalFormats: rules } : {}),
        ...(bands.length > 0 ? { bandedRanges: bands } : {}),
        data: ranges.map(range => {
          let rowData = trimmed(Array.from({ length: range.endRowIndex - range.startRowIndex }, (_row, r) => {
            let values = trimmed(Array.from({ length: range.endColumnIndex - range.startColumnIndex }, (_column, c) => {
              let at = key(sheet.id, range.startRowIndex + r, range.startColumnIndex + c);
              let value = this.cells.get(at) ?? null;
              let raw = this.#shown(value, "UNFORMATTED_VALUE");
              let format = this.effective.get(at) ?? this.formats.get(at);
              return {
                ...(value === null ? {} : {
                  userEnteredValue: userEnteredValue(value), formattedValue: this.#shown(value, "FORMATTED_VALUE"),
                }),
                ...(typeof raw === "number" ? { effectiveValue: { numberValue: raw } } : {}),
                ...(format ? { effectiveFormat: format } : {}),
                ...(this.formats.has(at) ? { userEnteredFormat: this.formats.get(at) } : {}),
                ...(this.runs.has(at) ? { textFormatRuns: this.runs.get(at) } : {}),
              };
            }), cell => Object.keys(cell).length === 0);
            return values.length > 0 ? { values } : {};
          }), row => !("values" in row));
          return {
            ...(range.startRowIndex ? { startRow: range.startRowIndex } : {}),
            ...(range.startColumnIndex ? { startColumn: range.startColumnIndex } : {}),
            rowMetadata: lineMetadata(range.startRowIndex, range.endRowIndex, layout.rows, 21),
            columnMetadata: lineMetadata(range.startColumnIndex, range.endColumnIndex, layout.columns, 100),
            ...(rowData.length > 0 ? { rowData } : {}),
          };
        }),
      }];
    });
    return Response.json({ ...this.#theme(), sheets });
  }

  #batch(requests: BatchRequest[]): Response {
    if (this.#inflight) {
      this.#commit(this.#inflight);
      this.#inflight = undefined;
    }
    this.batches.push(requests);
    this.beforeNextBatch?.();
    this.beforeNextBatch = undefined;
    let failure = this.nextFailure;
    this.nextFailure = undefined;
    let answer = (): Response => {
      if (failure === "quota") return Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }, { status: 429 });
      if (failure === "forbidden") return Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 });
      if (failure === "dropped") return new Response(null, { status: 503 });
      if (failure === "inflight") {
        this.#inflight = requests;
        return new Response(null, { status: 503 });
      }
      if (!this.#commit(requests)) {
        return Response.json({ error: { code: 400, status: "INVALID_ARGUMENT" } }, { status: 400 });
      }
      return failure === "lost" ? new Response(null, { status: 503 }) : Response.json({ replies: [] });
    };
    let response = answer();
    this.afterNextBatch?.();
    this.afterNextBatch = undefined;
    return response;
  }

  /** Applies every request or none, as Google does. */
  #commit(requests: BatchRequest[]): boolean {
    let state: ProviderState = {
      cells: new Map(this.cells), formats: new Map(this.formats), markers: new Map(this.markers),
      sheets: this.sheets.map(s => ({ ...s })),
    };
    try {
      for (let request of requests) this.#apply(request, state);
    } catch (error) {
      if (error instanceof Invalid) return false;
      throw error;
    }
    this.cells = state.cells;
    this.formats = state.formats;
    this.markers = state.markers;
    this.sheets = state.sheets;
    this.commits++;
    return true;
  }

  /** Refuses a request the gatekeeper should never send, recording it for `afterEach`. */
  #violation(reason: string): never {
    this.violations.push(reason);
    throw new Invalid(reason);
  }

  #sheetOf(state: ProviderState, sheetId: number): ProviderSheet {
    let sheet = state.sheets.find(s => s.id === sheetId);
    if (!sheet) throw new Invalid(`No grid with id: ${sheetId}`);
    return sheet;
  }

  #newSheetId(state: ProviderState, sheetId: unknown): number {
    if (typeof sheetId !== "number" || !Number.isInteger(sheetId) || sheetId < 0 || sheetId > MAX_SHEET_ID) {
      this.#violation(`sheet ID ${String(sheetId)} is not a non-negative 32-bit integer`);
    }
    if (state.sheets.some(s => s.id === sheetId)) throw new Invalid(`Sheet with id ${sheetId} already exists.`);
    return sheetId;
  }

  #checkTitle(state: ProviderState, title: unknown, except?: number): string {
    if (typeof title !== "string" || title.length === 0) this.#violation("a sheet has no title");
    if (title.length > 100) this.#violation("a sheet title is over 100 characters");
    if (state.sheets.some(s => s.id !== except && s.title.toLowerCase() === title.toLowerCase())) {
      throw new Invalid(`A sheet with the name "${title}" already exists.`);
    }
    return title;
  }

  // Places `sheet` at its index, moving those from there on one along.
  #place(state: ProviderState, sheet: ProviderSheet): void {
    if (sheet.index > state.sheets.length) throw new Invalid("index is past the last sheet");
    state.sheets = [...state.sheets.map(s => s.index >= sheet.index ? { ...s, index: s.index + 1 } : s), sheet];
  }

  // Rewrites every formula through `step`, as Google does; `onTarget` says whether a formula on a
  // sheet is on the step's target.
  #rewrite(state: ProviderState, step: RewriteStep, onTarget: (sheetId: number) => boolean): void {
    for (let [cell, value] of state.cells) {
      if (value === null || typeof value !== "object" || !("formula" in value)) continue;
      state.cells.set(cell, { formula: rewriteFormula(value.formula, step, onTarget(Number(cell.split(":")[0]))).text });
    }
  }

  /** Throws, as Google refuses a range, unless `range` lies within `sheet`'s grid. */
  #withinGrid(sheet: ProviderSheet, range: Required<FixtureGridRange>): void {
    if (range.endRowIndex > sheet.rowCount || range.endColumnIndex > sheet.columnCount) {
      throw new Invalid(`Range exceeds grid limits. Max rows: ${sheet.rowCount}, max columns: ${sheet.columnCount}`);
    }
  }

  /** Sets what `change` makes of the formatting of each cell of `range`, on a copy of the one held. */
  #reformat(
    state: ProviderState, range: Required<FixtureGridRange>,
    change: (format: Record<string, any>, row: number, column: number) => void,
  ): void {
    for (let row = range.startRowIndex; row < range.endRowIndex; row++) {
      for (let column = range.startColumnIndex; column < range.endColumnIndex; column++) {
        let cell = key(range.sheetId, row, column);
        let format: Record<string, any> = structuredClone(state.formats.get(cell) ?? {});
        change(format, row, column);
        if (Object.keys(format).length > 0) state.formats.set(cell, format);
        else state.formats.delete(cell);
      }
    }
  }

  #apply(request: BatchRequest, state: ProviderState): void {
    let { cells, markers } = state;
    if (request.createDeveloperMetadata) {
      let { metadataId, metadataKey, metadataValue, location, visibility } =
        request.createDeveloperMetadata.developerMetadata;
      if (markers.has(metadataId) || !location?.spreadsheet || visibility !== "PROJECT") throw new Invalid();
      markers.set(metadataId, { metadataKey, metadataValue });
    } else if (request.deleteDeveloperMetadata) {
      markers.delete(request.deleteDeveloperMetadata.dataFilter.developerMetadataLookup.metadataId);
    } else if (request.updateCells) {
      let { range, rows, fields } = request.updateCells;
      let sheet = this.#sheetOf(state, range.sheetId);
      if (fields !== "userEnteredValue" || range.endRowIndex > sheet.rowCount ||
        range.endColumnIndex > sheet.columnCount) throw new Invalid();
      for (let row = range.startRowIndex; row < range.endRowIndex; row++) {
        for (let column = range.startColumnIndex; column < range.endColumnIndex; column++) {
          // A cell `rows` leaves out is cleared.
          let entered = rows?.[row - range.startRowIndex]?.values?.[column - range.startColumnIndex]
            ?.userEnteredValue;
          let value: EnteredValue = entered?.formulaValue !== undefined ? { formula: entered.formulaValue }
            : entered?.stringValue ?? entered?.numberValue ?? entered?.boolValue ?? null;
          // Google accepts a value written into a cell a merge covers, and drops it.
          let covered = (sheet.merges ?? []).some(merge => intersection(merge, { startRow: row, endRow: row + 1, startColumn: column, endColumn: column + 1 }) &&
            !(merge.startRow === row && merge.startColumn === column));
          if (value === null || covered) cells.delete(key(sheet.id, row, column));
          else cells.set(key(sheet.id, row, column), value);
        }
      }
    } else if (request.repeatCell) {
      let { range, cell, fields } = request.repeatCell;
      this.#withinGrid(this.#sheetOf(state, range.sheetId), range);
      let paths = maskPaths(fields);
      if (paths.some(path => !path.startsWith("userEnteredFormat."))) this.#violation(`repeatCell sets ${fields}`);
      this.#reformat(state, range, format => {
        for (let path of paths) {
          let parts = path.split(".").slice(1);
          // A field the mask names that the cell leaves out is reset.
          setPath(format, parts, parts.reduce((at, part) => at?.[part], cell.userEnteredFormat));
        }
      });
    } else if (request.updateBorders) {
      let { range, ...given } = request.updateBorders;
      this.#withinGrid(this.#sheetOf(state, range.sheetId), range);
      let unknown = Object.keys(given).filter(side => !BORDER_SIDES.includes(side));
      if (unknown.length > 0) this.#violation(`updateBorders sets ${unknown.join()}`);
      // An outer edge borders the cells along it, and an inner one the cells on both its sides.
      this.#reformat(state, range, (format, row, column) => {
        let sides = {
          top: row === range.startRowIndex ? given.top : given.innerHorizontal,
          bottom: row === range.endRowIndex - 1 ? given.bottom : given.innerHorizontal,
          left: column === range.startColumnIndex ? given.left : given.innerVertical,
          right: column === range.endColumnIndex - 1 ? given.right : given.innerVertical,
        };
        for (let [side, border] of Object.entries(sides)) {
          if (border !== undefined) setPath(format, ["borders", side], border.style === "NONE" ? undefined : border);
        }
      });
      // An edge has one owner, so an outer edge set on the range clears the facing side beside it.
      let sheet = this.#sheetOf(state, range.sheetId);
      let beside = [
        ["top", "bottom", { ...range, startRowIndex: range.startRowIndex - 1, endRowIndex: range.startRowIndex }],
        ["bottom", "top", { ...range, startRowIndex: range.endRowIndex, endRowIndex: range.endRowIndex + 1 }],
        ["left", "right", { ...range, startColumnIndex: range.startColumnIndex - 1, endColumnIndex: range.startColumnIndex }],
        ["right", "left", { ...range, startColumnIndex: range.endColumnIndex, endColumnIndex: range.endColumnIndex + 1 }],
      ] as const;
      for (let [side, facing, neighbours] of beside) {
        let inside = neighbours.startRowIndex >= 0 && neighbours.startColumnIndex >= 0 &&
          neighbours.endRowIndex <= sheet.rowCount && neighbours.endColumnIndex <= sheet.columnCount;
        if (given[side] !== undefined && inside) {
          this.#reformat(state, neighbours, format => setPath(format, ["borders", facing], undefined));
        }
      }
    } else if (request.mergeCells || request.unmergeCells) {
      this.#merge(request, state);
    } else if (request.addSheet) {
      let { sheetId, title, index, gridProperties } = request.addSheet.properties;
      if (index === undefined || gridProperties?.rowCount === undefined || gridProperties.columnCount === undefined) {
        this.#violation("addSheet leaves its index or size to Google");
      }
      this.#place(state, {
        id: this.#newSheetId(state, sheetId), title: this.#checkTitle(state, title), index,
        rowCount: gridProperties.rowCount, columnCount: gridProperties.columnCount,
      });
    } else if (request.updateSheetProperties?.fields.startsWith("gridProperties.")) {
      let { properties: { sheetId, gridProperties, ...rest }, fields } = request.updateSheetProperties;
      let given = Object.keys(gridProperties);
      if (Object.keys(rest).length > 0 || fields !== given.map(field => `gridProperties.${field}`).join(",") ||
        given.some(field => field !== "frozenRowCount" && field !== "frozenColumnCount")) {
        this.#violation(`updateSheetProperties sets ${fields}`);
      }
      let sheet = this.#sheetOf(state, sheetId);
      for (let [field, rows] of [["frozenRowCount", true], ["frozenColumnCount", false]] as const) {
        let count: number | undefined = gridProperties[field];
        if (count === undefined) continue;
        if (count >= (rows ? sheet.rowCount : sheet.columnCount)) {
          throw new Invalid(`You can't freeze all visible ${rows ? "rows" : "columns"} on the sheet.`);
        }
        if ((sheet.merges ?? []).some(merge => rows
          ? merge.startRow < count! && count! < merge.endRow
          : merge.startColumn < count! && count! < merge.endColumn)) {
          throw new Invalid(`Sorry, you can't freeze ${rows ? "rows" : "columns"} which contain only part of a merged cell.`);
        }
      }
      state.sheets = state.sheets.map(s => s.id === sheet.id ? { ...s, ...gridProperties } : s);
    } else if (request.updateDimensionProperties) {
      let { range, properties, fields } = request.updateDimensionProperties;
      if (fields !== "pixelSize" || Object.keys(properties).join() !== "pixelSize") {
        this.#violation(`updateDimensionProperties sets ${fields}`);
      }
      let sheet = this.#sheetOf(state, range.sheetId);
      let rows = range.dimension === "ROWS";
      if (range.endIndex > (rows ? sheet.rowCount : sheet.columnCount)) throw new Invalid("range.endIndex is past the grid");
      let sizes = { ...(rows ? sheet.rowHeights : sheet.columnWidths) };
      for (let line = range.startIndex; line < range.endIndex; line++) sizes[line] = properties.pixelSize;
      state.sheets = state.sheets.map(s => s.id !== sheet.id ? s : { ...s, [rows ? "rowHeights" : "columnWidths"]: sizes });
    } else if (request.updateSheetProperties) {
      let { properties, fields } = request.updateSheetProperties;
      if (fields !== "title" || Object.keys(properties).join() !== "sheetId,title") {
        this.#violation("updateSheetProperties changes more than a title");
      }
      let sheet = this.#sheetOf(state, properties.sheetId);
      let title = this.#checkTitle(state, properties.title, sheet.id);
      state.sheets = state.sheets.map(s => s.id === sheet.id ? { ...s, title } : s);
      this.#rewrite(state, { kind: "rename", from: sheet.title, to: title }, () => false);
    } else if (request.duplicateSheet) {
      let { sourceSheetId, newSheetId, insertSheetIndex, newSheetName } = request.duplicateSheet;
      // Google names a copy given no name in the user's language, and puts one given no index first.
      if (insertSheetIndex === undefined || newSheetName === undefined) {
        this.#violation("duplicateSheet leaves the copy's name or position to Google");
      }
      let source = this.#sheetOf(state, sourceSheetId);
      let id = this.#newSheetId(state, newSheetId);
      let title = this.#checkTitle(state, newSheetName);
      let { protectedRanges: _protectedRanges, hidden: _hidden, ...copied } = structuredClone(source);
      this.#place(state, { ...copied, id, title, index: insertSheetIndex });
      let copies = [...cells].flatMap(([cell, value]) => {
        let [sheetId, row, column] = cell.split(":").map(Number);
        return sheetId === source.id ? [[key(id, row, column), value] as const] : [];
      });
      for (let [cell, value] of copies) {
        cells.set(cell, value !== null && typeof value === "object" && "formula" in value
          ? { formula: rewriteFormula(value.formula, { kind: "duplicate", title: source.title, newTitle: title }, true).text }
          : value);
      }
      // A copy's own entries, visited as they are added, are on another sheet.
      for (let [cell, format] of state.formats) {
        let [sheetId, row, column] = cell.split(":").map(Number);
        if (sheetId === source.id) state.formats.set(key(id, row, column), structuredClone(format));
      }
    } else if (request.deleteSheet) {
      let sheet = this.#sheetOf(state, request.deleteSheet.sheetId);
      if (!sheet.hidden && state.sheets.filter(s => !s.hidden).length === 1) {
        throw new Invalid("You can't remove all the visible sheets in a document.");
      }
      state.sheets = state.sheets.flatMap(s =>
        s.id === sheet.id ? [] : [s.index > sheet.index ? { ...s, index: s.index - 1 } : s]);
      for (let held of [cells, state.formats]) {
        for (let cell of held.keys()) {
          if (Number(cell.split(":")[0]) === sheet.id) held.delete(cell);
        }
      }
    } else if (request.insertDimension || request.deleteDimension) {
      this.#dimension(request, state);
    } else {
      this.#violation(`unexpected request ${Object.keys(request).join()}`);
    }
  }

  /**
   * Merges or unmerges the cells of a range, as a scratch spreadsheet did: a merge whole, by row or
   * by column keeps each block's top-left value, clears the others' and gives them its formatting,
   * and replaces the merges the range holds whole; an unmerge restores nothing.
   */
  #merge(request: BatchRequest, state: ProviderState): void {
    let { range, mergeType } = request.mergeCells ?? request.unmergeCells;
    let sheet = this.#sheetOf(state, range.sheetId);
    this.#withinGrid(sheet, range);
    let rect = {
      startRow: range.startRowIndex, endRow: range.endRowIndex, startColumn: range.startColumnIndex, endColumn: range.endColumnIndex,
    };
    let blocks: Rect[] = [rect];
    if (request.mergeCells) {
      if (!["MERGE_ALL", "MERGE_ROWS", "MERGE_COLUMNS"].includes(mergeType)) this.#violation(`mergeType ${mergeType}`);
      if (mergeType === "MERGE_ROWS") {
        blocks = Array.from({ length: rect.endRow - rect.startRow }, (_, i) => ({ ...rect, startRow: rect.startRow + i, endRow: rect.startRow + i + 1 }));
      } else if (mergeType === "MERGE_COLUMNS") {
        blocks = Array.from({ length: rect.endColumn - rect.startColumn }, (_, i) => ({ ...rect, startColumn: rect.startColumn + i, endColumn: rect.startColumn + i + 1 }));
      }
    }
    let held = sheet.merges ?? [];
    if (held.some(merge => intersection(merge, rect) && !blocks.some(block => holds(block, merge)))) {
      throw new Invalid("You must select all cells in a merged range to merge or unmerge them.");
    }
    let merges = held.filter(merge => !holds(rect, merge));
    if (request.mergeCells) {
      for (let [rows, frozen] of [[true, sheet.frozenRowCount ?? 0], [false, sheet.frozenColumnCount ?? 0]] as const) {
        if (blocks.some(block => rows ? block.startRow < frozen && frozen < block.endRow
          : block.startColumn < frozen && frozen < block.endColumn)) {
          throw new Invalid(`You can't merge frozen and non-frozen ${rows ? "rows" : "columns"}.`);
        }
      }
      for (let block of blocks) {
        let head = state.formats.get(key(sheet.id, block.startRow, block.startColumn));
        for (let row = block.startRow; row < block.endRow; row++) {
          for (let column = block.startColumn; column < block.endColumn; column++) {
            if (row === block.startRow && column === block.startColumn) continue;
            state.cells.delete(key(sheet.id, row, column));
            if (head) state.formats.set(key(sheet.id, row, column), structuredClone(head));
            else state.formats.delete(key(sheet.id, row, column));
          }
        }
      }
      merges.push(...blocks);
    }
    state.sheets = state.sheets.map(s => s.id === sheet.id ? { ...s, merges } : s);
  }

  /** Inserts or deletes rows or columns, moving cells and rewriting formulas as Google does. */
  #dimension(request: BatchRequest, state: ProviderState): void {
    let inserting = request.insertDimension !== undefined;
    let { range, inheritFromBefore } = request.insertDimension ?? request.deleteDimension;
    let sheet = this.#sheetOf(state, range.sheetId);
    let rows = range.dimension === "ROWS";
    if (!rows && range.dimension !== "COLUMNS") this.#violation(`unknown dimension ${range.dimension}`);
    let size = rows ? sheet.rowCount : sheet.columnCount;
    let { startIndex: start, endIndex: end } = range;
    let count = end - start;
    if (!(count > 0) || start < 0) this.#violation("a dimension range is empty");
    if (inserting) {
      if (start > size) throw new Invalid(`range.startIndex is larger than current grid size (${size})`);
      if (start === size && inheritFromBefore !== true) {
        this.#violation(`range.startIndex must be less than the grid size (${size}) if inheritFromBefore is false.`);
      }
    } else {
      if (end > size) throw new Invalid("range.endIndex is past the grid");
      if (count >= size) throw new Invalid(`You can't delete all the ${rows ? "rows" : "columns"} on the sheet.`);
      if (size - count <= ((rows ? sheet.frozenRowCount : sheet.frozenColumnCount) ?? 0)) {
        throw new Invalid(`You can't delete all the ${rows ? "rows" : "columns"} on the sheet that aren't frozen.`);
      }
    }
    // Formats move with their cells; inserted lines are left unformatted.
    let moved = <T>(held: Map<string, T>) => new Map([...held].flatMap(([cell, value]) => {
      let [sheetId, row, column] = cell.split(":").map(Number);
      if (sheetId !== sheet.id) return [[cell, value] as const];
      let line = rows ? row : column;
      if (!inserting && line >= start && line < end) return [];
      let to = line < start ? line : inserting ? line + count : line - count;
      return [[rows ? key(sheetId, to, column) : key(sheetId, row, to), value] as const];
    }));
    state.cells = moved(state.cells);
    state.formats = moved(state.formats);
    let grown = inserting ? count : -count;
    // A merge or the frozen lines grow by lines inserted within them and move by lines inserted
    // before them, and shrink by lines deleted from them; a merge left one cell is gone.
    let shifted = (position: number, edge: "start" | "end") => inserting
      ? position > start || (edge === "start" && position === start) ? position + count : position
      : position - Math.max(0, Math.min(end, position) - start);
    let merges = (sheet.merges ?? []).flatMap(merge => {
      let kept = rows
        ? { ...merge, startRow: shifted(merge.startRow, "start"), endRow: shifted(merge.endRow, "end") }
        : { ...merge, startColumn: shifted(merge.startColumn, "start"), endColumn: shifted(merge.endColumn, "end") };
      return (kept.endRow - kept.startRow) * (kept.endColumn - kept.startColumn) > 1 ? [kept] : [];
    });
    let frozen = (rows ? sheet.frozenRowCount : sheet.frozenColumnCount) ?? 0;
    // Inserted lines take the size of the line before them, or with `inheritFromBefore` false of
    // the line after.
    let sizes = rows ? sheet.rowHeights : sheet.columnWidths;
    let resized: Record<number, number> = {};
    let copied = sizeOf(sheet, rows, inheritFromBefore ? start - 1 : start);
    for (let line = 0; line < size + grown; line++) {
      let from = line < start ? line : inserting ? line < end ? undefined : line - count : line + count;
      let held = from === undefined ? copied : sizes?.[from];
      if (held !== undefined && held !== (rows ? 21 : 100)) resized[line] = held;
    }
    let layout = {
      merges,
      [rows ? "frozenRowCount" : "frozenColumnCount"]: inserting
        ? frozen > start ? frozen + count : frozen
        : shifted(frozen, "end"),
      [rows ? "rowHeights" : "columnWidths"]: resized,
    };
    state.sheets = state.sheets.map(s => s.id !== sheet.id ? s
      : rows ? { ...s, ...layout, rowCount: s.rowCount + grown } : { ...s, ...layout, columnCount: s.columnCount + grown });
    this.#rewrite(state, {
      kind: inserting ? "insert" : "delete", title: sheet.title, axis: rows ? "rows" : "columns", start, count,
    }, sheetId => sheetId === sheet.id);
  }
}

function hooks() {
  return env.TEST_HOOKS.getByName("hooks");
}

let facetCount = 0;

type SheetsCalls = {
  call(method: string, args: unknown[]): Promise<{
    value?: unknown; error?: string; actionId?: number; action?: ActionDescription;
    observations: string[];
  }>;
  apply(actionId: number): Promise<string | null>;
  reject(actionId: number): Promise<{ restart?: boolean } | null>;
  autoApprovable(): Promise<ActionKind[]>;
  orphan(actionId: number): Promise<void>;
  /** The markers earlier batches left, as stored. */
  markers(): Promise<(MarkerEntry | number)[]>;
  /** Stores the markers earlier batches left, as entries or bare IDs. */
  seedMarkers(entries: (MarkerEntry | number)[]): Promise<void>;
};

/** How a run reaches the spreadsheet, and what it changes in what the suite asserts. */
type Run = {
  name: string;
  /** Calls through a fresh session each time, over a gatekeeper's own storage. */
  gatekeeper(): ReturnType<typeof bound>;
  /** The fields a card shows before the editor's own. */
  file: ActionField[];
  /** A kind as the run's binding labels it. */
  kind(kind: ActionKind): ActionKind;
  /** What a fresh session observes before its call's own reads. */
  opened: string[];
  /** The catalog of a binding to the spreadsheet whose Sheets kinds are `kinds`. */
  catalog(kinds: ActionKind[]): ActionKind[];
  /** The refusal of an approval out of order, given the earlier change's number. */
  outOfOrder(earlier: number): string;
  /**
   * The refusal of a change the account cannot make, and how many reads it observed before: a
   * Drive binding proves the file editable before it reads anything of it.
   */
  cannotEdit: { error: string; observed: number };
  /** Prepares each test: the Drive run serves Drive beside Sheets, and grants the account it. */
  setUp?(): Promise<void>;
};

/** The calls a test makes, through what a run supplies. */
function bound(facet: string, through: SheetsCalls) {
  let call = async (method: string, ...args: unknown[]) => through.call(method, args);
  let update = (changes: SheetChange[]) => call("updateSpreadsheet", changes);
  return {
    facet,
    call,
    update,
    queued: async (changes: SheetChange[]) => {
      let outcome = await update(changes);
      if (outcome.error !== undefined) throw new Error(outcome.error);
      if (outcome.actionId === undefined) throw new Error("updateSpreadsheet queued nothing");
      return outcome;
    },
    read: async (range: string, valueMode?: SpreadsheetValueMode) =>
      (await call("readRange", range, ...(valueMode ? [{ valueMode }] : []))).value as SpreadsheetRange,
    formats: async (range: string) => {
      let outcome = await call("readFormats", range);
      if (outcome.error !== undefined) throw new Error(outcome.error);
      return outcome.value as unknown as SpreadsheetFormats;
    },
    info: async () => (await call("getSpreadsheet")).value as SpreadsheetInfo,
    apply: through.apply,
    reject: through.reject,
    autoApprovable: through.autoApprovable,
    seedMarkers: through.seedMarkers,
    markers: through.markers,
    /** Moves each stored marker's last send back by the retention window, as if it had passed. */
    passWindow: async () => through.seedMarkers((await through.markers()).map(entry =>
      typeof entry === "number" ? entry : { ...entry, sentAt: entry.sentAt - MARKER_RETENTION_MS })),
    orphan: through.orphan,
  };
}

/** The spreadsheet bound directly. */
const STANDALONE: Run = {
  name: "bound directly",
  gatekeeper() {
    let facet = `sheets-${++facetCount}`;
    return bound(facet, {
      call: (method, args) => hooks().callSheets(facet, method as never, args),
      apply: actionId => hooks().applySheets(facet, actionId),
      reject: actionId => hooks().rejectSheets(facet, actionId),
      autoApprovable: () => hooks().sheetsAutoApprovable(facet),
      orphan: actionId => hooks().orphanSheetsClaim(facet, actionId),
      markers: () => hooks().sheetsMarkers(facet),
      seedMarkers: entries => hooks().seedSheetsMarkers(facet, entries),
    });
  },
  file: [],
  kind: kind => kind,
  opened: [],
  catalog: kinds => kinds,
  outOfOrder: earlier =>
    `Google Sheets changes apply in the order they were queued. Approve or reject change ${earlier} first.`,
  cannotEdit: {
    error: 'The connected Google account can view "Budget" but not edit it, so no change to it can be queued.',
    observed: 1,
  },
};

/** A read and write Drive binding to the spreadsheet alone. */
const DRIVE_FILE = { scope: { kind: "file", fileId: "sheet-1" }, access: "write" } as const;
/** The name Drive gives the spreadsheet's file. */
const FILE_NAME = "Budget 2026";
/** Where a Drive binding keeps the spreadsheet's markers and applied changes. */
const DRIVE_STATE = `${SHEETS_STATE_PREFIX}sheet-1`;

/** The spreadsheet's state as a Drive binding stores it. */
type DriveSheetsState = { markers: (MarkerEntry | number)[]; applied: number[]; queued: number[]; at: number };

async function driveState(facet: string): Promise<DriveSheetsState | undefined> {
  let json = await hooks().driveStored(facet, DRIVE_FILE, DRIVE_STATE);
  return json === null ? undefined : JSON.parse(json) as DriveSheetsState;
}

/** The spreadsheet opened from a read and write Drive binding to its file. */
const THROUGH_DRIVE: Run = {
  name: "opened from a read and write Drive binding",
  gatekeeper() {
    let facet = `drive-sheets-${++facetCount}`;
    return bound(facet, {
      call: (method, args) => hooks().callDriveNative(
        facet, DRIVE_FILE, "openGoogleSheet", "sheet-1", method, args),
      apply: actionId => hooks().applyDrive(facet, DRIVE_FILE, actionId),
      reject: actionId => hooks().rejectDriveEdit(facet, DRIVE_FILE, actionId),
      // An exact-file binding learns which editor its file has when it describes it.
      autoApprovable: async () => {
        await hooks().describeDrive(facet, DRIVE_FILE);
        return hooks().driveAutoApprovable(facet, DRIVE_FILE);
      },
      orphan: actionId => hooks().orphanDriveClaim(facet, DRIVE_FILE, actionId),
      markers: async () => (await driveState(facet))?.markers ?? [],
      seedMarkers: async markers => hooks().writeDriveStored(facet, DRIVE_FILE, DRIVE_STATE,
        JSON.stringify({
          ...await driveState(facet) ?? { applied: [], queued: [], at: Date.now() }, markers,
        })),
    });
  },
  file: [
    { label: "File", kind: "inline", value: "sheet-1" },
    { label: "File name", kind: "inline", value: FILE_NAME },
  ],
  kind: ({ tag, label }) => ({ tag, label: `${label}, in any spreadsheet this connection reaches` }),
  opened: ["Check current metadata for Drive file sheet-1 and open it as a Google Sheet."],
  catalog: kinds => [
    { tag: "driveComments", label: "Drive comments" }, { tag: "driveRenames", label: "Drive renames" },
    ...kinds.map(kind => THROUGH_DRIVE.kind(kind)),
  ],
  outOfOrder: () => EDIT_OUT_OF_ORDER,
  cannotEdit: { error: "The connected Google account cannot edit that file.", observed: 0 },
  async setUp() {
    SheetsProvider.companions = [new DriveFiles({
      "sheet-1": {
        name: FILE_NAME, mimeType: SHEET_MIME, parents: ["my-root"],
        canEdit: () => current?.canEdit ?? true,
      },
    })];
    await hooks().setDriveGrants([GOOGLE_DRIVE_RESOURCE.urlPattern, DRIVE_WRITES_GRANT]);
  },
};

/**
 * Engine behaviour is the same whichever way the spreadsheet is reached, so these suites run on
 * both. The stored-layout cases read and seed the bound spreadsheet's own storage, and run on it
 * alone.
 */
const RUNS = [STANDALONE, THROUGH_DRIVE];

/** A Sheets gatekeeper over its own storage, reached as `run` reaches it. */
function gatekeeper(run: Run = STANDALONE) {
  return run.gatekeeper();
}

/** Sets `run` up for each test of the suite that calls this. */
function useRun(run: Run): void {
  if (!run.setUp) return;
  beforeEach(() => run.setUp!());
  afterEach(() => { SheetsProvider.companions = []; });
}

function budget(sheets: ProviderSheet[] = [sheetMeta(0, "Sales"), sheetMeta(7, "Q3 Plan", { index: 1, rowCount: 10, columnCount: 4 })]) {
  current = new SheetsProvider(sheets, {
    "Sales!A1": "Region", "Sales!B1": "Total",
    "Sales!A2": "EMEA", "Sales!B2": 4, "Sales!C2": "=B2*2",
    "Sales!A3": "APAC", "Sales!B3": 5,
  }).install();
  return current;
}

/** The marker a batch creates. */
function markerOf(batch: BatchRequest[]): number {
  return batch[0].createDeveloperMetadata.developerMetadata.metadataId;
}

/** The markers a batch deletes, in order. */
function deletedBy(batch: BatchRequest[]): number[] {
  return batch.flatMap(request =>
    request.deleteDeveloperMetadata ? [request.deleteDeveloperMetadata.dataFilter.developerMetadataLookup.metadataId] : []);
}

/** The `updateCells` requests of a batch, without its marker requests. */
function cellRequests(batch: BatchRequest[]): BatchRequest[] {
  return batch.filter(request => request.updateCells);
}

/** The requests of a batch that change the spreadsheet, without its marker requests. */
function changeRequests(batch: BatchRequest[]): BatchRequest[] {
  return batch.filter(request => !request.createDeveloperMetadata && !request.deleteDeveloperMetadata);
}

/** How many value reads the provider has answered. */
function valueReads(provider: SheetsProvider): number {
  return provider.requests.filter(url => url.pathname.includes("/values:")).length;
}

/** Durable Object KV held in memory, as far as a journal uses it. */
function memoryKv() {
  let entries = new Map<string, unknown>();
  return {
    get: <T>(name: string) => entries.get(name) as T | undefined,
    put: <T>(name: string, value: T) => void entries.set(name, structuredClone(value)),
    delete: (name: string) => void entries.delete(name),
    list: <T>({ prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit?: number }) =>
      [...entries]
        .filter(([name]) => name.startsWith(prefix) && (startAfter === undefined || name > startAfter))
        .toSorted(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .slice(0, limit ?? Infinity) as [string, T][],
  };
}

async function sha256(text: string): Promise<string> {
  let digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A batch writing `[id, "done"]` to Sales!B2:C2 as a queue that guarded only cells it wrote
 * journaled it: its guard a digest of the title and size of each sheet it writes to and of
 * `entered`, those cells as entered, naming no cells.
 */
async function cellsOnlyBatch(id: number, entered: SheetCellInput[]) {
  return {
    changes: [{
      op: "writeCells" as const, sheetId: 0, rect: { startRow: 1, endRow: 2, startColumn: 1, endColumn: 3 },
      values: [[id, "done"]],
    }],
    sheets: { 0: "Sales" },
    marker: { id, token: `token-${id}` },
    // Digested as the guard digests a formula: tagged, its whitespace dropped.
    guard: {
      sha256: await sha256(JSON.stringify([[[0, "Sales", 20, 6]], [entered.map(value =>
        typeof value === "string" && value.startsWith("=") ? ["f", value.replaceAll(" ", "")] : value)]])),
      after: [],
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  let violations = current?.violations ?? [];
  current = undefined;
  expect(violations).toEqual([]);
});

describe.each(RUNS)("Google Sheets changes ($name)", run => {
  useRun(run);

  it("queues literal values as an auto-approvable edit, shows them in reads, and writes them with a marker", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);

    let { actionId, action, value, observations } = await sheets.queued([
      { op: "writeCells", range: "Sales!B2:C2", values: [[6, "done"]] },
    ]);

    expect(value).toBeUndefined();
    expect(observations).toEqual(
      [...run.opened, 'Read the cells 1 change(s) write in "Budget" to queue them.']);
    expect(action).toMatchObject({
      title: 'Edit "Sales"',
      description: 'In "Sales", set B2:C2 to the values below.',
      autoApprovable: true,
      actionKind: run.kind({ tag: "editSheetValues", label: "Sheet value edits" }),
      descriptionIsComplete: true,
      fields: [...run.file, { label: "Values", kind: "inline", value: '[6,"done"]' }],
    });
    expect(await sheets.autoApprovable()).toEqual(run.catalog(AUTO_APPROVABLE));
    expect(provider.get("Sales!B2")).toBe(4);

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(provider.batches).toHaveLength(1);
    let [create, ...rest] = provider.batches[0];
    expect(create).toEqual({
      createDeveloperMetadata: {
        developerMetadata: {
          metadataId: expect.any(Number), metadataKey: "gadgets.write", metadataValue: expect.any(String),
          location: { spreadsheet: true }, visibility: "PROJECT",
        },
      },
    });
    expect(rest).toEqual([{
      updateCells: {
        range: { sheetId: 0, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 1, endColumnIndex: 3 },
        rows: [{ values: [{ userEnteredValue: { numberValue: 6 } }, { userEnteredValue: { stringValue: "done" } }] }],
        fields: "userEnteredValue",
      },
    }]);
    expect(provider.get("Sales!B2")).toBe(6);
    expect(provider.get("Sales!C2")).toBe("done");
    expect((await sheets.read("Sales!A2:C2")).values).toEqual([["EMEA", "6", "done"]]);
  });

  it("shows queued values as entered in each mode, and a result only Google can compute as pending", async () => {
    let provider = budget();
    provider.results["=B3*2"] = 10;
    provider.set("Sales!E3", "=B3*2");
    let sheets = gatekeeper(run);
    await sheets.queued([
      { op: "writeCells", range: "Sales!B2:D2", values: [[6, true, "=sum(sales!b2:b3)"]] },
      { op: "clearRange", range: "Sales!A3:B3" },
    ]);

    expect(await sheets.read("Sales!A2:D3", "formula")).toEqual({
      range: "Sales!A2:D3", values: [["EMEA", 6, true, "=sum(Sales!B2:B3)"], [null, null, null, null]],
    });
    expect(await sheets.read("Sales!A2:D3", "raw")).toEqual({
      range: "Sales!A2:D3", values: [["EMEA", 6, true, null], [null, null, null, null]], pendingCells: ["D2"],
    });
    expect(await sheets.read("Sales!A2:D3")).toEqual({
      range: "Sales!A2:D3",
      values: [["EMEA", null, null, null], [null, null, null, null]],
      pendingCells: ["B2", "C2", "D2"],
    });
    // Cells no change writes read as saved, even a formula's result that depends on a queued cell.
    expect(await sheets.read("Sales!A1:B1")).toEqual({ range: "Sales!A1:B1", values: [["Region", "Total"]] });
    expect((await sheets.read("Sales!E3", "raw")).values).toEqual([[10]]);
    expect(provider.get("Sales!A3")).toBe("APAC");
  });

  it("queues a batch with a spreadsheet-only formula as an auto-approvable edit, written as Google stores it", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);

    let { actionId, action } = await sheets.queued([
      { op: "writeCells", range: "sales!d2:d3", values: [["=sum(sales!b2:c2)"], [null]] },
      { op: "clearRange", range: "'Q3 Plan'!A1:B2" },
    ]);

    expect(action).toMatchObject({
      title: "Edit 2 sheets",
      autoApprovable: true,
      actionKind: run.kind(EDIT_SPREADSHEET),
      fields: [
        ...run.file,
        { label: "Change 1: Values", kind: "text", value: '["=sum(Sales!B2:C2)"]\n[null]' },
        { label: "Change 1: Formulas", kind: "inline", value: "D2: =sum(Sales!B2:C2)" },
      ],
    });
    expect(action!.description).toContain(
      "Makes 2 changes, all or none of which are applied:\n\n" +
      '1. In "Sales", set D2:D3 to the values below\n' +
      '2. In "Q3 Plan", clear the contents of A1:B2, keeping their formatting');
    expect(await sheets.autoApprovable()).toEqual(run.catalog(AUTO_APPROVABLE));

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(cellRequests(provider.batches[0])).toEqual([
      {
        updateCells: {
          range: { sheetId: 0, startRowIndex: 1, endRowIndex: 3, startColumnIndex: 3, endColumnIndex: 4 },
          rows: [{ values: [{ userEnteredValue: { formulaValue: "=sum(Sales!B2:C2)" } }] }, { values: [{}] }],
          fields: "userEnteredValue",
        },
      },
      {
        updateCells: {
          range: { sheetId: 7, startRowIndex: 0, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2 },
          fields: "userEnteredValue",
        },
      },
    ]);
    expect(provider.get("Sales!D2")).toEqual({ formula: "=sum(Sales!B2:C2)" });
  });

  it("queues a formula calling a function it does not know, which may wrap a fetch, for approval", async () => {
    budget();
    let sheets = gatekeeper(run);

    for (let formula of ["=MYFETCH(B2)", '=HYPERLINK("https://example.com/?" & B2)']) {
      let { action } = await sheets.queued([{ op: "writeCells", range: "Sales!D2", values: [[formula]] }]);
      expect(action, formula).toMatchObject({ autoApprovable: false, actionKind: run.kind(UPDATE_SPREADSHEET) });
    }
  });

  it("names a sheet exactly when the description cannot, and quotes a formula with a line break", async () => {
    budget([sheetMeta(0, "Sales"), sheetMeta(3, "Sheet_1", { index: 1 }), sheetMeta(4, "Sheet1", { index: 2 })]);
    let sheets = gatekeeper(run);

    let { action } = await sheets.queued([
      { op: "writeCells", range: "Sheet_1!A1:B1", values: [["=1+\nB1: =2", "=A1"]] },
      { op: "clearRange", range: "Sheet1!A1" },
    ]);

    expect(action!.description).toContain(
      '1. In "Sheet1", set A1:B1 to the values below\n2. In "Sheet1", clear the contents of A1');
    expect(action!.fields).toEqual([
      ...run.file,
      { label: "Change 1: Sheet", kind: "inline", value: "Sheet_1" },
      { label: "Change 1: Values", kind: "inline", value: '["=1+\\nB1: =2","=A1"]' },
      { label: "Change 1: Formulas", kind: "text", value: 'A1: "=1+\\nB1: =2"\nB1: =A1' },
    ]);
  });

  it("names a sheet whose title hides a character, and keeps any line separator on one line", async () => {
    budget([sheetMeta(0, "Sales"), sheetMeta(5, "Sales\u200b", { index: 1 })]);
    let sheets = gatekeeper(run);

    let { action } = await sheets.queued([
      { op: "writeCells", range: "'Sales\u200b'!A1:B1", values: [["=1+\u2028B1: =2", "x\u2029y"]] },
    ]);

    expect(action!.fields).toEqual([
      ...run.file,
      // The kit shows a title it cannot write out plainly as JSON.
      { label: "Sheet", kind: "json", value: '"Sales\\u200b"' },
      { label: "Values", kind: "inline", value: '["=1+\\u2028B1: =2","x\\u2029y"]' },
      { label: "Formulas", kind: "inline", value: 'A1: "=1+\\u2028B1: =2"' },
    ]);
  });

  it("refuses a collaborator's edit to any cell of a batch's changes, whatever their sizes", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    // Google answers the reads of these out of order, and each must still guard its own cells.
    let { actionId } = await sheets.queued([
      { op: "writeCells", range: "Sales!A9", values: [[1]] },
      { op: "writeCells", range: "Sales!B2:D4", values: [[1, 2, 3], [4, 5, 6], [7, 8, 9]] },
    ]);

    provider.set("Sales!C3", "edited");

    expect(await sheets.apply(actionId!)).toBe(
      CHANGED);
    expect(provider.batches).toEqual([]);
    expect(provider.get("Sales!C3")).toBe("edited");
  });

  it("refuses a collaborator-edited cell's overwrite without writing, but not an edit elsewhere", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let blocked = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[7]] }]);

    provider.set("Sales!A9", "note");
    provider.set("Sales!B2", 5);

    expect(await sheets.apply(blocked.actionId!)).toBe(
      CHANGED);
    expect(provider.batches).toEqual([]);
    expect(provider.get("Sales!B2")).toBe(5);

    let other = await sheets.queued([{ op: "writeCells", range: "Sales!B3", values: [[9]] }]);
    provider.set("Sales!A9", "another note");
    expect(await sheets.apply(other.actionId!)).toBeNull();
    expect(provider.get("Sales!B3")).toBe(9);
  });

  it("applies changes in order, the later one overwriting what the earlier one wrote", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let first = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    let second = await sheets.queued([{ op: "writeCells", range: "Sales!B2:B3", values: [[7], [8]] }]);

    expect(await sheets.apply(second.actionId!)).toBe(run.outOfOrder(first.actionId!));
    expect(provider.batches).toEqual([]);

    expect(await sheets.apply(first.actionId!)).toBeNull();
    expect(await sheets.apply(second.actionId!)).toBeNull();
    expect([provider.get("Sales!B2"), provider.get("Sales!B3")]).toEqual([7, 8]);
  });

  it("fails a change built on cells an earlier change was to write but did not, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let failed = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    let rejected = await sheets.queued([{ op: "writeCells", range: "Sales!C2", values: [[7]] }]);
    let later = await sheets.queued([{ op: "writeCells", range: "Sales!B2:C2", values: [[8, 9]] }]);

    provider.set("Sales!B2", "edited");
    expect(await sheets.apply(failed.actionId!)).toBe(
      CHANGED);
    await sheets.reject(rejected.actionId!);

    expect(await sheets.apply(later.actionId!)).toBe(
      `This change no longer applies: it builds on change ${failed.actionId}, which was not applied.`);
    expect(provider.batches).toEqual([]);
    expect(provider.get("Sales!B2")).toBe("edited");
  });

  it("guards cells an earlier applied change wrote against a collaborator's edit since", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let first = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [["=A1 + 1"]] }]);
    let second = await sheets.queued([{ op: "writeCells", range: "Sales!B2:B3", values: [[7], [8]] }]);
    expect(await sheets.apply(first.actionId!)).toBeNull();

    provider.set("Sales!B2", "edited");
    expect(await sheets.apply(second.actionId!)).toBe(
      CHANGED);
    expect(provider.get("Sales!B2")).toBe("edited");
  });

  it.each([
    ["respaced text", "=order 123", "=order123"],
    ["text retyped as a formula", "=1", { formula: "=1" }],
    ["an error value retyped as text", { error: "REF" }, "#REF!"],
  ] as const)("refuses to overwrite %s, which formula-mode reads cannot tell apart", async (_case, was, edited) => {
    let provider = budget();
    provider.enter("Sales!B2", was);
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[7]] }]);

    provider.enter("Sales!B2", edited);

    expect(await sheets.apply(actionId!)).toBe(CHANGED);
    expect(provider.batches).toEqual([]);
    expect(provider.get("Sales!B2")).toEqual(edited);
  });

  it("overwrites a formula whose whitespace Google dropped since the change was queued", async () => {
    let [stored, later] = WHITESPACE_DRIFT;
    let provider = budget();
    provider.set("Sales!B2", stored);
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[7]] }]);

    provider.set("Sales!B2", later);

    expect(await sheets.apply(actionId!)).toBeNull();
    expect(provider.get("Sales!B2")).toBe(7);
  });

  it("asks for a restart only when rejecting a change that later ones were built on", async () => {
    budget();
    let sheets = gatekeeper(run);
    let first = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    let second = await sheets.queued([{ op: "writeCells", range: "Sales!B3", values: [[7]] }]);

    expect(await sheets.reject(first.actionId!)).toEqual({ restart: true });
    expect(await sheets.reject(second.actionId!)).toBeNull();
  });

  it("reports a queued change whose sheet is gone, blocks more changes, and fails it without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "'Q3 Plan'!A1", values: [["x"]] }]);

    provider.sheets = provider.sheets.filter(s => s.id !== 7);
    provider.mergeReads = [];

    let conflict = `Queued change ${actionId} no longer applies, so it and the changes queued after it ` +
      "are not shown: change 1 (writeCells): the spreadsheet has no sheet with ID 7.";
    expect((await sheets.info()).queuedChangeConflict).toBe(conflict);
    expect((await sheets.read("Sales!A1")).queuedChangeConflict).toBe(conflict);
    let more = await sheets.update([{ op: "writeCells", range: "Sales!A1", values: [["y"]] }]);
    expect(more.error).toBe(`${conflict} No more changes can be queued until it is rejected.`);
    expect(more.actionId).toBeUndefined();

    expect(await sheets.apply(actionId!)).toBe(
      "This change no longer applies: change 1 (writeCells): the spreadsheet has no sheet with ID 7.");
    expect(provider.batches).toEqual([]);
    // The metadata read, the range read and the approval each read the merges beside the metadata,
    // naming the gone sheet. Google refuses that, and with no sheet left to read the merges of, none is
    // read again. Queuing reads the merges after the metadata, of the sheet it names.
    expect(provider.mergeReads).toEqual([[7], [7], [0], [7]]);
  });

  it("reads every sheet's merges with spreadsheets.get while changes are queued and the grant may only read", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);
    await sheets.queued([{ op: "writeCells", range: "Sales!A1", values: [["Area"]] }]);
    provider.readOnlyGrant = true;
    provider.requests = [];

    expect((await sheets.info()).queuedChangeConflict).toBeUndefined();
    expect(await sheets.read("Sales!A1:B1")).toMatchObject({ values: [["Area", "Total"]] });
    expect(await sheets.formats("Sales!B3:D5")).toMatchObject({ merges: ["C4:E6"] });
    // Each read tries the read by sheet ID, then reads the merges of every sheet.
    let merges = provider.requests.filter(url => url.searchParams.get("fields") === "sheets(properties(sheetId),merges)");
    expect(merges.map(url => url.pathname.endsWith(":getByDataFilter") ? "byId" : "all"))
      .toEqual(["byId", "all", "byId", "all", "byId", "all"]);
  });

  it("asks for no merges of a sheet a queued batch adds", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);
    await sheets.queued([{ op: "addSheet", title: "New" }]);
    await sheets.queued([
      { op: "writeCells", range: "New!A1", values: [["x"]] },
      { op: "writeCells", range: "Sales!A1", values: [["y"]] },
    ]);
    provider.mergeReads = [];

    expect((await sheets.info()).sheets.map(sheet => sheet.title)).toEqual(["Sales", "Q3 Plan", "New"]);
    expect((await sheets.read("New!A1")).values).toEqual([["x"]]);
    expect(provider.mergeReads).toEqual([[0], [0]]);
  });

  it("reads again the merges of the sheets a change acts on that are left when another is gone", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([
      { op: "writeCells", range: "Sales!A1", values: [["x"]] },
      { op: "writeCells", range: "'Q3 Plan'!A1", values: [["y"]] },
    ]);

    provider.sheets = provider.sheets.filter(s => s.id !== 7);
    provider.mergeReads = [];

    expect(await sheets.apply(actionId!)).toBe(
      "This change no longer applies: change 2 (writeCells): the spreadsheet has no sheet with ID 7.");
    expect(provider.mergeReads).toEqual([[0, 7], [0]]);
    expect(provider.batches).toEqual([]);
  });

  it("finds a write whose response was lost landed by its marker, sending it once", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    provider.nextFailure = "lost";

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(provider.batches).toHaveLength(1);
    expect(provider.commits).toBe(1);
    let markerId = provider.batches[0][0].createDeveloperMetadata.developerMetadata.metadataId;
    expect(provider.requests.some(url => url.pathname.endsWith(`/developerMetadata/${markerId}`))).toBe(true);
    expect(provider.get("Sales!B2")).toBe(6);
  });

  it("resends a dropped write exactly as first sent, and it lands once", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    provider.nextFailure = "dropped";

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(provider.batches).toHaveLength(2);
    expect(provider.batches[1]).toEqual(provider.batches[0]);
    expect(provider.commits).toBe(1);
    expect(provider.get("Sales!B2")).toBe(6);
  });

  it("does not apply a write twice when the first send commits after its resend was sent", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    provider.nextFailure = "inflight";

    expect(await sheets.apply(actionId!)).toBeNull();

    // The resend carries the same marker, so Google refuses it once the first send commits.
    expect(provider.batches).toHaveLength(2);
    expect(provider.batches[1]).toEqual(provider.batches[0]);
    expect(provider.commits).toBe(1);
    expect(provider.get("Sales!B2")).toBe(6);
  });

  it("records an unknown outcome for a dropped write it can no longer resend, holding later changes until it can no longer land", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let first = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    provider.nextFailure = "dropped";
    provider.afterNextBatch = () => provider.set("Sales!B2", 5);

    expect(await sheets.apply(first.actionId!)).toBe(APPLY_OUTCOME_UNKNOWN_MESSAGE);
    expect(provider.batches).toHaveLength(1);
    expect(provider.commits).toBe(0);
    let lost = markerOf(provider.batches[0]);
    let [entry] = await sheets.markers() as MarkerEntry[];
    expect(entry).toEqual({ id: lost, sentAt: expect.any(Number), unknown: true });

    // Rejected, it no longer blocks queueing, but its write may still land over the next change's.
    await sheets.reject(first.actionId!);
    let second = await sheets.queued([{ op: "writeCells", range: "Sales!B3", values: [[7]] }]);
    expect(await sheets.apply(second.actionId!)).toBe(
      "An earlier change's outcome is still unknown, and it could still land until " +
      `${new Date(entry.sentAt + MARKER_RETENTION_MS).toISOString()}. Apply this one after that.`);
    expect(provider.batches).toHaveLength(1);

    await sheets.passWindow();
    expect(await sheets.apply(second.actionId!)).toBeNull();
    expect(deletedBy(provider.batches[1])).toEqual([lost]);
    expect(provider.get("Sales!B3")).toBe(7);
  });

  it("neither replays nor resends a change whose activation died applying it", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    expect((await sheets.read("Sales!B2", "raw")).values).toEqual([[6]]);
    await sheets.orphan(actionId!);

    expect((await sheets.read("Sales!B2", "raw")).values).toEqual([[4]]);
    expect(await sheets.apply(actionId!)).toBe(APPLY_OUTCOME_UNKNOWN_MESSAGE);
    expect(provider.batches).toEqual([]);
    expect(provider.get("Sales!B2")).toBe(4);
  });

  it("keeps each batch's marker while a send of it could still commit, then deletes it in the next batch", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let first = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    let second = await sheets.queued([{ op: "writeCells", range: "Sales!B3", values: [[7]] }]);
    let third = await sheets.queued([{ op: "writeCells", range: "Sales!B4", values: [[8]] }]);

    expect(await sheets.apply(first.actionId!)).toBeNull();
    expect(await sheets.apply(second.actionId!)).toBeNull();
    await sheets.passWindow();
    expect(await sheets.apply(third.actionId!)).toBeNull();

    let [one, two, three] = provider.batches.map(markerOf);
    expect(provider.batches.map(deletedBy)).toEqual([[], [], [one, two]]);
    expect(provider.batches[2].slice(0, 3)).toEqual([
      expect.objectContaining({ createDeveloperMetadata: expect.anything() }),
      { deleteDeveloperMetadata: { dataFilter: { developerMetadataLookup: { metadataId: one } } } },
      { deleteDeveloperMetadata: { dataFilter: { developerMetadataLookup: { metadataId: two } } } },
    ]);
    expect([...provider.markers.keys()]).toEqual([three]);
    expect(await sheets.markers()).toEqual([{ id: three, sentAt: expect.any(Number) }]);
  });

  it("deletes the markers a stored list of bare IDs names, as last sent long ago", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    await sheets.seedMarkers([1, 2, 3]);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(provider.batches.map(deletedBy)).toEqual([[1, 2, 3]]);
    expect(await sheets.markers()).toEqual([{ id: markerOf(provider.batches[0]), sentAt: expect.any(Number) }]);
  });

  it("stores every marker a send could still commit, and of the rest the 20 most recently sent", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let old = Array.from({ length: 25 }, (_, i) => i + 1);
    let recent = Array.from({ length: 30 }, (_, i) => ({ id: 101 + i, sentAt: Date.now() }));
    await sheets.seedMarkers([...old, ...recent]);
    let first = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    provider.nextFailure = "dropped";
    provider.afterNextBatch = () => provider.set("Sales!B2", 5);

    expect(await sheets.apply(first.actionId!)).toBe(APPLY_OUTCOME_UNKNOWN_MESSAGE);

    let lost = markerOf(provider.batches[0]);
    expect(deletedBy(provider.batches[0])).toEqual(old);
    // Its outcome unknown, the batch may not have deleted the old markers, so they are kept.
    expect(await sheets.markers()).toEqual([
      ...old.slice(5).map(id => ({ id, sentAt: 0 })),
      ...recent,
      { id: lost, sentAt: expect.any(Number), unknown: true },
    ]);

    await sheets.reject(first.actionId!);
    let second = await sheets.queued([{ op: "writeCells", range: "Sales!B3", values: [[7]] }]);
    await sheets.passWindow();
    expect(await sheets.apply(second.actionId!)).toBeNull();
    expect(deletedBy(provider.batches[1])).toEqual([...old.slice(5), ...recent.map(({ id }) => id), lost]);
  });

  it.each([
    ["quota", 429],
    ["forbidden", 403],
  ] as const)("leaves a change Google refused (%s) pending, and applies it with the same marker", async (failure, status) => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    provider.nextFailure = failure;

    expect(await sheets.apply(actionId!)).toContain(`[http=${status}]`);
    expect(provider.commits).toBe(0);
    // Refused, the batch created no marker, so it keeps no entry until it is sent again.
    expect(await sheets.markers()).toEqual([]);

    expect(await sheets.apply(actionId!)).toBeNull();
    expect(provider.batches).toHaveLength(2);
    expect(provider.batches[1][0]).toEqual(provider.batches[0][0]);
    // The marker is recorded before the first send, but no batch deletes its own.
    expect(provider.batches.map(deletedBy)).toEqual([[], []]);
    expect(provider.commits).toBe(1);
  });

  it("fails a change Google refuses as invalid, writing nothing and keeping every earlier marker", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let old = Array.from({ length: 20 }, (_, i) => i + 1);
    await sheets.seedMarkers(old);
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B12", values: [[6]] }]);
    // The grid shrinks between the apply's read and its write.
    provider.beforeNextBatch = () => {
      provider.sheets[0] = { ...provider.sheets[0], rowCount: 10 };
    };

    expect(await sheets.apply(actionId!)).toBe(
      "Google Sheets refused this change as invalid [http=400]. It may write to a protected range or " +
      "outside a sheet's grid, or leave a sheet with fewer rows or columns than Google allows.");
    expect(provider.commits).toBe(0);
    // The refused batch never created its marker, so it takes no stored marker's place.
    expect(await sheets.markers()).toEqual(old.map(id => ({ id, sentAt: 0 })));
  });

  it("refuses to queue a change the account can only view, after authorizing the read", async () => {
    let provider = budget();
    provider.canEdit = false;
    let sheets = gatekeeper(run);

    let outcome = await sheets.update([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);

    expect(outcome.error).toBe(run.cannotEdit.error);
    expect(outcome.actionId).toBeUndefined();
    expect(outcome.observations).toHaveLength(run.opened.length + run.cannotEdit.observed);
  });

  it("refuses to queue a write into a protected range the account may not edit, and never asks who may", async () => {
    let provider = budget([
      sheetMeta(0, "Sales", {
        protectedRanges: [
          // Row 1, but for column C.
          protectedRange(1, { sheetId: 0, startRowIndex: 0, endRowIndex: 1 }, {
            requestingUserCanEdit: false,
            unprotectedRanges: [{ sheetId: 0, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 2, endColumnIndex: 3 }],
          }),
          protectedRange(2, { sheetId: 0, startRowIndex: 4, endRowIndex: 6, startColumnIndex: 0, endColumnIndex: 2 }, {
            requestingUserCanEdit: false,
          }),
          protectedRange(3, { sheetId: 0, startRowIndex: 9, endRowIndex: 10 }),
          // Google only warns about editing this one, in its own editor.
          protectedRange(4, { sheetId: 0, startRowIndex: 11, endRowIndex: 12 }, {
            requestingUserCanEdit: false, warningOnly: true,
          }),
        ],
      } as Partial<ProviderSheet>),
    ]);
    let sheets = gatekeeper(run);

    let row = await sheets.update([{ op: "writeCells", range: "Sales!A1:B1", values: [["x", "y"]] }]);
    expect(row.error).toBe(
      'Change 1 (writeCells): A1 is in a protected range of "Sales", which the connected account may not edit.');
    let block = await sheets.update([
      { op: "writeCells", range: "Sales!A2", values: [["x"]] },
      { op: "clearRange", range: "Sales!B5:C5" },
    ]);
    expect(block.error).toBe(
      "Change 2 (clearRange): B5 is in the protected range Sales!A5:B6, which the connected account " +
      "may not edit.");
    expect(row.actionId ?? block.actionId).toBeUndefined();

    let allowed = await sheets.update([
      { op: "writeCells", range: "Sales!C1", values: [["open"]] },
      { op: "writeCells", range: "Sales!A10", values: [["editable"]] },
      { op: "writeCells", range: "Sales!A12", values: [["warned"]] },
    ]);
    expect(allowed.actionId).toEqual(expect.any(Number));
    expect(provider.masks.some(mask => mask.includes("protectedRanges"))).toBe(true);
    expect(provider.masks.filter(mask => mask.includes("editors"))).toEqual([]);
  });

  it.each([
    ["IMPORTRANGE", '=importrange("https://docs.google.com/x", "A1")'],
    ["IMPORTDATA", '=ImportData("https://example.com/a.csv")'],
    ["IMPORTHTML", '=IMPORTHTML("https://example.com", "table", 1)'],
    ["IMPORTXML", '=SUM(1, ImportXml("https://example.com", "//a"))'],
    ["IMPORTFEED", '=importfeed("https://example.com/feed")'],
    ["IMAGE", '=IMAGE("https://example.com/a.png")'],
  ])("refuses a formula calling %s before reading anything", async (name, formula) => {
    let provider = budget();
    let sheets = gatekeeper(run);

    let outcome = await sheets.update([{ op: "writeCells", range: "Sales!A1", values: [[formula]] }]);

    expect(outcome.error).toContain(`uses ${name}`);
    expect(outcome.actionId).toBeUndefined();
    expect(outcome.observations).toEqual(run.opened);
    expect(provider.requests).toEqual([]);
  });
});

describe.each(RUNS)("Google Sheets changes to rows, columns and sheets ($name)", run => {
  useRun(run);

  it("refuses a read or a batch whose formulas the queued structure would rewrite too often", async () => {
    // Each formula is 75 characters, rewritten through 50 queued inserts: 3,750 of the 5,000,000.
    let provider = budget([sheetMeta(0, "Sales", { rowCount: 2_100, columnCount: 2 })]);
    let sum = (row: number) => "=" + Array.from({ length: 25 }, () => `B${row}`).join("+");
    for (let row = 1; row <= 2_100; row++) provider.set(`Sales!A${row}`, sum(1));
    let sheets = gatekeeper(run);
    await sheets.queued(Array.from({ length: 50 }, () => ({ op: "insertRows" as const, sheet: "Sales", at: 1 })));

    expect((await sheets.call("readRange", "Sales!A51:A2150")).error).toBe(
      "These ranges hold too many formulas to read with the queued changes to rows, columns and sheets " +
      "applied. Read fewer cells, or approve or reject the queued changes first.");
    // A formula is rewritten for each range showing it, so 700 of them asked for twice is too many.
    expect((await sheets.call("readRanges", ["Sales!A51:A750", "Sales!A51:A750"])).error)
      .toContain("These ranges hold too many formulas");
    // Refused before any rewriting; fewer are read with their references moved.
    let read = await sheets.read("Sales!A51:A150", "formula");
    expect(read.values[0]).toEqual([sum(51)]);
    expect(read.values).toHaveLength(100);

    expect((await sheets.call("updateSpreadsheet", [{ op: "clearRange", range: "Sales!A51:A2150" }])).error).toBe(
      "These changes overwrite or delete too many formulas that the queued changes to rows, columns and " +
      "sheets rewrite. Change fewer cells, or approve or reject the queued changes first.");
  });

  it("refuses a read or a batch over a formula it cannot follow through the queued changes", async () => {
    let provider = budget([sheetMeta(0, "Sales"), sheetMeta(5, "Q", { index: 1, rowCount: 5, columnCount: 5 })]);
    provider.set("Sales!A1", '=IF(TRUE,"\uE000",Q!A1)');
    let sheets = gatekeeper(run);
    // The formula's Q is deleted, and a new Q added and renamed after it.
    await sheets.queued([
      { op: "deleteSheet", sheet: "Q" },
      { op: "addSheet", title: "Q" },
      { op: "renameSheet", sheet: "Q", title: "Renamed" },
    ]);

    expect((await sheets.call("readRange", "Sales!A1", { valueMode: "formula" })).error).toBe(
      "These ranges hold a formula that cannot be shown with the queued changes to rows, columns and " +
      "sheets applied. Read other cells, or approve or reject the queued changes first.");
    expect((await sheets.call("readRange", "Sales!B1:C2", { valueMode: "formula" })).error).toBeUndefined();
    expect((await sheets.call("updateSpreadsheet", [{ op: "clearRange", range: "Sales!A1" }])).error).toBe(
      "These changes overwrite or delete a formula that cannot be followed through the queued changes to " +
      "rows, columns and sheets. Approve or reject the queued changes first.");
  });

  it("refuses a read or a batch whose formulas a queued rename makes too long", async () => {
    // Each formula names S1 50 times, so renaming S1 to 100 characters takes it from 300 characters
    // to 5,250, and 2,000 of them past the 5 MiB a read may build.
    let provider = budget([
      sheetMeta(0, "Sales", { rowCount: 2_000, columnCount: 2 }), sheetMeta(1, "S1", { index: 1, rowCount: 5, columnCount: 5 }),
    ]);
    let formula = "=" + Array.from({ length: 50 }, () => "S1!A1").join("+");
    for (let row = 1; row <= 2_000; row++) provider.set(`Sales!A${row}`, formula);
    let sheets = gatekeeper(run);
    await sheets.queued([{ op: "renameSheet", sheet: "S1", title: "T".repeat(100) }]);

    // Formula reads show the formulas' text; other reads show their results, which a rename leaves.
    expect((await sheets.call("readRange", "Sales!A1:A2000", { valueMode: "formula" })).error).toBe(
      "These ranges hold too much text to read with the queued changes to rows, columns and sheets " +
      "applied. Read fewer cells, or approve or reject the queued changes first.");
    expect((await sheets.call("readRange", "Sales!A1:A2000")).error).toBeUndefined();
    let read = await sheets.read("Sales!A1:A2", "formula");
    expect(read.values).toEqual([[formula.replaceAll("S1!", `${"T".repeat(100)}!`)], [formula.replaceAll("S1!", `${"T".repeat(100)}!`)]]);
    expect((await sheets.call("updateSpreadsheet", [{ op: "clearRange", range: "Sales!A1:A2000" }])).error).toBe(
      "These changes overwrite or delete cells holding too much text with the queued changes to rows, " +
      "columns and sheets applied. Change fewer cells, or approve or reject the queued changes first.");
  });

  it("inserts rows and writes into them in one batch, landing where the read previewed", async () => {
    let provider = budget();
    provider.results["=B2*2"] = 8;
    let sheets = gatekeeper(run);

    let { actionId, action, value } = await sheets.queued([
      { op: "insertRows", sheet: "Sales", at: 3, count: 2 },
      { op: "writeCells", range: "Sales!A3:B4", values: [["LATAM", 2], ["ANZ", 3]] },
    ]);

    expect(value).toBeUndefined();
    expect(action).toMatchObject({ title: 'Edit "Sales"', autoApprovable: true, actionKind: run.kind(EDIT_SPREADSHEET) });
    expect(action!.description).toContain(
      "Makes 2 changes, all or none of which are applied:\n\n" +
      '1. In "Sales", insert 2 rows before row 3\n' +
      '2. In "Sales", set A3:B4 to the values below');
    expect(await sheets.autoApprovable()).toEqual(run.catalog(AUTO_APPROVABLE));
    let previewed = await sheets.read("Sales!A1:C5", "formula");
    expect(previewed).toEqual({
      range: "Sales!A1:C5",
      values: [
        ["Region", "Total", null], ["EMEA", 4, "=B2*2"], ["LATAM", 2, null], ["ANZ", 3, null], ["APAC", 5, null],
      ],
    });
    // The formula's reference keeps its cell, so its saved result still holds.
    expect(await sheets.read("Sales!A2:C5", "raw")).toEqual({
      range: "Sales!A2:C5", values: [["EMEA", 4, 8], ["LATAM", 2, null], ["ANZ", 3, null], ["APAC", 5, null]],
    });
    expect((await sheets.info()).sheets[0]).toEqual({ id: 0, title: "Sales", index: 0, rowCount: 22, columnCount: 6 });

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(changeRequests(provider.batches[0])).toEqual([
      { insertDimension: { range: { sheetId: 0, dimension: "ROWS", startIndex: 2, endIndex: 4 }, inheritFromBefore: true } },
      {
        updateCells: {
          range: { sheetId: 0, startRowIndex: 2, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 2 },
          rows: [
            { values: [{ userEnteredValue: { stringValue: "LATAM" } }, { userEnteredValue: { numberValue: 2 } }] },
            { values: [{ userEnteredValue: { stringValue: "ANZ" } }, { userEnteredValue: { numberValue: 3 } }] },
          ],
          fields: "userEnteredValue",
        },
      },
    ]);
    expect(await sheets.read("Sales!A1:C5", "formula")).toEqual(previewed);
  });

  it("reads queued rows in every mode, a saved formula whose range grows pending", async () => {
    let provider = budget();
    provider.set("Sales!D2", "=SUM(B2:B3)");
    provider.results["=B2*2"] = 8;
    provider.results["=SUM(B2:B3)"] = 9;
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 3 }]);
    let blank = [null, null, null, null];

    expect(await sheets.read("Sales!A2:D4", "formula")).toEqual({
      range: "Sales!A2:D4", values: [["EMEA", 4, "=B2*2", "=SUM(B2:B4)"], blank, ["APAC", 5, null, null]],
    });
    expect(await sheets.read("Sales!A2:D4", "raw")).toEqual({
      range: "Sales!A2:D4", values: [["EMEA", 4, 8, null], blank, ["APAC", 5, null, null]], pendingCells: ["D2"],
    });
    expect(await sheets.read("Sales!A2:D4")).toEqual({
      range: "Sales!A2:D4", values: [["EMEA", "4", "8", null], blank, ["APAC", "5", null, null]], pendingCells: ["D2"],
    });
    // Clipped to the sheet as the queued rows leave it, as Google clips a range.
    expect(await sheets.read("Sales!A20:A23", "raw")).toEqual({ range: "Sales!A20:A21", values: [[null], [null], [null], [null]] });
    // Each refusal tells what the spreadsheet holds, so it comes only after the read is authorized.
    let outside = await sheets.call("readRange", "Sales!A22");
    expect(outside.error).toBe("Range (Sales!A22) exceeds grid limits. Max rows: 21, max columns: 6");
    expect(outside.observations).toEqual([...run.opened,
      "Looked up 1 range(s) in the connected spreadsheet with the queued changes applied."]);
    let missing = await sheets.call("readRange", "Nope!A1");
    expect(missing.error).toBe('The spreadsheet has no sheet named "Nope" with the queued changes applied.');
    expect(missing.observations).toHaveLength(run.opened.length + 1);

    expect(await sheets.apply(actionId!)).toBeNull();
    expect(provider.get("Sales!D2")).toEqual({ formula: "=SUM(B2:B4)" });
    expect(provider.get("Sales!A4")).toBe("APAC");
  });

  it("moves text starting with = past queued rows as text, rewriting and guarding only formulas as formulas", async () => {
    let provider = budget();
    // E1 and E3 hold text, F1 a formula of the same characters, D1 an error value typed in.
    provider.enter("Sales!D1", { error: "N_A" });
    provider.enter("Sales!E1", "=B2");
    provider.set("Sales!F1", "=B2");
    provider.enter("Sales!E3", "=B2");
    provider.results["=B2"] = 4;
    let sheets = gatekeeper(run);
    let batch: SheetChange[] = [
      { op: "insertRows", sheet: "Sales", at: 1 },
      { op: "writeCells", range: "Sales!E2", values: [["new"]] },
    ];
    let { actionId } = await sheets.queued(batch);

    expect(await sheets.read("Sales!D2:F4", "formula")).toEqual({
      range: "Sales!D2:F4", values: [["#N/A ()", "new", "=B3"], [null, null, null], [null, "=B2", null]],
    });
    expect(await sheets.read("Sales!E2:F4", "raw")).toEqual({
      range: "Sales!E2:F4", values: [["new", 4], [null, null], ["=B2", null]],
    });

    // A formula-mode read shows the text E1 held and this formula alike.
    provider.set("Sales!E1", "=B2");
    expect(await sheets.apply(actionId!)).toBe(CHANGED);
    expect(provider.batches).toEqual([]);
    await sheets.reject(actionId!);

    let requeued = await sheets.queued(batch);
    expect(await sheets.apply(requeued.actionId!)).toBeNull();
    expect([provider.get("Sales!E2"), provider.get("Sales!F2"), provider.get("Sales!E4")])
      .toEqual(["new", { formula: "=B3" }, "=B2"]);
  });

  it("reads pending, in every mode, a cell an array formula fills once rows are queued", async () => {
    let provider = budget();
    // E1's result spills into E2, which holds nothing entered.
    provider.set("Sales!E1", "=SEQUENCE(2)");
    provider.results["=SEQUENCE(2)"] = 1;
    provider.spill("Sales!E2", 2);
    let sheets = gatekeeper(run);
    expect(await sheets.read("Sales!E1:E2", "raw")).toEqual({ range: "Sales!E1:E2", values: [[1], [2]] });
    // The rows go in below, moving neither cell.
    await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 5, count: 2 }]);
    provider.dataFilterReads = [];

    expect(await sheets.read("Sales!E1:E2", "formula"))
      .toEqual({ range: "Sales!E1:E2", values: [["=SEQUENCE(2)"], [null]], pendingCells: ["E2"] });
    expect(provider.dataFilterReads.map(({ mode }) => mode).toSorted()).toEqual(["ENTERED", "FORMULA"]);
    expect(await sheets.read("Sales!E1:E2", "raw"))
      .toEqual({ range: "Sales!E1:E2", values: [[1], [null]], pendingCells: ["E2"] });
    expect(await sheets.read("Sales!E1:E2"))
      .toEqual({ range: "Sales!E1:E2", values: [["1"], [null]], pendingCells: ["E2"] });
  });

  it("acts on a sheet a batch adds by its title, under an ID it mints that Google honours", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);

    let { actionId, action, value } = await sheets.queued([
      { op: "addSheet", title: "Q4" },
      { op: "writeCells", range: "q4!A1", values: [["Forecast"]] },
      { op: "insertRows", sheet: "q4", at: 1001, count: 5 },
    ]);

    expect(value).toBeUndefined();
    expect(action).toMatchObject({ title: 'Edit "Q4"', autoApprovable: true, actionKind: run.kind(EDIT_SPREADSHEET) });
    expect(action!.description).toContain(
      '1. Add a sheet "Q4" of 1,000 rows and 26 columns at position 3\n' +
      '2. In "Q4", set A1 to the values below\n' +
      '3. In "Q4", add 5 rows after row 1000');
    let q4 = (await sheets.info()).sheets.find(sheet => sheet.title === "Q4")!.id;
    expect(Number.isInteger(q4) && q4 >= 1 && q4 <= MAX_SHEET_ID && q4 !== 7).toBe(true);
    expect((await sheets.info()).sheets).toContainEqual({ id: q4, title: "Q4", index: 2, rowCount: 1005, columnCount: 26 });
    // Google holds nothing of a sheet a queued change adds, so reading it fetches no values.
    let reads = valueReads(provider);
    expect(await sheets.read("'Q4'!A1:B2", "raw")).toEqual({ range: "'Q4'!A1:B2", values: [["Forecast", null], [null, null]] });
    expect(valueReads(provider)).toBe(reads);

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(changeRequests(provider.batches[0])).toEqual([
      { addSheet: { properties: { sheetId: q4, title: "Q4", index: 2, gridProperties: { rowCount: 1000, columnCount: 26 } } } },
      {
        updateCells: {
          range: { sheetId: q4, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 1 },
          rows: [{ values: [{ userEnteredValue: { stringValue: "Forecast" } }] }],
          fields: "userEnteredValue",
        },
      },
      { insertDimension: { range: { sheetId: q4, dimension: "ROWS", startIndex: 1000, endIndex: 1005 }, inheritFromBefore: true } },
    ]);
    expect(provider.sheets.find(s => s.id === q4)).toMatchObject({ title: "Q4", index: 2, rowCount: 1005, columnCount: 26 });
    expect(provider.get("Q4!A1")).toBe("Forecast");
  });

  it("writes to a sheet by the title an earlier change of the batch renames it to", async () => {
    let provider = budget();
    provider.set("Sales!E2", "='Q3 Plan'!A1");
    provider.results["='Q3 Plan'!A1"] = 3;
    let sheets = gatekeeper(run);

    let { actionId, action } = await sheets.queued([
      { op: "renameSheet", sheet: "Q3 Plan", title: "Q3 Final" },
      { op: "writeCells", range: "'q3 final'!A1", values: [["=sales!b2*2"]] },
    ]);

    expect(action).toMatchObject({
      title: 'Edit "Q3 Plan"',
      fields: [
        ...run.file,
        { label: "Change 2: Values", kind: "inline", value: '["=Sales!B2*2"]' },
        { label: "Change 2: Formulas", kind: "inline", value: "A1: =Sales!B2*2" },
      ],
    });
    expect(action!.description).toContain(
      '1. Rename "Q3 Plan" to "Q3 Final"\n2. In "Q3 Final", set A1 to the values below');
    expect((await sheets.info()).sheets.map(s => s.title)).toEqual(["Sales", "Q3 Final"]);
    expect(await sheets.read("'Q3 Final'!A1", "formula")).toEqual({ range: "'Q3 Final'!A1", values: [["=Sales!B2*2"]] });
    // A rename leaves a reference's cells as they were, so the saved result holds.
    expect(await sheets.read("Sales!E2", "formula")).toEqual({ range: "Sales!E2", values: [["='Q3 Final'!A1"]] });
    expect(await sheets.read("Sales!E2", "raw")).toEqual({ range: "Sales!E2", values: [[3]] });
    expect((await sheets.call("readRange", "'Q3 Plan'!A1")).error).toBe(
      'The spreadsheet has no sheet named "Q3 Plan" with the queued changes applied.');

    expect(await sheets.apply(actionId!)).toBeNull();

    expect(changeRequests(provider.batches[0])[0]).toEqual(
      { updateSheetProperties: { properties: { sheetId: 7, title: "Q3 Final" }, fields: "title" } });
    expect(provider.get("'Q3 Final'!A1")).toEqual({ formula: "=Sales!B2*2" });
    expect(provider.get("Sales!E2")).toEqual({ formula: "='Q3 Final'!A1" });
  });

  it("names the sheets a batch only adds", async () => {
    budget();
    let sheets = gatekeeper(run);
    let one = await sheets.queued([{ op: "addSheet", title: "Q4" }]);
    expect(one.action).toMatchObject({ title: 'Add the sheet "Q4"' });
    let two = await sheets.queued([{ op: "addSheet", title: "Q5" }, { op: "addSheet", title: "Q6" }]);
    expect(two.action).toMatchObject({ title: "Add 2 sheets" });
  });

  it("describes every change to rows, columns and sheets, and sends each as Google accepts it", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);

    let { actionId, action } = await sheets.queued([
      { op: "addSheet", title: "Q4", rowCount: 5, columnCount: 3 },
      { op: "renameSheet", sheet: "Q3 Plan", title: "Plan_B" },
      { op: "duplicateSheet", sheet: "Sales" },
      { op: "insertRows", sheet: "Q4", at: 6, count: 2 },
      { op: "insertRows", sheet: "Sales", at: 2 },
      { op: "deleteRows", sheet: "Sales", at: 5, count: 2 },
      { op: "insertColumns", sheet: "Plan_B", at: "E" },
      { op: "deleteColumns", sheet: "Plan_B", at: "b", count: 2 },
      { op: "deleteColumns", sheet: "Sales", at: "F" },
      { op: "deleteRows", sheet: "Sales", at: 1 },
      { op: "deleteSheet", sheet: "Q4" },
      { op: "insertColumns", sheet: "Sales", at: "A", count: 3 },
    ]);

    // Q4, It's, Sales and the copy of Sales.
    expect(action).toMatchObject({ title: "Edit 4 sheets", autoApprovable: true, actionKind: run.kind(DELETE_SPREADSHEET_CONTENT) });
    expect(action!.description).toContain(
      "Makes 12 changes, all or none of which are applied:\n\n" +
      '1. Add a sheet "Q4" of 5 rows and 3 columns at position 3\n' +
      '2. Rename "Q3 Plan" to "PlanB"\n' +
      '3. Copy "Sales" as "Copy of Sales" at position 2\n' +
      '4. In "Q4", add 2 rows after row 5\n' +
      '5. In "Sales", insert 1 row before row 2\n' +
      '6. In "Sales", delete rows 5 to 6\n' +
      '7. In "PlanB", add 1 column after column D\n' +
      '8. In "PlanB", delete columns B to C\n' +
      '9. In "Sales", delete column F\n' +
      '10. In "Sales", delete row 1\n' +
      '11. Delete the sheet "Q4" (7 rows, 3 columns) and everything on it\n' +
      '12. In "Sales", insert 3 columns before column A');
    // The prose drops the underscore, so the title is also given exactly.
    expect(action!.fields).toEqual([
      ...run.file,
      { label: "Change 2: New title", kind: "inline", value: "Plan_B" },
      { label: "Change 7: Sheet", kind: "inline", value: "Plan_B" },
      { label: "Change 8: Sheet", kind: "inline", value: "Plan_B" },
    ]);
    let shown = (await sheets.info()).sheets.map(s => [s.title, s.index, s.rowCount, s.columnCount]);
    expect(shown).toEqual([["Sales", 0, 18, 8], ["Copy of Sales", 1, 20, 6], ["Plan_B", 2, 10, 3]]);
    // Sales's old row 2 is its second row, three columns along; the copy keeps the original's.
    expect(await sheets.read("Sales!D2:F2", "formula")).toEqual({ range: "Sales!D2:F2", values: [["EMEA", 4, "=E2*2"]] });
    expect(await sheets.read("'Copy of Sales'!A2:C2", "formula"))
      .toEqual({ range: "'Copy of Sales'!A2:C2", values: [["EMEA", 4, "=B2*2"]] });

    expect(await sheets.apply(actionId!)).toBeNull();

    let sent = changeRequests(provider.batches[0]);
    let q4 = sent[0].addSheet?.properties.sheetId;
    let copy = sent[2].duplicateSheet?.newSheetId;
    expect(sent).toEqual([
      { addSheet: { properties: { sheetId: q4, title: "Q4", index: 2, gridProperties: { rowCount: 5, columnCount: 3 } } } },
      { updateSheetProperties: { properties: { sheetId: 7, title: "Plan_B" }, fields: "title" } },
      { duplicateSheet: { sourceSheetId: 0, newSheetId: copy, insertSheetIndex: 1, newSheetName: "Copy of Sales" } },
      { insertDimension: { range: { sheetId: q4, dimension: "ROWS", startIndex: 5, endIndex: 7 }, inheritFromBefore: true } },
      { insertDimension: { range: { sheetId: 0, dimension: "ROWS", startIndex: 1, endIndex: 2 }, inheritFromBefore: true } },
      { deleteDimension: { range: { sheetId: 0, dimension: "ROWS", startIndex: 4, endIndex: 6 } } },
      { insertDimension: { range: { sheetId: 7, dimension: "COLUMNS", startIndex: 4, endIndex: 5 }, inheritFromBefore: true } },
      { deleteDimension: { range: { sheetId: 7, dimension: "COLUMNS", startIndex: 1, endIndex: 3 } } },
      { deleteDimension: { range: { sheetId: 0, dimension: "COLUMNS", startIndex: 5, endIndex: 6 } } },
      { deleteDimension: { range: { sheetId: 0, dimension: "ROWS", startIndex: 0, endIndex: 1 } } },
      { deleteSheet: { sheetId: q4 } },
      { insertDimension: { range: { sheetId: 0, dimension: "COLUMNS", startIndex: 0, endIndex: 3 }, inheritFromBefore: false } },
    ]);
    expect(provider.sheets.toSorted((a, b) => a.index - b.index).map(s => [s.title, s.index, s.rowCount, s.columnCount]))
      .toEqual(shown);
    expect(provider.get("Sales!F2")).toEqual({ formula: "=E2*2" });
    expect(provider.get("'Copy of Sales'!C2")).toEqual({ formula: "=B2*2" });
  });

  it("reports a queued deleteSheet whose sheet a collaborator deleted, and fails it without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId, action } = await sheets.queued([{ op: "deleteSheet", sheet: "Q3 Plan" }]);

    expect(action).toMatchObject({
      title: 'Edit "Q3 Plan"',
      description: 'Delete the sheet "Q3 Plan" (10 rows, 4 columns) and everything on it.',
      autoApprovable: true,
      actionKind: run.kind(DELETE_SPREADSHEET_CONTENT),
    });
    expect((await sheets.info()).sheets.map(s => s.title)).toEqual(["Sales"]);

    provider.sheets = provider.sheets.filter(s => s.id !== 7);

    let conflict = `Queued change ${actionId} no longer applies, so it and the changes queued after it ` +
      "are not shown: change 1 (deleteSheet): the spreadsheet has no sheet with ID 7.";
    expect((await sheets.info()).queuedChangeConflict).toBe(conflict);
    expect(await sheets.read("Sales!A1")).toEqual({ range: "Sales!A1", values: [["Region"]], queuedChangeConflict: conflict });
    expect(await sheets.apply(actionId!)).toBe(
      "This change no longer applies: change 1 (deleteSheet): the spreadsheet has no sheet with ID 7.");
    expect(provider.batches).toEqual([]);
  });

  it("refuses to delete rows a collaborator edited since they were queued, and deletes them otherwise", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let edited = await sheets.queued([{ op: "deleteRows", sheet: "Sales", at: 3 }]);
    expect(edited.action!.description).toBe('In "Sales", delete row 3.');

    provider.set("Sales!F3", "note");
    expect(await sheets.apply(edited.actionId!)).toBe(CHANGED);
    expect(provider.batches).toEqual([]);
    await sheets.reject(edited.actionId!);

    provider.set("Sales!A4", "ANZ");
    let unedited = await sheets.queued([{ op: "deleteRows", sheet: "Sales", at: 2, count: 2 }]);
    expect(unedited.action!.description).toBe('In "Sales", delete rows 2 to 3.');
    provider.set("Sales!F9", "elsewhere");
    expect(await sheets.apply(unedited.actionId!)).toBeNull();
    expect(provider.sheets[0].rowCount).toBe(18);
    expect([provider.get("Sales!A1"), provider.get("Sales!A2"), provider.get("Sales!F7")])
      .toEqual(["Region", "ANZ", "elsewhere"]);
  });

  it("fails a batch adding a sheet after a rejected one, whose position counts it, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let front = await sheets.queued([{ op: "addSheet", title: "Q4", index: 0 }]);
    // Between Sales and Q3 Plan once Q4 is first.
    let between = await sheets.queued([{ op: "addSheet", title: "Q5", index: 2 }]);
    expect((await sheets.info()).sheets.map(s => s.title)).toEqual(["Q4", "Sales", "Q5", "Q3 Plan"]);

    expect(await sheets.reject(front.actionId!)).toEqual({ restart: true });
    expect(await sheets.apply(between.actionId!)).toBe(
      `This change no longer applies: it builds on change ${front.actionId}, which was not applied.`);
    expect(provider.batches).toEqual([]);
  });

  it("fails a copy placed among sheets a collaborator has since reordered, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "duplicateSheet", sheet: "Sales" }]);
    expect((await sheets.info()).sheets.map(s => s.title)).toEqual(["Sales", "Copy of Sales", "Q3 Plan"]);

    // Position 1 would now put the copy before Sales, not after it.
    provider.sheets = provider.sheets.map(s => ({ ...s, index: 1 - s.index }));
    expect(await sheets.apply(actionId!)).toBe(CHANGED);
    expect(provider.batches).toEqual([]);
  });

  it("fails a deletion of rows that would leave only rows a collaborator has since frozen, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "deleteRows", sheet: "Sales", at: 2, count: 19 }]);

    provider.sheets[0] = { ...provider.sheets[0], frozenRowCount: 1 };
    expect(await sheets.apply(actionId!)).toBe(
      'This change no longer applies: change 1 (deleteRows): it would leave only the 1 frozen row of "Sales".');
    expect(provider.batches).toEqual([]);
  });

  it("fails a batch built on a rejected change to rows, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let inserted = await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 2 }]);
    let written = await sheets.queued([{ op: "writeCells", range: "Sales!A2", values: [["new"]] }]);

    expect(await sheets.reject(inserted.actionId!)).toEqual({ restart: true });
    expect(await sheets.apply(written.actionId!)).toBe(
      `This change no longer applies: it builds on change ${inserted.actionId}, which was not applied.`);
    expect(provider.batches).toEqual([]);
    expect(provider.get("Sales!A2")).toBe("EMEA");
  });

  it("fails a copy of a sheet holding a rejected write, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let written = await sheets.queued([{ op: "writeCells", range: "Sales!A1", values: [["Area"]] }]);
    let copied = await sheets.queued([{ op: "duplicateSheet", sheet: "Sales" }]);
    expect(await sheets.read("'Copy of Sales'!A1", "formula")).toEqual({ range: "'Copy of Sales'!A1", values: [["Area"]] });

    await sheets.reject(written.actionId!);
    expect(await sheets.apply(copied.actionId!)).toBe(
      `This change no longer applies: it builds on change ${written.actionId}, which was not applied.`);
    expect(provider.batches).toEqual([]);
    expect(provider.sheets.map(sheet => sheet.title)).toEqual(["Sales", "Q3 Plan"]);
  });

  it("fails a copy of a sheet holding rejected formatting, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let formatted = await sheets.queued([{ op: "formatCells", range: "Sales!A1", format: { bold: true } }]);
    let copied = await sheets.queued([{ op: "duplicateSheet", sheet: "Sales" }]);
    expect((await sheets.call("readFormats", "'Copy of Sales'!A1")).value).toMatchObject({ formats: [[{ bold: true }]] });

    await sheets.reject(formatted.actionId!);
    expect(await sheets.apply(copied.actionId!)).toBe(
      `This change no longer applies: it builds on change ${formatted.actionId}, which was not applied.`);
    expect(provider.batches).toEqual([]);
    expect(provider.sheets.map(sheet => sheet.title)).toEqual(["Sales", "Q3 Plan"]);
  });

  it("fails a write over a formula naming rows a rejected change deleted on another sheet, without writing", async () => {
    let provider = budget();
    provider.set("Sales!A1", "='Q3 Plan'!A5");
    let sheets = gatekeeper(run);
    let deleted = await sheets.queued([{ op: "deleteRows", sheet: "Q3 Plan", at: 1 }]);
    let written = await sheets.queued([{ op: "writeCells", range: "Sales!A1", values: [["x"]] }]);

    expect(await sheets.reject(deleted.actionId!)).toEqual({ restart: true });
    expect(await sheets.apply(written.actionId!)).toBe(
      `This change no longer applies: it builds on change ${deleted.actionId}, which was not applied.`);
    expect(provider.batches).toEqual([]);
    expect(provider.get("Sales!A1")).toEqual({ formula: "='Q3 Plan'!A5" });
  });

  it("refuses any change to the rows, columns or tab of a sheet holding a range the account may not edit", async () => {
    budget([
      sheetMeta(0, "Sales", {
        protectedRanges: [
          protectedRange(2, { sheetId: 0, startRowIndex: 4, endRowIndex: 6, startColumnIndex: 0, endColumnIndex: 2 }, {
            requestingUserCanEdit: false,
          }),
        ],
      } as Partial<ProviderSheet>),
      // Google only warns about editing this one, in its own editor.
      sheetMeta(7, "Q3 Plan", {
        index: 1, rowCount: 10, columnCount: 4,
        protectedRanges: [protectedRange(3, { sheetId: 7 }, { requestingUserCanEdit: false, warningOnly: true })],
      } as Partial<ProviderSheet>),
    ]);
    let sheets = gatekeeper(run);

    for (let change of [
      { op: "insertRows", sheet: "Sales", at: 21 },
      { op: "renameSheet", sheet: "Sales", title: "Sales 2026" },
    ] satisfies SheetChange[]) {
      let outcome = await sheets.update([change]);
      expect(outcome.error).toBe(
        `Change 1 (${change.op}): "Sales" holds the protected range Sales!A5:B6, which the connected account may ` +
        "not edit, so its rows, columns and tab cannot be changed.");
      expect(outcome.actionId).toBeUndefined();
    }
    expect((await sheets.update([{ op: "insertRows", sheet: "Q3 Plan", at: 11 }])).actionId).toEqual(expect.any(Number));
  });

  it("applies a batch queued before guards named their cells, guarding the cells it writes", async () => {
    let provider = budget();
    let journal = new ActionJournal<SheetsAction>(memoryKv(), { namespace: "sheets" });
    let markers: MarkerEntry[] = [];
    let actions = SHEETS_ACTIONS.bind(journal, {
      api: new GoogleSheetsApi(async () => "access-token"),
      spreadsheetId: "sheet-1",
      applied: () => true,
      markers: { read: () => markers, write: entries => { markers = entries; } },
      now: () => Date.now(),
    });
    let submitter = { submitAction: async () => {} };
    let stale = await actions.submit(submitter, "editSheetValues", await cellsOnlyBatch(5, [4, "=B2*2"]));
    let fresh = await actions.submit(submitter, "editSheetValues", await cellsOnlyBatch(6, [4, "=B2*2"]));

    await actions.apply(fresh);
    expect([provider.get("Sales!B2"), provider.get("Sales!C2")]).toEqual([6, "done"]);
    await expect(actions.apply(stale)).rejects.toThrow(CHANGED);
    expect(provider.batches).toHaveLength(1);
  });
});

describe.each(RUNS)("Google Sheets formatting ($name)", run => {
  useRun(run);

  it("queues formatting alone as auto-approvable, shows it in reads, and writes it as Google accepts it", async () => {
    let provider = budget();
    provider.setFormat("Sales!B2", { textFormat: { italic: true }, numberFormat: { type: "NUMBER", pattern: "0.0" } });
    let sheets = gatekeeper(run);

    let { actionId, action, value } = await sheets.queued([{
      op: "formatCells", range: "Sales!A1:B2",
      format: {
        bold: true, fontSize: 14, textColor: "#FF0000", fillColor: "ACCENT1",
        numberFormat: { type: "CURRENCY", pattern: '"$"#,##0.00' }, horizontalAlignment: "RIGHT", wrap: "WRAP",
        borders: { top: { style: "SOLID" } },
      },
    }]);

    expect(value).toBeUndefined();
    expect(action).toMatchObject({
      title: 'Format "Sales"',
      description: 'In "Sales", format A1:B2: bold, 14 pt, text colour #ff0000, fill ACCENT1, number format ' +
        "CURRENCY (pattern below), aligned right, wrapped, a solid top border.",
      autoApprovable: true,
      actionKind: run.kind({ tag: "formatSheets", label: "Sheet formatting" }),
      descriptionIsComplete: true,
      fields: [...run.file, { label: "Number format", kind: "inline", value: '"$"#,##0.00' }],
    });
    expect(await sheets.autoApprovable()).toEqual(run.catalog(AUTO_APPROVABLE));

    let set = {
      bold: true, fontSize: 14, textColor: "#ff0000", fillColor: "ACCENT1",
      numberFormat: { type: "CURRENCY", pattern: '"$"#,##0.00' }, horizontalAlignment: "RIGHT", wrap: "WRAP",
    };
    let previewed = await sheets.formats("Sales!A1:B3");
    // Nothing is beside the top edge of row 1, so no cell is pending.
    expect(previewed).toEqual({
      range: "Sales!A1:B3",
      formats: [
        [{ ...set, borders: { top: { style: "SOLID" } } }, { ...set, borders: { top: { style: "SOLID" } } }],
        [set, { ...set, italic: true }],
        [null, null],
      ],
      rowHeights: [21, 21, 21],
      columnWidths: [100, 100],
    });
    // Only Google can display a value in the number format the change sets; raw values are unaffected.
    expect(await sheets.read("Sales!A1:C2")).toEqual({
      range: "Sales!A1:C2", values: [[null, null, null], [null, null, "0"]], pendingCells: ["A1", "B1", "A2", "B2"],
    });
    expect(await sheets.read("Sales!A1:B2", "raw")).toEqual({
      range: "Sales!A1:B2", values: [["Region", "Total"], ["EMEA", 4]],
    });

    expect(await sheets.apply(actionId!)).toBeNull();

    let range = { sheetId: 0, startRowIndex: 0, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2 };
    expect(changeRequests(provider.batches[0])).toEqual([
      {
        repeatCell: {
          range,
          cell: {
            userEnteredFormat: {
              textFormat: { bold: true, fontSize: 14, foregroundColorStyle: { rgbColor: { red: 1, green: 0, blue: 0 } } },
              backgroundColorStyle: { themeColor: "ACCENT1" },
              numberFormat: { type: "CURRENCY", pattern: '"$"#,##0.00' },
              horizontalAlignment: "RIGHT",
              wrapStrategy: "WRAP",
            },
          },
          fields: "userEnteredFormat(textFormat(bold,fontSize,foregroundColorStyle),backgroundColorStyle," +
            "numberFormat,horizontalAlignment,wrapStrategy)",
        },
      },
      { updateBorders: { range, top: { style: "SOLID", colorStyle: { rgbColor: { red: 0, green: 0, blue: 0 } } } } },
    ]);
    expect(provider.get("Sales!A1")).toBe("Region");
    expect(await sheets.formats("Sales!A1:B3")).toEqual(previewed);
    expect(provider.formatMasks.length).toBeGreaterThan(0);
  });

  it("resets fields and removes borders, and the facing border of the cells beside a changed outer edge", async () => {
    let provider = budget();
    provider.setFormat("Sales!B1", { borders: { bottom: { style: "DASHED" } } });
    provider.setFormat("Sales!B2", {
      textFormat: { bold: true, italic: true }, numberFormat: { type: "PERCENT" },
      borders: { top: { style: "DASHED" }, bottom: { style: "SOLID" } },
    });
    let sheets = gatekeeper(run);

    let { actionId, action } = await sheets.queued([{
      op: "formatCells", range: "Sales!B2:C3",
      format: {
        bold: null, numberFormat: null,
        borders: {
          top: null, right: { style: "DOUBLE", color: "#00FF00" }, innerHorizontal: { style: "DOTTED", color: "ACCENT2" },
        },
      },
    }]);

    expect(action!.description).toBe(
      'In "Sales", format B2:C3: default bold, default number format, no top border, a double right border ' +
      "in #00ff00, a dotted inner horizontal border in ACCENT2.");
    expect(action!.fields ?? []).toEqual(run.file);
    let dotted = { style: "DOTTED", color: "ACCENT2" };
    let double = { style: "DOUBLE", color: "#00ff00" };
    let changed = [
      [{ italic: true, borders: { bottom: dotted } }, { borders: { bottom: dotted, right: double } }],
      [{ borders: { top: dotted } }, { borders: { top: dotted, right: double } }],
    ];
    // B2:C3's top edge takes B1's bottom border with it, as Google gives an edge one owner.
    let around = {
      range: "Sales!A1:D4",
      formats: [
        [null, null, null, null],
        [null, ...changed[0], null],
        [null, ...changed[1], null],
        [null, null, null, null],
      ],
      rowHeights: [21, 21, 21, 21],
      columnWidths: [100, 100, 100, 100],
    };
    expect(await sheets.formats("Sales!A1:D4")).toEqual(around);
    // A number format reset is as unknown to the display as one set, blank cells included.
    expect(await sheets.read("Sales!B2:C3")).toEqual({
      range: "Sales!B2:C3", values: [[null, null], [null, null]], pendingCells: ["B2", "C2", "B3", "C3"],
    });

    expect(await sheets.apply(actionId!)).toBeNull();

    let range = { sheetId: 0, startRowIndex: 1, endRowIndex: 3, startColumnIndex: 1, endColumnIndex: 3 };
    expect(changeRequests(provider.batches[0])).toEqual([
      { repeatCell: { range, cell: { userEnteredFormat: {} }, fields: "userEnteredFormat(textFormat(bold),numberFormat)" } },
      {
        updateBorders: {
          range,
          top: { style: "NONE" },
          right: { style: "DOUBLE", colorStyle: { rgbColor: { red: 0, green: 1, blue: 0 } } },
          innerHorizontal: { style: "DOTTED", colorStyle: { themeColor: "ACCENT2" } },
        },
      },
    ]);
    expect(provider.getFormat("Sales!B2")).toEqual({
      textFormat: { italic: true }, borders: { bottom: { style: "DOTTED", colorStyle: { themeColor: "ACCENT2" } } },
    });
    expect((await sheets.formats("Sales!B2:C3")).formats).toEqual(changed);
    expect(await sheets.formats("Sales!A1:D4")).toEqual(around);
  });

  it("queues formatting with other changes as an edit, and names each sheet a formatting batch formats", async () => {
    budget();
    let sheets = gatekeeper(run);

    let mixed = await sheets.queued([
      { op: "writeCells", range: "Sales!A5", values: [["x"]] },
      { op: "formatCells", range: "Sales!A5", format: { italic: true, verticalAlignment: "MIDDLE" } },
    ]);
    expect(mixed.action).toMatchObject({ title: 'Edit "Sales"', autoApprovable: true, actionKind: run.kind(EDIT_SPREADSHEET) });
    expect(mixed.action!.description).toContain(
      "Makes 2 changes, all or none of which are applied:\n\n" +
      '1. In "Sales", set A5 to the values below\n' +
      '2. In "Sales", format A5: italic, vertically centred');

    let formatting = await sheets.queued([
      { op: "formatCells", range: "Sales!A1", format: { fillColor: null } },
      {
        op: "formatCells", range: "'Q3 Plan'!A1:B1",
        format: { underline: true, strikethrough: false, horizontalAlignment: "CENTER", wrap: "CLIP", numberFormat: { type: "DATE" } },
      },
      {
        op: "formatCells", range: "Sales!B1",
        format: {
          numberFormat: { type: "NUMBER", pattern: "0.0" },
          borders: { innerVertical: { style: "SOLID_THICK" }, left: { style: "DASHED", color: "TEXT" } },
        },
      },
    ]);
    expect(formatting.action).toMatchObject({
      title: "Format 2 sheets",
      autoApprovable: true,
      actionKind: run.kind({ tag: "formatSheets", label: "Sheet formatting" }),
      fields: [...run.file, { label: "Change 3: Number format", kind: "inline", value: "0.0" }],
    });
    expect(formatting.action!.description).toContain(
      "Makes 3 changes, all or none of which are applied:\n\n" +
      '1. In "Sales", format A1: default fill\n' +
      '2. In "Q3 Plan", format A1:B1: underlined, not struck through, number format DATE, centred, clipped\n' +
      '3. In "Sales", format B1: number format NUMBER (pattern below), a dashed left border in TEXT, a thick ' +
      "solid inner vertical border");
  });

  it("formats cells where queued rows move them, reading inserted rows' formats pending", async () => {
    let provider = budget();
    provider.setFormat("Sales!A2", { textFormat: { bold: true } });
    provider.setFormat("Sales!A3", { textFormat: { italic: true } });
    let sheets = gatekeeper(run);

    let rows = await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 3 }]);
    expect(await sheets.formats("Sales!A2:A4")).toEqual({
      range: "Sales!A2:A4", formats: [[{ bold: true }], [null], [{ italic: true }]],
      rowHeights: [21, null, 21], columnWidths: [100], pendingCells: ["A3"],
    });
    // The rows around the inserted one are read by grid range, as no A1 range names them.
    expect(provider.requests.some(url => url.pathname.endsWith(":getByDataFilter"))).toBe(true);

    let format = await sheets.queued([{ op: "formatCells", range: "Sales!A4", format: { fontSize: 9 } }]);
    expect(format.action).toMatchObject({ title: 'Format "Sales"', autoApprovable: true });
    expect((await sheets.formats("Sales!A4")).formats).toEqual([[{ italic: true, fontSize: 9 }]]);

    expect(await sheets.apply(rows.actionId!)).toBeNull();
    expect(await sheets.apply(format.actionId!)).toBeNull();

    expect(changeRequests(provider.batches[1])).toEqual([{
      repeatCell: {
        range: { sheetId: 0, startRowIndex: 3, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 1 },
        cell: { userEnteredFormat: { textFormat: { fontSize: 9 } } },
        fields: "userEnteredFormat(textFormat(fontSize))",
      },
    }]);
    expect(provider.getFormat("Sales!A4")).toEqual({ textFormat: { italic: true, fontSize: 9 } });
  });

  it("fails formatting built on rows a rejected change was to insert, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let rows = await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 3 }]);
    let format = await sheets.queued([{ op: "formatCells", range: "Sales!A4", format: { bold: true } }]);

    await sheets.reject(rows.actionId!);

    expect(await sheets.apply(format.actionId!)).toBe(
      `This change no longer applies: it builds on change ${rows.actionId}, which was not applied.`);
    expect(provider.batches).toEqual([]);
  });

  it("copies queued formatting with the sheet a queued change duplicates", async () => {
    let provider = budget();
    provider.setFormat("Sales!A2", { textFormat: { italic: true } });
    let sheets = gatekeeper(run);
    let format = await sheets.queued([{ op: "formatCells", range: "Sales!A1", format: { bold: true } }]);
    let copy = await sheets.queued([{ op: "duplicateSheet", sheet: "Sales", title: "Copy" }]);

    let previewed = await sheets.formats("Copy!A1:A2");
    expect(previewed).toEqual({
      range: "Copy!A1:A2", formats: [[{ bold: true }], [{ italic: true }]], rowHeights: [21, 21], columnWidths: [100],
    });

    expect(await sheets.apply(format.actionId!)).toBeNull();
    expect(await sheets.apply(copy.actionId!)).toBeNull();
    expect(await sheets.formats("Copy!A1:A2")).toEqual(previewed);
  });
});

/** A spreadsheet whose "Sales" freezes 2 rows and 1 column, merges C4:E6, and has a tall row 4 and a wide column C. */
function laidOut() {
  return budget([
    { ...sheetMeta(0, "Sales"), frozenRowCount: 2, frozenColumnCount: 1, merges: [rectOf(3, 2, 3, 3)], rowHeights: { 3: 40 }, columnWidths: { 2: 150 } },
    sheetMeta(7, "Q3 Plan", { index: 1, rowCount: 10, columnCount: 4 }),
  ]);
}

/**
 * The spreadsheet of `budget()` with an "Archive" sheet of 80,000 two-cell merges, whose list,
 * compact, is over the 5 MiB Google's answer to a read may be.
 */
function archived() {
  return budget([
    sheetMeta(0, "Sales"),
    sheetMeta(7, "Q3 Plan", { index: 1, rowCount: 10, columnCount: 4 }),
    sheetMeta(9, "Archive", {
      index: 2, rowCount: 80_000, columnCount: 4,
      merges: Array.from({ length: 80_000 }, (_merge, row) => rectOf(row, 0, 1, 2)),
    }),
  ]);
}

describe.each(RUNS)("Google Sheets layout ($name)", run => {
  useRun(run);

  it("reads frozen lines, merges and line sizes, and moves them with queued rows as Google does", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);

    expect((await sheets.info()).sheets[0]).toMatchObject({ frozenRowCount: 2, frozenColumnCount: 1 });
    expect(await sheets.formats("Sales!B3:D5")).toMatchObject({
      merges: ["C4:E6"], rowHeights: [21, 40, 21], columnWidths: [100, 150, 100],
    });
    expect((await sheets.formats("Sales!A1:B2")).merges).toBeUndefined();

    // One row among the frozen ones, which they take in, and one within the merge, which grows.
    let rows = await sheets.queued([
      { op: "insertRows", sheet: "Sales", at: 2 },
      { op: "insertRows", sheet: "Sales", at: 6 },
    ]);
    expect((await sheets.info()).sheets[0]).toMatchObject({ frozenRowCount: 3, frozenColumnCount: 1 });
    let previewed = await sheets.formats("Sales!C1:C8");
    // Google sizes an inserted row from the row before it, which only the apply shows.
    expect(previewed).toMatchObject({
      merges: ["C5:E8"], rowHeights: [21, null, 21, 21, 40, null, 21, 21], columnWidths: [150],
    });

    expect(await sheets.apply(rows.actionId!)).toBeNull();
    expect(provider.sheets[0]).toMatchObject({ frozenRowCount: 3, merges: [rectOf(4, 2, 4, 3)] });
    expect(await sheets.formats("Sales!C1:C8")).toEqual({
      ...previewed, rowHeights: [21, 21, 21, 21, 40, 40, 21, 21], pendingCells: undefined,
    });
  });

  it("reads the sizes of the lines Google holds beside lines a queued change inserts", async () => {
    // A read of only inserted columns holds no cell Google has, yet its rows do.
    laidOut();
    let sheets = gatekeeper(run);
    await sheets.queued([{ op: "insertColumns", sheet: "Sales", at: "B", count: 2 }]);
    expect(await sheets.formats("Sales!B3:C5")).toMatchObject({
      rowHeights: [21, 40, 21], columnWidths: [null, null],
    });
    await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 1 }]);
    expect(await sheets.formats("Sales!E1:F1")).toMatchObject({ rowHeights: [null], columnWidths: [150, 100] });
  });

  it("resizes and freezes lines as an auto-approvable edit, shown in reads before it applies", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);

    let { actionId, action } = await sheets.queued([
      { op: "resizeRows", sheet: "Sales", at: 1, count: 2, height: 30 },
      { op: "resizeColumns", sheet: "Sales", at: "C", width: 60 },
      { op: "freeze", sheet: "Sales", rows: 6, columns: 0 },
    ]);
    expect(action).toMatchObject({
      title: 'Edit "Sales"', autoApprovable: true, actionKind: run.kind(LAYOUT_SPREADSHEET),
      description: expect.stringContaining(
        "1. In \"Sales\", make rows 1 to 2 30 pixels high\n" +
        "2. In \"Sales\", make column C 60 pixels wide\n" +
        "3. In \"Sales\", freeze the first 6 rows and no columns"),
    });
    let previewed = await sheets.formats("Sales!B1:C4");
    expect(previewed).toMatchObject({ rowHeights: [30, 30, 21, 40], columnWidths: [100, 60] });
    expect((await sheets.info()).sheets[0]).toMatchObject({ frozenRowCount: 6 });
    expect((await sheets.info()).sheets[0].frozenColumnCount).toBeUndefined();

    expect(await sheets.apply(actionId!)).toBeNull();
    expect(changeRequests(provider.batches[0])).toEqual([
      { updateDimensionProperties: { range: { sheetId: 0, dimension: "ROWS", startIndex: 0, endIndex: 2 }, properties: { pixelSize: 30 }, fields: "pixelSize" } },
      { updateDimensionProperties: { range: { sheetId: 0, dimension: "COLUMNS", startIndex: 2, endIndex: 3 }, properties: { pixelSize: 60 }, fields: "pixelSize" } },
      {
        updateSheetProperties: {
          properties: { sheetId: 0, gridProperties: { frozenRowCount: 6, frozenColumnCount: 0 } },
          fields: "gridProperties.frozenRowCount,gridProperties.frozenColumnCount",
        },
      },
    ]);
    expect(await sheets.formats("Sales!B1:C4")).toEqual(previewed);
    expect((await sheets.info()).sheets[0]).toMatchObject({ frozenRowCount: 6 });
  });

  it("refuses freezing part of a merge when queued, and fails a freeze a collaborator's merge cuts", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);

    expect((await sheets.update([{ op: "freeze", sheet: "Sales", rows: 4 }])).error).toBe(
      'Change 1 (freeze): freezing 4 rows of "Sales" would freeze only part of the merged cells C4:E6. ' +
      "Unmerge them, or freeze rows up to one of their edges.");

    let { actionId } = await sheets.queued([{ op: "freeze", sheet: "Sales", rows: 3 }]);
    provider.sheets[0] = { ...provider.sheets[0], merges: [rectOf(2, 0, 2, 1)] };
    expect(await sheets.apply(actionId!)).toBe(
      'This change no longer applies: change 1 (freeze): freezing 3 rows of "Sales" would freeze only part ' +
      "of the merged cells A3:A4. Unmerge them, or freeze rows up to one of their edges.");
    expect(provider.batches).toEqual([]);
  });

  it("merges cells as an auto-approvable deletion of their values, shown in reads before it applies", async () => {
    let provider = budget();
    provider.setFormat("Sales!A2", { textFormat: { bold: true } });
    provider.setFormat("Sales!B3", { textFormat: { italic: true } });
    let sheets = gatekeeper(run);

    let { actionId, action } = await sheets.queued([{ op: "mergeCells", range: "Sales!A2:B3" }]);
    expect(action).toMatchObject({
      title: 'Edit "Sales"', autoApprovable: true, actionKind: run.kind(DELETE_SPREADSHEET_CONTENT),
      description: 'In "Sales", merge A2:B3 into one cell, clearing every cell but A2.',
    });
    expect(await sheets.read("Sales!A2:B3", "raw")).toEqual({ range: "Sales!A2:B3", values: [["EMEA", null], [null, null]] });
    // Google gives the cells a merge covers its top-left cell's formatting.
    let previewed = await sheets.formats("Sales!A2:B3");
    expect(previewed).toMatchObject({
      formats: [[{ bold: true }, null], [null, null]], merges: ["A2:B3"], pendingCells: ["B2", "A3", "B3"],
    });
    // A value written into a covered cell would be dropped.
    expect((await sheets.update([{ op: "writeCells", range: "Sales!B2", values: [[1]] }])).error).toBe(
      "Change 1 (writeCells): B2 is covered by the merged cells A2:B3, which show only A2's value, so Google " +
      "would drop the value written there. Write it to A2, or unmerge the cells first.");

    expect(await sheets.apply(actionId!)).toBeNull();
    expect(changeRequests(provider.batches[0])).toEqual([{
      mergeCells: { range: { sheetId: 0, startRowIndex: 1, endRowIndex: 3, startColumnIndex: 0, endColumnIndex: 2 }, mergeType: "MERGE_ALL" },
    }]);
    expect([provider.get("Sales!A2"), provider.get("Sales!B2"), provider.get("Sales!A3"), provider.get("Sales!B3")])
      .toEqual(["EMEA", null, null, null]);
    expect(await sheets.formats("Sales!A2:B3")).toEqual({
      ...previewed, formats: [[{ bold: true }, { bold: true }], [{ bold: true }, { bold: true }]], pendingCells: undefined,
    });

    let unmerge = await sheets.queued([{ op: "unmergeCells", range: "Sales!A1:F20" }]);
    expect(unmerge.action).toMatchObject({ autoApprovable: true, actionKind: run.kind(LAYOUT_SPREADSHEET) });
    expect((await sheets.formats("Sales!A2:B3")).merges).toBeUndefined();
    expect(await sheets.apply(unmerge.actionId!)).toBeNull();
    expect(provider.sheets[0].merges).toEqual([]);
  });

  it("reads a range of a sheet of more merges than a read may answer, with a resize queued elsewhere", async () => {
    let provider = archived();
    let sheets = gatekeeper(run);
    await sheets.queued([{ op: "resizeRows", sheet: "Sales", at: 1, count: 2, height: 30 }]);
    provider.mergeReads = [];

    // The range's own read answers the merge it overlaps; the sheet's 80,000 are not read.
    expect(await sheets.formats("Archive!A1:C1")).toMatchObject({ merges: ["A1:B1"] });
    expect(provider.mergeReads.flat()).not.toContain(9);
  });

  it("unmerges only the merges it was queued over, leaving one made in its range since", async () => {
    let provider = budget([{ ...sheetMeta(0, "Sales"), merges: [rectOf(0, 0, 1, 2)] }, sheetMeta(7, "Q3 Plan", { index: 1 })]);
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "unmergeCells", range: "Sales!A1:D1" }]);
    // A collaborator merges C1:D1 once the approval has checked the range, before the batch lands.
    provider.beforeNextBatch = () => { provider.sheets[0].merges = [...provider.sheets[0].merges ?? [], rectOf(0, 2, 1, 2)]; };

    expect(await sheets.apply(actionId!)).toBeNull();
    expect(provider.batches.at(-1)?.filter(request => request.unmergeCells)).toEqual([
      { unmergeCells: { range: { sheetId: 0, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 2 } } },
    ]);
    expect(provider.sheets[0].merges).toEqual([rectOf(0, 2, 1, 2)]);
  });

  it("plans and applies a write without reading the merges of sheets no change acts on", async () => {
    let provider = archived();
    let sheets = gatekeeper(run);

    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!A1", values: [["Area"]] }]);
    expect(await sheets.read("Sales!A1:B1")).toMatchObject({ values: [["Area", "Total"]] });
    expect(await sheets.apply(actionId!)).toBeNull();

    expect(provider.get("Sales!A1")).toBe("Area");
    expect(provider.masks.filter(mask => mask.startsWith("spreadsheetId,")).every(mask => !mask.includes("merges")))
      .toBe(true);
    // Queuing, the read with the write queued, and applying it each read the merges of "Sales" alone.
    expect(provider.mergeReads).toEqual([[0], [0], [0]]);
  });

  it("formats and resizes a sheet of more merges than a read may answer, reading none of them", async () => {
    let provider = archived();
    let sheets = gatekeeper(run);
    provider.mergeReads = [];

    let { actionId, error } = await sheets.update([
      { op: "formatCells", range: "Archive!A1:B2", format: { bold: true } },
      { op: "resizeRows", sheet: "Archive", at: 1, count: 2, height: 30 },
    ]);
    expect(error).toBeUndefined();
    expect(await sheets.apply(actionId!)).toBeNull();
    expect(provider.batches).toHaveLength(1);
    expect(provider.mergeReads).toEqual([]);
  });

  it("reads the merges of a sheet renamed in the batch that unmerges it under its new title", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);

    let { actionId, error } = await sheets.update([
      { op: "renameSheet", sheet: "Sales", title: "Renamed" },
      { op: "unmergeCells", range: "Renamed!C4:E6" },
    ]);
    expect(error).toBeUndefined();
    expect((await sheets.info()).queuedChangeConflict).toBeUndefined();
    expect(await sheets.apply(actionId!)).toBeNull();
    expect(provider.sheets[0]).toMatchObject({ title: "Renamed", merges: [] });
  });

  it("reads the merges together with the metadata for reads with changes queued and for an approval", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);
    let write = await sheets.queued([{ op: "writeCells", range: "Sales!A1", values: [["Area"]] }]);
    let meter = meterFetches();
    let mostOpen = async (step: () => Promise<unknown>) => {
      meter.mostOpen = 0;
      await step();
      return meter.mostOpen;
    };

    // The metadata and merges, and the values beside them for a range read.
    expect(await mostOpen(() => sheets.info())).toBe(2);
    expect(await mostOpen(() => sheets.read("Sales!A1:B2"))).toBe(3);
    expect(await mostOpen(() => sheets.apply(write.actionId!))).toBe(2);
    let rows = await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 1 }]);
    // Moved rows are read only once the metadata places them.
    expect(await mostOpen(() => sheets.read("Sales!A1:B2"))).toBe(2);
    expect(await mostOpen(() => sheets.apply(rows.actionId!))).toBe(2);
    expect(provider.mergeReads.slice(1)).toEqual([[0], [0], [0], [0], [0], [0]]);
  });

  it("shows the merges of a sheet read while only changes to another are queued", async () => {
    let provider = laidOut();
    let sheets = gatekeeper(run);

    await sheets.queued([{ op: "writeCells", range: "'Q3 Plan'!A1", values: [[1]] }]);
    expect(await sheets.formats("Sales!B3:D5")).toMatchObject({ merges: ["C4:E6"] });
    await sheets.queued([{ op: "insertRows", sheet: "Q3 Plan", at: 1 }]);
    // A range naming no sheet reads the first visible one.
    expect(await sheets.formats("B3:D5")).toMatchObject({ range: "Sales!B3:D5", merges: ["C4:E6"] });
    expect(provider.mergeReads.at(-1)).toEqual([0, 7]);
  });

  it("refuses a change to a sheet whose merges are too many to read, saying so", async () => {
    let provider = archived();
    let sheets = gatekeeper(run);

    expect((await sheets.update([{ op: "writeCells", range: "Archive!C1", values: [[1]] }])).error).toBe(
      "The sheets the changes act on hold more merged cells than can be read at once: Google's list of " +
      "them is over 5 MiB, so the changes cannot be checked against them. Unmerge cells on those sheets " +
      "in Google Sheets, or change other sheets.");
    expect(provider.mergeReads).toEqual([[9]]);
    expect(provider.batches).toEqual([]);
  });

  it("fails a merge whose cleared cells a collaborator edited since it was queued, without writing", async () => {
    let provider = budget();
    let sheets = gatekeeper(run);
    let { actionId } = await sheets.queued([{ op: "mergeCells", range: "Sales!A2:B2" }]);

    provider.set("Sales!B2", 9);
    expect(await sheets.apply(actionId!)).toBe(CHANGED);
    expect(provider.commits).toBe(0);
  });
});

/** What the preview read `method` returns for `arg`. */
async function previewRead<T>(sheets: ReturnType<typeof gatekeeper>, method: string, arg: string) {
  let outcome = await sheets.call(method, arg);
  if (outcome.error !== undefined) throw new Error(outcome.error);
  return outcome.value as unknown as T;
}

const pendingOf = (sheets: ReturnType<typeof gatekeeper>, sheet: string) =>
  previewRead<SpreadsheetPendingChanges>(sheets, "getPendingChanges", sheet);
const drawingOf = (sheets: ReturnType<typeof gatekeeper>, range: string) =>
  previewRead<SpreadsheetDrawing>(sheets, "readDrawing", range);

describe("Google Sheets preview reads", () => {
  let SALES = { id: 0, title: "Sales", index: 0, rowCount: 20, columnCount: 6 };
  let PLAN = { id: 7, title: "Q3 Plan", index: 1, rowCount: 10, columnCount: 4 };

  // What the code does is checked where it runs: the Workshop's browser test of the client.
  it("offers a preview", async () => {
    budget();

    let { description, files } = await hooks().sheetsPreview("sheets-preview");

    expect(description).toMatchObject({ hasGadgetUi: true });
    expect(files.map(({ path }) => path)).toEqual(["client.js", "window.js", "ui/chrome.js"]);
    expect(files[0].code).toContain("gadget.readDrawing(");
    expect(files[0].code).toContain("from './ui/chrome.js'");
  });

  it("declares the reads its types leave out, reading nothing", async () => {
    budget();

    let { value, observations } = await gatekeeper().call("getRenderingTypes");

    expect(value).toContain('readDrawing(range: string, unfrozen?: ("rows" | "columns")[]): Promise<SpreadsheetDrawing>;');
    expect(value).not.toContain("import ");
    expect(observations).toEqual([]);
  });

  it("lists a sheet's pending changes oldest first, where they show, and the sheets before and after, as one read", async () => {
    budget();
    let sheets = gatekeeper();
    let write = await sheets.queued([
      { op: "writeCells", range: "Sales!B2:C2", values: [[9, "=B2*3"]] },
      { op: "writeCells", range: "'Q3 Plan'!A1", values: [["elsewhere"]] },
    ]);
    let rows = await sheets.queued([
      { op: "insertRows", sheet: "Sales", at: 2, count: 2 },
      { op: "deleteColumns", sheet: "Sales", at: "E" },
      { op: "clearRange", range: "Sales!A5" },
      { op: "formatCells", range: "Sales!A1:B1", format: { bold: true } },
    ]);
    let added = await sheets.queued([
      { op: "addSheet", title: "Notes", index: 0, rowCount: 5, columnCount: 2 },
      { op: "renameSheet", sheet: "Q3 Plan", title: "Plan" },
    ]);

    let outcome = await sheets.call("getPendingChanges", "sales");

    expect(outcome.observations).toEqual([
      'Read the sheets of "Budget" as saved and with its pending changes, and where those changes touch one sheet.',
    ]);
    let pending = outcome.value as unknown as SpreadsheetPendingChanges;
    // Each batch as it was given, without what it does to other sheets.
    expect(pending.changes).toEqual([
      {
        id: write.actionId, type: "updateSpreadsheet",
        changes: [{ op: "writeCells", range: "Sales!B2:C2", values: [[9, "=B2*3"]] }],
      },
      {
        id: rows.actionId, type: "updateSpreadsheet",
        changes: [
          { op: "insertRows", sheet: "Sales", at: 2, count: 2 },
          { op: "deleteColumns", sheet: "Sales", at: "E", count: 1 },
          { op: "clearRange", range: "Sales!A5" },
          { op: "formatCells", range: "Sales!A1:B1", format: { bold: true } },
        ],
      },
    ]);
    // The write lies where the rows inserted after it left its cells.
    expect(pending.areas).toEqual([
      { change: write.actionId, op: "writeCells", range: "B4:C4" },
      { change: rows.actionId, op: "insertRows", range: "A2:E3" },
      { change: rows.actionId, op: "deleteColumns", count: 1, range: "E1:E22" },
      { change: rows.actionId, op: "clearRange", range: "A5" },
      { change: rows.actionId, op: "formatCells", range: "A1:B1", fields: ["bold"] },
    ]);
    expect(pending.sheets.saved).toEqual([SALES, PLAN]);
    expect(pending.sheets.pending).toEqual([
      { id: expect.any(Number), title: "Notes", index: 0, rowCount: 5, columnCount: 2, touched: true },
      { ...SALES, index: 1, rowCount: 22, columnCount: 5, touched: true },
      { ...PLAN, title: "Plan", index: 2, touched: true },
    ]);
    // A sheet is asked for by the title the changes leave it, and nothing is listed for one they do not touch.
    expect((await pendingOf(sheets, "Plan")).changes.map(({ id }) => id)).toEqual([write.actionId, added.actionId]);
  });

  it("names a sheet a batch renames by its new title in the changes of that batch that follow", async () => {
    budget();
    let sheets = gatekeeper();
    let batch = await sheets.queued([
      { op: "renameSheet", sheet: "Sales", title: "Revenue" },
      { op: "writeCells", range: "Revenue!A1", values: [["x"]] },
    ]);

    expect((await pendingOf(sheets, "Revenue")).changes).toEqual([{
      id: batch.actionId, type: "updateSpreadsheet",
      changes: [
        { op: "renameSheet", sheet: "Sales", title: "Revenue" },
        { op: "writeCells", range: "Revenue!A1", values: [["x"]] },
      ],
    }]);
  });

  it("marks the first pending change that no longer fits and those after it stale, and places only the rest", async () => {
    let provider = budget();
    let sheets = gatekeeper();
    let fits = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[9]] }]);
    let gone = await sheets.queued([{ op: "insertRows", sheet: "Q3 Plan", at: 1 }]);
    let after = await sheets.queued([{ op: "writeCells", range: "Sales!A5", values: [["late"]] }]);

    provider.sheets = provider.sheets.filter(s => s.id !== 7);

    let pending = await pendingOf(sheets, "Sales");
    expect(pending.changes.map(({ id, stale }) => ({ id, stale }))).toEqual([
      { id: fits.actionId, stale: undefined }, { id: after.actionId, stale: true },
    ]);
    expect(pending.areas).toEqual([{ change: fits.actionId, op: "writeCells", range: "B2" }]);
    expect(pending.sheets.pending).toEqual([{ ...SALES, touched: true }]);
    // The sheet that is gone has no pending changes to list, and the drawing says what the reads say.
    expect((await sheets.call("getPendingChanges", "Q3 Plan")).error).toBe('The spreadsheet has no sheet named "Q3 Plan".');
    let drawing = await drawingOf(sheets, "Sales!A5");
    expect(drawing.cells).toEqual([[null]]);
    expect(drawing.queuedChangeConflict).toContain(`Queued change ${gone.actionId} no longer applies`);
  });

  it("names no sheet to a caller before the read is authorized", async () => {
    budget();

    let outcome = await gatekeeper().call("getPendingChanges", "Nope");

    expect(outcome.error).toBe('The spreadsheet has no sheet named "Nope".');
    expect(outcome.observations).toHaveLength(1);
  });

  it("draws a range as Google Sheets does, with what pending changes do to its cells", async () => {
    let provider = budget([{
      ...sheetMeta(0, "Sales", { frozenRowCount: 1 }), merges: [rectOf(1, 3, 2, 2), rectOf(10, 0, 2, 2)],
    }]);
    provider.results["=B2*2"] = 8;
    provider.setFormat("Sales!B3", { textFormat: { italic: true } });
    // The font, and what conditional formatting gives a cell, show in the format in effect alone.
    for (let column of [0, 1]) {
      provider.effective.set(key(0, 0, column), { textFormat: { bold: true, fontFamily: "Roboto" }, backgroundColor: { red: 1 } });
    }
    provider.effective.set(key(0, 2, 1), { textFormat: { italic: true }, backgroundColor: { green: 1 } });
    provider.layouts.set(0, {
      rows: { 0: { pixelSize: 30 }, 3: { pixelSize: 21, hiddenByUser: true } },
      columns: { 1: { pixelSize: 64 } },
      hideGridlines: true,
    });
    let sheets = gatekeeper();
    let { actionId } = await sheets.queued([
      { op: "writeCells", range: "Sales!A2:C2", values: [["West", 7, "=B2+1"]] },
      { op: "clearRange", range: "Sales!A3" },
      { op: "formatCells", range: "Sales!B3", format: { bold: true } },
    ]);

    let outcome = await sheets.call("readDrawing", "Sales!A2:E4");

    expect(outcome.observations).toEqual(["Read how 20 cell(s) of the connected spreadsheet are drawn."]);
    let drawing = outcome.value as unknown as SpreadsheetDrawing;
    let head = { bold: true, fontFamily: "Roboto", fillColor: "#ff0000" };
    expect(drawing).toEqual({
      range: "Sales!A2:E4",
      sheet: { ...SALES, frozenRowCount: 1, gridlinesHidden: true },
      // The frozen row comes with the window, which starts below it.
      rows: [{ number: 1, size: 30 }, { number: 2, size: 21 }, { number: 3, size: 21 }, { number: 4, size: 21, hidden: true }],
      columns: [
        { number: 1, size: 100 }, { number: 2, size: 64 }, { number: 3, size: 100 }, { number: 4, size: 100 },
        { number: 5, size: 100 },
      ],
      cells: [
        [{ text: "Region", format: 0 }, { text: "Total", format: 0 }, null, null, null],
        [
          { text: "West", change: actionId, entered: "West", saved: "EMEA" },
          // Google Sheets decides how a number shows, and what a formula comes to.
          { pending: true, kind: "number", change: actionId, entered: 7, saved: "4" },
          { pending: true, change: actionId, entered: "=B2+1", saved: "8", savedFormula: "=B2*2" },
          null, null,
        ],
        [
          { change: actionId, entered: null, saved: "APAC" },
          { text: "5", kind: "number", format: 1, formatted: true },
          null, null, null,
        ],
        [null, null, null, null, null],
      ],
      // Each look once: the pending bold over what conditional formatting leaves in effect.
      formats: [head, { bold: true, italic: true, fillColor: "#00ff00" }],
      // Only the merges the drawing shows.
      merges: ["D2:E3"],
    });
    expect(provider.drawingReads).toEqual([[
      { sheetId: 0, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 5 },
      { sheetId: 0, startRowIndex: 1, endRowIndex: 4, startColumnIndex: 0, endColumnIndex: 5 },
    ]]);
  });

  it("draws with a cell a pending change writes over or clears the formula it holds, which may show nothing", async () => {
    let provider = budget();
    let blank = '=IF(B9="","",B9)';
    provider.results[blank] = "";
    provider.set("Sales!D2", blank);
    provider.set("Sales!D3", blank);
    let sheets = gatekeeper();
    let { actionId } = await sheets.queued([
      { op: "writeCells", range: "Sales!D2:E2", values: [["West", "East"]] },
      { op: "clearRange", range: "Sales!D3" },
    ]);

    let drawing = await drawingOf(sheets, "Sales!D2:E3");

    // The formula that shows nothing is told from the cell that holds nothing.
    expect(drawing.cells).toEqual([
      [{ text: "West", change: actionId, entered: "West", savedFormula: blank }, { text: "East", change: actionId, entered: "East" }],
      [{ change: actionId, entered: null, savedFormula: blank }, null],
    ]);
  });

  it("draws text formatted in parts by its runs, until a pending change writes the cell", async () => {
    let provider = budget();
    provider.theme = { ACCENT1: { red: 1 } };
    provider.runs.set(key(0, 0, 0), [
      { format: { bold: true, foregroundColorStyle: { themeColor: "ACCENT1" } } }, { startIndex: 3 },
      { startIndex: 4, format: { fontFamily: "Roboto", foregroundColor: { green: 1 } } },
    ]);
    let sheets = gatekeeper();

    let drawing = await drawingOf(sheets, "Sales!A1");
    expect(drawing.cells[0][0]).toEqual({ text: "Region", runs: [{ start: 0, format: 0 }, { start: 3 }, { start: 4, format: 1 }] });
    expect(drawing.formats).toEqual([{ bold: true, textColor: "#ff0000" }, { textColor: "#00ff00", fontFamily: "Roboto" }]);

    await sheets.queued([{ op: "writeCells", range: "Sales!A1", values: [["Area"]] }]);
    expect((await drawingOf(sheets, "Sales!A1")).cells[0][0]).not.toHaveProperty("runs");
  });

  it("draws a row nobody resized as tall as its largest text", async () => {
    let provider = budget();
    // Google reports such a row at the default size. One sized by hand is as it was sized, and
    // text merged down several rows makes none of them taller.
    for (let row of [0, 1, 2]) provider.effective.set(key(0, row, 0), { textFormat: { fontSize: 24 } });
    provider.layouts.set(0, { rows: { 1: { pixelSize: 30 } } });
    provider.sheets[0] = { ...provider.sheets[0], merges: [rectOf(2, 0, 2, 1)] };

    let drawing = await drawingOf(gatekeeper(), "Sales!A1:A4");

    expect(drawing.rows.map(row => row.size)).toEqual([43, 30, 21, 21]);
  });

  it("draws a row nobody resized as tall as the lines its text takes, wrapped in the width it has", async () => {
    let header = "Rating Scales Delivered to CM’s";
    let provider = current = new SheetsProvider([{ ...sheetMeta(0, "Sales"), merges: [rectOf(1, 0, 1, 2)] }], {
      "Sales!A1": header, "Sales!B1": header, "Sales!C1": header, "Sales!A2": header, "Sales!A3": "one\ntwo",
      "Sales!A4": "one\ntwo\nthree",
    }).install();
    let wrapped = { wrapStrategy: "WRAP", textFormat: { fontSize: 10 } };
    // Three lines in one column, bold and smaller; one where it does not wrap, and none in a
    // hidden column; two in the width of the columns it is merged across; a line for each line break,
    // in a cell with no look of its own too.
    provider.effective.set(key(0, 0, 0), { wrapStrategy: "WRAP", textFormat: { fontSize: 9, bold: true } });
    provider.effective.set(key(0, 0, 1), { textFormat: { fontSize: 10 } });
    provider.effective.set(key(0, 0, 2), wrapped);
    provider.effective.set(key(0, 1, 0), wrapped);
    provider.effective.set(key(0, 2, 0), { textFormat: { fontSize: 10 } });
    provider.layouts.set(0, { columns: { 2: { hiddenByUser: true } } });

    let drawing = await drawingOf(gatekeeper(), "Sales!A1:C4");

    expect(drawing.rows.map(row => row.size)).toEqual([48, 37, 37, 53]);
    expect(drawing.cells[3][0]).not.toHaveProperty("format");
  });

  it("keeps the fill a conditional rule gives a cell under one a pending change sets", async () => {
    let provider = budget();
    let [red, grey, blue] = [{ red: 1 }, { red: 0.5, green: 0.5, blue: 0.5 }, { blue: 1 }];
    // A rule's fill over no fill and over the cell's own, a band's under the rule's range, and
    // a fill no rule is over.
    provider.effective.set(key(0, 0, 0), { backgroundColor: red });
    provider.effective.set(key(0, 0, 1), { backgroundColor: grey });
    provider.setFormat("Sales!C1", { backgroundColor: blue });
    provider.effective.set(key(0, 0, 2), { backgroundColor: red });
    provider.effective.set(key(0, 0, 3), { backgroundColor: red });
    let row = (startColumnIndex: number, endColumnIndex: number) =>
      ({ sheetId: 0, startRowIndex: 0, endRowIndex: 1, startColumnIndex, endColumnIndex });
    provider.layouts.set(0, { conditionalFormats: [{ ranges: [row(0, 3)] }], bandedRanges: [{ range: row(1, 2) }] });
    let sheets = gatekeeper();
    await sheets.queued([{ op: "formatCells", range: "Sales!A1:D1", format: { fillColor: "#fff2cc" } }]);

    let drawing = await drawingOf(sheets, "Sales!A1:D1");

    expect(drawing.cells[0].map(cell => drawing.formats[cell!.format!].fillColor)).toEqual(["#ff0000", "#fff2cc", "#ff0000", "#fff2cc"]);
    expect(drawing.cells[0].every(cell => cell!.formatted)).toBe(true);
  });

  it("draws text turned in its cell, in a row nobody resized as tall as the text then stands", async () => {
    let provider = budget();
    provider.effective.set(key(0, 0, 0), { textRotation: { angle: 90 }, textFormat: { fontSize: 10 } });

    let drawing = await drawingOf(gatekeeper(), "Sales!A1:A2");

    expect(drawing.formats[drawing.cells[0][0]!.format!]).toMatchObject({ rotation: 90 });
    // "Region", six letters on end.
    expect(drawing.rows.map(row => row.size)).toEqual([49, 21]);
  });

  it("draws rows a pending change inserts as inserted, and a sheet one adds without asking Google", async () => {
    let provider = budget();
    let sheets = gatekeeper();
    let { actionId } = await sheets.queued([
      { op: "insertRows", sheet: "Sales", at: 2 },
      { op: "writeCells", range: "Sales!A2", values: [["new\nrow"]] },
      { op: "addSheet", title: "Notes", rowCount: 2, columnCount: 2 },
      { op: "writeCells", range: "Notes!A1", values: [["hello"]] },
    ]);

    let drawing = await drawingOf(sheets, "Sales!A1:A3");
    // The row is as tall as the two lines written into it, which are drawn as entered.
    expect(drawing.rows).toEqual([{ number: 1, size: 21 }, { number: 2, size: 37, inserted: true }, { number: 3, size: 21 }]);
    expect(drawing.cells.map(([cell]) => cell?.text ?? cell?.entered)).toEqual(["Region", "new\nrow", "EMEA"]);
    expect(drawing.cells[1][0]).toMatchObject({ change: actionId, entered: "new\nrow" });

    let reads = provider.drawingReads.length;
    let notes = await drawingOf(sheets, "Notes!A1:B2");
    expect(notes.cells).toEqual([[{ text: "hello", change: actionId, entered: "hello" }, null], [null, null]]);
    expect(notes.sheet).toMatchObject({ title: "Notes", rowCount: 2, columnCount: 2 });
    // No cell is asked of Google: only its theme, which a colour name would be looked up in.
    expect(provider.drawingReads).toHaveLength(reads);
    expect(provider.themeReads).toBe(1);
  });

  it("draws a theme colour queued on a sheet Google does not hold yet as the theme has it", async () => {
    let provider = budget();
    provider.theme = { ACCENT1: { red: 1, green: 0.4 }, TEXT: { blue: 1 } };
    let sheets = gatekeeper();
    await sheets.queued([
      { op: "addSheet", title: "Notes", rowCount: 2, columnCount: 2 },
      { op: "formatCells", range: "Notes!A1", format: { fillColor: "ACCENT1", textColor: "TEXT" } },
      { op: "formatCells", range: "Sales!A1", format: { fillColor: "ACCENT1" } },
    ]);

    expect((await drawingOf(sheets, "Notes!A1")).formats).toEqual([{ fillColor: "#ff6600", textColor: "#0000ff" }]);
    expect((await drawingOf(sheets, "Sales!A1")).formats).toEqual([{ fillColor: "#ff6600" }]);
  });

  it("draws a merge that starts outside the cells asked for with what its first cell holds", async () => {
    let provider = budget([{
      ...sheetMeta(0, "Sales", { frozenRowCount: 1 }),
      // One starting above and left of the window, one inside it, one in the frozen row and left of it.
      merges: [rectOf(1, 0, 3, 3), rectOf(3, 3, 1, 2), rectOf(0, 1, 1, 3)],
    }]);
    provider.setFormat("Sales!A2", { textFormat: { bold: true } });
    let sheets = gatekeeper();
    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B1", values: [["Sum"]] }]);

    let outcome = await sheets.call("readDrawing", "Sales!C3:E4");

    // The first cells are not counted among the cells drawn, and come in the one read reported.
    expect(outcome.observations).toEqual(["Read how 9 cell(s) of the connected spreadsheet are drawn."]);
    let drawing = outcome.value as unknown as SpreadsheetDrawing;
    expect(drawing.merges).toEqual(["A2:C4", "D4:E4", "B1:D1"]);
    expect(drawing.anchors).toEqual({
      A2: { text: "EMEA", format: 0 },
      B1: { text: "Sum", change: actionId, entered: "Sum", saved: "Total" },
    });
    expect(drawing.formats).toEqual([{ bold: true }]);
    expect(provider.drawingReads.at(-1)).toEqual([
      { sheetId: 0, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 },
      { sheetId: 0, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 1, endColumnIndex: 2 },
    ]);
    // A drawing holding every merge's first cell asks nothing more.
    let reads = provider.drawingReads.length;
    expect((await drawingOf(sheets, "Sales!A1:E4")).anchors).toBeUndefined();
    expect(provider.drawingReads).toHaveLength(reads + 1);
  });

  it("refuses a range of more cells than a drawing holds without listing its lines", async () => {
    current = new SheetsProvider([sheetMeta(0, "Tall", { rowCount: 5_000_000, columnCount: 2 })], {}).install();

    let refused = await gatekeeper().call("readDrawing", "Tall!A1:B5000000");

    expect(refused.error).toBe(
      "readDrawing may draw at most 10,000 cells, those of the sheet's frozen rows and columns included.");
  });

  it("draws a range without the frozen lines its caller names, which then count for nothing", async () => {
    current = new SheetsProvider(
      [sheetMeta(0, "Tall", { rowCount: 5000, columnCount: 8, frozenRowCount: 4000, frozenColumnCount: 1 })], {}).install();
    let sheets = gatekeeper();

    // The frozen rows come with a range past them, and are too many.
    expect((await sheets.call("readDrawing", "Tall!C4500:D4501")).error).toBe(
      "readDrawing may draw at most 10,000 cells, those of the sheet's frozen rows and columns included.");
    let { value, observations } = await sheets.call("readDrawing", "Tall!C4500:D4501", ["rows"]);

    let drawing = value as unknown as SpreadsheetDrawing;
    // The frozen column still comes, and the sheet is told as it is.
    expect(drawing.rows.map(({ number }) => number)).toEqual([4500, 4501]);
    expect(drawing.columns.map(({ number }) => number)).toEqual([1, 3, 4]);
    expect(drawing.sheet).toMatchObject({ frozenRowCount: 4000, frozenColumnCount: 1 });
    expect(observations).toEqual(["Read how 6 cell(s) of the connected spreadsheet are drawn."]);
    let bare = (await sheets.call("readDrawing", "Tall!C4500:D4501", ["rows", "columns"])).value as unknown as SpreadsheetDrawing;
    expect(bare.columns.map(({ number }) => number)).toEqual([3, 4]);
  });

  it("draws empty text entered in a cell, which Google returns as a value of no kind", async () => {
    let provider = budget();
    provider.enter("Sales!A3", "");
    let sheets = gatekeeper();

    // It shows nothing, but is not an empty cell, which text beside it would run on over.
    expect((await drawingOf(sheets, "Sales!A3:B3")).cells).toEqual([[{ text: "" }, { text: "5", kind: "number" }]]);
    expect((await drawingOf(sheets, "Sales!A4")).cells).toEqual([[null]]);
    // Reads through queued rows ask what each cell holds, and a change over one is checked against it.
    await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 10 }]);
    expect((await sheets.call("readRange", "Sales!A3", { valueMode: "formula" })).error).toBeUndefined();
    expect((await sheets.call("updateSpreadsheet", [{ op: "writeCells", range: "Sales!A3", values: [["x"]] }])).error)
      .toBeUndefined();
    expect((await drawingOf(sheets, "Sales!A3")).cells[0][0]).toEqual({ text: "x", change: expect.any(Number), entered: "x" });
  });

  it("keeps a mark for each of two deletes where the second takes the line the first was marked on", async () => {
    budget();
    let sheets = gatekeeper();
    let first = await sheets.queued([{ op: "deleteRows", sheet: "Sales", at: 5 }]);
    let second = await sheets.queued([{ op: "deleteRows", sheet: "Sales", at: 5, count: 2 }]);
    let columns = await sheets.queued([{ op: "deleteColumns", sheet: "Sales", at: "F" }, { op: "deleteColumns", sheet: "Sales", at: "E" }]);

    expect((await pendingOf(sheets, "Sales")).areas).toEqual([
      { change: first.actionId, op: "deleteRows", count: 1, range: "A5:D5" },
      { change: second.actionId, op: "deleteRows", count: 2, range: "A5:D5" },
      { change: columns.actionId, op: "deleteColumns", count: 1, after: true, range: "D1:D17" },
      { change: columns.actionId, op: "deleteColumns", count: 1, after: true, range: "D1:D17" },
    ]);
  });

  it("says how many rows and columns each sheet keeps in view, for a drawing to leave room for", async () => {
    budget([sheetMeta(0, "Sales", { frozenRowCount: 2, frozenColumnCount: 1 }), sheetMeta(7, "Q3 Plan", { index: 1 })]);
    let sheets = gatekeeper();

    let { pending, saved } = (await pendingOf(sheets, "Sales")).sheets;
    // As saved too: each lists its sheets as `getSpreadsheet()` does.
    for (let listed of [pending, saved]) {
      expect(listed.map(({ frozenRowCount, frozenColumnCount }) => ({ frozenRowCount, frozenColumnCount }))).toEqual([
        { frozenRowCount: 2, frozenColumnCount: 1 }, {},
      ]);
    }
  });

  it("marks a merge and an unmerge by their cells, a resize by its lines and their new size, and a freeze by the lines whose place it changes", async () => {
    budget([{ ...sheetMeta(0, "Sales", { frozenRowCount: 1 }), merges: [rectOf(4, 0, 2, 2)] }, sheetMeta(7, "Q3 Plan", { index: 1 })]);
    let sheets = gatekeeper();
    let changes: SheetChange[] = [
      { op: "mergeCells", range: "Sales!C2:D3", merge: "ALL" },
      { op: "unmergeCells", range: "Sales!A5:B6" },
      { op: "resizeRows", sheet: "Sales", at: 3, count: 2, height: 40 },
      { op: "resizeColumns", sheet: "Sales", at: "B", count: 1, width: 150 },
      // Through the rows of the merge the unmerge splits, which the merge would have kept it from.
      { op: "freeze", sheet: "Sales", rows: 5, columns: 2 },
    ];
    let { actionId: change } = await sheets.queued(changes);
    // Nothing more to see: the rows frozen are frozen already.
    let same = await sheets.queued([{ op: "freeze", sheet: "Sales", rows: 5 }]);

    let pending = await pendingOf(sheets, "Sales");

    // The unmerge is checked against the merges Google holds, so it is not stale.
    expect(pending.changes).toEqual([
      { id: change, type: "updateSpreadsheet", changes },
      { id: same.actionId, type: "updateSpreadsheet", changes: [{ op: "freeze", sheet: "Sales", rows: 5 }] },
    ]);
    expect(pending.areas).toEqual([
      { change, op: "mergeCells", range: "C2:D3" },
      { change, op: "unmergeCells", range: "A5:B6" },
      { change, op: "resizeRows", size: 40, range: "A3:F4" },
      { change, op: "resizeColumns", size: 150, range: "B1:B20" },
      { change, op: "freeze", frozen: { axis: "rows", before: 1, after: 5 }, range: "A2:F5" },
      { change, op: "freeze", frozen: { axis: "columns", before: 0, after: 2 }, range: "A1:B20" },
    ]);
    expect(pending.sheets.saved[0]).toMatchObject({ frozenRowCount: 1 });
    expect(pending.sheets.pending[0]).toMatchObject({ frozenRowCount: 5, frozenColumnCount: 2, touched: true });
  });

  it("moves a resize's mark with its rows, and takes it for neither an insert nor a delete", async () => {
    budget();
    let sheets = gatekeeper();
    let resize = await sheets.queued([{ op: "resizeRows", sheet: "Sales", at: 5, count: 2, height: 30 }]);
    let insert = await sheets.queued([{ op: "insertRows", sheet: "Sales", at: 2 }]);
    let unfreeze = await sheets.queued([{ op: "freeze", sheet: "Sales", rows: 3 }, { op: "freeze", sheet: "Sales", rows: 1 }]);

    expect((await pendingOf(sheets, "Sales")).areas).toEqual([
      { change: resize.actionId, op: "resizeRows", size: 30, range: "A6:F7" },
      { change: insert.actionId, op: "insertRows", range: "A2:F2" },
      // Of two freezes of the rows only what both leave shows: the one row now kept in view.
      { change: unfreeze.actionId, op: "freeze", frozen: { axis: "rows", before: 0, after: 1 }, range: "A1:F1" },
    ]);
  });

  it("marks a freeze by the leading lines it leaves frozen or lets go of, as the pending sheet numbers them", async () => {
    budget([
      sheetMeta(0, "Sales"), sheetMeta(7, "Q3 Plan", { index: 1, rowCount: 10, columnCount: 4 }),
      sheetMeta(8, "Ops", { index: 2, frozenRowCount: 4 }), sheetMeta(9, "Tax", { index: 3, frozenColumnCount: 1 }),
    ]);
    let sheets = gatekeeper();
    let frozen = await sheets.queued([
      { op: "freeze", sheet: "Sales", rows: 3 }, { op: "freeze", sheet: "Q3 Plan", rows: 3 },
      { op: "freeze", sheet: "Ops", rows: 2 }, { op: "freeze", sheet: "Tax", rows: 5, columns: 2 },
    ]);
    let moved = await sheets.queued([
      // Among the frozen rows, and before them all: either way they are frozen with the rest.
      { op: "insertRows", sheet: "Sales", at: 3, count: 2 }, { op: "insertRows", sheet: "Q3 Plan", at: 1, count: 2 },
      // Among the rows no longer frozen, which it would have joined.
      { op: "insertRows", sheet: "Ops", at: 4 },
      { op: "deleteRows", sheet: "Tax", at: 1, count: 3 },
      // Back to the column Google holds frozen, so nothing shows of either freeze of the columns.
      { op: "freeze", sheet: "Tax", columns: 1 },
    ]);
    let freeze = (axis: "rows" | "columns", before: number, after: number, range: string) =>
      ({ change: frozen.actionId, op: "freeze", frozen: { axis, before, after }, range });

    let sales = await pendingOf(sheets, "Sales");
    expect(sales.areas).toEqual([freeze("rows", 0, 5, "A1:F5"), { change: moved.actionId, op: "insertRows", range: "A3:F4" }]);
    expect(sales.sheets.pending.map(sheet => sheet.frozenRowCount)).toEqual([5, 5, 2, 2]);
    expect((await pendingOf(sheets, "Q3 Plan")).areas).toEqual([
      freeze("rows", 0, 5, "A1:D5"), { change: moved.actionId, op: "insertRows", range: "A1:D2" },
    ]);
    expect((await pendingOf(sheets, "Ops")).areas).toEqual([
      freeze("rows", 5, 2, "A3:F5"), { change: moved.actionId, op: "insertRows", range: "A4:F4" },
    ]);
    let tax = await pendingOf(sheets, "Tax");
    expect(tax.areas).toEqual([freeze("rows", 0, 2, "A1:F2"), { change: moved.actionId, op: "deleteRows", count: 3, range: "A1:F1" }]);
    // A change with nothing to show is listed all the same.
    expect(tax.changes.map(({ id, changes }) => [id, changes.map(({ op }) => op)])).toEqual([
      [frozen.actionId, ["freeze"]], [moved.actionId, ["deleteRows", "freeze"]],
    ]);
  });

  it("counts a copy's frozen lines from those it was copied with, and a sheet's from no more than it can keep", async () => {
    budget([sheetMeta(0, "Sales"), sheetMeta(7, "Q3 Plan", { index: 1, rowCount: 5, columnCount: 4, frozenRowCount: 3 })]);
    let sheets = gatekeeper();
    let copied = await sheets.queued([
      { op: "freeze", sheet: "Sales", rows: 3 },
      { op: "duplicateSheet", sheet: "Sales", title: "Copy" },
      { op: "duplicateSheet", sheet: "Sales", title: "Kept" },
      { op: "freeze", sheet: "Copy", rows: 0 },
    ]);
    // Without the freeze, the three rows left would all be frozen, which no sheet's are.
    let cut = await sheets.queued([
      { op: "freeze", sheet: "Q3 Plan", rows: 0 }, { op: "deleteRows", sheet: "Q3 Plan", at: 4, count: 2 },
    ]);

    expect((await pendingOf(sheets, "Copy")).areas).toEqual([
      { change: copied.actionId, op: "freeze", frozen: { axis: "rows", before: 3, after: 0 }, range: "A1:F3" },
    ]);
    let kept = await pendingOf(sheets, "Kept");
    expect(kept.areas).toEqual([]);
    expect(kept.sheets.pending.find(({ title }) => title === "Kept")).toMatchObject({ frozenRowCount: 3 });
    expect((await pendingOf(sheets, "Q3 Plan")).areas).toEqual([
      { change: cut.actionId, op: "freeze", frozen: { axis: "rows", before: 2, after: 0 }, range: "A1:D2" },
      { change: cut.actionId, op: "deleteRows", count: 2, after: true, range: "A3:D3" },
    ]);
  });

  it("draws lines at the size a pending change gives them, and the merges and frozen lines pending changes leave", async () => {
    let provider = budget([{ ...sheetMeta(0, "Sales"), merges: [rectOf(4, 0, 2, 2)] }, sheetMeta(7, "Q3 Plan", { index: 1 })]);
    for (let row of [0, 2]) provider.effective.set(key(0, row, 0), { textFormat: { fontSize: 24 } });
    let sheets = gatekeeper();
    await sheets.queued([
      { op: "mergeCells", range: "Sales!C2:D3" },
      { op: "unmergeCells", range: "Sales!A5:B6" },
      // At the size of a row nobody resized, which is then not made as tall as its text.
      { op: "resizeRows", sheet: "Sales", at: 3, height: 21 },
      { op: "resizeColumns", sheet: "Sales", at: "B", width: 150 },
      { op: "freeze", sheet: "Sales", rows: 1 },
    ]);

    let drawing = await drawingOf(sheets, "Sales!A3:D6");

    expect(drawing.sheet).toMatchObject({ frozenRowCount: 1 });
    expect(drawing.rows.map(({ number, size }) => [number, size])).toEqual([[1, 43], [3, 21], [4, 21], [5, 21], [6, 21]]);
    expect(drawing.columns.map(({ size }) => size)).toEqual([100, 150, 100, 100]);
    // The merge queued, which starts above the window, and not the one unmerged.
    expect(drawing.merges).toEqual(["C2:D3"]);
    expect(Object.keys(drawing.anchors ?? {})).toEqual(["C2"]);
  });

  it("draws a sheet a pending change adds or copies with the merges the pending changes leave it", async () => {
    budget([
      { ...sheetMeta(0, "Sales"), merges: [rectOf(5, 0, 2, 2)] },
      { ...sheetMeta(7, "Q3 Plan", { index: 1, rowCount: 10, columnCount: 4 }), merges: [rectOf(0, 0, 1, 2)] },
    ]);
    let sheets = gatekeeper();
    await sheets.queued([
      { op: "addSheet", title: "New" },
      { op: "mergeCells", range: "New!A1:B2" },
      // A copy has the merges its original has then, and its own after: none made on its original since.
      { op: "duplicateSheet", sheet: "Q3 Plan", title: "Plan 2" },
      { op: "mergeCells", range: "'Q3 Plan'!A3:B4" },
      { op: "mergeCells", range: "'Plan 2'!C1:D2" },
      { op: "mergeCells", range: "Sales!A1:B2" },
      { op: "unmergeCells", range: "Sales!A6:B7" },
      { op: "duplicateSheet", sheet: "Sales", title: "Copy" },
      { op: "mergeCells", range: "Sales!D1:E2" },
      { op: "duplicateSheet", sheet: "Copy", title: "Copy 2" },
      { op: "mergeCells", range: "Copy!C4:D5" },
      { op: "deleteSheet", sheet: "Sales" },
    ]);
    let merges = async (range: string) => (await drawingOf(sheets, range)).merges;

    expect(await merges("New!A1:C3")).toEqual(["A1:B2"]);
    expect(await merges("'Plan 2'!A1:D10")).toEqual(["A1:B1", "C1:D2"]);
    expect(await merges("'Q3 Plan'!A1:D10")).toEqual(["A1:B1", "A3:B4"]);
    expect(await merges("Copy!A1:F8")).toEqual(["A1:B2", "C4:D5"]);
    expect(await merges("'Copy 2'!A1:F8")).toEqual(["A1:B2"]);
  });

  it("draws by A1 range where Google refuses a read by grid range, the grant being one that may only read", async () => {
    let provider = budget([sheetMeta(0, "Sales"), {
      ...sheetMeta(7, "Q3 Plan", { index: 1, rowCount: 10, columnCount: 4, frozenRowCount: 1 }), merges: [rectOf(2, 0, 2, 2)],
    }]);
    provider.set("'Q3 Plan'!A1", "Quarter");
    provider.set("'Q3 Plan'!A3", "Q3");
    provider.theme = { ACCENT1: { red: 1 } };
    let sheets = gatekeeper();
    await sheets.queued([
      { op: "writeCells", range: "'Q3 Plan'!C3", values: [["plan"]] },
      { op: "addSheet", title: "Notes", rowCount: 2, columnCount: 2 },
      { op: "formatCells", range: "Notes!A1", format: { fillColor: "ACCENT1" } },
    ]);
    provider.readOnlyGrant = true;
    provider.requests = [];

    let drawing = await drawingOf(sheets, "'Q3 Plan'!A3:C4");

    // The frozen row and the window are two ranges of the one sheet, each placed where it starts.
    expect(drawing.rows.map(({ number }) => number)).toEqual([1, 3, 4]);
    expect(drawing.cells.map(row => row.map(cell => cell?.text ?? null))).toEqual([
      ["Quarter", null, null], ["Q3", null, "plan"], [null, null, null],
    ]);
    expect(drawing.merges).toEqual(["A3:B4"]);
    let reads = provider.requests.filter(url => url.searchParams.get("fields")?.includes("effectiveFormat"));
    expect(reads.map(url => [url.pathname.endsWith(":getByDataFilter") ? "byGridRange" : "byA1", url.searchParams.getAll("ranges")]))
      .toEqual([["byGridRange", []], ["byA1", ["'Q3 Plan'!A1:C1", "'Q3 Plan'!A3:C4"]]]);
    // Refused once, a token is not asked by grid range again. Another, as a wider grant issues, is.
    let token = "read-only";
    let api = new GoogleSheetsApi(async () => token);
    let asked = async () => {
      provider.requests = [];
      await api.readDrawing("sheet-1", [{ sheetId: 7, rect: { startRow: 2, endRow: 4, startColumn: 0, endColumn: 3 } }], provider.sheets);
      return provider.requests.map(url => url.pathname.endsWith(":getByDataFilter") ? "byGridRange" : "byA1");
    };
    expect([await asked(), await asked()]).toEqual([["byGridRange", "byA1"], ["byA1"]]);
    token = "read-write";
    provider.readOnlyGrant = false;
    expect(await asked()).toEqual(["byGridRange"]);
    provider.readOnlyGrant = true;

    // A sheet Google does not hold takes the theme alone, which such a grant is answered as any is.
    expect((await drawingOf(sheets, "Notes!A1")).formats).toEqual([{ fillColor: "#ff0000" }]);
    expect(provider.themeReads).toBe(1);
  });

  it("reads a drawing by A1 range in as many requests as keep each URL one Google takes, and draws them as one", async () => {
    let title = "売上".repeat(50);
    let provider = current = new SheetsProvider([sheetMeta(0, title, { rowCount: 40, columnCount: 4 })], {}).install();
    provider.set(`'${title}'!A1`, "first");
    provider.set(`'${title}'!A35`, "last");
    // A rule's fill on the last row drawn. Google tells of a rule only with the ranges it is
    // over, so the answer with the first row has another rule and not this one.
    provider.effective.set(key(0, 34, 0), { backgroundColor: { red: 1 } });
    let over = (startRowIndex: number) => ({ ranges: [{ sheetId: 0, startRowIndex, endRowIndex: startRowIndex + 1 }] });
    provider.layouts.set(0, { conditionalFormats: [over(0), over(34)] });
    let sheets = gatekeeper();
    await sheets.queued([
      // Every other row: each row left is a range of its own in the sheet Google holds.
      ...Array.from({ length: 17 }, (_row, n) => ({ op: "deleteRows" as const, sheet: title, at: n + 2 })),
      { op: "formatCells", range: `'${title}'!A18`, format: { fillColor: "#fff2cc" } },
    ]);
    provider.readOnlyGrant = true;
    provider.requests = [];

    let drawing = await drawingOf(sheets, `'${title}'!A1:B18`);

    expect(drawing.cells.map(([cell]) => cell?.text)).toEqual(["first", ...Array.from({ length: 16 }, () => undefined), "last"]);
    expect(drawing.formats[drawing.cells[17][0]!.format!].fillColor).toBe("#ff0000");
    let byA1 = provider.requests.filter(url => url.searchParams.has("ranges"));
    expect(byA1.length).toBeGreaterThan(1);
    expect(byA1.flatMap(url => url.searchParams.getAll("ranges"))).toHaveLength(18);
    expect(byA1.every(url => url.href.length <= 15_000)).toBe(true);

    // A row frozen once the first of them is answered is in none of them: the sheet has changed.
    provider.beforeDrawingByRange = () => {
      provider.beforeDrawingByRange = () => { provider.sheets[0].frozenRowCount = 1; };
    };
    expect((await sheets.call("readDrawing", `'${title}'!A1:B18`)).error).toBe("The spreadsheet changed while it was read. Try again.");
  });

  it("says the spreadsheet changed where a sheet's title is no longer its own once a drawing is read by A1 range", async () => {
    let provider = budget();
    let sheets = gatekeeper();
    let titled = (id: number, title: string) => { provider.sheets.find(sheet => sheet.id === id)!.title = title; };
    let changed = "The spreadsheet changed while it was read. Try again.";

    // So it is where the read is by grid range, of rows the sheet has lost since it was listed.
    let plan = provider.sheets.find(sheet => sheet.title === "Q3 Plan")!;
    let { rowCount } = plan;
    provider.beforeDrawingByRange = () => { plan.rowCount = 1; };
    expect((await sheets.call("readDrawing", "'Q3 Plan'!A1:B2")).error).toBe(changed);
    plan.rowCount = rowCount;
    // And of a sheet that answers, with rows frozen since: the window was worked out without them.
    provider.beforeDrawingByRange = () => { plan.frozenRowCount = 2; };
    expect((await sheets.call("readDrawing", "'Q3 Plan'!A5:B6")).error).toBe(changed);
    expect((await drawingOf(sheets, "'Q3 Plan'!A5:B6")).rows.map(({ number }) => number)).toEqual([1, 2, 5, 6]);
    delete plan.frozenRowCount;
    provider.readOnlyGrant = true;
    provider.beforeDrawingByRange = () => { plan.columnCount++; };
    expect((await sheets.call("readDrawing", "'Q3 Plan'!A1:B2")).error).toBe(changed);
    plan.columnCount--;

    // Renamed, so the range names no sheet; then another sheet given its title, which Google
    // answers with that sheet's cells.
    provider.beforeDrawingByRange = () => titled(0, "Sold");
    expect((await sheets.call("readDrawing", "Sales!A1:B2")).error).toBe(changed);
    provider.beforeDrawingByRange = () => {
      titled(7, "Old plan");
      titled(0, "Q3 Plan");
    };
    expect((await sheets.call("readDrawing", "'Q3 Plan'!A1:B2")).error).toBe(changed);

    // A refusal of the read by A1 range is the one told, as is a 400 that is not of a range.
    provider.beforeDrawingByRange = SCOPE_INSUFFICIENT;
    expect((await sheets.call("readDrawing", "'Q3 Plan'!A1:B2")).error).toContain("[http=403]");
    provider.beforeDrawingByRange = () => new Response("<html><title>Error 400 (Bad Request)</title></html>", { status: 400 });
    expect((await sheets.call("readDrawing", "'Q3 Plan'!A1:B2")).error).toContain("[http=400]");
  });

  it("puts the answers to a drawing read sent in parts together with each merge once", () => {
    let [first, across] = [{ startRowIndex: 0, endRowIndex: 1, endColumnIndex: 2 }, { startRowIndex: 0, endRowIndex: 9, startColumnIndex: 3 }];
    let answer = (merges: object[], startRow: number) => ({ sheets: [{ properties: { sheetId: 7 }, merges, data: [{ startRow }] }] });

    // A merge reaching into the ranges of two answers comes in both.
    expect(combinedDrawing([answer([first, across], 0), answer([{ ...across }], 8)]).sheets).toEqual([{
      properties: { sheetId: 7 }, merges: [first, across], conditionalFormats: [], bandedRanges: [], charts: [],
      data: [{ startRow: 0 }, { startRow: 8 }],
    }]);
  });

  it("draws the merges Google holds beside the cells drawn where no pending change consults the sheet's", async () => {
    let provider = budget([{ ...sheetMeta(0, "Sales"), merges: [rectOf(1, 0, 2, 2), rectOf(10, 0, 2, 2)] }, sheetMeta(7, "Q3 Plan", { index: 1 })]);
    let sheets = gatekeeper();
    await sheets.queued([{ op: "resizeColumns", sheet: "Sales", at: "A", width: 60 }]);
    provider.mergeReads = [];

    let drawing = await drawingOf(sheets, "Sales!A1:B3");

    expect(drawing.merges).toEqual(["A2:B3"]);
    expect(drawing.columns.map(({ size }) => size)).toEqual([60, 100]);
    // The drawing's own read answers them: no read of the sheet's merges is made for it.
    expect(provider.mergeReads).toEqual([]);
  });

  it("says what a drawing's cells make it refuse only once the read is authorized", async () => {
    let provider = budget([sheetMeta(0, "Sales"), sheetMeta(5, "Q", { index: 1, rowCount: 5, columnCount: 5 })]);
    provider.set("Sales!A1", '=IF(TRUE,"\uE000",Q!A1)');
    let sheets = gatekeeper();
    await sheets.queued([
      { op: "deleteSheet", sheet: "Q" }, { op: "addSheet", title: "Q" }, { op: "renameSheet", sheet: "Q", title: "Renamed" },
    ]);

    let refused = await sheets.call("readDrawing", "Sales!A1");

    expect(refused.error).toContain("These ranges hold a formula that cannot be shown");
    expect(refused.observations).toEqual(["Looked up a range in the connected spreadsheet with the queued changes applied."]);
  });

  it("reads a large sheet a window at a time, each no larger than 10,000 cells with its frozen lines", async () => {
    let provider = current = new SheetsProvider(
      [sheetMeta(0, "Big", { rowCount: 5000, columnCount: 100, frozenRowCount: 2, frozenColumnCount: 1 })],
      { "Big!A1": "corner", "Big!CV5000": "last" },
    ).install();
    let sheets = gatekeeper();

    let far = await drawingOf(sheets, "Big!C4911:CV5000");
    expect(far.rows.map(({ number }) => number)).toEqual([1, 2, ...Array.from({ length: 90 }, (_row, n) => 4911 + n)]);
    expect(far.columns.map(({ number }) => number)).toEqual([1, ...Array.from({ length: 98 }, (_column, n) => 3 + n)]);
    expect(far.cells[0][0]).toEqual({ text: "corner" });
    expect(far.cells.at(-1)!.at(-1)).toEqual({ text: "last" });
    // Only the window and the frozen lines beside it are asked of Google.
    expect(provider.drawingReads.at(-1)).toEqual([
      { sheetId: 0, startRowIndex: 0, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 1 },
      { sheetId: 0, startRowIndex: 0, endRowIndex: 2, startColumnIndex: 2, endColumnIndex: 100 },
      { sheetId: 0, startRowIndex: 4910, endRowIndex: 5000, startColumnIndex: 0, endColumnIndex: 1 },
      { sheetId: 0, startRowIndex: 4910, endRowIndex: 5000, startColumnIndex: 2, endColumnIndex: 100 },
    ]);

    // 99 columns with the frozen one: 101 rows are 9,999 cells, and 102 too many.
    expect((await drawingOf(sheets, "Big!C3:CV101")).cells).toHaveLength(101);
    let reads = provider.drawingReads.length;
    let refused = await sheets.call("readDrawing", "Big!C3:CV102");
    expect(refused.error).toBe(
      "readDrawing may draw at most 10,000 cells, those of the sheet's frozen rows and columns included.");
    // Refused before Google is asked, and said only once the read is authorized.
    expect(provider.drawingReads).toHaveLength(reads);
    expect(refused.observations).toEqual(["Looked up a range in the connected spreadsheet with the queued changes applied."]);
    expect((await sheets.call("readDrawing", "Big!A:A")).observations).toEqual([]);
  });

  it("reports each drawing a preview reads after a sheet's pending changes, as a read of its own", async () => {
    budget();
    let sheets = gatekeeper();
    await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [["x"]] }]);

    let { changes, drawings, observed } = await hooks().previewSheets(sheets.facet, "Sales", ["sales!A1:B2", "Sales!A3:B4"]);

    expect(changes.areas).toHaveLength(1);
    expect(drawings.map(({ range }) => range)).toEqual(["Sales!A1:B2", "Sales!A3:B4"]);
    expect(observed).toEqual([
      "Read Google Sheets pending changes",
      "Read a Google Sheets drawing of Sales!A1:B2", "Read a Google Sheets drawing of Sales!A3:B4",
    ]);
  });
});

// What a bound spreadsheet stores, by its literal keys, so that moving its code cannot move its
// storage.
describe("Google Sheets stored layout", () => {
  /** The value under `key`, as the synchronous KV reads it. */
  async function stored(facet: string, key: string): Promise<unknown> {
    let { kv } = await hooks().storedValue(facet, "sheets", key);
    return kv === undefined ? undefined : JSON.parse(kv);
  }

  it("keeps its journal and markers under the keys it has always used", async () => {
    let provider = budget();
    let sheets = gatekeeper();
    let first = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    let second = await sheets.queued([{ op: "writeCells", range: "Sales!B3", values: [[7]] }]);
    expect(await hooks().storedKeys(sheets.facet, "sheets"))
      .toEqual(["sheets:action:1", "sheets:action:2", "sheets:nextActionId"]);
    expect(await stored(sheets.facet, "sheets:action:1")).toEqual({
      v: 2, state: "pending",
      action: {
        kind: "editSheetValues",
        payload: {
          changes: [expect.objectContaining({ op: "writeCells", sheetId: 0 })],
          sheets: { 0: "Sales" }, guard: expect.any(Object),
          marker: { id: expect.any(Number), token: expect.any(String) },
        },
      },
    });

    expect(await sheets.apply(first.actionId!)).toBeNull();
    expect(await sheets.reject(second.actionId!)).toBeNull();
    let third = await sheets.queued([{ op: "writeCells", range: "Sales!B3", values: [[8]] }]);

    expect(third.actionId).toBe(3);
    expect(await hooks().storedKeys(sheets.facet, "sheets")).toEqual([
      "applied:sheets:action:", "sheets:action:3", "sheets:nextActionId", "sheets:staleMarkers",
    ]);
    expect(await stored(sheets.facet, "sheets:nextActionId")).toBe(4);
    expect(await stored(sheets.facet, "applied:sheets:action:")).toEqual([1]);
    expect(await stored(sheets.facet, "sheets:staleMarkers"))
      .toEqual([{ id: markerOf(provider.batches[0]), sentAt: expect.any(Number) }]);
  });

  it("reads a marker list and journal stored before it first starts", async () => {
    let provider = budget();
    let sheets = gatekeeper();
    // A bare ID is a marker last sent long ago; a counter carries on from where it was.
    await hooks().writeStored(sheets.facet, "sheets", [
      { kind: "put", key: "sheets:staleMarkers", value: [9] },
      { kind: "put", key: "sheets:nextActionId", value: 12 },
    ], "kv");
    await hooks().restartFacet(sheets.facet);

    let { actionId } = await sheets.queued([{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    expect(actionId).toBe(12);
    expect(await sheets.apply(actionId!)).toBeNull();
    expect(provider.batches.map(deletedBy)).toEqual([[9]]);
  });
});

describe("Google Sheets edits through a read and write Drive binding", () => {
  const ROOT = "folder-root";
  const ACCOUNT = { scope: { kind: "account" }, access: "write" } as const;
  const FOLDER = { scope: { kind: "folder", folderId: ROOT }, access: "write" } as const;
  const fileBinding = (fileId: string) =>
    ({ scope: { kind: "file", fileId }, access: "write" } as const);
  type Binding = typeof ACCOUNT | typeof FOLDER | ReturnType<typeof fileBinding> |
    { scope: typeof ACCOUNT.scope; access: "write"; deployment: "read" } | { scope: typeof ACCOUNT.scope };
  const GRANTED = [GOOGLE_DRIVE_RESOURCE.urlPattern, DRIVE_WRITES_GRANT];
  const COMMENTS = { tag: "driveComments", label: "Drive comments" };
  const RENAMES = { tag: "driveRenames", label: "Drive renames" };
  const FILE_KINDS = [
    { tag: "driveCopies", label: "Drive copies" },
    { tag: "driveExportCopies", label: "Drive exported copies" },
    { tag: "driveUploads", label: "Drive uploads" },
  ];
  const OUT_OF_SCOPE = "That file is no longer in this connection's scope.";
  const DEPLOYMENT_READ_ONLY =
    "This deployment keeps Google Drive read-only, so no Google Drive connection can make " +
    "changes, and none can be connected with read and write access. Only the deployment's " +
    "administrator can change that.";
  const HELD = /^An earlier change's outcome is still unknown/;

  /** Every Sheets API request, in order; it answers none of them. */
  class SheetsRequests implements ProviderFake {
    readonly requests: string[] = [];

    async handle(request: Request): Promise<Response | undefined> {
      let url = new URL(request.url);
      if (url.hostname === "sheets.googleapis.com") this.requests.push(`${request.method} ${url.pathname}`);
      return undefined;
    }
  }

  let drive: DriveFiles;
  let sheetsRequests: SheetsRequests;

  /** Spreadsheets `sheet-1` (the current provider) and `sheet-2`, with the Drive that holds them. */
  function spreadsheets() {
    let first = budget();
    let second = new SheetsProvider([sheetMeta(0, "Sales")], { "Sales!A1": "Region" }, "sheet-2");
    first.install(second, drive);
    return { first, second };
  }

  /** The Sheets provider `first` with only `drive` and the request log beside it. */
  function serve(first: SheetsProvider, ...others: ProviderFake[]) {
    first.install(sheetsRequests, ...others, drive);
  }

  let facetCount = 0;

  /** One Drive gatekeeper over its own storage, reached as `binding` says, with calls on fresh sessions. */
  function connection(binding: Binding, facet = `drive-sheets-editors-${++facetCount}`) {
    let call = (fileId: string, method: string, ...args: unknown[]) =>
      hooks().callDriveNative(facet, binding, "openGoogleSheet", fileId, method, args);
    return {
      facet,
      call,
      queued: async (fileId: string, changes: SheetChange[]) => {
        let outcome = await call(fileId, "updateSpreadsheet", changes);
        if (outcome.error !== undefined) throw new Error(outcome.error);
        if (outcome.actionId === undefined) throw new Error("updateSpreadsheet queued nothing");
        return outcome.actionId;
      },
      read: async (fileId: string, range: string) => call(fileId, "readRange", range),
      apply: (actionId: number) => hooks().applyDrive(facet, binding, actionId),
      reject: (actionId: number) => hooks().rejectDriveEdit(facet, binding, actionId),
      queuedIds: () => hooks().driveQueued(facet, binding),
      describe: () => hooks().describeDrive(facet, binding),
      autoApprovable: () => hooks().driveAutoApprovable(facet, binding),
      restart: () => hooks().restartDrive(facet),
      /** What the binding keeps of spreadsheet `fileId`. */
      state: async (fileId: string) => {
        let json = await hooks().driveStored(facet, binding, `${SHEETS_STATE_PREFIX}${fileId}`);
        return json === null ? undefined : JSON.parse(json) as DriveSheetsState;
      },
      writeState: (fileId: string, state: DriveSheetsState) => hooks().writeDriveStored(
        facet, binding, `${SHEETS_STATE_PREFIX}${fileId}`, JSON.stringify(state)),
      states: () => hooks().driveStoredKeys(facet, binding, SHEETS_STATE_PREFIX),
    };
  }

  beforeEach(async () => {
    drive = new DriveFiles({
      "my-root": { name: "My Drive", mimeType: FOLDER_MIME, parents: [] },
      [ROOT]: { name: "Reports", mimeType: FOLDER_MIME, parents: ["my-root"] },
      elsewhere: { name: "Elsewhere", mimeType: FOLDER_MIME, parents: ["my-root"] },
      "sheet-1": { name: "Budget", mimeType: SHEET_MIME, parents: [ROOT] },
      "sheet-2": { name: "Forecast", mimeType: SHEET_MIME, parents: [ROOT] },
      "doc-1": { name: "Notes", mimeType: DOC_MIME, parents: [ROOT] },
    });
    sheetsRequests = new SheetsRequests();
    await hooks().setDriveGrants(GRANTED);
  });

  it("holds a spreadsheet's later changes behind its own lost write, and no other spreadsheet's", async () => {
    let { first, second } = spreadsheets();
    let account = connection(ACCOUNT);
    let lost = await account.queued("sheet-1", [{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    first.nextFailure = "dropped";
    first.afterNextBatch = () => first.set("Sales!B2", 5);
    expect(await account.apply(lost)).toBe(APPLY_OUTCOME_UNKNOWN_MESSAGE);
    await account.reject(lost);

    let later = await account.queued("sheet-1", [{ op: "writeCells", range: "Sales!B3", values: [[7]] }]);
    let other = await account.queued("sheet-2", [{ op: "writeCells", range: "Sales!B1", values: [[1]] }]);
    expect(await account.apply(later)).toMatch(HELD);
    expect(await account.apply(other)).toBeNull();
    expect(second.get("Sales!B1")).toBe(1);

    // Each spreadsheet keeps its own markers.
    expect((await account.state("sheet-1"))!.markers)
      .toEqual([{ id: markerOf(first.batches[0]), sentAt: expect.any(Number), unknown: true }]);
    expect((await account.state("sheet-2"))!.markers)
      .toEqual([{ id: markerOf(second.batches[0]), sentAt: expect.any(Number) }]);
    expect(await account.states())
      .toEqual([`${SHEETS_STATE_PREFIX}sheet-1`, `${SHEETS_STATE_PREFIX}sheet-2`]);
  });

  it("remembers a spreadsheet's applied changes past the journal's memory of the binding's", async () => {
    let provider = budget();
    serve(provider);
    let account = connection(ACCOUNT);
    let first = await account.queued("sheet-1", [{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    // Built on the first: it overwrites what the first writes.
    let second = await account.queued("sheet-1", [{ op: "writeCells", range: "Sales!B2:B3", values: [[7], [8]] }]);
    expect(await account.apply(first)).toBeNull();

    // A hundred and one other writes of the binding are applied in between.
    await hooks().retireDriveActions(account.facet, ACCOUNT, 101);
    expect(await account.apply(second)).toBeNull();
    expect(provider.get("Sales!B3")).toBe(8);
    expect((await account.state("sheet-1"))!.applied).toEqual([first, second]);

    // The list keeps the last hundred.
    await account.writeState("sheet-1", {
      ...(await account.state("sheet-1"))!, applied: Array.from({ length: 100 }, (_, i) => 1000 + i),
    });
    let third = await account.queued("sheet-1", [{ op: "writeCells", range: "Sales!B4", values: [[9]] }]);
    expect(await account.apply(third)).toBeNull();
    let { applied } = (await account.state("sheet-1"))!;
    expect(applied).toHaveLength(100);
    expect(applied.at(-1)).toBe(third);
    expect(applied[0]).toBe(1001);
  });

  it("keeps a spreadsheet's state for a change left staged, which still applies, and sweeps it after", async () => {
    let provider = budget();
    serve(provider);
    let account = connection(ACCOUNT);
    let first = await account.queued("sheet-1", [{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    // Built on the first, and held before the kernel answers its submission, as an activation that
    // ended there would leave it: staged, which no listing shows.
    await hooks().holdDriveSubmission(account.facet, ACCOUNT, "updateSpreadsheet",
      [[{ op: "writeCells", range: "Sales!B2:B3", values: [[7], [8]] }]], ["openGoogleSheet", "sheet-1"]);
    let staged = first + 1;
    // The number was noted as it was allocated.
    expect((await account.state("sheet-1"))!.queued).toEqual([first, staged]);
    expect(await account.queuedIds()).toEqual([first]);

    expect(await account.apply(first)).toBeNull();
    // A new session sweeps: the journal still holds the staged change, so its file's state stays.
    await account.read("sheet-1", "Sales!A1");
    expect((await account.state("sheet-1"))!.queued).toEqual([staged]);
    await hooks().retireDriveActions(account.facet, ACCOUNT, 101);
    // Approving the staged change applies it, built on the first, which its state remembers.
    expect(await account.apply(staged)).toBeNull();
    expect(provider.get("Sales!B3")).toBe(8);
    expect((await account.state("sheet-1"))!.queued).toEqual([]);
    // The kernel's answer arriving after the approval changes nothing.
    expect(await hooks().releaseDriveSubmission()).toEqual({});

    // Its markers can still land, so the state stays until they no longer can.
    await account.read("sheet-1", "Sales!A1");
    expect(await account.states()).toEqual([`${SHEETS_STATE_PREFIX}sheet-1`]);
    let state = (await account.state("sheet-1"))!;
    await account.writeState("sheet-1", {
      ...state,
      markers: state.markers.map(entry => typeof entry === "number" ? entry
        : { ...entry, sentAt: entry.sentAt - MARKER_RETENTION_MS }),
    });
    // Twenty-five idle spreadsheets besides: the twenty written most recently are kept.
    for (let i = 0; i < 25; i++) {
      await account.writeState(`idle-${i}`, { markers: [], applied: [], queued: [], at: i });
    }
    await account.read("sheet-1", "Sales!A1");
    let kept = await account.states();
    expect(kept).toHaveLength(20);
    expect(kept).not.toContain(`${SHEETS_STATE_PREFIX}idle-0`);
    expect(kept).toContain(`${SHEETS_STATE_PREFIX}sheet-1`);
  });

  it("queues a change sent before the one before it has queued after it, built on it", async () => {
    let provider = budget();
    serve(provider);
    let file = connection(fileBinding("sheet-1"));
    let hold = drive.holdNextBatch();

    let calling = hooks().callDriveNativeTwice(file.facet, fileBinding("sheet-1"), "openGoogleSheet",
      "sheet-1", ["updateSpreadsheet", [{ op: "writeCells", range: "Sales!B2", values: [[6]] }]],
      ["updateSpreadsheet", [{ op: "writeCells", range: "Sales!B2", values: [[7]] }]]);
    await hold.reached;
    await scheduler.wait(5);
    expect(drive.batches()).toEqual([["sheet-1"]]);
    hold.release();
    let { outcomes, submitted } = await calling;

    expect(outcomes).toEqual([{}, {}]);
    expect(submitted.map(({ actionId }) => actionId)).toEqual([1, 2]);
    // The second was prepared with the first pending: it builds on it.
    expect(await file.apply(2)).toBe(EDIT_OUT_OF_ORDER);
    expect(await file.apply(1)).toBeNull();
    expect(await file.apply(2)).toBeNull();
    expect(provider.get("Sales!B2")).toBe(7);
  });

  it("refuses every write, and each read a preview draws from, of a spreadsheet that left the folder before any Sheets request", async () => {
    let provider = budget();
    serve(provider);
    let folder = connection(FOLDER);
    let writes = Object.getOwnPropertyNames(GoogleSpreadsheetSessionImpl.prototype)
      .filter(name => name !== "constructor" && !name.startsWith("#") &&
        !Object.getOwnPropertyNames(GoogleSpreadsheetReadSessionImpl.prototype).includes(name));
    let args: Record<string, unknown[]> = {
      updateSpreadsheet: [[{ op: "writeCells", range: "Sales!B2", values: [[6]] }]],
      // The reads a preview draws from, which only a session that queues changes has.
      getPendingChanges: ["Sales"],
      readDrawing: ["Sales!A1:B2"],
      // Only a font a drawing names is read, and no drawing was.
      readFont: ["Oxygen", 400, false],
      // Declarations, the same for every spreadsheet: answered whatever has become of this one.
      getRenderingTypes: [],
    };
    // Every method only that session has is called here, so a new one cannot be left out.
    expect(writes.toSorted()).toEqual(Object.keys(args).toSorted());

    for (let method of writes) {
      // A read is refused as any read of the file is.
      let refusal = method === "updateSpreadsheet" ? OUT_OF_SCOPE
        : method === "getRenderingTypes" ? undefined
        : method === "readFont" ? expect.stringContaining('no drawing read names a font "Oxygen"')
        : "The requested file is outside this Drive binding.";
      sheetsRequests.requests.length = 0;
      let refused = await hooks().callDriveNativeAfter(
        folder.facet, FOLDER, "openGoogleSheet", "sheet-1", method, args[method], [],
        async () => { drive.files.get("sheet-1")!.parents = ["elsewhere"]; });
      drive.files.get("sheet-1")!.parents = [ROOT];
      expect(refused.error, method).toEqual(refusal);
      expect(refused.actionId, method).toBeUndefined();
      expect(sheetsRequests.requests, method).toEqual([]);
    }
  });

  it("reads queued rows with the writes grant withdrawn, as far as Google answers", async () => {
    let provider = budget();
    serve(provider);
    let account = connection(ACCOUNT);
    await account.queued("sheet-1", [{ op: "insertRows", sheet: "Sales", at: 3 }]);
    await hooks().setDriveGrants([GOOGLE_DRIVE_RESOURCE.urlPattern]);
    let before = provider.requests.length;

    let read = await account.read("sheet-1", "Sales!A2:B4");

    expect(read.value).toEqual({ range: "Sales!A2:B4", values: [["EMEA", "4"], [null, null], ["APAC", "5"]] });
    // The rows a queued change moves are read by data filter, which takes a grant that may edit.
    expect(provider.requests.slice(before).some(url => url.pathname.endsWith("ByDataFilter"))).toBe(true);
  });

  it("keeps a deployment's read-only setting: no editable session, no kind, and a queued change waits", async () => {
    let provider = budget();
    serve(provider);
    let account = connection(ACCOUNT);
    let queued = await account.queued("sheet-1", [{ op: "writeCells", range: "Sales!B2", values: [[6]] }]);
    await account.restart();
    let readOnly = connection({ ...ACCOUNT, deployment: "read" }, account.facet);

    let refused = await readOnly.call("sheet-1", "updateSpreadsheet", []);
    expect(refused.error).toBe('The RPC receiver does not implement the method "updateSpreadsheet".');
    expect(await readOnly.autoApprovable()).toEqual([]);
    expect(await readOnly.apply(queued)).toBe(DEPLOYMENT_READ_ONLY);
    expect(provider.batches).toEqual([]);
    expect(await readOnly.queuedIds()).toEqual([queued]);

    await readOnly.restart();
    expect(await account.apply(queued)).toBeNull();
    expect(provider.get("Sales!B2")).toBe(6);
  });

  it("queues a merge as a deletion a user may let apply in any spreadsheet reached, shown in that spreadsheet's reads until it applies", async () => {
    let { first, second } = spreadsheets();
    let account = connection(ACCOUNT);

    let merge = await account.call("sheet-1", "updateSpreadsheet", [{ op: "mergeCells", range: "Sales!A2:B2" }]);
    expect(merge.action).toMatchObject({
      autoApprovable: true,
      actionKind: THROUGH_DRIVE.kind(DELETE_SPREADSHEET_CONTENT),
      description: 'In "Sales", merge A2:B2 into one cell, clearing every cell but A2.',
      fields: [
        { label: "File", kind: "inline", value: "sheet-1" },
        { label: "File name", kind: "inline", value: "Budget" },
      ],
    });
    let formats = async (fileId: string, range: string) =>
      (await account.call(fileId, "readFormats", range)).value as unknown as SpreadsheetFormats;
    let pending = await formats("sheet-1", "Sales!A2:B2");
    expect(pending).toMatchObject({ merges: ["A2:B2"], pendingCells: ["B2"] });
    expect((await account.call("sheet-1", "readRange", "Sales!A2:B2", { valueMode: "raw" })).value)
      .toEqual({ range: "Sales!A2:B2", values: [["EMEA", null]] });
    // The other spreadsheet has a sheet of the same title, which the queued merge is no part of.
    expect((await formats("sheet-2", "Sales!A2:B2")).merges).toBeUndefined();

    expect(await account.apply(merge.actionId!)).toBeNull();
    expect(changeRequests(first.batches[0])).toEqual([{
      mergeCells: { range: { sheetId: 0, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2 }, mergeType: "MERGE_ALL" },
    }]);
    expect(first.sheets[0].merges).toEqual([rectOf(1, 0, 1, 2)]);
    expect(first.get("Sales!B2")).toBeNull();
    expect(second.batches).toEqual([]);
    expect((await account.state("sheet-1"))!.applied).toEqual([merge.actionId]);
    expect(await formats("sheet-1", "Sales!A2:B2")).toEqual({ ...pending, pendingCells: undefined });
  });

  it("lists the spreadsheets' kinds where the binding can edit them", async () => {
    serve(budget());
    expect(await connection(ACCOUNT).autoApprovable())
      .toEqual([COMMENTS, RENAMES, ...FILE_KINDS, ...DRIVE_SLIDES_KINDS, ...DRIVE_SHEETS_KINDS, ...DRIVE_DOCS_KINDS]);

    let spreadsheetFile = connection(fileBinding("sheet-1"));
    expect(await spreadsheetFile.autoApprovable()).toEqual([COMMENTS, RENAMES]);
    await spreadsheetFile.describe();
    expect(await spreadsheetFile.autoApprovable()).toEqual([COMMENTS, RENAMES, ...DRIVE_SHEETS_KINDS]);
  });
});

describe("Google Sheets format read size", () => {
  /** The zeros of the longest pattern whose format, on 10,000 cells, is read whole. */
  const ZEROS = 84;

  it("refuses a format read by the length of its result's JSON, and reads fewer cells", async () => {
    current = new SheetsProvider([sheetMeta(0, "Data", { rowCount: 100, columnCount: 100 })]).install();
    let sheets = gatekeeper();
    let border = { style: "SOLID", color: "#0000ff" } as const;
    // A queued format is repeated in the result for each of the 10,000 cells it covers, so one
    // character more in its pattern is 10,000 units more. The pattern's quotes are escaped in the
    // JSON and its euro sign is not.
    let pattern = (zeros: number) => `"€"${"0".repeat(zeros)}`;
    await sheets.queued([{
      op: "formatCells", range: "Data!A1:CV100",
      format: {
        bold: true, italic: true, underline: true, strikethrough: true, fontSize: 400,
        textColor: "#ff0000", fillColor: "#00ff00", numberFormat: { type: "NUMBER", pattern: pattern(ZEROS) },
        horizontalAlignment: "CENTER", verticalAlignment: "MIDDLE", wrap: "OVERFLOW",
        borders: {
          top: border, bottom: border, left: border, right: border,
          innerHorizontal: border, innerVertical: border,
        },
      },
    }]);

    // The longest result the limit of 5 MiB of UTF-16 units lets through, to within one character
    // of the pattern.
    let length = JSON.stringify(await sheets.formats("Data!A1:CV100")).length;
    expect(length).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(length).toBeGreaterThan(5 * 1024 * 1024 - 10_000);

    await sheets.queued([{
      op: "formatCells", range: "Data!A1:CV100",
      format: { numberFormat: { type: "NUMBER", pattern: pattern(ZEROS + 1) } },
    }]);
    await expect(sheets.formats("Data!A1:CV100")).rejects.toThrow(
      "The formatting of this range is too large to read at once. Request fewer cells.");
    expect((await sheets.formats("Data!A1:CV10")).formats).toHaveLength(10);
    // The read of 10,000 formatted cells takes 2 s on a laptop and up to 12 s on a slow runner.
  }, 30_000);
});

describe("Google Sheets replay cost", () => {
  /** The batches queued in the first phase, each followed by a read. */
  const N = 5;
  const ROWS = 500;
  const COLUMNS = 100;
  /** The cells a read may hold at once, which the sheet's values fill. */
  const READ = `Data!A1:CV${ROWS}`;
  /**
   * The fake's answers, in bytes: the spreadsheet's sheets and the values of `READ`, both asked
   * compact as the client asks, and whether the account may edit, which is Drive's.
   */
  const SHEETS = 328;
  const CAN_EDIT = 33;
  const VALUES = 801_078;
  /** The merges, asked for the sheet a change or a replay acts on, of a sheet that holds none. */
  const MERGES = 30;

  /** What a phase is measured in, in the order the table prints them. */
  const MEASURES = [
    "overlayCopies", "overlayEntries", "keysIndexed", "fetches", "responseBytes", "mostOpen", "indented",
  ] as const;
  type Measure = typeof MEASURES[number];
  type Row = { phase: string; pending: number } & Record<Measure, number>;

  const measured: Row[] = [];

  afterAll(() => {
    if (measured.length === 0) return;
    let header = ["phase", ...MEASURES, "pending"];
    let lines = measured.map(row =>
      [row.phase, ...MEASURES.map(column => String(row[column])), String(row.pending)]);
    let widths = header.map((title, column) =>
      Math.max(title.length, ...lines.map(line => line[column].length)));
    let print = (line: string[]) =>
      line.map((cell, column) => column < 1 ? cell.padEnd(widths[column])
        : cell.padStart(widths[column])).join("  ");
    console.log([
      "Google Sheets replay cost",
      `A sheet of ${ROWS * COLUMNS} cells of short text, with ${MAX_QUEUED_ENTRIES} cell values and ` +
      `formats queued by five batches (build). ${N} batches are then queued, each followed by a ` +
      "read of the 50,000 cells; then one more read of them, a read of 10,000 cells' formats, a " +
      "queued deletion of a row, a queued insertion of one and a read of the cells they moved, " +
      "the oldest batch approved, the newest rejected, and a read whose newest batch stopped at " +
      "its second change. mostOpen is of the fake, which has no limit on connections; pending " +
      "is the batches awaiting a decision after the phase.",
      print(header), ...lines.map(print),
    ].join("\n"));
  });

  it("counts what a queue over a large sheet copies and fetches", async () => {
    let values = Array.from({ length: ROWS }, (_row, r) => Array.from({ length: COLUMNS }, (_cell, c) =>
      `r${String(r + 1).padStart(3, "0")} c${String(c + 1).padStart(3, "0")} abc`));
    let provider = current = new SheetsProvider([
      sheetMeta(0, "Data", { rowCount: 2 * ROWS, columnCount: COLUMNS }),
      sheetMeta(7, "Notes", { index: 1, rowCount: 10, columnCount: 4 }),
    ]);
    values.forEach((row, r) => row.forEach((value, c) => provider.cells.set(key(0, r, c), value)));
    provider.install();
    let meter = meterFetches();
    let sheets = gatekeeper();

    // The fixture is the size it claims: a live sheet of 500 x 100 cells of short text is
    // 1,134,661 bytes as one value range, printed as Google prints it.
    let printed = `${JSON.stringify({ range: READ, majorDimension: "ROWS", values }, null, 2)}\n`.length;
    expect(printed).toBeGreaterThan(1_080_000);
    expect(printed).toBeLessThan(1_190_000);

    let totals = (): Record<Measure, number> => ({
      ...editorCost, fetches: meter.fetches, responseBytes: meter.responseBytes, mostOpen: 0,
      indented: provider.indented.length,
    });
    let pending = async () => (await hooks().storedKeys(sheets.facet, "sheets"))
      .filter(name => /^sheets:action:\d+$/.test(name)).length;
    /** Runs one phase and records what it added to each measure. */
    let phase = async (name: string, body: () => Promise<unknown>) => {
      meter.mostOpen = 0;
      let before = totals();
      await body();
      let after = totals();
      measured.push({
        phase: name,
        ...Object.fromEntries(MEASURES.map(column => [column, after[column] - before[column]])) as Record<Measure, number>,
        mostOpen: meter.mostOpen,
        pending: await pending(),
      });
    };
    let read = async () => {
      let outcome = await sheets.call("readRange", READ);
      expect(outcome.error).toBeUndefined();
      return outcome.value as SpreadsheetRange;
    };
    let ids: number[] = [];
    let queue = async (changes: SheetChange[]) => {
      ids.push((await sheets.queued(changes)).actionId!);
    };
    /** Rows `from` to `from + 199` of the first sheet, as two changes of 10,000 cells each. */
    let halves = (from: number) => [`Data!A${from}:CV${from + 99}`, `Data!A${from + 100}:CV${from + 199}`];

    await phase("build", async () => {
      for (let from of [401, 601, 801]) {
        await queue(halves(from).map(range => ({ op: "formatCells", range, format: { bold: true } })));
      }
      for (let from of [1, 201]) await queue(halves(from).map(range => ({ op: "clearRange", range })));
    });
    // The queue holds the most it may: one more value or format is refused.
    expect((await sheets.update([{ op: "formatCells", range: "Data!A1", format: { bold: true } }])).error)
      .toContain(`to ${(MAX_QUEUED_ENTRIES + 1).toLocaleString("en-US")}, and at most`);

    await phase("queue N, a read after each", async () => {
      for (let i = 0; i < N; i++) {
        await queue([{ op: "writeCells", range: `Data!A${201 + i}`, values: [[`written ${i}`]] }]);
        await read();
      }
    });
    await phase("read", read);
    await phase("formats read", () => sheets.formats("Data!A401:CV500"));
    await phase("queue a deleted row", () => queue([{ op: "deleteRows", sheet: "Data", at: 2 * ROWS }]));
    await phase("queue an inserted row", () => queue([{ op: "insertRows", sheet: "Data", at: 1 }]));
    await phase("moved read", read);
    await phase("approve", async () => expect(await sheets.apply(ids[0])).toBeNull());
    await phase("reject", async () => expect(await sheets.reject(ids.at(-1)!)).toBeNull());

    // A batch of two changes, whose second a collaborator's frozen row leaves nothing to delete
    // for: the batch stops after its first change wrote.
    await queue([
      { op: "writeCells", range: "Data!A210", values: [["written last"]] },
      { op: "deleteRows", sheet: "Notes", at: 2, count: 9 },
    ]);
    provider.sheets[1] = { ...provider.sheets[1], frozenRowCount: 1 };
    await phase("read, newest no longer applies", async () => {
      expect((await read()).queuedChangeConflict).toBe(
        `Queued change ${ids.at(-1)} no longer applies, so it and the changes queued after it are ` +
        "not shown: change 2 (deleteRows): it would leave only the 1 frozen row of \"Notes\".");
    });

    let none = Object.fromEntries(MEASURES.map(column => [column, 0])) as Record<Measure, number>;
    // A fold copies the overlay once, however many batches are pending: the fetched grid's, which
    // holds no entry, and every batch then changes that one copy in place. Queueing copies the
    // folded grid twice more, in `resolveChanges` and in `guardCells`, with the entries queued by
    // then: 0, 20, 40, 60 and 80 thousand for the five batches of `build`, and 100,000 for every
    // batch after them. Every read asks for compact JSON, so `indented` is 0 in every phase: the
    // fake indents an answer that was not asked compact, and a read that forgot to ask would count
    // here. The 50,000 values are 16 bytes a cell, where they are 27 indented.
    //
    // An answer of cells as entered is 40 bytes around its blocks, one for each area. Wherever the
    // sheets are read to queue, replay or apply, the merges of the sheets the changes act on are
    // read too (`MERGES`), of those whose changes consult them: after the sheets to queue, which
    // finds sheets by title, and beside them to read or apply, which know the sheets' IDs from the
    // queued changes. A change that only formats consults none.
    expect(measured).toEqual([
      {
        ...none, phase: "build", pending: 5,
        // Three copies a batch: the fold's, of no entry, and the two after it, of 0, 20, 40, 60
        // and 80 thousand entries each.
        overlayCopies: 15, overlayEntries: 400_000,
        // The sheets and whether the account may edit, asked together for each batch, no merges
        // (no change of the queue consults them), and then the two guards' cells as entered, at 53
        // bytes a cell: a block of 10,000 cells is 531,313 bytes, and 15 more where it names its
        // first row, which a block from row 1 does not. One of the first guard's two blocks names
        // it and both of the second's, with a comma between the two.
        fetches: 12, responseBytes: 5 * SHEETS + 5 * CAN_EDIT + 1_062_682 + 1_062_697,
        mostOpen: 2,
      },
      {
        ...none, phase: "queue N, a read after each", pending: 5 + N,
        // Three copies to queue a batch and one to read: 15 and 5. The two copies after each
        // queueing fold hold the 100,000 entries.
        overlayCopies: 20, overlayEntries: 1_000_000,
        // To queue: the sheets and whether the account may edit, together, then the guarded cell
        // as entered, a block of 94 bytes. To read: the sheets, the merges and the 50,000 values,
        // together.
        fetches: 35, responseBytes: 10 * SHEETS + 5 * CAN_EDIT + 10 * MERGES + 5 * 134 + 5 * VALUES,
        mostOpen: 3,
      },
      {
        ...none, phase: "read", pending: 5 + N,
        overlayCopies: 1,
        // The sheets, the merges and the 50,000 values, together.
        fetches: 3, responseBytes: SHEETS + MERGES + VALUES, mostOpen: 3,
      },
      {
        ...none, phase: "formats read", pending: 5 + N,
        overlayCopies: 1,
        // The sheets and the merges of the sheets the queued changes consult, together, beside the
        // formats Google holds for the cells, which answer the merges of the range read.
        fetches: 3, responseBytes: SHEETS + MERGES + 35_008, mostOpen: 3,
      },
      {
        ...none, phase: "queue a deleted row", pending: 6 + N,
        // The fold's copy and the two to queue, of the 100,000 entries each.
        overlayCopies: 3, overlayEntries: 200_000,
        // A deletion indexes the queued keys of the copy it is applied to: once in
        // `resolveChanges` and once in `guardCells`, 100,000 each: an index is one batch's on
        // one copy, and goes with it. The row it deletes is empty.
        keysIndexed: 200_000,
        // The sheets and whether the account may edit, together, then the deleted row as entered:
        // a block of 16 bytes, which names its first row and holds no cell.
        fetches: 4, responseBytes: SHEETS + CAN_EDIT + MERGES + 56, mostOpen: 2,
      },
      {
        ...none, phase: "queue an inserted row", pending: 7 + N,
        // The fold's copy and the two to queue, of the 99,900 entries the deletion leaves each.
        // The fold's deletion indexes the queued keys once, as it does in every fold from here on:
        // the index goes with its batch, so each fold builds it again. An insertion builds no
        // index and guards no cell.
        overlayCopies: 3, overlayEntries: 199_800, keysIndexed: 100_000,
        // The sheets and whether the account may edit, together.
        fetches: 3, responseBytes: SHEETS + CAN_EDIT + MERGES, mostOpen: 2,
      },
      {
        ...none, phase: "moved read", pending: 7 + N,
        overlayCopies: 1, keysIndexed: 100_000,
        // The sheets and the merges, together, then the 49,900 cells of the 499 rows below the
        // inserted one as entered, at 53 bytes a cell, and as shown, at 16, together.
        fetches: 4, responseBytes: SHEETS + MERGES + 2_651_240 + 799_562, mostOpen: 2,
      },
      {
        ...none, phase: "approve", pending: 6 + N,
        // The batch is planned again over the sheets as they are, with nothing queued. It formats,
        // so its digest is of no cell and its plan reads no merges. The sheets, then the write,
        // whose answer is 20 bytes.
        overlayCopies: 1,
        fetches: 2, responseBytes: SHEETS + 20, mostOpen: 1,
      },
      // A rejection reads nothing.
      { ...none, phase: "reject", pending: 5 + N },
      {
        ...none, phase: "read, newest no longer applies", pending: 6 + N,
        // Eleven pending, the stopped one included. Its first change wrote to the fold's grid, so
        // the grid is put back: a second copy of the fetched grid, of no entry, and the ten batches
        // before the stopped one applied to it again. The deleted row among them indexes the
        // 80,000 queued keys in each of the two replays, where a fold that stops nowhere indexes
        // them once.
        overlayCopies: 2, keysIndexed: 2 * 80_000,
        // As `moved read`, of all 500 rows, the sheets with the collaborator's frozen row (19
        // bytes), and the merges of both sheets the queued changes act on (59).
        fetches: 4, responseBytes: SHEETS + 19 + 59 + 2_656_553 + 801_164, mostOpen: 2,
      },
    ]);
  });
});
