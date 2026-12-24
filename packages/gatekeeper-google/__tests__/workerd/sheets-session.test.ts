import { env } from "cloudflare:test";
import { RpcStub, RpcTarget } from "cloudflare:workers";
import type {
  ActionDescription, ApprovalQueue, BranchView, GitCache, HookController, HookDescription,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unguardedNativeRead } from "../../src/drive-session";
import { GoogleSheetsApi } from "../../src/sheets-api";
import {
  GoogleSpreadsheetReadSessionImpl, GoogleSpreadsheetSessionImpl, NO_CHANGES,
} from "../../src/sheets";
import { officeFileError } from "../../src/office-conversion";
import { FORMAT_AREAS_READ_FIELDS, FORMAT_LINES_READ_FIELDS, FORMAT_READ_FIELDS } from "../../src/sheets-format";
import { parseRange } from "../../src/sheets-model";
import { seeded } from "../doc-fixture";
import type { PlannedChange, QueuedChange } from "../../src/sheets-simulation";
import type { GoogleSpreadsheetSession, SheetChange } from "../../src/sheets-types";
import {
  byDataFilter, ENTERED_READS, formatSheet, protectedRange, rect, sheet, spreadsheetMetadata, type FixtureGridRange,
} from "../sheets-fixture";

class TestApprovalQueue extends RpcTarget implements ApprovalQueue {
  readonly observations: ObservationDescription[] = [];
  /** Set to refuse every observation. */
  refuses = false;

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (this.refuses) throw new Error("Observation refused");
    this.observations.push(description);
  }

  async getGitCache(): Promise<GitCache> {
    throw new Error("Unexpected git cache access");
  }

  async submitAction(_action: number, _description: ActionDescription): Promise<void> {
    throw new Error("Unexpected action submission");
  }

  async bindHook<Hook extends RpcTarget>(
    _controller: Fetcher<HookController<Hook>>, _callback: RpcStub<Hook>,
    _description: HookDescription,
  ): Promise<void> {
    throw new Error("Unexpected hook binding");
  }

  // The session never ends in this test.
  async requireLive(): Promise<void> {}

  async watchSession(): Promise<RpcStub<RpcTarget>> {
    return new RpcStub(new (class extends RpcTarget {})());
  }

  async getExecutionId(): Promise<string | undefined> {
    return undefined;
  }

  async getBranch(): Promise<BranchView> {
    return { branch: null };
  }

  async holdsAction(): Promise<boolean> {
    return false;
  }

  // No test here fetches through the session's caller's policy.
  async getFetcher(): Promise<Fetcher> {
    throw new Error("getFetcher() is not supported by this fake queue.");
  }
}

const METADATA = spreadsheetMetadata("sheet-1", "Budget", [
  { ...sheet(0, "Sales"), protectedRanges: [protectedRange(1, { sheetId: 0, startRowIndex: 0, endRowIndex: 1 })] },
  sheet(7, "Q3 Plan", { index: 1, rowCount: 10, columnCount: 4 }),
]);

const FONT_URL = "https://fonts.gstatic.com/s/oxygen/v15/regular.ttf";
/** How a TrueType file starts. */
const FONT = new Uint8Array([0, 1, 0, 0, 0, 12]);

let providerFetches: URL[];
/** The `family` of each request to Google Fonts, in order. */
let fontRequests: string[];
/** The body of each data-filter read of values, in order. */
let dataFilterReads: {
  dataFilters: { gridRange: Required<FixtureGridRange> }[];
  valueRenderOption: string;
  dateTimeRenderOption?: string;
}[];
/** The grid ranges of each read of cells as entered, in order. */
let enteredReads: Required<FixtureGridRange>[][];

/** The cells of `gridRange`, each named by its own sheet, row and column. */
function named({ sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex }: Required<FixtureGridRange>) {
  return Array.from({ length: endRowIndex - startRowIndex }, (_row, r) =>
    Array.from({ length: endColumnIndex - startColumnIndex }, (_column, c) =>
      `${sheetId}:${startRowIndex + r}:${startColumnIndex + c}`));
}

/** The grid ranges of each `spreadsheets:getByDataFilter` format read, in order. */
let formatFilterReads: Required<FixtureGridRange>[][];
/** The field mask of each of those reads, in order. */
let formatFilterMasks: string[];
/** Whether Google refuses those reads, as for a grant that may only read. */
let formatFilterForbidden: boolean;
/** The sheet IDs each read of merges named, in order. */
let mergeReads: number[][];
/** Whether Google refuses a drawing read by grid range, as for a grant that may only read. */
let drawingFilterForbidden: boolean;

/**
 * What Google holds in `ranges` as entered, a block per range under its sheet: each cell the text
 * naming it, with `look`.
 */
function enteredSheets(ranges: Required<FixtureGridRange>[], look: object, laidOut = false) {
  let sheetIds = [...new Set(ranges.map(range => range.sheetId))].toSorted((a, b) => a - b);
  let grid = (sheetId: number) => METADATA.sheets.find(sheet => sheet.properties.sheetId === sheetId)?.properties.gridProperties;
  return {
    sheets: sheetIds.map(sheetId => ({
      // A drawing read asks how the sheet is laid out as well.
      properties: { sheetId, ...(laidOut ? { gridProperties: grid(sheetId) } : {}) },
      data: ranges.filter(range => range.sheetId === sheetId).map(range => ({
        startRow: range.startRowIndex,
        startColumn: range.startColumnIndex,
        rowData: named(range).map(row => ({ values: row.map(stringValue => ({ userEnteredValue: { stringValue }, ...look })) })),
      })),
    })),
  };
}

// How every cell a drawing read asks of looks: all are set in one font.
const DRAWN_LOOK = { effectiveFormat: { textFormat: { fontFamily: "Oxygen,sans-serif" } } };

/**
 * The formats Google holds in `cells` of sheet `sheetId`: each cell's font size names its sheet,
 * row and column, so a test can tell which cell a format came from.
 */
function positionedFormats(sheetId: number, cells: ReturnType<typeof rect>) {
  return Array.from({ length: cells.endRow - cells.startRow }, (_row, r) =>
    Array.from({ length: cells.endColumn - cells.startColumn }, (_column, c) =>
      ({ textFormat: { fontSize: sheetId * 10_000 + (cells.startRow + r) * 100 + cells.startColumn + c } })));
}

