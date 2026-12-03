import { createHash } from "node:crypto";
import { ActionJournal, defineActions } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore, type ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type Mock } from "vitest";
import {
  APPROVAL_READ_MAX_MS, DriveApi, DriveApiRequestError, FOLDER_MIME_TYPE, UPLOAD_TOKEN_PROPERTY,
  type DriveContentVersion, type DriveFile, type DriveScopeNode,
} from "../src/drive-api";
import { FILE_READ_IDLE_MS } from "../src/drive-file-read";
import { GOOGLE_DOC_MIME_TYPE, GOOGLE_SHEET_MIME_TYPE, type DriveBindingScope } from "../src/drive-session";
import { SHEET_FORMULAS_UNCHECKED } from "../src/drive-copies";
import {
  captureUpload, DRIVE_UPLOAD_DEFINITIONS, DRIVE_UPLOADS, MAX_UPLOADS_WAITING_BYTES,
  ReadHeldUploads, replacedFile, replacedVersion, UPLOAD_FILE_STORE, uploadBytes, uploadContentType,
  uploadConversion, type DriveUploadAction, type DriveUploadActions, type DriveUploadsHost,
} from "../src/drive-uploads";
import { CREDENTIALS_NOT_ACCEPTED, WRITES_GRANT_MISSING, type WriteAttempt } from "../src/drive-writes";
import { FakeKv } from "./fake-kv";

const MIB = 1024 * 1024;
const ACCOUNT: DriveBindingScope = { kind: "account" };
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const TOTAL = `${UPLOAD_FILE_STORE.allocationPrefix}totalBytes`;

const TOO_LARGE = "An upload holds at most 100 MB.";
const TOO_LARGE_WHOLE =
  "A string or Uint8Array upload holds at most 25 MB. Pass a ReadableStream<Uint8Array> for a " +
  "larger file, up to 100 MB.";
const TOO_MUCH_WAITING =
  "Uploads waiting for approval here already hold close to 1 GB, so this one cannot be kept. " +
  "Upload it once some are decided.";
const STREAM_STALLED =
  "The upload's stream sent nothing for a minute, so nothing was kept or uploaded. Upload it again.";
const NAME_TAKEN =
  "A file of that name is already in that folder. Choose another name, or pass overwrite: true " +
  "to replace that file's content.";
const NAME_AMBIGUOUS =
  "More than one file of that name is in that folder, so overwrite cannot tell which to replace. " +
  "Upload it under another name.";
const NOT_REPLACEABLE =
  "The item of that name in that folder is a folder, a shortcut or a Google file, whose content " +
  "an upload cannot replace. Upload it under another name.";
const CANNOT_EDIT =
  "The connected account cannot change the content of the file of that name in that folder.";
const NO_CHECKSUM =
  "Google Drive reports no content checksum for the file of that name in that folder, so its " +
  "content cannot be replaced here. Upload it under another name.";
const NOT_CONVERTED =
  "Google Drive made a file from this upload but did not confirm that it was converted into the " +
  "type asked for. Check Drive for that file, and remove it if it is not wanted, before uploading " +
  "this again.";
const NO_FOLDER = "That folder is no longer in this connection's scope, so nothing was uploaded.";
const FOLDER_IN_TRASH = "That folder is in the trash, so nothing was uploaded into it.";
const CANNOT_UPLOAD = "The connected account can no longer add files to that folder.";
const NAME_TAKEN_SINCE =
  "A file of that name has since appeared in that folder, so nothing was uploaded. Upload it " +
  "again under another name, or with overwrite: true to replace that file.";
const BYTES_GONE =
  "The uploaded bytes are no longer kept, so nothing was uploaded. Upload the file again.";
const NO_REPLACED_FILE =
  "The file this would replace is no longer in that folder, or no longer in this connection's " +
  "scope, so nothing was replaced.";
const CANNOT_REPLACE = "The connected account can no longer change that file's content.";
const NOT_THE_NAMED_FILE =
  "The file this would replace is no longer the one file of its name in that folder: it was " +
  "renamed, or another file of the name appeared there. Nothing was replaced; upload it again to " +
  "replace the file of that name as it is now.";
const CHANGED_SINCE_QUEUED =
  "That file changed since this was queued, so it was not replaced: approving it would have " +
  "discarded that change from the file's current content. Upload it again to replace the file as " +
  "it is now.";
const PIN_REFUSED =
  "Google Drive refused to keep the file's current version for good, so it was not replaced: " +
  "once replaced, that version could not have been restored. Upload the file under another name " +
  "instead.";
const UNCONFIRMED_UPLOAD =
  "Google Drive did not confirm whether this file was uploaded, and it may have been. Approving " +
  "it again first checks for it, so it is not uploaded twice; rejecting it leaves any file that " +
  "was made.";
const UNCONFIRMED_CONVERTED =
  "Google Drive did not confirm whether this file was uploaded, and it may have been: Google " +
  "Drive can take a while to show a new file. It won't be sent again. Approving it again looks " +
  "for the file once more; rejecting it leaves any file that was made.";
const UNCONFIRMED_REPLACE =
  "Google Drive did not confirm whether the file's content was replaced, and it may have been. " +
  "Approving it again first reads the file's content checksum, so it is not replaced twice.";
const DRIVE_DID_NOT_ANSWER =
  "Google Drive did not answer in time, so nothing was uploaded. Approving it again tries once more.";
const NOT_SENT =
  "Google Drive did not take the upload, and nothing was made or changed by it. Approve it again " +
  "to send it once more.";
const REPLACED_BY_OTHER =
  "That file's current version does not show whether this replacement was made. Check the " +
  "file's version history.";

/** Workerd's `crypto.DigestStream`, which the file store hashes a stream through, made in Node. */
class NodeDigestStream extends WritableStream<ArrayBuffer | ArrayBufferView> {
  readonly digest: Promise<ArrayBuffer>;

  constructor(algorithm: string) {
    let hash = createHash(algorithm.replace("-", "").toLowerCase());
    let done = Promise.withResolvers<ArrayBuffer>();
    super({
      write: chunk => {
        hash.update(ArrayBuffer.isView(chunk)
          ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : new Uint8Array(chunk));
      },
      close: () => { done.resolve(new Uint8Array(hash.digest()).buffer); },
    });
    this.digest = done.promise;
  }
}

