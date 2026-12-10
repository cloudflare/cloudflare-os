/**
 * Advisory share-preflight checks for Google gatekeepers.
 *
 * Uses ONLY the connection owner's own credentials to produce UI hints for the sharer
 * (never used for access control — runtime observer verification remains authoritative).
 * Any ambiguity (Viewer 403 on permissions.list, unexpanded group permissions, truncated
 * permission lists, Cloud Identity 403/404) returns `"unknown"` so sharing is never
 * falsely blocked.
 */

import type { PreflightResult } from "@gadgets/workshop-shared/gatekeeper";
import { CloudIdentityApi, CloudIdentityApiError } from "./cloud-identity-api";
import {
  DriveApi,
  DriveApiRequestError,
  type DrivePermissionRecord,
} from "./drive-api";

const MAX_PERMISSION_PAGES = 5;
const FILE_CHECK_CONCURRENCY = 5;

function normalizeEmails(recipientEmails: readonly string[]): string[] {
  let seen = new Set<string>();
  let out: string[] = [];
  for (let raw of recipientEmails) {
    let email = raw.trim().toLowerCase();
    // Filter out empty or non-email strings (also excludes prototype keys like "__proto__").
    if (email && email.includes("@") && !seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  return out;
}

/** Combine two per-file verdicts using precedence: `denied` > `unknown` > `allowed`. */
function mergeVerdict(current: PreflightResult, next: PreflightResult): PreflightResult {
  if (current.status === "denied") return current;
  if (next.status === "denied") return next;
  if (current.status === "unknown" || next.status === "unknown") {
    return current.status === "unknown" ? current : next;
  }
  return { status: "allowed" };
}

type FilePermissionsOutcome =
  | { kind: "ok"; permissions: DrivePermissionRecord[]; truncated: boolean }
  | { kind: "unreadable" };

async function listDriveFilePermissions(
  drive: DriveApi,
  fileId: string,
): Promise<FilePermissionsOutcome> {
  let permissions: DrivePermissionRecord[] = [];
  let pageToken: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_PERMISSION_PAGES; page++) {
    try {
      let res = await drive.listPermissions(fileId, pageToken ? { pageToken } : {});
      permissions.push(...res.permissions);
      if (!res.nextPageToken) break;
      pageToken = res.nextPageToken;
      if (page === MAX_PERMISSION_PAGES - 1) truncated = true;
    } catch (err) {
      // Viewers on a file (or missing drive metadata scope) get 403/404 from permissions.list.
      if (err instanceof DriveApiRequestError && (err.status === 403 || err.status === 404)) {
        return { kind: "unreadable" };
      }
      throw err;
    }
  }
  return { kind: "ok", permissions, truncated };
}

function evaluateEmailAgainstPermissions(
  email: string,
  permissions: readonly DrivePermissionRecord[],
  truncated: boolean,
  shareUrl?: string,
): PreflightResult {
  let domain = email.includes("@") ? email.slice(email.indexOf("@") + 1) : "";
  let hasGroupPermission = false;

  for (let perm of permissions) {
    if (perm.deleted) continue;
    if (perm.type === "anyone") return { status: "allowed" };
    if (perm.type === "domain" && perm.domain && perm.domain.toLowerCase() === domain) {
      return { status: "allowed" };
    }
    if (perm.type === "user" && perm.emailAddress && perm.emailAddress.toLowerCase() === email) {
      return { status: "allowed" };
    }
    if (perm.type === "group") {
      hasGroupPermission = true;
    }
  }

  // Without expanding group memberships (or when permission pagination truncated),
  // we cannot prove the recipient lacks access — degrade cleanly to unknown.
  if (hasGroupPermission || truncated) {
    return { status: "unknown" };
  }
  return {
    status: "denied",
    reason: "Not shared with this person in Google Drive.",
    ...(shareUrl ? { shareUrl } : {}),
  };
}

/**
 * Advisory preflight for one or more Google Drive / Docs / Sheets / Slides file IDs.
 * Uses `DriveApi.listPermissions()` (which validates each `fileId` via `requireDriveFileId`
 * and parses responses with `parsePermission`) with bounded concurrency across files.
 */
export async function checkDriveFilesPreflight(
  accessToken: string,
  fileIds: readonly string[],
  recipientEmails: readonly string[],
  shareUrl?: string,
): Promise<Record<string, PreflightResult>> {
  let emails = normalizeEmails(recipientEmails);
  if (emails.length === 0) return {};

  let verdicts = new Map<string, PreflightResult>();
  if (fileIds.length === 0) {
    for (let email of emails) verdicts.set(email, { status: "unknown" });
    return Object.fromEntries(verdicts);
  }

  let drive = new DriveApi(async () => accessToken);
  for (let email of emails) verdicts.set(email, { status: "allowed" });

  // Fetch permissions in bounded concurrent batches instead of serially.
  for (let i = 0; i < fileIds.length; i += FILE_CHECK_CONCURRENCY) {
    let batch = fileIds.slice(i, i + FILE_CHECK_CONCURRENCY);
    let outcomes = await Promise.all(
      batch.map((fileId) => listDriveFilePermissions(drive, fileId)),
    );
    for (let outcome of outcomes) {
      for (let email of emails) {
        let next: PreflightResult = outcome.kind === "unreadable"
          ? { status: "unknown" }
          : evaluateEmailAgainstPermissions(email, outcome.permissions, outcome.truncated, shareUrl);
        verdicts.set(email, mergeVerdict(verdicts.get(email)!, next));
      }
    }
  }

  return Object.fromEntries(verdicts);
}

/**
 * Advisory preflight for a Google Group binding using Cloud Identity `checkTransitiveMembership` /
 * direct membership check with the owner's token. 403/404 degrades to `unknown`.
 */
export async function checkGoogleGroupPreflight(
  accessToken: string,
  groupName: string,
  recipientEmails: readonly string[],
): Promise<Record<string, PreflightResult>> {
  let api = new CloudIdentityApi(async () => accessToken);
  let emails = normalizeEmails(recipientEmails);
  let verdicts = new Map<string, PreflightResult>();

  await Promise.all(emails.map(async (email) => {
    try {
      let member = await api.isDirectMember(groupName, email);
      verdicts.set(
        email,
        member
          ? { status: "allowed" }
          : { status: "denied", reason: "Not a direct member of this Google Group." },
      );
    } catch (err) {
      if (err instanceof CloudIdentityApiError && (err.status === 403 || err.status === 404)) {
        verdicts.set(email, {
          status: "unknown",
          reason: "Group membership list is not visible to the owner.",
        });
        return;
      }
      throw err;
    }
  }));

  return Object.fromEntries(verdicts);
}