beforeEach(() => {
  providerFetches = [];
  fontRequests = [];
  dataFilterReads = [];
  enteredReads = [];
  formatFilterReads = [];
  formatFilterMasks = [];
  formatFilterForbidden = false;
  mergeReads = [];
  drawingFilterForbidden = false;
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    let request = new Request(input, init);
    let url = new URL(request.url);
    if (url.hostname === "fonts.googleapis.com") {
      fontRequests.push(url.searchParams.get("family")!);
      return new Response(`@font-face { font-family: 'Oxygen'; src: url(${FONT_URL}) format('truetype'); }`);
    }
    if (url.href === FONT_URL) return new Response(FONT);
    providerFetches.push(url);
    if (url.hostname !== "sheets.googleapis.com") {
      throw new Error(`Unexpected provider request: ${url.origin}${url.pathname}`);
    }
    if (url.pathname.endsWith("/values:batchGet")) {
      return Response.json({
        valueRanges: url.searchParams.getAll("ranges").map(range => ({ range, values: [["saved", 1]] })),
      });
    }
    if (url.pathname.endsWith("/values:batchGetByDataFilter")) {
      let body = await request.json() as (typeof dataFilterReads)[number];
      dataFilterReads.push(body);
      // Each cell holds its own sheet, row and column, so a test can tell which cell a value came from.
      return Response.json(byDataFilter(body.dataFilters.map(({ gridRange }) => ({
        gridRange, range: "", values: named(gridRange),
      }))));
    }
    if (url.pathname.endsWith(":getByDataFilter")) {
      let body = await request.json() as { dataFilters: { gridRange: Required<FixtureGridRange> }[] };
      // Entered values for the guard and structural reads, merges, or formats: the field mask says
      // which. No sheet has a merge.
      if (url.searchParams.get("fields") === "sheets(properties(sheetId),merges)") {
        mergeReads.push(body.dataFilters.map(({ gridRange }) => gridRange.sheetId));
        return Response.json({ sheets: body.dataFilters.map(({ gridRange: { sheetId } }) => ({ properties: { sheetId } })) });
      }
      if (url.searchParams.get("fields")?.includes("userEnteredValue")) {
        let ranges = body.dataFilters.map(({ gridRange }) => gridRange);
        // A drawing read asks how each cell looks as well.
        let drawing = url.searchParams.get("fields")!.includes("fontFamily");
        if (drawing && drawingFilterForbidden) {
          return Response.json({
            error: {
              code: 403, message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED",
              details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
            },
          }, { status: 403 });
        }
        enteredReads.push(ranges);
        return Response.json(enteredSheets(ranges, drawing ? DRAWN_LOOK : {}, drawing));
      }
      formatFilterReads.push(body.dataFilters.map(({ gridRange }) => gridRange));
      // The replay read the merges already: a format read by grid range asks for none, and for
      // no cell's format where it reads line sizes alone.
      let fields = url.searchParams.get("fields");
      formatFilterMasks.push(fields ?? "");
      if (formatFilterForbidden) {
        return Response.json({ error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } }, { status: 403 });
      }
      if (fields !== FORMAT_AREAS_READ_FIELDS && fields !== FORMAT_LINES_READ_FIELDS) {
        throw new Error(`a format read by grid range asks for ${url.searchParams.get("fields")}`);
      }
      // One sheet per range, in an order of Google's own.
      return Response.json({
        sheets: body.dataFilters.toReversed().map(({ gridRange }) => {
          let { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex } = gridRange;
          let { title } = METADATA.sheets.find(({ properties }) => properties.sheetId === sheetId)!.properties;
          return formatSheet({ sheetId, title }, [{
            startRow: startRowIndex, startColumn: startColumnIndex,
            formats: positionedFormats(sheetId, rect(
              startRowIndex, startColumnIndex, endRowIndex - startRowIndex, endColumnIndex - startColumnIndex)),
          }]);
        }),
      });
    }
    // A drawing read by A1 range, which a grant that may only read is answered.
    if (url.searchParams.get("fields")?.includes("fontFamily")) {
      return Response.json(enteredSheets(url.searchParams.getAll("ranges").map(range => {
        let { sheet: name, rect: cells } = parseRange(range);
        let { sheetId } = METADATA.sheets.find(({ properties }) => properties.title === name)!.properties;
        return {
          sheetId, startRowIndex: cells.startRow, endRowIndex: cells.endRow,
          startColumnIndex: cells.startColumn, endColumnIndex: cells.endColumn,
        };
      }), DRAWN_LOOK, true));
    }
    if (url.searchParams.has("ranges")) {
      let { sheet: name, rect: cells } = parseRange(url.searchParams.get("ranges")!);
      let found = name === undefined ? METADATA.sheets[0]
        : METADATA.sheets.find(({ properties }) => properties.title.toLowerCase() === name.toLowerCase())!;
      let { sheetId, title, index, gridProperties } = found.properties;
      // Google clips a range running past the grid.
      let clipped = {
        ...cells,
        endRow: Math.min(cells.endRow, gridProperties.rowCount),
        endColumn: Math.min(cells.endColumn, gridProperties.columnCount),
      };
      return Response.json({
        sheets: [formatSheet({ sheetId, title, index, ...gridProperties }, [{
          startRow: cells.startRow, startColumn: cells.startColumn,
          formats: positionedFormats(sheetId, clipped),
        }])],
      });
    }
    // The fake honours only whether protected ranges were asked for; it never sends editors.
    let fields = url.searchParams.get("fields") ?? "";
    return Response.json({
      ...METADATA,
      sheets: METADATA.sheets.map(({ protectedRanges, ...rest }) =>
        fields.includes("protectedRanges") && protectedRanges
          ? { ...rest, protectedRanges: protectedRanges.map(({ editors: _editors, ...range }) => range) }
          : rest),
    });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A queued batch writing `values` to `cells` of sheet `sheetId`. */
function queued(id: number, sheetId: number, cells: ReturnType<typeof rect>, values: (string | number | null)[][]): QueuedChange {
  return {
    id,
    action: {
      kind: "updateSpreadsheet",
      payload: {
        changes: [{ op: "writeCells", sheetId, rect: cells, values }],
        sheets: { [sheetId]: "Sales" },
        marker: { id: 1, token: "token" },
        guard: { sha256: "", after: [] },
      },
    },
  };
}

/** A queued batch making `changes`. */
function queuedBatch(id: number, changes: PlannedChange[]): QueuedChange {
  return {
    id,
    action: {
      kind: "updateSpreadsheet",
      payload: { changes, sheets: {}, marker: { id: 1, token: "token" }, guard: { sha256: "", after: [] } },
    },
  };
}

const SHEET_FILE = [{ kind: "spreadsheet", fileId: "sheet-1" }] as const;

function newSession(pending: QueuedChange[] = []) {
  let queue = new TestApprovalQueue();
  let queueStub: RpcStub<ApprovalQueue> = new RpcStub(queue);
  let session = new RpcStub(new GoogleSpreadsheetSessionImpl(
    new GoogleSheetsApi(async () => "access-token"), "sheet-1", queueStub,
    unguardedNativeRead(description => queueStub.authorizeObservation(description), SHEET_FILE),
    { ...NO_CHANGES, snapshot: read => read(pending) },
  ));
  return { queue, session };
}

/** Each request's path, and the field mask it asked for. */
function requested(): [string, string | null][] {
  return providerFetches.map(url => [url.pathname, url.searchParams.get("fields")]);
}

describe("Google Sheets spreadsheet session", () => {
  it("reads with one request when no change is queued", async () => {
    let { queue, session } = newSession();
    using _session = session;

    let info = await session.getSpreadsheet();
    let [range] = await session.readRanges(["Sales!A1:B1"], { valueMode: "formula" });

    expect(info.sheets.map(s => s.title)).toEqual(["Sales", "Q3 Plan"]);
    expect(range).toEqual({ range: "Sales!A1:B1", values: [["saved", 1]] });
    expect(requested()).toEqual([
      ["/v4/spreadsheets/sheet-1",
        "spreadsheetId,properties(title,locale,timeZone)," +
        "sheets(properties(sheetId,title,index,hidden," +
        "gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount)))"],
      ["/v4/spreadsheets/sheet-1/values:batchGet", null],
    ]);
    expect(providerFetches[1].searchParams.get("valueRenderOption")).toBe("FORMULA");
    expect(queue.observations.map(o => o.title)).toEqual([
      "Read Google spreadsheet metadata", "Read Google Sheets range Sales!A1:B1",
    ]);
  });

  it("reads metadata and values with changes queued, showing them over what Google returns", async () => {
    let { session } = newSession([queued(1, 0, rect(0, 1), [["=SUM(B2:B3)"]])]);
    using _session = session;

    expect(await session.readRange("Sales!A1:B1", { valueMode: "formula" }))
      .toEqual({ range: "Sales!A1:B1", values: [["saved", "=SUM(B2:B3)"]] });
    // A range naming no sheet is read from the first visible one, as Google reads it.
    expect(await session.readRange("A1:B1", { valueMode: "raw" }))
      .toEqual({ range: "A1:B1", values: [["saved", null]], pendingCells: ["B1"] });
    expect(await session.readRange("'Q3 Plan'!A1:B1"))
      .toEqual({ range: "'Q3 Plan'!A1:B1", values: [["saved", 1]] });

    // Each read fetches the metadata, to replay the queued change over, the merges of the sheet it
    // writes, and the values.
    let metadata = ["/v4/spreadsheets/sheet-1",
      "spreadsheetId,properties(title,locale,timeZone)," +
      "sheets(properties(sheetId,title,index,hidden," +
      "gridProperties(rowCount,columnCount,frozenRowCount,frozenColumnCount))," +
      "protectedRanges(range,unprotectedRanges,requestingUserCanEdit,warningOnly))"];
    let merges = ["/v4/spreadsheets/sheet-1:getByDataFilter", "sheets(properties(sheetId),merges)"];
    let values = ["/v4/spreadsheets/sheet-1/values:batchGet", null];
    expect(requested().toSorted()).toEqual([metadata, metadata, metadata, values, values, values, merges, merges, merges]);
    expect(providerFetches.filter(url => !url.pathname.endsWith("/values:batchGet"))
      .every(url => url.searchParams.get("prettyPrint") === "false")).toBe(true);
    expect(mergeReads).toEqual([[0], [0], [0]]);
  });

  it("reports a queued change that no longer applies on every read, and shows no protected range", async () => {
    let { session } = newSession([queued(4, 9, rect(0, 0), [["x"]])]);
    using _session = session;
    let conflict = "Queued change 4 no longer applies, so it and the changes queued after it are not " +
      "shown: change 1 (writeCells): the spreadsheet has no sheet with ID 9.";

    let info = await session.getSpreadsheet();
    let ranges = await session.readRanges(["Sales!A1:B1", "'Q3 Plan'!A1"]);

    expect(info).toEqual({
      id: "sheet-1", title: "Budget", locale: "en_US", timeZone: "America/New_York",
      sheets: [
        { id: 0, title: "Sales", index: 0, rowCount: 20, columnCount: 6 },
        { id: 7, title: "Q3 Plan", index: 1, rowCount: 10, columnCount: 4 },
      ],
      queuedChangeConflict: conflict,
    });
    expect(ranges.map(range => range.queuedChangeConflict)).toEqual([conflict, conflict]);
    // Getting metadata needs no values.
    expect(providerFetches.filter(url => url.pathname.endsWith("/values:batchGet"))).toHaveLength(1);
  });

  it("refuses a malformed range before fetching anything", async () => {
    let { session } = newSession([queued(1, 0, rect(0, 1), [[1]])]);
    using _session = session;

    await expect(Promise.resolve(session.readRange("Sales!A:A")))
      .rejects.toThrow(/Invalid or unbounded A1 range/);
    expect(providerFetches).toEqual([]);
  });

  // `prepareChanges()` relies on this: it checks no type, literal or missing field of its own.
  it("refuses a change or a range of the wrong type before its method runs", async () => {
    let { session } = newSession();
    using _session = session;
    let format = (value: unknown) => ({ op: "formatCells", range: "Sales!A1", format: value });
    let malformed: unknown[] = [
      "clearRange", null, { range: "Sales!A1" }, { op: "sortRange", range: "Sales!A1" },
      { op: "clearRange" }, { op: "clearRange", range: 1 },
      { op: "writeCells", range: "Sales!A1" }, { op: "writeCells", range: "Sales!A1", values: "x" },
      { op: "writeCells", range: "Sales!A1", values: ["x"] },
      { op: "writeCells", range: "Sales!A1", values: [[undefined]] },
      { op: "writeCells", range: "Sales!A1", values: [[{}]] },
      { op: "mergeCells", range: "Sales!A1:B2", merge: "all" },
      { op: "mergeCells", range: "Sales!A1:B2", merge: null },
      { op: "addSheet" }, { op: "addSheet", title: "A", index: "1" }, { op: "addSheet", title: "A", rowCount: null },
      { op: "renameSheet", sheet: "Sales", title: 5 }, { op: "duplicateSheet", sheet: "Sales", title: null },
      { op: "deleteSheet" }, { op: "deleteSheet", sheet: 0 }, { op: "deleteSheet", sheet: null },
      { op: "insertRows", sheetId: 0, at: 1 }, { op: "deleteRows", sheet: "Sales", at: "3" },
      { op: "insertColumns", sheet: "Sales", at: 3 }, { op: "insertRows", sheet: "Sales", at: 1, count: "2" },
      { op: "resizeRows", sheet: "Sales", at: 1, height: "40" }, { op: "resizeColumns", sheet: "Sales", at: "A" },
      { op: "resizeColumns", sheet: "Sales", at: 1, width: 50 }, { op: "freeze", sheet: "Sales", rows: "1" },
      ...[undefined, null, "bold", [{ bold: true }]].map(format),
      ...[
        { bold: "yes" }, { italic: 1 }, { underline: 1 }, { strikethrough: 1 }, { fontSize: "12" },
        { textColor: 0xff0000 }, { fillColor: {} }, { horizontalAlignment: "JUSTIFY" },
        { verticalAlignment: "middle" }, { wrap: "OVERFLOW_CELL" }, { numberFormat: "CURRENCY" },
        { numberFormat: { pattern: "0.00" } }, { numberFormat: { type: "BOOLEAN" } },
        { numberFormat: { type: "NUMBER", pattern: 0 } }, { borders: null }, { borders: "SOLID" },
        { borders: { top: "SOLID" } }, { borders: { top: { color: "#ff0000" } } },
        { borders: { bottom: { style: "NONE" } } }, { borders: { left: { style: "SOLID", color: 1 } } },
      ].map(format),
    ];
    let calls: [unknown, () => Promise<unknown>][] = [
      ...malformed.map(change => [change, () => session.updateSpreadsheet([change as SheetChange])] as
        [unknown, () => Promise<unknown>]),
      ["changes", () => session.updateSpreadsheet("clearRange" as unknown as SheetChange[])],
      ["ranges", () => session.readRanges("Sales!A1" as unknown as string[])],
      ["mode", () => session.readRange("Sales!A1", { valueMode: "display" as "raw" })],
    ];

    for (let [given, call] of calls) {
      let refusal = await call().then(() => "accepted", (error: Error) => `${error.name}: ${error.message}`);
      expect.soft(refusal, JSON.stringify(given)).toMatch(/^TypeError: capnweb-validate: /);
    }
    expect(providerFetches).toEqual([]);
  });

  it("never asks Google who may edit a protected range", async () => {
    let { session } = newSession([queued(1, 0, rect(0, 1), [[1]])]);
    using _session = session;

    await session.getSpreadsheet();
    await session.readRange("Sales!A1:B2");

    let masks = providerFetches.flatMap(url => url.searchParams.getAll("fields"));
    expect(masks.some(mask => mask.includes("protectedRanges"))).toBe(true);
    expect(masks.filter(mask => mask.includes("editors"))).toEqual([]);
  });

  it("reads with rows and sheets queued by grid range, fetching only the cells Google holds", async () => {
    let { session } = newSession([queuedBatch(1, [
      { op: "renameSheet", sheetId: 0, title: "Renamed" },
      { op: "insertRows", sheetId: 0, start: 1, count: 1 },
    ])]);
    using _session = session;

    expect((await session.getSpreadsheet()).sheets[0])
      .toEqual({ id: 0, title: "Renamed", index: 0, rowCount: 21, columnCount: 6 });
    expect(await session.readRange("Renamed!A1:B3", { valueMode: "raw" })).toEqual({
      range: "Renamed!A1:B3", values: [["0:0:0", "0:0:1"], [null, null], ["0:1:0", "0:1:1"]],
    });

    // No range names the title Google holds, so none is read by A1 range.
    expect(providerFetches.filter(url => url.pathname.endsWith("/values:batchGet"))).toEqual([]);
    // The inserted row splits the range into the two rows around it, read as entered too, to tell
    // formulas from text.
    let pieces = [
      { sheetId: 0, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 2 },
      { sheetId: 0, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2 },
    ];
    expect(dataFilterReads.map(({ dataFilters, valueRenderOption, dateTimeRenderOption }) =>
      ({ gridRanges: dataFilters.map(({ gridRange }) => gridRange), valueRenderOption, dateTimeRenderOption })))
      .toEqual([{ gridRanges: pieces, valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "SERIAL_NUMBER" }]);
    expect(enteredReads).toEqual([pieces]);
  });

  it("fetches at most 20 pieces of what Google holds for a read with rows queued", async () => {
    // A row inserted after each of the 20 rows Google holds.
    let rows = queuedBatch(1, Array.from({ length: 20 }, (_, i): PlannedChange =>
      ({ op: "insertRows", sheetId: 0, start: 2 * i + 1, count: 1 })));
    let { session } = newSession([rows]);
    using _session = session;

    let read = await session.readRange("Sales!A1:A40", { valueMode: "formula" });

    expect(read.values).toEqual(Array.from({ length: 40 }, (_, i) => [i % 2 === 0 ? `0:${i / 2}:0` : null]));
    // A formula-mode read asks for the same two reads as any other mode.
    expect(enteredReads.map(gridRanges => gridRanges.length)).toEqual([20]);
    expect(dataFilterReads.map(({ dataFilters, valueRenderOption }) => [dataFilters.length, valueRenderOption]))
      .toEqual([[20, "FORMULA"]]);

    // A column inserted too splits each of those pieces in two.
    let { session: split } = newSession([rows, queuedBatch(2, [{ op: "insertColumns", sheetId: 0, start: 1, count: 1 }])]);
    using _split = split;
    await expect(Promise.resolve(split.readRange("Sales!A1:C40"))).rejects.toThrow(
      "These ranges cannot be read with the queued changes applied. Read fewer cells, or approve or " +
      "reject the queued changes first.");
    expect(enteredReads).toHaveLength(1);
    expect(dataFilterReads).toHaveLength(1);
    expect(providerFetches.filter(url => url.pathname.endsWith("/values:batchGet"))).toEqual([]);
  });

  it("gives a spreadsheet opened read-only no write method", async () => {
    let queue = new TestApprovalQueue();
    let queueStub: RpcStub<ApprovalQueue> = new RpcStub(queue);
    using session = new RpcStub(new GoogleSpreadsheetReadSessionImpl(
      new GoogleSheetsApi(async () => "access-token"), "sheet-1", queueStub,
      unguardedNativeRead(description => queueStub.authorizeObservation(description), SHEET_FILE),
    ));

    expect((await session.getSpreadsheet()).title).toBe("Budget");
    let writable = session as unknown as GoogleSpreadsheetSession;
    await expect(Promise.resolve(writable.updateSpreadsheet([
      { op: "writeCells", range: "Sales!A1", values: [["x"]] },
    ]))).rejects.toThrow('The RPC receiver does not implement the method "updateSpreadsheet".');
    expect(providerFetches).toHaveLength(1);
  });
});

/** Answers every request with `answer`, recording each. */
function answering(answer: unknown): Request[] {
  let requests: Request[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json(answer);
  }));
  return requests;
}