beforeAll(() => {
  Object.defineProperty(crypto, "DigestStream", { value: NodeDigestStream, configurable: true });
});
afterAll(() => {
  Reflect.deleteProperty(crypto, "DigestStream");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** FakeKv scanned in key order within a scan's page bounds, as Durable Object storage is. */
class OrderedKv extends FakeKv {
  override list<T>(
    { prefix, startAfter, limit }: { prefix: string; startAfter?: string; limit?: number },
  ): Iterable<[string, T]> {
    let found = [...super.list<T>({ prefix })]
      .filter(([key]) => startAfter === undefined || key > startAfter)
      .toSorted(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return limit === undefined ? found : found.slice(0, limit);
  }
}

/** The store an upload's bytes are kept in, as the Drive facet builds it, over its own storage. */
function uploadFiles(): { store: ActionFileStore; kv: OrderedKv } {
  let kv = new OrderedKv();
  return { store: new ActionFileStore({ kv, transactionSync: run => run() }, UPLOAD_FILE_STORE), kv };
}

/** The keys of the bytes `kv` keeps, the store's running total aside. */
function keptKeys(kv: FakeKv): string[] {
  return [...kv.entries.keys()].filter(key => key !== TOTAL);
}

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** A stream of `count` pieces of `size` zero bytes, and whether it was cancelled. */
function zeros(count: number, size: number) {
  let cancelled = false;
  let stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (count-- > 0) controller.enqueue(new Uint8Array(size));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, cancelled: () => cancelled };
}

function streamOf(...pieces: string[]): ReadableStream<Uint8Array> {
  return new Blob(pieces).stream();
}

describe("keeping an upload's bytes", () => {
  it("keeps a string as UTF-8, bytes as given, and a stream read to its end", async () => {
    let { store } = uploadFiles();

    let text = await captureUpload(store, uploadBytes("héllo"));
    expect(text).toMatchObject({ size: 6, digest: sha256("héllo") });
    expect(new TextDecoder().decode(await store.read(text))).toBe("héllo");

    let given = Uint8Array.of(0, 1, 2, 255);
    let bytes = await captureUpload(store, uploadBytes(given));
    expect(await store.read(bytes)).toEqual(given);

    // Across the store's own chunks, which are a mebibyte each.
    let long = "x".repeat(MIB + 5);
    let streamed = await captureUpload(store, uploadBytes(streamOf(long, "tail")));
    expect(streamed).toMatchObject({ size: MIB + 9, digest: sha256(`${long}tail`) });
    expect(new TextDecoder().decode(await store.read(streamed))).toBe(`${long}tail`);

    expect(await captureUpload(store, uploadBytes(""))).toMatchObject({ size: 0, digest: sha256("") });
  });

  it("refuses a string or bytes over 25 MiB before keeping anything", async () => {
    let { store, kv } = uploadFiles();
    // A string short enough in UTF-16 units can still be too long in UTF-8.
    for (let content of [
      "a".repeat(25 * MIB + 1), "é".repeat(12.5 * MIB + 1), new Uint8Array(25 * MIB + 1),
    ]) {
      await expect((async () => captureUpload(store, uploadBytes(content)))()).rejects
        .toThrow(TOO_LARGE_WHOLE);
    }
    expect([...kv.entries.keys()]).toEqual([]);

    expect(await captureUpload(store, uploadBytes(new Uint8Array(25 * MIB)))).toMatchObject(
      { size: 25 * MIB });
  });

  it("refuses a stream past 100 MiB, keeping none of it and cancelling the rest", async () => {
    let { store, kv } = uploadFiles();
    let { stream, cancelled } = zeros(25 * 4 + 1, MIB);

    await expect(captureUpload(store, uploadBytes(stream))).rejects.toThrow(TOO_LARGE);

    expect(keptKeys(kv)).toEqual([]);
    expect(kv.get(TOTAL)).toBe(0);
    expect(cancelled()).toBe(true);
  });

  it("lets go of a stream that sends nothing for a minute, keeping none of what it sent", async () => {
    vi.useFakeTimers();
    let { store, kv } = uploadFiles();
    let cancelled = false;
    // One whole chunk of the store's, then nothing more.
    let stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(MIB)); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });

    let capturing = expect(captureUpload(store, uploadBytes(stream))).rejects.toThrow(STREAM_STALLED);
    await vi.advanceTimersByTimeAsync(FILE_READ_IDLE_MS - 1);
    expect(kv.get(TOTAL)).toBe(MIB);
    await vi.advanceTimersByTimeAsync(1);
    await capturing;

    expect(keptKeys(kv)).toEqual([]);
    expect(kv.get(TOTAL)).toBe(0);
    expect(cancelled).toBe(true);
  });

  it("refuses a stream that gives something other than bytes, keeping none of what came before", async () => {
    let { store, kv } = uploadFiles();
    let pieces: unknown[] = [new Uint8Array(MIB), undefined, new Uint8Array(1)];
    let stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pieces.length) controller.enqueue(pieces.shift() as Uint8Array);
        else controller.close();
      },
    }, { highWaterMark: 0 });

    await expect(captureUpload(store, uploadBytes(stream))).rejects
      .toThrow("A queued-action file stream must give Uint8Array chunks.");
    expect(keptKeys(kv)).toEqual([]);
    expect(kv.get(TOTAL)).toBe(0);
  });

  it("refuses an upload past what the waiting uploads keep together, keeping none of it", async () => {
    let { store, kv } = uploadFiles();
    kv.put(TOTAL, MAX_UPLOADS_WAITING_BYTES - 4);

    await expect(captureUpload(store, uploadBytes("12345"))).rejects.toThrow(TOO_MUCH_WAITING);
    await expect(captureUpload(store, uploadBytes(streamOf("12345")))).rejects.toThrow(TOO_MUCH_WAITING);
    expect(keptKeys(kv)).toEqual([]);
    expect(kv.get(TOTAL)).toBe(MAX_UPLOADS_WAITING_BYTES - 4);

    expect(await captureUpload(store, uploadBytes("1234"))).toMatchObject({ size: 4 });
  });

  it("keeps bytes deleted while a read opens them until the read ends", async () => {
    let { store, kv } = uploadFiles();
    let held = new ReadHeldUploads(store);
    let file = await captureUpload(store, uploadBytes("kept"));

    let opening = held.readStream(file);
    // An approval or a rejection lets the bytes go before the read has them open.
    held.delete(file);
    let content = await opening;
    expect(keptKeys(kv)).not.toEqual([]);
    expect(await new Response(content).text()).toBe("kept");
    expect(keptKeys(kv)).toEqual([]);
  });

  it("holds no bytes for a read that could not open them", async () => {
    let { store, kv } = uploadFiles();
    let held = new ReadHeldUploads(store);
    let file = await captureUpload(store, uploadBytes("kept"));
    // A chunk past the file's last, which the store refuses to open.
    let last = keptKeys(kv).find(key => key.endsWith(":chunk:0000"))!;
    kv.put(last.replace(/0000$/, "0001"), new Uint8Array(1));

    await expect(held.readStream(file)).rejects.toThrow("incomplete or corrupted");
    held.delete(file);
    expect(keptKeys(kv)).toEqual([]);
  });

  it("holds a stream's bytes from the turn their capture is stored, ahead of a sweep queued then", async () => {
    let kv = new OrderedKv();
    let held = new ReadHeldUploads(new ActionFileStore({ kv, transactionSync: run => run() }, UPLOAD_FILE_STORE));
    let put = kv.put.bind(kv);
    kv.put = (key, value) => {
      put(key, value);
      // A sweep already queued, as the end of an upload's resolution queues one, of every
      // allocation: a stream's is dated from when its capture began, which may be long past.
      if (key.endsWith(":manifest")) queueMicrotask(() => held.pruneUnreferenced(new Set(), Infinity));
    };

    let file = await captureUpload(held, streamOf("kept ", "whole"));

    expect(await new Response(await held.readStream(file)).text()).toBe("kept whole");
  });
});

describe("uploadContentType", () => {
  it("takes the type given, else the name's extension, else the replaced file's, else the content's", () => {
    let stream = streamOf("x");
    expect(uploadContentType("a.png", "x", "image/webp")).toBe("image/webp");
    expect(uploadContentType("Report.PDF", new Uint8Array(), undefined)).toBe("application/pdf");
    expect(uploadContentType("notes.md", "x", undefined, "text/csv")).toBe("text/markdown");
    expect(uploadContentType("notes", "x", undefined, "text/csv")).toBe("text/csv");
    expect(uploadContentType("notes.constructor", "x", undefined, "text/csv")).toBe("text/csv");
    expect(uploadContentType("notes", "x", undefined)).toBe("text/plain");
    expect(uploadContentType("notes", new Uint8Array(), undefined)).toBe("application/octet-stream");
    expect(uploadContentType("notes.tar", stream, undefined)).toBe("application/octet-stream");
    expect(uploadContentType("plan.docx", "x", undefined)).toBe(DOCX);
  });

  it("refuses a type that is not one, and Google's own types", () => {
    let bare = "mimeType must be a bare type/subtype such as text/plain, with no parameters such as " +
      ";charset=UTF-8.";
    expect(() => uploadContentType("a", "x", "not a type")).toThrow(bare);
    // As a fetched response's Content-Type gives it, which callers pass up to its `;`.
    expect(() => uploadContentType("a", "x", "text/plain;charset=UTF-8")).toThrow(bare);
    expect(uploadContentType("a", "x", "text/plain")).toBe("text/plain");
    expect(() => uploadContentType("a", "x", "Application/Vnd.Google-Apps.Document")).toThrow(
      "mimeType names a Google file type, which an upload cannot be. Upload an Office file with " +
      "convertTo to make a Google file.");
  });
});

describe("uploadConversion", () => {
  it("converts an Office file into its Google type, named without its extension", () => {
    expect(uploadConversion("Plan.docx", DOCX, "document"))
      .toEqual({ mimeType: GOOGLE_DOC_MIME_TYPE, name: "Plan" });
  });

  // Drive imports CSV and TSV into Sheets, as it does Excel files.
  it("converts a CSV or TSV file into a Google Sheet, named without its extension", () => {
    let csv = uploadContentType("sales.csv", "region,total\nWest,42", undefined);
    expect(uploadConversion("sales.csv", csv, "spreadsheet"))
      .toEqual({ mimeType: GOOGLE_SHEET_MIME_TYPE, name: "sales" });
    expect(uploadConversion("Sales.TSV", "text/tab-separated-values", "spreadsheet"))
      .toEqual({ mimeType: GOOGLE_SHEET_MIME_TYPE, name: "Sales" });
    expect(uploadConversion("export", "text/csv", "spreadsheet"))
      .toEqual({ mimeType: GOOGLE_SHEET_MIME_TYPE, name: "export" });
  });

  it("refuses a type that does not convert into the one asked for", () => {
    expect(() => uploadConversion("sales.csv", "text/csv", "document"))
      .toThrow("Only a .docx, .doc, .odt or .rtf file converts to a Google Doc.");
    expect(() => uploadConversion("photo.png", "image/png", "spreadsheet"))
      .toThrow("Only an .xlsx, .xls, .xlsm, .ods, .csv or .tsv file converts to a Google Sheet.");
  });
});

