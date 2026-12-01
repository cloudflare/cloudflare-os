// What a Drive file read may return: which files have content of their own to download, which
// formats a native file exports to, and the streams a read hands over.

import { FOLDER_MIME_TYPE, SHORTCUT_MIME_TYPE, type DriveFile } from "./drive-api";
import {
  GOOGLE_DOC_MIME_TYPE, GOOGLE_SHEET_MIME_TYPE, GOOGLE_SLIDES_MIME_TYPE, driveModifiedTime,
} from "./drive-session";
import type { DriveExportFormat, DriveFileBytes, DriveFileReadOptions } from "./drive-types";

/** The refusal for bytes read from another revision than the one whose size was read. */
export const FILE_CHANGED = "The Drive file changed while it was being read; read it again.";

/**
 * How long a read's stream may go with no bytes moving, whether Drive has stopped sending them or
 * the reader has stopped taking them, before it is ended and its download let go.
 */
export const FILE_READ_IDLE_MS = 60_000;

/** What ends a stream that sat idle. */
const FILE_READ_IDLE =
  "The Drive file's content went unread, or Drive stopped sending it, for a minute; read it again.";

/** What ends a stream whose source stopped sending. */
const SOURCE_IDLE = "Google Drive stopped sending the file's content for a minute.";

/** Every Google-native type starts with this; none has content of its own to download. */
export const GOOGLE_NATIVE_PREFIX = "application/vnd.google-apps.";

/** The native types a Drive session opens, and what a read of one is told to use instead. */
const NATIVE_OPENERS: Record<string, string> = {
  [GOOGLE_DOC_MIME_TYPE]: "a Google Doc; open it with openGoogleDoc(), or export it with exportFile()",
  [GOOGLE_SHEET_MIME_TYPE]:
    "a Google Sheet; open it with openGoogleSheet(), or export it with exportFile()",
  [GOOGLE_SLIDES_MIME_TYPE]:
    "a Google Slides presentation; open it with openGoogleSlides(), or export it with exportFile()",
};

/**
 * The requested range, refused before anything is asked of Google when it is not one. An omitted
 * `length` reaches past the end of any file, for the caller to cut to the file's size.
 */
export function fileReadRange(options: DriveFileReadOptions): { offset: number; length: number } {
  let { offset = 0, length = Number.MAX_SAFE_INTEGER } = options;
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error("offset must be a whole number of bytes, at least 0.");
  }
  if (!Number.isSafeInteger(length) || length < 1) {
    throw new Error("length must be a whole number of bytes, at least 1.");
  }
  return { offset, length };
}

/**
 * `content` held to exactly `length` bytes, at least one, and read only as the result is, so none
 * are held here. Whatever follows them is cancelled unread, as when Drive answers a range from the
 * start with the whole file. An answer that ends first errors the stream: the range lies inside
 * the file, so one that ends short did not come from the revision whose size was read. So does
 * {@link FILE_READ_IDLE_MS} with no bytes moving, counted from now, so build this only once the
 * stream is about to be handed over. However the stream ends, the download is let go.
 */
export function exactRange(
  content: ReadableStream<Uint8Array>, length: number,
): ReadableStream<Uint8Array> {
  let remaining = length;
  return paced(content, (read, controller) => {
    if (read.done) {
      controller.error(new Error(FILE_CHANGED));
      return true;
    }
    let chunk = read.value;
    let bytes = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    remaining -= bytes.byteLength;
    controller.enqueue(bytes);
    if (remaining > 0) return false;
    controller.close();
    return true;
  });
}

/**
 * A file read opened but not yet handed over: what the read returns, with the answer that holds its
 * `length` bytes not yet timed, and none for a read of no bytes.
 */
export type OpenedFileRead = Omit<DriveFileBytes, "content"> & {
  source?: ReadableStream<Uint8Array>;
};

/**
 * `opened` as the read returns it, its stream held to its range by {@link exactRange}, whose idle
 * wait starts now: so hand it over only as it is returned.
 */
export function handOver({ source, ...read }: OpenedFileRead): DriveFileBytes {
  return {
    ...read,
    content: source ? exactRange(source, read.length)
      : new ReadableStream<Uint8Array>({ start: controller => controller.close() }),
  };
}