/** A row of cells holding each of `texts` as entered, as Google returns them. */
const textRow = (...texts: string[]) =>
  ({ values: texts.map(stringValue => ({ userEnteredValue: { stringValue } })) });

describe("Google Sheets entered values", () => {
  let api = new GoogleSheetsApi(async () => "access-token");
  let areas = [
    { sheetId: 7, rect: rect(2, 1, 2, 3) },
    { sheetId: 0, rect: rect(0, 0, 3, ENTERED_READS.length) },
    { sheetId: 0, rect: rect(5, 3, 1, 2) },
  ];

  it("places each cell by the sheet and position Google gives it, whatever order it answers in", async () => {
    // One entry per sheet, in the spreadsheet's order, with a block per range in the order asked.
    // Google leaves out a sheet ID or start of 0, blank cells and rows at the end, and the value of
    // a blank cell before them.
    let requests = answering({
      sheets: [
        {
          properties: {},
          data: [
            {
              rowData: [
                { values: ENTERED_READS.map(([userEnteredValue]) => ({ userEnteredValue })) },
                {},
                { values: [{}, { userEnteredValue: { numberValue: 0 } }] },
              ],
            },
            { startRow: 5, startColumn: 3, rowData: [{ values: [{ userEnteredValue: { boolValue: false } }] }] },
          ],
        },
        {
          properties: { sheetId: 7 },
          data: [{ startRow: 2, startColumn: 1, rowData: [{ values: [{}, {}, { userEnteredValue: { stringValue: "x" } }] }] }],
        },
      ],
    });

    let blank = ENTERED_READS.map(() => null);
    expect(await api.readEntered("sheet-1", areas)).toEqual([
      [[null, null, "x"], [null, null, null]],
      [
        ["=order 123", "=quoted", { formula: "=1/0" }, "#REF!", { error: "REF" }, { error: "DIVIDE_BY_ZERO" }],
        blank,
        [null, 0, ...blank.slice(2)],
      ],
      [[false, null]],
    ]);

    // Only the cells' entered values are asked for, never who may edit them.
    expect(requests).toHaveLength(1);
    let url = new URL(requests[0].url);
    expect(url.pathname).toBe("/v4/spreadsheets/sheet-1:getByDataFilter");
    expect(url.searchParams.get("fields"))
      .toBe("sheets(properties(sheetId),data(startRow,startColumn,rowData(values(userEnteredValue))))");
    expect(url.searchParams.get("prettyPrint")).toBe("false");
    expect(await requests[0].json()).toEqual({
      dataFilters: areas.map(({ sheetId, rect: { startRow, endRow, startColumn, endColumn } }) => ({
        gridRange: {
          sheetId, startRowIndex: startRow, endRowIndex: endRow, startColumnIndex: startColumn,
          endColumnIndex: endColumn,
        },
      })),
      includeGridData: true,
    });
  });

  it("refuses an answer without a block where a range starts", async () => {
    answering({
      sheets: [
        { properties: {}, data: [{}, { startRow: 5, startColumn: 3 }] },
        { properties: { sheetId: 7 }, data: [{ startRow: 2 }] },
      ],
    });

    await expect(api.readEntered("sheet-1", areas))
      .rejects.toThrow("Google Sheets did not return every range it was asked for.");
  });

  it("places a returned cell in every range that holds it", async () => {
    // A1:B2 and B2:C3 share B2, which only the first range's block returns: the second's leaves
    // its first row out.
    answering({
      sheets: [{
        properties: {},
        data: [
          { rowData: [textRow("a1", "b1"), textRow("a2", "b2")] },
          { startRow: 1, startColumn: 1, rowData: [{}, textRow("b3", "c3")] },
        ],
      }],
    });

    let overlapping = [{ sheetId: 0, rect: rect(0, 0, 2, 2) }, { sheetId: 0, rect: rect(1, 1, 2, 2) }];
    expect(await api.readEntered("sheet-1", overlapping))
      .toEqual([[["a1", "b1"], ["a2", "b2"]], [["b2", null], ["b3", "c3"]]]);
  });

  it("lets a later block's cell replace an earlier one's, a blank cell included", async () => {
    answering({
      sheets: [{
        properties: {},
        data: [
          { rowData: [textRow("a1", "b1", "c1")] },
          { rowData: [{ values: [{ userEnteredValue: { stringValue: "later" } }, {}] }] },
        ],
      }],
    });

    expect(await api.readEntered("sheet-1", [{ sheetId: 0, rect: rect(0, 0, 1, 3) }]))
      .toEqual([[["later", null, "c1"]]]);
  });

  it("places every cell as a scan of every range would, ranges across tiles and overlapping", async () => {
    // A small deterministic generator: ranges and blocks of one sheet or another, crossing the
    // tiles the read indexes ranges by, overlapping, with blank and trimmed cells.
    let random = seeded(20261120);
    let next = (below: number) => Math.floor(random() * below);
    // How many ranges read a value on each sheet: about as many on both, or the read could drop
    // one unseen.
    let found = new Map<number, number>([[0, 0], [7, 0]]);
    for (let round = 0; round < 40; round++) {
      let areas = Array.from({ length: 1 + next(30) }, () => {
        let startRow = next(120), startColumn = next(90);
        return { sheetId: next(2) * 7, rect: rect(startRow, startColumn, 1 + next(40), 1 + next(40)) };
      });
      // A block where each range starts, as Google answers, and some more over them.
      let blocks = [...areas, ...areas.slice(0, next(areas.length))].map(({ sheetId, rect: r }) => ({
        sheetId,
        startRow: r.startRow, startColumn: r.startColumn,
        rowData: Array.from({ length: next(r.endRow - r.startRow + 1) }, () => ({
          values: Array.from({ length: next(r.endColumn - r.startColumn + 1) }, () =>
            next(4) === 0 ? {} : { userEnteredValue: { numberValue: next(1000) } }),
        })),
      }));
      answering({
        sheets: [0, 7].map(sheetId => ({
          properties: { sheetId },
          data: blocks.filter(block => block.sheetId === sheetId).map(({ sheetId: _, ...block }) => block),
        })),
      });

      // Every returned cell written into every range that holds it, in the order returned.
      let expected = areas.map(({ rect: r }) =>
        Array.from({ length: r.endRow - r.startRow }, () =>
          Array.from({ length: r.endColumn - r.startColumn }, (): unknown => null)));
      for (let sheetId of [0, 7]) {
        for (let block of blocks.filter(block => block.sheetId === sheetId)) {
          block.rowData.forEach((row, i) => row.values.forEach((cell, j) => {
            let at = block.startRow + i, column = block.startColumn + j;
            areas.forEach(({ sheetId: on, rect: r }, k) => {
              if (on === sheetId && at >= r.startRow && at < r.endRow && column >= r.startColumn &&
                column < r.endColumn) {
                expected[k][at - r.startRow][column - r.startColumn] =
                  cell.userEnteredValue?.numberValue ?? null;
              }
            });
          }));
        }
      }
      expect(await api.readEntered("sheet-1", areas), `round ${round}`).toEqual(expected);
      areas.forEach(({ sheetId }, k) => {
        if (expected[k].some(row => row.some(value => value !== null))) {
          found.set(sheetId, found.get(sheetId)! + 1);
        }
      });
    }
    let [first, seventh] = [found.get(0)!, found.get(7)!];
    expect(Math.min(first, seventh)).toBeGreaterThan((first + seventh) / 3);
  });

  it("refuses an unsupported value in a block no range holds", async () => {
    answering({
      sheets: [
        { properties: {}, data: [{ rowData: [textRow("a1")] }] },
        { properties: { sheetId: 9 }, data: [{ startRow: 40, rowData: [{ values: [{ userEnteredValue: { errorValue: {} } }] }] }] },
      ],
    });

    await expect(api.readEntered("sheet-1", [{ sheetId: 0, rect: rect(0, 0) }]))
      .rejects.toThrow("Google Sheets returned an unsupported cell value.");
  });
});

