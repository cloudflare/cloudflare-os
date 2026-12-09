// The subresource IDs Google Drive, Docs, Sheets, Slides and Forms reads report, shared by those
// gatekeepers and by the UserAccount that checks an observer against them.
//
// Each names the file a read returned data from, as the API that read it names that file:
//   - `drive/file/<fileId>`: a Drive file's metadata, which an observer's own account may see when
//     Drive lets it see the file.
//   - `drive/content/<fileId>`: a Drive file's content, its bytes or a PDF's text, which an
//     observer's own account may see only when Drive lets it download the file: an owner or
//     administrator can stop viewers downloading a file they can still see.
//   - `drive/folder/<folderId>`: that a Drive folder's children can be listed, which only an
//     observer whose own account can list them may see. A folder is a Drive file with the same ID,
//     so the kind is what tells this check from the one above.
//   - `docs/document/<documentId>`, `sheets/spreadsheet/<spreadsheetId>` and
//     `slides/presentation/<presentationId>`: a native file's metadata or content, which an
//     observer's own account may see when that API opens the file for it. Google shares a file as a
//     whole, so one ID covers every tab, worksheet or slide.
//   - `forms/form/<formId>`: a Google Form's questions and its responses, which an observer's own
//     account may see when the Forms API both opens the form and lists its responses for it. Only
//     a form's editors can do either; one who can only respond can do neither.
//
// Imports neither google.ts nor the gatekeeper modules that report these IDs.

import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { DriveObservation } from "./drive-observers";

/** The namespace of the Drive subresource IDs: files and folders. */
export const DRIVE_SUBRESOURCE_NAMESPACE = "drive";
/** The namespace of the Google Docs subresource IDs. */
export const DOCS_SUBRESOURCE_NAMESPACE = "docs";
/** The namespace of the Google Sheets subresource IDs. */
export const SHEETS_SUBRESOURCE_NAMESPACE = "sheets";
/** The namespace of the Google Slides subresource IDs. */
export const SLIDES_SUBRESOURCE_NAMESPACE = "slides";
/** The namespace of the Google Forms subresource IDs. */
export const FORMS_SUBRESOURCE_NAMESPACE = "forms";

/** A native file: what a Docs, Sheets, Slides or Forms read reads, as that API names the file. */
export type NativeFileSubresource = {
  kind: "document" | "spreadsheet" | "presentation" | "form";
  fileId: string;
};

/** What Drive itself answers for: a file's metadata, a listable folder, or a file's content. */
export type DriveUnit = DriveObservation | { kind: "content"; fileId: string };

/** What a Drive, Docs, Sheets, Slides or Forms subresource ID names: a Drive unit, or a native file. */
export type FileSubresource = DriveUnit | NativeFileSubresource;

/** The namespace and fragment name each kind of file subresource is spelled with. */
const SPELLINGS: Record<FileSubresource["kind"], { namespace: string; name: string }> = {
  file: { namespace: DRIVE_SUBRESOURCE_NAMESPACE, name: "file" },
  folder: { namespace: DRIVE_SUBRESOURCE_NAMESPACE, name: "folder" },
  content: { namespace: DRIVE_SUBRESOURCE_NAMESPACE, name: "content" },
  document: { namespace: DOCS_SUBRESOURCE_NAMESPACE, name: "document" },
  spreadsheet: { namespace: SHEETS_SUBRESOURCE_NAMESPACE, name: "spreadsheet" },
  presentation: { namespace: SLIDES_SUBRESOURCE_NAMESPACE, name: "presentation" },
  form: { namespace: FORMS_SUBRESOURCE_NAMESPACE, name: "form" },
};

const KINDS = Object.keys(SPELLINGS) as FileSubresource["kind"][];

/** The subresource ID a read reports for `resource`, such as `docs/document/<documentId>`. */
export function fileSubresourceId(resource: FileSubresource): string {
  let { namespace, name } = SPELLINGS[resource.kind];
  return formatSubresourceId({ namespace, fragments: [{ name, id: resource.fileId }] });
}

/** The subresource IDs of `resources`, each once, for one read that depends on all of them. */
export function fileSubresourceIds(resources: readonly FileSubresource[]): string[] {
  return [...new Set(resources.map(fileSubresourceId))];
}

/** What a {@link fileSubresourceId} ID names; throws for any other ID. */
export function parseFileSubresource(id: string): FileSubresource {
  let { namespace, fragments } = parseSubresourceId(id);
  if (fragments.length === 1) {
    let [{ name, id: fileId }] = fragments;
    let kind = KINDS.find(candidate =>
      SPELLINGS[candidate].namespace === namespace && SPELLINGS[candidate].name === name);
    if (kind) return { kind, fileId };
  }
  throw new Error("Not a Google Drive, Docs, Sheets, Slides or Forms subresource ID.");
}

/**
 * Refuses, for a binding's verifyObserverAccess(), every ID that names none of `kinds`: the IDs its
 * reads never report, which the account would otherwise check, since it checks those of every
 * Google gatekeeper.
 */
export function requireFileSubresources(
  subresources: readonly string[], kinds: readonly FileSubresource["kind"][],
): void {
  for (let id of subresources) {
    if (!kinds.includes(parseFileSubresource(id).kind)) {
      throw new Error("Not a subresource ID this Google binding reports.");
    }
  }
}
