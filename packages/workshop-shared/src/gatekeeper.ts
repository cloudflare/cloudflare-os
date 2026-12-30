// This file defines the API that the AI Gadgets Workshop uses to talk to Adapters. Each Adapter
// provides connectivity to some external service which AI Gadgets can then manipulate. Each
// installation of the Gadgets Workshop may have access to different adapters, typically based on
// the set of internal services used at the particular company.
//
// For instance, there might be adapters for Google Workspace, GitHub, Jira, etc.
//
// Adapters provide access to resources. For instance, a Google Workspace adapter might provide
// access to Google Docs, Spreadsheets, Gmail mailboxes, etc. Each Google Doc, for example, is a
// separate "resource". Adapters are designed to provide object-oriented, capability-based access
// to such resources, enabling the Gadget Workshop to grant a particular Gadget fine-grained
// access to just the things the user wants that Gadget to access.
//
// Each adapter is deployed as a completely independent Workers application from the Gadgets
// Workshop itself, and is provided to the Workshop as a service binding. The Workshop communicates
// with the adapter over JavaScript RPC. The types in this file define that RPC interface. The
// `Adapter` type is the root interface implemented by the service binding.

import type { WorkerEntrypoint, DurableObject, RpcTarget, RpcStub } from "cloudflare:workers";
import type { GadgetFocus, UiModule } from "./gadget-ui.js";

/**
 * A pagination cursor.
 *
 * This is an RPC object. Call `next()` repeatedly on the same cursor to fetch
 * subsequent batches of results. `next()` returns `null` once exhausted. An empty
 * batch does NOT mean exhaustion — a filtered page can be empty mid-walk — so drain
 * on `null`, never on `length`. Dispose the cursor when finished.
 */
export interface Cursor<T> {
  next(): Promise<T[] | null>;
}

/** A small image used to identify a vendor, account, or resource type in the UI. */
export type AvatarImage = {
  url: string;
}

/** Describes a connected GatekeeperVendor, for display purposes. */
export type VendorDescription = {
  /** Human-readable name of the service, e.g. "Google", "GitHub", etc. */
  displayName: string;

  /** URL of the service's home page. */
  url: string;

  /** Logo for the service. */
  logo?: AvatarImage;

  /** Background color used behind the logo in connector UI. */
  color?: string;

  /**
   * Short tagline shown beneath the name on cards on the Connectors page.
   * E.g., "Draft replies, edit docs, and analyze data"
   */
  tagline?: string;

  /**
   * 2-3 sentence description of what this Gatekeeper does and enables users to build.
   * This is shown in detail modals on the Connectors page.
   * E.g. "Connect your Google account to give Gadgets access to Gmail, Google Docs, and BigQuery.
   * Build agents that triage email, draft and edit documents, or run analytics queries on your data."
   */
  description?: string;

  /**
   * True if this vendor can authenticate a user for sign-in: i.e. its connect flow yields a
   * provider-verified email (via GatekeeperUser.getAuthenticatedEmail()). The Workshop may offer
   * such a vendor as a login method, subject to its own auth allowlist. Defaults to false.
   */
  providesAuth?: boolean;

  /**
   * If set, this vendor can mint a connected account with no OAuth flow (see
   * GatekeeperVendor.createAccount) and recommends the Workshop auto-provision one account per user.
   * The account — not the vendor — declares whether it provides an agent singleton and/or a
   * management UI (see AccountDescription.singleton / .providesUi).
   */
  autoProvisionsAccount?: boolean;
}

/**
 * Presentation-only snapshot of a Workshop user. Carries no authority and
 * should not be used as an identity: it is not unique, not verified, and can
 * change from one snapshot to the next.
 */
export type GatekeeperUserProfileSnapshot = {
  /** The user's Workshop display name at the time of the snapshot. */
  displayName: string;
};

/**
 * One user selected in the Workshop-owned user picker, as delivered to the
 * gatekeeper's management UI (see GatekeeperUserSelectionReceiver). The
 * Workshop hands this to the iframe, not to the gatekeeper's server: the UI
 * decides whether to send the ticket to its backend right away or to hold it in
 * local form state and submit it later (within the ticket's lifetime).
 */
export type GatekeeperUserSelection = {
  /**
   * Opaque, single-use ticket for the selected user. It conveys nothing on its
   * own and can only be redeemed through the `GatekeeperUserSelectionExchange`
   * capability provided by the Workshop.
   */
  ticket: string;

  /**
   * Snapshot for rendering the selected user immediately; see
   * GatekeeperUserProfileSnapshot.
   */
  profile: GatekeeperUserProfileSnapshot;
};

/**
 * One connected account belonging to the selected Workshop user and vendor,
 * rebuilt from Workshop-owned state when their ticket is redeemed. An exchange
 * returns one such result per eligible account; the gatekeeper decides how to
 * handle zero, one, or multiple results.
 */
export type RedeemedGatekeeperUserSelection = {
  /**
   * This account's vendor-specific identity capability
   * (GatekeeperUser.getVerifier), exactly as `Gatekeeper.addObserver()`
   * receives one. May be stored. No other vendor's accounts are returned.
   */
  verifier: Fetcher<GatekeeperUserVerifier>;

  /**
   * Presentation snapshot read afresh during redemption; see
   * GatekeeperUserProfileSnapshot.
   */
  profile: GatekeeperUserProfileSnapshot;
};

/**
 * Workshop-owned capability through which a gatekeeper account redeems the
 * tickets its management UI received from the user picker. It is scoped to one
 * selecting user and one UI-providing account (the one `startAppUi` was called
 * on), so it can only resolve tickets that the Workshop minted for that scope.
 */
export interface GatekeeperUserSelectionExchange extends WorkerEntrypoint {
  /**
   * Redeem one user's selection ticket for all their eligible accounts with
   * this vendor. Returns an empty array if there are none; multiple accounts
   * are returned without choosing one. Only accounts with valid credentials and
   * enabled deployment policy are included. The gatekeeper decides what zero or
   * multiple accounts mean for its operation.
   */
  redeem(ticket: string): Promise<RedeemedGatekeeperUserSelection[]>;
}

/**
 * The capability a gatekeeper's management UI passes to the Workshop host's
 * `selectUsers()` to receive picker selections. Called once for every selected
 * user, while the picker is still open.
 */
export interface GatekeeperUserSelectionReceiver extends RpcTarget {
  /**
   * Delivers one selected user. The receiver may act immediately (e.g. send the
   * ticket to the gatekeeper's backend for redemption) or retain the selection
   * and submit it later, while the ticket is valid. The picker marks the person
   * as added only once this resolves; a rejection's message is shown to the
   * user beside the selected user's name.
   */
  receive(selection: GatekeeperUserSelection): Promise<void>;
}

/**
 * Per-open context the Workshop passes to GatekeeperUser.startAppUi(). Supplied
 * fresh each time rather than baked into the account: a user's admin status can
 * change over time, and the exchange is scoped to the account whose UI is being
 * opened.
 */
export type AppUiContext = {
  /** Whether the opening user is currently a deployment admin. */
  isAdmin: boolean;

  /**
   * Redeems the tickets this account's UI receives from the Workshop user
   * picker (via the host's `selectUsers()`); see
   * GatekeeperUserSelectionExchange.
   */
  userSelectionExchange: Fetcher<GatekeeperUserSelectionExchange>;
}

// The agent catalog is bounded discovery metadata a gatekeeper exposes via
// Gatekeeper.getAgentCatalog() so the agent can see *what* is reachable through a session (e.g. the
// titles of the Context Library collections it can search) without first reading everything. It is
// shown to the agent as untrusted data, so entries carry no authority and are size-capped. It is
// delivered to every chat automatically and is not an observation, so it must not contain anything
// that would need observer verification; reading an item through the session is where that happens.

/** One discoverable item within a gatekeeper's session. */
export type AgentCatalogEntry = {
  /** Opaque, gatekeeper-defined identifier the agent passes back to the session to act on this item. */
  id: string;
  /** Short human/agent-readable label (e.g. a collection name). */
  title: string;
  /** One-line description of what the item is, to help the agent decide if it's relevant. */
  description: string;
};

/** The discovery metadata returned for one gatekeeper session. */
export type AgentCatalog = {
  /**
   * The discoverable items, in the gatekeeper's priority order: the Workshop clamps the list by
   * dropping from the tail, so entries that must survive belong first.
   */
  entries: AgentCatalogEntry[];
  /** True if entries were dropped to fit the caps, so the agent knows the list is partial. */
  truncated?: boolean;
};

/**
 * Hard caps the Workshop enforces on any catalog, regardless of what the gatekeeper returns, since
 * the catalog is injected into the agent's context as untrusted data and must stay bounded.
 *
 * The entry count is a ceiling, not a budget. At the field caps below one entry serializes to about
 * 793 ASCII bytes, so 1000 entries is ~775 KiB of prompt, and the catalog sits in the system prompt
 * on every turn where compaction never reaches it. A gatekeeper is expected to return far fewer than
 * the ceiling and to bound whichever of its item classes can grow without limit (the Context Library
 * caps its skills), leaving this as the backstop against one that doesn't.
 */
export const AGENT_CATALOG_MAX_ENTRIES = 1000;
export const AGENT_CATALOG_MAX_ID_LENGTH = 256;
export const AGENT_CATALOG_MAX_TITLE_LENGTH = 100;
export const AGENT_CATALOG_MAX_DESCRIPTION_LENGTH = 400;

/**
 * Clamps a catalog to the AGENT_CATALOG_MAX_* caps and sets `truncated` when entries were dropped.
 * Gatekeepers must apply this before returning, so an oversized library is bounded before it crosses
 * the RPC boundary rather than after; the Workshop re-clamps what it receives regardless. Entries
 * are kept in the order given, so the caller decides what survives.
 */
export function boundAgentCatalog(entries: AgentCatalogEntry[]): AgentCatalog {
  return {
    entries: entries.slice(0, AGENT_CATALOG_MAX_ENTRIES).map(entry => ({
      id: entry.id.slice(0, AGENT_CATALOG_MAX_ID_LENGTH),
      title: entry.title.slice(0, AGENT_CATALOG_MAX_TITLE_LENGTH),
      description: entry.description.slice(0, AGENT_CATALOG_MAX_DESCRIPTION_LENGTH),
    })),
    truncated: entries.length > AGENT_CATALOG_MAX_ENTRIES,
  };
}

/** Describes a connected user account on an external service, for display purposes. */
export type AccountDescription = {
  /** User's display name, e.g. "John Doe". This is a non-unique name that is human-readable. */
  displayName?: string;

  /**
   * Unique, canonical name for this user account. Typically this is what the user would type into
   * the login form when logging in. This may an email address or a Unix-style username.
   */
  uniqueName?: string;

  /** User's avatar image. */
  avatar: AvatarImage;

  /**
   * `urlPattern`s of the grantable resource types (those with `grantable`; see
   * `SupportedResource`) currently enabled on this account. Used to show which resources are
   * usable and which need an additional grant. If omitted, treat the account as having every
   * resource granted (legacy accounts, or gatekeepers with no grantable resource types).
   */
  grantedResourceUrlPatterns?: string[];

  /**
   * Stable IDs of the independently grantable types enabled on this account. Takes precedence over
   * the legacy pattern list, including when empty. Omit both lists only for a full/legacy grant.
   */
  grantedResourceTypeIds?: string[];

  /**
   * If set, this account provides an agent singleton: a gatekeeper (see
   * GatekeeperUser.getSingletonGatekeeperClass) that the Workshop installs into the owner's gadgets
   * and whose session it auto-provides as an unnamed capsule. `tsType` names the session's interface
   * as returned by the gatekeeper's getTypeScriptTypes().
   */
  singleton?: { tsType: string };

  /**
   * If set, this account has a full-page management UI (see GatekeeperUser.startAppUi). The Workshop
   * surfaces it as a nav entry / page using this title.
   */
  providesUi?: { title: string; icon?: AvatarImage };
}

/** Describes metadata about a specific instance of a resource. Returned by Gatekeeper.describe(). */
export type ResourceDescription = {
  /**
   * The resource's canonical URL. This can differ from the one passed to `newGatekeeper()`, if the
   * resource has more than one possible URL. Visiting this URL in a browser should actually open
   * the resource's natural UI.
   */
  url: string;

  /** Metadata for display. */
  title: string;
  snippet: string;

  // TODO: Other display metadata? Thumbnail, icon, etc?

  /**
   * When the binding is first created, it will be given this name (but the user can change it).
   * This is just a convenience so that the user doesn't have to type their own name, although
   * they are free to rename it.
   *
   * This name should usually be based on the binding's type, not the specific resource title,
   * since the coding agent will be able to see the name and the user may or may not intend to
   * reveal the resource title to the agent, or may intend the same Gadget to be connected to
   * different resources (of the same type) at different times.
   */
  suggestedBindingName: string;

  // TODO: Metadata about whether the gatekeeper itself has sufficient authorization to interact
  //   with this resource, and what the user should do if it doesn't. E.g. if the user's OAuth
  //   grant doesn't cover the necessary scopes, this could direct the user to expand their grant.

  /**
   * TypeScript type name. Must be the name of one of the exports returned by this gatekeeper's
   * `getTypeScriptTypes()` method.
   */
  tsType: string;

  /** Indicates that getSlashCommandProvider() is available. */
  hasSlashCommands?: true;

  /**
   * Indicates that the connection can be drawn as a whole: getGadgetUi() is available, and its
   * code draws this resource from a session of it.
   */
  hasGadgetUi?: true;

  /**
   * Indicates that `renderActionCard()` is available to render static HTML approval cards on
   * demand for pending actions on this connection.
   */
  hasActionCard?: true;

  /**
   * Some resources implement the ability for the client to subscribe to events. The application
   * implements a "hook", which is a WorkerEntrypoint that implements the TypeScript interface
   * named by `hookTsType` (which must be one of the exports from `getTypescriptTypes()`).
   */
  hookTsType?: string;
}

/** One grant in a provider's audience. These identities are not Workshop accounts. */
export type AccessPrincipal =
  /** Unbounded readership, including anyone with the link. Not proof of anonymous access. */
  | { kind: "everyone" }
  /** The provider identity associated with this email address. */
  | { kind: "email"; email: string }
  /** Members of this email-addressed group, without expanding its membership. */
  | { kind: "group"; email: string }
  /** Provider identities in this exact email domain, excluding subdomains and other company domains. */
  | { kind: "domain"; domain: string };

/**
 * Provider-reported read grants. Name an identifiable sole owner as a single principal.
 * An observer restriction such as ownerOnly says nothing about the provider's audience.
 */
export type ResourceAccess =
  /** No useful grant information was available. */
  | { kind: "unknown" }
  | {
      kind: "principals";
      /** The union of the grants. Any one suffices. */
      principals: AccessPrincipal[];
      /** Additional grants may exist beyond those represented. An unexpanded group is a complete grant. */
      incomplete?: boolean;
    };

/** The audience of an observed subresource, optionally with a provider page to review access. */
export type SubresourceAccess = {
  subresourceId: string;
  access: ResourceAccess;
  /** Optional page for the sharer to review access, not the resource's identity. Omit if not readily available. */
  url?: string;
};