describe("what overwrite replaces", () => {
  let named = (id: string, mimeType = "text/plain"): DriveFile => ({ id, name: "a.txt", mimeType });

  it("replaces the one ordinary file of the name, and refuses any other", () => {
    expect(replacedFile([], false)).toBeUndefined();
    expect(replacedFile([], true)).toBeUndefined();
    expect(replacedFile([named("F")], true)).toEqual(named("F"));
    expect(() => replacedFile([named("F")], false)).toThrow(NAME_TAKEN);
    expect(() => replacedFile([named("F")], undefined)).toThrow(NAME_TAKEN);
    expect(() => replacedFile([named("F"), named("G")], true)).toThrow(NAME_AMBIGUOUS);
    for (let mimeType of [FOLDER_MIME_TYPE, GOOGLE_DOC_MIME_TYPE, "application/vnd.google-apps.shortcut"]) {
      expect(() => replacedFile([named("F", mimeType)], true), mimeType).toThrow(NOT_REPLACEABLE);
    }
  });

  it("refuses a converted upload of a name already there, offering no overwrite", () => {
    expect(replacedFile([], undefined, "report")).toBeUndefined();
    expect(() => replacedFile([named("F")], undefined, "report")).toThrow(new Error(
      'A file named "report", as this converted upload would be, is already in that folder. ' +
      "Choose another name: a conversion makes a new Google file, and cannot replace one."));
  });

  it("records the version replaced, refused without a checksum to tell it by or leave to change its content", () => {
    let version: DriveContentVersion = {
      id: "F", headRevisionId: "rev-1", sha256Checksum: sha256("old"), size: "3",
      modifiedTime: "2026-05-01T10:00:00.000Z", canModifyContent: true,
    };
    expect(replacedVersion(version)).toEqual({
      headRevisionId: "rev-1", sha256Checksum: sha256("old"), size: 3,
      modifiedTime: "2026-05-01T10:00:00.000Z",
    });
    // An editor of a file whose content is locked may change all of it but its content.
    expect(() => replacedVersion({ ...version, canModifyContent: false })).toThrow(CANNOT_EDIT);
    let { canModifyContent: _modify, ...unsaid } = version;
    expect(() => replacedVersion(unsaid)).toThrow(CANNOT_EDIT);
    let { sha256Checksum: _checksum, ...native } = version;
    expect(() => replacedVersion(native)).toThrow(NO_CHECKSUM);
    let { headRevisionId: _revision, ...unrevised } = version;
    expect(() => replacedVersion(unrevised)).toThrow(NO_CHECKSUM);
  });
});

const UPLOAD_ACTIONS = defineActions<DriveUploadsHost, DriveUploadActions>(
  DRIVE_UPLOAD_DEFINITIONS, { fence: "none", vendorId: "google" });

const unexpected = async (): Promise<never> => {
  throw new Error("Unexpected call");
};

/** Drive's answer to a send whose outcome it leaves open. */
const unconfirmed = () => new DriveApiRequestError(503, "backendError");

/** Drive's refusal of a request it is too busy to take. */
const rateLimited = () =>
  Response.json({ error: { errors: [{ reason: "rateLimitExceeded" }] } }, { status: 403 });

/** A live folder the account can add to, as a scope proof reads it. */
function folder(id: string, parent: string): DriveScopeNode {
  return {
    id, mimeType: FOLDER_MIME_TYPE, parents: [parent], trashed: false, canListChildren: true,
    canAddChildren: true,
  };
}

/**
 * A real DriveApi over a Drive that answers its requests with `answers`, in turn, then takes each
 * request and never answers it until it is aborted; how many requests it took; and the approval's
 * read deadline, held until `pass()`.
 */
function stallingDrive(...answers: Response[]) {
  let asked = { count: 0 };
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    asked.count++;
    let answer = answers.shift();
    if (answer) return Promise.resolve(answer);
    let { promise, reject } = Promise.withResolvers<never>();
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    return promise;
  });
  let deadline = new AbortController();
  return {
    drive: new DriveApi(async () => "tok"), asked,
    timeout: vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal),
    pass: () => deadline.abort(new DOMException("The operation timed out.", "TimeoutError")),
  };
}

const SESSION = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=S";

/**
 * Has `api` upload through Drive's own client over a fetch that answers each request with
 * `answer`, given its method and `Content-Range`. Returns the requests, each as its method and
 * range.
 */
function throughDrive(
  api: { upload: Mock<DriveApi["upload"]> },
  answer: (method: string, range: string | null) => Response,
): string[] {
  let requests: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    let method = init.method ?? "GET";
    let range = new Headers(init.headers).get("Content-Range");
    requests.push(range === null ? method : `${method} ${range}`);
    return answer(method, range);
  });
  let drive = new DriveApi(async () => "tok");
  api.upload.mockImplementation((...args) => drive.upload(...args));
  return requests;
}

/**
 * Drive's answers to an upload session, which holds each chunk sent before the last, and makes
 * file `made`: a Google Doc, as the converted uploads sent through it ask for.
 */
function session(made: string) {
  return (method: string, range: string | null): Response => {
    if (method === "POST" || method === "PATCH") return new Response(null, { headers: { Location: SESSION } });
    if (method === "DELETE" || !range) return new Response(null);
    let [, last, total] = /^bytes \d+-(\d+)\/(\d+|\*)$/.exec(range) ?? [];
    return total === "*"
      ? new Response(null, { status: 308, headers: { Range: `bytes=0-${last}` } })
      : Response.json({ id: made, mimeType: GOOGLE_DOC_MIME_TYPE });
  };
}

/**
 * The upload set over an in-memory journal and a real file store, with a host whose Drive holds
 * folder `B` and, in it, file `R`, named `report.txt`, at revision `rev-1` holding `old`, which an
 * upload replaces.
 */
function harness(scope: DriveBindingScope = ACCOUNT) {
  let { store } = uploadFiles();
  let nodes: Record<string, DriveScopeNode | undefined> = {
    B: folder("B", "A"),
    R: {
      id: "R", name: "report.txt", mimeType: "text/plain", parents: ["B"], trashed: false,
      canEdit: true, canModifyContent: true,
    },
  };
  let version: DriveContentVersion = {
    id: "R", headRevisionId: "rev-1", sha256Checksum: sha256("old"), size: "3", canModifyContent: true,
  };
  let attempts = new Map<number, WriteAttempt>();
  let made = new Map<number, string>();
  /** What each upload sent: its bytes, type and target. */
  let uploaded: { content: string; contentType: string; target: unknown }[] = [];
  let described: ActionDescription | undefined;
  let nextFile = 1;
  let writeRefusal: string | undefined;
  /**
   * What Drive does with an upload: a new file, made once per ID, or new content for a file, once
   * the check before the request that makes it has passed.
   */
  let upload: DriveApi["upload"] = async (content, contentType, target, beforeCommit) => {
    let text = await new Response(content).text();
    await beforeCommit?.();
    uploaded.push({ content: text, contentType, target });
    if ("replace" in target) {
      version = { ...version, headRevisionId: `rev-${++nextFile}`, sha256Checksum: sha256(text) };
      return { id: target.replace, mimeType: contentType };
    }
    let id = target.create.id ?? `N${nextFile++}`;
    if (nodes[id]) return undefined;
    nodes[id] = { id, mimeType: target.create.mimeType ?? contentType, parents: target.create.parents };
    return { id, mimeType: nodes[id].mimeType };
  };
  let api = {
    getScopeNodes: vi.fn<DriveApi["getScopeNodes"]>(async ids =>
      ids.map(id => nodes[id] && structuredClone(nodes[id]))),
    getComment: vi.fn<DriveApi["getComment"]>(unexpected),
    listComments: vi.fn<DriveApi["listComments"]>(unexpected),
    listReplies: vi.fn<DriveApi["listReplies"]>(unexpected),
    createComment: vi.fn<DriveApi["createComment"]>(unexpected),
    createReply: vi.fn<DriveApi["createReply"]>(unexpected),
    listPermissions: vi.fn<DriveApi["listPermissions"]>(unexpected),
    createPermission: vi.fn<DriveApi["createPermission"]>(unexpected),
    updatePermission: vi.fn<DriveApi["updatePermission"]>(unexpected),
    deletePermission: vi.fn<DriveApi["deletePermission"]>(unexpected),
    swapParent: vi.fn<DriveApi["swapParent"]>(unexpected),
    renameFile: vi.fn<DriveApi["renameFile"]>(unexpected),
    findByToken: vi.fn<DriveApi["findByToken"]>(async () => undefined),
    findNamed: vi.fn<DriveApi["findNamed"]>(async (folderId, name) => Object.values(nodes)
      .filter(node => node?.name === name && node.parents?.includes(folderId))
      .map(node => ({ id: node!.id, name, mimeType: node!.mimeType }))),
    getContentVersion: vi.fn<DriveApi["getContentVersion"]>(async () => ({ ...version })),
    keepRevision: vi.fn<DriveApi["keepRevision"]>(async () => {}),
    upload: vi.fn<DriveApi["upload"]>(upload),
  };
  let host: DriveUploadsHost = {
    api,
    docs: {
      getDocumentWithSuggestions: unexpected, getRevisionId: unexpected, insertComment: unexpected,
      suggest: unexpected, replyToSuggestion: unexpected,
    },
    scope: () => scope,
    writeRefusal: async () => writeRefusal,
    attempts: {
      get: id => attempts.get(id),
      put: (id, attempt) => { attempts.set(id, attempt); },
      delete: id => { attempts.delete(id); },
    },
    madeFiles: { put: (id, fileId) => { made.set(id, fileId); } },
    uploads: { readStream: file => store.readStream(file) },
  };
  let journal = new ActionJournal<DriveUploadAction>(new FakeKv(), { namespace: "drive" });
  let actions = UPLOAD_ACTIONS.bind(journal, host);
  let queue = {
    submitAction: async (_id: number, description: ActionDescription) => { described = description; },
  };
  let submit = <K extends keyof DriveUploadActions>(kind: K, payload: DriveUploadActions[K]) =>
    actions.submit(queue, kind, payload);
  /** What every upload of `content`, kept in the store, carries into folder `B`. */
  let base = async (content: string) => ({
    name: "notes.txt", contentType: "text/plain", file: await store.capture(new TextEncoder().encode(content)),
    toFolderId: "B", toName: "Archive", queuedAt: "2026-05-01T10:00:00.000Z",
  });
  return {
    api, journal, actions, attempts, made, nodes, store, uploaded, submit, upload,
    /** Has the binding refuse changes from now on, as one whose writes grant was withdrawn does. */
    refuseWrites(refusal: string): void {
      writeRefusal = refusal;
    },
    /** Points the file Drive holds as `R` at another version. */
    change(changes: Partial<DriveContentVersion>): void {
      version = { ...version, ...changes };
    },
    newFile: async (content: string): Promise<DriveUploadActions["uploadFile"]> =>
      ({ ...await base(content), fileId: "U" }),
    converted: async (content: string): Promise<DriveUploadActions["uploadConverted"]> =>
      ({ ...await base(content), name: "plan", contentType: DOCX, token: "t0k3n", convertTo: "document" }),
    replacement: async (content: string): Promise<DriveUploadActions["replaceFile"]> => ({
      ...await base(content), name: "report.txt", fileId: "R",
      replaced: { headRevisionId: "rev-1", sha256Checksum: sha256("old"), size: 3 },
    }),
    async card<K extends keyof DriveUploadActions>(
      kind: K, payload: DriveUploadActions[K],
    ): Promise<ActionDescription> {
      await submit(kind, payload);
      if (!described) throw new Error("nothing was described");
      return described;
    },
    /** Applies an action, answering `null` when it applied and the failure's message otherwise. */
    apply: (id: number): Promise<string | null> =>
      actions.apply(id).then(() => null, (error: Error) => error.message),
    /** Makes the next upload do what Drive does with it, then answer `error`. */
    uploadThenAnswer(error: Error): void {
      api.upload.mockImplementationOnce(async (...args) => {
        await upload(...args);
        throw error;
      });
    },
    /** Makes the next upload send its last chunk, which Drive does not make, then answer `error`. */
    lastChunkLost(error: Error): void {
      api.upload.mockImplementationOnce(async (content, _contentType, _target, beforeCommit) => {
        await new Response(content).text();
        await beforeCommit?.();
        throw error;
      });
    },
  };
}

