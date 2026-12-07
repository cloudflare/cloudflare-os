// The admin connection's two actions: what an agent asks of the deployment through it, a write to
// a workspace or a request for access to its content. Each is queued when AdminBinding's
// writeWorkspace() or requestContentAccess() is called, and made only once a person approves it,
// as one call on an Admin API acting as the workspace's owner through the connection.

import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import {
  ActionApplyError, ActionOutcomeUnknownError, type ActionPresentation, type BoundActionSet,
  defineActions,
} from "@gadgets/gatekeeper-kit/actions";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_CONNECTION_ID, ADMIN_GRANT_ERROR_CODES, type AdminApi,
  type AdminWriteAction, type AdminWriteArgs, getAdminAccessErrorCode, getAdminGrantErrorCode,
} from "@gadgets/workshop-shared/api";

/** A write to make, as AdminBinding.writeWorkspace() takes it once its arguments are checked. */
export type WritePayload = {
  workspaceId: string; action: AdminWriteAction; args: AdminWriteArgs; reason: string;
};

/** A content access request to make, as AdminBinding.requestContentAccess() takes it. */
export type ContentRequestPayload = { workspaceId: string; reason: string };

/** The payload of each action kind. */
export type AdminActions = {
  workspaceWriteRequest: WritePayload;
  contentAccessRequest: ContentRequestPayload;
};

/** The Admin API as an approved action uses it: the one method its kind calls. */
export type ActionAdminApi = Pick<AdminApi, "writeWorkspace" | "requestContentAccess">;

/** What the actions need of the facet they are bound to. */
export interface AdminActionHost {
  /**
   * The Admin API, acting as the workspace's owner through the admin connection. Refused, with
   * nothing called, while the owner is no deployment admin (`notAdmin`) or the deployment has the
   * connection turned off.
   */
  openAdminApi(): Promise<ActionAdminApi>;
}

/** The actions bound to one facet's journal. */
export type BoundAdminActions = BoundActionSet<AdminActions>;

/**
 * The coded refusals after which an action can never apply: the Admin API makes each before it
 * writes or files anything, and the action is not run again, even once what refused it has passed
 * (a pending request that was decided). For a write, writes are off or the id names no workspace;
 * for a content request, content access is off, the id is malformed or the directory does not
 * list it, a request for it is already pending, or too many are.
 */
export const TERMINAL_REFUSALS: ReadonlySet<string> = new Set([
  ADMIN_ACCESS_ERROR_CODES.writesOff,
  ADMIN_ACCESS_ERROR_CODES.workspaceNotFound,
  ADMIN_ACCESS_ERROR_CODES.contentOff,
  ADMIN_GRANT_ERROR_CODES.workspaceUnlisted,
  ADMIN_GRANT_ERROR_CODES.requestPending,
  ADMIN_GRANT_ERROR_CODES.tooManyRequests,
]);

const OUTCOME_UNKNOWN = "The Admin API did not say whether this was done. Check the deployment's " +
    "admin audit log before rejecting this action.";

// After a final refusal's own message: approving the action again only repeats it.
const NOT_RUN_AGAIN = "This action will not run again: reject it, and ask for a new one once " +
    "nothing refuses it.";

/**
 * What an action's handler throws for `error`, the rejection of its one call on the Admin API:
 *   - a coded refusal in TERMINAL_REFUSALS: an ActionApplyError with the refusal's message and
 *     NOT_RUN_AGAIN. Nothing was done and nothing will be.
 *   - the refusal of an owner who is no longer a deployment admin: `error` itself. Nothing was
 *     done, and the action is pending again, to be approved once they are an admin.
 *   - anything else (a broken call, an error with no code, a code this list does not know): the
 *     call may have been carried out, so an ActionOutcomeUnknownError, which is never run again.
 */
