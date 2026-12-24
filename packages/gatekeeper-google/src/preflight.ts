import type { AccessDescription, AccessPrincipal, ResourceAccess } from "@gadgets/workshop-shared/gatekeeper";
import { mapLimit } from "@gadgets/gatekeeper-kit/observers";
import type { AccessTokenProvider } from "./auth-retry";
import { UNCREATED_FILE_ID } from "./creation";
import { DriveApi } from "./drive-api";
import { parseFileSubresource, type FileSubresource } from "./file-subresources";
import { DEFAULT_CONCURRENCY } from "./observers";
import { obsContext } from "./observability";
import { driveResourceUrl, nativeFileUrl, type parseResourceUrl } from "./resources";

const logger = obsContext.createLogger({ component: "gatekeeper.google.preflight", vendorId: "google" });

const MAX_FILES = 20;
const MAX_PAGES = 5;

// Every Drive role confers read access. Discovery is immaterial for a known ID; like other
// conditions (e.g. a link requiring a resource key), actual access is checked on open.
async function readAudience(drive: DriveApi, fileId: string)
    : Promise<{ access: ResourceAccess; hasMetadataView?: boolean }> {
  let principals: AccessPrincipal[] = [];
  let hasMetadataView = false;
  let incomplete = false;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    // A failed continuation leaves pageToken set: keep earlier grants as an incomplete list.
    let result = await drive.listPermissions(fileId, { pageToken }).catch((error: unknown) => {
      // Read as unknown, which warns of nothing: logged so that a check that never ran can be seen.
      // Debug, as an account that may not read a file's sharing is ordinary. Log bounded metadata
      // only — token refresh errors can carry OAuth response text in error.message.
      let httpStatus = typeof (error as { status?: unknown })?.status === "number"
        ? (error as { status: number }).status
        : undefined;
      logger.debug("could not read Drive permissions for an access check", {
        event: "preflight.permissions.failed",
        page,
        failure: error instanceof Error ? error.name : typeof error,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      });
      return undefined;
    });
    if (!result) break;
    if (result.hasMetadataView) hasMetadataView = true;
    for (let grant of result.permissions) {
      if (grant.deleted) continue;
      if (grant.type === "anyone") {
        return { access: { kind: "principals", principals: [{ kind: "everyone" }] } };
      }
      // Drive encodes Workspace target audiences as synthetic domains, not email domains.
      if (grant.type === "domain" && grant.domain && !grant.domain.toLowerCase().endsWith(".audience.googledomains.com")) {
        principals.push({ kind: "domain", domain: grant.domain });
      } else if ((grant.type === "user" || grant.type === "group") && grant.emailAddress) {
        principals.push({ kind: grant.type === "user" ? "email" : "group", email: grant.emailAddress });
      } else {
        incomplete = true;
      }
    }
    pageToken = result.nextPageToken;
    if (!pageToken) break;
  }
  // A viewer may not see a usable permission list at all.
  if (!principals.length) return { access: { kind: "unknown" } };
  return { hasMetadataView, access: {
    kind: "principals", principals, ...(incomplete || pageToken ? { incomplete: true } : {}),
  } };
}

function fileUrl({ kind, fileId }: FileSubresource): string {
  switch (kind) {
    case "document": return nativeFileUrl("doc", fileId);
    case "spreadsheet": return nativeFileUrl("sheets", fileId);
    case "presentation": return nativeFileUrl("slides", fileId);
    case "folder": return driveResourceUrl({ kind: "driveFolder", folderId: fileId });
    default: return driveResourceUrl({ kind: "driveFile", fileId });
  }
}

/** Describe a bound file even before its first read, plus each distinct file in the ledger. */
export async function describeDriveAccess(
  getToken: AccessTokenProvider, bound: FileSubresource | undefined, ids: string[],
): Promise<AccessDescription> {
  if (bound?.fileId === UNCREATED_FILE_ID) return {};
  let files = new Map<string, FileSubresource>();
  if (bound) files.set(bound.fileId, bound);
  let requested = new Map<string, FileSubresource>();
  for (let id of ids) {
    let file: FileSubresource;
    try { file = parseFileSubresource(id); } catch { continue; }
    // The ACL cannot prove canDownload. Leave content unknown; the separate drive/file
    // requirement recorded on open can still establish a denial.
    if (file.kind === "content" || file.fileId === UNCREATED_FILE_ID) continue;
    let known = files.has(file.fileId);
    if (!known && files.size >= MAX_FILES) continue;
    // A folder listing gives a more specific link than an earlier metadata read of the same ID.
    if (!known || file.kind === "folder") files.set(file.fileId, file);
    requested.set(id, file);
  }

  let drive = new DriveApi(getToken);
  let results = new Map(await mapLimit([...files.values()], DEFAULT_CONCURRENCY, async file => {
    return [file.fileId, { ...await readAudience(drive, file.fileId), url: fileUrl(file) }] as const;
  }));
  // One folder can appear as both a metadata read and a listing. Only the former can be
  // satisfied by a metadata-only grant, even though they share the same permissions lookup.
  function describe(file: FileSubresource) {
    let { access, hasMetadataView, url } = results.get(file.fileId)!;
    if (file.kind === "file" && hasMetadataView && access.kind === "principals") {
      access = { ...access, incomplete: true };
    }
    return { access, url };
  }
  let binding = bound && describe(bound);
  return {
    ...(binding && { bindingAccess: binding.access, url: binding.url }),
    subresources: Array.from(requested, ([subresourceId, file]) => ({ subresourceId, ...describe(file) })),
  };
}

/** Pre-connect audience for a parsed Google resource URL before a gatekeeper facet exists. */
export async function describeParsedResourceAccess(
  getToken: AccessTokenProvider,
  target: ReturnType<typeof parseResourceUrl>,
): Promise<AccessDescription | undefined> {
  let bound: FileSubresource | undefined;
  switch (target.kind) {
    case "doc": bound = { kind: "document", fileId: target.documentId }; break;
    case "sheets": bound = { kind: "spreadsheet", fileId: target.spreadsheetId }; break;
    case "slides": bound = { kind: "presentation", fileId: target.presentationId }; break;
    case "driveFile":
      if (target.fileId === "root") return undefined;
      bound = { kind: "file", fileId: target.fileId };
      break;
    case "driveFolder":
      // Match readFolderRoot(): never probe the account-relative Drive root alias.
      if (target.folderId === "root") return undefined;
      bound = { kind: "folder", fileId: target.folderId };
      break;
    default: return undefined;
  }
  return describeDriveAccess(getToken, bound, []);
}
