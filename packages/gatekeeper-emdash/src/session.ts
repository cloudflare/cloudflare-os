import type { RpcStub } from "cloudflare:workers";
import type {
  ApprovalQueue,
  BranchView,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  ActionApplyError,
  ActionJournal,
  ActionOutcomeUnknownError,
  APPLY_OUTCOME_UNKNOWN_MESSAGE,
  defineActions,
  type ActionDefinition,
  type ActionApplyContext,
  type ActionSession,
  type BoundActionSet,
  type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import { McpCredentialChangedError } from "@gadgets/mcp-shared/connection";
import { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import {
  needsImportAnalysis,
  optionalWritePermission,
  type Grant,
  type Kind,
  type Ref,
} from "./resources";
import {
  modelPath,
  privateNeed,
  requirements,
  taxonomyGroup,
  type TrashPage,
  type ThreadPage,
  type ThreadPages,
} from "./access";
import {
  prepareEntryRead,
  pendingByline,
  pendingTaxonomy,
  taxonomyLocaleMatches,
  taxonomyChecks,
  taxonomyCollections,
  requireTaxonomyDestinations,
  previewBylineFields,
  checkBylineFields,
  checkAttachments,
  checkSectionPreviews,
  sectionFingerprint,
  menuFingerprint,
  menuVersion,
  effectiveBylineChanges,
  effectiveMediaChanges,
  collectionDeletion,
  entryModel,
  includeIncomingMedia,
  filterDraftLocales,
  lookup,
  maxQueuedFileBytes,
  record,
  type Result,
} from "./reads";
import { requireReplacementBytes } from "./replacement";
import { actionPolicies, definitionName, describeAction, verdict } from "./policy";
import {
  checkEdit,
  contentTransport,
  termEditNeedsReview,
  clearsTaxonomyLabel,
  projectChange,
  requireWidgetOrder,
  requireFutureSchedule,
  requireTrashVersion,
  requireReplacementGrant,
  requireMenuSpace,
  requireMenuOrder,
  requireMenuTool,
  checkTermDeletion,
  checkTermParent,
  checkTranslationSource,
  removesBlockMetadata,
  collectionClears,
  schemaEditIssue,
  sectionRemovals,
  sendChange,
  type Change,
  type ChangePreview,
  type EditCheck,
} from "./writes";
import {
  digest,
  maxManifestBytes,
  sha256Hex,
  obj,
  pick,
  PluginDefinitionError,
  ProviderError,
  rows,
  segment,
  str,
  temporary,
  pendingReference,
  type Data,
  type Source,
} from "./wire";
import {
  createsEntry,
  localRead,
  mediaMoves,
  menuSubtree,
  versionMenuItems,
  changesAllMenuItems,
  overlay,
  redirectConfig,
  revisionFor,
  unavailableBylines,
} from "./simulation";
export { allowedKinds } from "./policy";

type Queue = RpcStub<ApprovalQueue>;
type Observation = ObservationDescription & { subresources: string[] };
function authorize(queue: Queue, description: Observation) {
  return queue.authorizeObservation(description);
}

const reread =
  "Wait for the change to be applied, then read the entry again before submitting a follow-up edit, publish or schedule.";
type Answer = {
  epoch: string;
  id?: string;
  /** Named resources use id for handle routing and rowId for references. */
  rowId?: string;
  menuLocale?: string;
  taxonomyLocale?: { requested?: string; saved: string };
  targetId?: string;
  revision?: string | null;
  result?: Data;
  replacedPlugin?: boolean;
};
// A plugin binding only has plugin calls. Retain bounded terminal outcomes
// independently of the pending journal. Other bindings keep their ID mappings.
const pluginResultLimit = 128 * 1024;
const retainedPluginResults = 100;
function boundedPluginResult(result: Data) {
  try {
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength <= pluginResultLimit)
      return result;
  } catch {
    // A result too deeply nested to encode must not turn success into failure.
  }
  return {
    state: "complete",
    omitted: true,
    text: "EmDash completed the plugin call. Its output could not be retained within 128 KiB. Check EmDash before repeating the call.",
  };
}
function trashPageKey(collection: unknown, id: unknown) {
  return "trashPage:" + JSON.stringify([str(collection), str(id)]);
}
function importPlanKey(r: Ref) {
  return "approvedImport:" + str(r.id);
}
function oversizedPlanKey(r: Ref, epoch: string) {
  return "oversizedPlan:" + JSON.stringify([epoch, r.id]);
}
function retryKey(r: Ref, epoch: string) {
  return "transferRetry:" + JSON.stringify([epoch, r.kind, r.id]);
}
// Only conditions EmDash checks before changing the user or signup domain.
// A failure while rereading the profile can follow a successful update.
function userRefusal(method: string, error: ProviderError) {
  const { status, code } = error;
  if (status === 403 && (code === "FORBIDDEN" || code === "INSUFFICIENT_SCOPE"))
    return "EmDash refused this change. Check administrator access.";
  if (method === "update" || method === "setEnabled") {
    if (status === 404 && code === "NOT_FOUND")
      return "This user no longer exists. Select another user.";
    if (status === 400 && code === "VALIDATION_ERROR")
      return method === "update"
        ? "Check the name, email address and role before submitting the update."
        : "Check the user ID. EmDash cannot disable your own account or the last administrator.";
    if (method === "update") {
      if (status === 409 && code === "EMAIL_IN_USE")
        return "This email address is already in use. Choose another address.";
      if (status === 400 && code === "SELF_ROLE_CHANGE")
        return "Ask another administrator to change your role.";
      if (status === 400 && code === "LAST_ADMIN")
        return "Promote another administrator before changing this role.";
    }
  } else if (["addDomain", "updateDomain", "deleteDomain"].includes(method)) {
    if (method === "addDomain" && status === 409 && code === "CONFLICT")
      return "This domain is already allowed. Check listDomains() before changing it.";
    if (method !== "addDomain" && status === 404 && code === "NOT_FOUND")
      return "This signup domain no longer exists. Check listDomains().";
    if (status === 400 && code === "VALIDATION_ERROR")
      return "Check the signup domain and default role.";
  }
}

// EmDash checks the role and token before dispatching any built-in
// transfer handler. A readable operation is not proof of permission to
// advance it, since a one-time approval belongs to the original token.
function transferAccessRefusal(kind: Kind, method: string, error: ProviderError) {
  if (error.status !== 403 || (kind !== "Transfers" && kind !== "Import" && kind !== "Export"))
    return;
  if (error.code === "FORBIDDEN" || error.code === "INSUFFICIENT_PERMISSIONS")
    return "EmDash refused this transfer step. Use an EmDash account with administrator permission.";
  if (error.code !== "INSUFFICIENT_SCOPE") return;
  if (needsImportAnalysis(kind, method))
    return "EmDash refused this import step. Use a connection with transfer:analyze access.";
  if (kind === "Export" || method === "startExport")
    return method === "advance"
      ? "EmDash did not advance the export. Use a connection with transfer:export access or the MCP connection that started the export."
      : "EmDash refused to start the export. Use transfer:export or request one-time approval through MCP.";
  if (kind === "Import") {
    if (method === "advance")
      return "EmDash did not advance the import. Use a connection with transfer:execute access or the MCP connection that started the import.";
    if (method === "execute" || method === "resumeAfterReview")
      return "EmDash refused to start the import. Use transfer:execute or request one-time approval through MCP.";
    return "EmDash refused this import step. Use a connection with transfer:execute access.";
  }
}
// An operation can disappear between reading the plan and starting the
// import. Either endpoint can confirm that the reviewed plan is unusable.
function staleImportReason(error: ProviderError, dispatched: boolean) {
  if (
    (error.status === 409 && error.code === "TRANSFER_INVALID_STATE") ||
    (error.status === 404 && error.code === "TRANSFER_OPERATION_NOT_FOUND")
  )
    return "The reviewed import is no longer available to start. Check status(), analyze a new plan and submit a fresh decision after reading plan().";
  if (!dispatched || error.status !== 409) return;
  if (error.code === "TRANSFER_PLAN_BLOCKED")
    return "EmDash refused the import. Read plan() and resolve its blockers before requesting approval.";
  if (
    error.code === "TRANSFER_PACKAGE_DIGEST_MISMATCH" ||
    error.code === "TRANSFER_PLAN_DIGEST_MISMATCH"
  )
    return "The import package or plan changed. Read plan() and review the current mappings and digests before executing again.";
}
function reviewKey(r: Ref) {
  return "review:" + r.kind + ":" + str(r.id);
}
function keyFor(method: string, response: Data, a: Data) {
  const item = obj(
    response.term ??
      response.item ??
      response.operation ??
      (typeof response.taxonomy === "object" ? response.taxonomy : response),
  );
  switch (method) {
    case "registerOrphan":
    case "createCollection":
    case "createBlockType":
      return str(item.slug ?? a.slug);
    case "createSection":
      return str(item.slug);
    case "createMenu":
    case "createWidgetArea":
      return str(item.name);
    case "create":
      return str(item.name ?? item.id);
    case "start":
    case "createTerm":
    case "addItem":
    case "addWidget":
    case "createFolder":
    case "upload":
    case "startExport":
    case "createImport":
    case "duplicate":
    case "createDraft":
    case "createTranslation":
      return str(item.id);
    default:
      return undefined;
  }
}

type Changes = Record<string, Change>;
type View = {
  queue: Queue;
  handle: ActionSession<Changes>;
  branch: BranchView["branch"];
  users: number;
};

// These are the only resource-handle fields that can carry a provisional ID.
const handleKeys = ["id", "folder", "entry", "collection"] as const;

// Map the projected argument shape, never arbitrary values from fields,
// JSON, plugin inputs, URL strings or other user-authored text. A wildcard
// traverses one array or dictionary level, including user-named selections.
// Entry, section and widget content that holds a provisional ID is refused
// (`checkContentKeys` in writes.ts), since nothing here would replace it.
const referencePaths: Record<string, string[]> = {
  "Collection.listEntries": ["options.bylines.*"],
  "Collection.createDraft": ["input.bylines.*.bylineId", "input.references.*.*"],
  "Collection.createTranslation": ["entryId", "input.bylines.*.bylineId"],
  "Collection.duplicate": ["entryId"],
  "Collection.translations": ["entryId"],
  "Entry.update": [
    "revision",
    "changes.bylines.expected.*.bylineId",
    "changes.bylines.replacement.*.bylineId",
    "changes.references.*.expected.*",
    "changes.references.*.replacement.*",
  ],
  "Entry.publish": ["revision"],
  "Entry.unpublish": ["revision"],
  "Entry.schedule": ["revision"],
  "Entry.discardDraft": ["revision"],
  "Entry.setTerms": ["termIds.*", "expectedTermIds.*"],
  "Entry.postComment": ["input.parentId"],
  "Discussion.start": ["revision"],
  "Discussion.updateAnchors": ["revision", "changes.*.threadId"],
  "Thread.editComment": ["id"],
  "Thread.deleteComment": ["id"],
  "MediaLibrary.upload": ["options.folderId"],
  "MediaLibrary.move": ["id", "folderId"],
  "Bylines.create": ["input.translationOf", "input.avatarMediaId"],
  "Bylines.delete": ["id"],
  "Bylines.translations": ["id"],
  "Byline.update": ["patch.avatarMediaId"],
  "Taxonomies.create": ["input.translationOf"],
  "Taxonomy.listTerms": ["options.parentId"],
  "Taxonomy.termTranslations": ["id"],
  "Taxonomy.createTerm": ["input.parentId", "input.translationOf"],
  "Taxonomy.updateTerm": ["id", "patch.parentId"],
  "Taxonomy.deleteTerm": ["id"],
  "Taxonomy.reorderTerms": ["parentId", "termIds.*"],
  "Layout.menuTranslations": ["id"],
  "Layout.createMenu": ["input.translationOf"],
  "Layout.createSection": ["input.previewMediaId"],
  "Menu.addItem": ["parentId", "item.referenceId"],
  "Menu.updateItem": ["id", "patch.referenceId"],
  "Menu.deleteItem": ["id"],
  "Menu.reorder": ["items.*.id", "items.*.parentId"],
  "Menu.replaceItems": ["items.*.referenceId"],
  "Section.update": ["patch.previewMediaId"],
  "WidgetArea.updateWidget": ["id"],
  "WidgetArea.deleteWidget": ["id"],
  "WidgetArea.reorder": ["ids.*"],
  "Moderation.get": ["id"],
  "Moderation.setStatus": ["id"],
  "Moderation.delete": ["id"],
  "Moderation.bulk": ["ids.*"],
  "Administration.updateSettings": ["patch.logo.mediaId", "patch.favicon.mediaId"],
  "Administration.invalidateCache": ["target.entries.*.id"],
  "Redirects.get": ["id"],
  "Redirects.update": ["id"],
  "Redirects.delete": ["id"],
  "Maintenance.usage": ["id"],
  "Maintenance.retryMediaWork": ["contentId"],
};

// Multipart uploads can deduplicate to an existing published asset.
// Resolve handles before submission. Never silently retarget a queued
// mutation to the result of an upload when applying older journal entries.
function requireSavedAsset(ref: Ref, method: string, args: Data) {
  if (
    (ref.kind === "Asset" && pendingReference(ref.id)) ||
    (ref.kind === "MediaLibrary" && method === "move" && pendingReference(args.id))
  )
    throw new ActionApplyError(
      "Wait for the upload to finish and review the saved asset before changing it.",
    );
}

function mapReferences(ref: Ref, method: string, args: Data, visit: (id: string) => string) {
  const paths = referencePaths[ref.kind + "." + method];
  if (!paths) return args;
  function map(value: unknown, path: string[]): unknown {
    if (!path.length) return pendingReference(value) ? visit(value) : value;
    if (!value || typeof value !== "object") return value;
    const [key, ...rest] = path;
    if (key === "*") {
      if (Array.isArray(value)) return value.map((child) => map(child, rest));
      return Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, map(child, rest)]),
      );
    }
    if (!Object.hasOwn(value, key)) return value;
    return { ...value, [key]: map(obj(value)[key], rest) };
  }
  for (const path of paths) args = obj(map(args, path.split(".")));
  return args;
}