/**
 * `content` from byte `offset` on, read only as the result is: what comes before is read and
 * dropped. Cancelling the result cancels `content`.
 */
export function fromByte(content: ReadableStream<Uint8Array>, offset: number): ReadableStream<Uint8Array> {
  let reader = content.getReader();
  let skip = offset;
  return new ReadableStream<Uint8Array>({
    pull: async controller => {
      for (;;) {
        let read = await reader.read();
        if (read.done) return controller.close();
        let bytes = read.value;
        if (bytes.byteLength <= skip) {
          skip -= bytes.byteLength;
          continue;
        }
        controller.enqueue(skip ? bytes.subarray(skip) : bytes);
        skip = 0;
        return;
      }
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

/**
 * `content`, of a length not known ahead, read only as the result is, so none of it is held here,
 * and ended with an error after {@link FILE_READ_IDLE_MS} with no bytes moving, counted from now.
 * However the stream ends, the download is let go.
 */
export function idleTimed(content: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return paced(content, passOn);
}

/**
 * `content`, read only as the result is, so none of it is held here, and ended with an error that
 * says `idle` once one read of it has waited {@link FILE_READ_IDLE_MS} for bytes. Only those waits
 * count, not the time the reader takes between reads, as an upload does sending what it read, or
 * a store keeping it. However the stream ends, `content` is let go.
 */
export function readTimed(
  content: ReadableStream<Uint8Array>, idle = SOURCE_IDLE,
): ReadableStream<Uint8Array> {
  return paced(content, passOn, { waitsOnly: true, idle });
}

/**
 * Hands each chunk of `content` on as it is, whatever it is, for the reader to refuse what it
 * cannot take, and closes only at its end.
 */
function passOn(
  read: ReadableStreamReadResult<Uint8Array>,
  controller: ReadableStreamDefaultController<Uint8Array>,
): boolean {
  if (read.done) {
    controller.close();
    return true;
  }
  controller.enqueue(read.value);
  return false;
}

/**
 * A stream that reads `content` only as it is read, ending once `step`, handed each read of it,
 * says it has, or after {@link FILE_READ_IDLE_MS} with no bytes moving, when it errors with
 * `idle`. With `waitsOnly`, only the time a read of `content` waits counts. However it ends,
 * `content` is let go.
 */
function paced(
  content: ReadableStream<Uint8Array>,
  step: (
    read: ReadableStreamReadResult<Uint8Array>,
    controller: ReadableStreamDefaultController<Uint8Array>,
  ) => boolean,
  { waitsOnly = false, idle = FILE_READ_IDLE }: { waitsOnly?: boolean; idle?: string } = {},
): ReadableStream<Uint8Array> {
  let reader = content.getReader();
  let ended = false;
  /** When bytes last moved: asked of Drive, or handed to the reader. */
  let moved = Date.now();
  /** Whether a read of `content` is waiting for its answer. */
  let waiting = false;
  let timer!: ReturnType<typeof setTimeout>;
  let end = async (reason?: unknown) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    await reader.cancel(reason).catch(() => undefined);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // One timer for the whole stream, set again only when it fires, so that a chunk costs a
      // look at the clock rather than a timer of its own.
      let check = () => {
        let left = moved + FILE_READ_IDLE_MS - Date.now();
        if (left > 0 || (waitsOnly && !waiting)) {
          timer = setTimeout(check, left > 0 ? left : FILE_READ_IDLE_MS);
          return;
        }
        controller.error(new Error(idle));
        void end();
      };
      timer = setTimeout(check, FILE_READ_IDLE_MS);
    },
    async pull(controller) {
      moved = Date.now();
      waiting = true;
      let read = await reader.read().catch(async (error: unknown) => {
        await end();
        throw error;
      });
      waiting = false;
      // Idled out or cancelled while Drive was being waited on.
      if (ended) return;
      let over = step(read, controller);
      moved = Date.now();
      if (over) await end();
    },
    cancel: end,
  }, { highWaterMark: 0 });
}

/** What a read of `file`'s content rests on, or the refusal for a file with none to download. */
export function downloadableFile(
  file: DriveFile,
): { mimeType: string; size: number; modifiedTime: Date } {
  let mimeType = file.mimeType;
  if (!mimeType) throw new Error("Google Drive omitted required file mimeType");
  if (mimeType === FOLDER_MIME_TYPE) {
    throw new Error("The requested Drive item is a folder, which has no content to read.");
  }
  if (mimeType === SHORTCUT_MIME_TYPE) {
    throw new Error(
      "The requested Drive item is a shortcut, which is not followed; read its target instead.");
  }
  let opener = NATIVE_OPENERS[mimeType];
  if (opener) throw new Error(`The requested Drive file is ${opener}.`);
  if (mimeType.startsWith(GOOGLE_NATIVE_PREFIX)) {
    throw new Error(
      `The requested Drive file is a Google-native file (${mimeType}) with no content to download.`);
  }
  requireDownloadable(file);
  let size = Number(file.size);
  if (file.size === undefined || !Number.isSafeInteger(size) || size < 0) {
    throw new Error("Google Drive did not report the file's size.");
  }
  return { mimeType, size, modifiedTime: driveModifiedTime(file) };
}

/**
 * Refuses a file the connected account may not download: one whose owner or administrator has
 * restricted downloading it, or one Drive does not say it may, since only a stated leave counts,
 * as it does when a read is authorized.
 */
function requireDownloadable(file: Pick<DriveFile, "capabilities">): void {
  let canDownload = file.capabilities?.canDownload;
  if (canDownload === true) return;
  throw new Error(canDownload === false
    ? "Google Drive does not let the connected account download this file; its owner or " +
      "administrator has restricted downloading it."
    : "Google Drive did not say whether the connected account may download this file, so its " +
      "content is not read.");
}

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** What each native type exports to, by format, as the MIME type Drive is asked for. */
const EXPORT_FORMATS: Record<string, { name: string; formats: Partial<Record<DriveExportFormat, string>> }> = {
  [GOOGLE_DOC_MIME_TYPE]: {
    name: "Google Doc",
    formats: {
      docx: DOCX, odt: "application/vnd.oasis.opendocument.text", rtf: "application/rtf",
      pdf: "application/pdf", txt: "text/plain", html: "text/html",
      epub: "application/epub+zip", md: "text/markdown",
    },
  },
  [GOOGLE_SHEET_MIME_TYPE]: {
    name: "Google Sheet",
    formats: {
      xlsx: XLSX, ods: "application/vnd.oasis.opendocument.spreadsheet",
      pdf: "application/pdf", csv: "text/csv", tsv: "text/tab-separated-values",
    },
  },
  [GOOGLE_SLIDES_MIME_TYPE]: {
    name: "Google Slides presentation",
    formats: {
      pptx: PPTX, odp: "application/vnd.oasis.opendocument.presentation",
      pdf: "application/pdf", txt: "text/plain",
    },
  },
};

/**
 * The MIME type `file` is exported to as `format`, with the native type it is exported from, or
 * the refusal for a file that is not a Google Doc, Sheet or Slides presentation, or that does not
 * export to `format`.
 */
export function exportMimeType(
  file: Pick<DriveFile, "mimeType" | "capabilities">, format: DriveExportFormat,
): { nativeMimeType: string; mimeType: string } {
  let nativeMimeType = file.mimeType;
  if (!nativeMimeType) throw new Error("Google Drive omitted required file mimeType");
  let native = EXPORT_FORMATS[nativeMimeType];
  if (!native) {
    let what = nativeMimeType === FOLDER_MIME_TYPE ? "a folder"
      : nativeMimeType === SHORTCUT_MIME_TYPE ? "a shortcut; export its target instead"
      : nativeMimeType.startsWith(GOOGLE_NATIVE_PREFIX) ? `a Google-native file (${nativeMimeType})`
      : "a file with content of its own; read it with readFile()";
    throw new Error(
      `Only Google Docs, Sheets and Slides files are exported. The requested Drive item is ${what}.`);
  }
  let mimeType = native.formats[format];
  if (mimeType === undefined) {
    throw new Error(`A ${native.name} does not export to ${format}; it exports to ${
      Object.keys(native.formats).join(", ")}.`);
  }
  requireDownloadable(file);
  return { nativeMimeType, mimeType };
}