/** Fields of a cell's value, which no format read asks for. */
const VALUE_FIELDS = ["formattedValue", "effectiveValue", "userEnteredValue", "hyperlink", "note"];

/** The field mask of each request. */
function fieldMasks(): string[] {
  return providerFetches.map(url => url.searchParams.get("fields") ?? "");
}

describe("Google Sheets format reads", () => {
  it("reads formats with one request when no change is queued, asking for no value", async () => {
    let { queue, session } = newSession();
    using _session = session;

    expect(await session.readFormats("sales!a19:b21")).toEqual({
      range: "Sales!A19:B20",
      formats: [[{ fontSize: 1800 }, { fontSize: 1801 }], [{ fontSize: 1900 }, { fontSize: 1901 }], [null, null]],
      rowHeights: [21, 21, null],
      columnWidths: [100, 100],
    });
    expect(requested()).toEqual([["/v4/spreadsheets/sheet-1", FORMAT_READ_FIELDS]]);
    expect(providerFetches[0].searchParams.getAll("ranges")).toEqual(["sales!a19:b21"]);
    for (let field of VALUE_FIELDS) expect(fieldMasks()[0]).not.toContain(field);
    expect(queue.observations).toEqual([{
      title: "Read Google Sheets formatting of Sales!A19:B20",
      description: "Read the formatting of 6 cell(s) in the connected spreadsheet.",
      subresources: ["sheets/spreadsheet/sheet-1"],
    }]);
  });

  it("refuses an unbounded range, or one of more than 10,000 cells, before fetching anything", async () => {
    let { session } = newSession();
    using _session = session;

    await expect(Promise.resolve(session.readFormats("Sales!A:A")))
      .rejects.toThrow(/Invalid or unbounded A1 range/);
    await expect(Promise.resolve(session.readFormats("Sales!A1:CV101")))
      .rejects.toThrow("readFormats may request at most 10,000 cells.");
    expect(providerFetches).toEqual([]);
    expect((await session.readFormats("Sales!A1:CV100")).formats).toHaveLength(100);
  });

  it("reads formats by A1 range when queued changes move no cell", async () => {
    let { session } = newSession([queued(1, 0, rect(0, 0), [[5]]), queued(2, 9, rect(0, 0), [["x"]])]);
    using _session = session;

    expect(await session.readFormats("'Q3 Plan'!B2:C2")).toEqual({
      range: "'Q3 Plan'!B2:C2",
      formats: [[{ fontSize: 70_101 }, { fontSize: 70_102 }]],
      rowHeights: [21],
      columnWidths: [100, 100],
      queuedChangeConflict: "Queued change 2 no longer applies, so it and the changes queued after " +
        "it are not shown: change 1 (writeCells): the spreadsheet has no sheet with ID 9.",
    });
    // The metadata, to replay the queued changes over, the merges of the sheets the queued changes
    // write (9 is gone), and the formats, which answer the merges of the range read: no queued
    // change touches the sheet read, so its merges are not read whole.
    expect(requested().map(([, fields]) => fields === FORMAT_READ_FIELDS).toSorted()).toEqual([false, false, true]);
    expect(mergeReads).toEqual([[0, 9]]);
    expect(formatFilterReads).toEqual([]);
  });

  it("shows queued formatting over the cells' own, and values in a queued number format as pending", async () => {
    let { session } = newSession([queuedBatch(1, [{
      op: "formatCells", sheetId: 0, rect: rect(0, 0, 1, 2),
      format: { bold: true, numberFormat: { type: "PERCENT" }, borders: { bottom: { style: "SOLID" } } },
    }])]);
    using _session = session;

    let set = { bold: true, numberFormat: { type: "PERCENT" }, borders: { bottom: { style: "SOLID" } } };
    // Row 2 loses only its top border beside the queued bottom one, which it does not have.
    expect(await session.readFormats("Sales!A1:C2")).toEqual({
      range: "Sales!A1:C2",
      formats: [
        [{ fontSize: 0, ...set }, { fontSize: 1, ...set }, { fontSize: 2 }],
        [{ fontSize: 100 }, { fontSize: 101 }, { fontSize: 102 }],
      ],
      rowHeights: [21, 21],
      columnWidths: [100, 100, 100],
    });
    expect(formatFilterReads).toEqual([]);
    expect(await session.readRange("Sales!A1:B1")).toEqual({
      range: "Sales!A1:B1", values: [[null, null]], pendingCells: ["A1", "B1"],
    });
    expect(await session.readRange("Sales!A1:B1", { valueMode: "raw" })).toEqual({
      range: "Sales!A1:B1", values: [["saved", 1]],
    });
  });

  it("reads line sizes alone for a range every cell of which a queued change inserts", async () => {
    let { session } = newSession([queuedBatch(1, [{ op: "insertColumns", sheetId: 7, start: 1, count: 1 }])]);
    using _session = session;

    let read = await session.readFormats("'Q3 Plan'!B1:B3");
    expect(read.pendingCells).toEqual(["B1", "B2", "B3"]);
    expect(read.rowHeights).toEqual([21, 21, 21]);
    expect(formatFilterMasks).toEqual([FORMAT_LINES_READ_FIELDS]);
  });

  it("shows a range a queued change inserts as pending, with no sizes, where the grant may only read", async () => {
    formatFilterForbidden = true;
    let { session } = newSession([queuedBatch(1, [{ op: "insertColumns", sheetId: 7, start: 1, count: 1 }])]);
    using _session = session;

    let read = await session.readFormats("'Q3 Plan'!B1:B3");
    expect(read.pendingCells).toEqual(["B1", "B2", "B3"]);
    expect(read.rowHeights).toEqual([null, null, null]);
    expect(formatFilterMasks).toEqual([FORMAT_LINES_READ_FIELDS]);
  });

  it("reads formats by grid range with rows and sheets queued, leaving inserted rows pending", async () => {
    let { queue, session } = newSession([queuedBatch(1, [
      { op: "renameSheet", sheetId: 7, title: "Plan" },
      { op: "insertRows", sheetId: 7, start: 1, count: 1 },
    ])]);
    using _session = session;

    expect(await session.readFormats("plan!A1:B3")).toEqual({
      range: "Plan!A1:B3",
      formats: [
        [{ fontSize: 70_000 }, { fontSize: 70_001 }],
        [null, null],
        [{ fontSize: 70_100 }, { fontSize: 70_101 }],
      ],
      // Google sizes the inserted row from the row beside it.
      rowHeights: [21, null, 21],
      columnWidths: [100, 100],
      pendingCells: ["A2", "B2"],
    });
    // The rows around the inserted one, of the sheet Google holds, which no A1 range names.
    expect(formatFilterReads).toEqual([[
      { sheetId: 7, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 2 },
      { sheetId: 7, startRowIndex: 1, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 2 },
    ]]);
    // The merges of the sheet the queued changes act on, then its formats, without the merges again.
    expect(providerFetches.filter(url => url.pathname.endsWith(":getByDataFilter"))
      .map(url => url.searchParams.get("fields"))).toEqual(["sheets(properties(sheetId),merges)", FORMAT_AREAS_READ_FIELDS]);
    expect(mergeReads).toEqual([[7]]);
    expect(providerFetches.some(url => url.searchParams.has("ranges"))).toBe(false);
    for (let mask of fieldMasks()) for (let field of VALUE_FIELDS) expect(mask).not.toContain(field);
    expect(queue.observations.map(o => o.title)).toEqual(["Read Google Sheets formatting of Plan!A1:B3"]);
  });

  it("refuses a sheet the queued changes leave no longer there only once the read is authorized", async () => {
    let { queue, session } = newSession([queuedBatch(1, [{ op: "renameSheet", sheetId: 7, title: "Plan" }])]);
    using _session = session;

    await expect(Promise.resolve(session.readFormats("'Q3 Plan'!A1")))
      .rejects.toThrow('The spreadsheet has no sheet named "Q3 Plan" with the queued changes applied.');
    expect(queue.observations.map(o => o.title)).toEqual(["Read Google Sheets formatting"]);
    expect(formatFilterReads).toEqual([]);
  });

  it("reads a spreadsheet opened read-only by A1 range", async () => {
    let queue = new TestApprovalQueue();
    let queueStub: RpcStub<ApprovalQueue> = new RpcStub(queue);
    using session = new RpcStub(new GoogleSpreadsheetReadSessionImpl(
      new GoogleSheetsApi(async () => "access-token"), "sheet-1", queueStub,
      unguardedNativeRead(description => queueStub.authorizeObservation(description), SHEET_FILE),
    ));

    expect((await session.readFormats("B2")).formats).toEqual([[{ fontSize: 101 }]]);
    expect(requested()).toEqual([["/v4/spreadsheets/sheet-1", FORMAT_READ_FIELDS]]);
    expect(formatFilterReads).toEqual([]);
  });
});