/** Binding and subresource requirements are cumulative. An empty description is inconclusive. */
export type AccessDescription = {
  /** Additional requirement independent of reads. Omit if none; use unknown if indeterminate. */
  bindingAccess?: ResourceAccess;
  /** Optional page for the sharer to review access to the binding itself. */
  url?: string;
  /** Requested IDs omitted here have unknown access. */
  subresources?: SubresourceAccess[];
};

/**
 * Describes a kind of resource that a vendor can provide access to (e.g. "Jira Issue", "Gmail
 * Mailbox") rather than a specific instance.
 */
export type SupportedResource = {
  /**
   * Stable identifier for this type, unique within its vendor (e.g. "repository"). Never reuse
   * it for another type or change it when the title or URL pattern changes. Older gatekeepers
   * omit it; their exact URL pattern remains their identity until they advertise an ID. Supplying
   * an ID also advertises support for IDs in configurator, creation and grant-selection calls.
   */
  id?: string;

  /** URLPattern string for matching URLs, e.g. "https://jira.cfdata.org/*" */
  urlPattern: string;

  /** Human-readable title for this resource type, e.g. "Jira Issue" */
  title: string;

  /** Short description of what this resource provides. */
  description: string;

  /** Optional icon for display in Workshop UI. */
  icon?: AvatarImage;

  /**
   * Advisory sharing hint: true when bindings of this resource type are statically owner-only and
   * can never be shared with collaborators (e.g. personal Gmail, personal Google Chat, MCP
   * servers). Never used for access control — runtime observer verification remains authoritative.
   */
  ownerOnly?: boolean;

  /** Indicates that describeAccess() is available. */
  hasAccessDescription?: true;

  /**
   * If true, this resource type is independently grantable. The user can enable or disable it at
   * account-connection time, and the Workshop will request only the underlying authorization (e.g.
   * OAuth scopes) needed for the resource types they enable.
   *
   * If omitted/false, the resource type is not separately grantable.
   */
  grantable?: boolean;

  /**
   * Whether to offer this type in existing-resource connection pickers and requestConnection.
   * Omitted means true. Set false for types that can only be created; existing bindings are
   * unaffected.
   */
  connectable?: boolean;

  /**
   * If true, an agent may create a new resource of this type with the createExternalResource tool
   * (see GatekeeperVendor.createResource()). Omitted means false.
   */
  creatable?: boolean;

  /**
   * With `creatable`: the approver of a creation of this type configures it, in the account they
   * create it in, through that account's GatekeeperUser.startCreationConfigurator(). Callers gate
   * on this flag rather than probing, since RPC stubs cannot report optional-method presence.
   */
  creationConfigurator?: boolean;

  /**
   * With `creationConfigurator`: what a configuration of this type is, as a noun phrase for the
   * agent, e.g. "the URL of the Google Drive folder to create it in". It lets the agent suggest one
   * with createExternalResource's `configuration`, which the approver's configurator opens on; a
   * type without it takes no suggestion. The configuration is the vendor-defined URL the
   * configurator returns, so it may carry several settings.
   */
  creationConfigurationDescription?: string;

  /**
   * With `creationConfigurator`: the content types (MIME) of files the user can save as a resource
   * of this type through GatekeeperUser.saveFile(), best first, e.g. a word processor's document
   * type lists the docx MIME type. The Workshop offers a save for a gadget export whose content
   * type is exactly a listed one. Callers gate on this rather than probing.
   */
  savableFrom?: string[];

  /**
   * The stable ID of the type whose connect card this type appears on, instead of a card of its
   * own. A card's types share one configurator, which may return a URL of any of them, so
   * startResourceConfigurator must return that configurator for each of them.
   *
   * Each type is still granted separately: holding a grant for one does not cover the others. The
   * configurator offers only the types the account has granted, and the Workshop asks for the rest
   * in a single consent request, so a user connecting any type on the card is asked for all of them.
   */
  groupedWith?: string;
}

/** This type's vendor-scoped identity; the pattern fallback supports older gatekeepers. */
export function getResourceTypeId(resource: SupportedResource): string {
  return resource.id ?? resource.urlPattern;
}

/**
 * Resolve a stored type reference within one vendor. An ID is authoritative; only records without
 * one may fall back to an exact current URL pattern. Never infer a type from overlapping patterns.
 */
export function findResourceType(
    resources: readonly SupportedResource[], resourceTypeId?: string, legacyUrlPattern?: string)
    : SupportedResource | undefined {
  return resourceTypeId !== undefined
    ? resources.find(resource => getResourceTypeId(resource) === resourceTypeId)
    : resources.find(resource => resource.urlPattern === legacyUrlPattern);
}

/**
 * The account's granted type IDs. Legacy pattern grants translate only by exact current match;
 * undefined retains the existing full-grant semantics, whereas an empty list grants nothing.
 */
export function getGrantedResourceTypeIds(
    account: Pick<AccountDescription, "grantedResourceTypeIds" | "grantedResourceUrlPatterns">,
    resources: readonly SupportedResource[]): string[] | undefined {
  if (account.grantedResourceTypeIds !== undefined) return account.grantedResourceTypeIds;
  return account.grantedResourceUrlPatterns?.flatMap(pattern => {
    const resource = findResourceType(resources, undefined, pattern);
    return resource ? [getResourceTypeId(resource)] : [];
  });
}

/**
 * Translate a type selector at an upgraded gatekeeper's legacy implementation boundary. Also
 * accepts an exact current pattern for calls from an older Workshop; unknown selectors fail closed.
 */
export function resourceTypeUrlPattern(
    resources: readonly SupportedResource[], resourceTypeId: string): string {
  const resource = findResourceType(resources, resourceTypeId)
    ?? findResourceType(resources, undefined, resourceTypeId);
  if (!resource) throw new Error(`Unknown resource type: ${resourceTypeId}`);
  return resource.urlPattern;
}

/** Resolve account-connect type IDs to the patterns used by a gatekeeper's OAuth scope mapping. */
export function requestedResourceUrlPatterns(
    options: GatekeeperConnectOptions | undefined, resources: readonly SupportedResource[])
    : string[] | undefined {
  if (options?.resourceTypeIds === undefined) return options?.resourceUrlPatterns;
  if (options.resourceUrlPatterns !== undefined) {
    throw new Error("Specify resourceTypeIds or legacy resourceUrlPatterns, not both.");
  }
  return options.resourceTypeIds.map(id => resourceTypeUrlPattern(resources, id));
}

/** Removes every trailing slash from a string in linear time. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) --end;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Tests whether a resource URL matches a SupportedResource `urlPattern` (a URLPattern string).
 *
 * This is deliberately tolerant of trivial URL variations that a strict URLPattern test would
 * reject but that humans and LLMs routinely produce — most importantly a trailing slash, since
 * URLPattern treats "/owner/repo" and "/owner/repo/" as different paths. Without this, an agent
 * asking to connect "https://github.com/owner/repo/" would match no resource and the accept modal
 * would open with nothing pre-selected.
 *
 * Callers are responsible for handling the whole-instance catch-all ("https://*") separately
 * (e.g. as a fallback) — this function does not special-case it.
 *
 * Returns false if URLPattern is unavailable in the current runtime, or the pattern or URL is
 * invalid.
 */
export function matchesResourceUrlPattern(pattern: string, url: string): boolean {
  const URLPatternCtor = (globalThis as { URLPattern?: new (p: string) => { test(u: string): boolean } }).URLPattern;
  if (!URLPatternCtor) return false;
  let compiled: { test(u: string): boolean };
  let toggled: URL;
  try {
    toggled = new URL(url);
    compiled = new URLPatternCtor(pattern);
  } catch {
    return false;
  }
  // Also try the path with its trailing slash toggled, since URLPattern distinguishes the two and
  // we don't know which form the pattern expects. The path, not the whole URL, since the URL may
  // end in a query or fragment.
  toggled.pathname = toggled.pathname.endsWith('/')
    ? stripTrailingSlashes(toggled.pathname) : `${toggled.pathname}/`;
  return compiled.test(url) || compiled.test(toggled.href);
}

export type ResolveRequestedResourceResult =
  | { ok: true; resource: SupportedResource }
  | { ok: false; reason: string };

/**
 * Determines which SupportedResource an agent connection request would pre-select in the accept
 * modal, using the modal's precedence:
 *   1. the resource whose urlPattern matches `resourceUrl` (ignoring the catch-all), else
 *   2. the whole-instance catch-all ("https://*") if the vendor offers one, else
 *   3. the sole resource, if the vendor offers exactly one.
 *
 * If none of those apply, the modal would open with nothing pre-selected (a bare "create new
 * connection" screen). Rather than let that happen, this returns { ok: false } with a
 * human-readable `reason` the backend surfaces to the agent so it can correct the request (e.g.
 * supply a resourceUrl matching one of the listed patterns) and retry.
 *
 * This is the single source of truth shared by the backend (which enforces it at request time)
 * and the frontend (which pre-seeds from the resolved resource), so the two cannot diverge.
 * Connection discovery callers must first exclude types marked connectable: false. Observer
 * verification uses the full list, since an already-bound resource still needs its grants.
 */
export function resolveRequestedResource(
    supportedResources: SupportedResource[],
    resourceUrl: string | undefined, resourceTypeId?: string): ResolveRequestedResourceResult {
  if (resourceTypeId !== undefined) {
    const resource = findResourceType(supportedResources, resourceTypeId);
    return resource ? { ok: true, resource } : {
      ok: false,
      reason: `Unknown resourceTypeId "${resourceTypeId}". Call listConnectableResources for available types.`,
    };
  }
  if (resourceUrl) {
    const matched = supportedResources.find(
      r => r.urlPattern !== 'https://*' && matchesResourceUrlPattern(r.urlPattern, resourceUrl));
    if (matched) return { ok: true, resource: matched };
  }
  const catchAll = supportedResources.find(r => r.urlPattern === 'https://*');
  if (catchAll) return { ok: true, resource: catchAll };
  if (supportedResources.length === 1) return { ok: true, resource: supportedResources[0] };

  const available = supportedResources.length > 0
    ? supportedResources.map(r => `  * ${r.title} — urlPattern: ${r.urlPattern}`).join('\n')
    : '  (this vendor offers no connectable resources)';
  const lead = resourceUrl
    ? `resourceUrl "${resourceUrl}" does not match any resource type this vendor offers, ` +
      `and the vendor has no whole-instance ("https://*") option.`
    : `this vendor offers multiple resource types and has no whole-instance ("https://*") ` +
      `option, so a resourceUrl is required to identify which one.`;
  return {
    ok: false,
    reason: `${lead} Call listConnectableResources to see the patterns, then retry with a ` +
      `resourceUrl matching one of:\n${available}`,
  };
}

/** Resolves an existing binding against its vendor's full list, including legacy URL-only bindings. */
export function resolveBindingResource(
    supportedResources: SupportedResource[], binding: { resourceUrl?: string; resourceTypeId?: string }): SupportedResource | undefined {
  const result = resolveRequestedResource(supportedResources, binding.resourceUrl, binding.resourceTypeId);
  return result.ok ? result.resource : undefined;
}

/** RPC interface exposed by the resource selection/configuration iframe to Workshop. */
export interface ResourceConfiguratorIframe extends RpcTarget {
  /**
   * Return the resource URL chosen by iframe. Workshop calls this when user selects
   * `Add connection`.
   */
  collectResourceUrl(): Promise<string>;

  /**
   * Tell the iframe where it sits in parent viewport. This is used by some configuration UIs
   * to determine height of dropdowns.
   *
   * `iframeTop` is the iframe's top edge in the parent viewport.
   * `viewportHeight` is the edge in the parent viewport below which Workshop clips a dropdown: the
   * window's height, or the bottom of the scroll area the iframe is in while its form goes past that.
   * `visibleTop` is the edge above which Workshop clips the iframe, such as the top of that scroll
   * area, and never less than 0. When omitted, as by older hosts, that edge is unknown.
   */
  updateViewport(iframeTop: number, viewportHeight: number, visibleTop?: number): void;

  /**
   * Tell the iframe that the parent window was resized. Iframes built before `updateViewport` refitted
   * open dropdowns close them on this; current ones ignore it.
   */
  windowResized(): void;
}

/** RPC interface exposed by Workshop to the selection/configuration iframe. */
export interface ResourceConfiguratorHost extends RpcTarget {
  gatekeeper: RpcStub<RpcTarget>;

  /**
   * The concrete resource URL the configurator should pre-fill to (e.g. supplied by an AI agent's
   * connection request), together with this resource's urlPattern, or null for a fresh/manual
   * configuration. The iframe runtime uses this to seed the form's initial values so it opens
   * pre-filled and editable. For a creation configurator, `resourceUrl` is the configuration the
   * agent suggested (createExternalResource's `configuration`), not a URL of
   * `resourceUrlPattern`, the type being created.
   */
  getInitialResource(): Promise<{ resourceUrl: string; resourceUrlPattern: string } | null>;

  /**
   * The resource types (urlPatterns) the Workshop asks this configurator to choose among, so one
   * that can return several (see SupportedResource.groupedWith) offers only these. For a creation
   * configurator, this is the type being created.
   */
  getAcceptedResourceUrlPatterns(): Promise<string[]>;

  /**
   * Update the parent's iframe sizing to match content in selection/configuration UI.
   * This lets iframe behave like part of the modal while still rendering floating UI naturally.
   *
   * `layoutHeight` is the height reserved for the configuration UI in the connections modal.
   * `height` is the full iframe height, which may be larger when floating UI like autocomplete
   * dropdowns need to render over the modal footer without pushing layout down.
   */
  resize(height: number, layoutHeight: number): void;

  /**
   * Tell Workshop whether the current selection is ready to submit.
   * Workshop uses this to determine whether `Add connection` button should be enabled/disabled.
   * A custom frame must report `true` after it initializes successfully; generated configurator
   * frames do this automatically when their optional readiness predicate is omitted.
   */
  setSelectionReady(ready: boolean): void;

  /**
   * Forward scroll gestures from iframe to parent.
   * Otherwise, when the cursor is over the configuration UI, scroll gestures are swallowed by the iframe
   * when user expects the connections modal to scroll.
   */
  forwardScroll(deltaX: number, deltaY: number): void;

  /**
   * Ask Workshop to make sure the account the configurator was opened for holds grants covering
   * `resourceUrlPatterns`, asking the user for consent when it does not. Resolves true when the
   * account already holds them. Otherwise Workshop opens the provider's consent pop-up and resolves
   * false, and the configurator learns the outcome by re-checking through its own gatekeeper
   * capability. Rejects when the request fails or Workshop sees the user cancel. Call it from a
   * click in the iframe, so the browser allows the pop-up.
   */
  ensureResources(resourceUrlPatterns: string[]): Promise<boolean>;
}

/**
 * A self-contained sandboxed UI served by a gatekeeper: complete HTML hosted in a
 * sandbox="allow-scripts" iframe, plus an arbitrary gatekeeper-defined capability exposed to the
 * iframe over a MessagePort RPC session. Used both for the small resource-configurator form
 * (startResourceConfigurator, hosted in the connect modal) and for full-page gatekeeper management
 * apps (startAppUi, e.g. the Context Library file manager, hosted on its own Workshop page).
 */
