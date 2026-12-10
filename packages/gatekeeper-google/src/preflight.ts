// Advisory owner-credential preflight helpers for Google resources.
// Never used for access control — runtime observer verification remains authoritative.

import type { PreflightResult } from "@gadgets/workshop-shared/gatekeeper";
import { CloudIdentityApi, CloudIdentityApiError } from "./cloud-identity-api";

type DrivePermission = {
  type?: string;
  emailAddress?: string;
  domain?: string;
  deleted?: boolean;
};

type DrivePermissionsResponse = {
  permissions?: DrivePermission[];
  nextPageToken?: string;
};

const DRIVE_PERMISSIONS_BASE = "https://www.googleapis.com/drive/v3/files";
const MAX_PERMISSION_PAGES = 5;

/**
 * Check whether each recipient email appears to have access to all `fileIds` using the owner's
 * Drive OAuth token via `files.permissions.list`.
 *
 * Returns `{ status: "unknown" }` whenever the owner is Viewer-only (403), permissions are
 * truncated/group-gated without direct match, or Drive fails — so unverifiable cases never
 * falsely block sharing.
 */
export async function checkDriveFilesPreflight(
  accessToken: string,
  fileIds: readonly string[],
  recipientEmails: readonly string[],
  shareUrl?: string,
): Promise<Record<string, PreflightResult>> {
  let normalized = recipientEmails.map(e => e.trim().toLowerCase()).filter(Boolean);
  let out: Record<string, PreflightResult> = {};
  if (normalized.length === 0) return out;
  if (fileIds.length === 0) {
    for (let email of normalized) out[email] = { status: "unknown" };
    return out;
  }

  // Track worst-case status per recipient across all required fileIds: denied > unknown > allowed.
  for (let email of normalized) out[email] = { status: "allowed" };

  for (let fileId of fileIds) {
    let perms = await listFilePermissions(accessToken, fileId);
    if (!perms) {
      for (let email of normalized) {
        if (out[email]!.status === "allowed") out[email] = { status: "unknown" };
      }
      continue;
    }

    let hasAnyone = false;
    let allowedDomains = new Set<string>();
    let allowedUsers = new Set<string>();
    let hasUnexpandedGroup = false;

    for (let p of perms.permissions) {
      if (p.deleted) continue;
      if (p.type === "anyone") hasAnyone = true;
      else if (p.type === "domain" && p.domain) allowedDomains.add(p.domain.toLowerCase());
      else if (p.type === "user" && p.emailAddress) allowedUsers.add(p.emailAddress.toLowerCase());
      else if (p.type === "group") hasUnexpandedGroup = true;
    }

    for (let email of normalized) {
      if (out[email]!.status === "denied") continue;
      let domain = email.includes("@") ? email.slice(email.indexOf("@") + 1) : "";
      if (hasAnyone || allowedUsers.has(email) || (domain && allowedDomains.has(domain))) {
        continue;
      }
      if (hasUnexpandedGroup || perms.truncated) {
        out[email] = { status: "unknown" };
      } else {
        out[email] = {
          status: "denied",
          reason: "Not listed in file sharing permissions.",
          ...(shareUrl ? { shareUrl } : {}),
        };
      }
    }
  }

  return out;
}

async function listFilePermissions(
  accessToken: string,
  fileId: string,
): Promise<{ permissions: DrivePermission[]; truncated: boolean } | null> {
  let permissions: DrivePermission[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < MAX_PERMISSION_PAGES; page++) {
    let url = new URL(`${DRIVE_PERMISSIONS_BASE}/${encodeURIComponent(fileId)}/permissions`);
    url.searchParams.set("supportsAllDrives", "true");
    url.searchParams.set("pageSize", "100");
    url.searchParams.set("fields", "nextPageToken,permissions(type,emailAddress,domain,deleted)");
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    let resp = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) return null; // 403 (Viewer-only), 404, 429, 5xx -> caller treats as "unknown"
    let data = await resp.json() as DrivePermissionsResponse;
    if (Array.isArray(data.permissions)) permissions.push(...data.permissions);
    if (!data.nextPageToken) return { permissions, truncated: false };
    pageToken = data.nextPageToken;
  }

  return { permissions, truncated: true };
}

/**
 * Advisory check for a Google Group binding via the owner's Cloud Identity token.
 * 403 ("Who can view members" excludes the owner) and transient errors map to `"unknown"`.
 */
export async function checkGoogleGroupPreflight(
  accessToken: string,
  groupName: string,
  recipientEmails: readonly string[],
): Promise<Record<string, PreflightResult>> {
  let api = new CloudIdentityApi(async () => accessToken);
  let normalized = recipientEmails.map(e => e.trim().toLowerCase()).filter(Boolean);
  let entries = await Promise.all(normalized.map(async (email): Promise<[string, PreflightResult]> => {
    try {
      let member = await api.isDirectMember(groupName, email);
      return [email, member ? { status: "allowed" } : { status: "denied", reason: "Not a direct member of this Google Group." }];
    } catch (err) {
      if (err instanceof CloudIdentityApiError && err.status === 403) {
        return [email, { status: "unknown", reason: "Group membership list is not visible to the owner." }];
      }
      return [email, { status: "unknown" }];
    }
  }));
  return Object.fromEntries(entries);
}
