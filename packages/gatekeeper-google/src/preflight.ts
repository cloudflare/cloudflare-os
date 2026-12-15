import type { AccessDescription, AccessPrincipal, AccessPurpose, ResourceAccess } from "@gadgets/workshop-shared/gatekeeper";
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
async function readAudience(
  drive: DriveApi, fileId: string, purpose: AccessPurpose, selfPermissionId?: Promise<string | undefined>,
): Promise<{ access: ResourceAccess; hasMetadataView?: boolean }> {
  let principals: AccessPrincipal[] = [];
  let hasMetadataView = false;
  let sawFileGrant = false;
  let incomplete = false;
  let pageToken: string | undefined;
  let me: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    // A failed continuation leaves pageToken set: keep earlier grants as an incomplete list.
    let result = await drive.listPermissions(fileId, {
      pageToken, includePublished: purpose === "disclosure",
    }).catch(() => undefined);
    if (!result) break;
    if (page === 0 && selfPermissionId) me = await selfPermissionId;
    if (result.hasMetadataView) hasMetadataView = true;
    if (result.permissions.some(grant => !grant.deleted)) sawFileGrant = true;
    // Include possible publications regardless of which tab changed or whether republishing
    // is automatic. Published readers need not be able to open the original document.
    let grants = result.publishedReaders?.length
      ? [...result.permissions, ...result.publishedReaders] : result.permissions;
    for (let grant of grants) {
      if (grant.deleted) continue;
      if (grant.type === "anyone") {
        return { access: { kind: "principals", principals: [{ kind: "everyone" }] } };
      }
      // Drive encodes Workspace target audiences as synthetic domains, not email domains.
      if (grant.type === "domain" && grant.domain && !grant.domain.toLowerCase().endsWith(".audience.googledomains.com")) {
        principals.push({ kind: "domain", domain: grant.domain });
      } else if (grant.type === "user" && grant.emailAddress) {
        principals.push({
          kind: "email", email: grant.emailAddress,
          ...(me && "id" in grant && grant.id === me ? { isConnectedAccount: true } : {}),
        });
      } else if (grant.type === "group" && grant.emailAddress) {
        principals.push({ kind: "group", email: grant.emailAddress });
      } else {
        incomplete = true;
      }
    }
    pageToken = result.nextPageToken;
    if (!pageToken) break;
  }
  // Seeing only publication grants doesn't establish who can read the original.
  if (!principals.length) return { access: { kind: "unknown" } };
  return { hasMetadataView, access: {
    kind: "principals", principals, ...(incomplete || pageToken || !sawFileGrant ? { incomplete: true } : {}),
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
  purpose: AccessPurpose = "observation",
): Promise<AccessDescription> {
  if (purpose !== "observation" && purpose !== "disclosure") return {};
  if (bound?.fileId === UNCREATED_FILE_ID) return {};
  // A folder's listing is not a destination for an in-place content edit. Only describe
  // the affected files, never infer the audience of a child or a new file from its folder.
  if (purpose === "disclosure" && bound?.kind === "folder") bound = undefined;
  let files = new Map<string, FileSubresource>();
  if (bound) files.set(bound.fileId, bound);
  let requested = new Map<string, FileSubresource>();
  for (let id of ids) {
    let file: FileSubresource;
    try { file = parseFileSubresource(id); } catch { continue; }
    if (file.fileId === UNCREATED_FILE_ID) continue;
    if (purpose === "disclosure" && file.kind === "folder") continue;
    // Grants can overestimate exposure but cannot prove canDownload. The separate drive/file
    // requirement recorded on open can still establish a denial for observer preflight.
    if (purpose === "observation" && file.kind === "content") continue;
    let known = files.has(file.fileId);
    if (!known && files.size >= MAX_FILES) continue;
    // A folder listing gives a more specific link than an earlier metadata read of the same ID.
    if (!known || file.kind === "folder") files.set(file.fileId, file);
    requested.set(id, file);
  }

  let drive = new DriveApi(getToken);
  // Look up the connected Drive account once in parallel with permission reads so disclosure
  // callers can distinguish the connected account from other principals even when its email
  // differs from the Workshop account.
  let selfPermissionId = purpose === "disclosure" && files.size > 0
    ? drive.getAccountIdentity().then(identity => identity.permissionId, () => undefined)
    : undefined;
  let results = new Map(await mapWithConcurrency([...files.values()], DEFAULT_CONCURRENCY, async file => {
    return [file.fileId, {
      ...await readAudience(drive, file.fileId, purpose, selfPermissionId), url: fileUrl(file),
    }] as const;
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
    ...(purpose === "disclosure" && { purpose }),
    ...(binding && { bindingAccess: binding.access, url: binding.url }),
    subresources: Array.from(requested, ([subresourceId, file]) => ({ subresourceId, ...describe(file) })),
  };
}
