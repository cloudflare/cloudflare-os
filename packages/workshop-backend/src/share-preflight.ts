import type { PreflightResult } from "@gadgets/workshop-shared/api";
import type { AccessDescription, ResourceAccess } from "@gadgets/workshop-shared/gatekeeper";

// A grant is sufficient on its own. Not matching one is conclusive only when every grant is known
// and understood. In particular, an email-addressed group is not an individual email grant.
function match(access: ResourceAccess, email: string): PreflightResult["status"] {
  switch (access.kind) {
    case "public": return "allowed";
    case "private": return "denied";
    case "unknown": return "unknown";
    case "principals": {
      let unresolved = access.incomplete;
      let domain = email.slice(email.indexOf("@") + 1);
      for (let principal of access.principals) {
        switch (principal.kind) {
          case "email":
            if (principal.email.toLowerCase() === email) return "allowed";
            break;
          case "domain":
            if (principal.domain.toLowerCase() === domain) return "allowed";
            break;
          default: unresolved = true; // Group expansion belongs here, not in each provider.
        }
      }
      return unresolved ? "unknown" : "denied";
    }
    default: return "unknown";
  }
}

/** Compile just the requested requirements once, then match each normalized recipient locally. */
export function preflightMatcher(description: AccessDescription, requested: readonly string[]) {
  let entries = new Map(description.subresources?.map(entry => [entry.subresourceId, entry]));
  let requirements = requested.map(id => entries.get(id));
  return (email: string): PreflightResult => {
    let denied = false;
    let unknown = !description.bindingAccess && !requirements.length;
    let urls = new Set<string>();
    function check(access?: ResourceAccess, url?: string) {
      let status = access ? match(access, email) : "unknown";
      if (status === "unknown") unknown = true;
      if (status === "denied") {
        denied = true;
        if (url && URL.canParse(url) && new URL(url).protocol === "https:") urls.add(url);
      }
    }
    if (description.bindingAccess) check(description.bindingAccess, description.url);
    for (let entry of requirements) check(entry?.access, entry?.url);
    if (!denied) return { status: unknown ? "unknown" : "allowed" };
    return urls.size ? { status: "denied", resources: Array.from(urls, url => ({url})) } : { status: "denied" };
  };
}