describe("Drive upload verdicts and approval cards", () => {
  it("lets uploads go on rules, as posts into the bound folder, and never a replacement", async () => {
    let plain = harness();
    let card = await plain.card("uploadFile", await plain.newFile("hello"));
    expect(card).toMatchObject({
      title: "Upload a file to Google Drive", actionKind: DRIVE_UPLOADS, autoApprovable: true,
      implementsRevert: false,
    });
    // Shown under its reserved ID while it waits, so the call does not wait for its decision.
    expect(card.awaitDecision).toBeUndefined();
    expect(plain.actions.autoApprovableKinds()).toEqual([DRIVE_UPLOADS]);

    let converting = harness();
    expect(await converting.card("uploadConverted", await converting.converted("docx"))).toMatchObject({
      actionKind: DRIVE_UPLOADS, autoApprovable: true, awaitDecision: true,
    });
    // Rule 4: Google runs the formulas a Sheet import holds, which nothing checks.
    let sheeting = harness();
    let sheet = await sheeting.card("uploadConvertedSheet", {
      ...await sheeting.converted("a,b"), contentType: "text/csv", convertTo: "spreadsheet",
    });
    expect(sheet).toMatchObject({ actionKind: DRIVE_UPLOADS, autoApprovable: false, awaitDecision: true });
    expect(sheet.description.split("\n\n")).toContain(SHEET_FORMULAS_UNCHECKED);
    // Rule 1: it replaces what the file holds.
    let replacing = harness();
    let replace = await replacing.card("replaceFile", await replacing.replacement("new"));
    expect(replace).toMatchObject({
      title: "Replace a Google Drive file's content", actionKind: DRIVE_UPLOADS, autoApprovable: false,
      awaitDecision: true,
    });
    expect(replace.description).toContain("Its current version stays in its version history");
  });

  it("shows the bytes as the file they make, which the card cannot hold whole", async () => {
    let { card, newFile } = harness();
    let shown = await card("uploadFile", await newFile("hello"));
    expect(shown.fields).toEqual([
      { label: "Name", kind: "inline", value: "notes.txt" },
      { label: "To folder", kind: "inline", value: "B" },
      { label: "To folder name", kind: "inline", value: "Archive" },
      { label: "Type", kind: "inline", value: "text/plain" },
      { label: "Size", kind: "inline", value: "5 bytes" },
      {
        label: "File", kind: "file", name: "notes.txt", mediaType: "text/plain", size: 5,
        sha256: sha256("hello"), origin: "agent",
      },
    ]);
    expect(shown.descriptionIsComplete).toBeUndefined();
  });
});

