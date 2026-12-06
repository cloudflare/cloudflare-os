// The admin connection's actions: what an agent asks of the deployment through it, a write to a
// workspace, a request for access to its content, or a write to an issue report. Each is queued
// when the AdminBinding method that asks for it is called, and made only once it is approved, as
// one call on an Admin API acting as the workspace's owner through the connection.

import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import {
  ActionApplyError, ActionOutcomeUnknownError, type ActionPresentation, type BoundActionSet,
  defineActions,
} from "@gadgets/gatekeeper-kit/actions";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_CONNECTION_ID, ADMIN_GRANT_ERROR_CODES, ISSUE_REPORT_ERROR_CODES,
  type AdminApi, type AdminWriteAction, type AdminWriteArgs, type IssueReportStatus,
  getAdminAccessErrorCode, getAdminGrantErrorCode, getIssueReportErrorCode,
} from "@gadgets/workshop-shared/api";

/** A write to make, as AdminBinding.writeWorkspace() takes it once its arguments are checked. */
export type WritePayload = {
  workspaceId: string; action: AdminWriteAction; args: AdminWriteArgs; reason: string;
};

/** A content access request to make, as AdminBinding.requestContentAccess() takes it. */
export type ContentRequestPayload = { workspaceId: string; reason: string };

/** An entry to write in an issue report's thread, its text checked. */
export type ReportEntryPayload = { reportId: string; text: string };

/** A status to set on an issue report. */
export type ReportStatusPayload = { reportId: string; status: IssueReportStatus };

/** A claim or a release of an issue report, for the workspace's owner. */
export type ReportAssignmentPayload = { reportId: string; assignment: "claim" | "release" };

/** The payload of each action kind. */
export type AdminActions = {
  workspaceWriteRequest: WritePayload;
  contentAccessRequest: ContentRequestPayload;
  issueReportReply: ReportEntryPayload;
  issueReportNote: ReportEntryPayload;
  issueReportStatus: ReportStatusPayload;
  issueReportAssignment: ReportAssignmentPayload;
};

/** The Admin API as an approved action uses it: the one method its kind calls. */
export type ActionAdminApi = Pick<AdminApi, "writeWorkspace" | "requestContentAccess" |
    "addIssueReportEntry" | "setIssueReportStatus" | "claimIssueReport" | "releaseIssueReport">;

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
 * list it, a request for it is already pending, or too many are; for a write to an issue report,
 * the deployment takes no issue reports (an action queued before that changed), there is no such
 * report, its thread is full of the connection's entries, or another admin holds it.
 */
export const TERMINAL_REFUSALS: ReadonlySet<string> = new Set([
  ADMIN_ACCESS_ERROR_CODES.writesOff,
  ADMIN_ACCESS_ERROR_CODES.workspaceNotFound,
  ADMIN_ACCESS_ERROR_CODES.contentOff,
  ADMIN_GRANT_ERROR_CODES.workspaceUnlisted,
  ADMIN_GRANT_ERROR_CODES.requestPending,
  ADMIN_GRANT_ERROR_CODES.tooManyRequests,
  ISSUE_REPORT_ERROR_CODES.off,
  ISSUE_REPORT_ERROR_CODES.notFound,
  ISSUE_REPORT_ERROR_CODES.threadFull,
  ISSUE_REPORT_ERROR_CODES.assigned,
]);

// What a report write whose outcome nobody knows says: its record is the report's thread, since
// the audit log keeps none of them.
const REPORT_OUTCOME_UNKNOWN = "The Admin API did not say whether this was done. Read the " +
    "issue report's thread before rejecting this action.";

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
 *     call may have been carried out, so an ActionOutcomeUnknownError with `unknown`, which says
 *     where to look, and which is never run again.
 */
export function classifyApplyFailure(error: unknown, unknown = OUTCOME_UNKNOWN): unknown {
  let code = getAdminGrantErrorCode(error) ?? getAdminAccessErrorCode(error) ??
      getIssueReportErrorCode(error);
  if (code !== undefined && TERMINAL_REFUSALS.has(code)) {
    return new ActionApplyError(`${error instanceof Error ? error.message : code} ${NOT_RUN_AGAIN}`,
        { cause: error });
  }
  if (code === ADMIN_ACCESS_ERROR_CODES.notAdmin) return error;
  return new ActionOutcomeUnknownError(unknown, { cause: error });
}

