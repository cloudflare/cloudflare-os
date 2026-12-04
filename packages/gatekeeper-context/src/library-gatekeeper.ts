// Context Library gatekeeper. It auto-provisions one account per user; each account provides an
// unnamed agent capsule (ContextGatekeeper) and a management UI (ContextApi). Data is sharing-domain
// scoped by binding props. The account also keeps its owner's Memory (memory.ts).

import { WorkerEntrypoint, DurableObject, RpcStub as NativeRpcStub, RpcTarget as NativeRpcTarget } from "cloudflare:workers";
import { RpcStub } from "capnweb";
import { validateRpc, skipRpcValidation } from "capnweb-validate";
import type {
  VendorDescription, AccountDescription, AgentCatalog, AgentMemory, AgentMemoryProposal,
  AppUiContext, GatekeeperUser, GatekeeperUiFrame, ApprovalQueue,
  GatekeeperConnectCallback, GatekeeperConnectOptions, SupportedResource,
  Gatekeeper, GatekeeperUserVerifier, GitCache, ResourceDescription, ActionKind,
  SlashCommandAuthorizer, SlashCommandDescriptor, SlashCommandProvider, SlashCommandResult,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  AGENT_MEMORY_MAX_ENTRIES, AGENT_MEMORY_MAX_ENTRY_LENGTH, AGENT_MEMORY_MAX_KEY_LENGTH,
  AGENT_MEMORY_MAX_LENGTH, workerVersionTag,
} from "@gadgets/workshop-shared/gatekeeper";
import { ActionJournal, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { ObservationGate } from "@gadgets/gatekeeper-kit/observers";
import { LibraryReadSession } from "./library-read.js";
import { ContextApiImpl } from "./context-api.js";
import {
  contextObserverAccessVerifier, contextObserverStrategy, type ContextVerifierApi,
} from "./context-observers.js";
import { canReadCollection } from "./collection-access.js";
import {
  buildAgentSkillCommands, buildAgentSkillMessage, buildContextCatalog, parseSkillManifest,
  type CollectionSkills,
} from "./agent-skill.js";
import { VENDOR_ID, type ContextLibrary, type EnabledCollectionInfo } from "./context-types.js";
import { AccountMemory } from "./memory.js";
import { MEMORY_ACTIONS, MemorySession, type MemoryActions } from "./memory-actions.js";
import { domainName, DEFAULT_SHARING_DOMAIN } from "./domain.js";
import { obsContext } from "./observability.js";
import APP_HTML from "./generated/app.txt";

const logger = obsContext.createLogger({
  component: "gatekeeper.context", vendorId: VENDOR_ID,
});
// The Context Library icon: the Phosphor "BookOpen" glyph as a self-contained SVG data URI (no
// external/branded asset), matching AvatarImage's { url } shape.
const LIBRARY_ICON = {
  url: "data:image/svg+xml," + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 256 256' fill='currentColor'>" +
    "<path d='M232,48H160a40,40,0,0,0-32,16A40,40,0,0,0,96,48H24a8,8,0,0,0-8,8V200a8,8,0,0," +
    "0,8,8H96a24,24,0,0,1,24,24,8,8,0,0,0,16,0,24,24,0,0,1,24-24h72a8,8,0,0,0,8-8V56A8,8,0,0,0," +
    "232,48ZM96,192H32V64H96a24,24,0,0,1,24,24V200A39.81,39.81,0,0,0,96,192Zm128,0H160a39.81," +
    "39.81,0,0,0-24,8V88a24,24,0,0,1,24-24h64Z'/>" +
    "</svg>"),
};

const COLLECTION_SKILL_FANOUT = 8;

// What a session is opened over: its caller's capability to authorize reads and to submit
// actions. An agent's approval queue is one, and so is the authorizer a slash command is given.
type SessionQueue = NativeRpcStub<SlashCommandAuthorizer>;