const SHEETS_PATTERN = "https://docs.google.com/spreadsheets/d/:spreadsheetId/*";
/** Google's own words for refusing an Office file, which nothing of ours may repeat. */
const OFFICE_REFUSAL =
  "This operation is not supported for this document. The document must not be an Office file.";

/**
 * Stands in for Google while a spreadsheet is created and then described: Sheets opens it or
 * refuses it as it refuses an Office file, and Drive reports `driveMimeType` or fails.
 */
function officeProvider(sheets: "opens" | "refuses", drive: { mimeType: string } | "fails") {
  let driveRequests: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    let request = new Request(input, init);
    let url = new URL(request.url);
    if (url.hostname === "sheets.googleapis.com" && request.method === "POST") {
      return Response.json({ spreadsheetId: "office-sheet" });
    }
    if (url.hostname === "sheets.googleapis.com") {
      if (sheets === "opens") {
        return Response.json({ spreadsheetId: "office-sheet", properties: { title: "Budget" }, sheets: [] });
      }
      return Response.json(
        { error: { code: 400, status: "FAILED_PRECONDITION", message: OFFICE_REFUSAL } }, { status: 400 });
    }
    if (url.hostname === "www.googleapis.com") {
      driveRequests.push(url);
      if (drive === "fails") {
        return Response.json({ error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } }, { status: 403 });
      }
      return Response.json({ id: "office-sheet", name: "Budget.xlsx", mimeType: drive.mimeType });
    }
    throw new Error(`Unexpected provider request: ${url.origin}${url.pathname}`);
  }));
  return driveRequests;
}

