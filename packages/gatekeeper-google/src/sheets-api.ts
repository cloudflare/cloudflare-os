import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import type {
  SpreadsheetCellValue, SpreadsheetFormats, SpreadsheetInfo, SpreadsheetRange, SpreadsheetSheetInfo,
  SpreadsheetValueMode,
} from "./sheets-read-types";
import { AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import { postJson, sendBatchUpdate } from "./batch-update";
import { GoogleApiError, readGoogleJson } from "./google-response";
import { combinedDrawing, DRAWING_FIELDS, THEME_FIELDS, type RestDrawing } from "./sheets-drawing";
import {
  baseFormats, baseSizes, colorStyle, DEFAULT_COLUMN_WIDTH, DEFAULT_ROW_HEIGHT, FORMAT_AREAS_READ_FIELDS,
  FORMAT_LINES_READ_FIELDS, FORMAT_READ_FIELDS, rectOf,
  type BaseFormats, type BaseSizes, type RestFormatSheet, type RestGridRange,
} from "./sheets-format";
import {
  a1Of, byPosition, cellCount, findSheet, intersection, parseRange, rectName, validateRange, type EnteredValue,
  type Rect, type ValidatedRange,
} from "./sheets-model";
import { gridRange } from "./sheets-plan";

const API_BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const MAX_RANGES = 20;
const MAX_TOTAL_CELLS = 50_000;
const MAX_FORMAT_CELLS = 10_000;
// Bound the encoded JSON before decoding and parsing.
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
// A drawing read asks for every cell's format in effect, which no cell leaves out.
const MAX_DRAWING_BYTES = 16 * 1024 * 1024;
/**
 * The longest URL a drawing is read by A1 range with: Google answers one of some 16,500
 * characters with a 400 that is no JSON, as a scratch spreadsheet showed.
 */
const MAX_DRAWING_URL_LENGTH = 15_000;
// What of a sheet's layout a drawing's window is worked out from.
const LAID_OUT = ["rowCount", "columnCount", "frozenRowCount", "frozenColumnCount"] as const;
const REQUEST_TIMEOUT_MS = 30_000;

const SPREADSHEET_FIELDS = "spreadsheetId,properties(title,locale,timeZone)";
const SHEET_PROPERTIES_FIELDS =
  "properties(sheetId,title,index,hidden," +
  "gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount))";
// Never `editors`: it lists collaborators' email addresses.
const PROTECTED_RANGE_FIELDS =
  "protectedRanges(range,unprotectedRanges,requestingUserCanEdit,warningOnly)";
// Each sheet's merges, which a sheet's ID alone selects in full.
const MERGE_FIELDS = "sheets(properties(sheetId),merges)";
// Each range's position, which Google leaves out where it is 0, and its cells as entered.
const ENTERED_FIELDS =
  "sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue))))";

type RestSpreadsheet = {
  spreadsheetId: string;
  properties?: { title?: string; locale?: string; timeZone?: string };
  sheets?: {
    properties?: {
      sheetId?: number;
      title?: string;
      index?: number;
      hidden?: boolean;
      gridProperties?: {
        rowCount?: number; columnCount?: number; frozenRowCount?: number; frozenColumnCount?: number;
      };
    };
    protectedRanges?: {
      range?: RestGridRange;
      unprotectedRanges?: RestGridRange[];
      requestingUserCanEdit?: boolean;
      warningOnly?: boolean;
    }[];
  }[];
};

/** A sheet's merges, as `MERGE_FIELDS` reads them; Google leaves out a sheet ID of 0. */
type RestMergeSheet = { properties?: { sheetId?: number }; merges?: RestGridRange[] };

type RestValueRange = {
  range?: string;
  values?: unknown[][];
};

/** A cell's `userEnteredValue`: one of these, or none for a blank cell. */
type RestExtendedValue = {
  formulaValue?: unknown;
  stringValue?: unknown;
  numberValue?: unknown;
  boolValue?: unknown;
  errorValue?: { type?: unknown };
};

/** A sheet's cells as `spreadsheets:getByDataFilter` returns them: a block per data filter. */
type RestGridSheet = {
  properties?: { sheetId?: number };
  data?: {
    startRow?: number;
    startColumn?: number;
    rowData?: { values?: { userEnteredValue?: RestExtendedValue }[] }[];
  }[];
};

/** Cells of one sheet. An end Google leaves unbounded is `Infinity`. */
export type SheetArea = { sheetId: number; rect: Rect };

/** A protected range: the cells it covers, less those it leaves editable. */
export type SheetProtection = {
  area: SheetArea;
  unprotected: SheetArea[];
  /** Whether the connected account may edit its cells. */
  requestingUserCanEdit: boolean;
  /** Whether it only warns before an edit, rather than refusing one. */
  warningOnly: boolean;
};

/** A spreadsheet's metadata, with its protected ranges and the merges of the sheets read for them. */
export type SpreadsheetMetadata = Omit<SpreadsheetInfo, "sheets"> & {
  /** The sheets, each with its merged cells when they were read and it has any. */
  sheets: (SpreadsheetSheetInfo & { merges?: readonly Rect[] })[];
  protectedRanges: SheetProtection[];
};

/**
 * Checks the ranges a read asks for: 1 to 20 bounded A1 ranges, of at most 50,000 cells in all.
 * Throws `Error`.
 */
export function validateRanges(ranges: string[]): ValidatedRange[] {
  if (!Array.isArray(ranges) || ranges.length === 0 || ranges.length > MAX_RANGES) {
    throw new Error(`readRanges requires between 1 and ${MAX_RANGES} ranges.`);
  }
  let validated = ranges.map(validateRange);
  let cells = validated.reduce((total, range) => total + range.rows * range.columns, 0);
  if (!Number.isSafeInteger(cells) || cells > MAX_TOTAL_CELLS) {
    throw new Error(`A read may request at most ${MAX_TOTAL_CELLS.toLocaleString()} cells.`);
  }
  return validated;
}

/**
 * Checks the range a format read asks for: a bounded A1 range of at most 10,000 cells. Throws
 * `Error`.
 */
export function parseFormatRange(range: string): { sheet?: string; rect: Rect } {
  let parsed = parseRange(range);
  if (cellCount(parsed.rect) > MAX_FORMAT_CELLS) {
    throw new Error(`readFormats may request at most ${MAX_FORMAT_CELLS.toLocaleString("en-US")} cells.`);
  }
  return parsed;
}

function valueRenderOption(mode: SpreadsheetValueMode | undefined): string {
  switch (mode ?? "formatted") {
    case "formatted": return "FORMATTED_VALUE";
    case "raw": return "UNFORMATTED_VALUE";
    case "formula": return "FORMULA";
    default: throw new Error(`Unknown Google Sheets value mode: ${String(mode)}`);
  }
}

function normalizeCell(value: unknown): SpreadsheetCellValue {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (value === null || value === undefined) return null;
  throw new Error("Google Sheets returned an unsupported cell value.");
}

function normalizeRange(
  rest: RestValueRange, requested: { range: string; rows: number; columns: number },
): SpreadsheetRange {
  let source = Array.isArray(rest.values) ? rest.values : [];
  let values = Array.from({ length: requested.rows }, (_row, rowIndex) => {
    let row = Array.isArray(source[rowIndex]) ? source[rowIndex] : [];
    return Array.from(
      { length: requested.columns },
      (_cell, columnIndex) => normalizeCell(row[columnIndex]),
    );
  });
  return { range: rest.range ?? requested.range, values };
}

function spreadsheetInfo(result: RestSpreadsheet): SpreadsheetInfo {
  return {
    id: result.spreadsheetId,
    title: result.properties?.title ?? "Untitled spreadsheet",
    ...(result.properties?.locale ? { locale: result.properties.locale } : {}),
    ...(result.properties?.timeZone ? { timeZone: result.properties.timeZone } : {}),
    sheets: (result.sheets ?? []).flatMap((sheet): SpreadsheetSheetInfo[] => {
      let properties = sheet.properties;
      if (properties?.sheetId === undefined || properties.title === undefined) return [];
      let grid = properties.gridProperties;
      return [{
        id: properties.sheetId,
        title: properties.title,
        index: properties.index ?? 0,
        rowCount: grid?.rowCount ?? 0,
        columnCount: grid?.columnCount ?? 0,
        ...(properties.hidden ? { hidden: true } : {}),
        ...(grid?.frozenRowCount ? { frozenRowCount: grid.frozenRowCount } : {}),
        ...(grid?.frozenColumnCount ? { frozenColumnCount: grid.frozenColumnCount } : {}),
      }];
    }).toSorted((a, b) => a.index - b.index),
  };
}

// A merge's cells. Google sends both ends of every merge, where a protected range leaves out an end it
// does not bound, so one without an end is read as covering no cells: it has no name to give.
const mergeOf = (merge: RestGridRange): Rect => rectOf({ endRowIndex: 0, endColumnIndex: 0, ...merge });

// `metadata` with the merges `merges` holds for its sheets, by sheet ID.
function withMergesOf(
  metadata: SpreadsheetMetadata, merges: ReadonlyMap<number, readonly Rect[]>,
): SpreadsheetMetadata {
  if (merges.size === 0) return metadata;
  return {
    ...metadata,
    sheets: metadata.sheets.map(sheet => {
      let held = merges.get(sheet.id);
      return held?.length ? { ...sheet, merges: held } : sheet;
    }),
  };
}

// A range with no bounds covers the whole sheet it is listed under.
function areaOf(range: RestGridRange | undefined, sheetId: number): SheetArea {
  return { sheetId: range?.sheetId ?? sheetId, rect: rectOf(range) };
}

// Whether Google's echo of a data filter's `GridRange`, which leaves out its zero fields, is
// `area`'s.
function echoes(echoed: RestGridRange | undefined, { sheetId, rect }: SheetArea): boolean {
  return (echoed?.sheetId ?? 0) === sheetId &&
    (echoed?.startRowIndex ?? 0) === rect.startRow && (echoed?.endRowIndex ?? 0) === rect.endRow &&
    (echoed?.startColumnIndex ?? 0) === rect.startColumn &&
    (echoed?.endColumnIndex ?? 0) === rect.endColumn;
}

/**
 * What a cell holds, from its `userEnteredValue`. A kind of value not known here is refused, so
 * the guard cannot mistake it for another.
 */
export function enteredValue(value: RestExtendedValue | undefined): EnteredValue {
  if (value === undefined) return null;
  // Google returns empty text entered in a cell as a value of no kind.
  if (Object.keys(value).length === 0) return "";
  let { formulaValue, stringValue, numberValue, boolValue, errorValue } = value;
  if (typeof formulaValue === "string") return { formula: formulaValue };
  if (typeof stringValue === "string") return stringValue;
  if (typeof numberValue === "number") return numberValue;
  if (typeof boolValue === "boolean") return boolValue;
  if (typeof errorValue?.type === "string") return { error: errorValue.type };
  throw new Error("Google Sheets returned an unsupported cell value.");
}

/** The one sheet a created spreadsheet gets, named here so it doesn't depend on the account's locale. */
const BLANK_SHEET = { sheetId: 0, title: "Sheet1", rowCount: 1000, columnCount: 26 } as const;

// The colours of the theme Google Sheets gives a new spreadsheet.
const NEW_THEME = [
  ["TEXT", "#000000"], ["BACKGROUND", "#ffffff"], ["ACCENT1", "#4285f4"], ["ACCENT2", "#ea4335"],
  ["ACCENT3", "#fbbc04"], ["ACCENT4", "#34a853"], ["ACCENT5", "#ff6d01"], ["ACCENT6", "#46bdc6"],
  ["LINK", "#1155cc"],
] as const;

/** The side, in rows and in columns, of the tiles `readEntered` finds a cell's ranges by. */
const TILE = 32;
/** More tiles than a sheet's columns make: Google allows 18,278 columns. */
const TILE_COLUMNS = 1_024;

/** The tile a row or a column is in. */
const tileOf = (line: number): number => Math.floor(line / TILE);

/** One number for the tile at `row` and `column`, counted in tiles. */
const tileKey = (row: number, column: number): number => row * TILE_COLUMNS + column;

/**
 * `url` with each of `values` under `name`, in order, in as many URLs as keep each within
 * `length` characters; a value too long for that has one to itself.
 */
function urlsWithin(url: URL, name: string, values: readonly string[], length: number): URL[] {
  let grown = (from: URL, value: string) => {
    let next = new URL(from);
    next.searchParams.append(name, value);
    return next;
  };
  return values.reduce<URL[]>((urls, value) => {
    let last = urls.length > 0 ? grown(urls.at(-1)!, value) : undefined;
    return last && last.toString().length <= length ? [...urls.slice(0, -1), last] : [...urls, grown(url, value)];
  }, []);
}

/**
 * The URL of a read of a spreadsheet. It asks for compact JSON: Google indents an answer
 * otherwise, and the indentation is fetched, held as text and counted against the response cap.
 */
function readUrl(spreadsheetId: string, path: string, params: string[][]): URL {
  let url = new URL(`${API_BASE}/${encodeURIComponent(spreadsheetId)}${path}`);
  url.search = new URLSearchParams([...params, ["prettyPrint", "false"]]).toString();
  return url;
}

const areaFilters = (areas: readonly SheetArea[]) =>
  areas.map(({ sheetId, rect }) => ({ gridRange: gridRange(sheetId, rect) }));

/**
 * Whether `sheets` hold data starting where each of `areas` does. Google gives each range's cells
 * a position, and answers them in any order.
 */
function answersAll(
  areas: readonly SheetArea[],
  sheets: readonly { properties?: { sheetId?: number }; data?: { startRow?: number; startColumn?: number }[] }[] = [],
): boolean {
  let starts = new Set(sheets.flatMap(({ properties, data = [] }) =>
    data.map(({ startRow = 0, startColumn = 0 }) => `${properties?.sheetId ?? 0}:${startRow}:${startColumn}`)));
  return areas.every(({ sheetId, rect }) => starts.has(`${sheetId}:${rect.startRow}:${rect.startColumn}`));
}

/** The Google Sheets API, as far as the gatekeeper uses it. */
export class GoogleSheetsApi {
  // The token Google refused a drawing by grid range: the refusal costs each drawing a round
  // trip, so only another token, which another grant may have issued, is asked that way again.
  #refused?: string;

  constructor(private getAccessToken: AccessTokenProvider) {}

  // A read, POSTed when it has a `body`: however it is sent, it can be sent again.
  async #read<T>(url: URL, operation: string, body?: object, maxBytes = MAX_RESPONSE_BYTES): Promise<T> {
    let response = await fetchWithAuthRetry(
      url.toString(), body ? postJson(body) : {}, this.getAccessToken,
      { timeoutMs: REQUEST_TIMEOUT_MS, idempotent: true },
    );
    return readGoogleJson<T>(response, { provider: "Google Sheets", operation, maxBytes });
  }

  /** Create a spreadsheet titled `title` in the caller's My Drive, holding one empty sheet. */
  async createSpreadsheet(title: string): Promise<string> {
    let url = new URL(API_BASE);
    url.searchParams.set("fields", "spreadsheetId");
    let { sheetId, title: sheetTitle, rowCount, columnCount } = BLANK_SHEET;
    let response = await fetchWithAuthRetry(url.toString(), postJson({
      properties: { title },
      sheets: [{ properties: { sheetId, title: sheetTitle, gridProperties: { rowCount, columnCount } } }],
    }), this.getAccessToken, { timeoutMs: REQUEST_TIMEOUT_MS });
    let { spreadsheetId } = await readGoogleJson<{ spreadsheetId?: unknown }>(response, {
      provider: "Google Sheets", operation: "create spreadsheet", maxBytes: MAX_RESPONSE_BYTES,
    });
    if (typeof spreadsheetId !== "string" || spreadsheetId.length === 0) {
      throw new Error("Google Sheets returned no spreadsheet ID");
    }
    return spreadsheetId;
  }

  async getSpreadsheet(spreadsheetId: string): Promise<SpreadsheetInfo> {
    let url = readUrl(spreadsheetId, "", [["fields", `${SPREADSHEET_FIELDS},sheets(${SHEET_PROPERTIES_FIELDS})`]]);
    return spreadsheetInfo(await this.#read<RestSpreadsheet>(url, "get spreadsheet"));
  }

  /**
   * A spreadsheet's metadata and the ranges it protects, but not who may edit them, nor any sheet's
   * merges, which only `getMerges` reads, for the sheets a caller needs.
   */
  async getMetadata(spreadsheetId: string): Promise<SpreadsheetMetadata> {
    let url = readUrl(spreadsheetId, "", [
      ["fields", `${SPREADSHEET_FIELDS},sheets(${SHEET_PROPERTIES_FIELDS},${PROTECTED_RANGE_FIELDS})`]]);
    let result = await this.#read<RestSpreadsheet>(url, "get spreadsheet metadata");
    let protectedRanges = (result.sheets ?? []).flatMap(sheet => {
      let sheetId = sheet.properties?.sheetId;
      if (sheetId === undefined) return [];
      return (sheet.protectedRanges ?? []).map(protection => ({
        area: areaOf(protection.range, sheetId),
        unprotected: (protection.unprotectedRanges ?? []).map(range => areaOf(range, sheetId)),
        requestingUserCanEdit: protection.requestingUserCanEdit === true,
        warningOnly: protection.warningOnly === true,
      }));
    });
    return { ...spreadsheetInfo(result), protectedRanges };
  }

  /**
   * `metadata` with the merges of each of its sheets in `sheetIds`, as `getMerges` reads them. IDs
   * of sheets `metadata` does not have are passed over, and with none left nothing is read.
   */
  async withMerges(
    spreadsheetId: string, metadata: SpreadsheetMetadata, sheetIds: Iterable<number>,
  ): Promise<SpreadsheetMetadata> {
    let wanted = new Set(sheetIds);
    let ids = metadata.sheets.flatMap(({ id }) => wanted.has(id) ? [id] : []);
    return withMergesOf(metadata, await this.getMerges(spreadsheetId, ids));
  }

  /**
   * The metadata `withMerges` of its sheets in `sheetIds`, with the two read together. Google refuses
   * a merges read naming a sheet deleted since its ID was taken, so a failed merges read that named
   * one the metadata no longer has is sent again without it, and a caller sees the sheet as gone.
   */
  async getMetadataWithMerges(
    spreadsheetId: string, sheetIds: Iterable<number>,
  ): Promise<SpreadsheetMetadata> {
    let ids = [...sheetIds];
    let [metadata, merges] = await Promise.allSettled([
      this.getMetadata(spreadsheetId), this.getMerges(spreadsheetId, ids),
    ]);
    if (metadata.status === "rejected") throw metadata.reason;
    if (merges.status === "fulfilled") return withMergesOf(metadata.value, merges.value);
    if (ids.every(id => metadata.value.sheets.some(sheet => sheet.id === id))) throw merges.reason;
    return this.withMerges(spreadsheetId, metadata.value, ids);
  }

  /**
   * The merges of each sheet in `sheetIds` that has any, read in one request by sheet ID with
   * `spreadsheets:getByDataFilter`; with no IDs nothing is read. That request needs a grant that may
   * edit the spreadsheet, so where Google refuses it for the grant (403), as for an account that has
   * lost its write grant but can still read, the merges of every sheet are read with
   * `spreadsheets.get` instead. Throws `Error` when Google's list of them is over 5 MiB.
   */
  async getMerges(spreadsheetId: string, sheetIds: readonly number[]): Promise<Map<number, Rect[]>> {
    let ids = [...new Set(sheetIds)];
    if (ids.length === 0) return new Map();
    let fields = [["fields", MERGE_FIELDS]];
    let merges: Map<number, Rect[]>;
    try {
      merges = await this.#readMerges(
        readUrl(spreadsheetId, ":getByDataFilter", fields),
        "The sheets the changes act on hold more merged cells than can be read at once: Google's list of " +
        "them is over 5 MiB, so the changes cannot be checked against them. Unmerge cells on those sheets " +
        "in Google Sheets, or change other sheets.",
        { dataFilters: ids.map(sheetId => ({ gridRange: { sheetId } })), includeGridData: false });
    } catch (error) {
      if (!(error instanceof GoogleApiError && error.httpStatus === 403)) throw error;
      merges = await this.#readMerges(
        readUrl(spreadsheetId, "", fields), "The spreadsheet holds more merged cells than can be read at once " +
        "without a grant that may edit it: Google's list of them is over 5 MiB. Reconnect the account with " +
        "edit access, or unmerge cells in Google Sheets.");
    }
    return new Map([...merges].filter(([id]) => ids.includes(id)));
  }

  // The merges a `MERGE_FIELDS` read answers, by sheet ID, of each sheet that has any, failing with
  // `tooMany` when Google's answer is over 5 MiB.
  async #readMerges(url: URL, tooMany: string, body?: object): Promise<Map<number, Rect[]>> {
    let result: { sheets?: RestMergeSheet[] };
    try {
      result = await this.#read(url, "read merges", body);
    } catch (error) {
      if (!(error instanceof Error && error.cause instanceof ResponseTooLargeError)) throw error;
      throw new Error(tooMany, { cause: error });
    }
    return new Map((result.sheets ?? []).flatMap(({ properties, merges: held }) =>
      held?.length ? [[properties?.sheetId ?? 0, held.map(mergeOf)] as const] : []));
  }

  async readRanges(
    spreadsheetId: string,
    ranges: string[],
    valueMode?: SpreadsheetValueMode,
  ): Promise<SpreadsheetRange[]> {
    let validated = validateRanges(ranges);
    let url = readUrl(spreadsheetId, "/values:batchGet", [
      ...validated.map(({ range }) => ["ranges", range]),
      ["majorDimension", "ROWS"],
      ["valueRenderOption", valueRenderOption(valueMode)],
      ...(valueMode === "raw" ? [["dateTimeRenderOption", "SERIAL_NUMBER"]] : []),
    ]);
    let result = await this.#read<{ valueRanges?: RestValueRange[] }>(url, "read ranges");
    let returned = result.valueRanges ?? [];
    return validated.map((range, index) => normalizeRange(returned[index] ?? {}, range));
  }

  /**
   * The cells of each of `areas` as entered, padded to its size with null. Each must lie within
   * its sheet's grid. They are read typed, as formula-mode values cannot tell text starting with
   * `=` from a formula, by grid range with `spreadsheets:getByDataFilter`, which needs a grant that
   * may edit the spreadsheet. Only the response size bounds the read, so callers bound how many
   * cells they ask for.
   */
  async readEntered(
    spreadsheetId: string, areas: readonly SheetArea[],
  ): Promise<EnteredValue[][][]> {
    if (areas.length === 0) return [];
    let result = await this.#read<{ sheets?: RestGridSheet[] }>(
      readUrl(spreadsheetId, ":getByDataFilter", [["fields", ENTERED_FIELDS]]), "read entered values",
      { dataFilters: areaFilters(areas), includeGridData: true });
    // A returned cell is written straight into every range that holds its position, a later block's
    // over an earlier one's; a cell Google trims from the end of a row or range stays blank.
    let padded = areas.map(({ rect }) =>
      Array.from({ length: rect.endRow - rect.startRow }, () =>
        Array.from({ length: rect.endColumn - rect.startColumn }, (): EnteredValue => null)));
    // The ranges by the tiles of their sheet they reach, so a cell is tried against the few
    // ranges near it and not every range asked for: a guard can ask for thousands of fragments.
    let tilesOn = new Map<number, Map<number, number[]>>();
    areas.forEach(({ sheetId, rect }, i) => {
      let tiles = tilesOn.get(sheetId);
      if (!tiles) tilesOn.set(sheetId, tiles = new Map());
      for (let row = tileOf(rect.startRow); row <= tileOf(rect.endRow - 1); row++) {
        for (let column = tileOf(rect.startColumn); column <= tileOf(rect.endColumn - 1); column++) {
          let key = tileKey(row, column);
          let on = tiles.get(key);
          if (on) on.push(i);
          else tiles.set(key, [i]);
        }
      }
    });
    for (let sheet of result.sheets ?? []) {
      let sheetId = sheet.properties?.sheetId ?? 0;
      let tiles = tilesOn.get(sheetId);
      for (let { startRow = 0, startColumn = 0, rowData } of sheet.data ?? []) {
        rowData?.forEach((row, r) => row.values?.forEach((cell, c) => {
          // Converted wherever it lies: a value of a kind this cannot hold is refused, not dropped.
          let value = enteredValue(cell.userEnteredValue);
          let at = startRow + r, column = startColumn + c;
          for (let i of tiles?.get(tileKey(tileOf(at), tileOf(column))) ?? []) {
            let { rect } = areas[i];
            if (at >= rect.startRow && at < rect.endRow && column >= rect.startColumn && column < rect.endColumn) {
              padded[i][at - rect.startRow][column - rect.startColumn] = value;
            }
          }
        }));
      }
    }
    if (!answersAll(areas, result.sheets)) {
      throw new Error("Google Sheets did not return every range it was asked for.");
    }
    return padded;
  }

  /**
   * The cells of each of `areas` as `valueMode` reads them, padded to its size: in formula mode,
   * formulas as their text, which only `readEntered` tells from text starting with `=`. Each must
   * lie within its sheet's grid. Only the response size bounds the read, so callers bound how many
   * cells they ask for.
   */
  async readAreas(
    spreadsheetId: string, areas: readonly SheetArea[], valueMode: SpreadsheetValueMode,
  ): Promise<SpreadsheetCellValue[][][]> {
    if (areas.length === 0) return [];
    let result = await this.#read<{
      valueRanges?: { valueRange?: RestValueRange; dataFilters?: { gridRange?: RestGridRange }[] }[];
    }>(readUrl(spreadsheetId, "/values:batchGetByDataFilter", []), "read cells", {
      dataFilters: areaFilters(areas),
      majorDimension: "ROWS",
      valueRenderOption: valueRenderOption(valueMode),
      ...(valueMode === "raw" ? { dateTimeRenderOption: "SERIAL_NUMBER" } : {}),
    });
    // Google answers in an order of its own, so each answer is found by the filter it echoes.
    let returned = result.valueRanges ?? [];
    return areas.map(area => {
      let answer = returned.find(({ dataFilters }) => echoes(dataFilters?.[0]?.gridRange, area));
      if (!answer) throw new Error("Google Sheets did not return every range it was asked for.");
      let { rect } = area;
      return normalizeRange(answer.valueRange ?? {}, {
        range: "", rows: rect.endRow - rect.startRow, columns: rect.endColumn - rect.startColumn,
      }).values;
    });
  }

  /**
   * The formatting of a bounded A1 range of at most 10,000 cells, padded to its size. It is read
   * with `spreadsheets.get`, which a read-only grant allows.
   */
  async readFormats(spreadsheetId: string, range: string): Promise<SpreadsheetFormats> {
    let { sheet: name, rect } = parseFormatRange(range);
    let url = readUrl(spreadsheetId, "", [["ranges", range], ["fields", FORMAT_READ_FIELDS]]);
    let result = await this.#read<{ sheets?: RestFormatSheet[] }>(url, "read formats");
    let sheets = (result.sheets ?? []).map(sheet => ({
      sheet,
      title: sheet.properties?.title ?? "",
      index: sheet.properties?.index ?? 0,
      hidden: sheet.properties?.hidden,
    }));
    // Google returns the sheet the range is on, which is the first visible one when it names none.
    let found = findSheet(sheets, name)?.sheet;
    if (!found?.properties?.title) {
      throw new Error("Google Sheets did not return the range it was asked for.");
    }
    let formats = baseFormats([found]);
    let sizes = baseSizes([found]);
    let sheetId = found.properties.sheetId ?? 0;
    let grid = found.properties.gridProperties;
    let clipped = {
      ...rect,
      endRow: Math.min(rect.endRow, grid?.rowCount ?? rect.endRow),
      endColumn: Math.min(rect.endColumn, grid?.columnCount ?? rect.endColumn),
    };
    // Google lists merges in no order a replay can follow, so reads list them by position.
    let merges = (found.merges ?? []).map(mergeOf).filter(merge => intersection(merge, clipped))
      .toSorted(byPosition);
    return {
      range: a1Of(found.properties.title, clipped),
      formats: Array.from({ length: rect.endRow - rect.startRow }, (_row, r) =>
        Array.from({ length: rect.endColumn - rect.startColumn }, (_column, c) =>
          formats(sheetId, rect.startRow + r, rect.startColumn + c))),
      ...(merges.length > 0 ? { merges: merges.map(rectName) } : {}),
      ...lineSizes(rect, clipped, (axis, index) => sizes(sheetId, axis, index)),
    };
  }

  /**
   * The formatting of the cells of `areas`, each of which must lie within its sheet's grid. They
   * are read by grid range with `spreadsheets:getByDataFilter`, which needs a grant that may edit
   * the spreadsheet. Only the response size bounds the read, so callers bound how many cells they
   * ask for. With `linesOnly` only the areas' line sizes are read, and no cell's format; a grant
   * that may only read gets none of them, and no error.
   */
  async readFormatAreas(
    spreadsheetId: string, areas: readonly SheetArea[], { linesOnly = false } = {},
  ): Promise<{ formats: BaseFormats; sizes: BaseSizes }> {
    if (areas.length === 0) return { formats: () => null, sizes: () => null };
    let fields = linesOnly ? FORMAT_LINES_READ_FIELDS : FORMAT_AREAS_READ_FIELDS;
    let result: { sheets?: RestFormatSheet[] };
    try {
      result = await this.#read(readUrl(spreadsheetId, ":getByDataFilter", [["fields", fields]]), "read formats",
        { dataFilters: areaFilters(areas), includeGridData: true });
    } catch (error) {
      // Line sizes alone are read beside cells that are all a queued change's: where the grant
      // may only read, they are left unknown, and the cells show as pending, as with no read.
      if (linesOnly && error instanceof GoogleApiError && error.httpStatus === 403) {
        return { formats: () => null, sizes: () => null };
      }
      throw error;
    }
    let sheets = result.sheets ?? [];
    if (!answersAll(areas, sheets)) throw new Error("Google Sheets did not return every range it was asked for.");
    return { formats: baseFormats(sheets), sizes: baseSizes(sheets) };
  }

  /**
   * What it takes to draw the cells of `areas`, which are all of one sheet and lie within its
   * grid, with that sheet's layout; with none, the theme alone. Read by grid range with
   * `spreadsheets:getByDataFilter`, as `readFormatAreas` reads; where Google refuses that for the
   * grant (403), as it does one that may only read, the same is read with `spreadsheets.get` by
   * A1 range, the sheet named by the title it has in `sheets`, in as many requests as their URLs
   * take, and so is every drawing after it for as long as the token is the one refused. Those
   * are answered apart, so an edit landing between them can show in one and not another. Throws
   * an `Error` saying the spreadsheet changed where Google finds no such range
   * (`INVALID_ARGUMENT`), the title no longer names the sheet, or the sheet answered has other
   * rows, columns or frozen lines than it has in `sheets`, which the areas were worked out from.
   * Callers bound how many cells they ask for.
   */
  async readDrawing(
    spreadsheetId: string, areas: readonly SheetArea[], sheets: readonly SpreadsheetSheetInfo[],
  ): Promise<RestDrawing> {
    let read = (url: URL, body?: object) => this.#read<RestDrawing>(url, "read drawing", body, MAX_DRAWING_BYTES);
    // With no range Google would return every sheet whole: then only the theme is asked for.
    if (areas.length === 0) return read(readUrl(spreadsheetId, "", [["fields", THEME_FIELDS]]));
    if (areas.some(({ sheetId }) => sheetId !== areas[0].sheetId)) throw new Error("A drawing is read of one sheet.");
    // A range Google cannot find is of a sheet renamed, cut short or deleted since it was listed.
    let changed = (cause?: unknown) =>
      new Error("The spreadsheet changed while it was read. Try again.", { cause });
    let told = (error: unknown) =>
      error instanceof GoogleApiError && error.providerStatus === "INVALID_ARGUMENT" ? changed(error) : error;
    // Nor is a sheet of other rows, columns or frozen lines the one its window was worked out on,
    // in any answer: one sent in parts is combined as its first part has the sheet.
    let listed = sheets.find(sheet => sheet.id === areas[0].sheetId)!;
    let asListed = (drawing: RestDrawing) => {
      let grid = drawing.sheets?.find(sheet => (sheet.properties?.sheetId ?? 0) === listed.id)?.properties?.gridProperties;
      if (LAID_OUT.some(key => (grid?.[key] ?? 0) !== (listed[key] ?? 0))) throw changed();
      return drawing;
    };
    try {
      if (await this.getAccessToken() !== this.#refused) {
        return asListed(await read(readUrl(spreadsheetId, ":getByDataFilter", [["fields", DRAWING_FIELDS]]),
          { dataFilters: areaFilters(areas), includeGridData: true }));
      }
    } catch (error) {
      if (!(error instanceof GoogleApiError && error.httpStatus === 403)) throw told(error);
      // The token there is now: the request was tried again with the stored one before it failed.
      this.#refused = await this.getAccessToken();
    }
    let get = readUrl(spreadsheetId, "", [["fields", DRAWING_FIELDS], ["includeGridData", "true"]]);
    let ranges = areas.map(({ rect }) => a1Of(listed.title, rect));
    let drawing = combinedDrawing(await Promise.all(urlsWithin(get, "ranges", ranges, MAX_DRAWING_URL_LENGTH).map(
      some => read(some).then(asListed, error => { throw told(error); }))));
    // A title names whichever sheet has it now.
    if (!answersAll(areas, drawing.sheets)) throw changed();
    return drawing;
  }

  /** A developer metadata entry's value, or undefined if the spreadsheet has none with that ID. */
  async getDeveloperMetadata(
    spreadsheetId: string, metadataId: number,
  ): Promise<{ metadataValue?: string } | undefined> {
    let url = readUrl(spreadsheetId, `/developerMetadata/${metadataId}`, [["fields", "metadataValue"]]);
    let response = await fetchWithAuthRetry(
      url.toString(), {}, this.getAccessToken, { timeoutMs: REQUEST_TIMEOUT_MS },
    );
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    return readGoogleJson<{ metadataValue?: string }>(response, {
      provider: "Google Sheets", operation: "get developer metadata", maxBytes: MAX_RESPONSE_BYTES,
    });
  }

  /** Apply `requests` together, as `sendBatchUpdate` says. */
  batchUpdate(spreadsheetId: string, requests: unknown[]): Promise<void> {
    return sendBatchUpdate(
      "Google Sheets", `${API_BASE}/${encodeURIComponent(spreadsheetId)}`, { requests }, this.getAccessToken);
  }
}

