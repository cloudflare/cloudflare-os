import type { PreflightResult } from "@gadgets/workshop-shared/api";
import type { AccessDescription, ResourceAccess } from "@gadgets/workshop-shared/gatekeeper";

// Index each audience once, rather than scanning every grant for every recipient. A missing
// match is conclusive only if all grants are known and understood (no unexpanded groups).
function matcher(access: ResourceAccess): (email: string, domain: string) => PreflightResult["status"] {
  if (access.kind === "public") return () => "allowed";
  if (access.kind === "private") return () => "denied";
  if (access.kind !== "principals") return () => "unknown";
  let emails = new Set<string>();
  let domains = new Set<string>();
  let unresolved = access.incomplete;
  for (let principal of access.principals) {
    if (principal.kind === "email") emails.add(principal.email.toLowerCase());
    else if (principal.kind === "domain") domains.add(principal.domain.toLowerCase());
    else unresolved = true;
  }
  return (email, domain) => emails.has(email) || domains.has(domain) ? "allowed"
      : unresolved ? "unknown" : "denied";
}

/** Compile just the requested requirements once, then match each normalized recipient locally. */
export function preflightMatcher(description: AccessDescription, requested: readonly string[]) {
  let missing = new Set(requested);
  let requirements = [];
  if (description.bindingAccess) requirements.push({ match: matcher(description.bindingAccess), url: description.url });
  for (let { subresourceId, access, url } of description.subresources ?? []) {
    if (missing.delete(subresourceId)) requirements.push({ match: matcher(access), url });
  }
  return (email: string): PreflightResult => {
    let domain = email.slice(email.indexOf("@") + 1);
    let denied = false;
    let unknown = missing.size > 0 || !requirements.length;
    let urls = new Set<string>();
    for (let { match, url } of requirements) {
      let status = match(email, domain);
      if (status === "unknown") unknown = true;
      if (status === "denied") {
        denied = true;
        if (url && URL.canParse(url) && new URL(url).protocol === "https:") urls.add(url);
      }
    }
    if (!denied) return { status: unknown ? "unknown" : "allowed" };
    return urls.size ? { status: "denied", resources: Array.from(urls, url => ({url})) } : { status: "denied" };
  };
}
