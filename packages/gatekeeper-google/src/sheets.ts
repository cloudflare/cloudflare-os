import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { ActionJournal } from "@gadgets/gatekeeper-kit/actions";
import type {
  ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier, GitCache, PreflightResult,
  ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";
import { checkDriveFilesPreflight } from "./preflight";
import { AccessTokenCache, type AccessTokenRequest } from "./auth-retry";
import {
  boundProps, createFileOnce, isSimulated, UNCREATED_FILE_ID, type SimulatedFileProps,
} from "./creation";
import { DriveApi } from "./drive-api";
import { unguardedNativeRead, type NativeRead } from "./drive-session";
import { requireFileSubresources } from "./file-subresources";
import { verifyGoogleSubresourceAccess, type GoogleVerifierApi } from "./google-verifier-types";
import { jsonLength } from "./json-length";
import { Mutex } from "./mutex";
import { explainUnopenedFile } from "./office-conversion";
import { PREVIEW_FILES } from "./previews/files";
import { checkQueuedSize, QueuedChanges } from "./queued-changes";
import { nativeFileUrl } from "./resources";
import { batchKind, retainedMarkers, SHEETS_ACTIONS, type MarkerEntry } from "./sheets-actions";
import {
  baseDrawing, drawingOf, drawnCells, fontFamiliesOf, mergeAnchors, pendingChangesOf,
} from "./sheets-drawing";
import {
  BlankSpreadsheet, enteredValue, GoogleSheetsApi, parseFormatRange, validateRanges,
  type SheetArea,
  type SpreadsheetMetadata, type SpreadsheetReader,
} from "./sheets-api";
import type { BaseFormats, BaseSizes } from "./sheets-format";
import { isLayoutChange, isRangeChange, prepareChanges } from "./sheets-input";
import { findSheet, parseRange, type EnteredValue, type Rect } from "./sheets-model";
import { chunkedStream } from "./byte-stream";
import { downloadFont, isFontRequest } from "./slides-media";
import {
  checkProtections, consultsMerges, guardAfter, guardCells, guardDigest, guardOf, mergedSheets,
  resolveChanges, sheetLabels,
} from "./sheets-plan";
import type {
  GoogleSpreadsheetReadSession, SpreadsheetFormats, SpreadsheetInfo, SpreadsheetRange,
  SpreadsheetValueMode,
} from "./sheets-read-types";
import {
  basePiecesOf, baseValues, conflictReason, createReplay, enteredContent, gridOf, holdsFormula,
  MAX_REWRITE_WORK, formatPiecesToFetch, overlayRange, rangesToFetch, resolveArea, rewriteWork,
  simulatedFormats,
  simulatedRange, SimulatedTextTooLong, textBudget, UnsimulatedFormula, type BaseCells, type Grid,
  type PlannedChange, type QueuedChange, type SheetBatch, type SheetsAction, type SheetsActions,
  type SimulatedArea,
} from "./sheets-simulation";
import type { GoogleSpreadsheetRenderingReads, SpreadsheetDrawing } from "./sheets-rendering-types";
import type {
  GoogleSpreadsheetSession, SheetChange, SpreadsheetPendingChanges,
} from "./sheets-types";
import {
  SHEETS_RENDERING_TYPES_MODULE_PREFIX, SHEETS_TYPES_MODULE_PREFIX, stripTypeModulePrefix,
} from "./type-bundle";
import SHEETS_READ_TYPES_CODE from "./sheets-read-types.txt";
import SHEETS_RENDERING_TYPES_CODE from "./sheets-rendering-types.txt";
import SHEETS_TYPES_CODE from "./sheets-types.txt";

// A format read's result, or a drawing's, in UTF-16 units of its JSON: Google's own answer to a
// format read is capped at 5 MiB.
const MAX_FORMATS_READ_LENGTH = 5 * 1024 * 1024;
// The markers batches left, each deleted by a later batch once no send of it can still commit.
// Outside the journal's `sheets:action:` prefix and its counter.
const STALE_MARKERS_KEY = "sheets:staleMarkers";

type Env = Cloudflare.Env;

// A random ID for a marker or a sheet a change adds. A developer metadata ID is a positive 32-bit
// integer, 0 asking Google to pick one, and a sheet ID a non-negative one: a random 31-bit number,
// drawn again while it is 0.
function randomId(): number {
  let id = 0;
  while (id === 0) id = crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
  return id;
}


let sheetsTypesCode: string | undefined;

/** The agent declarations for a directly bound spreadsheet. */
export function getGoogleSheetsTypesCode(): string {
  return sheetsTypesCode ??= [
    SHEETS_READ_TYPES_CODE,
    stripTypeModulePrefix(SHEETS_TYPES_CODE, SHEETS_TYPES_MODULE_PREFIX),
  ].join("\n");
}

/** What a spreadsheet binding names: its owner's account and the one spreadsheet. */
export type GoogleSheetsGatekeeperImplProps =
  { userObjectId: string; spreadsheetId: string } | SimulatedFileProps;

/** What a session needs of its gatekeeper to show and queue changes. */
export type SheetsChangeQueue = {
  /**
   * Runs `read` with the changes awaiting a decision, oldest first, while none is being applied
   * or rejected. A change Google commits mid-read would otherwise show twice: once in what Google
   * returns, and again replayed on top. Nor is a claimed change, which cannot be mid-apply here: an
   * activation died applying it, so whether Google has it is unknown.
   */
  snapshot<T>(read: (pending: readonly QueuedChange[]) => Promise<T>): Promise<T>;
  /**
   * Runs `prepare` while no other change is being prepared, then queues the change it returns for
   * approval. A change is checked against the simulation it extends, so two at once could each
   * pass against a state the other invalidates.
   */
  queue<K extends keyof SheetsActions, T>(
    kind: K, prepare: () => Promise<{ payload: SheetsActions[K]; result: T }>,
  ): Promise<T>;
  /** Whether the connected account may edit the spreadsheet, as Drive reports it. */
  editable(): Promise<boolean>;
};

/** The queue of a session nothing can be queued against: its reads see no pending change. */
export const NO_CHANGES: SheetsChangeQueue = {
  snapshot: read => read([]),
  queue: () => Promise.reject(new Error("This Google spreadsheet is open read-only.")),
  editable: () => Promise.resolve(false),
};

/** The queue of a spreadsheet not created yet: it reads as created, but takes no change before. */
const NOT_CREATED: SheetsChangeQueue = {
  ...NO_CHANGES,
  queue: () => Promise.reject(new Error(
    "This Google spreadsheet is not created yet, so no change to it can be queued. Once its " +
    "creation is approved, change it from a new session.")),
};

/** The gatekeeper for one directly bound spreadsheet. */
@validateRpc()
export class GoogleSheetsGatekeeperImpl
    extends DurableObject<Env, GoogleSheetsGatekeeperImplProps>
    implements Gatekeeper<GoogleSpreadsheetSession> {
  #creating = new Mutex();
  #tokens = new AccessTokenCache(opts => {
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.#bound.userObjectId),
    );
    return account.getAccessToken(opts);
  });
  #spreadsheetId = isSimulated(this.ctx.props) ? UNCREATED_FILE_ID : this.ctx.props.spreadsheetId;

  #api = new GoogleSheetsApi((opts?: AccessTokenRequest) => this.#tokens.get(opts));
  #drive = new DriveApi((opts?: AccessTokenRequest) => this.#tokens.get(opts));
  #journal = new ActionJournal<SheetsAction>(this.ctx.storage.kv, { namespace: "sheets" });
  #actions = SHEETS_ACTIONS.bind(this.#journal, {
    api: this.#api,
    spreadsheetId: this.#spreadsheetId,
    applied: id => this.#journal.get(id)?.state === "applied" || this.#journal.wasApplied(id),
    markers: {
      // A bare ID is a marker last sent long ago.
      read: () => (this.ctx.storage.kv.get<(MarkerEntry | number)[]>(STALE_MARKERS_KEY) ?? [])
        .map(entry => typeof entry === "number" ? { id: entry, sentAt: 0 } : entry),
      write: entries => this.ctx.storage.kv.put(STALE_MARKERS_KEY, retainedMarkers(entries, Date.now())),
    },
    now: () => Date.now(),
  });
  #changes = new QueuedChanges<SheetsAction>({
    journal: this.#journal,
    select: action => action,
    outOfOrder: earlier => "Google Sheets changes apply in the order they were queued. Approve or " +
      `reject change ${earlier} first.`,
  });

  /** The account and spreadsheet this binding reaches, which a spreadsheet not yet created has not. */
  get #bound(): { userObjectId: string; spreadsheetId: string } {
    return boundProps(this.ctx.props, "sheets");
  }

  async describe(): Promise<ResourceDescription> {
    let props = this.ctx.props;
    if (isSimulated(props)) {
      let { title } = props.creation;
      return {
        url: nativeFileUrl("sheets"),
        title,
        snippet: `Google Spreadsheet: ${title} (read-only; not created yet)`,
        suggestedBindingName: "GOOGLE_SHEET",
        tsType: "GoogleSpreadsheetSession",
        hasGadgetUi: true,
      };
    }
    let spreadsheet = await this.#api.getSpreadsheet(props.spreadsheetId).catch(async (error: unknown) => {
      throw await explainUnopenedFile(
        "sheets", error, async () => (await this.#drive.getFile(props.spreadsheetId)).mimeType);
    });
    return {
      url: nativeFileUrl("sheets", props.spreadsheetId),
      title: spreadsheet.title,
      snippet: `Google Spreadsheet: ${spreadsheet.title}`,
      suggestedBindingName: "GOOGLE_SHEET",
      tsType: "GoogleSpreadsheetSession",
      hasGadgetUi: true,
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return getGoogleSheetsTypesCode();
  }

  async getGadgetUi(): Promise<UiModule[]> {
    return PREVIEW_FILES.sheets;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<GoogleSpreadsheetSession> {
    let props = this.ctx.props;
    let queue = approvalQueue.dup();
    // Every read reports the spreadsheet, except one not created yet, which holds only what the
    // caller wrote.
    let read = unguardedNativeRead(description => queue.authorizeObservation(description),
      isSimulated(props) ? [] : [{ kind: "spreadsheet", fileId: props.spreadsheetId }]);
    if (isSimulated(props)) {
      return new GoogleSpreadsheetSessionImpl(
        this.#api, UNCREATED_FILE_ID, queue, read, NOT_CREATED, new BlankSpreadsheet(props.creation.title));
    }
    // A spreadsheet binding's scope is the one spreadsheet, so there is nothing to revalidate.
    return new GoogleSpreadsheetSessionImpl(
      this.#api, props.spreadsheetId, queue, read,
      {
        snapshot: read => this.#changes.snapshot(read),
        queue: (kind, prepare) =>
          this.#changes.queue(prepare, payload => this.#actions.submit(queue, kind, payload)),
        editable: () => this.#drive.canEdit(props.spreadsheetId),
      },
    );
  }

  async applyCreation(creator: Fetcher<GatekeeperUserVerifier>, configuration: string | null)
      : Promise<{class: DurableObjectClass<Gatekeeper<any>>, resourceUrl: string}> {
    return this.#creating.run(async () => {
      let { userObjectId, fileId, resourceUrl } = await createFileOnce(
          this.ctx, creator, "sheets", configuration,
          (title, tokens) => new GoogleSheetsApi(tokens).createSpreadsheet(title));
      return {
        class: this.ctx.exports.GoogleSheetsGatekeeperImpl({props: {userObjectId, spreadsheetId: fileId}}),
        resourceUrl,
      };
    });
  }

  applyAction(actionId: number, _cache: RpcStub<GitCache>): Promise<void> {
    return this.#changes.apply(actionId, () => this.#actions.apply(actionId));
  }

  rejectAction(actionId: number): Promise<void | { restart?: boolean }> {
    return this.#changes.reject(actionId, () => this.#actions.reject(actionId));
  }

  revertAction(_action: number): Promise<void> {
    throw new Error("Google Sheets changes cannot be reverted automatically.");
  }

  /**
   * Observer tracking — strategy B (ACL check, single unit). Google applies sharing permissions at
   * spreadsheet granularity, so an observer must be able to open this spreadsheet with their own
   * account. The overseer re-runs this check on every open, catching revoked access.
   *
   * Reads now also report the spreadsheet as a `sheets/spreadsheet/<spreadsheetId>` subresource,
   * which verifyObserverAccess checks; this check stays for the reads made before they did.
   */
  async addObserver(_id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    let verifier = user as unknown as Fetcher<GoogleVerifierApi>;
    if (!(await verifier.hasSpreadsheetAccess(this.#bound.spreadsheetId))) {
      throw new Error(
        "This collaborator does not have access to the bound Google spreadsheet, so they cannot " +
        "observe data this workspace read from it.",
      );
    }
  }

  async removeObserver(_id: string): Promise<void> {}

  /**
   * Checks the spreadsheet subresource every read reports, failing the whole call for any other ID.
   * Each observer's UserAccount answers whether the Sheets API opens the spreadsheet for their own
   * account, reusing recent answers (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    requireFileSubresources(subresources, ["spreadsheet"]);
    return verifyGoogleSubresourceAccess(observers, subresources);
  }

  /** Advisory owner-credential preflight hint for this Google Spreadsheet. */
  async checkRecipientsAccess(
    recipientEmails: readonly string[],
  ): Promise<Record<string, PreflightResult>> {
    let id = this.#spreadsheetId;
    if (!id || id === UNCREATED_FILE_ID) {
      return Object.fromEntries(recipientEmails.map(e => [e, { status: "unknown" as const }]));
    }
    await this.#tokens.get({ reloadStored: true });
    return checkDriveFilesPreflight(
      opts => this.#tokens.get(opts),
      [id],
      recipientEmails,
      `https://docs.google.com/spreadsheets/d/${id}/edit`,
    );
  }
}

/**
 * The sheets of `metadata` whose merges replaying `pending` over it, then finding the sheets `names`
 * name, can consult: each sheet a queued change acts on, and each that a name finds among the rest.
 * A sheet no queued change acts on keeps its title and its order among the others, and the first
 * change of a batch to act on a sheet finds it by the title it has then, so the names of a batch's
 * changes find every sheet it acts on that no queued change does.
 */
function mergesConsulted(
  metadata: SpreadsheetMetadata, pending: readonly QueuedChange[], names: readonly (string | undefined)[],
): Set<number> {
  let consulted = new Set(pending.flatMap(({ action }) => mergedSheets(action.payload.changes)));
  let untouched = metadata.sheets.filter(sheet => !consulted.has(sheet.id));
  for (let name of names) {
    let found = findSheet(untouched, name);
    if (found) consulted.add(found.id);
  }
  return consulted;
}

/**
 * `read`, Google's values for each of `ranges`, showing what queued changes enter in their cells,
 * for a grid whose queued changes leave rows, columns and sheets where they are.
 */
function overlaid(
  read: readonly SpreadsheetRange[], ranges: readonly { sheet?: string; rect: Rect }[], grid: Grid,
  mode: SpreadsheetValueMode | undefined,
): SpreadsheetRange[] {
  return read.map((range, i) => {
    // Google reads a range naming no sheet from the first visible one.
    let sheet = findSheet(grid.sheets, ranges[i].sheet);
    return sheet ? overlayRange(range, sheet.id, ranges[i].rect, grid, mode) : range;
  });
}

/**
 * Whether any of `pending` might move rows, columns or sheets, as only changes to ranges and to how
 * lines are sized and frozen cannot.
 */
function mayMoveCells(pending: readonly QueuedChange[]): boolean {
  return pending.some(({ action }) =>
    action.payload.changes.some(change => !isRangeChange(change) && !isLayoutChange(change)));
}

/**
 * `read`, Google's formats for `rect` of sheet `sheetId` padded to its size, by cell, and the
 * sizes of its lines, by line, of the spreadsheet Google holds.
 */
function formatsOf(
  read: SpreadsheetFormats, sheetId: number, rect: Rect,
): { formats: BaseFormats; sizes: BaseSizes } {
  return {
    formats: (sheet, row, column) => sheet === sheetId
      ? read.formats[row - rect.startRow]?.[column - rect.startColumn] ?? null
      : null,
    sizes: (sheet, axis, index) => sheet !== sheetId ? null
      : axis === "rows" ? read.rowHeights[index - rect.startRow] ?? null
      : read.columnWidths[index - rect.startColumn] ?? null,
  };
}

/**
 * What `simulate` makes of `areas` of `grid`, whose queued changes move rows, columns or sheets,
 * from `entered`, what Google holds in the cells they show. Throws `Error` for more formulas or
 * text than one read may rewrite or build.
 */
function simulated<T>(
  grid: Grid, areas: readonly SimulatedArea[], entered: BaseCells<EnteredValue>, simulate: () => T,
): T {
  if (rewriteWork(grid, areas, entered) > MAX_REWRITE_WORK) {
    throw new Error("These ranges hold too many formulas to read with the queued changes to rows, " +
      "columns and sheets applied. Read fewer cells, or approve or reject the queued changes first.");
  }
  try {
    return simulate();
  } catch (error) {
    if (error instanceof UnsimulatedFormula) {
      throw new Error("These ranges hold a formula that cannot be shown with the queued changes to " +
        "rows, columns and sheets applied. Read other cells, or approve or reject the queued changes " +
        "first.", { cause: error });
    }
    if (!(error instanceof SimulatedTextTooLong)) throw error;
    throw new Error("These ranges hold too much text to read with the queued changes to rows, " +
      "columns and sheets applied. Read fewer cells, or approve or reject the queued changes first.",
      { cause: error });
  }
}

/** A read refused for what it found, which is reported only once the read is authorized. */
class RefusedRead extends Error {
  constructor(readonly refusal: Error) {
    super(refusal.message);
  }
}

/** What `work` returns, whose refusal says what the spreadsheet holds: thrown as a `RefusedRead`. */
function refusable<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new RefusedRead(error as Error);
  }
}

