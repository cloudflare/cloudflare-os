import type { AccessDescription, AccessPrincipal, ResourceAccess } from "@gadgets/workshop-shared/gatekeeper";
import type { AccessTokenProvider } from "./auth-retry";
import { UNCREATED_FILE_ID } from "./creation";
import { DriveApi } from "./drive-api";
import { parseFileSubresource, type FileSubresource } from "./file-subresources";
import { DEFAULT_CONCURRENCY, mapWithConcurrency } from "./observers";
import { driveResourceUrl, nativeFileUrl } from "./resources";

const MAX_FILES = 20;
const MAX_PAGES = 5;

// Every Drive role confers read access. Discovery is immaterial for a known ID; like other
// conditions (e.g. a link requiring a resource key), actual access is checked on open.
async function readAudience(drive: DriveApi, fileId: string): Promise<ResourceAccess> {
  let principals: AccessPrincipal[] = [];
  let incomplete = false;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    // A failed continuation leaves pageToken set: keep earlier grants as an incomplete list.
    let result = await drive.listPermissions(fileId, { pageToken }).catch(() => undefined);
    if (!result) break;
    for (let grant of result.permissions) {
      if (grant.deleted) continue;
      if (grant.type === "anyone") return { kind: "public" };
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
  if (!principals.length) return { kind: "unknown" };
  return { kind: "principals", principals, ...(incomplete || pageToken ? { incomplete: true } : {}) };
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
  let requested = new Map<string, string>();
  for (let id of ids) {
    let file: FileSubresource;
    try { file = parseFileSubresource(id); } catch { continue; }
    // The ACL cannot prove canDownload. Leave content unknown; the separate drive/file
    // requirement recorded on open can still establish a denial.
    if (file.kind === "content" || file.fileId === UNCREATED_FILE_ID) continue;
    if (!files.has(file.fileId)) {
      if (files.size >= MAX_FILES) continue;
      files.set(file.fileId, file);
    }
    requested.set(id, file.fileId);
  }

  let drive = new DriveApi(getToken);
  let results = new Map(await mapWithConcurrency([...files.values()], DEFAULT_CONCURRENCY, async file => {
    return [file.fileId, { access: await readAudience(drive, file.fileId), url: fileUrl(file) }] as const;
  }));
  let binding = bound && results.get(bound.fileId);
  return {
    ...(binding && { bindingAccess: binding.access, url: binding.url }),
    subresources: Array.from(requested, ([subresourceId, id]) => ({ subresourceId, ...results.get(id)! })),
  };
}