class ContextSlashCommandProvider extends NativeRpcTarget
    implements SlashCommandProvider {
  constructor(
    private listCommands: () => Promise<SlashCommandDescriptor[]>,
    private invokeCommand: (
      id: string,
      args: string,
      authorizer: SessionQueue,
    ) => Promise<SlashCommandResult>,
  ) {
    super();
  }

  list(): Promise<SlashCommandDescriptor[]> {
    return this.listCommands();
  }

  invoke(id: string, args: string, authorizer: SessionQueue): Promise<SlashCommandResult> {
    return this.invokeCommand(id, args, authorizer);
  }

  [Symbol.dispose]() {}
}

// Saves what follows it to Memory, as typed. Its ID has no slash, so it is no document's. A member
// of a shared workspace is offered it too, so its description names whose Memory it is.
const REMEMBER_COMMAND: SlashCommandDescriptor = {
  id: "remember",
  name: "remember",
  description: "Save what you type to the workspace owner's Memory",
  resourceLabel: "Memory",
};

// AgentMemory.instructions: shown to the agent above the entries. The second sentence is there
// because gpt-6-luna saved a fact only when asked to keep it in mind: of three facts, each
// stated inside a request for other work, it saved that one in 10 trials of 10 and the other two
// in none (CI's `memory-save` eval, 2026-12-01).
const MEMORY_INSTRUCTIONS =
  "Call remember(key, text) on this binding to save a lasting fact about the person or a " +
  "standing preference they stated. Save it in the turn they state it, also when their message " +
  "asks for something else. Saving under an existing key corrects that entry. Call " +
  "forget(keys) to remove entries that are wrong or no longer true.";

// Agent-facing API returned by describeBinding(). Keep these shapes in sync with context-types.ts.
const CONTEXT_LIBRARY_TYPES = `
/**
 * Shared context documents and skills, and the person's Memory. Catalog entries provide document
 * IDs accepted by read(). Each read records an observation.
 */
interface ContextLibrary {
  /** Full-text search across the collections available to you. Returns documents (with docIds). */
  search(query: string, opts?: { collectionId?: string; limit?: number }): Promise<ContextSearchResult[]>;
  /** Browse the tree: no args lists collections (by collectionId); pass a collectionId (and optional
   *  path) to drill in and get the documents (with docIds) inside it. */
  list(opts?: { collectionId?: string; path?: string }): Promise<ContextListing>;
  /** Read a document by an ID from the catalog, search(), or list(). */
  read(docId: string): Promise<ContextDocument | null>;
  /**
   * Save one entry to the person's Memory: a short list of facts about them that is given to you
   * in their chats. Use it for a lasting fact about the person or a standing preference they
   * stated ("prefers metric units", "leads the billing team", "solutions engineer covering EMEA"),
   * including when stated as context for another request. Do not use it for details of the
   * task at hand, and never for secrets such as passwords, keys or tokens.
   *
   * key names the entry: lower-case letters, digits and hyphens, starting with a letter or a
   * digit, at most ${AGENT_MEMORY_MAX_KEY_LENGTH} characters. Saving under a key Memory already holds replaces that entry,
   * so reuse the key to correct a fact. text is at most ${AGENT_MEMORY_MAX_ENTRY_LENGTH} characters. Memory holds at most
   * ${AGENT_MEMORY_MAX_ENTRIES} entries and ${AGENT_MEMORY_MAX_LENGTH} characters of text in total.
   *
   * Throws if key or text is malformed or too long, if text looks like a credential, if Memory
   * is turned off, or if Memory is full. The error for a full Memory reports counts only; use the
   * Memory entries loaded in the chat to pick keys to merge or forget(), then save again.
   */
  remember(key: string, text: string): Promise<void>;
  /**
   * Remove entries from the person's Memory by key, when a fact is wrong or no longer true. A key
   * with no entry is ignored. Throws if a key is malformed or Memory is turned off.
   */
  forget(keys: string[]): Promise<void>;
}

interface ContextSearchResult {
  docId: string;          // opaque id to pass to read()
  collectionId?: string;
  title: string;
  path?: string;          // e.g. "billing/revenue.md"
  description?: string;
  snippet?: string;       // matched excerpt
  score?: number;         // higher is more relevant
}

type ContextListingEntry =
  // A collection: its id is a collectionId — pass it to list()/search() to see inside, not read().
  | { type: "collection"; id: string; title: string; description?: string; documentCount: number }
  | { type: "directory"; path: string; name: string }
  // A document: its docId is what read() takes.
  | { type: "document"; docId: string; path: string; name: string; description?: string; contentType?: string };

interface ContextListing {
  collectionId?: string;
  path?: string;
  entries: ContextListingEntry[];
}

interface ContextDocument {
  docId: string;
  title: string;
  path?: string;
  description?: string;
  content: string;        // text (markdown/etc.) or a data: URI for binary content
}
`;