export type GatekeeperUiFrame = {
  /** Complete HTML for the UI. Workshop hosts it in a sandboxed iframe. */
  iframeHtml: string;

  /**
   * Capability exposed to the iframe for any RPCs needed by the UI. A gatekeeper app's (see
   * AuthenticatedApi.getGatekeeperApp()) implements an interface its gatekeeper declares; a
   * configurator's, that vendor's `*ConfiguratorUI` class in
   * `packages/gatekeeper-<vendor>/src/`, which helps look up what fills the URL the configurator
   * yields: for a resource configurator, the resource URL Overseer.newGatekeeper() takes (see
   * AuthenticatedApi.startResourceConfigurator()); for a creation configurator, the
   * CreationApproval.configuration Overseer.approveAction() takes (see
   * AuthenticatedApi.startCreationConfigurator()).
   */
  ui: RpcStub<RpcTarget>;
}

/**
 * Legacy alias for GatekeeperUiFrame: the established return type of startResourceConfigurator,
 * referenced by every gatekeeper implementation. Kept to avoid a repo-wide rename.
 */
export type ResourceConfiguratorFrame = GatekeeperUiFrame;

/**
 * Options for GatekeeperVendor.connectAccount(). `scopes` selects the access tier (see that
 * method). `resourceTypeIds`, if given, limits the connection to the authorization needed for
 * those grantable resource types; if omitted, authorization for all the vendor's resource types
 * is requested. An **empty array is meaningful and distinct from omitting it**: it requests no
 * resource authorization at all, which is how a caller connects an account for a non-resource
 * purpose (e.g. billing) without asking the user to grant data access it will never use.
 */
export type GatekeeperConnectOptions = {
  scopes?: "auth" | "full";
  /** Stable vendor-scoped type IDs to grant; omitted means all, [] means none. */
  resourceTypeIds?: string[];
  /** Legacy Workshop callers send exact current patterns. Do not combine with resourceTypeIds. */
  resourceUrlPatterns?: string[];
};

/**
 * What the browser tab that finished a connect flow must deliver to the Workshop, as returned by
 * `GatekeeperConnectCallback.complete()` / `reconnectComplete()`.
 *
 * `ticket` is a single-use secret redeemed over the initiating user's authenticated RPC session
 * (`AuthenticatedApi.completeConnectHandoff`, or confirmed via `PublicApi.confirmLogin` for
 * sign-in); the staged grant is activated only then. `targetOrigin` is the Workshop's origin. The
 * completion page navigates the popup to `<targetOrigin>/connect/handoff#<ticket>`, and that
 * Workshop page redeems the ticket over the popup's own session together with a per-flow nonce that
 * only this popup holds (the Workshop wrote it into the popup's sessionStorage before navigating
 * it). The fragment never reaches a server or a Referer, and `location.replace()` leaves no
 * history entry. Opaque to gatekeepers: they only render it into the completion page (see
 * `connectHandoffPageHtml` in gatekeeper-kit).
 */
export type ConnectHandoff = {
  targetOrigin: string;
  ticket: string;
};

/** Root interface of a gatekeeper Worker: describes its service and connects user accounts. */
export interface GatekeeperVendor extends WorkerEntrypoint {
  /** Get display info for the service, suitable for display to a user. */
  describe(): Promise<VendorDescription>;

  /**
   * Start the auth flow to connect to the user's remote account. Returns the URL which the user
   * should open in their browser in order to complete the flow. The Workshop opens this URL as a
   * popup it has disowned, so the provider's pages hold no handle to the Workshop window.
   *
   * When the flow completes, `callback.complete()` should be called to add the connection to the
   * user's list of authorizations. (`callback` can be stored.) It returns a `ConnectHandoff` which
   * the flow's final page must deliver to the Workshop (render it with gatekeeper-kit's
   * `connectHandoffPageHtml`); the connection is not active until the Workshop has redeemed it.
   *
   * A typical implementation creates a UserAccount Durable Object to manage the authorization
   * flow, storing the callback in its storage, then directing the user to a URL that references
   * the DO. Once the user completes the flow, the DO invokes the callback. The DO should set an
   * alarm to delete itself after some timeout if the user fails to complete the flow.
   *
   * SECURITY: The returned URL is a bearer capability: anyone who opens it can finish the flow, and
   * nothing about the HTTP requests ties the browser that finishes to the user who started it. So
   * an attacker can start a connect and trick a victim into opening the URL, whereupon the victim's
   * provider credentials would be delivered into the attacker's Workshop account. The defence is
   * the handoff: the flow must end on the kit's handoff page, which delivers the ticket only to
   * the Workshop's origin, and the Workshop activates the grant only when the ticket comes back
   * over the initiator's own session. Until then the gatekeeper holds the
   * credentials but they are reachable from no Workshop account; if the ticket is never redeemed,
   * the Workshop calls `GatekeeperUser.revoke()` on the staged account. The URL must additionally
   * include a cryptographic nonce (in addition to the DO ID), stored in the DO and verified when the
   * user visits the URL, to prevent replay. See gatekeeper-github for a reference implementation.
   *
   * `options.scopes` selects how much access to request (default "full"):
   *   - "full": the gatekeeper's full capability scopes (repos, docs, etc.). The resulting
   *     connection is persisted as a usable connected account.
   *   - "auth": only the minimal scopes needed to verify the user's email for sign-in. The grant is
   *     transient — after `complete()` lets the caller read getAuthenticatedEmail(), the gatekeeper
   *     discards it. Vendors without `providesAuth` ignore this and always use their full scopes.
   *
   * `options.resourceTypeIds` (or legacy `options.resourceUrlPatterns`), if given, limits the
   * connection to the authorization needed for
   * those grantable resource types. If omitted, authorization for all of the vendor's resource
   * types is requested. An empty array is not the same as omitting it: it requests no resource
   * authorization, so a vendor must treat `[]` as "none" rather than falling back to "all" -- doing
   * otherwise would silently over-request access the user was never shown a reason for.
   */
  connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                 options?: GatekeeperConnectOptions): Promise<{url: string}>;

  /**
   * Get the list of resource types this vendor supports. Each entry describes a category of
   * resource the vendor can provide access to, along with a URL pattern for matching. Each type's
   * connectable (default true) and creatable (default false) flags control which flows offer it.
   *
   * `options.userId` specifies the user ID (usually, email address) of the user who is driving the
   * query, which the gatekeeper can consider in deciding what resources are available. If it
   * returns an empty list, then the gatekeeper will be totally hidden from the user.
   *
   * TODO: Providing the user ID here is a temporary hack to enable a hidden internal gatekeeper.
   *   Later on we should come up with a better way to manage which users see which gatekeepers.
   *
   * TODO: How does the Gadget Workshop know when the supported URLs have changed, without polling?
   */
  getSupportedResources(options?: {userId?: string}): Promise<SupportedResource[]>;

  /**
   * Returns TypeScript source code defining all types covering APIs defined by this Gatekeeper.
   * The returned string is the content of a `.d.ts` file. All types refereced by
   * `ResourceDescription` must be exported by this file. The types should ideally have complete
   * JSDoc comments describing them.
   *
   * The Gadgets system will parse this file to construct a type database, which will be made
   * available to the coding agent in a way that supports progressive discovery.
   *
   * TODO: Define exactly what global types and imports are available. I suppose capnweb should be
   * importable, but is anything else needed?
   * TODO: How does the Gadget Workshop know when the types have changed, without polling?
   * TODO: Should we somehow distinguish stable vs. unstable types? Unstable are safe to use in
   *   one-off situations only.
   */
  getTypeScriptTypes(): Promise<string>;

  /**
   * Mint a NEW connected account, with no OAuth flow. Safe to expose on this public interface: it
   * only *creates* accounts — it cannot look up or return an existing account — and it takes no
   * arguments, so it carries no user identity. The Workshop persists the returned account (like an
   * OAuth-connected account) and treats it as the authority thereafter. Present only on vendors that
   * set VendorDescription.autoProvisionsAccount; callers gate on that flag rather than probing, since
   * RPC stubs cannot report optional-method presence.
   */
  createAccount?(): Promise<Fetcher<GatekeeperUser>>;

  /**
   * Get a gatekeeper class simulating a NEW resource of the creatable type `resourceTypeId`,
   * titled `title`, and the `action` that creates it. Like createAccount(), this takes no user
   * identity, so the class belongs to no account: it simulates the resource locally, with no
   * account to reach the provider through, though it may still be asked to describe() itself.
   * Creates nothing. The Overseer queues `action` as the creation, which applies before anything
   * else queued on the gatekeeper, through Gatekeeper.applyCreation() once a user approves it.
   * While the creation is pending, reads are audited but record no observer requirements (see
   * ObservationDescription.subresources).
   * Present only on vendors with a `creatable` resource type. The `action` (the creation card) sets
   * `autoApprovable: false`: approving it means choosing the account to create the resource in.
   */
  createResource?(resourceTypeId: string, title: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
    action: ActionDescription;
  }>;

  /**
   * The version tag of the running version of this gatekeeper's Worker, from its
   * `CF_VERSION_METADATA` binding, or undefined when it has none. Implement it as
   * `workerVersionTag(this.env)`. The Workshop compares it with the tag the service that installed
   * the deployment recorded, to tell its admins whether the deployment was modified. It is
   * deliberately not part of VendorDescription, which every signed-in user receives: the tag
   * names the release and the installation, so it is for the deployment's admins only. Since RPC
   * stubs cannot report optional-method presence, the Workshop calls it on every vendor and reads
   * a vendor without it (a call that throws) as one whose version is unknown.
   */
  versionTag?(): Promise<string | undefined>;
}

/**
 * The version tag of the running version of a Worker, read from the `CF_VERSION_METADATA`
 * version-metadata binding in its `env`, or undefined when it has no such binding or the tag is
 * empty. Never throws. Takes `env` as a plain object because no public gatekeeper config declares
 * the binding: the service that installs a deployment adds it.
 */
export function workerVersionTag(env: object): string | undefined {
  try {
    if (!("CF_VERSION_METADATA" in env)) return undefined;
    const metadata = env.CF_VERSION_METADATA;
    if (typeof metadata !== "object" || metadata === null || !("tag" in metadata)) return undefined;
    const tag = metadata.tag;
    return typeof tag === "string" && tag !== "" ? tag : undefined;
  } catch {
    return undefined;
  }
}

export interface GatekeeperConnectCallback extends WorkerEntrypoint {
  /**
   * Indicates the connection completed successfully. The Workshop *stages* the account: it is not
   * added to the user's list until the returned handoff has been redeemed from the initiating
   * user's browser (see `GatekeeperVendor.connectAccount`). The caller must render the handoff into
   * the page the browser lands on; if the handoff is never redeemed the Workshop revokes `user`.
   *
   * `expiresAt`, if provided, indicates when the credentials are expected to stop being
   * refreshable. Do not pass the expiry of a short-lived access token if the gatekeeper can
   * refresh it transparently; that token-cache expiry is internal to the gatekeeper. This allows
   * the Workshop to proactively show the account as expired in the UI without waiting for an
   * operation to fail. If not provided, the system relies on the gatekeeper calling
   * `credentialsExpired()` when a refresh or authorization failure is detected.
   */
  complete(user: Fetcher<GatekeeperUser>, expiresAt?: Date): Promise<ConnectHandoff>;

  /**
   * Indicates a `reconnect()` / `ensureResources()` flow finished and the new credentials are
   * *staged* in the gatekeeper (not yet live; see `GatekeeperUser.commitReconnect`). Returns the
   * handoff the flow's final page must deliver to the Workshop. Once the Workshop has verified the
   * completing browser belongs to the account's owner it calls `commitReconnect(stageId)` on the
   * account, then treats the credentials as restored.
   *
   * `stageId` identifies the staged credentials this completion produced (gatekeeper-kit's
   * `stageCredentials` returns one); the Workshop hands it back in `commitReconnect()` so the
   * ticket it mints activates exactly these credentials and no later stage's. `expiresAt` is the
   * staged credentials' expected refreshability expiry, if known (same semantics as `complete()`).
   */
  reconnectComplete(stageId: string, expiresAt?: Date): Promise<ConnectHandoff>;

  // Note: If the authorization flow fails, the error can be displayed directly to the user, and
  // the callback can be discarded.

  /**
   * Called when the gatekeeper discovers that credentials have expired or been revoked (e.g., a
   * token refresh fails with an authorization error). The Workshop records this and notifies
   * subscribers so the UI can reflect the expired state.
   *
   * The gatekeeper should avoid calling this repeatedly -- once is sufficient. Subsequent calls
   * are harmless but redundant.
   */
  credentialsExpired(): Promise<void>;

  /**
   * Called when credentials have been restored without a browser flow (e.g. a token refresh that
   * succeeds after an earlier failure was reported via `credentialsExpired()`). A reconnect flow
   * that finishes in a browser must call `reconnectComplete()` instead, since credentials
   * restored there are not trusted until the handoff is redeemed. `expiresAt` is the new expected
   * refreshability expiration date, if known.
   */
  credentialsRestored(expiresAt?: Date): Promise<void>;
}

/**
 * RPC interface to an Adapter. This is a privileged interface exposed to the Gadget Workshop UI
 * itself, not to Gadgets nor AI agents.
 *
 * The Adapter is already specialized for a particular human user of the Gadget Workshop. The
 * Adapter capability itself represents permission to access all of the user's data that is
 * available through it, so needs to be guarded carefully. Hence, only the Workshop itself should
 * ever have direct access to an Adapter object.
 */
export interface GatekeeperUser extends WorkerEntrypoint {
  /** Get display info for an account, suitable for display to a user. */
  describe(): Promise<AccountDescription>;

  /**
   * Typically returns the same as GatekeeperVendor.getSupportedResources(), though an
   * implementation could choose to return a narrower set if the specific account does not support
   * every resource that the vendor supports generally.
   */
  getSupportedResources(): Promise<SupportedResource[]>;

