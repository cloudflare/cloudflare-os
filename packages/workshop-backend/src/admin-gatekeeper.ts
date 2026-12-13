// The built-in admin connection: this deployment's Admin API for the agents and gadgets of a
// workspace whose owner is a deployment admin (Overseer.newAdminGatekeeper(), the one place it is
// added). Its sessions are AdminReads: each wraps one AdminApiImpl acting as the owner, labelled
// "gatekeeper" in the audit log, and implements the reads of AdminBinding and of the two views,
// each observed as restricted data under its own description. AdminBinding's write, and its
// writes to a feedback report, are queued as actions (admin-gatekeeper-actions.ts), made on such an
// AdminApiImpl only once they are approved. Nothing else of the Admin API is reachable: the
// setters, the other writes, content requests and the decisions on them are never wrapped.
//
// Collaborators are verified as themselves (observerVerifierSource() is "kernel"): the ledger
// hands verifyObserverAccess() a KernelObserverVerifier for each, and only a deployment admin may
// see what the binding read.

import {
  DurableObject, RpcStub as NativeRpcStub, type RpcTarget as NativeRpcTarget, WorkerEntrypoint,
} from "cloudflare:workers";
import { RpcTarget, type RpcStub } from "capnweb";
import { validateRpc } from "capnweb-validate";
import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import {
  ActionJournal, type ActionRejection, type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";
import {
  ADMIN_ACCESS_ERROR_CODES, FEEDBACK_REPORT_ERROR_CODES, createAdminAccessError,
  createFeedbackReportError,
  type ActionHistoryFilter, type ActionHistoryPage, type AdminAuditPage, type AdminAuditQuery,
  type AdminAuditStats, type AdminAuditStatsQuery, type AdminAutoApproval, type AdminBinding,
  type AdminUsageBlueprint, type AdminUsageConnection, type AdminUsageGadgetPage,
  type AdminUsageGadgetQuery, type AdminUsageOverview, type AdminUsagePeoplePage, type AdminUsagePersonDetail, type AdminUsageGadgetDetail, type AdminUsageConnectionDetail, type AdminUsageBlueprintDetail,
  type AdminUsagePeopleQuery, type AdminUsageQuery, type AdminUsageWorkspaceDetail,
  type AdminUsageWorkspacePage, type AdminUsageWorkspaceQuery,
  type AdminChatState, type AdminContentRequest, type AdminContentRequestQuery, type AdminFileContent, type AdminGatekeeperInfo, type AdminInspectOptions,
  type AdminObserver, type AdminPendingChange, type AdminSettingsView, type AdminUserBlueprint,
  type AdminUserConnectedAccount, type AdminUserDescription, type AdminUserDiagnostics,
  type AdminUserModels, type AdminUserPage, type AdminUserQuery, type AdminUserSessions,
  type AdminUserView, type AdminUserWorkspace, type AdminWorkspaceDescription,
  type AdminWorkspaceDiagnostics, type AdminWorkspacePage, type AdminWorkspaceQuery,
  type AdminWorkspaceInspectOptions, type AdminWorkspaceView, type AiChatHistoryPage,
  type AiChatMetadata, type BlueprintGadgetSummary, type ChatAttachmentInfo,
  type CollaboratorGrant,
  type AdminWriteAction, type AdminWriteArgs, type CommitInfo, type ObserverBindingNeed,
  type ShareLinkInfo, type TreeNode, type WorkpieceId, FEEDBACK_REPORT_STATUSES,
  type AdminFeedbackReport, type AdminFeedbackReportPage, type AdminFeedbackReportQuery,
  type FeedbackReportEntry, type FeedbackReportEvent, type FeedbackReportStatus, type FeedbackReportWatcher,
  type NamedUser,
} from "@gadgets/workshop-shared/api";
import type {
  ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, Gatekeeper, GatekeeperUserVerifier,
  HookController, HookDescription, HookInitiator, HookTargetMetadata, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  adminViewLifetimeMs, adminWorkspaceWritesEnabled, feedbackReportsEnabled, validateAdminAccessReason,
} from "./admin-access.js";
import { adminConnectionEnabled, readAdminConfig } from "./admin-config.js";
import {
  ADMIN_ACTIONS, type ActionAdminApi, type AdminActionSession, type AdminActions,
} from "./admin-gatekeeper-actions.js";
import { AdminApiImpl } from "./admin-settings.js";
import { adminWriteArgs } from "./admin-writes.js";
import { isDeploymentAdmin } from "./auth/config.js";
import { writtenText } from "./feedback-reports.js";
import ADMIN_BINDING_TYPES from "./generated/admin-binding.txt";
import type { KernelObserverVerifier } from "./observer-ledger.js";

/** Props of an AdminGatekeeper facet. */
export type AdminGatekeeperProps = {
  /** The workspace owner's profile id: the deployment admin every read is made as. */
  userId: string;

  /** The id of the workspace that holds the connection, which its audit records name. */
  workspaceId: string;
};

/** The binding's resource, as a workspace lists it. */
const TITLE = "Deployment admin";

/** The refusal of an admin connection the deployment has turned off. */
export const ADMIN_CONNECTION_OFF = "The admin connection is turned off for this deployment.";

// Refuses while the deployment has the connection turned off.
async function requireConnectionOn(env: Cloudflare.Env): Promise<void> {
  if (!adminConnectionEnabled(await readAdminConfig(env))) throw new Error(ADMIN_CONNECTION_OFF);
}

// Refuses `off` while the deployment takes no feedback reports.
function requireFeedbackReportsOn(env: Cloudflare.Env): void {
  if (!feedbackReportsEnabled(env)) throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
}

/** The Admin API's reads, which a session wraps: AdminBinding less its queued calls and its
 * watcher. */
export type AdminReadApi = Omit<AdminBinding, "writeWorkspace" | "addFeedbackReportEntry" |
    "setFeedbackReportStatus" | "claimFeedbackReport" | "releaseFeedbackReport" | "watchFeedbackReports">;

/**
 * The admin connection's facet. Not @validateRpc(), as the other built-in facets are not: only the
 * Overseer calls it, and the sessions it opens validate every call an agent makes. Its storage
 * holds the journal of the actions its sessions queue.
 */
export class AdminGatekeeper extends DurableObject<Cloudflare.Env, AdminGatekeeperProps>
    implements Gatekeeper<AdminBinding> {
  readonly #journal = new ActionJournal<TaggedAction<AdminActions>>(
      this.ctx.storage.kv, {namespace: "admin"});
  readonly #actions = ADMIN_ACTIONS.bind(this.#journal, {openAdminApi: () => this.#openAdminApi()});

  // The Admin API an approved action is made on: as the owner, through this connection, while
  // the owner is a deployment admin and the deployment has the connection on.
  async #openAdminApi(): Promise<ActionAdminApi> {
    let {userId, workspaceId} = this.ctx.props;
    if (!isDeploymentAdmin(this.env, userId)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    }
    await requireConnectionOn(this.env);
    return new AdminApiImpl(this.ctx, this.env, userId, {via: "gatekeeper", workspaceId});
  }

  async describe(): Promise<ResourceDescription> {
    return {
      url: "http://deployment-admin.local/",
      title: TITLE,
      snippet: "This deployment's Admin API as the workspace's owner: its reads, and the writes " +
          "a person approves.",
      suggestedBindingName: "ADMIN",
      tsType: "AdminBinding",
      hookTsType: "FeedbackReportWatcher",
    };
  }

  /** The declarations generated from AdminBinding in api.ts (packages/api-schema). */
  async getTypeScriptTypes(): Promise<string> {
    return ADMIN_BINDING_TYPES;
  }

  /** The kinds a rule may approve: a note, a status and an assignment of a feedback report, and
   * none while the deployment takes no feedback reports, which refuses all three before asking. */
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return feedbackReportsEnabled(this.env) ? this.#actions.autoApprovableKinds() : [];
  }

  /**
   * Opens the reads, as the owner, observed through `queue`, and the queued calls, submitted under
   * `branch`. Refused while the deployment has the connection turned off, so the ones workspaces
   * already hold read nothing.
   */
  async startSession(queue: NativeRpcStub<ApprovalQueue>, branch?: BranchView)
      : Promise<AdminBinding> {
    await requireConnectionOn(this.env);
    let {userId, workspaceId} = this.ctx.props;
    let owned = queue.dup();
    let actions: AdminActionSession;
    try {
      actions = await this.#actions.session(owned, branch);
    } catch (error) {
      owned[Symbol.dispose]();
      throw error;
    }
    return openAdminSession(owned, this.env, userId, workspaceId,
        new AdminApiImpl(this.ctx, this.env, userId, {via: "gatekeeper", workspaceId}), actions,
        () => this.ctx.exports.AdminReportHookController({props: {key: crypto.randomUUID(), userId}}));
  }

  /**
   * Allows the observers who are deployment admins now, each named by the verifier the Workshop
   * minted for them. Every observation of this binding reports GLOBAL_SUBRESOURCE_ID and nothing
   * else, so any other ID is refused.
   */
  async verifyObserverAccess(
      observers: {id: string, verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    if (subresources.some(id => id !== GLOBAL_SUBRESOURCE_ID)) {
      throw new Error("This connection was asked about a resource it never reported.");
    }
    let admins = await Promise.all(observers.map(({verifier}) => this.#isAdmin(verifier)));
    return {allowedObserverIds: observers.filter((_, i) => admins[i]).map(({id}) => id)};
  }

  // Whether the observer the Workshop minted `verifier` for is a deployment admin now.
  async #isAdmin(verifier: Fetcher<GatekeeperUserVerifier>): Promise<boolean> {
    return isDeploymentAdmin(
        this.env, await (verifier as Fetcher<KernelObserverVerifier>).userId());
  }

  /** Reports no requirement recorded before observations carried their subresources. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /**
   * Refuses an observer who is no deployment admin, whether or not this connection has read
   * anything yet. Every admission runs it, so no one else is admitted to anything that reaches
   * the connection: what relies on that admission later, such as unread previews or a spawned
   * agent's call back into a gadget, never reaches them.
   */
  async addObserver(_id: string, verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    if (!await this.#isAdmin(verifier)) {
      throw new Error("Only a deployment admin can see what this connection reads.");
    }
  }

  /** There is no observer state to remove. */
  async removeObserver(_id: string): Promise<void> {}

  /**
   * Makes the approved actions' calls, in order (see ADMIN_ACTIONS), and stops at the first that
   * fails. One the Admin API refused for good, or whose outcome is unknown, is reported as not
   * retryable, so that it can only be rejected.
   */
  applyActions(branch: BranchView, actions: number[]): Promise<ApplyActionsResult> {
    return this.#actions.applyList(branch, actions);
  }

  stageActions(branch: BranchView, actions: number[]): Promise<void> {
    return this.#actions.stageList(branch, actions);
  }

  /**
   * Withdraws the action. Never asks for a restart: a session reads live data and simulates no
   * pending action, so nothing a gadget holds was built on this one.
   */
  async rejectAction(action: number): Promise<ActionRejection> {
    return {...await this.#actions.rejectAction(action), restart: false};
  }

  revertAction(_action: number): Promise<void> {
    throw new Error("An action made through the admin connection can't be undone.");
  }
}

/**
 * The session AdminGatekeeper.startSession() opens: AdminBinding's reads, each made on `api` (an
 * Admin API acting as `userId`) while ADMINS in `env` names `userId`, and observed through
 * `queue`, which the session owns and releases when it is disposed; and its queued calls,
 * submitted through `actions`, which calls through `queue`. `workspaceId` names the workspace
 * holding the connection, in the reason the audit log records for each view, and is the one
 * workspace no write may name.
 */
export function openAdminSession(queue: NativeRpcStub<ApprovalQueue>, env: Cloudflare.Env,
                                 userId: string, workspaceId: string, api: AdminReadApi,
                                 actions: AdminActionSession,
                                 watcherController: () => WatcherController): AdminBinding {
  return new AdminReads(new ObservedReads(queue, env, userId), env, api, workspaceId, actions,
      watcherController);
}

/** What a watcher is bound with: a controller of its own (see AdminReportHookController). */
type WatcherController = Fetcher<HookController<NativeRpcTarget & FeedbackReportWatcher>>;

/** How the Workshop asks a person to enable a watcher. */
const WATCHER_DESCRIPTION: HookDescription = {
  title: "Watch this deployment's feedback reports",
  description: "Call this hook for each feedback report filed on this deployment from now on, and " +
      "for each write to a report after it was filed: a reply, a note, a change of status, a " +
      "claim or a release, its links replaced, an image its reporter added or a grant they " +
      "linked to it. Delivery is best-effort: an event can come twice, the grants linked to one " +
      "report are told at most once a day, and an event the hook has not taken after eight " +
      "tries is dropped. It carries ids and labels only: nothing of a report's text, its images " +
      "or who wrote. Each event marks this workspace as holding restricted data, as reading a " +
      "report does: from the first one on, nothing here is approved without a person, its Auto " +
      "chats work as Review, and its web fetches are limited. That stays for good: pausing or " +
      "removing this hook does not undo it.",
};

/**
 * The reason the deployment's audit log records for a view the connection opens, in place of the
 * one the agent gave: that log is every admin's to read, and the agent's text could carry
 * whatever the workspace has read. The agent's reason stays in the workspace's own observation.
 */
export function auditReason(workspaceId: string): string {
  return `Opened through the admin connection of workspace ${workspaceId}`;
}


/**
 * What an observation of one read says: its title, its prose, and the arguments it was given. A
 * view's read also carries the view's deadline (ms since the epoch), past which it answers nothing.
 */
type Read = {title: string, intro: string, args?: Record<string, unknown>, expiresAt?: number};

/**
 * What every read of one session, and of the views it opened, shares: the owner it is made as, and
 * the queue it is observed through, which it owns. Not an RpcTarget: only the reads below hold it.
 */
class ObservedReads {
  #queue: NativeRpcStub<ApprovalQueue>;
  #env: Cloudflare.Env;
  #userId: string;

  constructor(queue: NativeRpcStub<ApprovalQueue>, env: Cloudflare.Env, userId: string) {
    this.#queue = queue;
    this.#env = env;
    this.#userId = userId;
  }

  /** The same, observing through a queue of its own, for a view to own. */
  dup(): ObservedReads {
    return new ObservedReads(this.#queue.dup(), this.#env, this.#userId);
  }

  /**
   * Makes `call` and answers with what it returned once `read` is authorized. The owner must be a
   * deployment admin, and the connection on, before the call and again before the answer, since
   * authorization can wait on collaborators' checks and a session outlives the switch's turning. The call comes first, so one the Admin API refuses observes nothing (a
   * restricted observation marks the workspace for good); the observation before the answer, so a
   * refused one hands the caller nothing, and a view the call opened is let go. A view's read
   * that the view's deadline overtakes while it is observed answers nothing either.
   */
  async read<T>(read: Read, call: () => Promise<T>): Promise<T> {
    await this.#requireAllowed();
    let result = await call();
    try {
      let rendered = buildDescription(read.intro);
      for (let [label, value] of Object.entries(read.args ?? {})) {
        if (value === undefined) continue;
        if (typeof value === "string") rendered.inline(label, value);
        else rendered.json(label, value);
      }
      let {description, fields} = rendered.finish();
      await this.#queue.authorizeObservation({
        title: read.title, description, ...(fields ? {fields} : {}),
        subresources: [GLOBAL_SUBRESOURCE_ID], containsRestrictedData: true,
      });
      await this.#requireAllowed();
      if (read.expiresAt !== undefined && Date.now() >= read.expiresAt) {
        throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.viewExpired);
      }
    } catch (error) {
      // A stream is cancelled, so that its sender stops; a view, or the stubs an RPC result
      // holds, is disposed.
      if (result instanceof ReadableStream) await result.cancel().catch(() => {});
      else (result as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();
      throw error;
    }
    return result;
  }

  /**
   * Binds `watcher` through this session's queue, with a controller of its own, once the owner is
   * a deployment admin, the connection on and feedback reports on (refused `off` otherwise).
   * Nothing is read, so nothing is observed, and the hook stays off until a person enables it.
   */
  async bindWatcher(controller: WatcherController,
                    watcher: RpcStub<FeedbackReportWatcher>): Promise<void> {
    await this.#requireAllowed();
    requireFeedbackReportsOn(this.#env);
    // @ts-expect-error A stub's generic method loses its type parameter, so Hook is RpcTarget.
    await this.#queue.bindHook(controller, watcher, WATCHER_DESCRIPTION);
  }

  /**
   * Queues an action of `kind` through this session's queue, once the owner is a deployment admin
   * and the connection on. Nothing is read, so nothing is observed.
   */
  async submit<K extends keyof AdminActions>(actions: AdminActionSession, kind: K,
                                             payload: AdminActions[K]): Promise<void> {
    await this.#requireAllowed();
    await actions.submit(kind, payload);
  }

  /**
   * Queues a write to a feedback report as submit() does, once feedback reports are on as well
   * (refused `off` otherwise), so that no card is made for a write the Admin API would refuse.
   */
  async submitReportWrite<K extends Exclude<keyof AdminActions, "workspaceWriteRequest">>(
      actions: AdminActionSession, kind: K, payload: AdminActions[K]): Promise<void> {
    await this.#requireAllowed();
    requireFeedbackReportsOn(this.#env);
    await actions.submit(kind, payload);
  }

  async #requireAllowed(): Promise<void> {
    if (!isDeploymentAdmin(this.#env, this.#userId)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    }
    await requireConnectionOn(this.#env);
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }
}

// A workspace's id as the Admin API gives one (AdminWorkspaceSummary.id): 64 hex digits. Checked
// before anything is queued, so that a card a person is asked to approve names a workspace the
// Admin API could reach; the Admin API parses it again when the action is made.
const WORKSPACE_ID = /^[0-9a-f]{64}$/i;

function requireWorkspaceId(workspaceId: string): void {
  if (!WORKSPACE_ID.test(workspaceId)) {
    throw new TypeError("A workspace is named by its id, as listWorkspaces() gives it.");
  }
}

// A feedback report's id as the store mints one (crypto.randomUUID()), lowercase, as the store
// looks it up. Checked before anything is queued, for the same reason, and so that what the journal
// keeps stays small.
const REPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function requireReportId(reportId: string): void {
  if (!REPORT_ID.test(reportId)) {
    throw new TypeError("A feedback report is named by its id, as listFeedbackReports() gives it.");
  }
}

/**
 * A session of the admin connection (see openAdminSession()). State lives in real private fields:
 * RPC exposes an RpcTarget's properties.
 */
@validateRpc()
class AdminReads extends RpcTarget implements AdminBinding {
  #reads: ObservedReads;
  #env: Cloudflare.Env;
  #api: AdminReadApi;
  #workspaceId: string;
  #auditReason: string;
  #actions: AdminActionSession;
  #watcherController: () => WatcherController;

  constructor(reads: ObservedReads, env: Cloudflare.Env, api: AdminReadApi, workspaceId: string,
              actions: AdminActionSession, watcherController: () => WatcherController) {
    super();
    this.#reads = reads;
    this.#env = env;
    this.#api = api;
    this.#workspaceId = workspaceId;
    this.#auditReason = auditReason(workspaceId);
    this.#actions = actions;
    this.#watcherController = watcherController;
  }

  getSettings(): Promise<AdminSettingsView> {
    return this.#reads.read({title: "Read admin settings",
        intro: "Read this deployment's admin settings."}, () => this.#api.getSettings());
  }

  listUsers(options?: AdminUserQuery): Promise<AdminUserPage> {
    return this.#reads.read({title: "List users", intro: "List this deployment's users.",
        args: {Options: options}}, () => this.#api.listUsers(options));
  }

  listWorkspaces(options?: AdminWorkspaceQuery): Promise<AdminWorkspacePage> {
    return this.#reads.read({title: "List workspaces", intro: "List this deployment's workspaces.",
        args: {Options: options}}, () => this.#api.listWorkspaces(options));
  }

  // The agent's reason is held to the Admin API's rules, and recorded in the workspace only.
  async inspectWorkspace(workspaceId: string, reason: string,
      options?: AdminWorkspaceInspectOptions)
      : Promise<RpcStub<AdminWorkspaceView>> {
    reason = validateAdminAccessReason(reason);
    // No later than the view's own, which the Admin API sets once it is asked.
    let expiresAt = Date.now() + adminViewLifetimeMs(options?.lifetimeSeconds);
    let view = await this.#reads.read({title: "Open an admin view of a workspace",
        intro: "Open a read-only admin view of a workspace, recorded in the deployment's audit log.",
        args: {Workspace: workspaceId, Reason: reason, Options: options}},
        () => this.#api.inspectWorkspace(workspaceId, this.#auditReason, options));
    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return new NativeRpcStub(new AdminWorkspaceReads(this.#reads.dup(), view, expiresAt));
  }

  async inspectUser(userId: string, reason: string, options?: AdminInspectOptions)
      : Promise<RpcStub<AdminUserView>> {
    reason = validateAdminAccessReason(reason);
    let expiresAt = Date.now() + adminViewLifetimeMs(options?.lifetimeSeconds);
    let view = await this.#reads.read({title: "Open an admin view of a user's account",
        intro: "Open a read-only admin view of a user's account, recorded in the deployment's " +
            "audit log.",
        args: {User: userId, Reason: reason, Options: options}},
        () => this.#api.inspectUser(userId, this.#auditReason, options));
    // @ts-expect-error As in inspectWorkspace().
    return new NativeRpcStub(new AdminUserReads(this.#reads.dup(), view, expiresAt));
  }

  listAdminAudit(options?: AdminAuditQuery): Promise<AdminAuditPage> {
    return this.#reads.read({title: "Read the admin audit log",
        intro: "Read a page of this deployment's admin audit log.", args: {Options: options}},
        () => this.#api.listAdminAudit(options));
  }

  getAdminAuditStats(options?: AdminAuditStatsQuery): Promise<AdminAuditStats> {
    return this.#reads.read({title: "Read admin audit statistics",
        intro: "Count recent entries of this deployment's admin audit log.",
        args: {Options: options}}, () => this.#api.getAdminAuditStats(options));
  }

  getUsageOverview(options?: AdminUsageQuery): Promise<AdminUsageOverview> {
    return this.#reads.read({title: "Read usage",
        intro: "Read this deployment's usage: people, workspaces, gadgets, spend and blueprints.",
        args: {Options: options}}, () => this.#api.getUsageOverview(options));
  }

  getUsagePeople(options?: AdminUsagePeopleQuery): Promise<AdminUsagePeoplePage> {
    return this.#reads.read({title: "Read people's usage",
        intro: "Read a page of this deployment's people with their usage.",
        args: {Options: options}}, () => this.#api.getUsagePeople(options));
  }

  getUsageBlueprints(options?: AdminUsageQuery): Promise<AdminUsageBlueprint[]> {
    return this.#reads.read({title: "Read blueprint usage",
        intro: "Read which blueprints this deployment's gadgets were made from.",
        args: {Options: options}}, () => this.#api.getUsageBlueprints(options));
  }

  getUsageConnections(options?: AdminUsageQuery): Promise<AdminUsageConnection[]> {
    return this.#reads.read({title: "Read connection usage",
        intro: "Read how much this deployment's connections were called, by vendor.",
        args: {Options: options}}, () => this.#api.getUsageConnections(options));
  }

  getUsageGadgets(options?: AdminUsageGadgetQuery): Promise<AdminUsageGadgetPage> {
    return this.#reads.read({title: "Read gadget usage",
        intro: "Read a page of this deployment's gadgets, with their titles, owners and use.",
        args: {Options: options}}, () => this.#api.getUsageGadgets(options));
  }

  getUsageWorkspaces(options?: AdminUsageWorkspaceQuery): Promise<AdminUsageWorkspacePage> {
    return this.#reads.read({title: "Read workspace usage",
        intro: "Read a page of this deployment's workspaces, with their titles, owners, members and use.",
        args: {Options: options}}, () => this.#api.getUsageWorkspaces(options));
  }

  getUsagePerson(id: string, options?: AdminUsageQuery): Promise<AdminUsagePersonDetail> {
    return this.#reads.read({title: "Read one person's usage",
        intro: "Read one person's usage: their activity, spend, connections and workspaces.",
        args: {Person: id, Options: options}}, () => this.#api.getUsagePerson(id, options));
  }

  getUsageGadget(ref: number, options?: AdminUsageQuery): Promise<AdminUsageGadgetDetail> {
    return this.#reads.read({title: "Read one gadget's usage",
        intro: "Read one gadget's usage: its opens, runs and calls by connection.",
        args: {Gadget: ref, Options: options}}, () => this.#api.getUsageGadget(ref, options));
  }

  getUsageWorkspace(ref: number, options?: AdminUsageQuery): Promise<AdminUsageWorkspaceDetail> {
    return this.#reads.read({title: "Read one workspace's usage",
        intro: "Read one workspace's usage: its spend and turns by day, its members and its gadgets.",
        args: {Workspace: ref, Options: options}},
        () => this.#api.getUsageWorkspace(ref, options));
  }

  getUsageConnection(vendorId: string, options?: AdminUsageQuery)
      : Promise<AdminUsageConnectionDetail> {
    return this.#reads.read({title: "Read one connection's usage",
        intro: "Read one connection's calls: by day and source, and whose and which gadgets' they were.",
        args: {Connection: vendorId, Options: options}},
        () => this.#api.getUsageConnection(vendorId, options));
  }

  getUsageBlueprint(ref: number, options?: AdminUsageQuery): Promise<AdminUsageBlueprintDetail> {
    return this.#reads.read({title: "Read one blueprint's usage",
        intro: "Read who made gadgets from one blueprint, and when.",
        args: {Blueprint: ref, Options: options}}, () => this.#api.getUsageBlueprint(ref, options));
  }

  listContentAccessRequests(query?: AdminContentRequestQuery): Promise<AdminContentRequest[]> {
    return this.#reads.read({title: "List content access requests",
        intro: "List the deployment's requests to read a workspace's content without its owner.",
        args: {Query: query}}, () => this.#api.listContentAccessRequests(query));
  }

  getContentAccessRequest(requestId: string): Promise<AdminContentRequest> {
    return this.#reads.read({title: "Read a content access request",
        intro: "Read one request to read a workspace's content without its owner.",
        args: {Request: requestId}}, () => this.#api.getContentAccessRequest(requestId));
  }

  // Checked as the Admin API checks them, so that what a person approves is a write it takes.
  async writeWorkspace(workspaceId: string, action: AdminWriteAction, args: AdminWriteArgs,
                       reason: string): Promise<void> {
    requireWorkspaceId(workspaceId);
    reason = validateAdminAccessReason(reason);
    args = adminWriteArgs(action, args);
    if (workspaceId.toLowerCase() === this.#workspaceId.toLowerCase()) {
      throw new TypeError("The admin connection cannot write to the workspace that holds it.");
    }
    // Refused here too, so that no person is asked to approve a write that cannot apply. The
    // Admin API checks it again when the write is made.
    if (!adminWorkspaceWritesEnabled(this.#env)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.writesOff);
    }
    await this.#reads.submit(this.#actions, "workspaceWriteRequest",
        {workspaceId, action, args, reason});
  }

  whoami(): Promise<NamedUser> {
    return this.#reads.read({title: "Read who feedback reports name",
        intro: "Read the admin this connection writes to feedback reports as."},
        () => this.#api.whoami());
  }

  listFeedbackReports(options?: AdminFeedbackReportQuery): Promise<AdminFeedbackReportPage> {
    return this.#reads.read({title: "List feedback reports",
        intro: "List this deployment's feedback reports.", args: {Options: options}},
        () => this.#api.listFeedbackReports(options));
  }

  getFeedbackReport(reportId: string)
      : Promise<AdminFeedbackReport & {entries: FeedbackReportEntry[]}> {
    return this.#reads.read({title: "Read a feedback report",
        intro: "Read a feedback report with its whole thread, admins-only entries included.",
        args: {Report: reportId}}, () => this.#api.getFeedbackReport(reportId));
  }

  readFeedbackReportImage(reportId: string, imageId: string): Promise<ReadableStream<Uint8Array>> {
    return this.#reads.read({title: "Read a feedback report's image",
        intro: "Read the bytes of an image of a feedback report.",
        args: {Report: reportId, Image: imageId}},
        () => this.#api.readFeedbackReportImage(reportId, imageId));
  }

  // Each checked as the Admin API checks it, so that what is approved is a write it takes.
  async addFeedbackReportEntry(reportId: string, text: string,
                            visibility: FeedbackReportEntry["visibility"]): Promise<void> {
    requireReportId(reportId);
    text = writtenText(text);
    if (visibility !== "public" && visibility !== "admins") {
      throw new TypeError("Invalid visibility.");
    }
    await this.#reads.submitReportWrite(this.#actions,
        visibility === "public" ? "feedbackReportReply" : "feedbackReportNote", {reportId, text});
  }

  async setFeedbackReportStatus(reportId: string, status: FeedbackReportStatus): Promise<void> {
    requireReportId(reportId);
    if (!FEEDBACK_REPORT_STATUSES.includes(status)) throw new TypeError("Invalid status.");
    await this.#reads.submitReportWrite(this.#actions, "feedbackReportStatus", {reportId, status});
  }

  async claimFeedbackReport(reportId: string): Promise<void> {
    requireReportId(reportId);
    await this.#reads.submitReportWrite(this.#actions, "feedbackReportAssignment",
        {reportId, assignment: "claim"});
  }

  async releaseFeedbackReport(reportId: string): Promise<void> {
    requireReportId(reportId);
    await this.#reads.submitReportWrite(this.#actions, "feedbackReportAssignment",
        {reportId, assignment: "release"});
  }

  async watchFeedbackReports(watcher: RpcStub<FeedbackReportWatcher>): Promise<void> {
    await this.#reads.bindWatcher(this.#watcherController(), watcher);
  }

  [Symbol.dispose](): void {
    this.#reads[Symbol.dispose]();
  }
}