// Persisted account props. No user identity; private data keys by accountId within the domain.
type ContextAccountProps = {
  sharingDomain: string;
  accountId: string;
};

// Per-user Context capability: declares the singleton read path and management UI.
@validateRpc()
export class ContextAccount
    extends WorkerEntrypoint<Cloudflare.Env, ContextAccountProps>
    implements GatekeeperUser {
  #collections() { return this.ctx.exports.ContextCollectionDurableObject; }
  #userLibraries() { return this.ctx.exports.UserLibraryDurableObject; }
  #registries() { return this.ctx.exports.LibraryRegistryDurableObject; }

  async describe(): Promise<AccountDescription> {
    return {
      displayName: "Skills",
      avatar: LIBRARY_ICON,
      singleton: { tsType: "ContextLibrary" },
      providesUi: { title: "Skills", icon: LIBRARY_ICON },
    };
  }

  /** Return the gadget-side read-path class, scoped by this account's props. */
  async getSingletonGatekeeperClass(): Promise<DurableObjectClass<Gatekeeper<any>>> {
    return this.ctx.exports.ContextGatekeeper({
      props: { sharingDomain: this.ctx.props.sharingDomain, accountId: this.ctx.props.accountId },
    });
  }

  async startAppUi(context: AppUiContext): Promise<GatekeeperUiFrame> {
    // Hand the iframe its per-user UI capability. isAdmin and the user-selection exchange are
    // supplied fresh per open.
    let ui = new RpcStub(new ContextApiImpl(
      this.env, this.ctx.props.sharingDomain, this.ctx.props.accountId, context.isAdmin,
      this.#collections(), this.#userLibraries(), this.#registries(),
      context.userSelectionExchange));
    // Bundled file-manager SPA (generated by build-app.ts).
    return { iframeHtml: APP_HTML, ui };
  }

  /** --- GatekeeperUser resource surface (no URL-addressed resources) --- */
  async getSupportedResources(): Promise<SupportedResource[]> {
    return [];
  }
  getGatekeeperClassFor(_url: string): never {
    throw new Error("The Context Library has no URL-addressed resources.");
  }
  startResourceConfigurator(_resourceUrlPattern: string): never {
    throw new Error("The Context Library has no URL-addressed resources.");
  }
  /** No grantable resource types, so nothing to authorize and no URL to return. */
  async ensureResources(_resourceUrlPatterns: string[]): Promise<{url?: string}> {
    return {};
  }
  /**
   * Leave every collection this account holds a role on. Each collection deletes itself once it
   * has no members left; public collections are domain-owned.
   */
  async revoke(): Promise<void> {
    let domain = this.ctx.props.sharingDomain;
    let accountId = this.ctx.props.accountId;
    let userLibrary = this.#userLibraries().get(
      this.#userLibraries().idFromName(domainName(domain, accountId)));
    let collectionIds = await userLibrary.beginDisconnect();
    await Promise.all(collectionIds.map(collectionId =>
      this.#collections().get(this.#collections().idFromName(domainName(domain, collectionId)))
          .removeAccount(accountId)));
    await userLibrary.finishDisconnect();
  }
  reconnect(): never {
    throw new Error("The Context Library is a singleton gatekeeper; it has no connect flow.");
  }
  commitReconnect(_stageId: string): never {
    throw new Error("The Context Library is a singleton gatekeeper; it has no connect flow.");
  }
  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  /**
   * Mint a verifier tied to this account. ContextGatekeeper uses it to check whether a prospective
   * observer can independently read each collection the Gadget has observed.
   */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.ContextVerifier({ props: this.ctx.props });
  }
}

