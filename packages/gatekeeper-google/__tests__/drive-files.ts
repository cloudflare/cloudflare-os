/**
 * Google Drive's files as far as reaching native files through a Drive binding needs them: file
 * metadata, the batched scope reads a binding proves its reach with, capabilities, and the
 * account a write is queued as.
 */

import type { ProviderFake } from "./slides-provider";

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const DOC_MIME = "application/vnd.google-apps.document";
export const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
export const SLIDES_MIME = "application/vnd.google-apps.presentation";
export const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

/** One file or folder. A capability that is a function is read when Drive is asked. */
export type FakeDriveFile = {
  name: string;
  mimeType: string;
  parents: string[];
  trashed?: boolean;
  canEdit?: boolean | (() => boolean);
  canComment?: boolean;
};

/** The files a `files.get` batch asks for, in order. */
export function batchIds(body: string): string[] {
  return [...body.matchAll(/GET \/drive\/v3\/files\/([^?]+)\?/g)]
    .map(match => decodeURIComponent(match[1]));
}

/**
 * Drive's answer to a `files.get` batch: each part is its file's JSON, or a 404 where it has none.
 * The replay cost test counts these bytes, the boundary's among them.
 */
export function batchAnswer(files: readonly (object | undefined)[]): Response {
  let parts = files.map((file, index) => [
    "--drive_files_batch", "Content-Type: application/http", `Content-ID: <response-item-${index}>`, "",
    file ? "HTTP/1.1 200 OK" : "HTTP/1.1 404 Not Found", "Content-Type: application/json", "",
    JSON.stringify(file ?? {}),
  ].join("\r\n"));
  return new Response(`${parts.join("\r\n")}\r\n--drive_files_batch--\r\n`, {
    headers: { "Content-Type": "multipart/mixed; boundary=drive_files_batch" },
  });
}

/** A request held until the test releases it. */
export type Hold = { reached: Promise<void>; release(): void };

export class DriveFiles implements ProviderFake {
  readonly files: Map<string, FakeDriveFile>;
  /** Every request, as `GET <path>`, `BATCH <ids>` or `SHORTCUTS <folder id>`. */
  readonly requests: string[] = [];
  #held?: { reach(): void; released: Promise<void> };

  constructor(files: Record<string, FakeDriveFile>) {
    this.files = new Map(Object.entries(files));
  }

  /** Holds the next batched scope read open until released. */
  holdNextBatch(): Hold {
    let reached = Promise.withResolvers<void>();
    let released = Promise.withResolvers<void>();
    this.#held = { reach: reached.resolve, released: released.promise };
    return { reached: reached.promise, release: released.resolve };
  }

  /** The batched scope reads made, each as the IDs it asked for. */
  batches(): string[][] {
    return this.requests.filter(request => request.startsWith("BATCH "))
      .map(request => request.slice("BATCH ".length).split(","));
  }

  async handle(request: Request): Promise<Response | undefined> {
    let url = new URL(request.url);
    if (url.hostname !== "www.googleapis.com") return undefined;
    if (url.pathname === "/drive/v3/about") {
      return Response.json({ user: { permissionId: "perm-A", emailAddress: "me@example.com" } });
    }
    if (url.pathname === "/batch/drive/v3") {
      let ids = batchIds(new TextDecoder().decode(await request.arrayBuffer()));
      this.requests.push(`BATCH ${ids.join(",")}`);
      let held = this.#held;
      if (held) {
        this.#held = undefined;
        held.reach();
        await held.released;
      }
      return batchAnswer(ids.map(id => {
        let file = this.files.get(id);
        return file && this.#json(id, file);
      }));
    }
    // A folder binding's lookup of a shortcut to a file that is not its child: the folder's
    // untrashed shortcuts.
    let query = url.searchParams.get("q") ?? "";
    if (url.pathname === "/drive/v3/files" && query.includes(SHORTCUT_MIME)) {
      let parent = /'([^']+)' in parents/.exec(query)?.[1] ?? "";
      this.requests.push(`SHORTCUTS ${parent}`);
      let files = [...this.files].filter(([, file]) => file.mimeType === SHORTCUT_MIME &&
        !file.trashed && file.parents.includes(parent));
      return Response.json({ files: files.map(([id, file]) => this.#json(id, file)) });
    }
    let match = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (!match) return undefined;
    this.requests.push(`GET ${url.pathname}`);
    let fileId = decodeURIComponent(match[1]);
    let file = this.files.get(fileId);
    if (!file) {
      return Response.json({
        error: { code: 404, message: `File not found: ${fileId}.`, errors: [{ reason: "notFound" }] },
      }, { status: 404 });
    }
    return Response.json(this.#json(fileId, file));
  }

  #json(id: string, file: FakeDriveFile) {
    let folder = file.mimeType === FOLDER_MIME;
    let canEdit = typeof file.canEdit === "function" ? file.canEdit() : file.canEdit ?? true;
    return {
      id, name: file.name, mimeType: file.mimeType, modifiedTime: "2026-10-20T09:00:00Z",
      parents: file.parents, trashed: file.trashed ?? false,
      capabilities: {
        canListChildren: folder, canComment: file.canComment ?? !folder, canEdit, canShare: true,
        canAddChildren: folder, canMoveItemWithinDrive: true, canCopy: !folder,
      },
    };
  }
}