  /**
   * Get a Durable Object class that can implement a gatekeeper for the given resource. This class
   * can be used to instantiate a Facet which implements the Gatekeeper interface.
   *
   * Note that the Overseer of a Gadget will call this immediately when the user pastes in a URL,
   * *before* the user has actually chosen to grant the Gadget any permissions on the resource.
   * Permissions are requested by instantiating the Gatekeeper and calling setPermissions() on it,
   * usually after first calling describe() to find out what the resource can do.
   *
   * The returned class is imbued (via `ctx.props`) with the user's credentials and the resource
   * ID. The returned `resource` indicates which SupportedResource matched the URL.
   */
  getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }>;

  /**
   * Advisory audience of a candidate resource URL before it is bound to a workspace, used by
   * Overseer.preflightConnect() to warn before connecting a resource collaborators cannot read.
   * Same fail-open contract as Gatekeeper.describeAccess(): return `undefined` (or `{}`) if
   * unknown, and avoid provider calls for `ownerOnly` resources.
   */
  describeResourceAccess?(url: string): Promise<AccessDescription | undefined>;

  /**
   * Get the UI used to choose a specific resource.
   * `resourceTypeId` is the type's stable vendor-scoped ID. Older gatekeepers without IDs receive
   * their exact current pattern instead. Upgraded implementations accept that legacy form too.
   */
  startResourceConfigurator(
    resourceTypeId: string,
  ): Promise<ResourceConfiguratorFrame>;

  /**
   * Get the UI in which the approver of a creation of the creatable type `resourceTypeId`
   * configures it in this account, e.g. where to create it. The frame starts on the vendor's
   * default, or on the configuration the agent suggested (see ResourceConfiguratorHost.
   * getInitialResource()), and its collectResourceUrl() returns the vendor-defined value passed to
   * Gatekeeper.applyCreation(). The choice must not change the simulated resource's interface.
   * With `purpose` "save" (omitted means "create") the user is instead choosing where saveFile()
   * puts a new resource, there is no agent, and the frame is ready only once this account can save
   * there. Present when the type sets SupportedResource.creationConfigurator.
   */
  startCreationConfigurator?(resourceTypeId: string, purpose?: "create" | "save")
      : Promise<GatekeeperUiFrame>;

  /**
   * Save `file`, of the MIME type `contentType`, as a resource of the type `resourceTypeId` in
   * this account, at the user's own request: no agent is involved and nothing is simulated.
   * `destination` is either what the creation configurator returned for purpose "save", which
   * makes a new resource named `name`, or the URL an earlier save returned, which replaces that
   * resource's content and keeps its name. Returns the saved resource's URL. Present when the type
   * sets SupportedResource.savableFrom, which lists `contentType`.
   */
  saveFile?(resourceTypeId: string, destination: string, name: string, contentType: string,
      file: ReadableStream<Uint8Array>): Promise<{ url: string }>;

  /**
   * Revoke this account connection. The GatekeeperUser, and all Gatekeepers created through it,
   * become broken.
   */
  revoke(): Promise<void>;

  /**
   * Start the flow to refresh/replace credentials on this account. Returns the URL for the user
   * to visit in a popup to complete re-authentication. When the flow completes, the gatekeeper
   * stages the new credentials, notifies the GatekeeperConnectCallback (provided during the
   * original connectAccount() flow) via reconnectComplete(stageId), and renders the returned
   * handoff on the final page. The Workshop then calls commitReconnect(stageId), after which the
   * existing account Fetcher and all gatekeeper bindings created through it work with the new
   * credentials.
   *
   * SECURITY: As with connectAccount(), the returned URL is a bearer capability that may be opened
   * by someone other than the account's owner. The flow must therefore *stage* the new credentials
   * rather than write them over the live ones: gadgets already bound to this account read its live
   * credentials directly, so a live write would hand them a phished victim's tokens with no
   * Workshop-side check in the way. Staged credentials become live only in commitReconnect(). The
   * URL must also include a cryptographic nonce to prevent replay.
   */
  reconnect(): Promise<{url: string}>;

  /**
   * Make the credentials staged under `stageId` by a reconnect()/ensureResources() flow live,
   * replacing the account's current credentials. Called by the Workshop once the completing browser
   * has been verified as the owner's (see `GatekeeperConnectCallback.reconnectComplete`). Throws if
   * nothing is staged, the stage has expired, or the current stage is a different one; the live
   * credentials are then left as they were.
   *
   * SECURITY: Two reconnects can overlap — the owner's, and one a phished victim was tricked into
   * finishing, each replacing the stage. Their tickets are redeemed separately, so a commit of
   * "whatever is staged" would let the ticket from one flow activate the other's credentials. The
   * id ties each ticket to the credentials whose completion minted it.
   */
  commitReconnect(stageId: string): Promise<void>;

  /**
   * For vendors that advertise `providesAuth`, returns the account's email address for use as the
   * user's sign-in identity. The email MUST be verified by the provider (e.g. Google
   * `email_verified`, a GitHub primary+verified email, or a Cloudflare account email) — the
   * Workshop keys accounts by email, so an unverified address would allow account takeover.
   * Returns null when the account has no verified email or the vendor does not support auth.
   */
  getAuthenticatedEmail(): Promise<string | null>;

  /** Get a `GatekeeperUserVerifier` representing this user. */
  getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>>;

  /**
   * Ensure the authorization for the listed grantable resource types (by `urlPattern`) is granted
   * on this account, expanding the grant if needed.
   *
   * Returns the URL for the user to visit to authorize them, or no URL if nothing was needed.
   * Gatekeepers with no grantable resource types should return no URL. A returned URL completes
   * exactly like reconnect(): staged credentials, reconnectComplete(stageId), then
   * commitReconnect(stageId).
   *
   * SECURITY: As with reconnect(), any returned URL is a bearer capability, so the flow must stage
   * the widened grant rather than write it live, and the URL must include a cryptographic nonce.
   */
  ensureResources(resourceTypeIds: string[]): Promise<{url?: string}>;

  // ---------------------------------------------------------------------------
  // Singleton / management-UI capabilities. Present only on accounts created by
  // GatekeeperVendor.createAccount() whose describe() sets AccountDescription.singleton and/or
  // .providesUi. The Workshop gates calls on those declaration flags rather than probing the stub,
  // since RPC stubs cannot reliably report whether an optional method exists.

  /**
   * Get a Durable Object class implementing the account's agent singleton, for accounts whose
   * describe() sets AccountDescription.singleton. The Workshop installs this gatekeeper into the
   * owner's gadgets like any other gatekeeper — as a Facet under the Overseer — and auto-provides
   * its session to the agent as an unnamed capsule. Because it is a normal Gatekeeper, the session
   * (Gatekeeper.startSession) and catalog (Gatekeeper.getAgentCatalog) run gadget-side in the
   * gatekeeper's own worker with no round-trip back through this account DO; every session read is
   * still authorized as an observation via the ApprovalQueue, exactly like any gatekeeper.
   *
   * The returned class is imbued (via `ctx.props`) with whatever the account needs to serve the
   * singleton (e.g. the account id and sharing domain).
   */
  getSingletonGatekeeperClass?(): Promise<DurableObjectClass<Gatekeeper<any>>>;

  /**
   * The account's full-page management UI (iframe HTML + ui capability). `context` is passed fresh
   * per open (not baked into the account): `isAdmin` so admin-gated features reflect current
   * status, and `userSelectionExchange` scoped to this account, through which the account redeems
   * the tickets its UI receives from the Workshop user picker (GatekeeperUserSelection).
   */
  startAppUi?(context: AppUiContext): Promise<GatekeeperUiFrame>;

  // TODO:
  // - Query whether account has scope to access a particular URL.
}

/**
 * Opaque object representing one of a user's accounts. Minted by `GatekeeperUser`, and then passed
 * to `Gatekeeper.addObserver()` or `Gatekeeper.verifyObserverAccess()`, to verify whether the user
 * is able to access a particular Gatekeeper, and to `Gatekeeper.applyCreation()`, to create a
 * resource with the account's authority. Also returned from
 * `GatekeeperUserSelectionExchange.redeem()` for the selected user's eligible accounts with the
 * same vendor.
 *
 * At present, this interface has no methods, because it is merely meant to be passed back to the
 * Gatekeeper that created it.
 *
 * IMPLEMENTATION NOTE: As of this writing, there is no runtime-supported way to "unwrap" a
 * `Fetcher` passed back to its implementer in order to extract the underlying `props`. This will
 * be added eventually. For now, we recommend that the `GatekeeperUserVerifier` implement a public
 * but non-standard method which the same gatekeeper's `addObserver()`, `verifyObserverAccess()`
 * and `applyCreation()` implementations can call. The overseer promises only to pass a
 * `GatekeeperUserVerifier` object back to the same gatekeeper that created it, so they can then
 * call that non-standard method and trust the results.
 *
 * A gatekeeper built into the Workshop that verifies who an observer is, rather than an account of
 * theirs, is handed a verifier the Workshop mints for the observer instead, and its observers
 * choose no account for it.
 */
export interface GatekeeperUserVerifier extends WorkerEntrypoint {}

/** Status of a Git pack stream in its producing gatekeeper. */
export type GitPullStatus =
  | { state: "streaming" | "complete" | "canceled" }
  | { state: "failed"; message: string };

/** One-shot pack stream with an RPC-visible status independent of stream exceptions. */
export interface GitPullTransfer extends RpcTarget {
  /** Claim the raw PACK stream exactly once; consume it to EOF or cancel it. */
  stream(): Promise<ReadableStream<Uint8Array>>;
  /** Snapshot; a consumer that fails before end-of-stream may still see `streaming`. */
  status(): Promise<GitPullStatus>;
  /**
   * How the pack changes the requester's shallow boundary, as reported by the provider before
   * the pack itself. Both lists are empty unless the pull limited `commitHistory` or passed
   * `shallow` commits. A native Git consumer needs this alongside the pack, which doesn't carry
   * it.
   */
  shallowInfo(): Promise<GitShallowInfo>;
}

/** How a pull changes the requester's shallow boundary: Git's `shallow-info` section. */
export type GitShallowInfo = {
  /** Commits the pack includes without their parents. */
  shallow: GitOid[];
  /** Commits from the pull's `shallow` hint whose history the pack now includes. */
  unshallow: GitOid[];
};

/**
 * Names a branch: one chat's stream of submitted, not-yet-applied actions, kept for the chat's
 * whole life. The Workshop mints it. Opaque: compare by equality.
 */
export type BranchId = string;

/**
 * Which pending actions a session sees simulated, and where the actions it submits go. Handed to
 * `Gatekeeper.startSession()` and returned by `HookInitiator.startHook()` beside the session's
 * queue, and fixed for the session's life.
 *
 * An action submitted with `branch: null` is **staged**: it is on no branch. Staged actions are
 * special in three ways:
 *
 * 1. Every view sees them. Staging is not listed in a view; it is always there.
 * 2. They come first. A view's order is the staged actions, then the actions of its branch and
 *    its ancestors, each group in ID order. Simulation replays pending actions in that order.
 * 3. A staged action builds on nothing but other staged actions: it never sees a branch's.
 *
 * A pending action submitted on branch `b` with ID `n` is therefore visible in a view when `b` is
 * null, or `b` is the view's `branch`, or some ancestor has `branch === b` and `through >= n`.
 * Order and fork boundaries rely on a connection's action IDs being unique and increasing in the
 * order `ApprovalQueue.submitAction()` is called.
 *
 * A gatekeeper that ignores the view simulates every pending action to every session, as all did
 * before views existed.
 */
export type BranchView = {
  /**
   * The branch actions submitted through this session join, or null when they join no branch:
   * they are staged.
   */
  branch: BranchId | null;

  /**
   * Branches this one was forked from, nearest first. The session also sees each one's actions
   * whose ID is at most `through`, an action ID of this connection. Absent for a branch that was
   * never forked.
   */
  ancestors?: {branch: BranchId, through: number}[];
};

/**
 * Interface exposed by a Gatekeeper instance implementing a specific resource binding on a
 * specific Gadget.
 *
 * The Gatekeeper executes as a Durable Object Facet, where it is a child of the Overseer. This
 * interface is exposed to the Overseer, not directly to the Gadget.
 *
 * A Gatekeeper may mint persistent stubs to itself with `this.ctx.restore(params)` and a
 * `[restore](params)` method (see `ApprovalQueue.bindHook()`), e.g. for its worker's push handler
 * to deliver events through. They keep restoring until the connection is removed from the
 * workspace, and reach whatever `[restore]()` returns: return a target narrowed to the stub's
 * purpose, never the Gatekeeper itself (which answers Overseer-only calls such as `applyActions()`),
 * and keep the stubs within the gatekeeper's own worker.
 */
export interface Gatekeeper<Session> extends DurableObject {
  /**
   * Get more info on the specific resource without actually granting access. This information is
   * to be presented to the user in the UI, before the user actually confirms they want to grant
   * access.
   */
  describe(): Promise<ResourceDescription>;

  /**
   * Returns the a subset of the type definitions returned by
   * GatekeeperVendor.getTypeScriptTypes(), specifically covering types used by this Gatekeeper.
   * This allows the agent to be provided with only types relevant to them rather than the entire
   * API space of the vendor, which may support many kinds of resources.
   */
  getTypeScriptTypes(): Promise<string>;

  /**
   * Catalog of action kinds whose actions may carry `autoApprovable: true`, for pre-approval UIs
   * that let a user enable a rule for a kind before any such action has been submitted. Each entry
   * is the {tag, label} an action of that kind carries on its ActionDescription.actionKind. The
   * catalog approves nothing by itself: the user must enable a rule for the kind, and each submitted
   * action's own `autoApprovable` verdict still gates it. Gatekeepers with no auto-approvable
   * actions return [].
   */
  getAutoApprovableActions(): Promise<ActionKind[]>;

  /**
   * Get the capability representing this resource's RPC interface which will be provided to the
   * Gadget.
   *
   * Every operation performed through this session must be submitted to the approval queue.
   * Observations (read-only operations) must be authorized before data is returned to the caller.
   * Side-effecting actions must not actually be performed until they are approved.
   *
   * It is suggested that the gatekeeper "simulate" actions that have not been approved yet, that
   * is, the `Session` interface should reflect the state of the resource as if all actions had
   * been applied. This allows the Gadget to keep working, potentially queuing up additional
   * dependent actions. That said, there is no strict requirement that a gatekeeper does such
   * simulation -- it is really up to the gatekeeper author to decide what is appropriate for the
   * particular API.
   *
   * `branch` is the view the session reads through and submits to, fixed for its life; the same
   * one `approvalQueue.getBranch()` returns (see `BranchView`). The Workshop always passes it. It
   * is optional only because a validator sharpened by this interface refuses a missing required
   * argument, and callers written before views existed, such as gatekeepers' tests, omit it. A
   * call without it is a session outside any chat: `{branch: null}`.
   */
  startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<Session>;

  /**
   * Bounded, user-specific metadata the agent uses to discover entries reachable through this
   * gatekeeper's session, without paging the full session API. Implemented only by gatekeepers
   * whose session benefits from a discovery index (e.g. an agent singleton like the Context
   * Library); most gatekeepers omit it. The Workshop loads the catalog into every chat's prompt on
   * every turn, so it is not an observation and must not contain anything that would need observer
   * verification: the item's title and description are all that is revealed, and reading the item
   * through the session is where the observation happens. Return null only when this gatekeeper has
   * no catalog at all: the Workshop then stops asking this connection until the workspace next
   * restarts. A catalog that is empty right now is `{entries: []}`. Return the entries the agent
   * most needs first and pass them through `boundAgentCatalog()`, since both that clamp and the
   * Workshop's drop from the tail.
   */
  getAgentCatalog?(): Promise<AgentCatalog | null>;