/**
 * The size of each row and column of `rect`, padded to its size, from `size`; null past `clipped`,
 * the cells of `rect` the sheet has.
 */
function lineSizes(
  rect: Rect, clipped: Rect, size: (axis: "rows" | "columns", index: number) => number | null,
): { rowHeights: (number | null)[]; columnWidths: (number | null)[] } {
  return {
    rowHeights: Array.from({ length: rect.endRow - rect.startRow }, (_row, r) =>
      rect.startRow + r < clipped.endRow ? size("rows", rect.startRow + r) : null),
    columnWidths: Array.from({ length: rect.endColumn - rect.startColumn }, (_column, c) =>
      rect.startColumn + c < clipped.endColumn ? size("columns", rect.startColumn + c) : null),
  };
}

/** The reads a spreadsheet session makes with no change queued, and those a drawing is made from. */
export type SpreadsheetReader =
  Pick<GoogleSheetsApi, "getSpreadsheet" | "readRanges" | "readFormats" | "getMetadata" | "readDrawing">;

/** Refuses a range Google would not find in the blank spreadsheet: `parsed` is `range`'s. */
function checkBlank(range: string, { sheet, rect }: { sheet?: string; rect: Rect }): void {
  let { title, rowCount, columnCount } = BLANK_SHEET;
  // Google matches sheet names case-insensitively, as it keeps them unique.
  if (sheet !== undefined && sheet.toLowerCase() !== title.toLowerCase()) {
    throw new Error(`No sheet named "${sheet}": a spreadsheet awaiting creation has only "${title}".`);
  }
  if (rect.endRow > rowCount || rect.endColumn > columnCount) {
    throw new Error(
      `A1 range "${range}" exceeds the ${rowCount} rows and ${columnCount} columns of "${title}".`);
  }
}