/** What `updateSpreadsheet()` read to queue a batch, or why it cannot queue one. */
type Prepared = {
  title: string;
  editable: boolean;
  conflict?: string;
  refusal?: Error;
  batch?: Omit<SheetBatch, "marker">;
};

/** A directly bound spreadsheet's session, exported for tests. */
@validateRpc()
export class GoogleSpreadsheetSessionImpl extends RpcTarget
    implements GoogleSpreadsheetSession, GoogleSpreadsheetRenderingReads {
  #api: GoogleSheetsApi;
  #reader: SpreadsheetReader;
  #spreadsheetId: string;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #read: NativeRead;
  #changes: SheetsChangeQueue;
  // Replays the queued changes over the grid of each read, as one entity under the spreadsheet's
  // ID. It keeps nothing between reads: each folds every queued change again, on a grid of the
  // fold's own, and leaves the grid it fetched as it was.
  #replay = createReplay();
  /** The font families of the cells drawn so far, as Google holds them. */
  #fonts = new Set<string>();

  /** `reader` makes the reads with nothing queued: for a spreadsheet not created yet, a blank one. */
  constructor(
    api: GoogleSheetsApi,
    spreadsheetId: string,
    approvalQueue: RpcStub<ApprovalQueue>,
    read: NativeRead,
    changes: SheetsChangeQueue,
    reader: SpreadsheetReader = api,
  ) {
    super();
    this.#api = api;
    this.#reader = reader;
    this.#spreadsheetId = spreadsheetId;
    this.#approvalQueue = approvalQueue;
    this.#read = read;
    this.#changes = changes;
  }

  [Symbol.dispose](): void {
    this.#approvalQueue[Symbol.dispose]();
  }

  /**
   * The spreadsheet's metadata, with the merges of the sheets replaying `pending` and then finding
   * the sheets `names` name can consult. With no names, those are the sheets `pending` acts on,
   * known before the metadata, so the two are read together.
   */
  async #metadata(
    pending: readonly QueuedChange[], names: readonly (string | undefined)[] = [],
  ): Promise<SpreadsheetMetadata> {
    if (names.length === 0) {
      // One list, so a sheet an earlier batch adds, which Google does not have yet, is not asked for.
      return this.#api.getMetadataWithMerges(
        this.#spreadsheetId, mergedSheets(pending.flatMap(({ action }) => action.payload.changes)));
    }
    let metadata = await this.#api.getMetadata(this.#spreadsheetId);
    return this.#api.withMerges(this.#spreadsheetId, metadata, mergesConsulted(metadata, pending, names));
  }

  /** A read with queued changes applied, and the first that no longer applies. */
  #replayed(base: Grid, changes: readonly QueuedChange[]): { grid: Grid; conflict?: string } {
    let { entity, stopped } = this.#replay.fold(this.#spreadsheetId, base, changes);
    // The fold of a fetched grid always holds one: no queued change deletes the grid.
    let grid = entity!;
    return stopped ? { grid, conflict: conflictReason(stopped.record, stopped.reason) } : { grid };
  }

  async getSpreadsheet(): Promise<SpreadsheetInfo> {
    return this.#read(
      () => this.#changes.snapshot(async pending => {
        if (pending.length === 0) return this.#reader.getSpreadsheet(this.#spreadsheetId);
        let metadata = await this.#metadata(pending);
        let { grid, conflict } = this.#replayed(gridOf(metadata), pending);
        return {
          id: metadata.id,
          title: metadata.title,
          ...(metadata.locale ? { locale: metadata.locale } : {}),
          ...(metadata.timeZone ? { timeZone: metadata.timeZone } : {}),
          sheets: grid.sheets.map(({ id, title, index, rowCount, columnCount, hidden, frozenRowCount, frozenColumnCount }) => ({
            id, title, index, rowCount, columnCount, ...(hidden ? { hidden } : {}),
            ...(frozenRowCount ? { frozenRowCount } : {}), ...(frozenColumnCount ? { frozenColumnCount } : {}),
          })),
          ...(conflict ? { queuedChangeConflict: conflict } : {}),
        };
      }),
      spreadsheet => ({
        title: "Read Google spreadsheet metadata",
        description:
          `Read metadata for "${spreadsheet.title}", including its ${spreadsheet.sheets.length} ` +
          "worksheet(s).",
      }));
  }

  async readRange(
    range: string,
    options?: { valueMode?: SpreadsheetValueMode },
  ): Promise<SpreadsheetRange> {
    return (await this.#readRanges([range], options))[0];
  }

  async readRanges(
    ranges: string[],
    options?: { valueMode?: SpreadsheetValueMode },
  ): Promise<SpreadsheetRange[]> {
    return this.#readRanges(ranges, options);
  }

  /**
   * `ranges` as Google returns them, showing what queued changes enter in their cells, and, once
   * queued changes move rows, columns or sheets, as those changes leave them.
   */
  async #simulatedRanges(
    ranges: string[], pending: readonly QueuedChange[], mode: SpreadsheetValueMode | undefined,
  ): Promise<SpreadsheetRange[]> {
    if (pending.length === 0) return this.#reader.readRanges(this.#spreadsheetId, ranges, mode);
    // A malformed range is refused before anything is fetched.
    let parsed = ranges.map(range => parseRange(range));
    let shown: SpreadsheetRange[];
    let conflict: string | undefined;
    if (mayMoveCells(pending)) {
      validateRanges(ranges);
      let replay = this.#replayed(gridOf(await this.#metadata(pending)), pending);
      conflict = replay.conflict;
      shown = replay.grid.log.length > 0
        ? await this.#movedRanges(replay.grid, parsed, mode ?? "formatted")
        : overlaid(await this.#api.readRanges(this.#spreadsheetId, ranges, mode), parsed, replay.grid, mode);
    } else {
      let [metadata, read] = await Promise.all([
        this.#metadata(pending), this.#api.readRanges(this.#spreadsheetId, ranges, mode),
      ]);
      let replay = this.#replayed(gridOf(metadata), pending);
      conflict = replay.conflict;
      shown = overlaid(read, parsed, replay.grid, mode);
    }
    return conflict ? shown.map(range => ({ ...range, queuedChangeConflict: conflict })) : shown;
  }

  /**
   * `ranges` of `grid`, whose queued changes move rows, columns or sheets, read from the cells of
   * the spreadsheet Google holds they show: as entered, to tell its formulas from text, and in
   * `mode`, which shows the cells Google fills with nothing entered in them. Those cells are
   * fetched by grid range, since a range's title or bounds may name nothing Google holds.
   */
  async #movedRanges(
    grid: Grid, ranges: readonly { sheet?: string; rect: Rect }[], mode: SpreadsheetValueMode,
  ): Promise<SpreadsheetRange[]> {
    let areas: ReturnType<typeof resolveArea>[];
    let pieces: ReturnType<typeof rangesToFetch>;
    try {
      areas = ranges.map(range => resolveArea(grid, range));
      pieces = rangesToFetch(grid, areas);
    } catch (error) {
      // These name the spreadsheet's sheets and sizes, so they wait for the read's authorization.
      throw new RefusedRead(error as Error);
    }
    let [entered, shown] = await Promise.all([
      this.#api.readEntered(this.#spreadsheetId, pieces),
      this.#api.readAreas(this.#spreadsheetId, pieces, mode),
    ]);
    let base = { entered: baseValues(pieces, entered), shown: baseValues(pieces, shown) };
    let budget = textBudget();
    return simulated(grid, areas, base.entered,
      () => areas.map(area => simulatedRange(grid, area, base, mode, budget)));
  }

  async #readRanges(
    ranges: string[],
    options?: { valueMode?: SpreadsheetValueMode },
  ): Promise<SpreadsheetRange[]> {
    let read = await this.#read(
      () => this.#changes.snapshot(pending => this.#simulatedRanges(ranges, pending, options?.valueMode))
        .catch((error: unknown) => {
          if (error instanceof RefusedRead) return error;
          throw error;
        }),
      result => {
        if (result instanceof RefusedRead) {
          return {
            title: "Read Google Sheets ranges",
            description: `Looked up ${ranges.length} range(s) in the connected spreadsheet with the ` +
              "queued changes applied.",
          };
        }
        let cellCount = result.reduce(
          (total, range) => total + range.values.reduce((sum, row) => sum + row.length, 0),
          0,
        );
        return {
          title: result.length === 1
            ? `Read Google Sheets range ${result[0].range}`
            : `Read ${result.length} Google Sheets ranges`,
          description:
            `Read ${cellCount.toLocaleString()} cell(s) from ${result.length} bounded range(s) ` +
            "in the connected spreadsheet.",
        };
      });
    if (read instanceof RefusedRead) throw read.refusal;
    return read;
  }

  async readFormats(range: string): Promise<SpreadsheetFormats> {
    let read = await this.#read(
      () => this.#changes.snapshot(pending => this.#simulatedFormats(range, pending))
        .catch((error: unknown) => {
          if (error instanceof RefusedRead) return error;
          throw error;
        }),
      result => {
        if (result instanceof RefusedRead) {
          return {
            title: "Read Google Sheets formatting",
            description: "Looked up a range in the connected spreadsheet with the queued changes " +
              "applied.",
          };
        }
        let cellCount = result.formats.reduce((sum, row) => sum + row.length, 0);
        return {
          title: `Read Google Sheets formatting of ${result.range}`,
          description: `Read the formatting of ${cellCount.toLocaleString()} cell(s) in the ` +
            "connected spreadsheet.",
        };
      });
    if (read instanceof RefusedRead) throw read.refusal;
    // Queued formatting is repeated across every cell it covers, so the result can outgrow what
    // Google returned.
    if (jsonLength(read) > MAX_FORMATS_READ_LENGTH) {
      throw new Error("The formatting of this range is too large to read at once. Request fewer cells.");
    }
    return read;
  }

  /**
   * The formatting of `range` as Google holds it, and, once queued changes move rows, columns or
   * sheets, as those changes leave it.
   */
  async #simulatedFormats(
    range: string, pending: readonly QueuedChange[],
  ): Promise<SpreadsheetFormats> {
    if (pending.length === 0) return this.#reader.readFormats(this.#spreadsheetId, range);
    // A malformed range is refused before anything is fetched.
    let parsed = parseFormatRange(range);
    let metadata: SpreadsheetMetadata;
    let read: SpreadsheetFormats | undefined;
    // The merges a read shows are those of the sheet it reads. With no cell moved, the range is
    // read as named, which answers the merges it overlaps: the sheet's own are read only where a
    // queued change consults them, so a sheet of many merges a resize leaves alone is not read.
    if (mayMoveCells(pending)) {
      metadata = await this.#metadata(pending, [parsed.sheet]);
    } else {
      [metadata, read] = await Promise.all([
        this.#metadata(pending), this.#api.readFormats(this.#spreadsheetId, range),
      ]);
    }
    let { grid, conflict } = this.#replayed(gridOf(metadata), pending);
    let area: SimulatedArea;
    let fetched: { pieces: SheetArea[]; linesOnly: boolean };
    try {
      area = resolveArea(grid, parsed);
      fetched = grid.log.length > 0 ? formatPiecesToFetch(grid, area) : { pieces: [], linesOnly: false };
    } catch (error) {
      // These name the spreadsheet's sheets and sizes, so they wait for the read's authorization.
      throw new RefusedRead(error as Error);
    }
    // With no row, column or sheet moved, every cell is where Google holds it, so the range is
    // read as named. Otherwise the cells it shows are read by grid range, since its title or
    // bounds may name nothing Google holds.
    let base = grid.log.length > 0
      ? await this.#api.readFormatAreas(this.#spreadsheetId, fetched.pieces, { linesOnly: fetched.linesOnly })
      : formatsOf(read ?? await this.#api.readFormats(this.#spreadsheetId, range), area.sheetId, parsed.rect);
    let shown = simulatedFormats(grid, area, base.formats, base.sizes);
    if (read && !mergedSheets(pending.flatMap(({ action }) => action.payload.changes)).includes(area.sheetId)) {
      let { merges: _replayed, ...rest } = shown;
      shown = read.merges ? { ...rest, merges: read.merges } : rest;
    }
    return conflict ? { ...shown, queuedChangeConflict: conflict } : shown;
  }

  /** The metadata a listing or a drawing replays `pending` over: with the merges that takes. */
  async #saved(pending: readonly QueuedChange[]): Promise<SpreadsheetMetadata> {
    return pending.length === 0 ? this.#reader.getMetadata(this.#spreadsheetId) : this.#metadata(pending);
  }

  async getPendingChanges(sheet: string): Promise<SpreadsheetPendingChanges> {
    let read = await this.#read(
      () => this.#changes.snapshot(async pending => {
        let metadata = await this.#saved(pending);
        return { title: metadata.title, changes: pendingChangesOf(gridOf(metadata), pending, sheet) };
      }),
      ({ title }) => ({
        title: "Read Google Sheets pending changes",
        description: `Read the sheets of "${title}" as saved and with its pending changes, and where ` +
          "those changes touch one sheet.",
      }));
    // Named only now, as the read is authorized: the answer says which sheets there are.
    if (!read.changes) throw new Error(`The spreadsheet has no sheet named "${sheet}".`);
    return read.changes;
  }

  async getRenderingTypes(): Promise<string> {
    // The same text for every spreadsheet, saying nothing of this one, so no read of it is reported.
    return stripTypeModulePrefix(SHEETS_RENDERING_TYPES_CODE, SHEETS_RENDERING_TYPES_MODULE_PREFIX);
  }

  async readDrawing(range: string, unfrozen?: ("rows" | "columns")[]): Promise<SpreadsheetDrawing> {
    // A malformed range is refused before anything is fetched.
    let parsed = parseRange(range);
    let read = await this.#read(
      () => this.#changes.snapshot(pending => this.#drawing(parsed, pending, unfrozen)).catch((error: unknown) => {
        if (error instanceof RefusedRead) return error;
        throw error;
      }),
      result => result instanceof RefusedRead
        ? {
            title: "Read a Google Sheets drawing",
            description: "Looked up a range in the connected spreadsheet with the queued changes applied.",
          }
        : {
            title: `Read a Google Sheets drawing of ${result.drawing.range}`,
            description: `Read how ${(result.drawing.rows.length * result.drawing.columns.length).toLocaleString()} ` +
              "cell(s) of the connected spreadsheet are drawn.",
          });
    if (read instanceof RefusedRead) throw read.refusal;
    // Text is repeated as saved beside what a queued change enters, so the drawing can outgrow
    // what Google returned.
    if (jsonLength(read.drawing) > MAX_FORMATS_READ_LENGTH) {
      throw new Error("The drawing of this range is too large to read at once. Request fewer cells.");
    }
    // Named only by a drawing that was read: readFont() fetches these without a report of its own.
    for (let family of read.fonts) this.#fonts.add(family);
    return read.drawing;
  }

  /**
   * The window `parsed` names, drawn as Google holds it with the queued changes made, and the
   * font families of its cells: without the frozen lines `unfrozen` names.
   */
  async #drawing(
    parsed: { sheet?: string; rect: Rect }, pending: readonly QueuedChange[], unfrozen?: ("rows" | "columns")[],
  ): Promise<{ drawing: SpreadsheetDrawing; fonts: string[] }> {
    let saved = await this.#saved(pending);
    let { grid, conflict } = this.#replayed(gridOf(saved), pending);
    // A refusal here names the spreadsheet's sheets and sizes.
    let drawn = refusable(() => drawnCells(grid, resolveArea(grid, parsed), pending, unfrozen));
    let rest = await this.#reader.readDrawing(this.#spreadsheetId, drawn.pieces, saved.sheets);
    // A merge shows what its first cell holds, wherever in the sheet that cell is.
    let anchors = mergeAnchors(drawn, rest);
    let starts = basePiecesOf(grid, anchors);
    let rests = starts.length > 0
      ? [rest, await this.#reader.readDrawing(this.#spreadsheetId, starts, saved.sheets)] : [rest];
    let base = baseDrawing(rests, enteredValue);
    // And one here says what the cells hold.
    let drawing = refusable(() => simulated(grid, [...drawn.areas, ...anchors], base.entered,
      () => drawingOf(grid, drawn, base, anchors)));
    return {
      drawing: conflict ? { ...drawing, queuedChangeConflict: conflict } : drawing,
      // Only what is saved: a font a queued change sets is its author's choice.
      fonts: fontFamiliesOf(rests),
    };
  }

  async readFont(family: string, weight: number, italic: boolean): Promise<ReadableStream<Uint8Array>> {
    // A font is public, and says nothing of the spreadsheet but that it names the family, which
    // a drawing reports. Only a family one named is fetched, so nothing else reaches Google Fonts.
    if (!this.#fonts.has(family) || !isFontRequest(family, weight)) {
      throw new Error(`readFont: no drawing read names a font "${family}" that Google Fonts ` +
        "could serve at that weight. Pass the first family of a `fontFamily` readDrawing() returned.");
    }
    return chunkedStream(await downloadFont(family, weight, italic));
  }

  async updateSpreadsheet(changes: SheetChange[]): Promise<void> {
    let prepared = prepareChanges(changes);
    // The queued batch holds every value, so one that cannot be stored is refused before any read.
    checkQueuedSize(prepared);
    return this.#changes.queue(batchKind(prepared), async () => {
      let read = await this.#read(
        () => this.#changes.snapshot(async (pending): Promise<Prepared> => {
          let [found, editable] = await Promise.all([
            this.#api.getMetadata(this.#spreadsheetId), this.#changes.editable(),
          ]);
          if (!editable) return { title: found.title, editable };
          // Only the sheets the queued changes and these act on are checked against their merges.
          let names = prepared.flatMap(change =>
            "sheet" in change && consultsMerges(change) ? [change.sheet] : []);
          let metadata = await this.#api.withMerges(
            this.#spreadsheetId, found, mergesConsulted(found, pending, names));
          let { grid, conflict } = this.#replayed(gridOf(metadata), pending);
          if (conflict) return { title: metadata.title, editable, conflict };
          let planned: PlannedChange[];
          let cells: SheetArea[];
          try {
            planned = resolveChanges(grid, prepared, randomId);
            checkProtections(metadata, grid, planned);
            cells = guardCells(grid, planned);
          } catch (error) {
            // Reported after authorization, since it reveals the spreadsheet's sheets.
            return { title: metadata.title, editable, refusal: error as Error };
          }
          // What the batch overwrites or removes as it is to be when the batch applies: as Google
          // holds it now, with the changes queued before it made.
          let pieces = basePiecesOf(grid, cells);
          let entered = baseValues(pieces, await this.#api.readEntered(this.#spreadsheetId, pieces));
          if (rewriteWork(grid, cells, entered) > MAX_REWRITE_WORK) {
            return {
              title: metadata.title, editable,
              refusal: new Error("These changes overwrite or delete too many formulas that the queued " +
                "changes to rows, columns and sheets rewrite. Change fewer cells, or approve or reject " +
                "the queued changes first."),
            };
          }
          let content: EnteredValue[][][];
          try {
            content = enteredContent(grid, cells, entered);
          } catch (error) {
            if (error instanceof UnsimulatedFormula) {
              return {
                title: metadata.title, editable,
                refusal: new Error("These changes overwrite or delete a formula that cannot be followed " +
                  "through the queued changes to rows, columns and sheets. Approve or reject the queued " +
                  "changes first.", { cause: error }),
              };
            }
            if (!(error instanceof SimulatedTextTooLong)) throw error;
            return {
              title: metadata.title, editable,
              refusal: new Error("These changes overwrite or delete cells holding too much text with the " +
                "queued changes to rows, columns and sheets applied. Change fewer cells, or approve or " +
                "reject the queued changes first.", { cause: error }),
            };
          }
          let sha256 = await guardDigest(grid.sheets, guardOf({ changes: planned, guard: { cells } }), content);
          let formulas = content.some(area => area.some(row => row.some(holdsFormula)));
          let guard = { sha256, after: guardAfter(grid, pending, planned, cells, formulas), cells };
          return {
            title: metadata.title, editable,
            batch: { changes: planned, sheets: sheetLabels(grid, planned), guard },
          };
        }),
        ({ title }) => ({
          title: "Read Google Sheets cells to change them",
          description: `Read the cells ${prepared.length} change(s) write in "${title}" to queue them.`,
        }));
      if (!read.editable) {
        throw new Error(
          `The connected Google account can view "${read.title}" but not edit it, so no change to ` +
          "it can be queued.");
      }
      if (read.conflict) {
        throw new Error(`${read.conflict} No more changes can be queued until it is rejected.`);
      }
      if (read.refusal) throw read.refusal;
      // Minted here, so every attempt to apply the batch carries the same marker.
      let marker = { id: randomId(), token: crypto.randomUUID() };
      return { payload: { ...read.batch!, marker }, result: undefined };
    });
  }
}

