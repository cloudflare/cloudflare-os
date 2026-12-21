// Configuration for sign-in via authentication gatekeepers (an optional, additive login feature).
//
// Authentication is provided by gatekeepers (e.g. "google", "github", "cloudflare") that advertise
// `providesAuth`. A deployment opts specific gatekeepers into the login UI via the AUTH_GATEKEEPERS
// allowlist (comma-separated vendor ids). When set, each listed, auth-capable gatekeeper gets a
// "Continue with ..." button alongside the normal username/password form (unless password auth is
// disabled). All OFF by default.

import { createWorkshopLogger } from "../observability";

const logger = createWorkshopLogger("workshop.auth");

/**
 * Parse the AUTH_GATEKEEPERS allowlist into a list of gatekeeper vendor ids (lowercased). These are
 * the gatekeepers permitted to drive sign-in; a vendor must also actually advertise `providesAuth`
 * to be offered. Empty when unset.
 */
export function getAuthGatekeeperAllowlist(env: Cloudflare.Env): string[] {
  const raw = (env as { AUTH_GATEKEEPERS?: string }).AUTH_GATEKEEPERS;
  if (!raw) return [];
  return raw.split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
}

/** Whether the deployment has opted any gatekeeper into sign-in. */
export function hasAuthGatekeepers(env: Cloudflare.Env): boolean {
  return getAuthGatekeeperAllowlist(env).length > 0;
}

/**
 * Whether the user `name` is one of the deployment admins the ADMINS binding lists. Names match
 * regardless of the case of ASCII letters, as Cloudflare Access matches its email rules: the
 * list is typed by hand, while a sign-in names its user by the email as the identity provider
 * spells it, or by a password username, which is stored lowercased. False for an empty or absent
 * name.
 */
export function isDeploymentAdmin(env: Cloudflare.Env, name: string | undefined): boolean {
  if (!name || !env.ADMINS) return false;
  let admins = parseUserList(env.ADMINS);
  if (!admins) throw new TypeError("ADMINS must be configured as an array of usernames.");
  return listsUser(admins, name);
}

/**
 * Whether the user `name` is a super admin: a deployment admin (isDeploymentAdmin()) whom the
 * SUPER_ADMINS binding also lists, in ADMINS's format and matched as ADMINS is. Only a super admin
 * approves a request to read a workspace's content without its owner. Unset or empty, it names no
 * one; a value that is not a list of strings names no one either, and is logged as an error (once
 * per isolate, never the value), so that a misconfigured list fails closed rather than throwing.
 */
export function isSuperAdmin(env: Cloudflare.Env, name: string | undefined): boolean {
  // Only an absent or blank binding is unset: a JSON binding of null, false or 0 is malformed.
  let raw: unknown = env.SUPER_ADMINS;
  if (!isDeploymentAdmin(env, name) || raw === undefined || raw === "") return false;
  let superAdmins = parseUserList(raw);
  if (!superAdmins?.every(entry => typeof entry === "string")) {
    if (!reportedInvalidSuperAdmins) {
      reportedInvalidSuperAdmins = true;
      logger.error("SUPER_ADMINS is not an array of usernames, so there are no super admins",
          { event: "admin.access.config.invalid" });
    }
    return false;
  }
  return listsUser(superAdmins!, name!);
}

let reportedInvalidSuperAdmins = false;

/**
 * The deployment's admins and, of them, its super admins, as the ADMINS and SUPER_ADMINS bindings
 * name them: each name once, its ASCII letters lowered, as isDeploymentAdmin() matches one. An
 * entry that is not a name is left out, and so is a SUPER_ADMINS entry ADMINS does not list, which
 * isSuperAdmin() takes for no super admin. A SUPER_ADMINS that is not a list of names names none,
 * as isSuperAdmin() reads it; an ADMINS that is not a list is refused as isDeploymentAdmin()
 * refuses it.
 */
export function deploymentAdmins(env: Cloudflare.Env): { admins: string[]; superAdmins: string[] } {
  let listed = env.ADMINS ? parseUserList(env.ADMINS) : [];
  if (!listed) throw new TypeError("ADMINS must be configured as an array of usernames.");
  let admins = namesOf(listed);
  let raw: unknown = env.SUPER_ADMINS;
  let superListed = raw === undefined || raw === "" ? [] : parseUserList(raw);
  let superAdmins = superListed?.every(entry => typeof entry === "string")
      ? namesOf(superListed).filter(name => admins.includes(name)) : [];
  return { admins, superAdmins };
}

const namesOf = (list: unknown[]) => [...new Set(list.flatMap(entry =>
    typeof entry === "string" && entry !== "" ? [asciiLowerCase(entry)] : []))];

// A list of usernames bound as a JSON array or, since `.env` cannot carry a JSON binding, as a
// string that parses as one. Undefined for anything else.
function parseUserList(raw: unknown): unknown[] | undefined {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return Array.isArray(raw) ? raw : undefined;
}

const listsUser = (list: unknown[], name: string) => {
  let lowered = asciiLowerCase(name);
  return list.some(entry => typeof entry === "string" && asciiLowerCase(entry) === lowered);
};

// Only ASCII letters are folded: toLowerCase() also folds some other characters onto ASCII ones,
// such as the Kelvin sign onto "k", which would let a look-alike name match an admin's.
const asciiLowerCase = (text: string) => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

/**
 * Whether username/password login + signup is available. Enabled by default. An installation can
 * set DISABLE_PASSWORD_AUTH=true to be OAuth-only — but that only takes effect when at least one
 * auth gatekeeper is allowlisted, otherwise we'd lock everyone out, so password auth stays on.
 */
export function isPasswordAuthEnabled(env: Cloudflare.Env): boolean {
  if (env.DISABLE_PASSWORD_AUTH !== "true") return true;
  return !hasAuthGatekeepers(env);
}