@validateRpc()
export class ContextVerifier
    extends WorkerEntrypoint<Cloudflare.Env, ContextAccountProps>
    implements ContextVerifierApi {
  async hasCollectionsAccess(sharingDomain: string, collectionIds: string[]): Promise<boolean[]> {
    if (sharingDomain !== this.ctx.props.sharingDomain) return collectionIds.map(() => false);
    let collections = this.ctx.exports.ContextCollectionDurableObject;
    return Promise.all(collectionIds.map(async collectionId => canReadCollection(
      await collections.get(collections.idFromName(domainName(sharingDomain, collectionId)))
          .getAccess(this.ctx.props.accountId))));
  }

  async getAccountId(sharingDomain: string): Promise<string | null> {
    return sharingDomain === this.ctx.props.sharingDomain ? this.ctx.props.accountId : null;
  }
}

// The session an agent or a gadget gets: the library's reads, and Memory's saves.
@validateRpc()
export class ContextLibrarySession extends LibraryReadSession implements ContextLibrary {
  readonly #memory: MemorySession;

  /** @param memory Owned by this session. */
  constructor(
      read: ConstructorParameters<typeof LibraryReadSession>, memory: MemorySession) {
    super(...read);
    this.#memory = memory;
  }

  [Symbol.dispose](): void {
    super[Symbol.dispose]();
    this.#memory[Symbol.dispose]();
  }

  async remember(key: string, text: string): Promise<void> {
    await this.#memory.remember(key, text);
  }

  async forget(keys: string[]): Promise<void> {
    await this.#memory.forget(keys);
  }
}