  /**
   * Informs the gatekeeper that a new user is being added to the Gadget with the potential to see
   * all data that was read from this Gatekeeper in the past.
   *
   * `id` is a unique, stable, but opaque string chosen by the overseer to identify this user in
   * the context of this gadget.
   *
   * The gatekeeper must verify that the given user is allowed to directly observe everything that
   * has been observed through this gatekeeper in the past. If this is not the case, addObserver()
   * must throw an exception.
   *
   * If this returns without throwing, the Gatekeeper must remember that this user is now an
   * observer. If any future observation must be hidden from this observer, then the
   * `ObservationDescription` must include the `excludeObservers` property to indicate who is not
   * permitted to see the observation.
   *
   * `addObserver()` may be called again with the same user ID. If so, the gatekeeper should re-run
   * the same verifications it would have done if the user were newly-added. The overseer may run
   * this periodically to check if the user's access to the resource may have been revoked.
   *
   * For most gatekeepers, addObserver() should simply check that the user is allowed to read the
   * target resource in general -- there's no actual need to check against a log of past
   * observations. For gatekeepers that provide broad access to a user's resources, though, it may
   * be unlikely that any other user could possibly have access to everything the gatekeeper provides.
   * In these cases, logging what was actually observed makes things more useful.
   *
   * For example, imagine a gatekeeper that grants access to a user's email inbox. Full access to
   * an inbox is extremely personal and usually no other user can possibly be permitted such broad
   * access. However, if the Gadget itself carefully reads only emails addressed to a particular
   * mailing list, then it is OK to reveal those observations to any member of the mailing list.
   * The gatekeeper should ideally permit observers who are mailing list members.
   *
   * The Workshop calls this for every connection, whether or not its observations report
   * `ObservationDescription.subresources`, and checks the subresources they recorded itself,
   * through `verifyObserverAccess()`: a collaborator must pass both. So a gatekeeper need not
   * track here what its reads report as subresources, but must keep enforcing everything else:
   * any binding-wide requirement its reads rely on (such as tenant membership), the reads that
   * omit subresources, and whatever it recorded before it began reporting them.
   */
  addObserver(id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void>;

  /**
   * Notifies the gatekeeper that it can stop tracking the given observer, who was previously
   * added using `addObserver()`. The gatekeeper no longer needs to verify whether each observation
   * is safe for this observer.
   *
   * This method must be idempotent: If the gatekeeper is unaware that this user was ever added, it
   * should just ignore the call rather than throw.
   */
  removeObserver(id: string): Promise<void>;

  /**
   * Required of a gatekeeper whose observations report `ObservationDescription.subresources`:
   * which of `observers` can read every one of `subresources` now. See
   * `ObservationDescription.subresources` for the Workshop's audience and scheduling policy.
   * Answers must not depend on whether the check is for read authorization or admission; the
   * Workshop does not identify which.
   *
   * Each observer's `id` is the opaque observer ID `addObserver()` and `excludeObservers` use,
   * unique within one call. It is not a cache key: the same observer may arrive later with a
   * different account's verifier. Each `verifier` was minted by this gatekeeper's vendor (see
   * `GatekeeperUserVerifier`), or for a gatekeeper built into the Workshop by the Workshop, and is
   * meant for this call only. A call carries at most 10,000
   * subresource IDs, never none; the Workshop splits larger checks.
   *
   * `allowedObserverIds` lists the IDs of the observers whose account can read every one of
   * `subresources`; every observer it omits is denied. Throw if access cannot be determined
   * (expired credentials, provider outage). A throw, a malformed result, or an ID that was not
   * passed in denies every observer in the call.
   *
   * The Workshop may call this while one of this gatekeeper's own `authorizeObservation()` calls
   * is pending, so it must not wait on anything a read holds while it awaits authorization.
   */
  verifyObserverAccess?(
    observers: {id: string, verifier: Fetcher<GatekeeperUserVerifier>}[],
    subresources: string[],
  ): Promise<{allowedObserverIds: string[]}>;

  /**
   * Describe current read grants for advisory share preflight, without identifying prospective
   * observers. Mirror addObserver() for binding-wide requirements and verifyObserverAccess() for
   * requested subresources. An empty list still asks about the binding.
   *
   * Even a complete grant list proves neither effective access (e.g. stale email addresses or
   * shared-drive restrictions) nor who could see a write (e.g. edits automatically republished
   * to the web). Do not use this to skip observer verification or authorize disclosure.
   */
  describeAccess?(subresources: string[]): Promise<AccessDescription>;

  /** Returns the provider for describe().hasSlashCommands, if supported. */
  getSlashCommandProvider?(): Promise<SlashCommandProvider>;

  /**
   * Returns client-side code that draws this connection for a person, as a gadget's UI draws a
   * gadget: its modules as a gadget's file tree holds its UI, each as written. `client.js` is the
   * entry, and the import rules of a gadget's UI apply. Its default export's `main()` starts it, as
   * `UiBundle.modules` says: a `client.js` with no default export, a gadget's legacy form, is
   * refused, and one whose default export has no `main()` never starts.
   *
   * The connection is drawn as a gadget: a session from `startSession()` stands where a gadget's
   * server would, as `main()`'s first argument. The code therefore holds no more than a gadget
   * bound to this resource would, and its reads and actions go through the approval queue like any
   * other. The Workshop records those reads against the connection's own workpiece, not against
   * any gadget that binds it.
   *
   * describe().hasGadgetUi says the code draws the resource as a whole. A gatekeeper whose actions
   * say where their change shows (`ActionDescription.location`) returns code that draws the item
   * there, and leaves `hasGadgetUi` unset when that is all its code draws.
   *
   * Returns code only. The Workshop calls this with no session, so nothing here is an observation.
   * The code may therefore not depend on anything read from the provider: what the resource holds
   * is read by the code, through its session.
   */
  getGadgetUi?(): Promise<UiModule[]>;

  /**
   * Renders a static HTML approval card for pending action `action` (the numeric ID passed to
   * `ApprovalQueue.submitAction()`), or `null` when that action has no card or is no longer
   * pending in this gatekeeper's storage.
   *
   * Called on demand by the Overseer when a client displays a pending approval card; never stored
   * in the action log. Called with no session, so nothing here is an observation: return only data
   * from the pending action record and `description` that `description` (its prose and fields) may
   * show, never unguarded provider reads. Gatekeeper scripts, network requests, popups, and
   * top-level navigation are blocked by frame policy (and parent CSP makes `<a href>` unusable
   * inside the frame), so emit plain text rather than `<a href>` and escape all untrusted values
   * (see `@gadgets/gatekeeper-kit/action-card`).
   */
  renderActionCard?(action: number, description: ActionDescription): Promise<string | null>;

  /**
   * Stream a self-contained Git pack containing the requested objects and related objects
   * selected by `options`. The stream contains raw PACK bytes, not Git protocol framing, and
   * must not require delta bases from an earlier fetch.
   *
   * The overseer will only ever pull objects that it knows the gatekeeper has, for one of the
   * following reasons:
   * * The object is a commit this gatekeeper advertised via `GitCache.advertiseCommit()`.
   * * The object was referenced by another object populated by this gatekeeper (e.g. it is the
   *   parent of another commit from this gatekeeper).
   * * The object had been populated by this gatekeeper in the past, but was subsequently evicted
   *   from the cache.
   *
   * Each requested object must be included (unless it is reachable from `options.haves`) or the
   * stream must fail. The returned RPC capability also reports the terminal status: Workers RPC
   * can replace a stream's original exception with a generic disconnect, so consumers must check
   * `status()` after ingestion fails to recover the producer's error. After draining the stream,
   * require `complete` before accepting the transfer. Dispose the capability when finished. A
   * filter may omit objects only beyond those requested: the overseer requests an exact blob with
   * no `filterBlobSize`, and stores blobs of any size.
   *
   * With no filters, the pack must contain the complete trees and blobs for the requested
   * commits. This supports native Git as well as lazy cache population. Consumers own their
   * storage/transfer limits.
   *
   * The workspace also pulls history it has never stored, to serve native Git in a container
   * that has mounted a worktree (see `WorktreeReplicator.gitPull()`). Such pulls pass the
   * container's `haves` and `shallow` commits, so the pack leaves out what it already has. Before
   * pulling a commit outside the cases above, the workspace confirms it is an ancestor of a
   * commit the gatekeeper is known to have, with a commit-only pull (`filterTreeDepth: 0`) of the
   * commit whose `haves` are those known commits: an empty pack means it is an ancestor.
   *
   * If the gatekeeper ever uses `GitCache`, it MUST implement `gitPull()`. Otherwise, it can leave
   * the method unimplemented.
   */
  gitPull?(oids: GitOid[], options: GitPullHints): Promise<GitPullTransfer>;

  // ---------------------------------------------------------------------------
  // Callbacks invoked by the overseer to apply (or reject) actions that were previously queued
  // for approval via the ApprovalQueue.
  //
  // Each action is identified by a sequential integer action ID, assigned by the gatekeeper when
  // it submits the action for approval. The action ID is passed back to these methods so the
  // gatekeeper can look up the action details in its own storage.

  /**
   * `actions` were approved: apply them, in the order given.
   *
   * The list is complete. A view's actions fall in two groups: the staged actions, and those on
   * the branch and its ancestors (see `BranchView`). From each group, the list names every action
   * the Workshop holds pending with an ID up to the highest it names there. A gatekeeper may
   * therefore work from the view and those two bounds instead of from each action: an action it
   * knows the Workshop accepted (`ApprovalQueue.submitAction()` returned) that falls within them
   * is on the list. Actions submitted before the gatekeeper implemented this method belong to
   * neither group: one is applied only when a list names it, ahead of the rest, in ID order.
   *
   * Every action named is one the Workshop holds, so naming it confirms it (see
   * `ApprovalQueue.submitAction()`). A record still waiting for its `submitAction()` reply is
   * applied if the list names it and left alone if not. An action named here that the
   * gatekeeper does not hold is left out of the result.
   *
   * Implementing this method is how a gatekeeper declares that it has adopted branches: every
   * action it submits is recorded on its queue's branch, and the Workshop applies every pending
   * action on the connection through this method, never through `applyAction()`.
   *
   * Stop at the first action that cannot be applied, and report it. Nothing after it may be
   * applied: later actions are often built on earlier ones, and an action is only ever skipped by
   * being rejected (`rejectAction()`), never by being passed over.
   *
   * May return before the end of the list, with no failure, to bound the call's duration. The
   * Workshop calls again with what is left, as long as a call applied something. A call that
   * applies nothing and reports no failure says nothing in the list is left to apply.
   *
   * Throwing tells the Workshop nothing about what was applied, and it will call again later. A
   * repeated call applies whatever is still pending and must not repeat an effect.
   *
   * `cache.buildPack(actions)` builds one pack for the pushes of the actions it names, which
   * must be among this call's. `cache`'s read view is `branch`'s (see `GitCache`).
   */
  applyActions?(branch: BranchView, actions: number[], cache: RpcStub<GitCache>)
      : Promise<ApplyActionsResult>;

  /**
   * Optional. `actions`, pending on `branch`'s branch, are staged from now on: every session sees
   * them, as it does any staged action (see `BranchView`), in ID order among the staged actions.
   * They are applied later, by `applyActions()`, like any other. The Workshop calls this only for
   * a gatekeeper that implements `applyActions()`, when a user accepts a branch's changes to a
   * resource that is not created yet (see `applyCreation()`). One that offers creation must
   * implement it: the Workshop treats the accepted actions as staged either way, and passes them
   * to `applyActions()` with a staged view once the resource is created.
   *
   * The list is complete, as `applyActions()`'s is: it names every action the Workshop holds
   * pending on the branch and its ancestors with an ID up to the highest it names. A gatekeeper
   * may therefore work from the view and that bound instead of from each action. An action is
   * never passed over: one that is not to be staged was rejected first (`rejectAction()`).
   *
   * Naming an action confirms it, as in `applyActions()`. Calling again with the same actions
   * changes nothing. Throwing tells the Workshop nothing was staged, and it will call again.
   */
  stageActions?(branch: BranchView, actions: number[]): Promise<void>;

  /**
   * @deprecated Implement `applyActions()` instead. Called only for a gatekeeper that does not
   * implement it, once for each action.
   *
   * Action was approved. This call should apply the action (or schedule it to be applied).
   *
   * If this throws an exception, the user will be informed that the action failed and given the
   * opportunity to retry or discard.
   *
   * Depending on policy conditions, an action may be approved and applied automatically. However,
   * the gatekeeper is nevertheless expected to submit all actions for approval; there is no mode
   * in which it's OK to skip the check.
   *
   * To the maximum extent possible, implementations of `applyAction()` should be idempotent, as
   * a poorly-timed crash may cause the overseer to fail to record that an `applyAction()`
   * completed, and the user will likely then try to apply the action again in the future.
   *
   * `cache` provides access to the workspace's git cache, which is often needed at apply time
   * (when no `ObservationAuthorizer` is available). In fact, this stub points to a wrapper around
   * `GitCache` that is scoped specifically for this action, which enables the `buildPack()` method
   * to function -- it will build a pack specifically for the set of commits that had been listed
   * in the action's `ActionDescription.pushedCommits`. Actions that don't interact with git can
   * ignore this parameter (and can even omit the parameter from their `applyAction()`
   * declaration).
   */
  applyAction?(action: number, cache: RpcStub<GitCache>): Promise<void>;

  /**
   * Indicates that an action was rejected by the user. The gatekeeper should clean up any
   * associated storage.
   *
   * Rejecting withdraws the action and must succeed even when the provider outcome of an earlier
   * `applyAction()` is uncertain: refusing would leave the user no way to clear it. The gatekeeper
   * stops tracking the action; an effect that already landed at the provider stays.
   *
   * If the returned `restart` flag is true, rejecting this action requires restarting the Gadget.
   * This is sometimes needed by gatekeepers that simulate actions as if they had been approved --
   * the session may be in a state that is difficult to roll back without confusing the Gadget.
   * The Overseer will take care of the restart, possibly after rejecting other actions.
   *
   * `rejected` lists other pending actions that can no longer be applied without this one and
   * were rejected along with it. The Workshop records them as rejected too.
   */
  rejectAction(action: number): Promise<void | {restart?: boolean, rejected?: number[]}>;

  /**
   * For a gatekeeper from GatekeeperVendor.createResource(): a user approved its creation, so
   * create the resource at the provider through the account they chose, whose verifier is
   * `creator`, configured as `configuration` says: what the approver chose in that account's
   * GatekeeperUser.startCreationConfigurator(), or null for no choice, meaning the vendor's
   * default. It comes from the approver's client, so treat it as untrusted input. Returns the class
   * to use from then on, imbued with the real resource as that account's getGatekeeperClassFor()
   * would return it, and the resource's URL. The Overseer restarts this facet on that class before
   * anything else reaches it; storage carries over, so actions queued against the simulated
   * resource apply through the new class. Should be idempotent, for the same reason as
   * applyAction(). If an earlier attempt may already have created the resource, keep that
   * attempt's account, and bring the resource to `configuration` or throw: actions queued behind
   * the creation apply as soon as this returns. Only that account's own approver may change it, so
   * if `creator` is another account, throw unless it already is as `configuration` says.
   *
   * If the user rejects the creation instead, the Overseer removes this gatekeeper, rejecting
   * its queued actions without calling rejectAction(): its storage is deleted with it.
   */
  applyCreation?(creator: Fetcher<GatekeeperUserVerifier>, configuration: string | null)
      : Promise<{class: DurableObjectClass<Gatekeeper<any>>, resourceUrl: string}>;

  /**
   * Attempts to revert an action that was already applied.
   *
   * Gatekeepers are not required to implement this. If unimplemented, the user will be instructed
   * that they need to perform the revert manually based on the action description. High-quality
   * gatekeepers should almost always implement this, though.
   *
   * If the returned `message` is non-null, it is Markdown to be displayed to the user. This may
   * be used, for example:
   * - To give the user additional instructions on how to complete the revert, if not all of it
   *   could be done automatically.
   * - To explain to the user why a revert is not possible, e.g. if other stacked modifications
   *   have been made on top which must be reverted first. (`canRetry` may be true in this case.)
   *
   * `canRetry` should be true if the revert failed (for a reason described in `message`), but
   * it could make sense to retry later. In this case the UI will continue to give the user the
   * option to revert.
   *
   * `restart` has the same meaning as for `rejectAction()`.
   */
  revertAction(action: number):
      Promise<void | {message?: string, canRetry?: boolean, restart?: boolean}>;
}

/** What a call to `Gatekeeper.applyActions()` did. */
export type ApplyActionsResult = {
  /** The actions this call applied, in the order applied. */
  applied: number[];

  /**
   * Present when the call stopped at an action it could not apply. Every later action in the
   * list was left unapplied because of it.
   */
  failed?: {
    action: number,
    /** Shown to the user. */
    message: string,
    /** False when applying again cannot succeed, so the action can only be rejected. */
    retryable: boolean,
    /**
     * True when the provider may have applied the action anyway: the attempt failed after it
     * reached the provider, say a timeout. With `retryable: false`, the outcome is settled and a
     * later call naming the action must report the same failure without attempting it again, since
     * that could apply it twice. With `retryable: true`, the next call may only retry a read-only
     * recovery check and must not redispatch the write unless that check proves it did not happen.
     * The kernel leaves it pending, and what follows it waiting, until a user decides it.
     */
    outcomeUnknown?: true,
  };
};

export interface ObservationAuthorizer extends RpcTarget {
  /**
   * Check whether the gadget should be permitted to make an observation (that is, to read some
   * data from an external service). The gatekeeper calls this on every read operation, and must
   * wait for the response before returning anything to the gadget. The method will return normally
   * if the operation is permitted, or throw an exception if not; the exception should propagate
   * through to the gadget.
   *
   * In many cases, the gatekeeper should actually call this *after* fetching the data from the
   * remote service, so that the description can include details about the actual data. As long
   * as the operation is strictly read-only, and the call is made before actually returning any
   * data to the gadget, this is OK.
   *
   * When `description.subresources` is present, returning normally also means the Workshop
   * recorded them and completed the checks required by `ObservationDescription.subresources`.
   */
  authorizeObservation(description: ObservationDescription): Promise<void>;