/** A view a session opened of a workspace: each of its reads, observed as the session's are. */
@validateRpc()
class AdminWorkspaceReads extends RpcTarget implements AdminWorkspaceView {
  #reads: ObservedReads;
  #view: RpcStub<AdminWorkspaceView>;
  #expiresAt: number;

  constructor(reads: ObservedReads, view: RpcStub<AdminWorkspaceView>, expiresAt: number) {
    super();
    this.#reads = reads;
    this.#view = view;
    this.#expiresAt = expiresAt;
  }

  // One read of the view: `phrase` titles it, and `intro` says what it reads.
  #read<T>(phrase: string, intro: string, args: Record<string, unknown>,
           call: (view: RpcStub<AdminWorkspaceView>) => Promise<T>): Promise<T> {
    return this.#reads.read({title: `Admin view: ${phrase}`,
        intro: `${intro}, through an admin view of a workspace.`, args,
        expiresAt: this.#expiresAt}, () => call(this.#view));
  }

  describe(): Promise<AdminWorkspaceDescription> {
    return this.#read("describe the workspace",
        "Read the workspace's metadata, owner, workpieces and collaborators", {},
        view => view.describe());
  }

  listChats(): Promise<AiChatMetadata[]> {
    return this.#read("list chats", "List the workspace's chats", {}, view => view.listChats());
  }

  getChat(chatId: number, beforeSequence?: number): Promise<AiChatHistoryPage> {
    return this.#read("read a chat", "Read a page of a chat's messages", {Chat: chatId,
        "Before sequence": beforeSequence}, view => view.getChat(chatId, beforeSequence));
  }

  getChatState(chatId: number): Promise<AdminChatState> {
    return this.#read("read a chat's state", "Read a chat's agent turn and pending actions",
        {Chat: chatId}, view => view.getChatState(chatId));
  }

  listChatAttachments(chatId: number): Promise<ChatAttachmentInfo[]> {
    return this.#read("list a chat's attachments", "List a chat's attachments, without their bytes",
        {Chat: chatId}, view => view.listChatAttachments(chatId));
  }

  readChatAttachment(chatId: number, id: string): Promise<ReadableStream<Uint8Array>> {
    return this.#read("read a chat attachment", "Read the bytes of a chat's attachment",
        {Chat: chatId, Attachment: id}, view => view.readChatAttachment(chatId, id));
  }

  listActions(options?: {beforeId?: number, filter?: ActionHistoryFilter})
      : Promise<ActionHistoryPage> {
    return this.#read("list actions", "Read a page of the workspace's action log",
        {Options: options}, view => view.listActions(options));
  }

  listFiles(gadgetId: WorkpieceId): Promise<TreeNode[]> {
    return this.#read("list a gadget's files", "List the files at a gadget's committed head",
        {Gadget: gadgetId}, view => view.listFiles(gadgetId));
  }

  readFile(gadgetId: WorkpieceId, path: string): Promise<AdminFileContent> {
    return this.#read<AdminFileContent>("read a gadget's file",
        "Read a file at a gadget's committed head", {Gadget: gadgetId, Path: path},
        view => view.readFile(gadgetId, path));
  }

  getCommitLog(fromCommit: string, depth?: number): Promise<CommitInfo[]> {
    return this.#read("read a commit log", "Read the history of a stored commit",
        {Commit: fromCommit, Depth: depth}, view => view.getCommitLog(fromCommit, depth));
  }

  listFilesAtCommit(commitId: string): Promise<TreeNode[]> {
    return this.#read("list files at a commit", "List the files at a stored commit",
        {Commit: commitId}, view => view.listFilesAtCommit(commitId));
  }

  readFileAtCommit(commitId: string, path: string): Promise<AdminFileContent> {
    return this.#read<AdminFileContent>("read a file at a commit", "Read a file at a stored commit",
        {Commit: commitId, Path: path}, view => view.readFileAtCommit(commitId, path));
  }

  listChangedPaths(fromCommit: string, toCommit: string): Promise<string[]> {
    return this.#read("list changed paths", "List the paths that differ between two commits",
        {From: fromCommit, To: toCommit}, view => view.listChangedPaths(fromCommit, toCommit));
  }

  listPendingChanges(chatId: number): Promise<AdminPendingChange[]> {
    return this.#read("list a chat's pending changes",
        "List the paths a chat's unaccepted changes add, modify and remove", {Chat: chatId},
        view => view.listPendingChanges(chatId));
  }

  readPendingFile(chatId: number, gadgetId: WorkpieceId, path: string)
      : Promise<AdminFileContent> {
    return this.#read<AdminFileContent>("read a chat's pending file",
        "Read a file as a chat's unaccepted changes leave it",
        {Chat: chatId, Gadget: gadgetId, Path: path},
        view => view.readPendingFile(chatId, gadgetId, path));
  }

  listGatekeepers(): Promise<AdminGatekeeperInfo[]> {
    return this.#read("list connections", "List the workspace's connections", {},
        view => view.listGatekeepers());
  }

  listObservers(): Promise<AdminObserver[]> {
    return this.#read("list observers", "List the collaborators verified as observers", {},
        view => view.listObservers());
  }

  listObserverRequirements(grant: CollaboratorGrant): Promise<ObserverBindingNeed[]> {
    return this.#read("list observer requirements",
        "List what a recipient of a grant would have to be verified against", {Grant: grant},
        view => view.listObserverRequirements(grant));
  }

  listShareLinks(): Promise<ShareLinkInfo[]> {
    return this.#read("list share links", "List the workspace's active share links", {},
        view => view.listShareLinks());
  }

  listAutoApprovals(): Promise<AdminAutoApproval[]> {
    return this.#read("list auto-approvals", "List the workspace's auto-approval rules", {},
        view => view.listAutoApprovals());
  }

  listBlueprints(): Promise<BlueprintGadgetSummary[]> {
    return this.#read("list blueprints", "List the workspace's published blueprints", {},
        view => view.listBlueprints());
  }

  getDiagnostics(): Promise<AdminWorkspaceDiagnostics> {
    return this.#read("read diagnostics", "Read the workspace's operational state", {},
        view => view.getDiagnostics());
  }

  [Symbol.dispose](): void {
    this.#reads[Symbol.dispose]();
    this.#view[Symbol.dispose]();
  }
}