/** A spreadsheet binding on the real Sheets gatekeeper, reached as the overseer reaches it. */
async function boundSpreadsheet(facet: string) {
  let hooks = env.TEST_HOOKS.getByName("hooks");
  await hooks.createResource(facet, SHEETS_PATTERN, "Budget");
  await hooks.applyCreation(facet);
  await hooks.adoptCreated(facet);
  return hooks;
}

describe("Google Sheets fonts", () => {
  it("reads a font the cells drawn are set in from Google Fonts by its name alone, with no report of its own", async () => {
    let { queue, session } = newSession();
    using _session = session;

    let { formats } = await session.readDrawing("Sales!A1:B2");
    let font = await session.readFont("Oxygen", 700, false);

    expect(formats).toEqual([{ fontFamily: "Oxygen,sans-serif" }]);
    expect([...await new Response(font).bytes()]).toEqual([...FONT]);
    expect(fontRequests).toEqual(["Oxygen:ital,wght@0,700"]);
    expect(queue.observations.map(({ title }) => title)).toEqual(["Read a Google Sheets drawing of Sales!A1:B2"]);
  });

  it("reads a font named by a drawing Google answers only by A1 range, the grant being one that may only read", async () => {
    let { session } = newSession();
    using _session = session;
    drawingFilterForbidden = true;

    let { formats } = await session.readDrawing("'Q3 Plan'!B2:C2");
    let font = await session.readFont("Oxygen", 400, false);

    expect(formats).toEqual([{ fontFamily: "Oxygen,sans-serif" }]);
    expect([...await new Response(font).bytes()]).toEqual([...FONT]);
    // Asked by grid range, then by A1 range, the sheet's title quoted.
    let reads = providerFetches.filter(url => url.searchParams.get("fields")?.includes("fontFamily"));
    expect(reads.map(url => [url.pathname, url.searchParams.getAll("ranges")])).toEqual([
      ["/v4/spreadsheets/sheet-1:getByDataFilter", []], ["/v4/spreadsheets/sheet-1", ["'Q3 Plan'!B2:C2"]],
    ]);
  });

  it("refuses a font no drawing read names, or that is no font's name, without asking Google Fonts", async () => {
    let { session } = newSession();
    using _session = session;
    let refusals: string[] = [];
    let ask = (family: string, weight: number) =>
      Promise.resolve(session.readFont(family, weight, false)).then(() => {}, (error: Error) => refusals.push(error.message));

    // Before any drawing is read, the session knows of no font.
    await ask("Oxygen", 400);
    await session.readDrawing("Sales!A1:B2");
    await ask("Lobster", 400);
    await ask("Oxygen", 450);

    expect(refusals).toEqual(["Oxygen", "Lobster", "Oxygen"].map(family =>
      expect.stringContaining(`no drawing read names a font "${family}" that Google Fonts could serve at that weight`)));
    expect(fontRequests).toEqual([]);
  });

  it("knows of no font from a drawing it was not let read", async () => {
    let { queue, session } = newSession();
    using _session = session;
    queue.refuses = true;
    let refusal = (call: PromiseLike<unknown>) => Promise.resolve(call).then(() => undefined, (error: Error) => error.message);

    expect(await refusal(session.readDrawing("Sales!A1:B2"))).toContain("Observation refused");
    expect(await refusal(session.readFont("Oxygen", 400, false))).toContain('no drawing read names a font "Oxygen"');
    expect(fontRequests).toEqual([]);
  });
});