  /**
   * Get the workspace's git cache, scoped to this gatekeeper (see `GitCache` for the view rules).
   *
   * A gatekeeper whose API returns git commit IDs should advertise them through this cache
   * (`GitCache.advertiseCommit()`) so that the overseer knows where to pull them from when they
   * are needed (see `Gatekeeper.gitPull()`). It may also pre-populate the cache with the commits'
   * actual content (`GitCache.put()`); a hash-verified `put()` upgrades an advertisement to proof
   * of possession.
   */
  getGitCache(): Promise<GitCache>;

  /**
   * Throws unless this session can still act: for a session the agent's code opened, unless that
   * code execution (an `executeCode` call) is still running and the user hasn't stopped its turn;
   * for a hook firing, unless the hook is still enabled; for any session, unless its gatekeeper
   * connection still exists. A broken stub (say, because the workspace restarted) throws too.
   * Either way, the session is over.
   */
  requireLive(): Promise<void>;

  /**
   * Holds `watcher` until this session ends, then releases it, which runs its
   * `[Symbol.dispose]()`. That happens however the session ends. Most importantly, if the
   * workspace crashes or restarts, its stub is dropped, so the runtime disposes `watcher` without
   * the workspace's help. It is also released when the session's execution finishes or times
   * out, or the user stops its turn (even if the execution's code is still running, since running
   * code can't be interrupted); when its hook is disabled or deleted; when its gatekeeper
   * connection is removed; or when the gatekeeper releases this authorizer. Use it to stop work
   * the session started, such as a container command. If the session has already ended,
   * `watcher` is released at once.
   *
   * Dispose of the returned handle to stop watching; `watcher` is then released at once. A handle
   * whose connection to the workspace breaks is disposed too, so `watcher` is released then.
   */
  watchSession(watcher: RpcStub<RpcTarget>): Promise<RpcStub<RpcTarget>>;

  /**
   * The ID of the agent's code execution (an `executeCode` call) that opened this session, the
   * same for every session it opens, on any gatekeeper; undefined for a session with none (a
   * user's, a gadget's, a hook firing's). It only identifies the execution: no API accepts it as
   * proof of anything.
   */
  getExecutionId(): Promise<string | undefined>;

  /**
   * The view this authorizer's holder reads through (see `BranchView`): for a session's queue,
   * the one handed over with it to `Gatekeeper.startSession()` or from
   * `HookInitiator.startHook()`. For code that holds only the authorizer, such as a slash
   * command's `invoke()` or a helper that was passed a queue alone.
   */
  getBranch(): Promise<BranchView>;
}

/**
 * Macro expansion produced by a slash command. An absent message suppresses the generated
 * agent-visible message and agent turn; the visible command event remains in chat history.
 */
export type SlashCommandResult = {
  /** Optional skill name for the display badge. Commands that do not represent skills omit it. */
  skillName?: string;

  /**
   * Final text to insert into chat as if the user had sent it. The provider owns all formatting and
   * argument handling; Workshop stores this as an ordinary generated user message.
   */
  message?: string;
};

/** One slash command offered by a Gatekeeper. This is picker metadata only. */
export type SlashCommandDescriptor = {
  /** Opaque ID local to this provider. Passed back to invoke(). */
  id: string;

  /** Name shown after `/` in the picker. */
  name: string;

  /** Short description shown in the picker. */
  description: string;

  /** Optional label for the underlying resource (e.g. a collection path), used when names collide. */
  resourceLabel?: string;
};

/**
 * Optional API for a Gatekeeper that offers slash commands.
 *
 * list() returns non-sensitive picker metadata. Before invoke() returns expansion text derived from
 * protected data, it must use `authorizer` to authorize and audit the read. The provider cannot
 * submit actions or bind hooks.
 */
export interface SlashCommandProvider extends RpcTarget {
  /**
   * Complete catalog of commands offered by this provider. Providers should keep this reasonably
   * small.
   */
  list(): Promise<SlashCommandDescriptor[]>;

  /**
   * Runs the command identified by `id`, which must be an ID previously returned by list().
   * `args` is the unparsed natural-language text following the command. The provider owns all
   * expansion semantics and may return final text to insert as an ordinary user message.
   * `authorizer` remains authorization and audit only. The provider must reject unknown IDs.
   */
  invoke(
    id: string,
    args: string,
    authorizer: RpcStub<ObservationAuthorizer>,
  ): Promise<SlashCommandResult>;
}

/**
 * Used by a gatekeeper to request an action that has side effects (is not read-only). Any such
 * action may be subject to human-in-the-loop approval and audit logging. Whether or not review is
 * actually required, the gatekeeper must still submit all actions and wait for apply() to be
 * called before applying them.
 */
export interface ApprovalQueue extends ObservationAuthorizer {
  // TODO: Method to indicate that the gadget tried to perform an action that the gatekeeper itself
  //   hasn't been authorized to do (e.g. the user hasn't authorized the right OAuth scopes). The
  //   system should direct the user to the right UI to authorize the action.

  /**
   * Submit an action for approval.
   *
   * Unlike `authorizeObservation()`, `submitAction()` is fully asynchronous. It returns
   * immediately (that is, the returned Promise resolves quickly), but the action may not actually
   * be carried out until much later. It's intended that the user might not approve actions until
   * hours or days later, but this shouldn't cause any problems.
   *
   * `action` is a sequential integer action ID assigned by the gatekeeper. It will be passed back
   * to the Gatekeeper's applyActions() (or applyAction()) or rejectAction() when the action is
   * later approved or rejected.
   *
   * `description` describes the action in a way that can direct UI representation and policy
   * enforcement details.
   *
   * Simulation is sound only if the gatekeeper simulates nothing the Workshop does not hold. The
   * record must exist before this call, since its ID is the argument, and the Workshop may apply
   * the action before the gatekeeper sees this call return. So:
   *
   * 1. Store the action before submitting it, in a state nothing reads. Until rule 2 holds, it is
   *    not simulated, no other action may depend on it, and nothing derived from it is returned
   *    to a caller.
   * 2. It becomes visible when this call returns, or when the Workshop shows it holds it: a
   *    `rejectAction()` naming it, an `applyActions()` whose list names it, or `holdsAction()`
   *    answering yes.
   * 3. If this call throws, the Workshop may still have recorded the action and lost only the
   *    reply. Unless rule 2 already made the record visible, ask `holdsAction()`. If the Workshop
   *    does not hold the action, it was not accepted: delete the record, and whatever was created
   *    for it. The Workshop will not call `rejectAction()` for it. With no answer, leave the
   *    record unread for rule 4.
   * 4. An unconfirmed record found when the facet starts, or left by rule 3, stays unread until
   *    it is settled: its caller saw the submission fail, but the Workshop may have recorded it.
   *    Ask `holdsAction()` through the next session's queue, and let that session neither read
   *    nor submit until the answer is in. Make the record visible if the Workshop holds the
   *    action, and delete it if not. If the Workshop names it first, rule 2 settles it.
   *
   * A connection's action IDs must be unique and increase in the order this method is called
   * (see `BranchView`).
   *
   * TODO: It would be nice if we can link this with the output gate so that if the submission
   *   does not complete, any SQL writes performed just before submit() are rolled back...
   */
  submitAction(action: number, description: ActionDescription): Promise<void>;

  /**
   * Whether the Workshop holds, pending, the action this connection submitted as `action`. For
   * settling a record whose `submitAction()` call was cut off by a restart, so that the
   * gatekeeper never learned whether it was accepted (see `submitAction()`, rule 4).
   */
  holdsAction(action: number): Promise<boolean>;

  /**
   * Notifies the overseer that the gadget (or an agent) has requested to register a persistent
   * callback hook.
   *
   * `callback` is the stub received from the Gadget, which is intended to be called whenever some
   * event occurs. Although `callback` is always a persistent stub (see below), the gatekeeper
   * should NOT try to store it on its own; it should always pass it to `bindHook` for the overseer
   * to store. Why? Because the callback needs to be bound to a particular gatekeeper *session*.
   * At the time you are calling `bindHook()`, the callback is tied to the session that is tied
   * to the `ApprovalQueue`. But that session will end at some point, after which the callback stub
   * you received is revoked. When you call HookInitiator.startHook() later on, that actually
   * initiates a *new* session (returning a new `ApprovalQueue`), and the callback returned then
   * is tied to that session instead.
   *
   * `controller` is an object implemented by the gatekeeper which allows the overseer to enable
   * or disable the hook.
   *
   * The hook is not immediately enabled, as the user may need to approve it first. If and when
   * the user has approved, the overseer will call controller.enable() to request that the the
   * gatekeeper begin delivering hook events. If the user never approves, no call will ever be
   * made. Therefore, the gatekeeper should avoid storing any state until the hook is enabled.
   * Typically, the `HookController` implementation should capture all information it needs to
   * register the hook into `props` so that it doesn't need to store anything elsewhere.
   *
   * In a typical implementation, the gatekeeper may expose an API to the gadget like:
   *
   *     onSomeEvent(callback: RpcStub<SomeInterface>)
   *
   * Where `SomeInterface` can be either an RpcTarget-derived interface, or a function type, but
   * either way the stub must be a persistent stub (see below). The gadget could call `onSomeEvent`
   * directly, but more commonly an agent will call it in a one-off `executeCode` tool call, since
   * this is usually one-time setup, not something that happens programmatically. The
   * implementation of `onSomeEvent` constructs a `HookController` implementation whose `props`
   * specify the details of the event to be hooked, then calls `bindHook()` to register the hook.
   * When the user approves, the overseer calls `controller.enable()`, which takes the provided
   * `HookInitiator` object and stores it somewhere where it can be invoked whenever "SomeEvent"
   * occurs. When the event occurs, first the gatekeeper calls `hookInitiator.startHook()` to
   * notify the overseer that a hook is incoming. The overseer returns back the original `callback`
   * stub along with an `ApprovalQueue`. Next the gatekeeper calls `authorizeObservation()` on the
   * `ApprovalQueue` -- since a hook invocation is almost always an observation of some sort.
   * Finally, it invokes the `callback` object to deliver the event to the gadget.
   *
   * Persistent stubs are (as of this writing) a relatively new feature of the Workers Runtime.
   * A worker can construct an `RpcStub` that is "persistent", meaning it can be stored into
   * Durable Object storage, as well as be used as part of the `props` for a WorkerEntrypoint. To
   * create such a stub, the worker:
   * 1. Implements a `[restore](params)` method, then
   * 2. Calls `ctx.restore(params)` to invoke that method.
   *
   *     import {restore, RpcTarget, DurableObject} from "cloudflare:workers";
   *
   *     class Gadget extends DurableObject {
   *       [restore]({type: string, greeting: string}) {
   *         switch (type) {
   *           case "greeter":
   *             return new Greeter(greeting);
   *           default:
   *             throw new Error("unknown restore params");
   *         }
   *       }
   *
   *       async registerSomeHook() {
   *         // Create a persistent stub.
   *         let callback = await this.ctx.restore({type: "greeter", greeting: "Hello"});
   *
   *         // Register it against a hook offered by some gatekeeper API.
   *         await this.env.SOME_GATEKEEPER.onSomeEventHook(callback);
   *       }
   *     }
   *
   *     // Some sort of RpcTarget implementation (just an example).
   *     class Greeter extends RpcTarget {
   *       constructor(greeting) {
   *         super();
   *         this.greeting = greeting;
   *       }
   *       greet(name) {
   *         return `${this.greeting}, ${name}!`;
   *       }
   *     }
   *
   * The idea here is that `ctx.restore(params)` creates a *persistent* stub which can be
   * re-created any time it is needed by calling the `[restore]()` method with the same params
   * again. The params themselves also have to be persistable.
   */
  bindHook<Hook extends RpcTarget>(
        controller: Fetcher<HookController<Hook>>, callback: RpcStub<Hook>,
        description: HookDescription): Promise<void>;