export function classifyApplyFailure(error: unknown): unknown {
  let code = getAdminGrantErrorCode(error) ?? getAdminAccessErrorCode(error);
  if (code !== undefined && TERMINAL_REFUSALS.has(code)) {
    return new ActionApplyError(`${error instanceof Error ? error.message : code} ${NOT_RUN_AGAIN}`,
        { cause: error });
  }
  if (code === ADMIN_ACCESS_ERROR_CODES.notAdmin) return error;
  return new ActionOutcomeUnknownError(OUTCOME_UNKNOWN, { cause: error });
}

// Makes an action's one call on an Admin API opened for it now. One that does not open (the owner
// was demoted, the connection turned off) refuses before any call, so the action stays pending.
async function callAdminApi(host: AdminActionHost,
                            call: (admin: ActionAdminApi) => Promise<unknown>): Promise<void> {
  let admin = await host.openAdminApi();
  try {
    await call(admin);
  } catch (error) {
    throw classifyApplyFailure(error);
  }
}

// A card: its title on one line, the builder's text and fields, and nothing to revert.
function card(title: string, rendered: ReturnType<typeof buildDescription>): ActionPresentation {
  return { title: sanitizeTitle(title), ...rendered.finish(), implementsRevert: false };
}

// What each write does, as its card's title says it.
const WRITE_TITLES: Record<AdminWriteAction, (workspaceId: string) => string> = {
  stopAgent: workspaceId => `Stop an agent in workspace ${workspaceId}`,
  restartWorkspace: workspaceId => `Restart workspace ${workspaceId}`,
};

/**
 * The two action kinds. Unfenced: the authority is the owner's admin status and the connection's
 * switch, both checked at each apply, so there is no generation to pin.
 *
 * Both await their decision: a write or a request is in no read until it is applied. Both claim
 * before they apply, so that neither runs twice: a second run would be a second write or a second
 * request. Auto-approval rules are stored under a kind's tag, so a tag is never renamed or reused.
 */
export const ADMIN_ACTIONS = defineActions<AdminActionHost, AdminActions>({
  workspaceWriteRequest: {
    kind: { tag: "workspace-write-request", label: "Write to a workspace as a deployment admin" },
    // Never auto-approved (write-gatekeeper rule 4: one kind covers every write an admin can
    // make): once approved it runs at once, as a deployment admin, in another workspace. The
    // person who approves this card is the one check between an agent and that workspace.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: ({ workspaceId, action, args, reason }) => card(WRITE_TITLES[action](workspaceId),
        buildDescription("Makes this write as this workspace's owner, a deployment admin, as " +
            "soon as it is approved. Its reason goes to the deployment's admin audit log, which every admin " +
            "reads, not to that workspace, whose members see only what the write does.")
            .inline("Workspace", workspaceId)
            .inline("Action", action)
            .json("Arguments", args)
            .verbatim("Reason", reason)),
    apply: ({ workspaceId, action, args, reason }, host) =>
      callAdminApi(host, admin => admin.writeWorkspace(workspaceId, action, args, reason)),
  },

  contentAccessRequest: {
    kind: {
      tag: "content-access-request",
      label: "Ask the deployment's admins for access to a workspace's content",
    },
    // Never auto-approved (write-gatekeeper rule 7): it asks for access to a workspace's content.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: ({ workspaceId, reason }) => card(
        `Ask for access to the content of workspace ${workspaceId}`,
        buildDescription("Files a request as this workspace's owner, a deployment admin, as " +
            "soon as this is approved. Another deployment admin, who was not a member of this " +
            "workspace when the request was filed, must then approve it in the admin panel's " +
            "audit log; any deployment admin, the owner included, can deny it there. Once " +
            "approved, admins can read that workspace's chats and files for a time. Its reason " +
            "goes to the deployment's admin audit log, not to that workspace's members.")
            .inline("Workspace", workspaceId)
            .verbatim("Reason", reason)),
    apply: ({ workspaceId, reason }, host) =>
      callAdminApi(host, admin => admin.requestContentAccess(workspaceId, reason)),
  },
}, { fence: "none", vendorId: ADMIN_CONNECTION_ID });