/**
 * A spreadsheet not yet created, read as the one createSpreadsheet() makes: one empty sheet. Makes
 * no request, and so cannot know the locale and time zone Google will give it.
 */
export class BlankSpreadsheet implements SpreadsheetReader {
  constructor(private title: string) {}

  async getSpreadsheet(spreadsheetId: string): Promise<SpreadsheetInfo> {
    let { sheetId, title, rowCount, columnCount } = BLANK_SHEET;
    return {
      id: spreadsheetId,
      title: this.title,
      sheets: [{ id: sheetId, title, index: 0, rowCount, columnCount }],
    };
  }

  async getMetadata(spreadsheetId: string): Promise<SpreadsheetMetadata> {
    return { ...await this.getSpreadsheet(spreadsheetId), protectedRanges: [] };
  }

  /** Nothing is there to draw, and colour names are those of the theme a new spreadsheet starts with. */
  async readDrawing(): Promise<RestDrawing> {
    return { properties: { spreadsheetTheme: { themeColors: NEW_THEME.map(([colorType, color]) => ({
      colorType, color: colorStyle(color),
    })) } } };
  }

  /** Every requested cell is empty. */
  async readRanges(_spreadsheetId: string, ranges: string[]): Promise<SpreadsheetRange[]> {
    return validateRanges(ranges).map(range => {
      checkBlank(range.range, parseRange(range.range));
      return normalizeRange({}, range);
    });
  }

  /** No cell has formatting. */
  async readFormats(_spreadsheetId: string, range: string): Promise<SpreadsheetFormats> {
    let parsed = parseFormatRange(range);
    checkBlank(range, parsed);
    let { rect } = parsed;
    return {
      range: a1Of(BLANK_SHEET.title, rect),
      formats: Array.from({ length: rect.endRow - rect.startRow }, () =>
        Array.from({ length: rect.endColumn - rect.startColumn }, () => null)),
      ...lineSizes(rect, rect, axis => axis === "rows" ? DEFAULT_ROW_HEIGHT : DEFAULT_COLUMN_WIDTH),
    };
  }
}