  /**
   * A Fetcher that applies this session's caller's fetch policy: which hosts the caller may reach,
   * GET and HEAD only, no credentials. It is for code the gatekeeper hosts on the caller's behalf,
   * such as a container's outbound traffic. The gatekeeper's own calls to its vendor keep using
   * its own `fetch()`. A refused request is answered with a 403 (405 for the method) whose
   * `Cloudflare-OS-Fetch-Refused` header says why, with the reason as its body. On
   * `approval-requested`, which only an agent caller gets, nothing more need be done: the agent's
   * turn ends, and it runs its code again once the user approves. A redirect goes back to the
   * requester to follow, except a user-approved URL's, which the Fetcher follows itself: that
   * response's `Cloudflare-OS-Fetch-Url` header names the URL it came from, since its `url` and
   * `redirected` describe only the request sent.
   *
   * The workspace decides each request by its policy as it stands at that moment, and records the
   * ones it allows, except requests to the deployment admin's trusted hosts: the Fetcher allows
   * those itself, by the trusted hosts as they stood when it was made, and nothing records them.
   * It may be stored, in the gatekeeper's Durable Object storage for example, and used from later
   * calls. But a Fetcher taken in a session for an agent's code execution serves that execution:
   * once it ends, the workspace refuses the requests it decides. So take a new Fetcher in each
   * such session that hosts code.
   *
   * An environment the Fetcher filters serves one workspace. Data from one workspace and a
   * Fetcher from another must never share it: an unrestricted workspace's Fetcher would let the
   * other's restricted data out. To move an environment to another workspace, discard everything
   * it retained first.
   *
   * Throws if the session has ended (see `requireLive()`).
   */
  getFetcher(): Promise<Fetcher>;
}

/** What a gadget is about to read from an external service, for `authorizeObservation()`. */
export type ObservationDescription = {
  /** Brief one-line summary of the observation, like an email subject line, to display in a list. */
  title: string;

  /**
   * A complete description of the action to be taken, in Markdown-formatted natural language.
   * This will be displayed to the approver. It must include all details that might be relevant to
   * consider before approving.
   */
  description: string;

  /** Values shown literally after `description`, as in `ActionDescription.fields`. */
  fields?: ActionField[];

  // ----------------------------------------------------------------------------
  // Policy hints
  //
  // TODO: Define policy hints that might allow a policy engine to make better decisions. A policy
  // engine might want to know things like:
  // - Does the observation include free-form content (that could include prompt injection
  //   attacks)?
  // - Who are the users who may have contributed to such free-from content (to judge if they are
  //   prompt injection risks).
  // - If this content may contain secrets, who are the users that are allowed to view it? This
  //   can help detect situations where the gadget could leak information.

  /**
   * If true, then this observation contains sensitive information that must only be shown to
   * people who are verified to have access to the same data. This means:
   * - Every collaborator must pass this gatekeeper's `addObserver()` to open the gadget, so a
   *   gatekeeper whose `addObserver()` always throws makes the gadget effectively unshareable
   *   once it has made one of these observations.
   * - Once observed, the gadget enters a restricted mode: web fetches reach only the hosts the
   *   deployment admin trusts with such data (none by default) or, where the admin allows it, a
   *   URL a user approves, and every action
   *   requires manual approval -- auto-approval rules are suspended. The approver is shown the
   *   action's full `description` and is responsible for checking it contains none of the
   *   restricted data. An action whose description is not complete
   *   (`ActionDescription.descriptionIsComplete`) is accepted and flagged to the approver; only
   *   git pushes are refused. The kernel does not restrict which connections may be acted on.
   *
   * TODO(someday): The restricted mode is a blunt instrument. It should be possible to perform
   *   actions whose visibility is limited to people verified to have access to the same data: an
   *   action should declare who can see its effects, and each restricted producer verify that
   *   every such person can already see the data.
   */
  containsRestrictedData?: boolean;

  /**
   * If true, then once any observation carrying this flag is authorized, only collaborators the
   * owner added directly keep access: share links stop granting anything (none can be created,
   * copied, or redeemed), and people who joined through a link or through another collaborator
   * lose access, restarting the gadget if any are present. After that, only the owner can add
   * collaborators, one at a time. Those who remain are still subject to `addObserver()`
   * verification on every open.
   *
   * Typically paired with `containsRestrictedData`, for data sources whose own sharing model
   * requires each recipient to be granted access individually.
   */
  ownerInvitesOnly?: boolean;

  /**
   * If present, then this observation includes data that must not be revealed to the given
   * observer IDs, who were previously added via `Gatekeeper.addObserver()`.
   *
   * If the call to authorizeObservation() succeeds, then the overseer is promising to ensure that
   * these users will not see this observation. How it does this is up to the overseer, but in
   * practice it may be one of:
   * - The user had already been removed.
   * - The overseer revoked the user's access synchronously (however, in practice, we don't do
   *   this, because it would be weird UX).
   * - The observation occurred in a specific agent thread, and the overseer can prevent the
   *   observer from viewing that thread.
   *
   * If authorizeObservation() throws, then the gatekeeper should allow the exception to propagate
   * out to the caller, blocking the observation from taking place at all. The overseer will
   * throw in cases where it would not otherwise be able to prevent the given observer from seeing
   * the observation.
   */
  excludeObservers?: string[];

  /**
   * The IDs of everything this disclosure depends on that might restrict who may see it, which the
   * Workshop checks collaborators against through this gatekeeper's
   * `Gatekeeper.verifyObserverAccess()`, so a gatekeeper reporting them must implement it. Before
   * authorizing the read, the Workshop checks every collaborator who can see the chat or gadget
   * that made it and holds a live session, refusing the read if any is denied; it then records the
   * IDs and checks them again at each collaborator's admission, alongside
   * `Gatekeeper.addObserver()`, which is where a collaborator without a live session is first
   * checked against them.
   *
   * IDs must be stable, non-secret, and sufficient for `verifyObserverAccess()` to check access;
   * the Workshop treats them as opaque. Each ID must be well-formed Unicode (no lone surrogates)
   * with a JavaScript `length` of 1–2048 (UTF-16 code units), and a single observation may report
   * at most 10,000 IDs totalling at most 500,000 code units, before deduplication; report a
   * coarser ID (a containing folder or list, say) for a read that reveals more. `[]` means
   * nothing restricts it. A binding-wide requirement every read relies on (such as tenant
   * membership) belongs in `Gatekeeper.addObserver()`, which runs at every admission.
   *
   * The Workshop records these IDs on the chat or gadget whose trusted binding authorizer
   * approved the read (a hook firing's on the gadget the hook wakes, or the workspace for a user
   * session with no known chat).
   * Attribution stays with the original authorizer, including child sessions that reuse it;
   * passing capabilities or data between contexts does not transfer requirements.
   *
   * Absent, the Workshop checks nothing for this read: the gatekeeper's own `addObserver()` and
   * `excludeObservers` must cover it, as they did before this field existed.
   */
  subresources?: string[];
}

/** The language a `text` action field is written in, named so the approver knows how it is read. */
export type ActionFieldSyntax = "markdown" | "html" | "sql";

/**
 * One value an approver reviews, carried as data so surfaces show it literally. `label` is the
 * gatekeeper's own name for the value; everything else is the value as the action will send it.
 */
export type ActionField = {
  /** The gatekeeper's name for the value, such as "Body" or "To". Plain text. */
  label: string;

  /**
   * Present when `value` or `items` is not the whole value: the UTF-8 bytes shown and the bytes
   * the whole value has. `shownBytes` of 0 means the field was omitted for lack of room.
   */
  truncated?: { shownBytes: number; totalBytes: number };
} & (
  /** A short single-line value, such as an ID or an address. */
  | { kind: "inline"; value: string }
  /** Text to read in full, line breaks included, optionally in a named language. */
  | { kind: "text"; value: string; syntax?: ActionFieldSyntax }
  /** Pretty-printed JSON, with every invisible character escaped so the text shows exactly. */
  | { kind: "json"; value: string }
  /** Short single-line values, one per row. */
  | { kind: "list"; items: string[] }
  /**
   * Bytes named rather than shown. `origin` says where they come from: `"provider"` bytes are
   * re-sent unchanged from the same provider, `"agent"` bytes come from this workspace and so
   * leave the description incomplete.
   */
  | {
    kind: "file";
    name: string;
    mediaType: string;
    size: number;
    sha256?: string;
    origin: "provider" | "agent";
  }
);

/**
 * A stable, machine-readable tag for an action paired with its human-readable display name; the two
 * always travel together. Policy decisions key on `tag` (auto-approval rules group on it today, and
 * the future policy / danger-level engine will too -- treat it as a stable enum; multiple action
 * kinds MAY share a tag to be governed as one group). `label` is shown in the auto-approval UI in
 * place of the raw tag, which is not meant for display.
 */
export type ActionKind = {
  tag: string;
  label: string;
};

/**
 * Describes an action submitted to the action approval queue. This contains all the information
 * needed to:
 * - Decide whether the action needs to be approved and who can approve it.
 * - Display the action to the approver for review.
 * - Store the action in an audit log.
 */
export type ActionDescription = {
  /** Brief one-line summary of the action, like an email subject line, to display in a list. */
  title: string;

  /**
   * A complete description of the action to be taken, in Markdown-formatted natural language.
   * This will be displayed to the approver. It must include all details that might be relevant to
   * consider before approving; see `descriptionIsComplete` for the standard this is held to.
   * Values the approver reviews are better carried in `fields`, leaving this the gatekeeper's own
   * prose.
   */
  description: string;

  /**
   * The values the approver reviews, as typed data shown literally after `description`: never
   * rendered as Markdown, so a value needs no escaping to display as exactly itself.
   */
  fields?: ActionField[];

  /**
   * Where this action's change shows in the connection's UI (`Gatekeeper.getGadgetUi()`): the one
   * item of the resource it changes, a file in a folder, as a focus of that UI. A host sends
   * the UI to the anchor (`GadgetHost.onNavigate()`), and the UI draws the item through the
   * connection's session, where it can show the change before it is approved. The label is the
   * item's name, and a `context` goes unused: the description's other properties say what changes.
   *
   * It names the item and never a spot within it, and a host reads this much of its anchor,
   * which is otherwise the gatekeeper's own. Actions with equal anchors change the same item.
   * The anchor holds no space, and a focus the UI reports within the item is the item's anchor,
   * a space, and the spot, which tells a host what item its user is at. Such a focus keeps to
   * `MAX_FOCUS_ANCHOR_LENGTH` as any does, so an item's anchor leaves room for the spot.
   *
   * It is stored and sent with the description, to everyone who sees the workspace's action log
   * and before any read of the item is authorized, so it holds nothing the description may not
   * show them. Display only: it grants and checks nothing, the anchor the UI is sent is whatever
   * a client gave, and it is unrelated to `ObservationDescription.subresources`. A gatekeeper
   * leaves it out where it would not fit the limits of a `GadgetFocus`.
   */
  location?: GadgetFocus;

  /**
   * The gatekeeper's assertion that `description` and `fields` together reproduce, verbatim, every
   * piece of content originating in this workspace that applying the action will write or send:
   * bodies, field values, identifiers, serialized arguments. Bytes the gatekeeper re-sends
   * unchanged from the same provider may instead be named by size and digest, as a `file` field
   * with `origin: "provider"`. A provisional ID standing for something this workspace creates
   * counts as shown when the description says the gatekeeper sends the provider's ID in its place.
   * Absent means incomplete: a summary, a truncated field, or opaque bytes the approver cannot read
   * as text. A push (`pushedCommits`) is never complete. Approval surfaces tell the approver when
   * this is absent; an incomplete description is never refused for that reason.
   */
  descriptionIsComplete?: boolean;

  /**
   * If present, applying this action will push the named commits to the remote resource this
   * gatekeeper fronts.
   *
   * At the time the action is submitted, the overseer may validate whether it makes sense to push
   * this commit (and the transitive closure of objects that come with it) to this gatekeeper, and
   * whether the gatekeeper is allowed to receive these commits. A variety of security policies,
   * possibly configured by the user or site administrator, may affect this decision. One common
   * policy is that a commit should not be pushed to a remote if its ancestors did not come from
   * that remote -- a policy which prevents accidentally pushing commits to the wrong repository,
   * possibly exposing confidential data. In any case, the Overseer typically applies such policies
   * at submit time (rather than apply time) and, if they indicate the action should not proceed,
   * will cause `submitAction()` to throw an exception.
   *
   * Even when the action is successfully submitted, the Gatekeeper is obliged -- as always -- not
   * to actually transmit any data until the action is approved and applied (`applyActions()`).
   * As always, though, the Gatekeeper is expected to simulate the effects of the action
   * immediately. E.g. if the agent queries the state of the remote repo, the Gatekeeper should
   * indicate that the push has completed.
   *
   * In order to assist in simulation, the `GitCache` passed to the Gatekeeper will always provide
   * access to all objects which are pending a push (part of a submitted but not-yet-applied
   * action). See `GitCache` for more info.
   */
  pushedCommits?: GitOid[];

  /**
   * Does the Gatekeeper implement `revertAction()` for this action?
   *
   * It is recommended that all actions implement automatic revert. But, if an action is not able
   * to do so, it should at least use this flag to let the UI know not to offer the option to the
   * user.
   *
   * Note that this being true doesn't necessarily mean that reverting will always work. E.g. by
   * the time the user tries to revert, too many other changes may have been made, making it hard
   * to revert cleanly.
   */
  implementsRevert: boolean;

  /**
   * Hint that an agent should not keep working until this action has been approved or denied.
   *
   * Set this for actions whose effects the gatekeeper does NOT simulate. Because a not-yet-approved
   * action isn't reflected by later reads, an agent that keeps going would observe a world where
   * its action "didn't happen" — and tends to get confused: re-trying, second-guessing, or undoing
   * its own work. When this is set, the harness driving the agent should suspend the current turn
   * once the action is submitted and resume it after the user decides (or leave it ended on deny),
   * rather than letting the agent proceed against state the action hasn't been applied to.
   *
   * This is an advisory hint, not an enforcement mechanism: the action is still submitted and the
   * approval/security semantics are unchanged. Gatekeepers that fully simulate their actions (so
   * reads already reflect pending changes) should leave this unset, so the agent keeps working
   * seamlessly.
   */
  awaitDecision?: boolean;

  /**
   * Author's verdict that this specific action is safe to auto-apply without human review, in a
   * chat whose user chose to have its changes accepted automatically (ChatMode "auto"). Only the
   * gatekeeper author knows whether a given edit is benign vs. destructive, so this gate is set
   * per-action.
   * `true` is the norm; the `write-gatekeeper` skill lists when an action must be `false`, and
   * prefers computing the verdict from the payload over a blanket `false`.
   *
   * TODO: A single opaque boolean isn't the ideal long-term shape. Eventually the gatekeeper should
   * describe the *nature* of the action -- e.g. destructive vs. additive, reversible vs. not,
   * posting arbitrary content (possible data leak) vs. flipping a switch -- and let a security
   * policy decide whether auto-approval is allowed, rather than the gatekeeper author hard-coding
   * that judgement here.
   */
  autoApprovable: boolean;

  // ----------------------------------------------------------------------------
  // Policy hints
  //
  // TODO: Define policy hints that might allow a policy engine to make better decisions. A policy
  // engine might want to know things like:
  // - Which human users are allowed to perform this action directly? Can be used to detect if
  //   the gadget might be influenced by humans to perform actions that said humans couldn't
  //   perform directly.
  // - Which human users might observe the effects of this action? Can be used to track possibility
  //   of leaking secrets.
  // - Is this action reversible? Does reversing require manual intervention or is it fully
  //   automatic?
  // - Does this action strictly create content to be viewed (e.g. creating a Jira ticket), or does
  //   it actively manipulate the world (e.g. flipping a light switch, or deploying a release)?
  // - Does this action include writing free-form content (e.g. text), or only boolean/numeric
  //   content (e.g. flipping a light switch)? Affects the risk of data leaks.
  // - Does this action modify existing content or only create new content? The former is somewhat
  //   riskier since it could damage existing information whereas posting new content is at worst
  //   an annoyance.

  /**
   * The action's kind (stable tag + display label), or absent for actions that can't be matched by
   * any tag-keyed rule -- those always require manual approval. Required when `autoApprovable` is
   * true. `actionKind.tag` is what auto-approval rules and the future policy engine key on; users'
   * rules are stored under it, so a tag is never renamed. `actionKind.label` is shown in the UI.
   */
  actionKind?: ActionKind;
}

/**
 * Describes a registered hook, for display purposes (e.g. so the user can see what hooks are
 * registered and choose whether to enable / disable a hook).
 */
export type HookDescription = {
  title: string;
  description: string;
}

/**
 * Identifies where a hook delivers its events, for display and navigation by a gatekeeper that
 * surfaces its hooks in a UI. Passed to `HookController.enable()`.
 *
 * Both fields are fixed when the hook is bound, so a gatekeeper may persist them alongside the
 * initiator and never needs to refresh them. They are opaque display/routing identifiers: they
 * must not be used for authorization, identity, or storage scoping.
 */
export type HookTargetMetadata = {
  /** The workspace the hook delivers into. */
  workspaceId: string;

  /**
   * The specific gadget within that workspace, when the hook is pinned to one. Absent means the
   * workspace's current default gadget.
   */
  gadgetId?: number;
}

/**
 * Object passed to `ApprovalQueue.bindHook()`, providing the overseer with callbacks to enable
 * or disable a hook.
 */
export interface HookController<Hook extends RpcTarget> extends WorkerEntrypoint {
  /**
   * Called to enable this hook. When a hook event is to be delivered, initiator.startHook() must
   * be called first, before actually invoking the hook.
   *
   * If the hook was already enabled, the previously-registered `initiator` should be replaced.
   *
   * `target` identifies where the hook delivers, for gatekeepers that display or link to it.
   */
  enable(initiator: Fetcher<HookInitiator<Hook>>, target: HookTargetMetadata): Promise<void>;

