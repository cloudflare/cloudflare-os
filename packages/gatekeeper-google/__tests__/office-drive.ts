// Google Drive as far as converting an Office file needs it, and as the pickers that offer that do.

import { vi } from "vitest";
import {
  GOOGLE_DOC_MIME_TYPE, GOOGLE_SHEET_MIME_TYPE, GOOGLE_SLIDES_MIME_TYPE,
} from "../src/drive-session";

/** What Google says when it will not touch an Office file; code must never repeat it. */
export const GOOGLE_TEXT = "This operation is not supported for this document. The document must not be an Office file.";

export type FakeFile = {
  id: string;
  name: string;
  mimeType: string;
  trashed?: boolean;
  parents?: string[];
  modifiedTime?: string;
  size?: string;
  canCopy?: boolean;
  createdTime?: string;
  /** Whether the account may edit it; a copy another user made reads as not. Defaults to true. */
  canEdit?: boolean;
  appProperties?: Record<string, string>;
};

const notFound = () =>
  Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });

/** A Drive that answers the requests a conversion or a picker makes, recording each. */
export class FakeDrive {
  files = new Map<string, FakeFile>();
  /** Folders the account may add to. Of the rest it sees only those named `readonly` or `read-only`. */
  writableFolders = new Set<string>();
  maxImportSizes: Record<string, string> = {
    [GOOGLE_DOC_MIME_TYPE]: "10485760",
    [GOOGLE_SHEET_MIME_TYPE]: "104857600",
    [GOOGLE_SLIDES_MIME_TYPE]: "104857600",
  };
  /** The ID the next copy gets. */
  nextCopyId = "copy-1";
  copyFailure: { status: number; reason: string } | undefined;
  readonly requests: { method: string; url: URL; body?: any }[] = [];

  constructor(...files: FakeFile[]) {
    for (let file of files) this.files.set(file.id, file);
  }

  get copies() {
    return this.requests.filter(request => request.method === "POST");
  }

  install(): this {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      let url = new URL(input instanceof Request ? input.url : String(input));
      let method = init?.method ?? "GET";
      let body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      this.requests.push({ method, url, ...(body === undefined ? {} : { body }) });
      return this.#answer(method, url, body);
    }));
    return this;
  }

  #answer(method: string, url: URL, body: any): Response {
    if (url.hostname !== "www.googleapis.com") throw new Error(`Unexpected request: ${url}`);
    let path = url.pathname.replace("/drive/v3", "");
    if (path === "/about") return Response.json({ maxImportSizes: this.maxImportSizes });
    if (path === "/files") {
      let q = url.searchParams.get("q") ?? "";
      let sourceId = /appProperties has \{ key='gadgetsConvertedFrom' and value='([^']+)' \}/.exec(q)?.[1];
      let files = [...this.files.values()].filter(file => sourceId === undefined
        ? q.includes(`mimeType = '${file.mimeType}'`)
        : file.appProperties?.gadgetsConvertedFrom === sourceId && !file.trashed);
      return Response.json({ files: files.map(file => this.#fields(file)) });
    }
    let copy = /^\/files\/([^/]+)\/copy$/.exec(path);
    if (copy && method === "POST") {
      if (this.copyFailure) {
        let { status, reason } = this.copyFailure;
        return Response.json({ error: { code: status, message: GOOGLE_TEXT, errors: [{ reason, message: GOOGLE_TEXT }] } }, { status });
      }
      let made: FakeFile = {
        id: this.nextCopyId, name: body.name, mimeType: body.mimeType, trashed: false,
        parents: body.parents, createdTime: "2026-10-15T10:00:00.000Z",
        appProperties: body.appProperties,
      };
      this.files.set(made.id, made);
      return Response.json(this.#fields(made));
    }
    let id = /^\/files\/([^/]+)$/.exec(path)?.[1];
    if (id !== undefined && url.searchParams.get("fields") === "capabilities(canAddChildren)") {
      let canAddChildren = this.writableFolders.has(id);
      return canAddChildren || /^read-?only/.test(id) ? Response.json({ capabilities: { canAddChildren } }) : notFound();
    }
    let file = id === undefined ? undefined : this.files.get(id);
    return file ? Response.json(this.#fields(file)) : notFound();
  }

  #fields(file: FakeFile) {
    return {
      id: file.id, name: file.name, mimeType: file.mimeType, trashed: file.trashed ?? false,
      parents: file.parents, createdTime: file.createdTime, modifiedTime: file.modifiedTime,
      size: file.size, appProperties: file.appProperties,
      capabilities: { canCopy: file.canCopy ?? true, canEdit: file.canEdit ?? true },
    };
  }
}