/**
 * A spreadsheet opened read-only, as Drive opens one. It holds the read/write session rather than
 * extending it, so its RPC surface has no write method to call: the reads are the same code, run
 * against no queued changes.
 */
@validateRpc()
export class GoogleSpreadsheetReadSessionImpl extends RpcTarget
    implements GoogleSpreadsheetReadSession {
  #session: GoogleSpreadsheetSessionImpl;

  constructor(
    api: GoogleSheetsApi,
    spreadsheetId: string,
    approvalQueue: RpcStub<ApprovalQueue>,
    read: NativeRead,
  ) {
    super();
    this.#session = new GoogleSpreadsheetSessionImpl(
      api, spreadsheetId, approvalQueue, read, NO_CHANGES);
  }

  [Symbol.dispose](): void {
    this.#session[Symbol.dispose]();
  }

  getSpreadsheet(): Promise<SpreadsheetInfo> {
    return this.#session.getSpreadsheet();
  }

  readRange(
    range: string, options?: { valueMode?: SpreadsheetValueMode },
  ): Promise<SpreadsheetRange> {
    return this.#session.readRange(range, options);
  }

  readRanges(
    ranges: string[], options?: { valueMode?: SpreadsheetValueMode },
  ): Promise<SpreadsheetRange[]> {
    return this.#session.readRanges(ranges, options);
  }

  readFormats(range: string): Promise<SpreadsheetFormats> {
    return this.#session.readFormats(range);
  }
}