describe("Drive upload sends", () => {
  it("uploads the kept bytes once, under the ID reserved for the file", async () => {
    let { api, journal, uploaded, nodes, submit, apply, newFile } = harness();
    let id = await submit("uploadFile", await newFile("hello"));
    expect(await apply(id)).toBeNull();
    expect(uploaded).toEqual([{
      content: "hello", contentType: "text/plain",
      target: { create: { id: "U", name: "notes.txt", parents: ["B"] } },
    }]);
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(nodes.U?.parents).toEqual(["B"]);
    expect(journal.get(id)).toBeUndefined();
  });

  it("looks for a file of the name in the folder's own drive at approval", async () => {
    let { api, nodes, submit, apply, newFile } = harness();
    nodes.B = { ...folder("B", "A"), driveId: "D" };
    expect(await apply(await submit("uploadFile", await newFile("hello")))).toBeNull();
    expect(api.findNamed).toHaveBeenCalledWith(
      "B", "notes.txt", { kind: "drive", driveId: "D" }, expect.any(AbortSignal));
  });

  it("finds the file an unanswered upload made under its ID, and never uploads it again", async () => {
    let { api, attempts, journal, submit, apply, newFile, uploadThenAnswer } = harness();
    uploadThenAnswer(unconfirmed());
    let id = await submit("uploadFile", await newFile("hello"));
    expect(await apply(id)).toBe(UNCONFIRMED_UPLOAD);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(true);
    expect(await apply(id)).toBeNull();
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(api.getScopeNodes).toHaveBeenLastCalledWith(["U", "B"], { signal: expect.any(AbortSignal) });
  });

  it("uploads again under the same ID when none was made, and counts the ID refused as used as made", async () => {
    let lost = harness();
    lost.lastChunkLost(unconfirmed());
    let id = await lost.submit("uploadFile", await lost.newFile("hello"));
    expect(await lost.apply(id)).toBe(UNCONFIRMED_UPLOAD);
    expect(await lost.apply(id)).toBeNull();
    expect(lost.uploaded.map(({ content }) => content)).toEqual(["hello"]);
    expect(lost.api.upload.mock.calls[1]?.[2]).toMatchObject({ create: { id: "U" } });

    let used = harness();
    used.api.upload.mockResolvedValueOnce(undefined);
    expect(await used.apply(await used.submit("uploadFile", await used.newFile("hello")))).toBeNull();
    expect(used.api.upload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["hidden", undefined],
    ["seen without its contents", { ...folder("B", "A"), canListChildren: false }],
  ])("keeps an unanswered upload unconfirmed, sending nothing, while its folder is %s", async (_, seen) => {
    let { api, attempts, journal, nodes, submit, apply, newFile, lastChunkLost } = harness();
    lastChunkLost(unconfirmed());
    let id = await submit("uploadFile", await newFile("hello"));
    expect(await apply(id)).toBe(UNCONFIRMED_UPLOAD);
    // The file may be there out of the account's sight, so its look proves nothing.
    nodes.B = seen;
    expect(await apply(id)).toBe(UNCONFIRMED_UPLOAD);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
  });

  it("keeps an unanswered upload unconfirmed, sending nothing, when Drive does not answer its look in time", async () => {
    let { api, attempts, journal, submit, apply, newFile, lastChunkLost } = harness();
    lastChunkLost(unconfirmed());
    let id = await submit("uploadFile", await newFile("hello"));
    expect(await apply(id)).toBe(UNCONFIRMED_UPLOAD);
    let { drive, asked, timeout, pass } = stallingDrive();
    api.getScopeNodes.mockImplementation((...args) => drive.getScopeNodes(...args));

    let outcome: string | null | undefined;
    void apply(id).then(message => { outcome = message; });
    await vi.waitFor(() => expect(asked.count).toBe(1));
    expect(timeout.mock.calls).toEqual([[APPROVAL_READ_MAX_MS]]);
    pass();
    // A look that proves nothing keeps the marker, so the next approval looks again.
    await vi.waitFor(() => expect(outcome).toBe(UNCONFIRMED_UPLOAD));
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
  });

  it("refuses at approval an upload that can no longer be made, uploading nothing", async () => {
    /** What a case may change between the queueing and the approval. */
    type Since = {
      nodes: Record<string, DriveScopeNode | undefined>; store: ActionFileStore;
      file: ActionFileReference; findNamed: Mock<DriveApi["findNamed"]>;
    };
    let cases: [string, (since: Since) => void, string][] = [
      ["a file of that name since", ({ findNamed }) => {
        findNamed.mockResolvedValue([{ id: "X", name: "notes.txt", mimeType: "text/plain" }]);
      }, NAME_TAKEN_SINCE],
      ["bytes gone", ({ store, file }) => { store.delete(file); }, BYTES_GONE],
      ["folder in the trash", ({ nodes }) => { nodes.B = { ...folder("B", "A"), trashed: true }; },
        FOLDER_IN_TRASH],
      ["folder closed", ({ nodes }) => { nodes.B = { ...folder("B", "A"), canAddChildren: false }; },
        CANNOT_UPLOAD],
      ["folder gone", ({ nodes }) => { nodes.B = undefined; }, NO_FOLDER],
    ];
    for (let [what, change, message] of cases) {
      let { api, journal, nodes, store, submit, apply, newFile } = harness();
      let payload = await newFile("hello");
      let id = await submit("uploadFile", payload);
      change({ nodes, store, file: payload.file, findNamed: api.findNamed });
      expect(await apply(id), what).toBe(message);
      expect(journal.get(id)?.state, what).toBe("failed");
      expect(api.upload, what).not.toHaveBeenCalled();
    }
  });

  // An approval's failure is logged, so it names no file.
  it("refuses at approval a converted upload whose name a file has taken since, naming no file or overwrite", async () => {
    let { api, journal, submit, apply, converted } = harness();
    let id = await submit("uploadConverted", await converted("docx"));
    api.findNamed.mockResolvedValue([{ id: "X", name: "plan", mimeType: GOOGLE_DOC_MIME_TYPE }]);
    expect(await apply(id)).toBe(
      "A file of the name this converted upload would have has since appeared in that folder, so " +
      "nothing was uploaded. Upload it again under another name: a conversion makes a new Google " +
      "file, and cannot replace one.");
    expect(journal.get(id)?.state).toBe("failed");
    expect(api.upload).not.toHaveBeenCalled();
  });

  // An approval holds the binding's decisions until it settles, so none of its reads waits on
  // Drive for longer than its deadline.
  it.each([
    ["the second page of its name search", "uploadFile"],
    ["the version read of the file it replaces", "replaceFile"],
  ] as const)("leaves an upload pending, unmarked and unsent when Drive does not answer %s in time", async (_, kind) => {
    let { api, attempts, journal, submit, apply, newFile, replacement } = harness();
    let id = kind === "uploadFile"
      ? await submit(kind, await newFile("hello"))
      : await submit(kind, await replacement("new"));
    let { drive, asked, timeout, pass } = kind === "uploadFile"
      // Drive answers the search's first page, and never its second.
      ? stallingDrive(Response.json({ files: [], nextPageToken: "p2" }))
      : stallingDrive();
    if (kind === "uploadFile") api.findNamed.mockImplementation((...args) => drive.findNamed(...args));
    api.getContentVersion.mockImplementation((...args) => drive.getContentVersion(...args));

    let outcome: string | null | undefined;
    void apply(id).then(message => { outcome = message; });
    await vi.waitFor(() => expect(asked.count).toBe(kind === "uploadFile" ? 2 : 1));
    // A deadline for each read: the folder's proof, the name search, then a replacement's version
    // read.
    expect(timeout.mock.calls).toEqual(
      Array.from({ length: kind === "uploadFile" ? 2 : 3 }, () => [APPROVAL_READ_MAX_MS]));
    pass();
    await vi.waitFor(() => expect(outcome).toBe(DRIVE_DID_NOT_ANSWER));
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("leaves an upload pending, unmarked and unsent when Drive does not answer its folder's proof in time", async () => {
    let { api, attempts, journal, submit, apply, newFile } = harness();
    let id = await submit("uploadFile", await newFile("hello"));
    let { drive, asked, timeout, pass } = stallingDrive();
    api.getScopeNodes.mockImplementation((...args) => drive.getScopeNodes(...args));

    let outcome: string | null | undefined;
    void apply(id).then(message => { outcome = message; });
    await vi.waitFor(() => expect(asked.count).toBe(1));
    expect(timeout.mock.calls).toEqual([[APPROVAL_READ_MAX_MS]]);
    pass();
    await vi.waitFor(() => expect(outcome).toBe(DRIVE_DID_NOT_ANSWER));
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);
    expect(api.upload).not.toHaveBeenCalled();
  });
});

describe("Drive converted upload sends", () => {
  it("uploads with its token and no ID, and records the file Drive made", async () => {
    let { api, made, nodes, submit, apply, converted } = harness();
    let id = await submit("uploadConverted", await converted("docx bytes"));
    expect(await apply(id)).toBeNull();
    expect(api.upload).toHaveBeenCalledWith(expect.any(ReadableStream), DOCX, {
      create: {
        name: "plan", parents: ["B"], mimeType: GOOGLE_DOC_MIME_TYPE,
        appProperties: { [UPLOAD_TOKEN_PROPERTY]: "t0k3n" },
      },
    }, expect.any(Function), expect.any(Function));
    expect(made.get(id)).toBe("N1");
    expect(nodes.N1?.mimeType).toBe(GOOGLE_DOC_MIME_TYPE);
  });

  it("finds a converted upload by its token, and never sends one twice", async () => {
    let found = harness();
    found.uploadThenAnswer(unconfirmed());
    let id = await found.submit("uploadConverted", await found.converted("docx"));
    expect(await found.apply(id)).toBe(UNCONFIRMED_CONVERTED);
    found.api.findByToken.mockResolvedValue({ id: "N1", mimeType: GOOGLE_DOC_MIME_TYPE });
    expect(await found.apply(id)).toBeNull();
    expect(found.api.findByToken).toHaveBeenCalledWith(
      UPLOAD_TOKEN_PROPERTY, "t0k3n", { kind: "user" }, expect.any(AbortSignal));
    expect(found.api.upload).toHaveBeenCalledTimes(1);
    expect(found.made.get(id)).toBe("N1");

    // Drive's search lags, so a look that finds nothing proves nothing.
    let lost = harness();
    lost.lastChunkLost(unconfirmed());
    let again = await lost.submit("uploadConverted", await lost.converted("docx"));
    expect(await lost.apply(again)).toBe(UNCONFIRMED_CONVERTED);
    expect(await lost.apply(again)).toBe(UNCONFIRMED_CONVERTED);
    expect(lost.api.upload).toHaveBeenCalledTimes(1);
    expect(lost.journal.get(again)?.state).toBe("pending");
    expect(lost.made.size).toBe(0);
  });

  it.each([
    ["another type", { mimeType: DOCX }],
    ["no type", {}],
  ] as const)("fails a converted upload Google Drive answers with %s, recording nothing", async (_, type) => {
    let sent = harness();
    sent.api.upload.mockImplementationOnce(async (...args) =>
      ({ id: (await sent.upload(...args))!.id, ...type }));
    let id = await sent.submit("uploadConverted", await sent.converted("docx"));
    expect(await sent.apply(id)).toBe(NOT_CONVERTED);
    expect(sent.journal.get(id)).toMatchObject({ state: "failed", outcome: "unknown" });
    expect(sent.made.size).toBe(0);
    // Its marker stays, as any unknown outcome's does, until the user rejects it.
    expect(sent.attempts.has(id)).toBe(true);

    // The same when a look finds it after a lost answer, which is never sent again.
    let found = harness();
    found.uploadThenAnswer(unconfirmed());
    let again = await found.submit("uploadConverted", await found.converted("docx"));
    expect(await found.apply(again)).toBe(UNCONFIRMED_CONVERTED);
    found.api.findByToken.mockResolvedValue({ id: "N1", ...type });
    expect(await found.apply(again)).toBe(NOT_CONVERTED);
    expect(found.journal.get(again)).toMatchObject({ state: "failed", outcome: "unknown" });
    expect(found.made.size).toBe(0);
    expect(found.attempts.has(again)).toBe(true);
    expect(found.api.upload).toHaveBeenCalledTimes(1);
  });

  // A claim the failure's record never replaced is handed back as undecided by the next approval
  // (GoogleDriveGatekeeper's #adoptOrphanedClaim()), so the marker must still say a file was made.
  it("looks again for a converted upload of another type whose failure was not recorded, sending nothing more", async () => {
    let { api, journal, submit, apply, converted, upload } = harness();
    api.upload.mockImplementationOnce(async (...args) => ({ id: (await upload(...args))!.id, mimeType: DOCX }));
    api.findByToken.mockResolvedValue({ id: "N1", mimeType: DOCX });
    let id = await submit("uploadConverted", await converted("docx"));
    let markFailed = vi.spyOn(journal, "markFailed").mockImplementationOnce(() => {
      throw new Error("storage write failed");
    });
    expect(await apply(id)).toBe("storage write failed");
    markFailed.mockRestore();
    expect(journal.get(id)?.state).toBe("claimed");

    journal.restorePending(id);
    expect(await apply(id)).toBe(NOT_CONVERTED);
    expect(api.findByToken).toHaveBeenCalledTimes(1);
    expect(api.upload).toHaveBeenCalledTimes(1);
  });

  // An approval holds the binding's decisions until it settles, so none of its reads waits on
  // Drive for longer than its deadline, whatever the reads add up to.
  it("gives up on a lost converted upload's search at the approval's read deadline, sending nothing", async () => {
    let { api, attempts, journal, submit, apply, converted, lastChunkLost } = harness();
    lastChunkLost(unconfirmed());
    let id = await submit("uploadConverted", await converted("docx"));
    expect(await apply(id)).toBe(UNCONFIRMED_CONVERTED);
    // Drive answers the search's first page, and never its second.
    let { drive, asked, timeout, pass } = stallingDrive(Response.json({ files: [], nextPageToken: "p2" }));
    api.findByToken.mockImplementation((...args) => drive.findByToken(...args));

    let outcome: string | null | undefined;
    void apply(id).then(message => { outcome = message; });
    await vi.waitFor(() => expect(asked.count).toBe(2));
    expect(timeout.mock.calls).toEqual([[APPROVAL_READ_MAX_MS]]);
    pass();
    await vi.waitFor(() => expect(outcome).toBe(UNCONFIRMED_CONVERTED));
    expect(attempts.has(id)).toBe(true);
    expect(journal.get(id)?.state).toBe("pending");
    expect(api.upload).toHaveBeenCalledTimes(1);
  });

  it("keeps a converted upload to look for when Drive refuses to say what the session holds after its last chunk", async () => {
    vi.useFakeTimers();
    let { api, attempts, journal, made, submit, apply, converted } = harness();
    let requests = throughDrive(api, (method, range) => {
      // The last chunk's answer is lost, and Drive then refuses the question of what it holds.
      if (method === "PUT" && range === "bytes 0-3/4") throw new TypeError("network connection lost");
      if (method === "PUT") {
        return new Response(JSON.stringify({ error: { code: 403, errors: [{ reason: "forbidden" }] } }),
          { status: 403 });
      }
      return session("N1")(method, range);
    });
    let id = await submit("uploadConverted", await converted("docx"));
    let applied = apply(id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await applied).toBe(UNCONFIRMED_CONVERTED);
    expect(requests).toEqual(["POST", "PUT bytes 0-3/4", "PUT bytes */4", "DELETE"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(true);

    api.findByToken.mockResolvedValue({ id: "N1", mimeType: GOOGLE_DOC_MIME_TYPE });
    expect(await apply(id)).toBeNull();
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(made.get(id)).toBe("N1");
  });

  it("stores the marker only as the request that can make the file is about to go", async () => {
    let { api, attempts, submit, apply, converted } = harness();
    let id = await submit("uploadConverted", await converted("docx"));
    let marked: string[] = [];
    let answer = session("N1");
    throughDrive(api, (method, range) => {
      marked.push(`${method} ${attempts.has(id)}`);
      return answer(method, range);
    });
    expect(await apply(id)).toBeNull();
    // Drive makes the file only once its last chunk arrives: a gatekeeper that restarts before
    // then leaves nothing to look for, and the upload is sent again.
    expect(marked).toEqual(["POST false", "PUT true"]);
  });

  it("leaves a converted upload to send again when Drive would not open its session, which made nothing", async () => {
    vi.useFakeTimers();
    let { api, attempts, journal, made, submit, apply, converted } = harness();
    let down = true;
    let requests = throughDrive(api, (method, range) =>
      method === "POST" && down ? new Response("{}", { status: 503 }) : session("N1")(method, range));
    let id = await submit("uploadConverted", await converted("docx"));
    let applied = apply(id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await applied).toBe(NOT_SENT);
    expect(requests).toEqual(["POST", "POST", "POST"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);

    down = false;
    expect(await apply(id)).toBeNull();
    expect(requests.slice(3)).toEqual(["POST", "PUT bytes 0-3/4"]);
    expect(api.findByToken).not.toHaveBeenCalled();
    expect(made.get(id)).toBe("N1");
  });

  it("leaves a converted upload to send again when Drive says its last chunk never arrived", async () => {
    let { api, attempts, journal, made, submit, apply, converted } = harness();
    let incomplete = true;
    // A 308 with no `Range`: the session holds none of the file, which Drive makes only once it
    // has all of it.
    let requests = throughDrive(api, (method, range) => method === "PUT" && incomplete
      ? new Response(null, { status: 308 }) : session("N1")(method, range));
    let id = await submit("uploadConverted", await converted("docx"));
    expect(await apply(id)).toBe(NOT_SENT);
    expect(requests).toEqual(["POST", "PUT bytes 0-3/4", "PUT bytes 0-3/4", "PUT bytes 0-3/4", "DELETE"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);

    incomplete = false;
    expect(await apply(id)).toBeNull();
    expect(requests.slice(5)).toEqual(["POST", "PUT bytes 0-3/4"]);
    expect(api.findByToken).not.toHaveBeenCalled();
    expect(made.get(id)).toBe("N1");
  });

  it("leaves a converted upload to send again when Drive answers its last chunk that the session is gone", async () => {
    let { api, attempts, journal, made, submit, apply, converted } = harness();
    let expired = true;
    // A 404 to a request that sends bytes: the session expired, and took none of them.
    let requests = throughDrive(api, (method, range) => method === "PUT" && expired
      ? new Response(null, { status: 404 }) : session("N1")(method, range));
    let id = await submit("uploadConverted", await converted("docx"));
    expect(await apply(id)).toBe(NOT_SENT);
    expect(requests).toEqual(["POST", "PUT bytes 0-3/4", "DELETE"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);

    expired = false;
    expect(await apply(id)).toBeNull();
    expect(requests.slice(3)).toEqual(["POST", "PUT bytes 0-3/4"]);
    expect(api.findByToken).not.toHaveBeenCalled();
    expect(made.get(id)).toBe("N1");
  });

  // Drive refused the request that would have made the file, and nothing sent before it is in
  // doubt, so the next approval sends it again rather than only look for it.
  it.each([
    ["the session is gone", () => new Response(null, { status: 404 })],
    ["Drive stays too busy to say what the session holds", () => rateLimited()],
  ])("leaves a converted upload to send again when its last chunk is rate limited, then %s", async (_, probe) => {
    vi.useFakeTimers();
    let { api, attempts, journal, made, submit, apply, converted } = harness();
    let busy = true;
    let requests = throughDrive(api, (method, range) => {
      if (method !== "PUT" || !busy) return session("N1")(method, range);
      return range === "bytes 0-3/4" ? rateLimited() : probe();
    });
    let id = await submit("uploadConverted", await converted("docx"));
    let applied = apply(id);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await applied).toBe(NOT_SENT);
    expect(requests.slice(0, 3)).toEqual(["POST", "PUT bytes 0-3/4", "PUT bytes */4"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);

    busy = false;
    expect(await apply(id)).toBeNull();
    expect(api.findByToken).not.toHaveBeenCalled();
    expect(made.get(id)).toBe("N1");
  });

  // The session may have made the file before it went: a 404 after either says nothing of that.
  it.each([
    ["its answer is lost", (): Response => { throw new TypeError("network connection lost"); }],
    ["Drive says the session holds all of it", () =>
      new Response(null, { status: 308, headers: { Range: "bytes=0-3" } })],
  ])("keeps a converted upload to look for when, once its last chunk is sent and %s, the session is gone", async (_, answer) => {
    vi.useFakeTimers();
    let { api, attempts, journal, submit, apply, converted } = harness();
    let requests = throughDrive(api, (method, range) => {
      if (method === "PUT" && range === "bytes 0-3/4") return answer();
      return method === "PUT" ? new Response(null, { status: 404 }) : session("N1")(method, range);
    });
    let id = await submit("uploadConverted", await converted("docx"));
    let applied = apply(id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await applied).toBe(UNCONFIRMED_CONVERTED);
    expect(requests).toEqual(["POST", "PUT bytes 0-3/4", "PUT bytes */4", "DELETE"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(true);
  });

  it("leaves a converted upload to send again when the proof before resending a last chunk that never arrived is not answered in time", async () => {
    let { api, attempts, journal, made, submit, apply, converted } = harness();
    let deadline = new AbortController();
    let timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    let scopeNodes = api.getScopeNodes.getMockImplementation()!;
    let stalled = Promise.withResolvers<void>();
    let proofs = 0;
    api.getScopeNodes.mockImplementation(async (ids, reads) => {
      // The check's proof and the one before the first send are answered, the one before the
      // resend is not.
      if (++proofs !== 3) return scopeNodes(ids, reads);
      stalled.resolve();
      let signal = reads?.signal;
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    });
    let incomplete = true;
    let requests = throughDrive(api, (method, range) => method === "PUT" && incomplete
      ? new Response(null, { status: 308 }) : session("N1")(method, range));
    let id = await submit("uploadConverted", await converted("docx"));

    let outcome: string | null | undefined;
    void apply(id).then(message => { outcome = message; });
    await stalled.promise;
    incomplete = false;
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    // The 308 with no `Range` showed that the first send made nothing, so no marker is left to
    // look for a file that was never made.
    await vi.waitFor(() => expect(outcome).toBe(NOT_SENT));
    expect(requests).toEqual(["POST", "PUT bytes 0-3/4", "DELETE"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);

    timeout.mockRestore();
    expect(await apply(id)).toBeNull();
    expect(requests.slice(3)).toEqual(["POST", "PUT bytes 0-3/4"]);
    expect(api.findByToken).not.toHaveBeenCalled();
    expect(made.get(id)).toBe("N1");
  });

  // An approval sends under the one token it verified the account with, which Drive may refuse
  // as expired: the next approval's, loaded afresh, may be accepted.
  it("leaves a converted upload whose session Drive refused the approval's token for pending, and sends it once at the next approval", async () => {
    let { api, attempts, journal, made, submit, apply, converted } = harness();
    let refused = true;
    let requests = throughDrive(api, (method, range) => method === "POST" && refused
      ? Response.json({ error: { code: 401, errors: [{ reason: "authError" }] } }, { status: 401 })
      : session("N1")(method, range));
    let id = await submit("uploadConverted", await converted("docx"));
    expect(await apply(id)).toBe(CREDENTIALS_NOT_ACCEPTED);
    expect(requests).toEqual(["POST"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);

    refused = false;
    expect(await apply(id)).toBeNull();
    expect(requests.slice(1)).toEqual(["POST", "PUT bytes 0-3/4"]);
    expect(api.findByToken).not.toHaveBeenCalled();
    expect(made.get(id)).toBe("N1");
  });
});

describe("Drive replacement sends", () => {
  it("keeps the head revision for good before replacing the content", async () => {
    let { api, uploaded, submit, apply, replacement } = harness();
    let id = await submit("replaceFile", await replacement("new"));
    expect(await apply(id)).toBeNull();
    expect(api.keepRevision).toHaveBeenCalledWith("R", "rev-1");
    expect(api.keepRevision.mock.invocationCallOrder[0])
      .toBeLessThan(api.upload.mock.invocationCallOrder[0]);
    expect(uploaded).toEqual([{ content: "new", contentType: "text/plain", target: { replace: "R" } }]);
  });

  it("refuses a file whose content changed since it was queued, keeping and replacing nothing", async () => {
    for (let moved of [{ headRevisionId: "rev-9" }, { sha256Checksum: sha256("edited") }]) {
      let { api, journal, submit, apply, replacement, change } = harness();
      let id = await submit("replaceFile", await replacement("new"));
      change(moved);
      expect(await apply(id)).toBe(CHANGED_SINCE_QUEUED);
      expect(journal.get(id)?.state).toBe("failed");
      expect(api.keepRevision).not.toHaveBeenCalled();
      expect(api.upload).not.toHaveBeenCalled();
    }
  });

  it("refuses a file whose content was locked since it was queued, keeping and replacing nothing", async () => {
    let { api, journal, nodes, submit, apply, replacement } = harness();
    let id = await submit("replaceFile", await replacement("new"));
    // Locked against content changes: the account may still edit the rest of the file.
    nodes.R = { ...nodes.R!, canModifyContent: false };
    expect(await apply(id)).toBe(CANNOT_REPLACE);
    expect(journal.get(id)?.state).toBe("failed");
    expect(api.keepRevision).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("refuses a file no longer the only one of its name in the folder, keeping and replacing nothing", async () => {
    type Nodes = Record<string, DriveScopeNode | undefined>;
    let cases: [string, (nodes: Nodes) => void][] = [
      ["renamed", nodes => { nodes.R = { ...nodes.R!, name: "archive.txt" }; }],
      ["another of the name", nodes => {
        nodes.X = { id: "X", name: "report.txt", mimeType: "text/plain", parents: ["B"], trashed: false };
      }],
    ];
    for (let [what, change] of cases) {
      let { api, journal, nodes, submit, apply, replacement } = harness();
      let id = await submit("replaceFile", await replacement("new"));
      change(nodes);
      expect(await apply(id), what).toBe(NOT_THE_NAMED_FILE);
      expect(journal.get(id)?.state, what).toBe("failed");
      expect(api.keepRevision, what).not.toHaveBeenCalled();
      expect(api.upload, what).not.toHaveBeenCalled();
    }
  });

  it("proves the file again once its version is read, keeping and replacing nothing when it left the binding", async () => {
    let { api, journal, nodes, submit, apply, replacement } = harness({ kind: "folder", folderId: "A" });
    nodes.A = folder("A", "root");
    let read = api.getContentVersion.getMockImplementation()!;
    api.getContentVersion.mockImplementationOnce(async fileId => {
      // Moved out of the bound folder while its version is read.
      nodes.R = { ...nodes.R!, parents: ["elsewhere"] };
      return read(fileId);
    });
    let id = await submit("replaceFile", { ...await replacement("new"), folderIds: ["A"] });
    expect(await apply(id)).toBe(NO_REPLACED_FILE);
    expect(journal.get(id)?.state).toBe("failed");
    expect(api.keepRevision).not.toHaveBeenCalled();
    expect(api.upload).not.toHaveBeenCalled();
  });

  it("proves the file still has its name before keeping its version and before replacing its content", async () => {
    for (let renaming of ["getContentVersion", "keepRevision"]) {
      let { api, attempts, journal, nodes, uploaded, submit, apply, replacement } = harness();
      // Renamed while Drive answers, which a search by name made before cannot see.
      let rename = () => { nodes.R = { ...nodes.R!, name: "archive.txt" }; };
      let read = api.getContentVersion.getMockImplementation()!;
      if (renaming === "keepRevision") api.keepRevision.mockImplementationOnce(async () => rename());
      else api.getContentVersion.mockImplementationOnce(async fileId => (rename(), read(fileId)));
      let id = await submit("replaceFile", await replacement("new"));
      expect(await apply(id), renaming).toBe(NOT_THE_NAMED_FILE);
      expect(journal.get(id)?.state, renaming).toBe("failed");
      expect(api.keepRevision, renaming).toHaveBeenCalledTimes(renaming === "keepRevision" ? 1 : 0);
      // Proved again before the request that sends the content, which never goes.
      expect(uploaded, renaming).toEqual([]);
      expect(attempts.has(id), renaming).toBe(false);
    }
  });

  it("refuses for good when Drive will not keep the version, and waits out a rate limit or a pin it did not answer", async () => {
    for (let [refusal, said] of [
      [new DriveApiRequestError(403, "insufficientFilePermissions"), `${PIN_REFUSED} [http=403 reason=insufficientFilePermissions]`],
      [new DriveApiRequestError(400), `${PIN_REFUSED} [http=400]`],
    ] as const) {
      let { api, journal, submit, apply, replacement } = harness();
      api.keepRevision.mockRejectedValueOnce(refusal);
      let id = await submit("replaceFile", await replacement("new"));
      expect(await apply(id)).toBe(said);
      expect(journal.get(id)?.state).toBe("failed");
      expect(api.upload).not.toHaveBeenCalled();
    }

    for (let later of [
      new DriveApiRequestError(403, "userRateLimitExceeded"),
      new DriveApiRequestError(403, "dailyLimitExceeded"),
      new DriveApiRequestError(503, "backendError"),
      new DOMException("The operation timed out.", "TimeoutError"),
    ]) {
      let { api, attempts, journal, submit, apply, replacement, uploaded } = harness();
      api.keepRevision.mockRejectedValueOnce(later);
      let id = await submit("replaceFile", await replacement("new"));
      expect(await apply(id), later.name).not.toBeNull();
      expect(journal.get(id)?.state, later.name).toBe("pending");
      expect(attempts.has(id), later.name).toBe(false);
      expect(api.upload, later.name).not.toHaveBeenCalled();
      let proofs = api.getScopeNodes.mock.calls.length;
      expect(await apply(id), later.name).toBeNull();
      // The file is proved again before the pin is sent again.
      expect(api.getScopeNodes.mock.invocationCallOrder[proofs], later.name)
        .toBeLessThan(api.keepRevision.mock.invocationCallOrder[1]);
      expect(uploaded.map(({ content }) => content), later.name).toEqual(["new"]);
    }
  });

  it("tells by the content's version whether a replacement whose answer was lost was made", async () => {
    // Made: the checksum is the upload's.
    let made = harness();
    made.uploadThenAnswer(unconfirmed());
    let id = await made.submit("replaceFile", await made.replacement("new"));
    expect(await made.apply(id)).toBe(UNCONFIRMED_REPLACE);
    expect(await made.apply(id)).toBeNull();
    expect(made.api.upload).toHaveBeenCalledTimes(1);

    // Not made: the checksum is still the one recorded, so it is sent again.
    let none = harness();
    none.lastChunkLost(unconfirmed());
    let again = await none.submit("replaceFile", await none.replacement("new"));
    expect(await none.apply(again)).toBe(UNCONFIRMED_REPLACE);
    expect(await none.apply(again)).toBeNull();
    expect(none.uploaded.map(({ content }) => content)).toEqual(["new"]);
    expect(none.api.upload).toHaveBeenCalledTimes(2);

    // Someone else's content: whether this one was made cannot be told, so it is left to the
    // approver, and never sent again.
    let other = harness();
    other.uploadThenAnswer(unconfirmed());
    let theirs = await other.submit("replaceFile", await other.replacement("new"));
    expect(await other.apply(theirs)).toBe(UNCONFIRMED_REPLACE);
    other.change({ sha256Checksum: sha256("theirs") });
    expect(await other.apply(theirs)).toBe(REPLACED_BY_OTHER);
    expect(other.journal.get(theirs)?.state).toBe("failed");
    await other.apply(theirs);
    expect(other.api.upload).toHaveBeenCalledTimes(1);

    // The content recorded, at another revision: rolled back to after this one may have been
    // made, so whether it was cannot be told either.
    let rolledBack = harness();
    rolledBack.uploadThenAnswer(unconfirmed());
    let back = await rolledBack.submit("replaceFile", await rolledBack.replacement("new"));
    expect(await rolledBack.apply(back)).toBe(UNCONFIRMED_REPLACE);
    rolledBack.change({ sha256Checksum: sha256("old") });
    expect(await rolledBack.apply(back)).toBe(REPLACED_BY_OTHER);
    expect(rolledBack.api.upload).toHaveBeenCalledTimes(1);

    // The bytes it held already, at the revision recorded: nothing was committed, so it is sent
    // again.
    let same = harness();
    same.lastChunkLost(unconfirmed());
    let unchanged = await same.submit("replaceFile", await same.replacement("old"));
    expect(await same.apply(unchanged)).toBe(UNCONFIRMED_REPLACE);
    expect(await same.apply(unchanged)).toBeNull();
    expect(same.uploaded.map(({ content }) => content)).toEqual(["old"]);
    expect(same.api.upload).toHaveBeenCalledTimes(2);
  });

  it("keeps a replacement whose answer was lost unconfirmed when Drive does not answer its version read in time", async () => {
    let { api, attempts, journal, submit, apply, replacement, uploadThenAnswer } = harness();
    uploadThenAnswer(unconfirmed());
    let id = await submit("replaceFile", await replacement("new"));
    expect(await apply(id)).toBe(UNCONFIRMED_REPLACE);
    let { drive, asked, timeout, pass } = stallingDrive();
    api.getContentVersion.mockImplementation((...args) => drive.getContentVersion(...args));

    let outcome: string | null | undefined;
    void apply(id).then(message => { outcome = message; });
    await vi.waitFor(() => expect(asked.count).toBe(1));
    expect(timeout.mock.calls).toEqual([[APPROVAL_READ_MAX_MS]]);
    pass();
    await vi.waitFor(() => expect(outcome).toBe(UNCONFIRMED_REPLACE));
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(true);
    expect(api.upload).toHaveBeenCalledTimes(1);
  });
});

describe("Drive upload scope at the request that makes the file", () => {
  const AT_A: DriveBindingScope = { kind: "folder", folderId: "A" };
  const CHUNK = 8 * MIB;

  it("proves the folder, and the file replaced, again before the last chunk, sending it no further once either left", async () => {
    let cases: [string, "uploadFile" | "replaceFile", string][] = [
      ["the folder moved", "uploadFile", NO_FOLDER], ["the file moved", "replaceFile", NO_REPLACED_FILE],
    ];
    for (let [what, kind, message] of cases) {
      let { api, attempts, journal, nodes, submit, apply, newFile, replacement } = harness(AT_A);
      nodes.A = folder("A", "root");
      let content = "x".repeat(CHUNK + 2);
      let requests = throughDrive(api, (method, range) => {
        // Moved out of the bound folder while the first chunk goes.
        if (method === "PUT") {
          if (kind === "uploadFile") nodes.B = folder("B", "elsewhere");
          else nodes.R = { ...nodes.R!, parents: ["elsewhere"] };
        }
        return session(kind === "uploadFile" ? "U" : "R")(method, range);
      });
      let id = kind === "uploadFile"
        ? await submit(kind, { ...await newFile(content), folderIds: ["A"] })
        : await submit(kind, { ...await replacement(content), folderIds: ["A"] });

      expect(await apply(id), what).toBe(message);
      expect(requests.slice(1), what).toEqual([`PUT bytes 0-${CHUNK - 1}/*`, "DELETE"]);
      expect(journal.get(id)?.state, what).toBe("failed");
      expect(attempts.has(id), what).toBe(false);
    }
  });

  // Drive may say it holds every byte of the file and not yet that it made it: what follows only
  // asks, so a proof that fails then cannot undo it.
  it.each([
    ["made it", () => Response.json({ id: "N1", mimeType: GOOGLE_DOC_MIME_TYPE }), null],
    ["will not say", () => new Response("{}", { status: 403 }), UNCONFIRMED_CONVERTED],
  ] as const)("proves nothing again once Drive holds every byte of an upload, and asks whether it %s", async (_, probe, outcome) => {
    let { api, journal, nodes, submit, apply, converted } = harness(AT_A);
    nodes.A = folder("A", "root");
    let requests = throughDrive(api, (method, range) => {
      if (range === "bytes 0-3/4") {
        // Moved out of the bound folder once the last chunk went.
        nodes.B = folder("B", "elsewhere");
        return new Response(null, { status: 308, headers: { Range: "bytes=0-3" } });
      }
      return range === "bytes */4" ? probe() : session("N1")(method, range);
    });
    let id = await submit("uploadConverted", { ...await converted("docx"), folderIds: ["A"] });
    expect(await apply(id)).toBe(outcome);
    expect(requests.slice(0, 3)).toEqual(["POST", "PUT bytes 0-3/4", "PUT bytes */4"]);
    expect(journal.get(id)?.state).toBe(outcome === null ? undefined : "pending");
  });

  it("sends no last chunk once the binding no longer grants changes", async () => {
    let { api, attempts, journal, submit, apply, newFile, refuseWrites } = harness();
    let content = "x".repeat(CHUNK + 2);
    let requests = throughDrive(api, (method, range) => {
      // Withdrawn while the first chunk goes.
      if (method === "PUT") refuseWrites(WRITES_GRANT_MISSING);
      return session("U")(method, range);
    });
    let id = await submit("uploadFile", await newFile(content));

    // Refused before the request that makes the file: the next approval's check names why.
    expect(await apply(id)).toBe(NOT_SENT);
    expect(requests.slice(1)).toEqual([`PUT bytes 0-${CHUNK - 1}/*`, "DELETE"]);
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);
  });

  it("leaves an upload pending, unmarked, when Drive does not answer the proof before its last chunk in time", async () => {
    let { api, attempts, journal, uploaded, submit, apply, newFile, upload } = harness();
    let id = await submit("uploadFile", await newFile("hello"));
    let { drive, asked, timeout, pass } = stallingDrive();
    // The check's reads are answered; the proof before the last chunk is not.
    api.upload.mockImplementationOnce(async (...args) => {
      api.getScopeNodes.mockImplementation((...ids) => drive.getScopeNodes(...ids));
      return upload(...args);
    });

    let outcome: string | null | undefined;
    void apply(id).then(message => { outcome = message; });
    await vi.waitFor(() => expect(asked.count).toBe(1));
    // One deadline each for the check's proof, its name search, and the proof before the chunk.
    expect(timeout).toHaveBeenCalledTimes(3);
    pass();
    // Thrown before the request that could make the file, so the next approval sends it afresh.
    await vi.waitFor(() => expect(outcome).toBe(NOT_SENT));
    expect(journal.get(id)?.state).toBe("pending");
    expect(attempts.has(id)).toBe(false);
    expect(uploaded).toEqual([]);
  });
});