describe("Google Sheets describe() of an Office file", () => {
  it("explains a refusal of a file Drive reports as an Office spreadsheet", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let driveRequests = officeProvider("refuses", {
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    let hooks = await boundSpreadsheet("sheets-office");

    let error = await Promise.resolve(hooks.describe("sheets-office")).catch((value: Error) => value);

    expect((error as Error).message).toBe(officeFileError("sheets").message);
    expect((error as Error).message).not.toContain(OFFICE_REFUSAL);
    expect(driveRequests.map(url => url.pathname)).toEqual(["/drive/v3/files/office-sheet"]);
  });

  it("keeps Google's status when Drive cannot say what the file is", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    officeProvider("refuses", "fails");
    let hooks = await boundSpreadsheet("sheets-office-no-drive");

    await expect(Promise.resolve(hooks.describe("sheets-office-no-drive")))
      .rejects.toThrow("Google Sheets get spreadsheet failed [http=400]");
  });

  it("describes a native spreadsheet without asking Drive", async () => {
    let driveRequests = officeProvider("opens", { mimeType: "application/vnd.google-apps.spreadsheet" });
    let hooks = await boundSpreadsheet("sheets-native");

    expect(await hooks.describe("sheets-native")).toMatchObject({ title: "Budget" });
    expect(driveRequests).toEqual([]);
  });
});