// Gadget-side path: the library's reads, and the saves and removals of Memory, which are the only
// actions it submits.
@validateRpc()
export class ContextGatekeeper
    extends DurableObject<Cloudflare.Env, ContextAccountProps>
    implements Gatekeeper<ContextLibrarySession> {
  #collections() { return this.ctx.exports.ContextCollectionDurableObject; }
  #userLibraries() { return this.ctx.exports.UserLibraryDurableObject; }
  // One strategy over the same storage object for the DO's lifetime: the kit coordinates in-flight
  // reads in memory keyed on it.
  readonly #observers = contextObserverStrategy(this.ctx.storage.kv, this.ctx.props.sharingDomain);
  readonly #verifyObserverAccess = contextObserverAccessVerifier(this.ctx.props.sharingDomain);
  readonly #memory = new AccountMemory(
    this.#collections(), this.#userLibraries(),
    this.ctx.props.sharingDomain, this.ctx.props.accountId);
  // The Memory actions this workspace has queued. Memory itself belongs to the account, so
  // deleting it leaves these records, as it leaves the workspace's activity log.
  readonly #journal = new ActionJournal<TaggedAction<MemoryActions>>(
    this.ctx.storage.kv, { namespace: "memory" });
  readonly #actions = MEMORY_ACTIONS.bind(this.#journal, this.#memory);

  async #loadSkills(
      collections: EnabledCollectionInfo[]):
      Promise<CollectionSkills[]> {
    let result: CollectionSkills[] = [];
    for (let offset = 0; offset < collections.length; offset += COLLECTION_SKILL_FANOUT) {
      let batch = await Promise.all(
        collections.slice(offset, offset + COLLECTION_SKILL_FANOUT).map(async collection => {
          try {
            let id = this.#collections().idFromName(
                domainName(this.ctx.props.sharingDomain, collection.id));
            let skills = await this.#collections().get(id).listAgentSkills();
            return {collection, skills};
          } catch (error) {
            console.error("Failed to load skills from Context collection:", {
              collectionId: collection.id,
              error,
            });
            return null;
          }
        }));
      for (let entry of batch) {
        if (entry) result.push(entry);
      }
    }
    return result;
  }

  async describe(): Promise<ResourceDescription> {
    return {
      url: "context://library",
      title: "Skills",
      snippet: "Search and read your team's shared context collections.",
      suggestedBindingName: "CONTEXT",
      tsType: "ContextLibrary",
      hasSlashCommands: true,
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return CONTEXT_LIBRARY_TYPES;
  }

  // The gate and the queue are used after the caller's RPC returns, so each is a duplicate.
  #newMemorySession(queue: SessionQueue): MemorySession {
    return new MemorySession(
      this.#memory, this.#journal, this.#actions, queue.dup(),
      new ObservationGate(queue.dup(), this.#observers));
  }

  #newSession(queue: SessionQueue): ContextLibrarySession {
    // The read session uses this queue after startSession() returns, so its gate owns a
    // duplicate.
    let gate = new ObservationGate(queue.dup(), this.#observers);
    let memory = this.#newMemorySession(queue);
    try {
      return new ContextLibrarySession([
        this.env, this.#collections(), this.#userLibraries(),
        this.ctx.props.sharingDomain, this.ctx.props.accountId, gate,
      ], memory);
    } catch (err) {
      gate[Symbol.dispose]();
      memory[Symbol.dispose]();
      throw err;
    }
  }

  async startSession(approvalQueue: NativeRpcStub<ApprovalQueue>): Promise<ContextLibrarySession> {
    return this.#newSession(approvalQueue);
  }

  async getSlashCommandProvider():
      Promise<ContextSlashCommandProvider> {
    return new ContextSlashCommandProvider(
        () => this.#listSlashCommands(),
        (id, args, authorizer) => this.#invokeSlashCommand(id, args, authorizer));
  }

  async #listSlashCommands(): Promise<SlashCommandDescriptor[]> {
    let domain = this.ctx.props.sharingDomain;
    let userLibrary = this.#userLibraries().get(
        this.#userLibraries().idFromName(domainName(domain, this.ctx.props.accountId)));
    let collections = (await userLibrary.listLibrary(domain, this.ctx.props.accountId))
        .toSorted((left, right) =>
          left.title.localeCompare(right.title) || left.id.localeCompare(right.id));
    // Offered whether or not Memory is on, which the list must not give away.
    return [REMEMBER_COMMAND, ...buildAgentSkillCommands(await this.#loadSkills(collections))];
  }

  async #invokeSlashCommand(
      id: string, args: string, authorizer: SessionQueue): Promise<SlashCommandResult> {
    if (id === REMEMBER_COMMAND.id) {
      using memory = this.#newMemorySession(authorizer);
      await memory.saveTyped(args);
      // No message: the save is the whole command, and no agent turn starts.
      return {};
    }
    using session = this.#newSession(authorizer);
    let document = await session.read(id);
    if (!document?.path) throw new Error("The selected Agent Skill is no longer available.");
    let manifest = parseSkillManifest(document.path, document.content);
    return {
      skillName: manifest.name,
      message: buildAgentSkillMessage(id, document.content, args),
    };
  }

  /**
   * Not an observation: the catalog reaches every chat's prompt automatically, so nothing in it may
   * need observer verification. Reading an item through the session is the observation. Memory
   * adds only the revision naming its state, which shows that it changed and nothing of it. A
   * Memory that cannot be read costs the turn its Memory and not its skills: with no revision
   * the Workshop asks for none.
   */
  async getAgentCatalog(): Promise<AgentCatalog> {
    let domain = this.ctx.props.sharingDomain;
    let userLibrary = this.#userLibraries().get(
      this.#userLibraries().idFromName(domainName(domain, this.ctx.props.accountId)));
    let [collections, memory] = await Promise.all([
      userLibrary.listLibrary(domain, this.ctx.props.accountId),
      this.#memory.read().catch((error: unknown) => {
        logger.warn("failed to read Memory for agent catalog", {
          event: "memory.catalog.read.failed", error,
        });
        return null;
      }),
    ]);
    let catalog = buildContextCatalog(collections, await this.#loadSkills(collections));
    return memory?.on ? { ...catalog, memoryRevision: memory.revision } : catalog;
  }

  /**
   * No observation is authorized here: the Workshop applies the owner-private rule itself before
   * it calls this, and the chat message it writes is the record. A save still waiting for
   * approval is not part of what this returns.
   */
  async readAgentMemory(): Promise<AgentMemory | null> {
    let { on, revision, entries } = await this.#memory.read();
    if (!on) return null;
    return {
      revision,
      entries: entries.map(({ key, text, updated }) => ({ key, text, updated })),
      instructions: MEMORY_INSTRUCTIONS,
    };
  }

  async proposeAgentMemory(
      queue: NativeRpcStub<ApprovalQueue>, proposals: AgentMemoryProposal[]): Promise<void> {
    using memory = this.#newMemorySession(queue);
    await memory.propose(proposals);
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  /**
   * The Context singleton is a broad binding over public and shared collections. Reads report the
   * collections they reveal as subresources, which the Workshop checks through
   * verifyObserverAccess(); this still verifies the observer against each collection reads revealed
   * before they reported them.
   */
  async addObserver(id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    await this.#observers.addObserver(id, user);
  }

  async verifyObserverAccess(
      observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
      subresources: string[]): Promise<{ allowedObserverIds: string[] }> {
    return this.#verifyObserverAccess(observers, subresources);
  }

  async removeObserver(id: string): Promise<void> {
    await this.#observers.removeObserver(id);
  }

  /** The only actions are Memory's. Applying one twice writes once (see MEMORY_ACTIONS). */
  applyAction(action: number, _cache: NativeRpcStub<GitCache>): Promise<void> {
    return this.#actions.apply(action);
  }
  rejectAction(action: number): Promise<void | { restart?: boolean }> {
    return this.#actions.reject(action);
  }
  revertAction(_action: number):
      Promise<void | { message?: string; canRetry?: boolean; restart?: boolean }> {
    throw new Error(
      "A change to Memory can't be undone from a workspace. Change the entry on the Memory " +
      "page in Skills.");
  }
}

// Vendor entrypoint. Binding props carry the sharing domain.
type GatekeeperVendorProps = {
  // Set on the core->gatekeeper service binding.
  sharingDomain?: string;
};

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env, GatekeeperVendorProps> {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Skills",
      url: "https://workers.cloudflare.com/",
      logo: LIBRARY_ICON,
      tagline: "Reusable instructions and workflows for agents",
      description:
        "Skills provide agents with reusable instructions, workflows, and supporting resources. " +
        "Enable this feature to let users create their own skills and use skills shared by your " +
        "organization.",
      autoProvisionsAccount: true,
      providesAuth: false,
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  /**
   * Mint a fresh account capability with no user identity.
   *
   * Skip return validation: proxy-wrapping a WorkerEntrypoint stub breaks Workers serialization.
   */
  @skipRpcValidation()
  async createAccount(): Promise<Fetcher<GatekeeperUser>> {
    let sharingDomain = this.ctx.props.sharingDomain ?? DEFAULT_SHARING_DOMAIN;
    return this.ctx.exports.ContextAccount({
      props: { sharingDomain, accountId: crypto.randomUUID() },
    }) as unknown as Fetcher<GatekeeperUser>;
  }

  // --- Resource-connection GatekeeperVendor surface (not applicable to this vendor) ---

  connectAccount(_callback: Fetcher<GatekeeperConnectCallback>,
                 _options?: GatekeeperConnectOptions): Promise<{ url: string }> {
    throw new Error("The Context Library is auto-provisioned; it has no connect flow.");
  }
  async getSupportedResources(_options?: { userId?: string }): Promise<SupportedResource[]> {
    // Empty: auto-provisioned singleton accounts don't expose URL-addressed resources.
    return [];
  }
  async getTypeScriptTypes(): Promise<string> {
    return CONTEXT_LIBRARY_TYPES;
  }
}