// The kit checks references against the submitting view and withdraws
// dependent changes when a provisional ID or revision loses its creator.
function dependencies(change: Change) {
  const refs = new Set<string>();
  function visit(value: string) {
    if (pendingReference(value)) refs.add(value);
    return value;
  }
  // Resuming a transfer uses a saved review record, not a pending creation.
  if (change.method !== "resumeAfterReview")
    for (const key of handleKeys) {
      const id = change.ref[key];
      if (id) visit(id);
    }
  mapReferences(change.ref, change.method, change.args, visit);
  return [...refs];
}

function expiredSchedule(change: Change, now: number) {
  return change.method === "schedule" && !(Date.parse(str(change.args.at)) > now);
}

const publicationActions = new Set([
  "schedule",
  "unschedule",
  "publish",
  "unpublish",
  "restoreRevision",
]);

export class Actions {
  static readonly #definitions = defineActions<Actions, Changes>(
    Object.fromEntries(
      Array.from(actionPolicies(), ({ name, kind, autoApprovable, delivery }) => [
        name,
        {
          kind,
          autoApprovable,
          delivery,
          claimBeforeApply: true,
          describe: (x, host) => describeAction(host.grant, x),
          provides: (x) => (createsEntry(x) ? [x.key, revisionFor(x)] : [x.key]),
          dependsOn: dependencies,
          apply: (x, host) => host.#execute(x),
          reject: async (x, host) => {
            host.#files.delete(x.file);
            if (x.method === "call" && !host.storage.kv.get("answer:" + x.key))
              host.#savePluginResult(x, {
                state: "failed",
                message: "Workshop rejected this plugin call.",
              });
          },
        } satisfies ActionDefinition<Change, Actions>,
      ]),
    ),
    {
      fence: "authority",
      vendorId: "emdash",
      isResolvedReference: (host, ref) => {
        const answer = host.storage.kv.get<Answer>("answer:" + ref.replace(/^revision:/, ""));
        // A null revision is a settled refusal. Let the dependent action
        // report it instead of waiting for a prerequisite that has finished.
        return ref.startsWith("revision:") ? answer?.revision !== undefined : !!answer?.id;
      },
    },
  );
  readonly #journal: ActionJournal<TaggedAction<Changes>>;
  readonly bound: BoundActionSet<Changes>;
  readonly #files: ActionFileStore;
  constructor(
    readonly storage: DurableObjectStorage,
    readonly api: Source,
    readonly grant: Grant,
  ) {
    this.#journal = new ActionJournal(storage.kv, { namespace: "emdash", maxPending: 128 });
    this.bound = Actions.#definitions.bind(this.#journal, this);
    this.#files = new ActionFileStore(storage, {
      filePrefix: "blob:",
      allocationPrefix: "allocation:",
      maxFileBytes: maxQueuedFileBytes,
      maxTotalBytes: 64 * 1024 * 1024,
    });
  }
  /** Apply the Workshop's decisions and retain plugin refusals that precede dispatch. */
  async applyList(branch: BranchView, ids: number[], gitCache?: ActionApplyContext["gitCache"]) {
    const generation = await this.api.epoch();
    const result = await this.bound.applyList(branch, ids, { generation, gitCache });
    // The journal can reject the old generation before #execute runs.
    if (result.failed && !result.failed.retryable) {
      const failed = this.#journal.get(result.failed.action);
      if (
        failed?.state === "failed" &&
        failed.undispatched &&
        failed.fence &&
        failed.fence.generation !== generation
      ) {
        const x = failed.action.payload;
        if (x.method === "call" && !this.storage.kv.get("answer:" + x.key))
          this.#savePluginResult(x, "replaced");
      }
    }
    return result;
  }
  #savePluginResult(x: Change, result: Data | "replaced") {
    const replacedPlugin = result === "replaced";
    const bounded = replacedPlugin
      ? { state: "failed", message: new McpCredentialChangedError("replaced").message }
      : boundedPluginResult(result);
    this.storage.transactionSync(() => {
      const { kv } = this.storage;
      const history = kv.get<string[]>("pluginResults") ?? [];
      const key = "answer:" + x.key;
      const retained = history.filter((id) => id !== key);
      retained.push(key);
      while (retained.length > retainedPluginResults) kv.delete(retained.shift()!);
      kv.put(key, { epoch: x.epoch, result: bounded, replacedPlugin });
      kv.put("pluginResults", retained);
    });
  }

  #sameReview(ref: Ref, review: Data) {
    const current = this.storage.kv.get<Data>(reviewKey(ref));
    return (
      current &&
      current.epoch === review.epoch &&
      obj(current.params).approvalId === obj(review.params).approvalId
    );
  }

  // Analysis can replace the plan without consuming the earlier approval.
  // Keep it on a transient read failure and never remove a newer request.
  async #changedImport(ref: Ref, review: Data, epoch: string) {
    const reader = this.api.forAction(epoch, () => {
      throw new Error("The import review check may only read EmDash.");
    });
    let saved: Result | undefined;
    try {
      saved = await lookup(reader, this.grant, ref, "status");
    } catch (error) {
      // A token without transfer scopes can request approval, but cannot
      // read the operation until it consumes that grant. EmDash checks the
      // approval and digests on resume, including an extended approval TTL.
      if (!(
        error instanceof ProviderError &&
        error.status === 403 &&
        error.code === "INSUFFICIENT_SCOPE"
      ))
        throw error;
    }
    if ((await reader.epoch()) !== epoch)
      throw new Error("Your EmDash account changed during this read.");
    if (!this.#sameReview(ref, review)) throw new Error("The review changed. Read status() again.");
    if (!saved) return;
    const operation = obj(saved.value);
    const params = obj(review.params);
    if (
      operation.state === "planned" &&
      operation.stage !== "reserve" &&
      operation.packageDigest === params.packageDigest &&
      operation.planDigest === params.planDigest
    )
      return;
    this.storage.kv.delete(reviewKey(ref));
    return saved;
  }

  #answer(key: string, epoch: string) {
    const answer = this.storage.kv.get<Answer>("answer:" + key);
    // epoch() has verified the binding identity. Only a locally generated
    // replacement refusal can be polled across grants, never plugin output.
    if (answer && answer.epoch !== epoch && !answer.replacedPlugin)
      throw new Error("Reopen this resource after reconnecting EmDash.");
    return answer;
  }
  #resolve(value: unknown, epoch: string, required: boolean): unknown {
    if (pendingReference(value)) {
      const rev = value.startsWith("revision:");
      const stored = this.#answer(rev ? value.slice(9) : value, epoch);
      const resolved = rev ? stored?.revision : stored?.id;
      if (resolved) return resolved;
      if (required && rev && stored?.revision === null) throw new ActionApplyError(reread);
      if (required)
        throw new Error("A prerequisite EmDash action has not completed. Read the resource again.");
    }
    return value;
  }
  #ref(ref: Ref, epoch: string, required = false) {
    const r = { ...ref };
    // A new menu can be stored under a canonical locale such as fr instead of FR.
    // Only resolve the provisional handle. Pinned grants retain their exact locale.
    if (r.kind === "Menu" && !r.pin && temporary(r.id))
      r.locale = this.#answer(r.id, epoch)?.menuLocale ?? r.locale;
    for (const key of handleKeys) if (r[key]) r[key] = str(this.#resolve(r[key], epoch, required));
    return r;
  }
  async #viewRef(view: View, ref: Ref, epoch: string) {
    const r = this.#ref(ref, epoch);
    if (
      r.kind !== "CollectionModel" ||
      r.collectionId ||
      temporary(ref.id) ||
      (this.grant.ref.kind !== "Schema" && this.grant.ref.kind !== "Site")
    )
      return r;
    const creation = this.#pending(view, epoch).find(
      (x) =>
        x.ref.kind === "Schema" &&
        (x.method === "createCollection" || x.method === "registerOrphan") &&
        x.args.slug === r.id,
    );
    if (!creation) return r;
    // A queued creation can conflict with a real model. Only redirect a
    // missing slug to the read-only preview.
    try {
      await this.api.get(modelPath(r.id));
      return r;
    } catch (error) {
      if (!(
        error instanceof ProviderError &&
        error.status === 404 &&
        (error.code === "NOT_FOUND" || error.code === "COLLECTION_NOT_FOUND")
      ))
        throw error;
    }
    if (!this.#pending(view, epoch).some((change) => change.key === creation.key))
      throw new Error("The creating action is no longer pending. Reopen the resource.");
    return { ...r, id: creation.key };
  }
  #arguments(ref: Ref, method: string, args: Data, epoch: string, required = false) {
    return mapReferences(ref, method, args, (id) => {
      // A menu or taxonomy handle routes by name. Translation sources
      // refer to a specific row, never the name or the translation group.
      if (temporary(id)) {
        const saved = this.#answer(id, epoch);
        if (saved?.rowId) return saved.rowId;
        if (
          saved?.id &&
          ((ref.kind === "Layout" && (method === "createMenu" || method === "menuTranslations")) ||
            (ref.kind === "Taxonomies" && method === "create"))
        ) {
          if (ref.kind === "Layout" && saved.targetId) return saved.targetId;
          throw new ActionApplyError("Read the saved translation source again for its row ID.");
        }
      }
      return str(this.#resolve(id, epoch, required));
    });
  }
  // submit() awaits Workshop before pending() includes the action. Cover
  // overlapping calls in this branch while that decision is outstanding.
  readonly #submitting = new Map<Change, View["branch"]>();
  #pendingAndSubmitting(view: View) {
    const pending = view.handle.pending().map(({ action }) => action.payload);
    for (const [change, branch] of this.#submitting)
      if (branch === null || branch === view.branch) pending.push(change);
    return pending;
  }
  #checkPendingDomain(view: View, epoch: string, domain: unknown) {
    // The domain is the only address. A failed create must never let a
    // follow-up edit land on a rule another administrator created.
    if (
      this.#pendingAndSubmitting(view).some(
        (prior) =>
          prior.epoch === epoch &&
          prior.ref.kind === "Users" &&
          prior.method === "addDomain" &&
          str(prior.args.domain).trim().toLowerCase() === domain,
      )
    )
      throw new ActionApplyError(
        "Wait for the pending domain addition to succeed, then check listDomains() before changing this rule.",
      );
  }
  #checkPendingImage(view: View, ref: Ref, epoch: string) {
    for (const prior of this.#pendingAndSubmitting(view)) {
      if (
        prior.epoch !== epoch ||
        prior.ref.kind !== "Asset" ||
        this.#ref(prior.ref, epoch).id !== ref.id
      )
        continue;
      const changes = obj(prior.args.changes ?? {});
      if (
        prior.method !== "update" ||
        ["width", "height", "focalX", "focalY"].some((key) => changes[key] !== undefined)
      )
        throw new ActionApplyError(
          "An image change is pending. Wait for the decision and read the asset again before replacing it.",
        );
    }
  }
  #checkPendingBlock(view: View, ref: Ref, epoch: string, change?: Change) {
    const metadata: Data = {};
    if (temporary(ref.id))
      throw new ActionApplyError("Wait for the block to be saved, then read its fingerprint.");
    for (const prior of this.#pendingAndSubmitting(view)) {
      if (
        prior.epoch !== epoch ||
        prior.ref.kind !== "BlockType" ||
        this.#ref(prior.ref, epoch).id !== ref.id
      )
        continue;
      if (prior.method === "activate" || obj(prior.args.patch).fields !== undefined)
        throw new ActionApplyError(
          "A block schema change is pending. Combine compatible edits or wait for the decision, then read the block again for its fingerprint.",
        );
      if (
        change &&
        prior.targetId === change.targetId &&
        prior.args.expectedFingerprint === change.args.expectedFingerprint
      )
        Object.assign(metadata, obj(prior.args.patch));
    }
    return change?.method === "update" && removesBlockMetadata(metadata, obj(change.args.patch));
  }
  #checkPendingMenu(view: View, change: Change) {
    const { epoch, method } = change;
    const menu = this.#ref(change.ref, epoch);
    const menuId = this.#targetId(change, epoch);
    for (const prior of this.#pendingAndSubmitting(view)) {
      if (
        prior.epoch !== epoch ||
        prior.ref.kind !== "Menu" ||
        prior.method === "rename" ||
        (method === "rename" && prior.method !== "delete")
      )
        continue;
      const other = this.#ref(prior.ref, epoch);
      const otherId = this.#targetId(prior, epoch);
      if (
        menuId && otherId
          ? menuId !== otherId
          : menu.id !== other.id || menu.locale !== other.locale
      )
        continue;
      if (prior.method === "delete")
        throw new ActionApplyError("Wait for the pending menu deletion before editing this menu.");
      if (!changesAllMenuItems(method) && !changesAllMenuItems(prior.method)) {
        // A deletion may have entered submission since this edit read its view.
        if (prior.method === "deleteItem") {
          const removed = new Set(this.#menuDeletion(prior)?.map((link) => link.id));
          const edits = method === "reorder" ? rows(change.args.items) : [change.args];
          if (
            edits.some((edit) =>
              [edit.id, edit.parentId].some((id) => typeof id === "string" && removed.has(id)),
            )
          )
            throw new ActionApplyError(
              "A pending deletion removes this menu item. Read the menu again.",
            );
        }
        continue;
      }
      throw new ActionApplyError(
        "Wait for pending menu item changes to settle, then read the menu again before editing its links.",
      );
    }
  }
  #checkSectionRename(view: View, change: Change) {
    const { epoch } = change;
    const pending = this.#pendingAndSubmitting(view);
    const target = this.#ref(change.ref, epoch);
    for (const prior of pending) {
      if (prior.epoch !== epoch || prior.ref.kind !== "Section" || prior.method !== "update")
        continue;
      const slug = obj(prior.args.patch).slug;
      if (
        slug === undefined ||
        this.#ref(prior.ref, epoch).id !== target.id ||
        this.#targetId(prior, epoch) !== this.#targetId(change, epoch)
      )
        continue;
      const create = temporary(target.id)
        ? pending.find((x) => x.key === target.id && x.method === "createSection")
        : undefined;
      if (slug !== (create ? obj(create.args.input).slug : target.id))
        throw new ActionApplyError(
          "A section rename is pending. Combine the edits or reopen the section after the rename saves.",
        );
    }
  }
  #threadPages(ref: Ref, epoch: string): ThreadPages | undefined {
    if (ref.kind !== "Thread" && ref.kind !== "Discussion") return;
    const key = (id: string) =>
      "threadPage:" + JSON.stringify([epoch, ref.collection, ref.entry ?? ref.id, id]);
    return {
      get: (id) => this.storage.kv.get<ThreadPage>(key(id)),
      remember: (id, page) => {
        if (!page.cursor || page.cursor.length <= 2048) this.storage.kv.put(key(id), page);
      },
    };
  }
  #checkPendingAnchors(view: View, change: Change) {
    const { epoch } = change;
    const target = this.#ref(change.ref, epoch);
    const threadIds = (edit: Change) =>
      rows(edit.args.changes).map((row) => this.#resolve(row.threadId, epoch, false));
    const selected = new Set(threadIds(change));
    for (const prior of this.#pendingAndSubmitting(view)) {
      if (
        prior.epoch !== epoch ||
        prior.ref.kind !== "Discussion" ||
        prior.method !== "updateAnchors"
      )
        continue;
      const ref = this.#ref(prior.ref, epoch);
      if (
        ref.id === target.id &&
        ref.collection === target.collection &&
        threadIds(prior).some((id) => selected.has(id))
      )
        throw new ActionApplyError(
          "An anchor update is pending for this thread. Wait for the decision and reread the discussion.",
        );
    }
  }
  // Workshop takes staging, then the current branch, irrespective of the
  // target entry. Even terminal failures stay on its list until rejected.
  #checkExpiredSchedules(view: View) {
    const now = Date.now();
    let blocker: Change | undefined;
    for (const { record: prior } of this.#journal.listOutstanding()) {
      const branch = prior.view?.branch;
      if (branch != null && branch !== view.branch) continue;
      const action = prior.action.payload;
      if (!expiredSchedule(action, now)) continue;
      if (branch == null) {
        blocker = action;
        break;
      }
      blocker ??= action;
    }
    if (!blocker) {
      for (const [action, branch] of this.#submitting) {
        if ((branch === null || branch === view.branch) && expiredSchedule(action, now)) {
          blocker = action;
          break;
        }
      }
    }
    if (blocker)
      throw new ActionApplyError(
        "Reject the expired schedule for " +
          blocker.ref.collection +
          "/" +
          blocker.ref.id +
          " (" +
          blocker.args.at +
          ") in Workshop before submitting another change. Check EmDash first if approval was attempted.",
      );
  }
  #checkPendingEntry(view: View, ref: Ref, epoch: string, revision?: unknown, method?: string) {
    const pending = this.#pendingAndSubmitting(view);
    const kind = ref.kind === "TrashedEntry" ? "TrashedEntry" : "Entry";
    const target = this.#ref(ref, epoch);
    for (const change of pending) {
      if (change.epoch !== epoch || change.ref.kind !== kind) continue;
      const prior = this.#ref(change.ref, epoch);
      if (
        prior.collection !== target.collection ||
        prior.id !== (target.kind === "Thread" ? target.entry : target.id)
      )
        continue;
      if (method && change.method === "trash")
        throw new ActionApplyError(
          "Wait for the pending Trash decision before editing this entry or its discussion.",
        );
      if (ref.kind === "Thread") continue;
      if (method === "postComment" && change.method === "unpublish")
        throw new ActionApplyError(
          "Wait for the pending unpublish decision before posting a visitor comment.",
        );
      if (kind === "TrashedEntry")
        throw new ActionApplyError("Wait for the pending Trash decision for this entry.");
      if (
        (method === "unschedule" && publicationActions.has(change.method)) ||
        (change.method === "unschedule" &&
          method &&
          (revision !== undefined || publicationActions.has(method)))
      )
        throw new ActionApplyError(
          "Wait for the pending publication decision, then read the entry again for its saved schedule and revision.",
        );
      if (change.method === "restoreRevision")
        throw new ActionApplyError(
          "Wait for the revision restore to be decided, then read the entry again.",
        );
      if (
        (ref.kind === "Entry" || ref.kind === "Discussion") &&
        revision !== undefined &&
        this.#resolve(change.args.revision, epoch, false) === this.#resolve(revision, epoch, false)
      )
        throw new ActionApplyError(
          "A change to this revision is pending. Combine compatible changes or wait for the decision, then read the entry again.",
        );
    }
  }
  #targetId(change: Change, epoch: string) {
    if (change.targetId || !temporary(change.ref.id)) return change.targetId;
    // The creation result supplies the saved identity for edits queued
    // against a provisional handle, before it has a permanent name.
    return this.#answer(change.ref.id, epoch)?.targetId;
  }
  #menuDeletion(change: Change) {
    const resolve = (id: string) => str(this.#resolve(id, change.epoch, false));
    return change.menuDeletion?.map((link) => ({
      ...link,
      id: resolve(link.id),
      parentId: link.parentId && resolve(link.parentId),
      referenceId: link.referenceId && resolve(link.referenceId),
    }));
  }
  // A provisional taxonomy read returns the input locale. Only map that
  // variant to the saved spelling. An explicit sibling edit keeps its locale.
  #taxonomyVariant(ref: Ref, method: string, args: Data, epoch: string) {
    if (ref.kind !== "Taxonomy" || method !== "update" || !temporary(ref.id)) return;
    const answer = this.#answer(ref.id, epoch);
    const locale = answer?.taxonomyLocale;
    const patch = obj(args.patch);
    if (
      !locale ||
      typeof patch.locale !== "string" ||
      (patch.locale !== locale.requested && patch.locale !== locale.saved)
    )
      return;
    return {
      args: { ...args, patch: { ...patch, locale: locale.saved } },
      taxonomyRowId: answer.rowId,
    };
  }
  #resolvedChange(x: Change, required = false): Change {
    const args = this.#arguments(x.ref, x.method, x.args, x.epoch, required);
    const ref = this.#ref(x.ref, x.epoch, required && x.method !== "resumeAfterReview");
    return {
      ...x,
      ref,
      args,
      targetId: this.#targetId(x, x.epoch),
      menuDeletion: this.#menuDeletion(x),
      ...this.#taxonomyVariant(x.ref, x.method, args, x.epoch),
    };
  }
  #pending(view: View, epoch: string) {
    // Provisional drafts have no vendor row. Apply the same deadline to
    // every change before projecting either entry details or list filters.
    const now = Date.now();
    return view.handle
      .pending()
      .map((x) => x.action.payload)
      .filter(
        (x) =>
          x.epoch === epoch &&
          !expiredSchedule(x, now) &&
          !schemaEditIssue(x.ref, x.method, x.args) &&
          !this.#answer(x.key, epoch)?.id,
      )
      .map((x) => this.#resolvedChange(x));
  }
  async read(
    view: View,
    ref: Ref,
    method: string,
    args: Data,
    cursor?: Result["cursor"],
  ): Promise<Result> {
    const epoch = await this.api.epoch();
    const r = await this.#viewRef(view, ref, epoch);
    if (r.kind === "Entry" && (method === "read" || method === "compare"))
      this.#checkPendingEntry(view, r, epoch);
    args = this.#arguments(r, method, args, epoch);
    const changes = this.#pending(view, epoch);
    const discussion = r.kind === "Discussion" && method === "list";
    const library = this.grant.ref.kind === "MediaLibrary" || this.grant.ref.kind === "Site";
    const moveSources = new Map<string, Data>();
    const mediaResource =
      r.kind === "Asset" || r.kind === "MediaLibrary" || r.kind === "MediaFolder";
    const relevant =
      r.kind === "Byline" || r.kind === "Bylines"
        ? await effectiveBylineChanges(this.api, changes)
        : library && mediaResource
          ? await effectiveMediaChanges(this.api, changes, moveSources)
          : changes;
    const privateResult = (value: unknown) => ({ value, needs: [privateNeed(r)] });
    if (r.kind === "PluginCall") {
      const answer = this.#answer(str(r.id), epoch);
      // Only completed calls contain provider output. Rejections and
      // failures contain fixed Workshop messages, even across sessions.
      if (answer?.result)
        return answer.result.state === "failed"
          ? { needs: [], value: answer.result }
          : privateResult(answer.result);
      const pending = relevant.some((x) => x.key === r.id && x.method === "call");
      return {
        needs: [],
        value: pending
          ? { state: "pending" }
          : {
              state: "expired",
              message: "No retained result for this call. Check EmDash before repeating it.",
            },
      };
    }
    if (method === "status") {
      const review = this.storage.kv.get<Data>(reviewKey(r));
      if (review?.epoch === epoch) {
        if (r.kind === "Import") {
          const current = await this.#changedImport(r, review, epoch);
          if (current) return current;
        }
        return privateResult({ id: r.id, ...pick(review, "state adminUrl expiresAt") });
      }
    }
    const removedFolders = new Set(
      relevant
        .filter((x) => x.ref.kind === "MediaFolder" && x.method === "delete")
        .map((x) => str(x.ref.id)),
    );
    // A deletion unfiles the entire folder, including files outside the
    // current page. A filtered query cannot recover all incoming files.
    if (
      removedFolders.size &&
      ((r.kind === "MediaFolder" && removedFolders.has(str(r.id))) ||
        (r.kind === "Asset" && r.folder && removedFolders.has(r.folder)) ||
        (r.kind === "MediaLibrary" && method === "list" && obj(args.options ?? {}).unfiledOnly))
    )
      throw new Error("Wait for the folder deletion decision before reading this view.");
    // Only a library or site binding can supply a move. A standalone folder
    // grant must keep checking the saved membership, even for a download.
    const destination =
      library && r.kind === "Asset" ? mediaMoves(relevant).get(str(r.id)) : undefined;
    if (destination !== undefined && r.folder && r.folder !== destination)
      throw new Error("The asset is moving out of this folder.");
    let base: Result;
    let edits = relevant;
    const redirect = r.kind === "Redirects" && method === "get";
    const provisional = redirect ? args.id : r.id;
    if (temporary(provisional)) {
      const create = relevant.find(
        (x) =>
          x.key === provisional &&
          (r.kind !== "Taxonomy" || (x.ref.kind === "Taxonomies" && x.method === "create")) &&
          (!redirect || (x.ref.kind === "Redirects" && x.method === "create")),
      );
      if (!create)
        throw new Error("The creating action is no longer pending. Reopen the resource.");
      const titleField =
        r.kind === "Entry" &&
        (method === "read" || method === "compare") &&
        create.method === "createDraft"
          ? await prepareEntryRead(this.api, r, obj(args.options ?? {}), relevant, {
              comparison: method === "compare",
              saved: obj(obj(create.args.input).fields ?? {}),
            })
          : undefined;
      if (
        r.kind === "Taxonomy" &&
        ["translations", "listTerms", "getTerm", "termTranslations"].includes(method)
      ) {
        const input = obj(create.args.input);
        // Check the handle's continued validity here. The named read
        // records locale access from the rows it actually returns.
        await pendingTaxonomy(this.api, input, relevant, create.key);
        return this.read(view, { kind: "Taxonomy", id: str(input.name) }, method, args, cursor);
      }
      if (r.kind === "Taxonomy" && method === "read") {
        const input = obj(create.args.input);
        if (args.locale !== undefined && args.locale !== input.locale) {
          // Read the named family so saved variants and earlier edits remain
          // visible. A provider fallback is not the requested definition.
          const name = str(input.name);
          const wait =
            "Wait for EmDash to save the taxonomy, then read its translations for the requested locale.";
          if (temporary(name)) throw new Error(wait);
          try {
            base = await this.read(view, { kind: "Taxonomy", id: name }, method, args);
          } catch (error) {
            if (error instanceof ProviderError && error.status === 404)
              throw new Error(wait, { cause: error });
            throw error;
          }
          if (!(await taxonomyLocaleMatches(this.api, obj(base.value), args.locale)))
            throw new Error(wait);
        } else {
          if (!input.locale)
            throw new Error(
              "Wait for EmDash to choose the default taxonomy locale before reading this definition.",
            );
          const locales = taxonomyChecks(this.api);
          const {
            value: { value },
            localized,
          } = await locales.observe(
            (checks) => pendingTaxonomy(this.api, input, relevant, create.key, undefined, checks),
            (state) => state.value,
          );
          base = { needs: [["taxonomies"]], value };
          if (localized) base.needs.push(["content-locales"]);
        }
      } else
        base =
          r.kind === "Byline"
            ? await pendingByline(this.api, relevant, provisional)
            : localRead(r, method, create, titleField);
      // An earlier reorder cannot reset this new collection's sort order.
      if (r.kind === "CollectionModel" && method === "read") {
        edits = relevant.slice(relevant.indexOf(create));
        if (edits.some((x) => x.method === "reorderCollections")) {
          // Validate the whole order, including saved siblings and earlier deletions.
          const catalog = await lookup(
            this.api,
            this.grant,
            { kind: "Schema" },
            "listCollections",
            {},
            undefined,
            undefined,
            relevant,
          );
          base.needs = catalog.needs;
          base.staleActions = catalog.staleActions;
        }
      }
    } else {
      const transitions =
        method === "listEntries" && obj(args.options ?? {}).status
          ? relevant.flatMap(({ ref: target, method: change }) =>
              target.kind === "Entry" &&
              target.collection === r.id &&
              target.id &&
              !temporary(target.id) &&
              ["publish", "unpublish", "schedule", "unschedule"].includes(change)
                ? [target.id]
                : [],
            )
          : undefined;
      const saved = destination !== undefined && r.folder ? { ...r, folder: undefined } : r;
      // Even schema catalogs can lose access on refresh within the same connection.
      base = await lookup(
        this.api,
        this.grant,
        saved,
        method,
        args,
        cursor,
        transitions,
        relevant,
        this.#threadPages(saved, epoch),
      );
    }
    // A decision that stopped applying can reveal a thread on an earlier page.
    const discussionDecisions = discussion
      ? changes
          .filter(
            (change) =>
              !base.staleActions?.has(change.key) &&
              change.ref.kind === "Thread" &&
              change.ref.collection === r.collection &&
              change.ref.entry === r.id &&
              !temporary(change.ref.id) &&
              (change.method === "delete" ||
                change.method === "deleteComment" ||
                (args.status !== "all" &&
                  (change.method === "setStatus" || change.method === "reply"))),
          )
          .map((change) => change.key)
      : undefined;
    if (
      discussion &&
      cursor &&
      JSON.stringify(typeof cursor === "object" ? cursor.discussionDecisions : []) !==
        JSON.stringify(discussionDecisions)
    )
      throw new Error(
        "Thread decisions changed. Start a new discussion list to see the current threads.",
      );
    if (
      !cursor &&
      library &&
      method === "list" &&
      (r.kind === "MediaFolder" || r.kind === "MediaLibrary")
    ) {
      const incoming =
        r.kind === "MediaFolder" ? r.id : obj(args.options ?? {}).unfiledOnly ? null : undefined;
      if (incoming !== undefined)
        includeIncomingMedia(this.api, base, incoming, args, relevant, moveSources);
    }
    if (destination !== undefined) {
      if (method === "read") obj(base.value).folderId = destination;
      base.needs.push(
        destination
          ? temporary(destination)
            ? ["folders"]
            : ["folder", destination]
          : ["library"],
      );
    }
    // Recheck provisional IDs until approval supplies the saved ID. Only
    // carry forward delivered rows, even when authorization has to retry.
    const previous = typeof cursor === "object" ? cursor.preview : undefined;
    const shown = previous?.shown ?? new Set<string>();
    const previewIds: string[] = [];
    const redirectList = r.kind === "Redirects" && method === "list";
    if (previous) {
      for (const id of previous.previewIds) {
        const resolved = str(this.#resolve(id, epoch, false));
        shown.add(resolved);
        if (temporary(resolved)) previewIds.push(resolved);
      }
      // Filter before simulating moves so hidden assets cannot introduce
      // either an asset or a destination-folder observation.
      if (!redirectList) {
        base.value = rows(base.value).filter((item) => !shown.has(str(item.id)));
        base.needs = base.needs.filter(([kind, id]) => kind !== "asset" || !shown.has(id));
      }
    }
    if (
      (r.kind === "Section" && method === "read") ||
      (r.kind === "Layout" && method === "listSections")
    )
      await checkSectionPreviews(base, r, relevant);
    const result =
      (r.kind === "Byline" || r.kind === "Taxonomy") && temporary(r.id)
        ? base
        : await overlay(base, r, method, args, edits, !cursor);
    if (r.kind === "Menu" && method === "read")
      await versionMenuItems(this.api.origin, obj(result.value));
    // A new or edited provisional rule can enter a search on any page.
    if (redirectList && previous)
      result.value = rows(result.value).filter((item) => !shown.has(str(item.id)));
    if (
      removedFolders.size &&
      ((r.kind === "MediaLibrary" && method === "list") ||
        (r.kind === "Asset" && method === "read"))
    ) {
      const items = method === "list" ? rows(result.value) : [obj(result.value)];
      for (const item of items)
        if (typeof item.folderId === "string" && removedFolders.has(item.folderId))
          item.folderId = null;
    }
    if (r.kind === "Section" && method === "read") {
      const section = obj(result.value);
      if (Array.isArray(section.content))
        result.value = {
          ...section,
          contentFingerprint: await sectionFingerprint(section.content),
        };
    }
    if (r.kind === "Byline" || (r.kind === "Bylines" && method === "list"))
      await previewBylineFields(this.api, result, relevant);
    if (r.kind === "Collection" && method === "listEntries")
      await filterDraftLocales(this.api, result, str(r.id), obj(args.options ?? {}).locale);
    if ((await this.api.epoch()) !== epoch)
      throw new Error("Your EmDash account changed during this read.");
    if (method === "status" && (r.kind === "Export" || r.kind === "Import") && !temporary(r.id)) {
      if (r.kind === "Import") {
        const op = obj(result.value);
        if (
          op.state === "planned" &&
          op.planDigest &&
          this.storage.kv.get<string>(oversizedPlanKey(r, epoch)) === op.planDigest
        )
          op.planResponseTooLarge = true;
      }
      // MCP reports zero or omits the delay on a status-only read. Keep the
      // last step's deadline across sessions, but never past a terminal state.
      const key = retryKey(r, epoch);
      const deadline = this.storage.kv.get<number>(key);
      if (deadline !== undefined) {
        const remaining = deadline - Date.now();
        const operation = obj(result.value);
        if (
          remaining > 0 &&
          (["pending", "running", "uploading", "analyzing", "verifying"].includes(
            str(operation.state),
          ) ||
            (operation.state === "planned" && operation.stage === "reserve"))
        ) {
          const reported = operation.nextRequestInMs;
          operation.nextRequestInMs =
            typeof reported === "number" ? Math.max(reported, remaining) : remaining;
        } else this.storage.kv.delete(key);
      }
    }
    const trackAll =
      redirectList ||
      (r.kind === "MediaLibrary" && method === "listFolders") ||
      (r.kind === "Layout" && method === "listSections");
    const media = (r.kind === "MediaLibrary" || r.kind === "MediaFolder") && method === "list";
    if (result.cursor && (previous || result.supplementalIds || trackAll || media || discussion)) {
      // A later edit can move any delivered folder, section or redirect
      // beyond the saved cursor, even if no edit was queued yet.
      // Entry lists only need out-of-order additions after filtering.
      for (const item of rows(result.value)) {
        const id = str(item.id);
        // A provisional thread appears on page one. Once saved, EmDash
        // can return it again on a later page ordered by creation time.
        if (
          trackAll ||
          (!cursor && media) ||
          (discussion && temporary(id)) ||
          result.supplementalIds?.has(id)
        )
          previewIds.push(id);
      }
      const continuation =
        typeof result.cursor === "string" ? { main: result.cursor } : result.cursor;
      result.cursor = {
        ...continuation,
        ...(discussion && { discussionDecisions }),
        preview: { shown, previewIds },
      };
    }
    if (r.kind === "Collection" && method === "listTrash") {
      const locale = obj(args.options ?? {}).locale;
      const page: TrashPage = {
        cursor: typeof cursor === "string" ? cursor : undefined,
        locale: typeof locale === "string" ? locale : undefined,
      };
      for (const row of rows(result.value)) {
        const key = trashPageKey(r.id, row.id);
        if (page.cursor || page.locale) this.storage.kv.put(key, page);
        else this.storage.kv.delete(key);
      }
    }
    if (r.kind === "Entry" && method === "references" && args.field !== undefined) {
      const field = str(args.field);
      const selections = obj(result.value);
      result.value = Object.hasOwn(selections, field) ? { [field]: selections[field] } : {};
    }
    return result;
  }
  #writeEpoch(kind: Kind, method: string) {
    if (kind === "Asset" && method === "replaceImage") requireReplacementGrant(this.grant);
    if (needsImportAnalysis(kind, method)) return this.api.epoch("transfer:analyze");
    // MCP permits one-time approval for starting and advancing, but not cancelling.
    if (kind === "Import" && (method === "cancel" || method === "abandon"))
      return this.api.epoch("transfer:execute");
    if (method === "postComment") return this.api.epoch("visitor");
    return this.api.epoch(optionalWritePermission(this.grant.ref.kind));
  }
  // The journal serializes submission after classification. These edits
  // also need earlier submissions during validation and approval checks.
  readonly #orderedSubmissions = new Map<View["branch"], Promise<void>>();
  async stage(view: View, ref: Ref, method: string, args: Data) {
    if (
      ref.kind !== "CollectionModel" &&
      ref.kind !== "Schema" &&
      ref.kind !== "Taxonomy" &&
      ref.kind !== "Asset" &&
      ref.kind !== "MediaFolder" &&
      !(ref.kind === "MediaLibrary" && (method === "move" || method === "upload")) &&
      !(ref.kind === "Users" && method.endsWith("Domain")) &&
      !(ref.kind === "Taxonomies" && method === "create") &&
      !(ref.kind === "Menu" && method === "reorder") &&
      !(ref.kind === "WidgetArea" && ["addWidget", "deleteWidget", "reorder"].includes(method))
    )
      return this.#stage(view, ref, method, args);
    const branch = view.branch;
    const earlier = this.#orderedSubmissions.get(branch);
    const main = branch === null ? undefined : this.#orderedSubmissions.get(null);
    const done = Promise.withResolvers<void>();
    this.#orderedSubmissions.set(branch, done.promise);
    try {
      await Promise.all([main, earlier]);
      return await this.#stage(view, ref, method, args);
    } finally {
      if (this.#orderedSubmissions.get(branch) === done.promise)
        this.#orderedSubmissions.delete(branch);
      done.resolve();
    }
  }
  async #stage(view: View, ref: Ref, method: string, args: Data) {
    if (ref.kind === "Thread" && typeof args.id === "string" && args.id.startsWith("preview:"))
      throw new ActionApplyError(
        "Wait for the comment to be saved, then list the thread for its comment ID.",
      );
    // Even a new entry has a translation group. Trashed translations keep
    // their assignments and are omitted from the list of live siblings.
    if (ref.single && method === "setTerms")
      throw new ActionApplyError("Change term assignments through the collection.");
    const epoch = await this.#writeEpoch(ref.kind, method);
    const issue = schemaEditIssue(ref, method, args);
    if (issue) throw new ActionApplyError(issue);
    const r = await this.#viewRef(view, ref, epoch);
    if (r.kind === "BlockType") this.#checkPendingBlock(view, r, epoch);
    if (method === "postComment" && (temporary(r.id) || temporary(r.collection)))
      throw new ActionApplyError(
        "Wait for EmDash to publish this entry before posting a visitor comment.",
      );
    if (method === "restoreRevision" && temporary(r.id))
      throw new ActionApplyError("Wait for the entry to be saved before restoring a revision.");
    if (method === "setTerms" && temporary(r.id))
      throw new ActionApplyError(
        "Wait for the entry to be created, then read terms() before replacing assignments.",
      );
    const key = "pending:" + crypto.randomUUID();
    const a = { ...args };
    let verifiedPlanDigest: string | undefined;
    if (r.kind === "Import" && method === "execute") {
      const plan = a.canonicalPlan;
      delete a.canonicalPlan;
      if (plan !== undefined) {
        if (!(plan instanceof Uint8Array) || plan.byteLength > maxManifestBytes)
          throw new ActionApplyError("Provide the original canonical import plan, up to 8 MiB.");
        verifiedPlanDigest = "sha256:" + (await sha256Hex(plan));
        if (verifiedPlanDigest !== a.planDigest)
          throw new ActionApplyError(
            "The original import plan bytes do not match the reviewed digest.",
          );
      }
    }
    if (
      r.kind === "Import" &&
      method === "advance" &&
      !temporary(r.id) &&
      a.packageDigest === undefined &&
      a.planDigest === undefined
    ) {
      const plan = this.storage.kv.get<Data>(importPlanKey(r));
      if (plan?.epoch !== epoch)
        throw new ActionApplyError(
          "No reviewed plan on this connection. Read plan() and submit advance({ packageDigest, planDigest }) for approval.",
        );
      Object.assign(a, pick(plan, "packageDigest planDigest"));
    }
    const file = a.file ? obj(a.file) : undefined;
    const raw = file?.bytes ?? a.bytes ?? a.manifest;
    if (file) a.file = pick(file, "filename contentType size");
    delete a.bytes;
    delete a.manifest;
    const projected = method === "call" ? a : projectChange(r, method, a);
    const variant = this.#taxonomyVariant(ref, method, projected, epoch);
    const input: Data = variant?.args ?? this.#arguments(r, method, projected, epoch);
    requireSavedAsset(r, method, input);
    if (r.kind === "MediaLibrary" || r.kind === "MediaFolder" || r.kind === "Asset") {
      const folder =
        r.kind === "MediaFolder"
          ? r.id
          : method === "move"
            ? input.folderId
            : obj(input.options ?? {}).folderId;
      const assetId = r.kind === "Asset" ? r.id : method === "move" ? input.id : undefined;
      for (const prior of this.#pending(view, epoch)) {
        if (prior.method !== "delete") continue;
        if (folder && prior.ref.kind === "MediaFolder" && prior.ref.id === folder)
          throw new ActionApplyError(
            "Wait for the folder deletion decision before changing this folder.",
          );
        if (assetId && prior.ref.kind === "Asset" && prior.ref.id === assetId)
          throw new ActionApplyError(
            "Wait for the asset deletion decision, then read the asset again.",
          );
      }
    }
    let taxonomyCreation: Change | undefined;
    if (r.kind === "Taxonomy") {
      if (temporary(r.id)) {
        taxonomyCreation = this.#pending(view, epoch).find(
          (x) => x.key === r.id && x.ref.kind === "Taxonomies" && x.method === "create",
        );
        if (!taxonomyCreation) throw new ActionApplyError("Reopen this taxonomy after creation.");
        await requireTaxonomyDestinations(this.api, obj(taxonomyCreation.args.input));
      }
      if (method === "update") await requireTaxonomyDestinations(this.api, obj(input.patch));
    }
    if (r.kind === "Asset" && method === "replaceImage") this.#checkPendingImage(view, r, epoch);
    if (r.kind === "Byline" || r.kind === "Bylines")
      await checkBylineFields(this.api, r, method, input);
    if (typeof input.revision === "string" && input.revision.startsWith("preview:"))
      throw new ActionApplyError(reread);
    if (
      method === "call" &&
      (!this.grant.tools || !Object.hasOwn(this.grant.tools, str(input.name)))
    )
      throw new Error("Choose a granted plugin tool.");
    if (
      r.kind === "Byline" &&
      method === "update" &&
      temporary(r.id) &&
      obj(input.patch).slug !== undefined
    )
      throw new ActionApplyError("Wait for the byline to be saved before changing its slug.");
    const preview: ChangePreview = {};
    if (
      (r.kind === "Layout" && method === "createMenu") ||
      (r.kind === "Taxonomies" && method === "create")
    )
      preview.targetId = await checkTranslationSource(
        this.api,
        r,
        method,
        input,
        this.#pending(view, epoch),
      );
    if (r.kind === "Taxonomy" && (method === "createTerm" || method === "updateTerm"))
      await checkTermParent(this.api, r, method, input, this.#pending(view, epoch));
    if (method === "deleteTerm")
      await checkTermDeletion(this.api, r, input.id, this.#pending(view, epoch));
    if (
      ["Menu", "Section", "WidgetArea"].includes(r.kind) &&
      method === "delete" &&
      temporary(r.id)
    )
      throw new ActionApplyError("Wait for the layout resource to be saved before deleting it.");
    if (r.kind === "WidgetArea" && method === "reorder") {
      // Check this branch's additions and removals, including provisional IDs.
      // At dispatch sendChange checks the resolved order against the saved area.
      const area = await this.read(view, r, "read", {});
      if ((await this.api.epoch()) !== epoch)
        throw new Error("EmDash reconnected. Read the area again.");
      requireWidgetOrder(obj(area.value), input.ids);
    }
    if (r.kind === "Schema" && method === "deleteCollection") {
      const slug = str(input.slug);
      const reader = this.api.forAction(epoch, () => {
        throw new Error("The deletion preview may only read EmDash.");
      });
      const inventory = await collectionDeletion(reader, slug);
      if ((await reader.epoch()) !== epoch)
        throw new Error("EmDash reconnected. Review the deletion again.");
      // The approval describes the cascade and confirms there are no
      // active entries, including drafts invisible to published-only readers.
      await authorize(view.queue, {
        title: "Review EmDash collection deletion",
        description: "Inspect the affected fields and relations before deleting a collection.",
        subresources: requirements(this.grant.origin, [
          ["catalog"],
          ["relations", slug],
          ["draft-reader", slug],
        ]),
        containsRestrictedData: false,
      });
      Object.assign(input, inventory);
    }
    let requiresReview = false;
    if (r.kind === "Menu" && method === "replaceItems") {
      await requireMenuTool(this.api);
      if (temporary(r.id)) {
        // A new menu starts empty. Translations may inherit links from their source.
        const menu = obj((await this.read(view, r, "read", {})).value);
        if (rows(menu.items).length)
          throw new ActionApplyError(
            "Wait for EmDash to save the menu before replacing its items.",
          );
        preview.menuBaseline = await menuFingerprint(menu.items);
      }
    }
    let domainObservation: Observation | undefined;
    if (r.kind === "Users" && (method === "updateDomain" || method === "deleteDomain")) {
      this.#checkPendingDomain(view, epoch, input.domain);
      const inventory = await this.read(view, r, "listDomains", {});
      const rule = rows(inventory.value).find((row) => row.domain === input.domain);
      const createdAt = inventory.domainCreatedAt?.get(str(input.domain));
      if (!rule || !createdAt || typeof rule.enabled !== "boolean")
        throw new ActionApplyError("Select a saved signup rule from listDomains().");
      domainObservation = {
        title: "Review EmDash signup policy",
        description: "Show the current signup rule before changing or removing it.",
        subresources: requirements(this.grant.origin, inventory.needs),
        containsRestrictedData: true,
      };
      preview.previousDomain = {
        createdAt,
        enabled: rule.enabled,
        defaultRole: str(rule.defaultRole),
      };
    }
    let userObservation: Observation | undefined;
    if (r.kind === "Users" && (method === "update" || method === "setEnabled")) {
      // An ID tells the approver of a role change or a disabled account nothing.
      // Show whose account it is, as saved: a pending edit must not pass for it.
      const account = await lookup(this.api, this.grant, r, "get", { id: input.id });
      const saved = obj(account.value);
      if (saved.id !== input.id) throw new ActionApplyError("Select a user from list().");
      userObservation = {
        title: "Review EmDash user",
        description: "Show whose account a profile, role or access change applies to.",
        subresources: requirements(this.grant.origin, account.needs),
        containsRestrictedData: true,
      };
      preview.previousUser = pick(saved, "name email role disabled");
    }
    if (r.kind === "Redirects" && (method === "update" || method === "delete")) {
      // Use this branch's view so a second decision can depend on the first,
      // including a rule that still has a provisional ID.
      const rule = await this.read(view, r, "get", { id: input.id });
      if (rule.needs.length)
        await authorize(view.queue, {
          title: "Review EmDash redirect",
          description: "Show the current rule before changing or removing it.",
          subresources: requirements(this.grant.origin, rule.needs),
          containsRestrictedData: true,
        });
      const saved = obj(rule.value);
      if (saved.id !== input.id) throw new ActionApplyError("Reopen the selected redirect.");
      preview.previousRedirect = redirectConfig(saved);
    } else if (
      r.kind === "Menu" &&
      ["addItem", "updateItem", "deleteItem", "reorder"].includes(method)
    ) {
      const menu = obj((await this.read(view, r, "read", {})).value);
      if (!temporary(r.id)) preview.targetId = str(menu.id);
      const items = rows(menu.items);
      if (method === "addItem") requireMenuSpace(items, input.parentId);
      else if (method === "reorder") requireMenuOrder(items, input.items);
      else {
        const selected = items.find((item) => item.id === input.id);
        if (!selected) throw new ActionApplyError("The menu item is missing. Read the menu again.");
        if (method === "deleteItem") {
          if (!selected.subtreeVersion)
            throw new ActionApplyError("Fix the cycle in this menu branch before deleting it.");
          if (
            typeof args.expectedSubtreeVersion !== "string" ||
            args.expectedSubtreeVersion !== selected.subtreeVersion
          )
            throw new ActionApplyError(
              "Read the menu again and pass the selected item's current subtreeVersion before deleting its links.",
            );
          preview.menuDeletion = await menuSubtree(items, input.id);
        }
      }
    } else if (r.kind === "Section" && method === "update") {
      // Classify against this chat's view, including any earlier patches
      // to the current saved ID. Dispatch independently checks the live row.
      const section = obj((await this.read(view, r, "read", {})).value);
      if (!temporary(r.id)) preview.targetId = str(section.id);
      if (obj(input.patch).content !== undefined) {
        const { expectedContentFingerprint: expected, expectedSectionId } = obj(args.patch);
        const expectedId = temporary(expectedSectionId)
          ? (this.#answer(expectedSectionId, epoch)?.targetId ?? expectedSectionId)
          : expectedSectionId;
        if (typeof expectedId !== "string" || expectedId !== section.id)
          throw new ActionApplyError(
            "The section changed. Read it again and pass its id as expectedSectionId.",
          );
        if (typeof expected !== "string" || expected !== section.contentFingerprint)
          throw new ActionApplyError(
            "Read the section again and pass its contentFingerprint as expectedContentFingerprint with the replacement blocks.",
          );
        preview.sectionBaseline = expected;
      }
      preview.sectionRemovals = sectionRemovals(section, obj(input.patch));
      requiresReview = preview.sectionRemovals.length > 0;
    } else if (taxonomyCreation && method === "update") {
      const patch = obj(input.patch);
      const create = taxonomyCreation;
      const definition = obj(create.args.input);
      const name = str(definition.name);
      preview.taxonomyName = name;
      if (patch.locale !== definition.locale) {
        const sibling = await taxonomyChecks(this.api).variant(name, str(patch.locale));
        if (!sibling || (create.targetId && taxonomyGroup(sibling) !== create.targetId))
          throw new ActionApplyError(
            "Choose the pending taxonomy locale or a saved sibling from translations().",
          );
        preview.taxonomyRowId = str(sibling.id);
        preview.targetId = taxonomyGroup(sibling);
        patch.locale = str(sibling.locale);
      }
      requiresReview = clearsTaxonomyLabel(patch);
      if (patch.collections !== undefined) {
        const { value } = await pendingTaxonomy(
          this.api,
          definition,
          this.#pending(view, epoch),
          create.key,
        );
        preview.previousTaxonomyCollections = taxonomyCollections(value);
      }
    } else if (method === "updateTerm" && (temporary(r.id) || temporary(input.id))) {
      if (obj(input.patch).slug !== undefined)
        throw new ActionApplyError("Wait for the term to be saved before changing its slug.");
      requiresReview = termEditNeedsReview(obj(input.patch));
    } else if (
      !temporary(r.id) &&
      !temporary(r.entry) &&
      !temporary(r.collection) &&
      !temporary(r.folder) &&
      !temporary(String(input.revision).replace(/^revision:/, ""))
    ) {
      const check: EditCheck = { preview, threadPages: this.#threadPages(r, epoch) };
      if (r.kind === "Asset" && method === "update") {
        const metadata: Data = {};
        for (const prior of this.#pending(view, epoch)) {
          if (prior.ref.kind === "Asset" && prior.ref.id === r.id && prior.method === "update")
            Object.assign(metadata, obj(prior.args.changes));
        }
        check.assetMetadata = metadata;
      }
      if (r.kind === "Taxonomy" && method === "update") {
        preview.taxonomyRowId = variant?.taxonomyRowId;
        check.taxonomyEdits = this.#pending(view, epoch);
      }
      if (r.kind === "CollectionModel" && method === "update") {
        const settings = obj(input.settings);
        if (
          (settings.admin !== undefined ||
            settings.titleField != null ||
            settings.dateField != null ||
            collectionClears(settings).length) &&
          this.#pending(view, epoch).some(
            (change) =>
              change.method === "deleteCollection" ||
              (change.ref.kind === "CollectionModel" && change.ref.id === r.id),
          )
        ) {
          // Reuse read's ordered simulation, including rejected column edits,
          // added fields, and reference fields removed with another collection.
          const detail = await this.read(view, r, "read", { collectionEdit: settings });
          check.effectiveCollection = { ...obj(detail.value), id: detail.modelId };
        }
      }
      if (
        r.kind === "CollectionModel" &&
        (method === "updateField" || method === "deleteField") &&
        this.#pending(view, epoch).some(
          (x) =>
            x.method === "deleteCollection" ||
            (x.ref.kind === "CollectionModel" && x.ref.id === r.id),
        )
      ) {
        // A pending same-slug replacement can shadow a still-saved field.
        // Select the branch's field now. Dispatch rechecks its permanent ID.
        const field = obj((await this.read(view, r, "getField", { slug: input.slug })).value);
        if (
          method === "updateField" &&
          obj(input.patch).validation !== undefined &&
          this.#pending(view, epoch).some(
            (change) =>
              change.bindsReference && change.ref.id === r.id && change.targetId === field.id,
          )
        )
          throw new ActionApplyError(
            "Wait for EmDash to bind this reference before editing its validation.",
          );
        check.selectedField = field;
      }
      requiresReview = await checkEdit(this.api, r, method, input, check);
      if (
        r.kind === "Menu" &&
        changesAllMenuItems(method) &&
        (!preview.menuBaseline ||
          args.expectedItemsVersion !==
            (await menuVersion(this.api, preview.targetId, preview.menuBaseline)))
      )
        throw new ActionApplyError(
          "Read the destination menu again and pass its current itemsVersion as expectedItemsVersion.",
        );
    } else if (r.kind === "Discussion") {
      checkAttachments(method, input);
    } else if (method === "update" && r.kind === "Entry") {
      // Until the prerequisite resolves we cannot compare retained block keys.
      const changes = obj(input.changes);
      if (!temporary(r.collection) && changes.fields)
        await contentTransport(
          this.api,
          changes,
          "content_update",
          await entryModel(this.api, r, true),
        );
      requiresReview =
        !!changes.allowLiveChanges || Object.values(obj(changes.fields ?? {})).some(Array.isArray);
    }
    if (method === "unschedule" && !preview.cancelScheduledAt)
      throw new ActionApplyError("Wait for the schedule to be saved before cancelling it.");
    if (preview.previousTaxonomyCollections !== undefined)
      await authorize(view.queue, {
        title: "Review EmDash taxonomy links",
        description: "Show visible collection links and which ones this change removes.",
        subresources: requirements(this.grant.origin, [["taxonomies"]]),
        containsRestrictedData: false,
      });
    if (preview.previousColumns !== undefined)
      await authorize(view.queue, {
        title: "Review EmDash collection columns",
        description: "Compare the current columns with the replacement list.",
        subresources: requirements(this.grant.origin, [
          ["model", str(r.id), str(preview.targetId)],
        ]),
        containsRestrictedData: false,
      });
    if (preview.previousBylineSlug && preview.previousBylineSlug !== obj(input.patch).slug)
      await authorize(view.queue, {
        title: "Review EmDash byline URL",
        description: "Show the saved slug before replacing a public author URL.",
        subresources: requirements(this.grant.origin, [["bylines"]]),
        containsRestrictedData: false,
      });
    if (preview.previousTerm)
      await authorize(view.queue, {
        title: "Review EmDash term URL",
        description: "Show the saved slug and locale before replacing a term URL.",
        subresources: requirements(this.grant.origin, [["term-list", str(r.id)]]),
        containsRestrictedData: false,
      });
    if (preview.targetFingerprint)
      await authorize(view.queue, {
        title: "Review EmDash block activation",
        description: "Show the fingerprint of the version selected for activation.",
        subresources: requirements(this.grant.origin, [
          ["block", str(r.id), str(preview.targetId)],
        ]),
        containsRestrictedData: false,
      });
    if (preview.restoreScheduledAt || preview.cancelScheduledAt)
      await authorize(view.queue, {
        title: "Review scheduled EmDash publication",
        description: "Show the saved publication time of this entry.",
        subresources: requirements(this.grant.origin, [["draft", str(r.collection), str(r.id)]]),
        containsRestrictedData: false,
      });
    const change: Change = {
      ...preview,
      verifiedPlanDigest,
      ref: r,
      method,
      args: input,
      key,
      epoch,
      auto: verdict(r, method, input, requiresReview),
      createdAt: new Date().toISOString(),
    };
    if (r.kind === "TrashedEntry") {
      change.trashPage = this.storage.kv.get<TrashPage>(trashPageKey(r.collection, r.id));
      if (method === "deletePermanently") {
        if (temporary(r.id) || temporary(r.collection))
          throw new ActionApplyError(
            "Wait for the entry to appear in listTrash() before deleting it permanently.",
          );
        await requireTrashVersion(this.api, r, input.expectedDeletedAt, change.trashPage);
      }
    }
    if (method === "acquireLock" || method === "releaseLock") {
      // One editor per binding, connection and chat. A later turn can release
      // its own lease without sending Workshop branch IDs to the site.
      let seed = this.storage.kv.get<string>("leaseSeed");
      if (!seed) {
        seed = crypto.randomUUID();
        this.storage.kv.put("leaseSeed", seed);
      }
      change.lease = await digest([seed, epoch, view.branch]);
    }
    if (method === "resumeAfterReview") {
      const review = this.storage.kv.get<Data>(reviewKey(r));
      if (!review || review.epoch !== epoch) throw new Error("No review on this account.");
      if (r.kind === "Import" && (await this.#changedImport(r, review, epoch)))
        throw new ActionApplyError(
          "The import review is no longer current. Read status() and plan() before requesting approval again.",
        );
      change.review = review;
    }
    if (raw !== undefined) {
      if (
        method === "createImport" &&
        raw instanceof Uint8Array &&
        raw.byteLength > maxManifestBytes
      )
        throw new ActionApplyError("EmDash manifests are limited to 8 MiB.");
      this.#files.pruneUnreferenced(
        new Set(
          this.#journal
            .listUnsettled()
            .flatMap(({ action: { payload } }) => (payload.file ? [payload.file.handle] : [])),
        ),
        Date.now() - 3600000,
      );
      if (raw instanceof ReadableStream) change.file = await this.#files.captureStream(raw);
      else if (raw instanceof Uint8Array) change.file = await this.#files.capture(raw);
      else throw new Error("Expected EmDash file bytes.");
    }
    try {
      if (file && file.size !== change.file?.size)
        throw new ActionApplyError("The declared size differs from the supplied file.");
      if (r.kind === "Asset" && method === "replaceImage") {
        if (!change.file) throw new ActionApplyError("Supply replacement image bytes.");
        requireReplacementBytes(input, await this.#files.read(change.file));
        await authorize(view.queue, {
          title: "Review EmDash image replacement",
          description: "Show the saved size, dimensions and crop before overwriting the image.",
          subresources: requirements(this.grant.origin, [["library"]]),
          containsRestrictedData: false,
        });
      }
      if ((await this.#writeEpoch(r.kind, method)) !== epoch)
        throw new ActionApplyError("EmDash reconnected. Review this change again.");
      if (this.grant.ref.kind === "Site" || this.grant.ref.kind === "Collection")
        this.#checkExpiredSchedules(view);
      if (r.kind === "Bylines") {
        const source = method === "create" ? obj(input.input).translationOf : undefined;
        if (source) {
          const pending = this.#pendingAndSubmitting(view)
            .filter((prior) => prior.epoch === epoch && prior.ref.kind === "Bylines")
            .map((prior) => ({
              ...prior,
              args: this.#arguments(prior.ref, prior.method, prior.args, epoch),
            }));
          if (unavailableBylines(pending).has(str(this.#resolve(source, epoch, false))))
            throw new ActionApplyError(
              "The translation source is pending deletion. Choose another byline.",
            );
        }
        this.#submitting.set(change, view.branch);
      } else if (r.kind === "Users" && method.endsWith("Domain")) {
        this.#checkPendingDomain(view, epoch, input.domain);
        this.#submitting.set(change, view.branch);
      } else if (r.kind === "Asset") {
        if (method === "replaceImage") this.#checkPendingImage(view, r, epoch);
        this.#submitting.set(change, view.branch);
      } else if (r.kind === "BlockType") {
        // A preceding patch can introduce metadata without changing the fingerprint.
        if (this.#checkPendingBlock(view, r, epoch, change)) change.auto = false;
        this.#submitting.set(change, view.branch);
      } else if (
        r.kind === "Layout" &&
        method === "createMenu" &&
        obj(input.input).translationOf !== undefined
      ) {
        // Resolve a provisional source again after the inventory check. A
        // deletion can be in flight before Workshop reports it as pending.
        const source = obj(this.#arguments(r, method, input, epoch).input).translationOf;
        if (
          this.#pendingAndSubmitting(view).some(
            (prior) =>
              prior.epoch === epoch &&
              prior.ref.kind === "Menu" &&
              prior.method === "delete" &&
              this.#targetId(prior, epoch) === source,
          )
        )
          throw new ActionApplyError(
            "The translation source has a pending menu deletion. Wait for the decision before copying it.",
          );
      } else if (r.kind === "Menu") {
        this.#checkPendingMenu(view, change);
        if (method !== "rename") this.#submitting.set(change, view.branch);
      } else if (r.kind === "WidgetArea") {
        const area = this.#ref(r, epoch);
        for (const prior of this.#pendingAndSubmitting(view)) {
          if (
            prior.epoch !== epoch ||
            prior.ref.kind !== "WidgetArea" ||
            (prior.method !== "delete" && method !== "delete")
          )
            continue;
          if (
            this.#ref(prior.ref, epoch).id === area.id &&
            this.#targetId(prior, epoch) === this.#targetId(change, epoch)
          )
            throw new ActionApplyError(
              "Wait for the pending widget area decision and read the saved area again.",
            );
        }
        this.#submitting.set(change, view.branch);
      } else if (r.kind === "Section") {
        this.#checkSectionRename(view, change);
        this.#submitting.set(change, view.branch);
      } else if (["Entry", "Discussion", "Thread", "TrashedEntry"].includes(r.kind)) {
        this.#checkPendingEntry(view, r, epoch, input.revision ?? preview.restoreBaseline, method);
        if (r.kind === "Discussion" && method === "updateAnchors")
          this.#checkPendingAnchors(view, change);
        this.#submitting.set(change, view.branch);
      }
      if (method === "schedule") requireFutureSchedule(input.at);
      // Authorization commits an observation immediately. Only record the
      // private rule once the approval is ready to disclose its snapshot.
      if (domainObservation) await authorize(view.queue, domainObservation);
      if (userObservation) await authorize(view.queue, userObservation);
      await view.handle.submit(definitionName(r.kind, method, change.auto), change, {
        fence: { generation: epoch },
      });
    } catch (error) {
      // An unanswered holdsAction leaves an unconfirmed record. Keep its bytes
      // until recovery confirms the action or calls the definition's reject hook.
      if (
        change.file &&
        !this.#journal.listUnsettled().some(({ action }) => action.payload.key === key)
      )
        this.#files.delete(change.file);
      throw error;
    } finally {
      this.#submitting.delete(change);
    }
    return method === "trash" || method === "restore" ? str(r.id) : key;
  }
  async #execute(x: Change) {
    let dispatched = false;
    let releaseFile = false;
    const check: EditCheck = { assignmentGroup: x.assignmentGroup };
    try {
      if (x.method === "schedule") requireFutureSchedule(x.args.at);
      if (x.epoch !== (await this.#writeEpoch(x.ref.kind, x.method)))
        throw new Error("EmDash reconnected. Review this change again.");
      // Check the original handle before resolving old queued actions to a slug.
      const issue = schemaEditIssue(x.ref, x.method, x.args);
      if (issue) throw new ActionApplyError(issue);
      requireSavedAsset(x.ref, x.method, x.args);
      const resume = x.method === "resumeAfterReview";
      const change = this.#resolvedChange(x, true);
      const { ref, args } = change;
      if (resume && (!x.review || !this.#sameReview(ref, x.review)))
        throw new ActionApplyError("This approval request has changed. Read status() again.");
      const api = this.api.forAction(x.epoch, () => {
        dispatched = true;
      });
      check.threadPages = this.#threadPages(ref, x.epoch);
      if (ref.kind === "Byline" || ref.kind === "Bylines")
        await checkBylineFields(api, ref, x.method, args);
      const requiresReview = await checkEdit(api, ref, x.method, args, check);
      if (x.auto && !verdict(ref, x.method, args, requiresReview))
        throw new ActionApplyError("This change now requires manual review. Submit it again.");
      const bytes = x.file ? await this.#files.read(x.file) : undefined;
      if (x.epoch !== (await this.api.epoch())) throw new Error("EmDash account changed.");
      const d = await sendChange(api, this.grant, change, bytes, check);
      releaseFile = true;
      if (x.method === "call") {
        this.#savePluginResult(x, { ...d, state: "complete" });
        return;
      }
      const answer: Answer = { epoch: x.epoch };
      answer.id = resume && ref.kind === "Export" ? str(record(d).id) : keyFor(x.method, d, args);
      if (["createMenu", "createSection", "createWidgetArea"].includes(x.method)) {
        const id = record(d).id;
        if (typeof id === "string" && id) {
          answer.rowId = id;
          answer.targetId = id;
        }
      }
      if (x.ref.kind === "Taxonomies" && x.method === "create") {
        const taxonomy = record(d);
        answer.targetId = taxonomyGroup(taxonomy);
        if (typeof taxonomy.id === "string" && taxonomy.id) {
          answer.rowId = taxonomy.id;
          const requested = obj(args.input).locale;
          if (typeof taxonomy.locale === "string" && taxonomy.locale)
            answer.taxonomyLocale = {
              requested: typeof requested === "string" ? requested : undefined,
              saved: taxonomy.locale,
            };
        }
      }
      if (x.method === "createMenu") {
        const locale = record(d).locale;
        if (typeof locale === "string" && locale) answer.menuLocale = locale;
      }
      if (createsEntry(x)) answer.revision = typeof d._rev === "string" && d._rev ? d._rev : null;
      this.storage.transactionSync(() => {
        if (
          (ref.kind === "Export" || ref.kind === "Import") &&
          (x.method === "advance" || x.method === "analyze")
        ) {
          if (ref.kind === "Import" && x.method === "analyze") {
            const key = oversizedPlanKey(ref, x.epoch);
            if (check.oversizedPlanDigest) this.storage.kv.put(key, check.oversizedPlanDigest);
            else this.storage.kv.delete(key);
          }
          const operation = record(d);
          const delay = d.nextRequestInMs ?? operation.nextRequestInMs;
          const key = retryKey(ref, x.epoch);
          if (typeof delay === "number" && Number.isFinite(delay) && delay > 0)
            this.storage.kv.put(key, Date.now() + delay);
          else this.storage.kv.delete(key);
        }
        if (ref.kind === "Import" && (x.method === "execute" || resume || x.method === "advance")) {
          // Keep precisely what the user approved, even if the provider
          // returned a different plan after acquiring the execution lease.
          const approved = resume ? obj(x.review?.params) : args;
          this.storage.kv.put(importPlanKey(ref), {
            epoch: x.epoch,
            ...pick(approved, "packageDigest planDigest"),
          });
        }
        if (resume && x.review && this.#sameReview(ref, x.review))
          this.storage.kv.delete(reviewKey(ref));
        if (answer.id || answer.revision)
          this.storage.kv.put("answer:" + (resume ? str(ref.id) : x.key), answer);
      });
    } catch (e) {
      if (
        dispatched &&
        e instanceof ProviderError &&
        e.code === "TRANSFER_APPROVAL_REQUIRED" &&
        e.details?.approvalId &&
        ["startExport", "execute"].includes(x.method)
      ) {
        const isExport = x.method === "startExport";
        const target: Ref = isExport ? { kind: "Export", id: x.key } : this.#ref(x.ref, x.epoch);
        this.storage.kv.put(reviewKey(target), {
          epoch: x.epoch,
          state: "awaitingReview",
          verifiedPlanDigest: isExport ? undefined : x.args.planDigest,
          adminUrl: this.api.origin + "/_emdash/admin/settings/transfer",
          expiresAt: e.details.expiresAt,
          params: {
            ...(isExport ? obj(x.args.options ?? {}) : { ...x.args, operationId: target.id }),
            approvalId: e.details.approvalId,
          },
        });
        return;
      }
      if (
        x.ref.kind === "Asset" &&
        e instanceof ProviderError &&
        e.status === 404 &&
        e.code === "NOT_FOUND" &&
        (!dispatched || x.method === "replaceImage")
      ) {
        releaseFile = true;
        throw new ActionApplyError("The saved asset no longer exists. Select another asset.");
      }
      if (e instanceof ProviderError) {
        // Status, plan and missing-file reads also check the transfer role.
        // These denials settle the action even when it still owns a file.
        const refusal = transferAccessRefusal(x.ref.kind, x.method, e);
        if (refusal) {
          releaseFile = true;
          throw new ActionApplyError(refusal);
        }
      }
      // These REST routes and built-in MCP tools check for configured
      // storage before touching the operation. A later storage error is
      // ambiguous. The plan read before execute can fail this check too.
      if (e instanceof ProviderError && e.status === 503 && e.code === "STORAGE_NOT_CONFIGURED") {
        if (x.ref.kind === "Transfers" && x.method === "createImport")
          throw new ActionApplyError(
            "EmDash did not create the import. Configure destination storage before trying again.",
          );
        if (
          x.ref.kind === "Import" &&
          ["uploadFile", "analyze", "execute", "resumeAfterReview", "advance"].includes(x.method)
        )
          throw new ActionApplyError(
            "EmDash did not run this import step. Restore destination storage before trying again.",
          );
        if (x.ref.kind === "Export" && x.method === "advance")
          throw new ActionApplyError(
            "EmDash did not advance the export. Restore source storage before trying again.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "Transfers" &&
        x.method === "createImport" &&
        e instanceof ProviderError
      ) {
        // EmDash parses the manifest and inspects the destination before
        // allocating an operation. Storage failures after that can leave one.
        if (e.status === 409 && e.code === "TRANSFER_TARGET_NOT_EMPTY")
          throw new ActionApplyError(
            "EmDash did not create the import. Use an empty destination site.",
          );
        if ((e.status === 400 || e.status === 422) && e.code === "TRANSFER_MANIFEST_INVALID")
          throw new ActionApplyError(
            "EmDash could not read the manifest. Submit the original manifest.json bytes from the export.",
          );
        if (
          e.status === 422 &&
          (e.code === "TRANSFER_UNSUPPORTED_FORMAT" || e.code === "TRANSFER_UNSUPPORTED_FEATURE")
        )
          throw new ActionApplyError(
            "This EmDash site does not support the export format or its required features. Check capabilities() before importing.",
          );
        if (e.status === 413 && e.code === "TRANSFER_LIMIT_EXCEEDED")
          throw new ActionApplyError(
            "The manifest exceeds the destination’s size limit. Check capabilities() before importing.",
          );
      }
      // A pending decision and an expired approval have the same code.
      // EmDash did not start the transfer. Preserve the request for a later decision.
      if (
        dispatched &&
        (x.ref.kind === "Import" || x.ref.kind === "Export") &&
        x.method === "resumeAfterReview" &&
        e instanceof ProviderError &&
        e.status === 403 &&
        e.code === "TRANSFER_APPROVAL_INVALID"
      )
        throw new ActionApplyError(
          "EmDash refused this approval and did not start the transfer. Check the decision in EmDash. Wait for approval if pending, or request a fresh review if denied or expired.",
        );
      if (
        x.ref.kind === "Import" &&
        (x.method === "execute" || x.method === "resumeAfterReview") &&
        e instanceof ProviderError
      ) {
        const reason = staleImportReason(e, dispatched);
        if (reason) {
          if (x.method === "resumeAfterReview" && x.review) {
            const target = this.#ref(x.ref, x.epoch);
            if (this.#sameReview(target, x.review)) this.storage.kv.delete(reviewKey(target));
          }
          throw new ActionApplyError(reason);
        }
        // A busy operation refused the start without invalidating the plan.
        if (dispatched && e.status === 409 && e.code === "TRANSFER_LEASE_ACTIVE")
          throw new ActionApplyError(
            "The import is busy. Check status() and wait for the current step before requesting another start.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "Import" &&
        x.method === "analyze" &&
        e instanceof ProviderError
      ) {
        if (e.status === 422 && e.code === "TRANSFER_FILE_MISSING")
          throw new ActionApplyError("Check missingFiles() and finish uploading before analysis.");
        if (e.status === 422 && e.code === "TRANSFER_DECISIONS_INVALID")
          throw new ActionApplyError(
            "EmDash refused these choices. Read plan() again and verify the source principals and destination users.",
          );
        if (
          e.status === 409 &&
          (e.code === "TRANSFER_INVALID_STATE" || e.code === "TRANSFER_LEASE_ACTIVE")
        )
          throw new ActionApplyError(
            "EmDash could not apply this analysis step. Check status() and wait for any active step before resubmitting. Choices require a planned import before execution.",
          );
      }
      if (x.ref.kind === "Import" && x.method === "uploadFile" && e instanceof ProviderError) {
        // The missing-files lookup precedes transfer. After the PUT starts
        // EmDash can also lose the operation while verifying stored bytes.
        if (!dispatched && e.status === 404 && e.code === "TRANSFER_OPERATION_NOT_FOUND") {
          releaseFile = true;
          throw new ActionApplyError(
            "This import no longer exists. Select an existing import and check missingFiles() before uploading.",
          );
        }
        if (
          dispatched &&
          (e.status === 400 || e.status === 422) &&
          (e.code === "TRANSFER_FILE_NOT_DECLARED" || e.code === "TRANSFER_PATH_INVALID")
        )
          throw new ActionApplyError(
            "EmDash refused this import file. Check the path against the import manifest.",
          );
        if (dispatched && e.status === 413 && e.code === "TRANSFER_LIMIT_EXCEEDED") {
          // Index chunks within the 4 MiB byte limit can also hit the
          // line-count limit when EmDash parses them *after* staging.
          if (str(x.args.path).startsWith("index/") && x.file && x.file.size <= 4 * 1024 * 1024)
            throw new ActionOutcomeUnknownError(
              "The index may have been staged before EmDash detected a package limit. Check import status and rebuild the package with smaller index chunks.",
            );
          throw new ActionApplyError(
            "This file exceeds the destination’s upload limit. Raise the destination limit or stage a smaller package.",
          );
        }
        // The same mismatch can be detected on either side of the storage
        // write. A concurrent upload can leave a verified row with different bytes.
        if (
          dispatched &&
          (e.code === "TRANSFER_FILE_SIZE_MISMATCH" || e.code === "TRANSFER_FILE_DIGEST_MISMATCH")
        )
          throw new ActionOutcomeUnknownError(
            "EmDash reported a size or SHA-256 mismatch after upload. The staged file may have changed. If status() still shows uploading, verify the original bytes against the manifest and index. Ask the user to reject the failed Workshop action, then resubmit them for the same path even if missingFiles() omits it.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "Asset" &&
        x.method === "replaceImage" &&
        e instanceof ProviderError
      ) {
        // EmDash checks these conditions before uploading any bytes. A
        // later failure updating the metadata can still mean the file changed.
        if (e.status === 403 && e.code === "FORBIDDEN")
          throw new ActionApplyError(
            "EmDash refused the replacement. Check image ownership and media edit permissions.",
          );
        if (e.status === 400 && e.code === "INVALID_TYPE")
          throw new ActionApplyError(
            "EmDash refused the replacement. Use the same MIME type as the saved JPEG, PNG or WebP image.",
          );
        if (e.status === 400 && e.code === "INVALID_STATE")
          throw new ActionApplyError("Wait for the image to be ready before replacing it.");
        if (e.status === 400 && e.code === "VALIDATION_ERROR")
          throw new ActionApplyError("Check the replacement image size and pixel dimensions.");
        if (e.status === 413 && e.code === "PAYLOAD_TOO_LARGE")
          throw new ActionApplyError("Choose a smaller image within the site's upload limit.");
      }
      if (dispatched && x.ref.kind === "Redirects" && e instanceof ProviderError) {
        if (x.method === "create" || x.method === "update") {
          if (e.status === 409 && e.code === "CONFLICT")
            throw new ActionApplyError(
              "That redirect source is already in use. Choose another source.",
            );
          if (e.status === 400 && e.code === "VALIDATION_ERROR")
            throw new ActionApplyError(
              "EmDash refused the redirect. Check the paths, pattern and possible redirect loops.",
            );
        }
        if (
          (x.method === "update" || x.method === "delete") &&
          e.status === 404 &&
          e.code === "NOT_FOUND"
        )
          throw new ActionApplyError("The redirect no longer exists. Read the rules again.");
      }
      const move = x.ref.kind === "MediaLibrary" && x.method === "move";
      const metadata = x.ref.kind === "Asset" && x.method === "update";
      if (
        dispatched &&
        e instanceof ProviderError &&
        (move || metadata || (x.ref.kind === "Asset" && x.method === "delete"))
      ) {
        // The PUT and DELETE routes check ownership before mutating the asset.
        if (e.status === 403 && (e.code === "FORBIDDEN" || e.code === "INSUFFICIENT_SCOPE"))
          throw new ActionApplyError(
            "EmDash refused the media change. Check this account's media:write scope and permission to " +
              (x.method === "delete" ? "delete" : "edit") +
              " this asset.",
          );
        if ((move || metadata) && e.status === 404 && e.code === "NOT_FOUND")
          throw new ActionApplyError(
            move
              ? "EmDash could not find the asset or destination folder. Select the asset and folder again."
              : "EmDash could not find the asset. Select the asset again.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "MediaFolder" &&
        (x.method === "rename" || x.method === "delete") &&
        e instanceof ProviderError &&
        e.status === 404 &&
        e.code === "NOT_FOUND"
      )
        throw new ActionApplyError(
          "The media folder no longer exists. Read the folder list again.",
        );
      if (
        dispatched &&
        ((x.ref.kind === "MediaLibrary" && x.method === "createFolder") ||
          (x.ref.kind === "MediaFolder" && x.method === "rename")) &&
        e instanceof ProviderError &&
        e.status === 409 &&
        e.code === "CONFLICT"
      )
        throw new ActionApplyError(
          "A media folder already has that name. Choose a different folder name.",
        );
      if (
        dispatched &&
        e instanceof ProviderError &&
        e.status === 409 &&
        e.code === "CONFLICT" &&
        ((x.ref.kind === "Layout" && x.method === "createSection") ||
          (x.ref.kind === "Section" &&
            x.method === "update" &&
            obj(x.args.patch).slug !== undefined &&
            obj(x.args.patch).slug !== this.#ref(x.ref, x.epoch).id))
      )
        throw new ActionApplyError("That section slug is already in use. Choose another slug.");
      if (
        dispatched &&
        x.ref.kind === "BlockType" &&
        x.method === "update" &&
        e instanceof ProviderError &&
        e.status === 409 &&
        e.code === "BLOCK_TYPE_BREAKING_CHANGE"
      )
        throw new ActionApplyError(
          "EmDash refused incompatible block fields. Use breaking: true to create an inactive version for review.",
        );
      if (
        dispatched &&
        ((x.ref.kind === "Bylines" && x.method === "create") ||
          (x.ref.kind === "Byline" && x.method === "update")) &&
        e instanceof ProviderError &&
        e.status === 400 &&
        e.code === "VALIDATION_ERROR"
      )
        throw new ActionApplyError(
          "EmDash rejected the byline. Check the current field definitions and values before submitting again.",
        );
      if (
        dispatched &&
        x.ref.kind === "Bylines" &&
        x.method === "create" &&
        e instanceof ProviderError &&
        e.status === 409 &&
        e.code === "CONFLICT"
      )
        throw new ActionApplyError(
          "EmDash refused a duplicate byline. Check the slug, locale and linked user before submitting again.",
        );
      if (
        dispatched &&
        x.ref.kind === "Bylines" &&
        x.method === "create" &&
        obj(x.args.input).translationOf &&
        e instanceof ProviderError &&
        e.status === 404 &&
        e.code === "NOT_FOUND"
      )
        throw new ActionApplyError(
          "The translation source no longer exists. Choose another byline.",
        );
      if (
        dispatched &&
        x.ref.kind === "Maintenance" &&
        x.method === "rebuildSearch" &&
        e instanceof ProviderError
      ) {
        // These checks run before EmDash drops the live index. A later
        // failure, including an error reading the new stats, is ambiguous.
        if (
          e.status === 400 &&
          (e.code === "SEARCH_NOT_ENABLED" || e.code === "NO_SEARCHABLE_FIELDS")
        )
          throw new ActionApplyError(
            "EmDash did not start the rebuild. Check the collection’s search configuration and enable at least one searchable field.",
          );
        if (e.status === 400 && e.code === "VALIDATION_ERROR")
          throw new ActionApplyError(
            "EmDash did not start the rebuild. Check the collection slug.",
          );
        if (e.status === 503 && e.code === "SEARCH_UNAVAILABLE")
          throw new ActionApplyError(
            "EmDash did not start the rebuild. Built-in search is unavailable on this database.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "Maintenance" &&
        x.method === "retryCollectionDeletion" &&
        e instanceof ProviderError
      ) {
        // Only the deletion retry is a single conditional change. Retrying
        // media work can invalidate coverage before reporting a conflict.
        if (e.status === 409 && e.code === "WORK_LEASE_ACTIVE")
          throw new ActionApplyError(
            "The collection deletion is still leased. Read the job state again after the lease expires before retrying.",
          );
        if (
          (e.status === 409 && e.code === "WORK_CHANGED") ||
          (e.status === 404 && e.code === "NOT_FOUND")
        )
          throw new ActionApplyError(
            "The collection deletion changed or is no longer available. Read the job state again before retrying.",
          );
      }
      if (
        e instanceof ProviderError &&
        e.status === 403 &&
        (e.code === "INSUFFICIENT_SCOPE" || e.code === "FORBIDDEN") &&
        ((x.ref.kind === "Schema" && x.method === "reorderCollections") ||
          x.ref.kind === "CollectionModel")
      )
        throw new ActionApplyError(
          dispatched
            ? "EmDash refused the schema change. Use an administrator connection with schema:write access."
            : "EmDash refused the schema check. Use an administrator connection with schema:read access.",
        );
      if (
        dispatched &&
        e instanceof ProviderError &&
        ((x.ref.kind === "Schema" && x.method === "reorderCollections") ||
          (x.ref.kind === "CollectionModel" && x.method === "reorderFields"))
      ) {
        // Both routes validate the entire array and look up the collection
        // before changing any positions. Later failures may be partial.
        const catalog = x.method === "reorderCollections";
        if (
          (e.status === 404 && e.code === "COLLECTION_NOT_FOUND") ||
          (e.status === 400 &&
            (e.code === "VALIDATION_ERROR" || (catalog && e.code === "DUPLICATE_SLUG")))
        )
          throw new ActionApplyError(
            catalog
              ? "EmDash rejected the collection order. Reread listCollections() and submit an order with each current slug at most once."
              : "EmDash rejected the field order. Reopen the saved collection, reread listFields() and submit a corrected order.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "CollectionModel" &&
        x.method === "update" &&
        e instanceof ProviderError
      ) {
        // The registry validates both pointers before writing any settings.
        if (e.status === 400 && e.code === "INVALID_TITLE_FIELD")
          throw new ActionApplyError(
            "EmDash rejected titleField. Reread the schema and choose a string, text or slug field.",
          );
        if (e.status === 400 && e.code === "INVALID_DATE_FIELD")
          throw new ActionApplyError(
            "EmDash rejected dateField. Reread the schema and choose a datetime field or publishedAt, createdAt or updatedAt.",
          );
        if (e.status === 404 && e.code === "COLLECTION_NOT_FOUND")
          throw new ActionApplyError(
            "EmDash could not find the collection. Reread the schema before editing its settings.",
          );
        if (e.status === 400 && e.code === "VALIDATION_ERROR")
          throw new ActionApplyError(
            "EmDash rejected the collection settings. Reread the schema and check the supplied values.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "TrashedEntry" &&
        x.method === "restore" &&
        e instanceof ProviderError &&
        e.status === 409 &&
        e.code === "CONFLICT"
      )
        throw new ActionApplyError(
          "EmDash refused the restore. Reread Trash and check for an active translation in this locale.",
        );
      // The Trash preflight requires draft access. The mutation routes
      // separately check scope and role before writing anything.
      if (
        x.ref.kind === "TrashedEntry" &&
        e instanceof ProviderError &&
        e.status === 403 &&
        (e.code === "FORBIDDEN" || e.code === "INSUFFICIENT_SCOPE")
      ) {
        if (!dispatched)
          throw new ActionApplyError(
            "EmDash refused the Trash lookup. Check the connection's content:read scope and draft access before reviewing the entry again.",
          );
        if (x.method === "deletePermanently")
          throw new ActionApplyError(
            "EmDash refused permanent deletion. Use an administrator account with content:write access and review the Trash entry again.",
          );
        if (x.method === "restore")
          throw new ActionApplyError(
            "EmDash refused the restore. Check content:write access and permission to edit this entry.",
          );
      }
      if (dispatched && x.method === "createCollection")
        throw new ActionOutcomeUnknownError(
          "EmDash may have finished a pending deletion at this slug even if creation failed. Check the collection and its deletion jobs before retrying.",
        );
      // EmDash checks for content both before and after removing relations.
      // Even COLLECTION_HAS_CONTENT can mean a partial deletion.
      if (dispatched && x.method === "deleteCollection")
        throw new ActionOutcomeUnknownError(
          "EmDash may have removed relations and linked fields even if the collection remains. Check the collection and its relations in EmDash before trying again.",
        );
      const taxonomyEdit =
        (x.ref.kind === "Taxonomies" && x.method === "create") ||
        (x.ref.kind === "Taxonomy" && x.method === "update");
      const assignmentEdit = x.ref.kind === "Entry" && x.method === "setTerms";
      if (
        (taxonomyEdit || assignmentEdit || x.ref.kind === "Users") &&
        e instanceof ProviderError &&
        e.status === 401 &&
        e.code === "INVALID_TOKEN"
      ) {
        // Authentication precedes each of these routes. A rotated access token
        // permits retry, while a different grant requires a new action.
        if (e.credentialChange === "replaced")
          throw new ActionApplyError(
            "The EmDash connection was replaced. Reopen the resource and submit the change again.",
          );
        if (e.credentialChange === "superseded")
          throw new Error("The EmDash credential is being renewed. Retry this change.", {
            cause: e,
          });
        throw new ActionApplyError(
          "EmDash rejected the credential before making the change. Reconnect and submit the change again.",
        );
      }
      if (
        x.ref.kind === "Users" &&
        (dispatched || (e instanceof ProviderError && e.status === 403))
      ) {
        const refusal = e instanceof ProviderError && userRefusal(x.method, e);
        if (refusal) throw new ActionApplyError(refusal);
        // Disabling and revoking OAuth grants are separate writes.
        if (dispatched && x.method === "setEnabled" && x.args.enabled === false)
          throw new ActionOutcomeUnknownError(
            "The account may be disabled while some OAuth grants remain active. Check both the user and their integrations in EmDash before continuing.",
          );
      }
      if (assignmentEdit && e instanceof ProviderError) {
        if (e.status === 403 && (e.code === "FORBIDDEN" || e.code === "INSUFFICIENT_SCOPE"))
          throw new ActionApplyError(
            "EmDash refused the term change. Check content:read, content:write and permission to edit this entry.",
          );
        // EmDash validates the entry and all supplied term IDs before
        // writing. A generic CONFLICT, unlike LIST_CONFLICT, can occur
        // after the write if the caller lost draft-only edit access.
        if (
          dispatched &&
          e.status === 404 &&
          (e.code === "NOT_FOUND" || e.code === "COLLECTION_NOT_FOUND")
        )
          throw new ActionApplyError(
            "EmDash could not find the entry or a selected term. Reread the available terms and the entry's assignments before resubmitting.",
          );
        if (dispatched && e.status === 400 && e.code === "VALIDATION_ERROR")
          throw new ActionApplyError(
            "EmDash rejected the term selection. Check that each term belongs to this taxonomy and resubmit.",
          );
      }
      if (taxonomyEdit && e instanceof ProviderError) {
        if (!dispatched) throw e;
        if (e.status === 400 && e.code === "VALIDATION_ERROR")
          throw new ActionApplyError(
            "EmDash rejected the taxonomy definition. Refresh the collection selection and check the labels and shared settings.",
          );
        // Only creation can conflict with an existing locale. An update
        // error after the transaction can still mean the write succeeded.
        if (x.method === "create" && e.status === 409 && e.code === "CONFLICT")
          throw new ActionApplyError(
            "EmDash already has this taxonomy locale. Read the saved translations and choose the existing definition.",
          );
        if (e.status === 404 && e.code === "NOT_FOUND")
          throw new ActionApplyError(
            "EmDash could not find the taxonomy definition or translation source. Read the family again.",
          );
        if (e.status === 403 && (e.code === "FORBIDDEN" || e.code === "INSUFFICIENT_SCOPE"))
          throw new ActionApplyError(
            "EmDash refused the taxonomy edit. Check taxonomies:manage access before submitting it again.",
          );
      }
      if (
        dispatched &&
        x.ref.kind === "Taxonomy" &&
        ["updateTerm", "createTerm"].includes(x.method) &&
        e instanceof ProviderError &&
        e.status === 409 &&
        e.code === "CONFLICT"
      )
        throw new ActionApplyError(
          "EmDash declined the conflicting term. Check the slug and locale before resubmitting.",
        );
      if (x.ref.kind === "Entry" && e instanceof ProviderError) {
        const conditional = [
          "update",
          "publish",
          "unpublish",
          "schedule",
          "discardDraft",
          "restoreRevision",
        ].includes(x.method);
        if (
          (conditional || ["unschedule", "trash"].includes(x.method)) &&
          e.code === "ENTRY_LOCKED"
        )
          throw new ActionApplyError(
            "EmDash refused the change because another editor holds the lock. Check lockStatus() before resubmitting.",
          );
        if (
          dispatched &&
          x.method === "schedule" &&
          e.status === 400 &&
          e.code === "VALIDATION_ERROR"
        )
          throw new ActionApplyError(
            "EmDash declined the schedule. Check that scheduling is enabled and the entry has a slug, then choose a new time in the future.",
          );
        if (
          dispatched &&
          x.method === "publish" &&
          e.status === 409 &&
          e.code === "CONFLICT" &&
          check.publishesLinks !== false
        )
          // On D1, promoting references precedes the final revision check
          // and is not rolled back with a failed publication.
          throw new ActionOutcomeUnknownError(
            "Publication conflicted with another edit. Live links may already have changed. Check the live reference selection and reread the entry before resubmitting.",
          );
        if (conditional && e.status === 409 && e.code === "CONFLICT")
          throw new ActionApplyError(
            "EmDash rejected the stale revision. Read the entry again and reconcile your changes before resubmitting.",
          );
      }
      if ((x.ref.kind === "Discussion" || x.ref.kind === "Thread") && e instanceof ProviderError) {
        if (
          !dispatched &&
          e.status === 404 &&
          (e.code === "NOT_FOUND" || e.code === "COLLECTION_NOT_FOUND")
        )
          throw new ActionApplyError(
            "EmDash could not find the discussion entry. Check whether it was trashed or removed.",
          );
        if (dispatched && e.status === 403 && e.code === "INSUFFICIENT_SCOPE")
          throw new ActionApplyError(
            "EmDash refused the discussion change. Check the connection's content:write scope before resubmitting.",
          );
        if (dispatched && e.status === 403 && e.code === "FORBIDDEN")
          throw new ActionApplyError(
            "EmDash refused the discussion change. Check your editorial permissions and the comment author.",
          );
        // These handlers check mentions and anchors before writing. A later
        // failure reading the thread back cannot establish a refusal.
        if (dispatched && e.status === 400 && e.code === "VALIDATION_ERROR") {
          if (x.method === "start")
            throw new ActionApplyError(
              "Check the mentions with findPeople() and verify the anchor against the saved entry.",
            );
          if (x.method === "reply" || x.method === "editComment")
            throw new ActionApplyError(
              "Check the mentions with findPeople() before resubmitting the comment.",
            );
          if (x.method === "updateAnchors")
            throw new ActionApplyError(
              "Check the anchors and their fields against the saved entry before resubmitting.",
            );
        }
        if (
          dispatched &&
          e.status === 409 &&
          e.code === "CONFLICT" &&
          (x.ref.kind === "Discussion" || ["reply", "editComment", "setStatus"].includes(x.method))
        )
          throw new ActionApplyError(
            "EmDash refused the discussion change. Read the entry again and check its revision and trash status.",
          );
      }
      if (
        x.ref.kind === "Entry" &&
        (x.method === "setTerms" || x.method === "update") &&
        e instanceof ProviderError &&
        e.status === 409 &&
        e.code === "LIST_CONFLICT"
      )
        throw new ActionApplyError(
          x.method === "setTerms"
            ? "The term selection changed. Read terms() again and reconcile the current assignments."
            : "The byline or reference selection changed. Call read() and references() again and reconcile the current selections.",
        );
      if (
        x.method === "postComment" &&
        e instanceof ProviderError &&
        e.status === 404 &&
        e.code === "NOT_FOUND"
      )
        throw new ActionApplyError(
          "EmDash could not find a public entry for this visitor comment. Check that the entry is still published.",
        );
      if (x.method === "postComment" && dispatched && e instanceof ProviderError) {
        if (e.status === 429 && e.code === "RATE_LIMITED")
          throw new ActionApplyError(
            "EmDash rate-limited the comment. Wait before resubmitting it.",
          );
        if (e.status === 403) {
          if (e.code === "COMMENTS_CLOSED")
            throw new ActionApplyError("Comments are closed on this entry. Choose another entry.");
          if (e.code === "COMMENTS_DISABLED")
            throw new ActionApplyError(
              "Comments are disabled for this collection. Choose a collection that accepts comments.",
            );
          if (e.code === "COMMENT_REJECTED")
            throw new ActionApplyError(
              "The site rejected the comment. Check its moderation policy before resubmitting.",
            );
          if (e.code === "TURNSTILE_FAILED")
            throw new ActionApplyError(
              "The site requires human verification. Use its comment form.",
            );
        }
        if (e.status === 400 && e.code === "VALIDATION_ERROR")
          throw new ActionApplyError(
            obj(x.args.input).parentId !== undefined
              ? "EmDash rejected this reply. Reread comments() and choose a parent on this entry."
              : "EmDash rejected the comment. Check the visitor name, email address and text.",
          );
      }
      // Reselection creates a new binding. This queued call cannot acquire
      // its new fingerprint, whereas a catalog outage can still be retried.
      const changed = x.method === "call" && !dispatched && e instanceof PluginDefinitionError;
      let failure = e;
      const replaced =
        !dispatched &&
        ((e instanceof McpCredentialChangedError && e.change === "replaced") ||
          // A reconnect may also land between the journal check and MCP setup.
          (x.method === "call" && (await this.api.epoch().catch(() => x.epoch)) !== x.epoch));
      if (replaced) {
        failure = new ActionApplyError(new McpCredentialChangedError("replaced").message);
      } else if (changed) {
        failure = new ActionApplyError(
          "The selected plugin changed or is unavailable. Reselect the tool and submit a new call.",
        );
      } else if (
        x.method === "call" &&
        !dispatched &&
        e instanceof ProviderError &&
        e.code === "INSUFFICIENT_SCOPE"
      ) {
        // After dispatch the same code may have come from the plugin itself,
        // including after a write. Only the local scope check is conclusive.
        failure = new ActionApplyError(
          "EmDash declined the plugin call. Check the connection's permissions before submitting a new call.",
        );
      }
      if (!dispatched && !(failure instanceof ActionApplyError)) throw failure;
      releaseFile = true;
      if (x.method === "call")
        this.#savePluginResult(
          x,
          replaced
            ? "replaced"
            : {
                state: "failed",
                message:
                  failure instanceof ActionApplyError
                    ? failure.message
                    : APPLY_OUTCOME_UNKNOWN_MESSAGE,
              },
        );
      if (failure instanceof ActionApplyError) throw failure;
      if (x.method === "updateAnchors" && failure instanceof ActionOutcomeUnknownError)
        throw failure;
      throw new ActionOutcomeUnknownError(APPLY_OUTCOME_UNKNOWN_MESSAGE);
    } finally {
      if (releaseFile || dispatched) this.#files.delete(x.file);
    }
  }
}

export interface Pager<T> {
  next(): Promise<T | null>;
  close(): void;
}
export class Session {
  static async open(actions: Actions, ref: Ref, queue: Queue, branch?: BranchView) {
    const kept = queue.dup();
    try {
      const handle = await actions.bound.session(kept, branch);
      return new Session(actions, ref, {
        queue: kept,
        handle,
        branch: branch?.branch ?? null,
        users: 0,
      });
    } catch (error) {
      kept[Symbol.dispose]();
      throw error;
    }
  }

  // The handle submits through the same retained queue for every child and cursor.
  // A parent RPC stub can be disposed before its descendants.
  #closed = false;
  private constructor(
    readonly actions: Actions,
    readonly ref: Ref,
    readonly view: View,
  ) {
    view.users++;
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    if (--this.view.users === 0) this.view.queue[Symbol.dispose]();
  }
  child(kind: Kind, id?: string, locale?: string) {
    const parent = this.ref;
    if (kind === "Thread" && parent.single)
      throw new Error(
        "Open this entry through its collection to reply to or change editorial threads.",
      );
    if (id !== undefined) segment(id);
    const ref: Ref = { kind, id, locale };
    if (kind === "Entry" || kind === "TrashedEntry" || kind === "Discussion" || kind === "Thread") {
      ref.collection = parent.kind === "Collection" ? parent.id : parent.collection;
      ref.collectionId = parent.collectionId;
      ref.single = parent.single;
      ref.locale = parent.locale;
      if (kind === "Discussion") ref.id = parent.id;
      if (kind === "Thread") ref.entry = parent.id;
    }
    if (kind === "Asset" && parent.kind === "MediaFolder") ref.folder = parent.id;
    return new Session(this.actions, ref, this.view);
  }
  write(method: string, args: Data = {}) {
    return this.actions.stage(this.view, this.ref, method, args);
  }
  async #deliver<T>(result: Result, method: string): Promise<T> {
    const subresources = requirements(this.actions.grant.origin, result.needs);
    // Workshop records every successful authorization immediately. A single
    // return value must never leave a partial record if a later check fails.
    if (
      method === "references" &&
      (subresources.length > 10_000 ||
        subresources.reduce((total, id) => total + id.length, 0) > 500_000)
    )
      throw new Error(
        "The reference inventory exceeds Workshop's observation limit. Use references(field) to read one field at a time.",
      );
    try {
      await authorize(this.view.queue, {
        title: "Read EmDash " + this.ref.kind,
        description: "EmDash " + this.ref.kind + "." + method,
        subresources,
        containsRestrictedData: result.needs.some(([kind]) => kind.startsWith("restricted-")),
      });
    } catch (error) {
      if (result.value instanceof ReadableStream) await result.value.cancel().catch(() => {});
      throw error;
    }
    return result.value as T;
  }
  async read<T>(method: string, args: Data = {}): Promise<T> {
    return this.#deliver(await this.actions.read(this.view, this.ref, method, args), method);
  }
  pages<T extends object>(method: string, args: Data = {}): Pager<T> {
    const reader = new Session(this.actions, this.ref, this.view);
    let cursor: Result["cursor"],
      terminal: Result | undefined,
      busy = false;
    return {
      close: () => reader.close(),
      next: async () => {
        if (busy) throw new Error("Wait for the previous page.");
        busy = true;
        try {
          const result =
            terminal ?? (await reader.actions.read(reader.view, reader.ref, method, args, cursor));
          const value = await reader.#deliver<T | null>(result, method);
          cursor = result.cursor;
          if (!cursor) terminal = { needs: result.needs, value: null };
          return value;
        } finally {
          busy = false;
        }
      },
    };
  }
}