// Makes an action's one call on an Admin API opened for it now. One that does not open (the owner
// was demoted, the connection turned off) refuses before any call, so the action stays pending.
async function callAdminApi(host: AdminActionHost,
                            call: (admin: ActionAdminApi) => Promise<unknown>,
                            unknown = OUTCOME_UNKNOWN): Promise<void> {
  let admin = await host.openAdminApi();
  try {
    await call(admin);
  } catch (error) {
    throw classifyApplyFailure(error, unknown);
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

// A write to an issue report's thread: the report it is made on and what it says, both shown.
function entryCard(title: string, intro: string, {reportId, text}: ReportEntryPayload)
    : ActionPresentation {
  return card(title, buildDescription(intro).inline("Report", reportId).verbatim("Text", text));
}

/**
 * The action kinds. Unfenced: the authority is the owner's admin status and the connection's
 * switch, both checked at each apply, so there is no generation to pin.
 *
 * Each awaits its decision: a write or a request is in no read until it is applied. Each claims
 * before it applies, so that none runs twice: a second run would be a second write, a second
 * request or a second entry. A write to a workspace, a content request and a reply to a reporter
 * are never approved by a rule; a note, a status and an assignment, which stay among the
 * deployment's admins, may be. Auto-approval rules are stored under a kind's tag, so a tag is
 * never renamed or reused.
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

  issueReportReply: {
    kind: { tag: "issue-report-reply", label: "Reply to an issue report's reporter" },
    // Never auto-approved: a reply reaches the report's reporter, who is no deployment admin, as
    // a message from this workspace's owner.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: payload => entryCard(`Reply to issue report ${payload.reportId}`,
        "Writes this reply in the report's thread as this workspace's owner, a deployment admin, " +
            "as soon as it is approved. The reporter reads it, and that it came through this " +
            "connection.", payload),
    apply: ({reportId, text}, host) =>
      callAdminApi(host, admin => admin.addIssueReportEntry(reportId, text, "public"),
          REPORT_OUTCOME_UNKNOWN),
  },

  issueReportNote: {
    kind: { tag: "issue-report-note", label: "Write an admins-only note on an issue report" },
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: payload => entryCard(`Add a note to issue report ${payload.reportId}`,
        "Writes this note in the report's thread as this workspace's owner, as soon as it is " +
            "approved. The deployment's admins read it; the reporter does not.", payload),
    apply: ({reportId, text}, host) =>
      callAdminApi(host, admin => admin.addIssueReportEntry(reportId, text, "admins"),
          REPORT_OUTCOME_UNKNOWN),
  },

  issueReportStatus: {
    kind: { tag: "issue-report-status", label: "Set an issue report's status" },
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: ({reportId, status}) => card(`Set issue report ${reportId} to ${status}`,
        buildDescription("Sets the report's status as this workspace's owner, as soon as it is " +
            "approved. The reporter sees a change of the status they read, with the owner's name." +
            (status === "closed"
              ? " A closed report takes no more replies or images from its reporter."
              : ""))
            .inline("Report", reportId)
            .inline("Status", status)),
    apply: ({reportId, status}, host) =>
      callAdminApi(host, admin => admin.setIssueReportStatus(reportId, status),
          REPORT_OUTCOME_UNKNOWN),
  },

  issueReportAssignment: {
    kind: { tag: "issue-report-assignment", label: "Claim or release an issue report" },
    autoApprovable: true,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: ({reportId, assignment}) => card(
        `${assignment === "claim" ? "Claim" : "Release"} issue report ${reportId}`,
        buildDescription(assignment === "claim"
            ? "Makes this workspace's owner the report's assignee, as soon as it is approved. It " +
              "takes the report from no other admin."
            : "Leaves the report with no assignee, as soon as it is approved, if this " +
              "workspace's owner holds it.")
            .inline("Report", reportId)),
    // A claim or a release another admin's hold makes moot (`assigned`) changes nothing and never
    // will, and is no failure: a rule approves these, and a failed one would hold back every later
    // action of the connection a rule applies until a person rejected it.
    apply: ({reportId, assignment}, host) => callAdminApi(host, async admin => {
      try {
        await (assignment === "claim" ? admin.claimIssueReport(reportId)
            : admin.releaseIssueReport(reportId));
      } catch (error) {
        if (getIssueReportErrorCode(error) !== ISSUE_REPORT_ERROR_CODES.assigned) throw error;
      }
    }, REPORT_OUTCOME_UNKNOWN),
  },
}, { fence: "none", vendorId: ADMIN_CONNECTION_ID });