/** A view a session opened of a user's account: each of its reads, observed as the session's are. */
@validateRpc()
class AdminUserReads extends RpcTarget implements AdminUserView {
  #reads: ObservedReads;
  #view: RpcStub<AdminUserView>;
  #expiresAt: number;

  constructor(reads: ObservedReads, view: RpcStub<AdminUserView>, expiresAt: number) {
    super();
    this.#reads = reads;
    this.#view = view;
    this.#expiresAt = expiresAt;
  }

  // One read of the view, as AdminWorkspaceReads makes one.
  #read<T>(phrase: string, intro: string, call: (view: RpcStub<AdminUserView>) => Promise<T>)
      : Promise<T> {
    return this.#reads.read({title: `Admin view: ${phrase}`,
        intro: `${intro}, through an admin view of a user's account.`,
        expiresAt: this.#expiresAt}, () => call(this.#view));
  }

  describe(): Promise<AdminUserDescription> {
    return this.#read("describe the account", "Read the account's profile and what it holds",
        view => view.describe());
  }

  listWorkspaces(): Promise<AdminUserWorkspace[]> {
    return this.#read("list the account's workspaces", "List the workspaces the account lists",
        view => view.listWorkspaces());
  }

  listConnectedAccounts(): Promise<AdminUserConnectedAccount[]> {
    return this.#read("list connected accounts", "List the user's connected accounts",
        view => view.listConnectedAccounts());
  }

  listModels(): Promise<AdminUserModels> {
    return this.#read("list models", "List the models the user added and chose",
        view => view.listModels());
  }

  listSessions(): Promise<AdminUserSessions> {
    return this.#read("list sessions", "List the account's sign-in sessions",
        view => view.listSessions());
  }

  listBlueprints(): Promise<AdminUserBlueprint[]> {
    return this.#read("list the account's blueprints", "List the blueprints the account holds",
        view => view.listBlueprints());
  }

  getDiagnostics(): Promise<AdminUserDiagnostics> {
    return this.#read("read the account's diagnostics", "Read the account's operational state",
        view => view.getDiagnostics());
  }

  [Symbol.dispose](): void {
    this.#reads[Symbol.dispose]();
    this.#view[Symbol.dispose]();
  }
}

