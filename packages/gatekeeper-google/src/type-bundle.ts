/** Module-only prefix of the Google Docs declaration. */
export const DOCS_TYPES_MODULE_PREFIX =
  'import type { DocSuggestion, DriveComment, DriveCommentReply } from "./comment-types";\n' +
  'import type { GoogleDocReadSession } from "./docs-read-types";\n' +
  'export type { DocMetadata, GoogleDocReadSession, GoogleDocTab } from "./docs-read-types";\n\n';

/** Module-only prefix of the read-only Google Drive declaration. */
export const DRIVE_READ_TYPES_MODULE_PREFIX =
  'import type { DriveComment } from "./comment-types";\n' +
  'import type { GoogleDocReadSession } from "./docs-read-types";\n' +
  'import type { GoogleSpreadsheetReadSession } from "./sheets-read-types";\n' +
  'import type { GooglePresentationReadSession } from "./slides-read-types";\n' +
  'export type * from "./comment-types";\n\n';

/** Module-only prefix of the read and write Google Drive declaration. */
export const DRIVE_TYPES_MODULE_PREFIX =
  'import type { DocSuggestion, DriveComment, DriveCommentReply } from "./comment-types";\n' +
  "import type {\n" +
  "  DriveEntry, DriveExportFormat, GoogleDriveFolderReadSession, GoogleDriveReadSession,\n" +
  '} from "./drive-read-types";\n' +
  'import type { GoogleDocEditSession } from "./docs-types";\n' +
  'import type { GoogleSpreadsheetSession } from "./sheets-types";\n' +
  'import type { GooglePresentationSession } from "./slides-types";\n' +
  'export type * from "./drive-read-types";\n\n';

/** Module-only prefix of the Gmail declaration; the flat vendor bundle gets RpcStub from chat-types instead. */
export const GMAIL_TYPES_MODULE_PREFIX = 'import type { RpcStub } from "cloudflare:workers";\n\n';

/** Module-only prefix of the Google Groups declaration; the flat vendor bundle gets RpcTarget from chat-types instead. */
export const GROUPS_TYPES_MODULE_PREFIX = 'import type { RpcTarget } from "cloudflare:workers";\n\n';

/** Module-only prefix of the Google Group connection's declaration, which builds on Gmail's and Groups'. */
export const GOOGLE_GROUP_TYPES_MODULE_PREFIX =
  'import type { RpcTarget } from "cloudflare:workers";\n' +
  'import type { GmailGroupSession } from "./types";\n' +
  'import type { GoogleGroup } from "./groups-types";\n\n';

/** Module-only prefix of the Google Slides declaration. */
export const SLIDES_TYPES_MODULE_PREFIX =
  "import type {\n" +
  "  GooglePresentationReadSession, ParagraphFormat, PresentationInfo, SlideBounds, SlideColor,\n" +
  "  ThemeColorName,\n" +
  '} from "./slides-read-types";\n' +
  'export type * from "./slides-read-types";\n\n';

/** Module-only prefix of the declaration of what renders a Google Slides presentation. */
export const SLIDES_RENDERING_TYPES_MODULE_PREFIX =
  "import type {\n" +
  "  DashStyle, ParagraphFormat, SlideBounds, SlidePoint, TextLink,\n" +
  '} from "./slides-read-types";\n\n';

/** Module-only prefix of the Google Sheets declaration. */
export const SHEETS_TYPES_MODULE_PREFIX =
  "import type {\n" +
  "  GoogleSpreadsheetReadSession, SheetBorder, SheetColor, SheetNumberFormat, SpreadsheetSheetInfo,\n" +
  '} from "./sheets-read-types";\n' +
  'export type * from "./sheets-read-types";\n\n';

/** Module-only prefix of the declaration of what renders a Google Sheets spreadsheet. */
export const SHEETS_RENDERING_TYPES_MODULE_PREFIX =
  'import type { SheetCellFormat, SpreadsheetSheetInfo } from "./sheets-read-types";\n' +
  'import type { SheetCellInput } from "./sheets-types";\n\n';

/** Remove a declaration's expected module prefix before adding it to the flat agent type bundle. */
export function stripTypeModulePrefix(source: string, prefix: string): string {
  if (!source.startsWith(prefix)) {
    throw new Error("Agent type declaration has an unexpected module prefix.");
  }
  return source.slice(prefix.length);
}

/** One top-level declaration of a `.d.ts`: the name it declares, and its text with its doc comment. */
type Declaration = { name: string; text: string[] };

/**
 * The top-level declarations of `code`, a `.d.ts` of `export type` and `export interface`
 * declarations with its module prefix stripped. A doc comment directly above a declaration is part
 * of it; any other comment, such as a section heading, is dropped.
 */
function declarationsOf(code: string): Declaration[] {
  const declarations: Declaration[] = [];
  let comment: string[] = [];
  let inComment = false;
  let current: Declaration | undefined;
  for (const line of code.split("\n")) {
    const start = /^export (?:type|interface) (\w+)/.exec(line);
    if (start) {
      current = { name: start[1]!, text: [...comment, line] };
      declarations.push(current);
      comment = [];
    } else if (inComment || /^(\/\*\*|\/\/)/.test(line)) {
      // A comment at the top level, which belongs to the declaration it is directly above.
      current = undefined;
      comment.push(line);
      inComment = line.startsWith("//") ? false : !line.includes("*/");
    } else if (line.trim() === "") {
      comment = [];
    } else if (current) {
      current.text.push(line);
    } else {
      throw new Error(`Agent type declaration has a top-level line outside any declaration: ${line}`);
    }
  }
  return declarations;
}

/**
 * The declarations of `files` (see declarationsOf) that `roots` reach, in file order: what a binding
 * that exposes only those needs of declarations written for several, as its agent's types. A
 * declaration is reached when its name appears as a word in one that is, so one named only in a
 * comment is kept too, and one that is used is never left out; every declaration of a reached name
 * is kept, as interfaces of one name merge.
 */
export function reachedDeclarations(files: readonly string[], roots: readonly string[]): string {
  const declarations = files.flatMap(declarationsOf);
  const names = new Set(declarations.map(declaration => declaration.name));
  const reached = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (reached.has(name)) continue;
    if (!names.has(name)) throw new Error(`Agent types declare no ${name}.`);
    reached.add(name);
    for (const declaration of declarations) {
      if (declaration.name !== name) continue;
      for (const word of declaration.text.join("\n").match(/\b[A-Z]\w*\b/g) ?? []) {
        if (names.has(word) && !reached.has(word)) pending.push(word);
      }
    }
  }
  return declarations.filter(declaration => reached.has(declaration.name))
    .map(declaration => declaration.text.join("\n")).join("\n\n") + "\n";
}