  /**
   * Unregister the hook, so that future events stop being delivered. The gatekeeper should forget
   * the `initiator` previously registered by `enable()`.
   *
   * This must permanently clean up all state related to the hook, as it may never be called again.
   * However, the overseer can also call enable() again in the future.
   */
  disable(): Promise<void>;
}

/**
 * Object passed to HookController.enable(), used to inform the overseer when a hook event occurs.
 * A gatekeeper MUST use a HookInitiator to obtain a fresh version of the callback stub any time
 * it wants to deliver an event. It must not store the callback in its own storage.
 */
export interface HookInitiator<Hook extends RpcTarget> extends WorkerEntrypoint {
  /**
   * Indicates that the hook is about to be invoked.
   *
   * This returns an ApprovalQueue which the gatekeeper may use to register observations and
   * actions resulting from this hook invocation. Most (but not necessarily all) hooks involve an
   * observation. Some hooks may even pass callbacks or interpret the return value in a way that
   * causes side effects, which should be registered as actions.
   *
   * `branch` is the view the firing reads through and submits to (see `BranchView`).
   */
  startHook(): Promise<{
    callback: RpcStub<Hook>, approvalQueue: RpcStub<ApprovalQueue>, branch: BranchView,
  }>;
}

/**
 * git object name, aka "oid", aka "hash" (or "commit id/hash" when it refers to a commit
 * specifically).
 */
export type GitOid = string;

/**
 * Types of git objects.
 *
 * (The "tag" type is a tag annotation object; this type isn't really used by Cloudflare OS
 * workspaces but is included here because it is one of the four git object types.)
 */
export type GitObjectType = "commit" | "tree" | "blob" | "tag";

/**
 * The size, in bytes, above which an RPC does not return a git object's (or file's) content
 * whole. `GitCache.get()` returns a `Uint8Array` for an object of at most this many bytes, and a
 * `ReadableStream` for a larger one. `Overseer.readFilesAtCommit()` (see
 * `@gadgets/workshop-shared/api`) names a larger file by its blob, to read as a stream.
 *
 * This is a choice of representation, not a storage limit: no object is refused for its size.
 * It equals the workspace store's chunk size, so a buffered answer is never more than one stored
 * row's worth. (A workspace near its storage quota does refuse new blobs larger than this; see
 * `WORKSPACE_FILE_QUOTA_BYTES` in `@gadgets/workshop-shared/api`.)
 */
export const MAX_BUFFERED_BLOB_SIZE = 1024 * 1024;

/**
 * Interface to the workspace's git object cache, as exposed to one gatekeeper.
 *
 * Each workspace maintains a cache of git objects, i.e. commits and their file trees. This cache
 * is used to store code backing gadgets as well as local checkouts of git repositories that the
 * agent is working on.
 *
 * Any gatekeeper that provides access to a remote git repo should populate the workspace's git
 * cache with objects from that repo. This allows the gatekeeper's API to pass around git object
 * IDs (especially commit IDs) without having to provide a whole API for reading the content.
 * An agent can mount a git commit ID as a workpiece, read and edit the files, create new commits,
 * and pass those commit IDs back into the gatekeeper, perhaps to push up to the remote repo.
 *
 * Note that the git cache does NOT include the classic git "ref" layer, i.e. it does not track
 * branches, tags, etc. It is entirely up to a gatekeeper to provide an API for that if desired.
 *
 * The workspace may evict objects from the cache. It expects that after doing so, it can later
 * repopulate it by "pulling" it from the same gatekeeper -- see `Gatekeeper.gitPull()`. The
 * Workspace also expects that if it received a particular object from a particular Gatekeeper, it
 * can also pull all the objects referenced by that object (e.g. a commit's parent, or its file
 * tree) from the same gatekeeper. Thus, the workspace can lazily populate the stuff that it needs.
 *
 * Every `GitCache` stub is scoped to the gatekeeper it was handed to. Reads (`get()`, `has()`,
 * `stat()`) answer for exactly two sets of objects, and return null/false for everything else:
 *
 * 1. Objects which the Gatekeeper itself has previously written to cache using `put()`, or which
 *    were successfully pushed to this gatekeeper by an applied action -- so long as said objects
 *    haven't been evicted in the meantime. In other words, these ane objects that are known to
 *    be on the remote already, and also happen to be available in local cache.
 * 2. Objects queued for push to this gatekeeper by a submitted, not-yet-applied action (see
 *    `ActionDescription.pushedCommits`). These objects are NOT believed to be on the remote
 *    already, but are planned to pushed to it assuming the submitted action is later approved.
 *    For a gatekeeper that implements `Gatekeeper.applyActions()`, only the actions visible in
 *    the stub's view count: a session's (see `BranchView`), or the applying call's. Actions it
 *    submitted before implementing that method count in every view.
 *
 * This is intended to assist the Gatekeeper in simulation: If the Gatekeeper provides an API to
 * the agent/Gadget by which the caller can read back a specific commit, the Gatekeeper should
 * first try to read that commit from cache, and fall back to reading it from the remote. This
 * strategy correctly produces the commit if and only if the Gatekeeper is "supposed to" have it,
 * for simulation purposes.
 */
export interface GitCache extends RpcTarget {
  /**
   * Read the given git object from the cache. Returns null if the object is not in this
   * gatekeeper's view (see the interface doc for the view rules).
   *
   * `content` is strictly the object payload. It does NOT include the `<type> <size>\0` header,
   * even though that header is included in the hash. It is a `Uint8Array` iff the object's size
   * is at most `MAX_BUFFERED_BLOB_SIZE` (1 MiB); otherwise a byte stream of the payload, which the
   * caller must consume or cancel. The rule is by size, not type: trees and commits are buffered
   * in practice, but a tree of a very large directory can exceed the limit, so a caller narrows
   * with `instanceof Uint8Array` whatever it fetches. A caller that has no use for a large object
   * cancels the stream.
   *
   * An object that is pending push to this gatekeeper but not locally cached is pulled through
   * from its recorded source on demand, so a queued cross-remote push can be simulated as if it
   * had already landed. Simulation contract: a commit that reads back while pending push should
   * be treated, for simulation purposes, as already pushed. The optional `hints` are advisory
   * prefetch guidance for that pull-through -- a gatekeeper walking objects by hand can request
   * related objects up front rather than faulting once per `get()`. When omitted, the pull
   * requests exactly this object, with its type taken from recorded metadata.
   */
  get(id: GitOid, hints?: GitPullHints)
      : Promise<{type: GitObjectType, content: Uint8Array | ReadableStream<Uint8Array>} | null>;

  /** Return whether the given object exists, under the same scoped view as `get()`. */
  has(id: GitOid): Promise<boolean>;

  /**
   * Return the type and byte size of the given object, or null, under the same scoped view as
   * `get()`.
   */
  stat(id: GitOid): Promise<{type: GitObjectType, size: number} | null>;

  /**
   * Add an object to cache. Returns the computed oid. There is no size limit, but the object
   * travels whole in one RPC message, and a blob over MAX_BUFFERED_BLOB_SIZE is refused while the
   * workspace is near its storage quota (`WORKSPACE_FILE_QUOTA_BYTES`).
   *
   * As with `get()`, the `content` must NOT include the `<type> <size>\0` header.
   *
   * This interface is intentionally designed to make it impossible to poison the cache: the oid
   * is computed from the bytes themselves. If the returned oid doesn't match what the gatekeeper
   * expected, it should probably throw an exception.
   *
   * A `put()` is also the system's proof of possession: it is what records that this gatekeeper's
   * remote holds the object, making it readable through this stub and usable as a push-ancestry
   * anchor (see `ActionDescription.pushedCommits`).
   */
  put(type: GitObjectType, content: Uint8Array): Promise<GitOid>;

  /**
   * Declare that this gatekeeper's remote possesses the given commit and can provide it (and the
   * objects it references) on demand via `Gatekeeper.gitPull()`. A gatekeeper whose API returns
   * commit IDs to the agent/Gadget should advertise each one, so that if the agent later mounts
   * a commit as a worktree, the overseer knows to pull it from this gatekeeper.
   */
  advertiseCommit(commitId: GitOid): Promise<void>;

  /**
   * Build a packfile carrying the full pending-push closure of the applying actions.
   *
   * Only an apply-time stub supports this; calling it on any other stub (e.g. one obtained via
   * `ObservationAuthorizer.getGitCache()` during a session) throws. On the stub passed to
   * `Gatekeeper.applyActions()`, `actions` is required and names actions from that call's list:
   * the pack carries the pushes of all of them, so several pushes can share one pack. On the stub
   * passed to `Gatekeeper.applyAction()` it is ignored: the pack carries that action's pushes.
   * The commit list is the actions' own `ActionDescription.pushedCommits`, combined with the
   * closure of objects that the overseer believes the remote may not already have.
   *
   * The stream contains a packfile with the standard SHA-1 trailer, suitable for feeding directly
   * into a send-pack request. The overseer completes the closure itself, pulling any
   * locally-absent objects from their recorded sources before they are streamed; if a source
   * is no longer available (e.g. its gatekeeper was disconnected), the call fails with an error
   * naming the gatekeeper to reconnect.
   */
  buildPack(actions?: number[]): Promise<ReadableStream<Uint8Array>>;

  /**
   * Consumes a standard git packfile, storing each object in it as `put()` would, and returns
   * the oids of those now in the cache: every object the pack carries, of any size. Large blobs
   * are stored as they stream in, never held whole.
   *
   * The pack is decoded in one pass, so a delta must follow its base, as in every pack
   * `git upload-pack` sends. Objects are stored as the pack streams in, and its commits last,
   * once the rest has verified and been stored: a pack that fails can leave some of its objects
   * stored, but not a commit without the trees that came with it.
   */
  consumePack(pack: ReadableStream<Uint8Array>): Promise<GitOid[]>;

  /**
   * Returns whether `ancestor` is reachable from `descendant` (inclusive: a commit is its own
   * ancestor) by following parent links over commits in the workspace cache. The walk reads only
   * locally cached objects and never pulls; a parent chain that leaves the cache simply stops, so
   * `false` means "not verifiable as an ancestor over cached history" -- exactly the grade of
   * answer a queue-time fast-forward check needs. Throws (rather than returning false) if
   * `descendant` is not a locally cached commit, so a caller can distinguish "verified not an
   * ancestor" from "history not available".
   *
   * Deliberately NOT restricted to this gatekeeper's scoped view: the caller names both oids, and
   * oids are treated as capabilities throughout the system, so learning one bit of ancestry
   * between two oids the caller already holds reveals nothing it couldn't learn by other means.
   * This is what lets a gatekeeper validate a push's fast-forward requirement *before* submitting
   * the action, while the commits to be pushed are not yet in its scoped view (they only enter it
   * when `submitAction()` records the push -- see `ActionDescription.pushedCommits`).
   */
  isAncestor(ancestor: GitOid, descendant: GitOid): Promise<boolean>;

  // TODO(someday): putStream() method for large blobs?
}

/**
 * Hints provided to `Gatekeeper.gitPull()` which may help the gatekeeper decide how much to pull.
 *
 * Filters may over-fetch, but must not omit objects when no filter is requested. See
 * `Gatekeeper.gitPull()` for the complete-tree and self-contained-pack requirements.
 *
 * The options are designed with the details of the standard git protocol in mind.
 */
export type GitPullHints = {
  /** The expected type of object. The overseer always knows what it is requesting. */
  type: GitObjectType;

  /**
   * Name of the object that referenced this one. E.g. a tree may be referenced by a commit or
   * a parent tree. A commit may be referenced by a child commit. This is always an oid that was
   * previously put() by this same gatekeeper.
   */
  referencedBy?: GitOid;

  /**
   * How far back in the commit history to go.
   *
   * The overseer uses this to request shallow clones. In fact, the overseer typically always
   * requests only shallow clones, which is why this property is required: the intuitive default
   * would be to request a full clone, but that is almost never what we want in Cloudflare OS.
   */
  commitHistory:
    | { kind: "full" }
    | { kind: "depth", depth: number }
    | { kind: "since", since: Date }
    /** `depth` more commits beyond the requester's `shallow` commits (Git's `--deepen`). */
    | { kind: "relative", depth: number };

  /**
   * Commits the requester already has, along with their history down to its `shallow` commits.
   * The pack leaves out objects reachable from them, but stays self-contained: no object in it
   * is a delta against one left out. The workspace's Git cache never sets this, because it may
   * hold a commit without its trees (from a filtered pull). It is set when the workspace serves
   * native Git, which negotiates what it has (see `Gatekeeper.gitPull()`).
   */
  haves?: GitOid[];

  /**
   * The requester's shallow boundary: commits it has without their parents, as in Git's
   * `shallow` lines. The provider needs it to deepen the history (see `commitHistory`) and to
   * interpret `haves`.
   */
  shallow?: GitOid[];

  /**
   * Omit blobs of at least this size. 0 = do not fetch blobs at all.
   *
   * May be set together with `filterTreeDepth`. A gatekeeper whose transport cannot combine the
   * two (git's upload-pack accepts a single filter-spec per fetch; combining requires the
   * `combine:` filter grammar) may honor only the tree filter -- sound because hints are
   * advisory, at the cost of over-fetching some blobs.
   */
  filterBlobSize?: number;

  /**
   * Omit trees deeper than this.
   *
   * 0 = Don't fetch any trees (implies no blobs either).
   * 1 = Only fetch the root at each commit.
   * 2 = Only fetch the root and first-level subdirectories.
   * n = ...
   *
   * See `filterBlobSize` for combining the two filters.
   */
  filterTreeDepth?: number;
}