/** How long a delivery waits to be authorized and answered before it counts as failed. */
const WATCHER_CALL_MS = 10_000;

/** Props of an AdminReportHookController. */
export type AdminReportHookProps = {
  /** The watcher's key in the feedback report store, random for each one bound. */
  key: string;
  /** The deployment admin whose connection bound it: the owner of the workspace it delivers to. */
  userId: string;
};

/**
 * One watcher of the admin connection (AdminBinding.watchFeedbackReports()): the Workshop enables
 * and disables it, and the feedback report store delivers its events through it. A loopback
 * entrypoint rather than the facet, since removing a connection deletes the facet in the same turn
 * as it fires the unawaited disable(). It holds no Admin API, and an event is ids and labels only.
 */
@validateRpc()
export class AdminReportHookController
    extends WorkerEntrypoint<Cloudflare.Env, AdminReportHookProps>
    implements HookController<NativeRpcTarget & FeedbackReportWatcher> {
  /** Registers the watcher with the store, replacing what it was enabled with. Refused as
   * bindWatcher() is (`off` while the deployment takes no feedback reports, `notAdmin` for an owner
   * who is no deployment admin, ADMIN_CONNECTION_OFF while the connection is turned off), since
   * none of its events would be delivered: disable() still forgets it. */
  async enable(initiator: Fetcher<HookInitiator<NativeRpcTarget & FeedbackReportWatcher>>,
               _target: HookTargetMetadata): Promise<void> {
    requireFeedbackReportsOn(this.env);
    if (!isDeploymentAdmin(this.env, this.ctx.props.userId)) {
      throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    }
    await requireConnectionOn(this.env);
    await this.ctx.exports.FeedbackReportsDurableObject.getByName("").registerWatcher(
        this.ctx.props.key, {userId: this.ctx.props.userId}, {
          // @ts-expect-error A loopback entrypoint is the store's delivery stub, which the kit
          //     types as a stub to an RpcTarget.
          delivery: this.ctx.exports.AdminReportHookController({props: this.ctx.props}),
          initiator,
        });
  }

  /** Forgets the watcher, and ends its queued deliveries. */
  async disable(): Promise<void> {
    await this.ctx.exports.FeedbackReportsDurableObject.getByName("").unregisterWatcher(
        this.ctx.props.key);
  }

  /**
   * Delivers `event` to one firing of the watcher: nothing while the connection's owner is no
   * deployment admin, the connection is turned off or feedback reports are, and otherwise once the
   * firing's queue has authorized the event as an observation of restricted data, which marks
   * the workspace as a read through the connection does. A refused observation calls nothing, and
   * is retried, as is an attempt that has not finished within WATCHER_CALL_MS, which is not waited
   * for: a stalled authorization fails it as a watcher that does not answer does, and calls
   * nothing once it is past.
   */
  async deliver(callback: RpcStub<FeedbackReportWatcher>, approvalQueue: RpcStub<ApprovalQueue>,
                event: FeedbackReportEvent): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let past = false;
    try {
      await Promise.race([this.#attempt(callback, approvalQueue, event, () => past),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            past = true;
            reject(new Error("The feedback report event was not delivered in time."));
          }, WATCHER_CALL_MS);
        })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #attempt(callback: RpcStub<FeedbackReportWatcher>, approvalQueue: RpcStub<ApprovalQueue>,
                 event: FeedbackReportEvent, past: () => boolean): Promise<void> {
    if (!await this.#allowed()) return;
    let rendered = buildDescription("Receive a feedback report event: its kind, the report's id " +
        "and what the write was, with no text.")
        .inline("Event", event.kind === "changed" ? `changed (${event.change})` : event.kind)
        .inline("Report", event.reportId);
    let {description, fields} = rendered.finish();
    await approvalQueue.authorizeObservation({
      title: "Receive a feedback report event", description, ...(fields ? {fields} : {}),
      subresources: [GLOBAL_SUBRESOURCE_ID], containsRestrictedData: true,
    });
    // Asked again: authorizing can wait on collaborators' checks.
    if (!await this.#allowed() || past()) return;
    await callback.feedbackReportEvent(event);
  }

  // Whether feedback reports are on, the connection's owner is a deployment admin and the
  // connection is on.
  async #allowed(): Promise<boolean> {
    return feedbackReportsEnabled(this.env) && isDeploymentAdmin(this.env, this.ctx.props.userId) &&
        adminConnectionEnabled(await readAdminConfig(this.env));
  }
}
