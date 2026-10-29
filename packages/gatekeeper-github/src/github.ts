import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint, restore } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import {
  ApprovalQueue,
  stripTrailingSlashes,
  workerVersionTag,
  type AccountDescription,
  type ActionDescription,
  type ActionKind,
  type ConnectHandoff,
  type Cursor,
  type Gatekeeper,
  type GatekeeperConnectCallback,
  type GatekeeperConnectOptions,
  type GatekeeperUser,
  type GatekeeperUserVerifier,
  type GatekeeperVendor as GatekeeperVendorIface,
  type GitCache,
  type GitOid,
  type GitPullHints,
  type GitPullTransfer,
  type ObservationDescription,
  type ResourceConfiguratorFrame,
  type ResourceDescription,
  type SupportedResource,
  type VendorDescription,
  resourceTypeUrlPattern,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  ActionDescriptionBuilder, buildDescription, codeSpan, sanitizeTitle, type RenderedDescription,
} from "@gadgets/gatekeeper-kit/action-description";
import { KvTtlCache } from "@gadgets/gatekeeper-kit/cache";
import { connectHandoffPageHtml, htmlResponse } from "@gadgets/gatekeeper-kit/connect-pages";
import {
  clearCredentialExpiryLatch, notifyCredentialsExpiredOnce,
} from "@gadgets/gatekeeper-kit/credential-expiry";
import { commitStagedCredentials, stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { CredentialCoordinator, type RejectionVerdict } from "@gadgets/gatekeeper-kit/credentials";
import {
  CREDENTIALS_EXPIRED_MESSAGE,
  GitHubApi,
  GitHubApiError,
  exchangeAuthCode,
  refreshGitHubGrant,
  revokeOAuthToken,
  GitHubRequestSkippedError,
  GitHubTransportError,
  graphqlErrorStatus,
  isConnectionExpired,
  isTransientRefreshFailure,
  isGraphqlRateLimitError,
  parseRetryAfterAt,
  withAccountApi,
  type GitHubOAuthGrant,
  type ConditionalRequestResult,
  type GitHubCheckAnnotationResponse,
  type GitHubCompareResponse,
  type GitHubIssueCommentResponse,
  type GitHubIssueResponse,
  type GitHubLabelResponse,
  type GitHubGraphqlResult,
  type GitHubPullFileResponse,
  type GitHubPullRequestResponse,
  type GitHubPullRequestReviewCommentResponse,
  type GitHubPullRequestReviewResponse,
  type GitHubRepoResponse,
  type GitHubWorkflowJobResponse,
  type GitHubWorkflowRunResponse,
  type PinnedRepo,
} from "./github-api";
import { getBasePath, getBaseUrl, webhookOrigin, type Env } from "./github-env";
import {
  ACTIONS_APP_SLUG,
  MAX_CHECK_ENTRIES,
  MAX_PULL_COMMITS,
  PENDING_DEPLOYMENT_QUERY,
  ROLLUP_QUERY,
  absencePhaseOf,
  actionsJobIdOf,
  annotationOf,
  checkRunDetailsOf,
  checkRunIdOfUrl,
  countStates,
  countsFromRollup,
  entryName,
  hasWorkflowFiles,
  jobSummaryOf,
  leftOutPhases,
  mergeStateOf,
  normalizeGitHubLogLine,
  parseCiId,
  pendingDeploymentOf,
  queuedCommitChecks,
  rollupEntryOf,
  rollupPhaseOf,
  rollupStateOf,
  workflowRunDetailsOf,
  workflowRunStatusFilter,
  workflowRunSummaryOf,
  type GqlDeploymentRequest,
  type GqlRollupData,
  type RollupEntry,
} from "./github-ci";
import {
  HOOKS_NOT_CONFIGURED, handleWebhookRequest,
  type GitHubEventHookTarget, type GitHubHookDelivery, type GitHubHookParams,
} from "./github-hooks";
import type { GitHubWebhookEvent } from "./github-webhook-events";
import { assertIssueSearchResultsInRepo, buildIssueSearchQuery } from "./github-search";
import { normalizeMilestone } from "./github-planning";
import { projectFields } from "./github-project-api";
import { issueProjectField, issueProjectValues, projectFieldValue, projectInput, sameProjectInput, validateProjectInput, writeProjectField } from "./github-project-edit";
import type { GitHubIssueProjectField, GitHubProjectFieldInput } from "./types";
import { PlanningCursor } from "./github-planning-cursor";
import { parseRepoSubresource, repoSubresourceId } from "./repo-subresources";
import {
  MAX_DIFF_BLOB_BYTES,
  changedPathsBetweenTrees,
  diffGitTrees,
  parseGitTreePayload,
  parseUnifiedPatch,
  type TreeDiffSource,
} from "@gadgets/gatekeeper-kit/git-diff";
import {
  AppliedPushLog, CiLogCache, CiLogTooLargeError, EMPTY_CI_LOG, pageCiLog, readCiLog,
  validateCiLogOptions, withinCiStartWindow,
} from "@gadgets/gatekeeper-kit/ci";
import { SessionGitCache } from "@gadgets/gatekeeper-kit/cursors";
import {
  advertisePages,
  bufferedGitObject,
  commitIdsOfSummary,
  gitObjectBytes,
  isCommitOid,
  parseGitCommitPayload,
} from "@gadgets/gatekeeper-kit/git-objects";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { startGitPull } from "@gadgets/gatekeeper-kit/git-pull-transfer";
import {
  GitRefUpdateRejectedError,
  ZERO_OID,
  emptyPackBytes,
  pushGitRefUpdate,
  simulateBranchHead,
  validateBranchName,
} from "@gadgets/gatekeeper-kit/git-transport";
import {
  actorFromUser,
  commitDetailsFromGitObject,
  commitIdsOfPullSummary,
  normalizeBranchSummary,
  normalizeCommitDetails,
  normalizeCommitSummary,
  normalizeTagSummary,
  parseDate,
} from "./git-commits";
import GITHUB_LOGO_SVG from "./github-logo.svg";
import type {
  GitHubActor,
  GitHubAnnotation,
  GitHubBranchFilter,
  GitHubBranchSummary,
  GitHubCheckRun,
  GitHubCheckRunDetails,
  GitHubCheckRunSummary,
  GitHubCheckState,
  GitHubCommitChecks,
  GitHubCommitDetails,
  GitHubCommitFilter,
  GitHubCommitSummary,
  GitHubCreateIssueOptions,
  GitHubCreatePullRequestOptions,
  GitHubDiffCommentTarget,
  GitHubDiffThread,
  GitHubDiscussionEntry,
  GitHubDraftDiffComment,
  GitHubEvent,
  GitHubEventKind,
  GitHubEventReview,
  GitHubIssue,
  GitHubIssueDetails,
  GitHubIssueFilter,
  GitHubIssueSearch,
  GitHubIssueState,
  GitHubIssueSummary,
  GitHubLabel,
  GitHubMilestone,
  GitHubMilestoneFilter,
  GitHubProjectItem,
  GitHubProjectFieldValue,
  GitHubLogOptions,
  GitHubLogPage,
  GitHubPageOptions,
  GitHubPullRequest,
  GitHubPullRequestBranchRef,
  GitHubPullRequestDetails,
  GitHubPullRequestChecks,
  GitHubPullRequestDiff,
  GitHubPullRequestDiffFile,
  GitHubPullRequestEvent,
  GitHubPullRequestFilter,
  GitHubPullRequestMergeOptions,
  GitHubPullRequestReviewDraft,
  GitHubPullRequestRevision,
  GitHubPullRequestSearch,
  GitHubPullRequestSummary,
  GitHubRepo as GitHubRepoSession,
  GitHubRepoMetadata,
  GitHubRepoRef,
  GitHubReviewDecision,
  GitHubSubmittedDiffComment,
  GitHubSubscribeOptions,
  GitHubTagSummary,
  GitHubWorkflowRun,
  GitHubWorkflowRunDetails,
  GitHubWorkflowRunFilter,
  GitHubWorkflowRunSummary,
} from "./types";
import TYPES_CODE from "./types.txt";
import PROJECT_TYPES_CODE from "./project-types.txt";
import { GitHubProjectGatekeeper } from "./github-project";
import { parseProjectUrl } from "./github-project-api";
import { GitHubProjectConfiguratorUI } from "./github-project-configurator";
import GITHUB_PROJECT_CONFIGURATOR_HTML from "./generated/github-project-configurator-ui.txt";
export { GitHubProjectGatekeeper };

import {
  GitHubIssueConfiguratorUI,
  GitHubPullRequestConfiguratorUI,
  GitHubRepoConfiguratorUI,
  type GitHubApiRunner,
} from "./github-configurators";
import GITHUB_ISSUE_CONFIGURATOR_HTML from "./generated/github-issue-configurator-ui.txt";
import GITHUB_PULL_REQUEST_CONFIGURATOR_HTML from "./generated/github-pull-request-configurator-ui.txt";
import GITHUB_REPO_CONFIGURATOR_HTML from "./generated/github-repo-configurator-ui.txt";
import { obsContext } from "./observability.js";

export { GitHubHookController, GitHubHookDriver } from "./github-hooks";

const VENDOR_ID = "github";

const logger = obsContext.createLogger({
  component: "gatekeeper.github", vendorId: VENDOR_ID,
});

type StoredNonce = {
  value: string;
  expiresAt: number;
  stage: "initiation" | "oauth";
  /**
   * Set when this flow reconnects an existing account, so its grant is staged rather than made
   * live. The mode travels with the flow instead of living on the account: committing one
   * reconnect while another is in flight must not change how that other flow lands.
   */
  reconnect?: true;
};

type ResourceKind = "repo" | "issue" | "pull";
type EntityKind = "issue" | "pull";

type GitHubGatekeeperImplProps = {
  userObjectId: string;
  resourceKind: ResourceKind;
  owner: string;
  repo: string;
  issueNumber?: number;
};

type Cached<T> = {
  fetchedAt: number;
  value: T;
  etag?: string;
  generation: number;
};

type CachedIssueSearchResult = {
  html_url: string;
  summary: GitHubIssueSummary;
};

type GitHubDiscussionCommentEntry = Extract<GitHubDiscussionEntry, { kind: "comment" }>;

/**
 * A review as a cached page of `GET /pulls/{n}/reviews` holds it: without its diff comments,
 * which are attached on every read (see `#getDiscussionReviewPage`).
 */
type CachedDiscussionReview = Omit<Extract<GitHubDiscussionEntry, { kind: "review" }>, "diffComments">;

type StoredCommentCacheState = {
  depth: number;
  freshness: number;
  exhausted: boolean;
  chunkSize?: number;
  ids: string[];
};

type StoredDiscussionCommentState = StoredCommentCacheState;

type StoredPullReviewCommentState = StoredCommentCacheState;

type StoredViewer = {
  actor: GitHubActor;
  fetchedAt: number;
};

type StoredProvisionalResource = {
  kind: EntityKind;
  realId?: string;
};

/**
 * GraphQL review-thread cooldowns, keyed by the credential connection GitHub limited (a reconnect
 * may sign in as another GitHub user, whose quota is its own): when to retry (epoch ms), and how
 * many limits in a row gave no deadline, which sets the backoff.
 */
type StoredGraphqlCooldowns = Record<string, { retryAt: number; strikes: number }>;

type StoredActionState = "staged" | "pending" | "approved" | "rejected";

type AssignmentRevertInfo =
  | { type: "milestoneAssignment"; before: number | null; after: number | null; reverted?: boolean }
  | { type: "assigneeAssignment"; before: string[]; after: string[]; reverted?: boolean };

type GitHubRevertInfo =
  | { type: "projectFieldAssignment"; before: GitHubProjectFieldInput | null; after: GitHubProjectFieldInput | null; reverted?: boolean }
  | AssignmentRevertInfo
  | {
      type: "issueComment";
      commentId: number;
    }
  | {
      type: "reviewComment";
      commentId: number;
    };

type BaseAction = {
  approvalId: number;
  submittedAt: number;
  owner: string;
  repo: string;
};

type CreateIssueAction = BaseAction & {
  type: "createIssue";
  provisionalId: string;
  options: GitHubCreateIssueOptions;
};

type CreatePullRequestAction = BaseAction & {
  type: "createPullRequest";
  provisionalId: string;
  options: GitHubCreatePullRequestOptions;
};

type BaseEntityAction = BaseAction & {
  targetKind: EntityKind;
  targetId: string;
};

type SetTitleAction = BaseEntityAction & {
  type: "setTitle";
  title: string;
  previousTitle: string;
};

type SetBodyAction = BaseEntityAction & {
  type: "setBody";
  bodyMarkdown: string;
  previousBodyMarkdown: string;
};

type AddLabelsAction = BaseEntityAction & {
  type: "addLabels";
  labels: string[];
  previousLabels: string[];
};

type RemoveLabelsAction = BaseEntityAction & {
  type: "removeLabels";
  labels: string[];
  previousLabels: string[];
};

type SetMilestoneAction = BaseEntityAction & {
  type: "setMilestone";
  milestone: GitHubMilestone | null;
  previousMilestone: number | null;
};

type SetProjectFieldAction = BaseEntityAction & {
  type: "setProjectField";
  projectId: string;
  itemId: string;
  field: GitHubIssueProjectField;
  value: GitHubProjectFieldInput | null;
  previousValue: GitHubProjectFieldInput | null;
};

type SetAssigneesAction = BaseEntityAction & {
  type: "setAssignees";
  assignees: string[];
  previousAssignees: string[];
};

type ChangeStateAction = BaseEntityAction & {
  type: "changeState";
  state: GitHubIssueState;
  reason?: "completed" | "notPlanned";
  previousState: GitHubIssueState;
  previousReason?: "completed" | "notPlanned";
};

type PostCommentAction = BaseEntityAction & {
  type: "postComment";
  bodyMarkdown: string;
  provisionalCommentId: string;
};

type StoredDraftDiffComment = GitHubDraftDiffComment & {
  provisionalCommentId: string;
};

type PostReviewAction = BaseAction & {
  type: "postReview";
  pullId: string;
  provisionalReviewId: string;
  review: Omit<GitHubPullRequestReviewDraft, "diffComments"> & {
    diffComments?: StoredDraftDiffComment[];
  };
};

type ReplyToDiffCommentAction = BaseAction & {
  type: "replyToDiffComment";
  pullId: string;
  commentId: string;
  bodyMarkdown: string;
  provisionalCommentId: string;
};

/**
 * A queued merge, bound at queue time to the head it was approved against (`expectedHeadSha`,
 * sent as the merge's `sha`), so commits pushed in between never merge unreviewed.
 */
type MergePullRequestAction = BaseAction & {
  type: "mergePullRequest";
  pullId: string;
  options?: GitHubPullRequestMergeOptions;
  expectedHeadSha: string;
  /** The head branch when it lives in this repo (not a fork): the branch queued pushes move. */
  headBranch: string | null;
};

/**
 * A queued git push (see `GitHubRepo.push()`). The expected remote ref state is bound at queue
 * time: what the user approves is "move `branch` from `expectedOldSha` to `newSha`", not "move
 * `branch` from wherever it is by then" -- apply enforces `expectedOldSha` via receive-pack's
 * old-sha compare-and-swap, so a branch that moved between approval and apply fails cleanly
 * instead of being clobbered. `expectedOldSha` doubles as the revert target (`ZERO_OID` means
 * the push creates the branch, and revert deletes it).
 */
type PushAction = BaseAction & {
  type: "push";
  branch: string;
  expectedOldSha: string;
  newSha: string;
  force: boolean;
  /**
   * Whether `branch` was the repository's default branch or a protected branch when the push was
   * queued. Such a push skips the review a merge gets, so it never applies without a person.
   * Optional because older stored records lack it; absent counts as gated.
   */
  gatedBranch?: boolean;
};

type GitHubAction =
  | CreateIssueAction
  | CreatePullRequestAction
  | SetTitleAction
  | SetBodyAction
  | AddLabelsAction
  | RemoveLabelsAction
  | ChangeStateAction
  | SetMilestoneAction
  | SetProjectFieldAction
  | SetAssigneesAction
  | PostCommentAction
  | PostReviewAction
  | ReplyToDiffCommentAction
  | MergePullRequestAction
  | PushAction;

// Apply replaces `#~N` in a Markdown body with the GitHub number of the issue or pull request
// created in this workspace as `~N`. Both name the same thing, so the body shown stays the body
// sent, but the approver is told the number will change.
const PROVISIONAL_REFERENCE = /#~\d+/;

function noteReferenceRewrite(builder: ActionDescriptionBuilder, ...bodies: (string | undefined)[]):
    ActionDescriptionBuilder {
  return bodies.some(body => body !== undefined && PROVISIONAL_REFERENCE.test(body))
    ? builder.prose(
      "References like #~N to issues or pull requests created in this workspace are replaced " +
      "with their GitHub numbers when applied.")
    : builder;
}

// The label set a `removeLabels` apply writes with `setLabels`: the labels staged in
// `previousLabels` minus the removed ones, compared case-insensitively.
function remainingLabels(action: RemoveLabelsAction): string[] {
  return action.previousLabels.filter(
    label => !action.labels.some(removed => removed.toLowerCase() === label.toLowerCase()));
}

/**
 * The approver-facing text for a staged action, rendered from the payload that will be applied so
 * every body, title, label and commit message the agent wrote is there to read in full. A push is
 * the one action whose content (git objects) cannot be shown as text, so its description is a
 * summary and never claims to be complete. Prose interpolates only the gatekeeper's logical ids
 * and the bound repository; agent arguments, enums included, sit in fields or code spans.
 */
function describeGitHubAction(action: GitHubAction): RenderedDescription {
  const repo = `${action.owner}/${action.repo}`;
  switch (action.type) {
    case "createIssue": {
      const { options } = action;
      return noteReferenceRewrite(buildDescription(`Create a new issue in ${repo}.`)
        .inline("Provisional ID", action.provisionalId)
        .inline("Title", options.title)
        .verbatim("Body", options.bodyMarkdown ?? "", "markdown")
        .list("Labels", options.labels ?? [])
        .list("Assignees", options.assignees ?? []), options.bodyMarkdown)
        .finish();
    }
    case "createPullRequest": {
      const { options } = action;
      return noteReferenceRewrite(buildDescription(
        `Create a new ${options.draft ? "draft " : ""}pull request in ${repo}.`)
        .inline("Provisional ID", action.provisionalId)
        .inline("Title", options.title)
        .inline("Head branch", options.head)
        .inline("Base branch", options.base)
        .verbatim("Body", options.bodyMarkdown ?? "", "markdown"), options.bodyMarkdown)
        .finish();
    }
    case "setTitle":
      return buildDescription(`Change the title of #${action.targetId}.`)
        .inline("Current title", action.previousTitle)
        .inline("New title", action.title)
        .finish();
    case "setBody":
      return noteReferenceRewrite(
        buildDescription(`Replace the Markdown body of #${action.targetId}.`)
          .verbatim("New body", action.bodyMarkdown, "markdown"), action.bodyMarkdown)
        .finish();
    case "setProjectField":
      return buildDescription(`Change a project field of #${action.targetId}.`)
        .inline("Project ID", action.projectId)
        .inline("Item ID", action.itemId)
        .inline("Field", `${action.field.name} (${action.field.id})`)
        .verbatim("Previous value", JSON.stringify(action.previousValue))
        .verbatim("New value (null clears)", JSON.stringify(action.value))
        .verbatim("Field options / iterations", JSON.stringify(action.field))
        .finish();
    case "setMilestone":
      return buildDescription(`Replace the milestone of #${action.targetId}.`)
        .inline("Previous milestone", action.previousMilestone === null ? "None" : String(action.previousMilestone))
        .inline("New milestone", action.milestone ? `#${action.milestone.number}: ${action.milestone.title}` : "None")
        .finish();
    case "setAssignees":
      return buildDescription(`Replace all assignees of #${action.targetId} with the following set.`)
        .list("Previous assignees", action.previousAssignees)
        .list("New assignees (empty clears all)", action.assignees)
        .finish();
    case "addLabels":
      return buildDescription(`Add labels to #${action.targetId}.`)
        .list("Labels", action.labels)
        .finish();
    case "removeLabels":
      return buildDescription(
        `Remove labels from #${action.targetId} by replacing its labels with the resulting set ` +
        "below, computed from its labels when this was staged. Any label added after this was " +
        "staged is removed too, and any other label removed since is added back.")
        .list("Remove", action.labels)
        .list("Resulting labels", remainingLabels(action))
        .finish();
    case "changeState": {
      if (action.state !== "closed") {
        return buildDescription(`Reopen #${action.targetId}.`).finish();
      }
      const builder = buildDescription(`Close #${action.targetId}.`);
      if (action.reason) builder.inline("Reason", action.reason);
      return builder.finish();
    }
    case "postComment":
      return noteReferenceRewrite(
        buildDescription(`Post a new Markdown comment on #${action.targetId}.`)
          .verbatim("Comment", action.bodyMarkdown, "markdown"), action.bodyMarkdown)
        .finish();
    case "postReview": {
      const { review } = action;
      const builder = buildDescription(`Submit a review for pull request #${action.pullId}.`)
        .inline("Decision", review.decision)
        .inline("Reviewed head", review.revision.headSha)
        .verbatim("Body", review.bodyMarkdown ?? "", "markdown");
      for (const [index, comment] of (review.diffComments ?? []).entries()) {
        const { target } = comment;
        // Every coordinate apply sends: a multi-line range carries its own start side.
        const where = target.subjectType === "file"
          ? `${target.path} (whole file)`
          : `${target.path}:${target.startLine !== undefined
            ? `${target.startLine}${target.startSide ? ` (${target.startSide})` : ""}-`
            : ""}${target.line} (${target.side})`;
        builder
          .inline(`Diff comment ${index + 1} on`, where)
          .inline(`Diff comment ${index + 1} provisional ID`, comment.provisionalCommentId)
          .verbatim(`Diff comment ${index + 1}`, comment.bodyMarkdown, "markdown");
      }
      return noteReferenceRewrite(builder, review.bodyMarkdown,
        ...(review.diffComments ?? []).map(comment => comment.bodyMarkdown)).finish();
    }
    case "replyToDiffComment":
      return noteReferenceRewrite(
        buildDescription(`Reply to a diff discussion thread on pull request #${action.pullId}.`)
          .inline("Thread", action.commentId)
          .inline("Provisional ID", action.provisionalCommentId)
          .verbatim("Reply", action.bodyMarkdown, "markdown"), action.bodyMarkdown)
        .finish();
    case "mergePullRequest": {
      const options = action.options ?? {};
      const builder = buildDescription(`Merge pull request #${action.pullId}.`)
        .inline("Head commit", action.expectedHeadSha);
      if (options.method !== undefined) builder.inline("Method", options.method);
      if (options.commitTitle !== undefined) builder.verbatim("Commit title", options.commitTitle);
      if (options.commitMessage !== undefined) {
        builder.verbatim("Commit message", options.commitMessage);
      }
      return builder.finish();
    }
    case "push": {
      const creating = action.expectedOldSha === ZERO_OID;
      const description = creating
        ? `Push commit ${codeSpan(action.newSha)} to ${repo}, ` +
          `creating branch ${codeSpan(action.branch)}.`
        : `Push commit ${codeSpan(action.newSha)} to branch ${codeSpan(action.branch)} of ${repo}, ` +
          `moving the branch from its current head ${codeSpan(action.expectedOldSha)}.` +
          (action.force ? " This is a force push: it rewrites the branch's history." : "") +
          (action.gatedBranch === true
            ? ` Branch ${codeSpan(action.branch)} is the repository's default branch or a protected ` +
              `branch, the repository is empty, or GitHub could not be asked which.`
            : "");
      // The commits themselves cannot be reviewed as text here, so no completeness claim.
      return { description };
    }
  }
}

/**
 * The kind of each action, which users' auto-approval rules key on, so a tag must never change. A
 * force push has a kind of its own: enabling ordinary pushes does not let history be rewritten.
 */
const ACTION_KINDS = {
  createIssue: { tag: "github.createIssue", label: "Create issues" },
  createPullRequest: { tag: "github.createPullRequest", label: "Create pull requests" },
  setTitle: { tag: "github.setTitle", label: "Rename issues and pull requests" },
  setBody: { tag: "github.setBody", label: "Edit issue and pull request bodies" },
  setProjectField: { tag: "github.setProjectField", label: "Edit issue project fields" },
  setMilestone: { tag: "github.setMilestone", label: "Assign or remove milestones" },
  setAssignees: { tag: "github.setAssignees", label: "Replace assignees" },
  addLabels: { tag: "github.addLabels", label: "Add labels" },
  removeLabels: { tag: "github.removeLabels", label: "Remove labels" },
  changeState: { tag: "github.changeState", label: "Close and reopen issues and pull requests" },
  postComment: { tag: "github.postComment", label: "Post comments" },
  postReview: { tag: "github.postReview", label: "Submit reviews that comment or request changes" },
  replyToDiffComment: { tag: "github.replyToDiffComment", label: "Reply to diff threads" },
  mergePullRequest: { tag: "github.mergePullRequest", label: "Merge pull requests" },
  push: { tag: "github.push", label: "Push commits" },
  forcePush: { tag: "github.forcePush", label: "Force-push commits" },
} satisfies Record<GitHubAction["type"] | "forcePush", ActionKind>;

type AutoApprovalKind = keyof typeof ACTION_KINDS;

// The auto-approvable kinds each binding's session can submit, so a pre-approval UI lists only
// those its actions can carry. Merges and project-field edits never appear: they are never
// auto-approvable. Pushes do,
// though one to the default or a protected branch always waits for a person.
const ISSUE_ACTIONS: AutoApprovalKind[] =
  ["setTitle", "setBody", "setMilestone", "setAssignees", "addLabels", "removeLabels", "changeState", "postComment"];
const PULL_ACTIONS: AutoApprovalKind[] = [...ISSUE_ACTIONS, "postReview", "replyToDiffComment"];
const BINDING_ACTIONS: Record<ResourceKind, AutoApprovalKind[]> = {
  repo: ["createIssue", "createPullRequest", ...PULL_ACTIONS, "push", "forcePush"],
  issue: ISSUE_ACTIONS,
  pull: PULL_ACTIONS,
};

/**
 * The action's kind, and whether it may be applied without a person once the user has enabled
 * that kind. Every action may be except those that pass a review gate, which always wait for a
 * person: a merge, an approving review, and a push or force push to the default or a protected
 * branch. An approval shares its kind with the other reviews, and a gated push with the other
 * pushes, so enabling those kinds never covers them. So does an issue assigned to an app.
 * Project-field edits also always require explicit approval across the project ACL boundary.
 */
function autoApprovalOf(action: GitHubAction): Pick<ActionDescription, "actionKind" | "autoApprovable"> {
  const kind: AutoApprovalKind = action.type === "push" && action.force ? "forcePush" : action.type;
  return { actionKind: ACTION_KINDS[kind], autoApprovable: autoApprovable(action) };
}

function autoApprovable(action: GitHubAction): boolean {
  switch (action.type) {
    case "setProjectField": return false;
    case "mergePullRequest": return false;
    case "postReview": return action.review.decision !== "approve";
    case "push": return action.gatedBranch === false;
    case "createIssue": return !(action.options.assignees ?? []).some(isAppLogin);
    default: return true;
  }
}

/**
 * Whether `login` names an app rather than a person. Assigning an issue to an app such as
 * Copilot's coding agent starts a run that spends the user's billed credits. App logins end in
 * `[bot]`, and Copilot is also assignable by its display name.
 */
function isAppLogin(login: string): boolean {
  const normalized = login.trim().toLowerCase();
  return normalized.endsWith("[bot]") || normalized === "copilot";
}

type StoredActionRecord = {
  action: GitHubAction;
  state: StoredActionState;
  appliedAt?: number;
  rejectedAt?: number;
  revertInfo?: GitHubRevertInfo;
};

/**
 * A `base...head` pull request comparison computed as if the head branch's queued pushes had
 * already landed (see `#simulatedPullComparison`). `pendingCommitIds` are the commits that are
 * not on GitHub yet -- sessions must not advertise them.
 */
type SimulatedPullComparison = {
  revision: GitHubPullRequestRevision;
  files: GitHubPullRequestDiffFile[];
  additions: number;
  deletions: number;
  totalCommits: number;
  /** Oldest-first: GitHub's `compare(base...anchor)` commits, then the pending chain. */
  commitSummaries: GitHubCommitSummary[];
  pendingCommitIds: GitOid[];
};

const NONCE_BYTES = 32;
const INITIATION_NONCE_LIFETIME_MS = 10 * 60 * 1000;
const OAUTH_NONCE_LIFETIME_MS = 10 * 60 * 1000;
const ENTITY_CACHE_TTL_MS = 30 * 1000;
/**
 * How long a workflow run held `pending` by its concurrency group keeps its commit's CI `active`:
 * it waits for the one run ahead of it, about one CI run's time. Past this it is taken as stuck.
 */
const PENDING_RUN_WINDOW_MS = 60 * 60 * 1000;
const LIST_CACHE_TTL_MS = 15 * 1000;
// For values that are pure functions of immutable inputs (e.g. the merge base of two commits,
// keyed by both shas): never stale, so only a generation bump (`#clearCaches`) evicts them.
const IMMUTABLE_CACHE_TTL_MS = Infinity;
const VIEWER_CACHE_TTL_MS = 5 * 60 * 1000;
const DISCUSSION_SYNC_OVERLAP_MS = 5 * 1000;
const DISCUSSION_SYNC_BAIL_LIMIT = 500;
const MAX_REPLY_TARGET_HOPS = 50;

/**
 * The pending review a `postReview` apply builds, kept under `reviewDraft:<approvalId>` until it
 * is submitted or deleted. `submitting` is set just before the submit is sent.
 */
type ReviewDraft = { id: number; submitting?: true };

/** The state GitHub gives a review submitted with each event. */
const SUBMITTED_REVIEW_STATE = {
  APPROVE: "APPROVED", REQUEST_CHANGES: "CHANGES_REQUESTED", COMMENT: "COMMENTED",
} as const;
// Cap on the queued-but-not-yet-pushed commits walked when simulating a branch's history
// (mirrors GitHub's own 250-commit cap on compare listings).
const MAX_PENDING_CHAIN_COMMITS = 250;

const GITHUB_LOGO_URL = `data:image/svg+xml,${encodeURIComponent(GITHUB_LOGO_SVG)}`;

// `user:email` lets us read the account's primary verified email for sign-in (getAuthenticatedEmail).
const OAUTH_SCOPES = ["repo", "read:user", "user:email", "project"];

// Minimal scopes for sign-in only (verify the user's email). Used when connecting in "auth" mode;
// the resulting grant is transient.
const AUTH_SCOPES = ["read:user", "user:email"];

const REPO_RESOURCE: SupportedResource = {
  id: "repository",
  urlPattern: "https://github.com/:owner/:repo",
  title: "GitHub Repository",
  description: "Read and manage issues, pull requests, reviews, and discussions in a GitHub repository.",
};

const ISSUE_RESOURCE: SupportedResource = {
  id: "issue",
  urlPattern: "https://github.com/:owner/:repo/issues/:number",
  title: "GitHub Issue",
  description: "Read and manage a specific GitHub issue.",
};

const PULL_REQUEST_RESOURCE: SupportedResource = {
  id: "pull-request",
  urlPattern: "https://github.com/:owner/:repo/pull/:number",
  title: "GitHub Pull Request",
  description: "Read and manage a specific GitHub pull request and its review threads.",
};

const ORG_PROJECT_RESOURCE: SupportedResource = {
  urlPattern: "https://github.com/orgs/:owner/projects/:number",
  title: "GitHub Project",
  description: "Read one GitHub Project, its fields, draft items, and linked issues and pull requests.",
};
const USER_PROJECT_RESOURCE: SupportedResource = {
  urlPattern: "https://github.com/users/:owner/projects/:number",
  title: "GitHub User Project",
  description: "Read one user-owned GitHub Project.",
  groupedWith: ORG_PROJECT_RESOURCE.urlPattern,
};

const SUPPORTED_RESOURCES: SupportedResource[] = [
  ORG_PROJECT_RESOURCE,
  USER_PROJECT_RESOURCE,
  REPO_RESOURCE,
  ISSUE_RESOURCE,
  PULL_REQUEST_RESOURCE,
];

const INVALID_LINK_HTML = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Authorization Link Expired</title>
  </head>
  <body style="font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f5f5;">
    <div style="max-width: 520px; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); text-align: center;">
      <h1 style="color: #d97706; font-size: 1.5rem; margin: 0 0 1rem 0;">Authorization Link Expired</h1>
      <p style="color: #555; line-height: 1.6; margin: 0 0 1.5rem 0;">This authorization link is invalid or has expired. Please return to Cloudflare OS and try again.</p>
      <button onclick="window.close()" style="padding: 0.5rem 1.5rem; background: #d97706; color: white; border: none; border-radius: 4px; font-size: 1rem; cursor: pointer;">Close</button>
    </div>
  </body>
</html>`;

const NOT_CONFIGURED_HTML = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Configuration Required</title>
  </head>
  <body style="font-family: system-ui, -apple-system, sans-serif; display: flex; justify-content: center; align-items: center; min-height: 100vh; margin: 0; background: #f5f5f5;">
    <div style="max-width: 520px; padding: 2rem; background: white; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1); text-align: center;">
      <h1 style="color: #d97706; font-size: 1.5rem; margin: 0 0 1rem 0;">GitHub Gatekeeper Not Configured</h1>
      <p style="color: #555; line-height: 1.6; margin: 0;">Please configure a GitHub OAuth app client ID and secret for this gatekeeper.</p>
    </div>
  </body>
</html>`;

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function hexEncode(bytes: Uint8Array): string {
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function generateNonce(): string {
  return hexEncode(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.byteLength !== bufB.byteLength) return false;
  return crypto.subtle.timingSafeEqual(bufA, bufB);
}

function ensureConfigured(env: Env): void {
  if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
    throw new Error("The GitHub gatekeeper is not configured.");
  }
}

function canonicalRepoUrl(owner: string, repo: string): string {
  return `https://github.com/${owner}/${repo}`;
}

function issueUrl(owner: string, repo: string, id: string): string {
  return `${canonicalRepoUrl(owner, repo)}/issues/${id}`;
}

function pullUrl(owner: string, repo: string, id: string): string {
  return `${canonicalRepoUrl(owner, repo)}/pull/${id}`;
}

function repoRef(owner: string, repo: string): GitHubRepoRef {
  return {
    owner,
    name: repo,
    fullName: `${owner}/${repo}`,
    url: canonicalRepoUrl(owner, repo),
  };
}

/** GitHub's returned URL carries the current repository name, unlike the binding's props. */
function repoRefFromUrl(url: string): GitHubRepoRef {
  const [, owner, repo] = new URL(url).pathname.split("/");
  return repoRef(owner, repo);
}

/**
 * The compare response's merge base. GitHub documents `merge_base_commit` as always present; a
 * response without one is treated as malformed rather than approximated -- the base tip
 * (`base_commit`) is *not* the merge base, and reads that need one (tree diffs, merge-base
 * lookups) would silently return wrong data if it stood in.
 */
function mergeBaseOfCompare(compare: GitHubCompareResponse): GitOid {
  const sha = compare.merge_base_commit?.sha;
  if (sha === undefined) {
    throw new Error("GitHub's compare response did not include a merge base.");
  }
  return sha;
}

function actorsFromUsers(
  users?: Array<{ login: string; name?: string | null; html_url: string; avatar_url?: string }> | null,
): GitHubActor[] {
  const result: GitHubActor[] = [];
  for (const user of users ?? []) {
    const actor = actorFromUser(user);
    if (actor) {
      result.push(actor);
    }
  }
  return result;
}

function actorFromLogin(login: string): GitHubActor {
  return {
    login,
    url: `https://github.com/${login}`,
  };
}

function labelFromResponse(label: GitHubLabelResponse): GitHubLabel {
  return {
    name: label.name,
    color: label.color,
    description: label.description ?? undefined,
  };
}

function dedupeLabels(labels: GitHubLabel[]): GitHubLabel[] {
  const seen = new Set<string>();
  const result: GitHubLabel[] = [];

  for (const label of labels) {
    const key = label.name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(label);
    }
  }

  return result;
}

function textSnippet(markdown?: string, fallback = ""): string {
  const text = (markdown ?? "").replace(/\s+/g, " ").trim();
  if (text.length === 0) return fallback;
  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

function normalizeStateReason(reason?: string | null): "completed" | "notPlanned" | undefined {
  switch (reason) {
    case "completed":
      return "completed";
    case "not_planned":
      return "notPlanned";
    default:
      return undefined;
  }
}

function denormalizeStateReason(reason?: "completed" | "notPlanned"): "completed" | "not_planned" | null {
  switch (reason) {
    case "completed":
      return "completed";
    case "notPlanned":
      return "not_planned";
    default:
      return null;
  }
}

function reviewDecisionFromState(state: string): GitHubReviewDecision {
  switch (state) {
    case "APPROVED":
      return "approve";
    case "CHANGES_REQUESTED":
      return "requestChanges";
    default:
      return "comment";
  }
}

function normalizeIssueSummary(response: GitHubIssueResponse): GitHubIssueSummary {
  return {
    repo: repoRefFromUrl(response.html_url),
    id: String(response.number),
    url: response.html_url,
    title: response.title,
    state: response.state,
    labels: response.labels.map(labelFromResponse),
    author: actorFromUser(response.user),
    assignees: actorsFromUsers(response.assignees),
    createdAt: new Date(response.created_at),
    updatedAt: new Date(response.updated_at),
    closedAt: parseDate(response.closed_at),
    commentCount: response.comments,
    milestone: response.milestone ? normalizeMilestone(response.milestone) : null,
  };
}

function normalizeIssueDetails(response: GitHubIssueResponse): GitHubIssueDetails {
  return {
    ...normalizeIssueSummary(response),
    bodyMarkdown: response.body ?? "",
  };
}

function normalizePullBranchRef(
  fallbackOwner: string,
  fallbackRepo: string,
  response: GitHubPullRequestResponse["head"],
): GitHubPullRequestBranchRef {
  const branchRepo = response.repo;
  const owner = branchRepo?.owner.login ?? fallbackOwner;
  const repo = branchRepo?.name ?? fallbackRepo;
  return {
    ref: response.ref,
    sha: response.sha,
    repo: repoRef(owner, repo),
  };
}

/**
 * Whether a pull request's head branch is in the bound repository rather than a fork. Compared
 * with the base repository from the same response, not with props: those keep the case the
 * binding's URL was typed in, and the name from before a rename.
 */
function isOwnHead(pull: Pick<GitHubPullRequestSummary, "head" | "base">): boolean {
  return pull.head.repo.fullName === pull.base.repo.fullName;
}

/**
 * The phase of a commit whose only unfinished CI is a required check that has not reported:
 * `active` within CI's start window of the commit becoming a head (`since`), then `blocked`, since
 * by then it is not coming without someone acting (a path-filtered workflow, an app not installed).
 */
function awaitingRequiredPhase(since: number | undefined, now: number): "active" | "blocked" {
  return withinCiStartWindow(since, now) ? "active" : "blocked";
}

function normalizePullSummary(response: GitHubPullRequestResponse): GitHubPullRequestSummary {
  const summary = normalizeIssueSummary(response);
  return {
    ...summary,
    draft: response.draft,
    merged: !!response.merged_at,
    head: normalizePullBranchRef(summary.repo.owner, summary.repo.name, response.head),
    base: normalizePullBranchRef(summary.repo.owner, summary.repo.name, response.base),
  };
}

function normalizePullDetails(response: GitHubPullRequestResponse): GitHubPullRequestDetails {
  return {
    ...normalizePullSummary(response),
    commentCount: response.comments,
    bodyMarkdown: response.body ?? "",
    mergeable: response.mergeable ?? undefined,
    mergeState: mergeStateOf(response.mergeable_state),
    requestedReviewers: actorsFromUsers(response.requested_reviewers),
    commits: response.commits,
    additions: response.additions,
    deletions: response.deletions,
    changedFiles: response.changed_files,
  };
}

function summarizeIssueDetails(details: GitHubIssueDetails): GitHubIssueSummary {
  const { bodyMarkdown: _bodyMarkdown, ...summary } = details;
  return summary;
}

function summarizePullDetails(details: GitHubPullRequestDetails): GitHubPullRequestSummary {
  const {
    bodyMarkdown: _bodyMarkdown,
    mergeable: _mergeable,
    mergeState: _mergeState,
    requestedReviewers: _requestedReviewers,
    commits: _commits,
    additions: _additions,
    deletions: _deletions,
    changedFiles: _changedFiles,
    ...summary
  } = details;
  return summary;
}

function stableKey(value: unknown): string {
  return encodeURIComponent(JSON.stringify(value));
}

function matchesAllLabels(item: { labels: GitHubLabel[] }, labels?: string[]): boolean {
  if (!labels || labels.length === 0) return true;
  const available = new Set(item.labels.map(label => label.name.toLowerCase()));
  return labels.every(label => available.has(label.toLowerCase()));
}

/** GitHub matches logins case-insensitively. */
function validateMilestoneFilter(filter?: GitHubIssueFilter): void {
  if (typeof filter?.milestone === "number" &&
      (!Number.isSafeInteger(filter.milestone) || filter.milestone < 1)) {
    throw new Error("Milestone number must be a positive integer.");
  }
}

function sameAssignees(left: string[], right: string[]): boolean {
  const leftSet = new Set(left.map(login => login.toLowerCase()));
  const rightSet = new Set(right.map(login => login.toLowerCase()));
  return leftSet.size === rightSet.size && [...leftSet].every(login => rightSet.has(login));
}

function sameLogin(login: string | undefined, wanted: string): boolean {
  return login?.toLowerCase() === wanted.toLowerCase();
}

/** The structured predicates issue and pull request searches share with the issue listing. */
function issueMatchesFilter(
  item: GitHubIssueSummary | GitHubPullRequestSummary,
  filter?: Pick<GitHubIssueFilter, "state" | "labels" | "author" | "assignee" | "milestone">,
): boolean {
  if (!filter) return true;
  const { state, labels, author, assignee, milestone } = filter;
  if (milestone === "none" && item.milestone) return false;
  if (milestone === "*" && !item.milestone) return false;
  if (typeof milestone === "number" && item.milestone?.number !== milestone) return false;
  if (state && state !== "all" && item.state !== state) return false;
  if (!matchesAllLabels(item, labels)) return false;
  if (author && !sameLogin(item.author?.login, author)) return false;
  if (assignee && !item.assignees.some(actor => sameLogin(actor.login, assignee))) return false;
  return true;
}

function pullMatchesFilter(item: GitHubPullRequestSummary, filter?: GitHubPullRequestFilter): boolean {
  if (!filter) return true;
  if (filter.state && filter.state !== "all" && item.state !== filter.state) return false;
  if (filter.head) {
    // `owner:ref` or a bare `ref`; refs are case-sensitive, owners are logins.
    const colon = filter.head.indexOf(":");
    if (item.head.ref !== filter.head.slice(colon + 1)) return false;
    if (colon >= 0 && !sameLogin(item.head.repo.owner, filter.head.slice(0, colon))) return false;
  }
  if (filter.base && item.base.ref !== filter.base) return false;
  return true;
}

function issueMatchesSearch(item: GitHubIssueDetails, query: GitHubIssueSearch): boolean {
  return issueMatchesFilter(item, query)
    && `${item.title}\n${item.bodyMarkdown}`.toLowerCase().includes(query.text.toLowerCase());
}

/** A pull request summary carrying its body, which the text search matches against. */
type PullSearchRow = GitHubPullRequestSummary & { bodyMarkdown: string };

function pullMatchesSearch(item: PullSearchRow, query: GitHubPullRequestSearch): boolean {
  return issueMatchesFilter(item, query)
    && (query.merged === undefined || item.merged === query.merged)
    && (query.draft === undefined || item.draft === query.draft)
    && `${item.title}\n${item.bodyMarkdown}`.toLowerCase().includes(query.text.toLowerCase());
}

function issueComparator(
  sort: "created" | "updated" | "comments" = "created",
  direction: "asc" | "desc" = "desc",
): (a: GitHubIssueSummary, b: GitHubIssueSummary) => number {
  const factor = direction === "asc" ? 1 : -1;
  return (a, b) => {
    let delta = 0;
    switch (sort) {
      case "comments":
        delta = a.commentCount - b.commentCount;
        break;
      case "updated":
        delta = a.updatedAt.getTime() - b.updatedAt.getTime();
        break;
      default:
        delta = a.createdAt.getTime() - b.createdAt.getTime();
        break;
    }
    if (delta === 0) {
      delta = a.id.localeCompare(b.id);
    }
    return delta * factor;
  };
}

function pullComparator(
  sort: "created" | "updated" | "popularity" | "long-running" = "created",
  direction: "asc" | "desc" = sort === "created" ? "desc" : "asc",
): (a: GitHubPullRequestSummary, b: GitHubPullRequestSummary) => number {
  const factor = direction === "asc" ? 1 : -1;
  return (a, b) => {
    let delta = 0;
    switch (sort) {
      case "popularity":
        // Absent from listing rows (see GitHubPullRequestSummary); rank those as uncommented.
        delta = (a.commentCount ?? 0) - (b.commentCount ?? 0);
        break;
      case "updated":
      case "long-running":
        delta = a.updatedAt.getTime() - b.updatedAt.getTime();
        break;
      default:
        delta = a.createdAt.getTime() - b.createdAt.getTime();
        break;
    }
    if (delta === 0) {
      delta = a.id.localeCompare(b.id);
    }
    return delta * factor;
  };
}

function parseDiffSide(side?: "LEFT" | "RIGHT" | null): "old" | "new" {
  return side === "LEFT" ? "old" : "new";
}

function commentTargetFromResponse(comment: GitHubPullRequestReviewCommentResponse): GitHubDiffCommentTarget {
  if (comment.subject_type === "file") {
    return {
      path: comment.path,
      subjectType: "file",
    };
  }

  return {
    path: comment.path,
    subjectType: "line",
    line: comment.line ?? comment.original_line ?? 1,
    side: parseDiffSide(comment.side),
    startLine: comment.start_line ?? comment.original_start_line ?? undefined,
    startSide: comment.start_side ? parseDiffSide(comment.start_side) : undefined,
  };
}

function discussionCommentFromResponse(comment: GitHubIssueCommentResponse): GitHubDiscussionCommentEntry {
  return {
    kind: "comment",
    id: String(comment.id),
    author: actorFromUser(comment.user),
    bodyMarkdown: comment.body ?? "",
    createdAt: new Date(comment.created_at),
    updatedAt: parseDate(comment.updated_at),
    url: comment.html_url,
  };
}

function submittedDiffCommentFromResponse(comment: GitHubPullRequestReviewCommentResponse): GitHubSubmittedDiffComment {
  return {
    id: String(comment.id),
    threadId: String(comment.in_reply_to_id ?? comment.id),
    target: commentTargetFromResponse(comment),
    author: actorFromUser(comment.user),
    bodyMarkdown: comment.body ?? "",
    createdAt: new Date(comment.created_at),
    updatedAt: parseDate(comment.updated_at),
    url: comment.html_url,
  };
}

/**
 * One page of a pull request's review threads, carrying each thread's resolution/outdated state
 * and its first comment's 64-bit database id (`fullDatabaseId`; `databaseId` overflows 32-bit Int
 * on recent GitHub comments). Reads `repository(...) { databaseId }` for `GitHubApi.queryRepository`.
 */
const PULL_REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $followRenames: Boolean!, $pull: Int!, $after: String) {
  repository(owner: $owner, name: $name, followRenames: $followRenames) {
    databaseId
    pullRequest(number: $pull) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          isResolved
          isOutdated
          comments(first: 1) {
            nodes {
              fullDatabaseId
            }
          }
        }
      }
    }
  }
}`;

type GqlPullReviewThreadsData = {
  repository: {
    databaseId: number | null;
    pullRequest: {
      reviewThreads: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          isResolved: boolean;
          isOutdated: boolean;
          comments: {
            nodes: Array<{ fullDatabaseId: string | number | null } | null> | null;
          };
        } | null> | null;
      } | null;
    } | null;
  } | null;
};

type PullThreadState = {
  isResolved: boolean;
  isOutdated: boolean;
};

type CachedPullThreadStates = {
  states: Record<string, PullThreadState>;
  /** Thread ids already checked during a complete scan that had no GraphQL match (e.g. deleted). */
  unmatchedThreadIds: string[];
};

type InFlightPullThreadScan = {
  generation: number;
  /** The credential connection the scan runs as: its requests are never sent with another's token. */
  connectionGeneration: string;
  startedAt: number;
  promise: Promise<{ states: Record<string, PullThreadState>; complete: boolean; unmatchedThreadIds: string[] }>;
};

/**
 * Matches a REST-grouped diff thread to its GraphQL state by root thread id first, then by any
 * surviving comment id (for threads whose original root comment was deleted).
 */
function findThreadState(
  states: Record<string, PullThreadState>,
  thread: GitHubDiffThread,
): PullThreadState | undefined {
  if (Object.hasOwn(states, thread.id)) return states[thread.id];
  for (const comment of thread.comments) {
    if (Object.hasOwn(states, comment.id)) return states[comment.id];
  }
  return undefined;
}

function isThreadSetCovered(
  cached: CachedPullThreadStates,
  threads: readonly GitHubDiffThread[],
): boolean {
  const unmatched = cached.unmatchedThreadIds.length > 0 ? new Set(cached.unmatchedThreadIds) : undefined;
  return threads.every(thread => findThreadState(cached.states, thread) !== undefined || unmatched?.has(thread.id));
}

const GRAPHQL_REVIEW_THREADS_RETRY_AFTER_KEY = "graphql:review-threads:retry-after";
const GRAPHQL_RATE_LIMIT_DEFAULT_MS = 60_000;
const GRAPHQL_RATE_LIMIT_BACKOFF_MAX_MS = 60 * 60_000;
const GRAPHQL_RATE_LIMIT_MIN_MS = 1_000;
const GRAPHQL_RATE_LIMIT_MAX_MS = 24 * 60 * 60_000;
/** How long optional work waits to retry a token refresh that failed transiently. */
const OPTIONAL_REFRESH_PAUSE_MS = 60_000;

/**
 * When to retry after the `strikes`th consecutive limit: GitHub's deadline when it gave one, else
 * a minute doubling with each limit, capped at an hour, as GitHub asks of repeated secondary limits.
 */
function nextGraphqlRetryAt(retryAfterAt: number | undefined, strikes: number, now: number): number {
  if (retryAfterAt === undefined || !Number.isFinite(retryAfterAt)) {
    return now + Math.min(GRAPHQL_RATE_LIMIT_DEFAULT_MS * 2 ** (strikes - 1), GRAPHQL_RATE_LIMIT_BACKOFF_MAX_MS);
  }
  return Math.min(Math.max(retryAfterAt, now + GRAPHQL_RATE_LIMIT_MIN_MS), now + GRAPHQL_RATE_LIMIT_MAX_MS);
}

/**
 * True for transient GraphQL availability failures (confirmed rate limits, timeouts, 5xx,
 * transport/body-read errors from GitHub, GraphQL no-data errors other than NOT_FOUND/FORBIDDEN,
 * or the account briefly out of reach). Auth, permission, and pinned-repo identity failures return
 * false so callers still see them.
 */
function isGraphqlAvailabilityError(error: unknown): boolean {
  if (isConnectionExpired(error)) return false;
  if (error instanceof GitHubApiError) {
    return error.rateLimit === "confirmed" || error.status === 408 || error.status >= 500;
  }
  return error instanceof GitHubTransportError || isTransientDurableObjectError(error);
}

/** Keeps raw upstream GitHub error text out of uncaught exceptions thrown to gadgets/reports. */
function sanitizePullThreadError(error: unknown): unknown {
  if (isConnectionExpired(error)) return error;
  if (error instanceof GitHubApiError) {
    if (error.outOfBoundRepository) {
      return new Error("GitHub moved this resource out of the bound repository; it was not followed.");
    }
    if (error.status === 403) {
      return new Error("GitHub denied access to this pull request's review threads.");
    }
    if (error.status === 404) {
      return new Error("GitHub pull request or repository was not found.");
    }
    return new Error(`GitHub review threads request failed (HTTP ${error.httpStatus}).`);
  }
  return error;
}

function graphqlFailureLogFields(error: unknown): { status?: number; rateLimited?: boolean; errorName?: string } {
  if (error instanceof GitHubApiError) {
    return { status: error.httpStatus, rateLimited: error.rateLimit === "confirmed" };
  }
  const cause = error instanceof GitHubTransportError ? error.cause : error;
  return { errorName: cause instanceof Error || cause instanceof DOMException ? cause.name : typeof cause };
}

/**
 * Whether `error` is a Durable Object call failing for now, as workerd flags it: the connection
 * was lost (`retryable`) or the target was shedding load (`overloaded`).
 */
function isTransientDurableObjectError(error: unknown): boolean {
  const flags = error as { retryable?: unknown; overloaded?: unknown };
  return error instanceof Error && (flags.retryable === true || flags.overloaded === true);
}

const PULL_REQUEST_ACTION_WORDS: Record<GitHubPullRequestEvent["action"], string> = {
  opened: "opened",
  closed: "closed",
  merged: "merged",
  reopened: "reopened",
  readyForReview: "marked ready for review",
  pushed: "pushed to",
};

const EVENT_KIND_NAMES: Record<GitHubEventKind, string> = {
  issue: "issue",
  pullRequest: "pull request",
  comment: "comment",
  review: "review",
  push: "push",
  tag: "tag",
};

/** E.g. "issue, comment and push". */
function listEventKinds(kinds: GitHubEventKind[], conjunction: "and" | "or"): string {
  const names = kinds.map(kind => EVENT_KIND_NAMES[kind]);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} ${conjunction} ${names.at(-1)}`;
}

/** What a push did to a branch or tag, e.g. "moving it from `a` to `b`". */
function refChange(before: string | undefined, after: string | undefined): string {
  if (after === undefined) return "deleting it";
  return `${before === undefined ? "creating it at" : `moving it from ${codeSpan(before)} to`} ${codeSpan(after)}`;
}

function eventReview(review: GitHubPullRequestReviewResponse): GitHubEventReview {
  return {
    id: String(review.id),
    author: actorFromUser(review.user),
    // Webhooks spell the state in lower case, the REST API in upper case.
    decision: reviewDecisionFromState(review.state.toUpperCase()),
    bodyMarkdown: review.body ?? "",
    ...review.commit_id ? { commitId: review.commit_id } : {},
    ...review.submitted_at ? { submittedAt: new Date(review.submitted_at) } : {},
    url: review.html_url,
  };
}

@validateRpc()
class ArrayCursor<T> extends RpcTarget implements Cursor<T> {
  #items: T[];
  #pageSize: number;
  #index = 0;

  constructor(items: T[], pageSize: number) {
    super();
    this.#items = items;
    this.#pageSize = pageSize;
  }

  async next(): Promise<T[] | null> {
    if (this.#index >= this.#items.length) {
      return null;
    }

    const next = this.#items.slice(this.#index, this.#index + this.#pageSize);
    this.#index += this.#pageSize;
    return next;
  }
}

/** Upstream page size for StreamingCursor walks: GitHub's maximum `per_page`. */
const REMOTE_PAGE_SIZE = 100;

/**
 * Bound on upstream fetches per `StreamingCursor.next()` (the kit's provider-cursor bound): a
 * selective overlay may drop page after page, and one call must not walk a whole history.
 */
const MAX_REMOTE_PAGES_PER_NEXT = 10;

/**
 * A cursor that lazily fetches pages from a remote API, overlays (and possibly drops) each row,
 * and merges in pre-computed provisional items at their correct sort positions.
 *
 * This avoids the need to fetch ALL pages upfront before returning any results, which is
 * critical for repos with large issue/PR histories.
 */
@validateRpc()
class StreamingCursor<T, R = T> extends RpcTarget implements Cursor<T> {
  /**
   * Fetches one page from the remote API (or cache), one row per upstream row: a short page is
   * what ends the walk, so rows are dropped in #overlay, never here.
   */
  #fetchPage: (page: number, perPage: number) => Promise<R[]>;
  /** Applies the simulation overlay to a fetched row: the item to serve, or null to drop it. */
  #overlay: (row: R) => T | null;
  /**
   * Comparator consistent with the remote API's sort order.
   * Returns negative if a should come before b.
   */
  #comparator: (a: T, b: T) => number;
  /** Pre-computed injected items, already overlaid and filtered, sorted by #comparator. */
  #injectedItems: T[];
  #injectedIndex = 0;
  /**
   * Re-validates an injected item at the moment `next()` serves it (a page may be drained long
   * after the cursor -- and its injected snapshot -- was built): returns the item to serve,
   * possibly refreshed, or null to drop it. Must not change the item's sort position. Defaults
   * to serving the snapshot as-is.
   */
  #revalidateInjected: (item: T) => T | null;

  /** Rows buffered ahead of what next() has returned; injected ones re-validate when served. */
  #buffer: {item: T, injected: boolean}[] = [];
  #remotePage = 1;
  #remoteExhausted = false;
  #pageSize: number;

  constructor(options: {
    fetchPage: (page: number, perPage: number) => Promise<R[]>;
    overlay: (row: R) => T | null;
    comparator: (a: T, b: T) => number;
    injectedItems: T[];
    revalidateInjected?: (item: T) => T | null;
    pageSize: number;
  }) {
    super();
    this.#fetchPage = options.fetchPage;
    this.#overlay = options.overlay;
    this.#comparator = options.comparator;
    this.#injectedItems = options.injectedItems;
    this.#revalidateInjected = options.revalidateInjected ?? (item => item);
    this.#pageSize = options.pageSize;
  }

  /** @returns The next page, `[]` when the fetch window ran out before a match, or `null` at the end. */
  async next(): Promise<T[] | null> {
    // Fill the page from the buffer, loading more when it runs dry. Injected rows re-validate
    // at the moment they are *served*, not when they were buffered: #loadMore buffers a whole
    // remote page at once, so with a small page size a row can sit in the buffer across many
    // next() calls -- plenty of time for the state that justified it to change underneath.
    // Consumed rows leave the buffer only once the page is returned, so a fetch that throws
    // leaves them for the retry.
    const page: T[] = [];
    let consumed = 0;
    let fetches = 0;
    while (page.length < this.#pageSize) {
      const entry = this.#buffer[consumed];
      if (entry === undefined) {
        if (this.#fullyExhausted()) break;
        if (!this.#remoteExhausted && fetches++ === MAX_REMOTE_PAGES_PER_NEXT) break;
        await this.#loadMore();
        continue;
      }
      consumed++;
      const item = entry.injected ? this.#revalidateInjected(entry.item) : entry.item;
      if (item !== null) page.push(item);
    }
    this.#buffer.splice(0, consumed);
    return page.length === 0 && this.#fullyExhausted() ? null : page;
  }

  #fullyExhausted(): boolean {
    return this.#remoteExhausted && this.#injectedIndex >= this.#injectedItems.length;
  }

  async #loadMore(): Promise<void> {
    if (this.#remoteExhausted) {
      // Remote is done; flush remaining injected items into the buffer.
      this.#flushInjectedBefore(undefined);
      return;
    }

    const rows = await this.#fetchPage(this.#remotePage, REMOTE_PAGE_SIZE);
    this.#remotePage++;
    if (rows.length < REMOTE_PAGE_SIZE) {
      this.#remoteExhausted = true;
    }

    for (const row of rows) {
      const item = this.#overlay(row);
      if (item === null) continue;

      // Before appending this remote item, merge in any injected items that sort before it.
      this.#flushInjectedBefore(item);
      this.#buffer.push({item, injected: false});
    }

    // If remote just became exhausted, flush remaining injected items.
    if (this.#remoteExhausted) {
      this.#flushInjectedBefore(undefined);
    }
  }

  /**
   * Buffer the injected items that sort at or before `limit` (all remaining, when `limit` is
   * undefined). Re-validation happens later, when next() serves them from the buffer.
   */
  #flushInjectedBefore(limit: T | undefined): void {
    while (this.#injectedIndex < this.#injectedItems.length) {
      if (limit !== undefined &&
          this.#comparator(this.#injectedItems[this.#injectedIndex], limit) > 0) {
        return;
      }
      this.#buffer.push({item: this.#injectedItems[this.#injectedIndex++], injected: true});
    }
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(req.url);
    const basePath = getBasePath(env);
    if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) {
      throw new Error(`Request path ${url.pathname} does not match BASE_URL path ${basePath}`);
    }

    const relPath = url.pathname.slice(basePath.length);
    const path = relPath.slice(1).split("/");

    if (path.length === 2 && path[0] === "webhook" && req.method === "POST") {
      return handleWebhookRequest(req, path[1], env, ctx.exports);
    }

    if (path.length === 2 && path[0].length === 64 && path[1].length === NONCE_BYTES * 2) {
      if (!env.CLIENT_ID || !env.CLIENT_SECRET) {
        return new Response(NOT_CONFIGURED_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      const doId = path[0];
      const initiationNonce = path[1];
      const stub = ctx.exports.UserAccount.get(ctx.exports.UserAccount.idFromString(doId));
      const begun = await stub.beginOAuthFlow(initiationNonce);
      if (begun === null) {
        return new Response(INVALID_LINK_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      const redirectUrl = new URL("https://github.com/login/oauth/authorize");
      redirectUrl.searchParams.set("client_id", env.CLIENT_ID);
      redirectUrl.searchParams.set("redirect_uri", `${getBaseUrl(env)}/oauth`);
      redirectUrl.searchParams.set("scope", begun.scopes.join(" "));
      redirectUrl.searchParams.set("state", `${doId}:${begun.oauthNonce}`);

      return Response.redirect(redirectUrl.toString(), 302);
    }

    if (relPath === "/oauth") {
      const error = url.searchParams.get("error");
      if (error) {
        return new Response("GitHub authorization failed. Please restart the connection flow from Cloudflare OS.", {
          status: 400,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      const state = url.searchParams.get("state");
      if (!state) return new Response("Error: no 'state' provided");
      const colonIndex = state.indexOf(":");
      if (colonIndex < 0) return new Response("Error: malformed state");

      const doId = state.slice(0, colonIndex);
      const oauthNonce = state.slice(colonIndex + 1);
      const code = url.searchParams.get("code");
      if (!code) return new Response("Error: no 'code' provided");

      const stub: DurableObjectStub<UserAccount> = ctx.exports.UserAccount.get(
        ctx.exports.UserAccount.idFromString(doId),
      );
      const handoff = await stub.acceptAuthCode(code, oauthNonce);
      if (!handoff) {
        return new Response(INVALID_LINK_HTML, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }

      return htmlResponse(connectHandoffPageHtml(handoff));
    }

    return new Response("Not Found", { status: 404 });
  },
};

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements GatekeeperVendorIface {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "GitHub",
      url: "https://github.com",
      logo: { url: GITHUB_LOGO_URL },
      color: "#f0f0f0",
      tagline: "Triage issues, review PRs, and manage repos",
      description:
          "Connect your GitHub account so Cloudflare OS can read and update issues, pull requests, " +
          "and reviews on the repositories you choose.",
      providesAuth: true,
    };
  }

  async versionTag(): Promise<string | undefined> {
    return workerVersionTag(this.env);
  }

  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>,
                       options?: GatekeeperConnectOptions): Promise<{ url: string }> {
    const userObjectId = this.ctx.exports.UserAccount.newUniqueId();
    const initiationNonce = generateNonce();
    const authOnly = options?.scopes === "auth";
    const scopes = authOnly ? AUTH_SCOPES : OAUTH_SCOPES;
    await this.ctx.exports.UserAccount.get(userObjectId)
        .setCallback(callback, initiationNonce, scopes, authOnly);

    return {
      url: `${getBaseUrl(this.env)}/${userObjectId.toString()}/${initiationNonce}`,
    };
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE + "\n" + PROJECT_TYPES_CODE;
  }
}

// How long an account reuses an answer about its access to a repository, counted from when it
// started asking GitHub. GitHub doesn't say when access changes: a revoked grant is noticed only once
// the answer that allowed it expires, while a denial is kept briefly so that a new grant is noticed
// soon.
const REPO_ACCESS_ALLOWED_TTL_MS = 15 * 60_000;
const REPO_ACCESS_DENIED_TTL_MS = 15_000;

// How long a binding reuses its owner's answer that the bound repository is public, or not. A
// repository made private is treated as public by observer checks for at most this long.
const REPO_VISIBILITY_TTL_MS = 15 * 60_000;

/**
 * Stands in for the identity of a token the account no longer serves, so the coordinator's
 * moved-past gate adjudicates it. Never equal to a real identity, which is a hex nonce.
 */
const REPLACED_TOKEN_IDENTITY = "replaced-token";

export class UserAccount extends DurableObject<Env> {
  readonly #creds = new CredentialCoordinator<GitHubOAuthGrant>(this.ctx.storage.kv, {
    expiresAt: grant => grant.expiresAt,
    // The layout before expiring grants were supported, which only ever held non-expiring ones.
    legacyKeys: ["accessToken", "scopes"],
    upgrade: kv => {
      const accessToken = kv.get<string>("accessToken");
      if (!accessToken) return undefined;
      // That layout latched its expiry notice before delivering it, so a failed delivery left a
      // dead account showing as connected. Re-arm the latch as the grant migrates: at worst the
      // Workshop hears of one death twice.
      clearCredentialExpiryLatch(this.ctx.storage.kv);
      return { accessToken, scopes: kv.get<string[]>("scopes") ?? [] };
    },
    // GitHub revokes one token at a time (see revokeOAuthToken), so dropping a refresh that a
    // reconnect or revoke overtook cannot touch the grant that won.
    discardMint: grant => this.#revokeToken(grant.accessToken),
    vendorId: VENDOR_ID,
  });

  /** How the coordinator refreshes a grant and announces its death to the Workshop. */
  readonly #recovery = {
    refresh: async (grant: GitHubOAuthGrant): Promise<GitHubOAuthGrant> => {
      const { CLIENT_ID, CLIENT_SECRET } = this.env;
      if (!CLIENT_ID || !CLIENT_SECRET) throw new Error("GitHub OAuth is not configured.");
      return await refreshGitHubGrant(CLIENT_ID, CLIENT_SECRET, CREDENTIALS_EXPIRED_MESSAGE)(grant);
    },
    notify: () => {
      // A dead grant must reach optional callers too, not hide behind a pause.
      this.#optionalRefreshPause = undefined;
      return notifyCredentialsExpiredOnce(this.ctx.storage.kv,
        this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback"), VENDOR_ID);
    },
  };

  /**
   * Until when (epoch ms) optional requests for a connection skip the token refresh that last failed
   * transiently for them. In memory: a restart costs at most one more attempt.
   */
  #optionalRefreshPause?: { connectionGeneration: string; until: number };

  // This account's answers about its own access to repositories, keyed by subresource. Partitioned
  // by the connection, which every connect and reconnect replaces, so an answer never outlives one
  // that may sign in as another GitHub user. The partition is read through the grant on every use,
  // as getAccessToken() reads it, so a disconnected account, or one whose grant GitHub has
  // confirmed dead, serves no answer but throws: its access can no longer be determined.
  readonly #access = new KvTtlCache(this.ctx.storage.kv,
    async () => (await this.#creds.snapshot(this.#recovery.refresh, this.#recovery)).generation,
    { name: "access" });

  async setCallback(callback: Fetcher<GatekeeperConnectCallback>, initiationNonce: string,
                    requestedScopes?: string[], ephemeral?: boolean): Promise<void> {
    if (!this.#creds.stored()) {
      await this.ctx.storage.setAlarm(Date.now() + 3600 * 1000);
    }

    this.ctx.storage.kv.put("callback", callback);
    // Scopes to request in the authorize URL (auth-only for sign-in, or the full set).
    if (requestedScopes) this.ctx.storage.kv.put<string[]>("requestedScopes", requestedScopes);
    // Auth-only sign-in grants are transient: dropped shortly after the email is read.
    this.ctx.storage.kv.put<boolean>("ephemeral", ephemeral ?? false);
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: initiationNonce,
      expiresAt: Date.now() + INITIATION_NONCE_LIFETIME_MS,
      stage: "initiation",
    });
  }

  async prepareReconnect(initiationNonce: string): Promise<void> {
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: initiationNonce,
      expiresAt: Date.now() + INITIATION_NONCE_LIFETIME_MS,
      stage: "initiation",
      reconnect: true,
    });
  }

  async beginOAuthFlow(initiationNonce: string): Promise<{ oauthNonce: string; scopes: string[] } | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce>("nonce");
    if (!stored || stored.stage !== "initiation" || Date.now() >= stored.expiresAt || !constantTimeEqual(stored.value, initiationNonce)) {
      return null;
    }

    const oauthNonce = generateNonce();
    this.ctx.storage.kv.put<StoredNonce>("nonce", {
      value: oauthNonce,
      expiresAt: Date.now() + OAUTH_NONCE_LIFETIME_MS,
      stage: "oauth",
      reconnect: stored.reconnect,
    });
    const scopes = this.ctx.storage.kv.get<string[]>("requestedScopes") ?? OAUTH_SCOPES;
    return { oauthNonce, scopes };
  }

  /**
   * Finishes the OAuth code exchange and returns the handoff for the page the browser lands on, or
   * null when the callback's nonce doesn't match.
   */
  async acceptAuthCode(code: string, oauthNonce: string): Promise<ConnectHandoff | null> {
    const stored = this.ctx.storage.kv.get<StoredNonce>("nonce");
    if (!stored || stored.stage !== "oauth" || Date.now() >= stored.expiresAt || !constantTimeEqual(stored.value, oauthNonce)) {
      return null;
    }
    this.ctx.storage.kv.delete("nonce");

    ensureConfigured(this.env);
    const clientId = this.env.CLIENT_ID;
    const clientSecret = this.env.CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new Error("GitHub OAuth is not configured.");
    }

    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>("callback");
    if (!callback) {
      throw new Error("Took too long to complete authorization. Please try again.");
    }

    const grant = await exchangeAuthCode(code, clientId, clientSecret, `${getBaseUrl(this.env)}/oauth`);

    let handoff: ConnectHandoff;
    if (stored.reconnect) {
      // The reconnect URL is a bearer capability, so the new grant is only staged until the Workshop
      // has confirmed the browser that finished the flow is the owner's (see commitReconnect). Bound
      // gadgets keep reading the current token meanwhile. The stage id ties the Workshop's ticket to
      // this grant, so an overlapping reconnect cannot be committed by it.
      const stageId = stageCredentials(this.ctx.storage.kv, grant, Date.now());
      handoff = await callback.reconnectComplete(stageId);
    } else {
      this.#creds.connect(grant);
      try {
        const props = { userObjectId: this.ctx.id.toString() };
        handoff = await callback.complete(this.ctx.exports.GatekeeperUserImpl({ props }));
      } catch (error) {
        this.#creds.clear();
        throw error;
      }
      // Auth-only sign-in grants are transient: the caller read the email via complete(), so
      // schedule a prompt self-destruct. Only the local copy is dropped, with no provider revoke
      // call: the token grants nothing worth revoking, and this is the sign-in path.
      if (this.ctx.storage.kv.get<boolean>("ephemeral")) {
        await this.ctx.storage.setAlarm(Date.now() + 2 * 60 * 1000);
        return handoff;
      }
    }

    await this.ctx.storage.deleteAlarm();
    return handoff;
  }

  /** Makes the grant staged under `stageId` live; see GatekeeperUser.commitReconnect. */
  async commitReconnect(stageId: string): Promise<void> {
    const grant = commitStagedCredentials<GitHubOAuthGrant>(this.ctx.storage.kv, Date.now(), stageId);
    if (!grant) throw new Error("No reconnect is awaiting confirmation. Please try again.");
    this.#creds.connect(grant);
    // Perhaps as another GitHub user, whose own comments and reviews the account's hooks then
    // skip. Should this be lost, the driver's hourly check reads it too.
    await this.ctx.exports.GitHubHookDriver.getByName(this.ctx.id.toString()).reconnected()
      .catch((error: unknown) => {
        logger.warn("failed to tell the hook driver of a reconnect", { event: "hooks.account.reconnect.failed", error });
      });
  }

  /**
   * @param connectionGeneration The connection an optional request acts for, when it must not act
   * for another: the token is served only while that connection is still the account's.
   * @returns The current access token, refreshing an expiring grant shortly before it expires, or
   * null when `connectionGeneration` is no longer the current connection, or when it is given and
   * the refresh failed transiently: optional work skips a brief token-endpoint outage rather than
   * fail the read it decorates, and waits a minute (GitHub's secondary-limit default) before asking
   * the endpoint again.
   * @throws `CredentialsExpiredError` when the account is disconnected or its grant is dead, after
   * notifying the Workshop of a death.
   */
  async getAccessToken(connectionGeneration?: string): Promise<string | null> {
    if (connectionGeneration !== undefined) {
      // Checked first too, so a caller acting for a replaced connection never refreshes its successor.
      if (this.#creds.connectionGeneration() !== connectionGeneration) return null;
      const pause = this.#optionalRefreshPause;
      if (pause?.connectionGeneration === connectionGeneration && Date.now() < pause.until) return null;
    }
    try {
      const { creds, generation } = await this.#creds.snapshot(this.#recovery.refresh, this.#recovery);
      this.#optionalRefreshPause = undefined;
      return connectionGeneration === undefined || generation === connectionGeneration ? creds.accessToken : null;
    } catch (error) {
      if (connectionGeneration === undefined || !isTransientRefreshFailure(error)) throw error;
      this.#optionalRefreshPause = { connectionGeneration, until: Date.now() + OPTIONAL_REFRESH_PAUSE_MS };
      return null;
    }
  }

  /** Stable identifier for the current OAuth connection; rotates on reconnect, not on token refresh. */
  getConnectionGeneration(): string {
    return this.#creds.connectionGeneration();
  }

  getScopes(): string[] {
    return this.#creds.stored()?.scopes ?? [];
  }

  /**
   * Whether this account can read each repository subresource (see repoSubresourceId), in order,
   * asked of GitHub by the repository's id (see hasRepoIdAccess). An allowed answer is reused for up
   * to REPO_ACCESS_ALLOWED_TTL_MS and a denial for up to REPO_ACCESS_DENIED_TTL_MS, while this
   * connection lasts. Throws for an ID it can't check, or when access can't be determined, which
   * is never reused.
   */
  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    // Parsed before anything is asked, so an ID this account can't check is refused outright.
    const repoIds = subresources.map(parseRepoSubresource);
    // GitHub answers for one repository per request, so each is cached on its own, and a later
    // failure keeps what earlier requests learned. One at a time, though a binding's reads all
    // report the same one repository.
    const answers: boolean[] = [];
    for (const [index, subresource] of subresources.entries()) {
      answers.push(await this.#access.cached(subresource,
        allowed => allowed ? REPO_ACCESS_ALLOWED_TTL_MS : REPO_ACCESS_DENIED_TTL_MS,
        () => withAccountApi(this, api => hasRepoIdAccess(api, repoIds[index]), { replayable: true })));
    }
    return answers;
  }

  /**
   * Adjudicates GitHub's rejection of `accessToken`, notifying the Workshop when the grant is
   * dead. Using a refresh token makes GitHub reject the access token it replaced, so a request
   * that presented a token this account has since replaced -- by a refresh or a reconnect -- failed
   * stale. A rejection of the current token refreshes past it where the grant can.
   */
  async reportTokenRejected(accessToken: string): Promise<RejectionVerdict> {
    const identity = this.#creds.stored()?.accessToken === accessToken
      ? this.#creds.identity()
      : REPLACED_TOKEN_IDENTITY;
    return await this.#creds.adjudicateRejection(identity, this.#recovery);
  }

  async alarm(): Promise<void> {
    // Drop the account if the flow never completed, or if this was a transient auth-only sign-in
    // grant (used once to read the email for login).
    if (!this.#creds.stored() || this.ctx.storage.kv.get<boolean>("ephemeral")) {
      await this.ctx.storage.deleteAll();
    }
  }

  async revoke(): Promise<void> {
    const grant = this.#creds.stored();
    // Fence before the first await: a refresh landing later is then discarded and its tokens
    // revoked (see discardMint), rather than stored after this capture and deleted unrevoked.
    this.#creds.clear();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    if (grant) await this.#revokeToken(grant.accessToken);
  }

  async #revokeToken(accessToken: string): Promise<void> {
    if (!this.env.CLIENT_ID || !this.env.CLIENT_SECRET) return;
    try {
      await revokeOAuthToken(accessToken, this.env.CLIENT_ID, this.env.CLIENT_SECRET);
    } catch (error) {
      logger.error("failed to revoke GitHub OAuth token", {
        event: "oauth.token.revoke.failed", error,
      });
    }
  }
}

/** Runs replay-safe GitHub reads as the account behind `userObjectId`; see withAccountApi. */
function accountReader(
  exports: Cloudflare.Exports, userObjectId: string,
): GitHubApiRunner {
  // The stub is made per call: a configurator outlives the request that created it.
  return fn => withAccountApi(
    exports.UserAccount.get(exports.UserAccount.idFromString(userObjectId)), fn, { replayable: true });
}

type GatekeeperUserImplProps = {
  userObjectId: string;
};

@validateRpc()
export class GatekeeperUserImpl extends WorkerEntrypoint<Env, GatekeeperUserImplProps> implements GatekeeperUser {
  async #withApi<T>(fn: (api: GitHubApi, scopes: string[]) => Promise<T>): Promise<T> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    const account = this.ctx.exports.UserAccount.get(id);
    const scopes = await account.getScopes();
    return await withAccountApi(account, api => fn(api, scopes));
  }

  async describe(): Promise<AccountDescription> {
    return await this.#withApi(async (api, scopes) => {
      const viewer = await api.getViewer();
      return {
        displayName: viewer.user.name ?? viewer.user.login,
        uniqueName: viewer.user.login,
        avatar: { url: viewer.user.avatar_url },
      };
    });
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    // GitHub's primary email is verified by GitHub, so it's safe as a sign-in identity.
    return await this.#withApi(api => api.getPrimaryVerifiedEmail());
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<any>>;
    resource: SupportedResource;
  }> {
    const parsed = new URL(url);
    if (parsed.hostname !== "github.com") {
      throw new Error(`Unsupported GitHub URL: ${url}`);
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) {
      throw new Error(`Unsupported GitHub URL: ${url}`);
    }

    const project = parseProjectUrl(url);
    if (project) {
      return {
        class: this.ctx.exports.GitHubProjectGatekeeper({ props: { ...project, userObjectId: this.ctx.props.userObjectId } }),
        resource: project.ownerType === "organization" ? ORG_PROJECT_RESOURCE : USER_PROJECT_RESOURCE,
      };
    }
    if (segments[2] === "projects") {
      throw new Error(`Unsupported GitHub project URL: ${url}`);
    }

    const [owner, repo, kind, number] = segments;
    const props: GitHubGatekeeperImplProps = {
      userObjectId: this.ctx.props.userObjectId,
      owner,
      repo,
      resourceKind: "repo",
    };

    let resource = REPO_RESOURCE;
    if (kind === "issues" || kind === "pull") {
      // Never widen a malformed issue or PR URL (`/issues/new`, `/pull/12abc`) to the whole repo.
      if (!/^\d+$/.test(number ?? "")) {
        throw new Error(`Unsupported GitHub URL: ${url}`);
      }
      props.resourceKind = kind === "issues" ? "issue" : "pull";
      props.issueNumber = Number(number);
      resource = kind === "issues" ? ISSUE_RESOURCE : PULL_REQUEST_RESOURCE;
    }

    return {
      class: this.ctx.exports.GitHubGatekeeperImpl({ props }),
      resource,
    };
  }

  async startResourceConfigurator(
    resourceUrlPattern: string,
  ): Promise<ResourceConfiguratorFrame> {
    resourceUrlPattern = resourceTypeUrlPattern(await this.getSupportedResources(), resourceUrlPattern);
    const read = accountReader(this.ctx.exports, this.ctx.props.userObjectId);

    if (resourceUrlPattern === ORG_PROJECT_RESOURCE.urlPattern || resourceUrlPattern === USER_PROJECT_RESOURCE.urlPattern) {
      return { iframeHtml: GITHUB_PROJECT_CONFIGURATOR_HTML, ui: new RpcStub(new GitHubProjectConfiguratorUI(read)) };
    }

    if (resourceUrlPattern === REPO_RESOURCE.urlPattern) {
      return {
        iframeHtml: GITHUB_REPO_CONFIGURATOR_HTML,
        ui: new RpcStub(new GitHubRepoConfiguratorUI(read)),
      };
    }

    if (resourceUrlPattern === ISSUE_RESOURCE.urlPattern) {
      return {
        iframeHtml: GITHUB_ISSUE_CONFIGURATOR_HTML,
        ui: new RpcStub(new GitHubIssueConfiguratorUI(read)),
      };
    }

    if (resourceUrlPattern === PULL_REQUEST_RESOURCE.urlPattern) {
      return {
        iframeHtml: GITHUB_PULL_REQUEST_CONFIGURATOR_HTML,
        ui: new RpcStub(new GitHubPullRequestConfiguratorUI(read)),
      };
    }

    throw new Error(`Unsupported GitHub resource configurator type: ${resourceUrlPattern}`);
  }

  async revoke(): Promise<void> {
    const { userObjectId } = this.ctx.props;
    // A stub of its own for each call: one to a driver that has restarted is broken.
    const driver = () => this.ctx.exports.GitHubHookDriver.getByName(userObjectId);
    let webhooksGone = true;
    try {
      // First, while the account's token can still delete its webhooks. Asked again should its
      // answer be lost, as when it restarts after recording what GitHub failed to delete: it takes
      // up where it was, and says so.
      webhooksGone = await driver().revoke().catch(() => driver().revoke());
    } finally {
      // Kept while GitHub may yet delete one of them, which takes the token, for the disconnect to
      // be tried again; revoked otherwise, even when the driver failed, which mustn't leave a
      // disconnected account's grant live.
      if (webhooksGone) {
        await this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userObjectId)).revoke();
      }
    }
    if (!webhooksGone) {
      throw new Error("GitHub failed to delete some of this account's webhooks, so it is still connected. Disconnect it again to finish.");
    }
  }

  async reconnect(): Promise<{ url: string }> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    const initiationNonce = generateNonce();
    await this.ctx.exports.UserAccount.get(id).prepareReconnect(initiationNonce);
    return {
      url: `${getBaseUrl(this.env)}/${this.ctx.props.userObjectId}/${initiationNonce}`,
    };
  }

  async commitReconnect(stageId: string): Promise<void> {
    const id = this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId);
    await this.ctx.exports.UserAccount.get(id).commitReconnect(stageId);
  }

  async ensureResources(_resourceUrlPatterns: string[]): Promise<{url?: string}> {
    return {};
  }

  /**
   * Mint a verifier representing this account, used by GitHubGatekeeperImpl's addObserver and
   * verifyObserverAccess to confirm a prospective observer may read a bound repository (see those
   * methods). The verifier carries this user's own account id, so its checks run against the
   * observer's *own* GitHub token.
   */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    const props: GitHubVerifierProps = { userObjectId: this.ctx.props.userObjectId };
    return this.ctx.exports.GitHubVerifier({ props });
  }
}

// ---------------------------------------------------------------------------
// Verifier
//
// GitHub uses the "ACL check (single unit)" observer strategy: a binding is a single repository (or
// a single issue/PR, which inherits the repo's ACL), so verifying an observer reduces to "can this
// user read the repo?". That readability is the whole policy: no narrower permission some reads
// need (a CI log, for one) is checked, and passing it doesn't mean GitHub would show this user
// everything the binding's account read.
//
// The verifier is minted by the *observer's* connected account (GatekeeperUserImpl.getVerifier) and
// carries that account's id, so its checks query GitHub with the observer's own token, by the
// repository's id (see hasRepoIdAccess). The overseer only ever hands this verifier back to a
// GitHub gatekeeper, so that gatekeeper may trust its answers.

type GitHubVerifierProps = {
  userObjectId: string;
};

/**
 * Whether `error`, GitHub's answer to a request for a repository, denies the account access: 404,
 * as it answers for a repository the account can't see (not 403, so as not to reveal it exists) or
 * that is gone, or 403 for a reason other than a rate limit, such as an organization's OAuth app
 * restrictions or SAML enforcement. Anything else (a rate limit, expired credentials, an outage)
 * says nothing about the account's access.
 */
function deniesRepoAccess(error: unknown): boolean {
  return error instanceof GitHubApiError && error.rateLimit === false && (error.status === 404 || error.status === 403);
}

/**
 * Whether the account behind `api` can read the repository with GitHub id `repoId`, asked by that
 * id, `GET /repositories/<id>`, which no repository but that one answers to: false when GitHub's
 * answer denies it (see deniesRepoAccess), and a throw when the answer says nothing either way.
 */
async function hasRepoIdAccess(api: GitHubApi, repoId: number): Promise<boolean> {
  let result: ConditionalRequestResult<GitHubRepoResponse>;
  try {
    result = await api.getRepoByIdConditional(repoId);
  } catch (error) {
    if (deniesRepoAccess(error)) return false;
    throw error;
  }
  if (result.status !== 200 || result.data.id !== repoId) {
    throw new Error(`GitHub answered for repository ${repoId} with another.`);
  }
  return true;
}

/**
 * Whether the account behind `api` can read the repository GitHub resolves `owner/repo` to now,
 * following a rename's or transfer's redirect: the check made before reads were addressed by id,
 * kept for what they read by name (see GitHubGatekeeperImpl.addObserver). False when GitHub's
 * answer denies it (see deniesRepoAccess), and a throw when the answer says nothing either way.
 */
async function hasRepoNameAccess(api: GitHubApi, owner: string, repo: string): Promise<boolean> {
  try {
    await api.getRepo(owner, repo);
    return true;
  } catch (error) {
    if (deniesRepoAccess(error)) return false;
    throw error;
  }
}

/**
 * The non-standard methods the GitHub gatekeeper calls on its own verifier (see addObserver and
 * verifyObserverAccess). Not part of the generic GatekeeperUserVerifier contract.
 */
export interface GitHubVerifierApi extends GatekeeperUserVerifier {
  /** Whether the observer can read the GitHub project with node id `id`. */
  hasProjectAccess(id: string): Promise<boolean>;
  /** Whether the observer's account can read the repository with GitHub id `repoId`, asked now. */
  hasRepoAccess(repoId: number): Promise<boolean>;
  /**
   * Whether the observer's account can read the repository named `owner/repo` now, asked now (see
   * hasRepoNameAccess).
   */
  hasRepoNameAccess(owner: string, repo: string): Promise<boolean>;
  /**
   * Whether the observer's account can read each repository subresource, in order, reusing recent
   * answers (see UserAccount.checkSubresourceAccess). Throws for an ID it can't check, or when
   * access can't be determined (expired credentials, a rate limit, an outage).
   */
  checkSubresourceAccess(subresources: string[]): Promise<boolean[]>;
}

@validateRpc()
export class GitHubVerifier extends WorkerEntrypoint<Env, GitHubVerifierProps>
    implements GitHubVerifierApi {
  async hasProjectAccess(id: string): Promise<boolean> {
    return accountReader(this.ctx.exports, this.ctx.props.userObjectId)(api => api.hasProjectAccess(id));
  }

  async hasRepoAccess(repoId: number): Promise<boolean> {
    return await accountReader(this.ctx.exports, this.ctx.props.userObjectId)(api => hasRepoIdAccess(api, repoId));
  }

  async hasRepoNameAccess(owner: string, repo: string): Promise<boolean> {
    return await accountReader(this.ctx.exports, this.ctx.props.userObjectId)(
      api => hasRepoNameAccess(api, owner, repo));
  }

  async checkSubresourceAccess(subresources: string[]): Promise<boolean[]> {
    const accounts = this.ctx.exports.UserAccount;
    return await accounts.get(accounts.idFromString(this.ctx.props.userObjectId))
      .checkSubresourceAccess(subresources);
  }
}

// Admits an observer only if their own account can read every repository a binding's reads
// reported, as its UserAccount last learned (see UserAccount.checkSubresourceAccess).
const verifyRepoAccess = observerAccessVerifier({
  hasCollectionAccess: (verifier: Fetcher<GitHubVerifierApi>, subresources: readonly string[]) =>
    verifier.checkSubresourceAccess([...subresources]),
});

/** Refuses issue search results from outside the repository named `current`, logging why. */
function assertSearchScope(
  current: { owner: string; repo: string }, results: readonly Pick<GitHubIssueResponse, "html_url">[],
): void {
  try {
    assertIssueSearchResultsInRepo(current.owner, current.repo, results);
  } catch (error) {
    logger.warn("GitHub issue search scope validation failed", {
      event: "issue.search.scope.validation.failed", error,
    });
    throw error;
  }
}

@validateRpc()
export class GitHubGatekeeperImpl extends DurableObject<Env, GitHubGatekeeperImplProps>
  implements Gatekeeper<GitHubRepoSession | GitHubIssue | GitHubPullRequest> {
  readonly #assignmentWrites = new SerialTaskQueue();

  #pendingActionsCache?: GitHubAction[];

  /**
   * Commit ids this instance has served from the workspace git cache as part of simulating
   * queued pushes (branch heads *and* the intermediate commits of pending chains). Session
   * advertising callbacks consult it (via `isSimulatedCommitId`) to withhold these ids: they are
   * not on GitHub yet, so advertising one would record a wrong pull-routing hint that outlives a
   * rejection. In-memory only -- entries are always recorded in the same call that returns the
   * ids, so a restart cannot leak an unfiltered id.
   */
  #servedSimulatedCommitIds = new Set<GitOid>();

  /**
   * Whether the bound repository is public, as its owner's account last found it (see
   * #reportsPublicRepo). Each answer is dated from when its request started and overlapping checks
   * share one request, so a late answer can't outlast a newer one. Visibility is the repository's
   * own, whoever asks, so the cache needs no partition by connection.
   */
  readonly #repoVisibility = new KvTtlCache(this.ctx.storage.kv, () => "repo",
    { name: "repo-visibility" });

  constructor(ctx: DurableObjectState<GitHubGatekeeperImplProps>, env: Env) {
    super(ctx, env);
    this.#discardNameAddressedCaches();
  }

  /**
   * Discards, once, what the caches held when this binding's reads were addressed by name: a name
   * the repository left could then have served another repository's data, which a read now
   * reporting the pinned id must not return. Run before anything can read them. The
   * generation-checked caches are invalidated by moving the generation; the discussion streams,
   * which no generation covers, are deleted. Finished CI logs stay: each is revalidated by job id
   * beneath the pinned repository before use, and dropped if it isn't there.
   */
  #discardNameAddressedCaches(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get<boolean>("cachesByRepoId")) return;
    this.#clearCaches();
    for (const prefix of ["discussionComments:", "pullReviewComments:"]) {
      for (const [key] of kv.list({ prefix })) kv.delete(key);
    }
    kv.put("cachesByRepoId", true);
  }

  #userAccount() {
    return this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
  }

  #repoPin?: Promise<PinnedRepo>;
  #inFlightPullThreadScans = new Map<string, InFlightPullThreadScan>();

  /**
   * The bound repository with its GitHub id, which every request addresses it by and every read
   * reports (see PinnedRepo, authorizeRead). The id is read once from the repository root, the one
   * path whose redirect is followed unpinned (see redirectTarget), and stored. Until a probe
   * succeeds nothing is read or written through the binding, since its name alone may by then name
   * another repository. A probe GitHub redirected anywhere else is not retried while this instance
   * lives; any other failure is retried by the next call.
   *
   * A binding that read before ids were pinned is pinned to the repository its name names at its
   * first read since: that may not be the one it read then, should the name have passed to another
   * repository meanwhile, and nothing recorded can tell.
   */
  #pinnedRepo(): Promise<PinnedRepo> {
    const { owner, repo } = this.ctx.props;
    return this.#repoPin ??= (async () => {
      let id = this.ctx.storage.kv.get<number>("repoId");
      if (id === undefined) {
        try {
          ({ id } = await withAccountApi(this.#userAccount(), api => api.getRepo(owner, repo),
            { replayable: true }));
          if (!Number.isSafeInteger(id) || id < 1) throw new Error(`GitHub answered ${owner}/${repo} without its id.`);
          this.ctx.storage.kv.put("repoId", id);
        } catch (error) {
          logger.warn("failed to pin the GitHub repository id; refusing all requests", {
            event: "repo.pin.failed", error,
          });
          if (!(error instanceof GitHubApiError && error.status >= 300 && error.status < 400)) {
            this.#repoPin = undefined;
          }
          throw error;
        }
      }
      return { owner, repo, id };
    })();
  }

  async #withApi<T>(fn: (api: GitHubApi) => Promise<T>): Promise<T> {
    return await withAccountApi(this.#userAccount(), fn, { repo: await this.#pinnedRepo() });
  }

  /**
   * `#withApi` for reads safe to send twice: a token a refresh replaced in flight reruns `fn` once
   * instead of failing. An apply's follow-up reads need this, since failing them after GitHub
   * accepted the mutation leaves the action pending, and retrying it repeats the mutation.
   */
  async #readApi<T>(fn: (api: GitHubApi) => Promise<T>, options?: { connectionGeneration?: string }): Promise<T> {
    return await withAccountApi(this.#userAccount(), fn,
      { replayable: true, repo: await this.#pinnedRepo(), connectionGeneration: options?.connectionGeneration });
  }

  /**
   * Authorizes a read made through this binding, reporting the repository it was made in, by its
   * id, as the subresource it depends on (see repoSubresourceId): whatever a read returned, an
   * observer can see it only if they can read that repository. Every read, hook deliveries and
   * each page of a listing included, authorizes through here, so none can leave it out.
   */
  async authorizeRead(
    approvalQueue: RpcStub<ApprovalQueue>, observation: Omit<ObservationDescription, "subresources">,
  ): Promise<void> {
    const { id } = await this.#pinnedRepo();
    await approvalQueue.authorizeObservation({ ...observation, subresources: [repoSubresourceId(id)] });
  }

  /**
   * The bound repository's owner and name now, read by its id, since a rename or a transfer changes
   * them. Asked of GitHub each time, with the last answer's ETag, so an unchanged repository
   * answers 304, which costs no rate limit.
   */
  async #currentRepoName(
    options?: { preserveErrorStatus?: true; connectionGeneration?: string },
  ): Promise<{ owner: string; repo: string }> {
    const { id } = await this.#pinnedRepo();
    return await this.#loadCachedWithEtag(this.#cacheKey("repo-name", String(id)), 0, async etag => {
      const result = await this.#readApi(api =>
        api.getRepoByIdConditional(id, { ifNoneMatch: etag, preserveErrorStatus: options?.preserveErrorStatus }),
      { connectionGeneration: options?.connectionGeneration });
      return result.status === 304
        ? result
        : { ...result, data: { owner: result.data.owner.login, repo: result.data.name } };
    });
  }

  /**
   * Sends a git smart-HTTP request to the bound repository. github.com addresses git only by owner
   * and name, so `send` is given the name the repository has now, read by its id (see
   * #currentRepoName). With `confirm`, as for a fetch, the response is refused if that name changed
   * before GitHub answered: the name it left may already name another repository, which would then
   * have served the request instead. GitHub has routed the request once its response arrives, so a
   * pack still streaming after this check comes from the repository checked. A push is sent
   * unconfirmed: GitHub has applied it by the time it answers, so a check then could only report,
   * not prevent, its delivery to a repository that took the name between the lookup and the push.
   */
  async #gitRequest(
    send: (owner: string, repo: string) => Promise<Response>, options: { confirm: boolean },
  ): Promise<Response> {
    const current = await this.#currentRepoName();
    const response = await send(current.owner, current.repo);
    if (!options.confirm) return response;
    const after = await this.#currentRepoName().catch(async (error: unknown) => {
      await response.body?.cancel();
      throw error;
    });
    if (after.owner !== current.owner || after.repo !== current.repo) {
      await response.body?.cancel();
      throw new Error(`The GitHub repository was renamed from ${current.owner}/${current.repo} ` +
        "during a git request, which may have reached the repository now using its old name. " +
        "Please retry it.");
    }
    return response;
  }

  #counterKey(name: string): string {
    return `counter:${name}`;
  }

  #nextCounter(name: string): number {
    const key = this.#counterKey(name);
    const value = (this.ctx.storage.kv.get<number>(key) ?? 0) + 1;
    this.ctx.storage.kv.put(key, value);
    return value;
  }

  #nextActionId(): number {
    return this.#nextCounter("action");
  }

  #nextProvisionalResourceId(): string {
    return `~${this.#nextCounter("resource")}`;
  }

  #nextProvisionalCommentId(prefix: string): string {
    return `~${prefix}${this.#nextCounter(prefix)}`;
  }

  #cacheKey(kind: string, ...parts: string[]): string {
    return ["cache", kind, ...parts].join(":");
  }

  #cacheGeneration(): number {
    return this.ctx.storage.kv.get<number>("cacheGeneration") ?? 0;
  }

  #loadCached<T>(key: string, ttlMs: number): T | undefined {
    const cached = this.ctx.storage.kv.get<Cached<T>>(key);
    if (!cached) return undefined;
    if (cached.generation !== this.#cacheGeneration()) return undefined;
    if (Date.now() - cached.fetchedAt >= ttlMs) return undefined;
    return cached.value;
  }

  #getCachedRecord<T>(key: string): Cached<T> | undefined {
    const cached = this.ctx.storage.kv.get<Cached<T>>(key);
    if (!cached) return undefined;
    if (cached.generation !== this.#cacheGeneration()) return undefined;
    return cached;
  }

  /**
   * Stores `value`, read under cache `generation` (taken before the read began). Skipped when an
   * apply has moved the generation since: the read may have straddled it and seen the old state.
   * Best-effort: a value past Durable Object storage's 2 MB cap is left uncached, not an error.
   */
  #storeCached<T>(key: string, value: T, generation: number, etag?: string, fetchedAt = Date.now()): void {
    if (generation !== this.#cacheGeneration()) return;
    try {
      this.ctx.storage.kv.put<Cached<T>>(key, { fetchedAt, value, etag, generation });
    } catch (error) {
      logger.warn("failed to cache a GitHub read", { event: "cache.store.failed", error });
    }
  }

  /** The cached value under `key`, else `load()`'s result, cached for later reads. */
  async #cachedRead<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const cached = this.#loadCached<T>(key, ttlMs);
    if (cached !== undefined) return cached;
    const generation = this.#cacheGeneration();
    const value = await load();
    this.#storeCached(key, value, generation);
    return value;
  }

  async #loadCachedWithEtag<T>(
    key: string,
    ttlMs: number,
    loader: (etag?: string) => Promise<ConditionalRequestResult<T>>,
  ): Promise<T> {
    const cached = this.#getCachedRecord<T>(key);
    if (cached && Date.now() - cached.fetchedAt < ttlMs) {
      return cached.value;
    }

    const generation = this.#cacheGeneration();
    const response = await loader(cached?.etag);
    if (response.status === 304) {
      if (!cached) {
        throw new Error(`GitHub returned 304 for uncached resource ${key}.`);
      }
      this.#storeCached(key, cached.value, generation, response.headers.get("etag") ?? cached.etag);
      return cached.value;
    }

    this.#storeCached(key, response.data, generation, response.headers.get("etag") ?? undefined);
    return response.data;
  }

  #clearCaches(): void {
    this.ctx.storage.kv.put("cacheGeneration", this.#cacheGeneration() + 1);
  }

  #discussionCommentStateKey(realId: string): string {
    return `discussionComments:${realId}:state`;
  }

  #discussionCommentEntryPrefix(realId: string): string {
    return `discussionComments:${realId}:entry:`;
  }

  #discussionCommentEntryKey(realId: string, commentId: string): string {
    return `${this.#discussionCommentEntryPrefix(realId)}${commentId}`;
  }

  #getDiscussionCommentState(realId: string): StoredDiscussionCommentState | undefined {
    return this.ctx.storage.kv.get<StoredDiscussionCommentState>(this.#discussionCommentStateKey(realId));
  }

  #putDiscussionCommentState(realId: string, state: StoredDiscussionCommentState): void {
    this.ctx.storage.kv.put(this.#discussionCommentStateKey(realId), state);
  }

  #ensureDiscussionCommentState(realId: string, commentCount?: number): StoredDiscussionCommentState {
    const existing = this.#getDiscussionCommentState(realId);
    if (existing) {
      if (commentCount === 0 && existing.depth === 0 && !existing.exhausted) {
        existing.exhausted = true;
        this.#putDiscussionCommentState(realId, existing);
      }
      return existing;
    }

    const state: StoredDiscussionCommentState = {
      depth: 0,
      freshness: Date.now(),
      exhausted: commentCount === 0,
      ids: [],
    };
    this.#putDiscussionCommentState(realId, state);
    return state;
  }

  #resetDiscussionCommentState(realId: string, commentCount?: number): StoredDiscussionCommentState {
    const existing = this.#getDiscussionCommentState(realId);
    for (const commentId of existing?.ids ?? []) {
      this.ctx.storage.kv.delete(this.#discussionCommentEntryKey(realId, commentId));
    }

    const state: StoredDiscussionCommentState = {
      depth: 0,
      freshness: Date.now(),
      exhausted: commentCount === 0,
      ids: [],
    };
    this.#putDiscussionCommentState(realId, state);
    return state;
  }

  #readIndexedEntries<T>(ids: string[], prefix: string, label: string): T[] {
    const entries = new Map<string, T>();
    for (const [key, value] of this.ctx.storage.kv.list<T>({ prefix })) {
      entries.set(key.slice(prefix.length), value);
    }

    return ids.map(id => {
      const entry = entries.get(id);
      if (!entry) {
        throw new Error(`Cached GitHub ${label} ${id} is missing.`);
      }
      return entry;
    });
  }

  #readDiscussionCommentSlice(realId: string, offset: number, limit: number): GitHubDiscussionCommentEntry[] {
    const state = this.#getDiscussionCommentState(realId);
    if (!state) return [];

    return this.#readIndexedEntries<GitHubDiscussionCommentEntry>(
      state.ids.slice(offset, offset + limit),
      this.#discussionCommentEntryPrefix(realId),
      "discussion comment",
    );
  }

  async #syncDiscussionComments(realId: string, commentCount?: number): Promise<StoredDiscussionCommentState> {
    let state = this.#ensureDiscussionCommentState(realId, commentCount);
    if (commentCount !== undefined && state.depth > commentCount) {
      state = this.#resetDiscussionCommentState(realId, commentCount);
    }
    if (Date.now() - state.freshness < ENTITY_CACHE_TTL_MS) {
      return state;
    }

    const since = new Date(Math.max(0, state.freshness - DISCUSSION_SYNC_OVERLAP_MS)).toISOString();
    const knownIds = new Set(state.ids);
    const updates = new Map<string, GitHubDiscussionCommentEntry>();
    const appended: GitHubDiscussionCommentEntry[] = [];
    let changedCount = 0;

    for (let page = 1; ; page += 1) {
      const batch = await this.#withApi(api =>
        api.listIssueComments(
          this.ctx.props.owner,
          this.ctx.props.repo,
          Number(realId),
          page,
          100,
          since,
        ));
      changedCount += batch.length;
      if (changedCount > DISCUSSION_SYNC_BAIL_LIMIT) {
        return this.#resetDiscussionCommentState(realId, commentCount);
      }

      for (const comment of batch) {
        const normalized = discussionCommentFromResponse(comment);
        if (knownIds.has(normalized.id)) {
          updates.set(normalized.id, normalized);
        } else if (state.exhausted) {
          appended.push(normalized);
          knownIds.add(normalized.id);
        }
      }

      if (batch.length < 100) {
        break;
      }
    }

    for (const [commentId, comment] of updates) {
      this.ctx.storage.kv.put(this.#discussionCommentEntryKey(realId, commentId), comment);
    }

    if (appended.length > 0) {
      appended.sort((a, b) => {
        const delta = a.createdAt.getTime() - b.createdAt.getTime();
        return delta === 0 ? a.id.localeCompare(b.id) : delta;
      });
      for (const comment of appended) {
        this.ctx.storage.kv.put(this.#discussionCommentEntryKey(realId, comment.id), comment);
        state.ids.push(comment.id);
      }
      state.depth = state.ids.length;
    }

    state.freshness = Date.now();
    this.#putDiscussionCommentState(realId, state);
    return state;
  }

  async #materializeDiscussionCommentDepth(
    realId: string,
    targetDepth: number,
    chunkHint: number,
  ): Promise<StoredDiscussionCommentState> {
    let state = this.#ensureDiscussionCommentState(realId);
    if (targetDepth <= state.depth || state.exhausted) {
      return state;
    }

    const chunkSize = Math.max(1, Math.min(100, state.chunkSize ?? chunkHint));
    state.chunkSize = chunkSize;
    let restarted = false;

    while (state.depth < targetDepth && !state.exhausted) {
      const knownIds = new Set(state.ids);
      const page = Math.floor(state.depth / chunkSize) + 1;
      const batch = await this.#withApi(api =>
        api.listIssueComments(
          this.ctx.props.owner,
          this.ctx.props.repo,
          Number(realId),
          page,
          chunkSize,
        ));
      const normalized = batch.map(discussionCommentFromResponse);

      if (state.depth > 0 && normalized.some(comment => knownIds.has(comment.id))) {
        if (restarted) {
          throw new Error(`GitHub discussion pagination shifted while loading #${realId}. Retry the request.`);
        }
        state = this.#resetDiscussionCommentState(realId);
        state.chunkSize = chunkSize;
        restarted = true;
        continue;
      }

      restarted = false;
      for (const comment of normalized) {
        if (knownIds.has(comment.id)) continue;
        this.ctx.storage.kv.put(this.#discussionCommentEntryKey(realId, comment.id), comment);
        state.ids.push(comment.id);
        knownIds.add(comment.id);
      }

      state.depth = state.ids.length;
      if (batch.length < chunkSize) {
        state.exhausted = true;
        state.freshness = Date.now();
      }
      this.#putDiscussionCommentState(realId, state);
    }

    return state;
  }

  #pullReviewCommentStateKey(realId: string): string {
    return `pullReviewComments:${realId}:state`;
  }

  #pullReviewCommentEntryPrefix(realId: string): string {
    return `pullReviewComments:${realId}:entry:`;
  }

  #pullReviewCommentEntryKey(realId: string, commentId: string): string {
    return `${this.#pullReviewCommentEntryPrefix(realId)}${commentId}`;
  }

  #getPullReviewCommentState(realId: string): StoredPullReviewCommentState | undefined {
    return this.ctx.storage.kv.get<StoredPullReviewCommentState>(this.#pullReviewCommentStateKey(realId));
  }

  #putPullReviewCommentState(realId: string, state: StoredPullReviewCommentState): void {
    this.ctx.storage.kv.put(this.#pullReviewCommentStateKey(realId), state);
  }

  #ensurePullReviewCommentState(realId: string): StoredPullReviewCommentState {
    const existing = this.#getPullReviewCommentState(realId);
    if (existing) {
      return existing;
    }

    const state: StoredPullReviewCommentState = {
      depth: 0,
      freshness: Date.now(),
      exhausted: false,
      ids: [],
    };
    this.#putPullReviewCommentState(realId, state);
    return state;
  }

  #resetPullReviewCommentState(realId: string): StoredPullReviewCommentState {
    const existing = this.#getPullReviewCommentState(realId);
    for (const commentId of existing?.ids ?? []) {
      this.ctx.storage.kv.delete(this.#pullReviewCommentEntryKey(realId, commentId));
    }

    const state: StoredPullReviewCommentState = {
      depth: 0,
      freshness: Date.now(),
      exhausted: false,
      ids: [],
    };
    this.#putPullReviewCommentState(realId, state);
    return state;
  }

  #readAllPullReviewComments(realId: string): GitHubPullRequestReviewCommentResponse[] {
    const state = this.#getPullReviewCommentState(realId);
    if (!state) return [];

    return this.#readIndexedEntries<GitHubPullRequestReviewCommentResponse>(
      state.ids,
      this.#pullReviewCommentEntryPrefix(realId),
      "pull review comment",
    );
  }

  async #syncPullReviewComments(realId: string): Promise<StoredPullReviewCommentState> {
    const state = this.#ensurePullReviewCommentState(realId);
    if (Date.now() - state.freshness < ENTITY_CACHE_TTL_MS) {
      return state;
    }

    const since = new Date(Math.max(0, state.freshness - DISCUSSION_SYNC_OVERLAP_MS)).toISOString();
    const knownIds = new Set(state.ids);
    const updates = new Map<string, GitHubPullRequestReviewCommentResponse>();
    const appended: GitHubPullRequestReviewCommentResponse[] = [];
    let changedCount = 0;

    for (let page = 1; ; page += 1) {
      const batch = await this.#readApi(api =>
        api.listPullRequestReviewComments(
          this.ctx.props.owner,
          this.ctx.props.repo,
          Number(realId),
          page,
          100,
          since,
        ));
      changedCount += batch.length;
      if (changedCount > DISCUSSION_SYNC_BAIL_LIMIT) {
        return this.#resetPullReviewCommentState(realId);
      }

      for (const comment of batch) {
        const commentId = String(comment.id);
        if (knownIds.has(commentId)) {
          updates.set(commentId, comment);
        } else if (state.exhausted) {
          appended.push(comment);
          knownIds.add(commentId);
        }
      }

      if (batch.length < 100) {
        break;
      }
    }

    for (const [commentId, comment] of updates) {
      this.ctx.storage.kv.put(this.#pullReviewCommentEntryKey(realId, commentId), comment);
    }

    if (appended.length > 0) {
      appended.sort((a, b) => {
        const delta = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
        return delta === 0 ? a.id - b.id : delta;
      });
      for (const comment of appended) {
        const commentId = String(comment.id);
        this.ctx.storage.kv.put(this.#pullReviewCommentEntryKey(realId, commentId), comment);
        state.ids.push(commentId);
      }
      state.depth = state.ids.length;
    }

    state.freshness = Date.now();
    this.#putPullReviewCommentState(realId, state);
    return state;
  }

  async #materializeAllPullReviewComments(realId: string): Promise<GitHubPullRequestReviewCommentResponse[]> {
    let state = this.#ensurePullReviewCommentState(realId);
    const chunkSize = Math.max(1, Math.min(100, state.chunkSize ?? 100));
    state.chunkSize = chunkSize;
    let restarted = false;

    while (!state.exhausted) {
      const knownIds = new Set(state.ids);
      const page = Math.floor(state.depth / chunkSize) + 1;
      const batch = await this.#withApi(api =>
        api.listPullRequestReviewComments(
          this.ctx.props.owner,
          this.ctx.props.repo,
          Number(realId),
          page,
          chunkSize,
        ));

      if (state.depth > 0 && batch.some(comment => knownIds.has(String(comment.id)))) {
        if (restarted) {
          throw new Error(`GitHub pull review comment pagination shifted while loading #${realId}. Retry the request.`);
        }
        state = this.#resetPullReviewCommentState(realId);
        state.chunkSize = chunkSize;
        restarted = true;
        continue;
      }

      restarted = false;
      for (const comment of batch) {
        const commentId = String(comment.id);
        if (knownIds.has(commentId)) continue;
        this.ctx.storage.kv.put(this.#pullReviewCommentEntryKey(realId, commentId), comment);
        state.ids.push(commentId);
        knownIds.add(commentId);
      }

      state.depth = state.ids.length;
      if (batch.length < chunkSize) {
        state.exhausted = true;
        state.freshness = Date.now();
      }
      this.#putPullReviewCommentState(realId, state);
    }

    return this.#readAllPullReviewComments(realId);
  }

  #actionRecordKey(approvalId: number): string {
    return `action:${approvalId}`;
  }

  #retiredActionRecordKey(approvalId: number): string {
    return `retiredAction:${approvalId}`;
  }

  #getLiveActionRecord(approvalId: number): StoredActionRecord | undefined {
    return this.ctx.storage.kv.get<StoredActionRecord>(this.#actionRecordKey(approvalId));
  }

  #getActionRecord(approvalId: number): StoredActionRecord | undefined {
    return this.#getLiveActionRecord(approvalId)
      ?? this.ctx.storage.kv.get<StoredActionRecord>(this.#retiredActionRecordKey(approvalId));
  }

  #requireActionRecord(approvalId: number): StoredActionRecord {
    const record = this.#getActionRecord(approvalId);
    if (!record) {
      throw new Error(`No queued GitHub action exists with id ${approvalId}.`);
    }
    return record;
  }

  #putActionRecord(approvalId: number, record: StoredActionRecord): void {
    this.ctx.storage.kv.put(this.#actionRecordKey(approvalId), record);
  }

  #putRetiredActionRecord(approvalId: number, record: StoredActionRecord): void {
    this.ctx.storage.kv.put(this.#retiredActionRecordKey(approvalId), record);
  }

  #retireActionRecord(approvalId: number, record: StoredActionRecord): void {
    this.ctx.storage.kv.delete(this.#actionRecordKey(approvalId));
    this.#putRetiredActionRecord(approvalId, record);
  }

  #stageAction(action: GitHubAction): void {
    this.#putActionRecord(action.approvalId, {
      action,
      state: "staged",
    });
    this.#pendingActionsCache = undefined;
  }

  #listPendingActions(): GitHubAction[] {
    if (!this.#pendingActionsCache) {
      this.#pendingActionsCache = [...this.ctx.storage.kv.list<StoredActionRecord>({ prefix: "action:" })]
        .map(([, value]) => value)
        .filter(record => record.state === "pending")
        .map(record => record.action)
        .toSorted((a, b) => a.submittedAt - b.submittedAt);
    }

    return this.#pendingActionsCache;
  }

  /**
   * Promotes a staged action to pending, unless it has already left `staged`: the overseer can
   * apply or reject it before `submitAction()` replies, and promoting the retired record would
   * revive it as a simulated pending action and unbind its provisional ID. `record` is updated in
   * place, so a caller holding it writes back the new state.
   */
  #markActionPending(record: StoredActionRecord | undefined): void {
    if (record?.state !== "staged") return;
    const action = record.action;
    record.state = "pending";
    this.#putActionRecord(action.approvalId, record);
    this.#pendingActionsCache = undefined;
    if (action.type === "createIssue" || action.type === "createPullRequest") {
      this.ctx.storage.kv.put<StoredProvisionalResource>(`provisional:${action.provisionalId}`, {
        kind: action.type === "createIssue" ? "issue" : "pull",
      });
    }
    this.#clearCaches();
  }

  #markActionApproved(action: GitHubAction, revertInfo?: GitHubRevertInfo): void {
    const record = this.#requireActionRecord(action.approvalId);
    record.state = "approved";
    record.appliedAt = Date.now();
    if (revertInfo) {
      record.revertInfo = revertInfo;
    }
    this.#retireActionRecord(action.approvalId, record);
    this.#pendingActionsCache = undefined;
  }

  #markActionRejected(action: GitHubAction): void {
    const record = this.#requireActionRecord(action.approvalId);
    record.state = "rejected";
    record.rejectedAt = Date.now();
    this.#retireActionRecord(action.approvalId, record);
    this.#pendingActionsCache = undefined;
  }

  #actionDependsOnResource(action: GitHubAction, kind: EntityKind, provisionalId: string): boolean {
    switch (action.type) {
      case "createIssue":
      case "createPullRequest":
        return action.provisionalId === provisionalId;
      case "setTitle":
      case "setBody":
      case "setProjectField":
      case "setMilestone":
      case "setAssignees":
      case "addLabels":
      case "removeLabels":
      case "changeState":
      case "postComment":
        return action.targetKind === kind && action.targetId === provisionalId;
      case "postReview":
      case "replyToDiffComment":
      case "mergePullRequest":
        return kind === "pull" && action.pullId === provisionalId;
      case "push":
        return false;  // pushes target a branch, never an issue/PR
    }
  }

  #rejectActionsForResource(kind: EntityKind, provisionalId: string): void {
    for (const pending of this.#listPendingActions()) {
      if (this.#actionDependsOnResource(pending, kind, provisionalId)) {
        this.#markActionRejected(pending);
      }
    }
  }

  /**
   * Discards a push along with every queued `createPullRequest` whose head or base is the push's
   * branch, if that branch no longer exists without it -- on the remote or as the outcome of the
   * remaining queued pushes -- and everything queued against the doomed pull request. A push no
   * create depends on is discarded without reading GitHub, so a dead connection cannot block it.
   * Otherwise the branch is read before anything is marked, and everything after the read runs
   * without yielding, so a pull request queued during it is cascaded too, and a push applied during
   * it is refused rather than overwritten as discarded. A failed read still discards the push but
   * cascades nothing, leaving its creates for the user to discard. Returns whether anything was
   * cascaded.
   */
  async #rejectPush(push: PushAction): Promise<boolean> {
    const dependsOnBranch = (action: GitHubAction): action is CreatePullRequestAction =>
      action.type === "createPullRequest" &&
      (action.options.head === push.branch || action.options.base === push.branch);
    // `undefined`: not read, since nothing depended on the branch (and without an await, nothing
    // can be queued before the mark), or the read failed; `null`: the branch does not exist on GitHub.
    const realHead = this.#listPendingActions().some(dependsOnBranch)
      ? await this.#withApi(api => api.getBranchHead(this.ctx.props.owner, this.ctx.props.repo, push.branch))
        .catch(error => {
          logger.warn("failed to read the branch a rejected push targeted", { event: "push.reject.branch.read.failed", error });
          return undefined;
        })
      : undefined;
    // The read yields, so a concurrent apply or discard may have settled the push meanwhile.
    const { state } = this.#requireActionRecord(push.approvalId);
    if (state === "approved") {
      throw new Error(`GitHub action ${push.approvalId} was applied while it was being discarded.`);
    }
    if (state === "rejected") return false;
    // Marked before simulating, which takes the push out of the queued pushes it overlays.
    this.#markActionRejected(push);
    if (realHead === undefined || this.#simulateBranchHead(push.branch, realHead) !== null) return false;
    const creates = this.#listPendingActions().filter(dependsOnBranch);
    for (const create of creates) {
      this.#rejectActionsForResource("pull", create.provisionalId);  // the create included
      this.ctx.storage.kv.delete(`provisional:${create.provisionalId}`);
    }
    return creates.length > 0;
  }

  #rejectReplyDependencyChain(rootCommentIds: string[]): void {
    const pendingActions = this.#listPendingActions();
    const pendingReplies = pendingActions.filter(
      (action): action is ReplyToDiffCommentAction => action.type === "replyToDiffComment",
    );
    const queue = [...rootCommentIds];
    const seen = new Set<string>(rootCommentIds);

    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) {
        break;
      }
      for (const reply of pendingReplies) {
        if (reply.commentId === current) {
          this.#markActionRejected(reply);
          if (!seen.has(reply.provisionalCommentId)) {
            seen.add(reply.provisionalCommentId);
            queue.push(reply.provisionalCommentId);
          }
        }
      }
    }
  }

  #getProvisionalResource(id: string): StoredProvisionalResource | undefined {
    return this.ctx.storage.kv.get<StoredProvisionalResource>(`provisional:${id}`);
  }

  #setProvisionalResource(id: string, record: StoredProvisionalResource): void {
    this.ctx.storage.kv.put(`provisional:${id}`, record);
  }

  #resolveProvisionalId(id: string): string | undefined {
    const provisional = this.#getProvisionalResource(id);
    return provisional?.realId;
  }

  #entityIdMatches(targetId: string, logicalId: string): boolean {
    if (targetId === logicalId) return true;
    const targetResolved = targetId.startsWith("~") ? this.#resolveProvisionalId(targetId) : targetId;
    const logicalResolved = logicalId.startsWith("~") ? this.#resolveProvisionalId(logicalId) : logicalId;
    return !!targetResolved && !!logicalResolved && targetResolved === logicalResolved;
  }

  #pendingActionsForEntity(kind: EntityKind, logicalId: string): GitHubAction[] {
    return this.#listPendingActions().filter(action => {
      if (action.type === "createIssue" || action.type === "createPullRequest" ||
          action.type === "push") {
        return false;
      }

      if (action.type === "postReview" || action.type === "replyToDiffComment" || action.type === "mergePullRequest") {
        if (kind !== "pull") return false;
        return this.#entityIdMatches(action.pullId, logicalId);
      }

      return action.targetKind === kind && this.#entityIdMatches(action.targetId, logicalId);
    });
  }

  #findCreateAction(id: string, kind: EntityKind): CreateIssueAction | CreatePullRequestAction | undefined {
    return this.#listPendingActions().find(action => {
      if (kind === "issue" && action.type === "createIssue") {
        return action.provisionalId === id;
      }
      if (kind === "pull" && action.type === "createPullRequest") {
        return action.provisionalId === id;
      }
      return false;
    }) as CreateIssueAction | CreatePullRequestAction | undefined;
  }

  #rewriteKnownReferences(text: string, requireAll: boolean): string {
    return text.replace(/#(~\d+)/g, (_, provisionalId: string) => {
      const realId = this.#resolveProvisionalId(provisionalId);
      if (!realId && requireAll) {
        throw new Error(
          `Reference ${provisionalId} points to a provisional issue or pull request that has not been created on GitHub yet. Retry after its create action is approved.`,
        );
      }

      return realId ? `#${realId}` : `#${provisionalId}`;
    });
  }

  async #getViewerActor(): Promise<GitHubActor> {
    const viewer = await this.#loadCachedWithEtag<StoredViewer>(
      this.#cacheKey("viewer"),
      VIEWER_CACHE_TTL_MS,
      async etag => {
        const result = await this.#withApi(api => api.getViewerConditional({ ifNoneMatch: etag }));
        if (result.status === 304) {
          return result;
        }

        const actor = actorFromUser(result.data);
        if (!actor) {
          throw new Error("Failed to identify the connected GitHub account.");
        }

        return {
          status: 200,
          headers: result.headers,
          data: {
            actor,
            fetchedAt: Date.now(),
          },
        };
      },
    );
    return viewer.actor;
  }

  #pendingExistingEntityIds(kind: EntityKind): Set<string> {
    const ids = new Set<string>();
    for (const action of this.#listPendingActions()) {
      let targetId: string | undefined;
      switch (action.type) {
        case "setTitle":
        case "setBody":
        case "setProjectField":
        case "setMilestone":
        case "setAssignees":
        case "addLabels":
        case "removeLabels":
        case "changeState":
        case "postComment":
          if (action.targetKind === kind) {
            targetId = action.targetId;
          }
          break;
        case "postReview":
        case "replyToDiffComment":
        case "mergePullRequest":
          if (kind === "pull") {
            targetId = action.pullId;
          }
          break;
        default:
          break;
      }

      if (!targetId) continue;
      const realId = targetId.startsWith("~") ? this.#resolveProvisionalId(targetId) : targetId;
      if (realId) {
        ids.add(realId);
      }
    }
    return ids;
  }



  async #getRepoMetadata(): Promise<GitHubRepoMetadata> {
    // "repo-v2": the stored shape gained `defaultBranch`, and etag revalidation can keep an
    // old-shaped entry alive past the TTL indefinitely, so a shape change needs a new key.
    const key = this.#cacheKey("repo-v2", this.ctx.props.owner, this.ctx.props.repo);
    return await this.#loadCachedWithEtag<GitHubRepoMetadata>(key, ENTITY_CACHE_TTL_MS, async etag => {
      const result = await this.#withApi(api =>
        api.getRepoConditional(this.ctx.props.owner, this.ctx.props.repo, { ifNoneMatch: etag })
      );
      if (result.status === 304) {
        return result;
      }

      return {
        status: 200,
        headers: result.headers,
        data: {
          ...repoRef(result.data.owner.login, result.data.name),
          description: result.data.description ?? undefined,
          visibility: result.data.visibility ?? (result.data.private ? "private" : "public"),
          defaultBranch: result.data.default_branch,
        },
      };
    });
  }

  #getPendingStateInfo(
    targetKind: EntityKind,
    targetId: string,
  ): { state: GitHubIssueState; reason?: "completed" | "notPlanned" } | undefined {
    const latestStateAction = [...this.#pendingActionsForEntity(targetKind, targetId)]
      .toReversed()
      .find((action): action is ChangeStateAction | MergePullRequestAction =>
        action.type === "changeState" || action.type === "mergePullRequest",
      );

    if (!latestStateAction) {
      return undefined;
    }

    if (latestStateAction.type === "mergePullRequest") {
      return { state: "closed" };
    }

    return {
      state: latestStateAction.state,
      reason: latestStateAction.reason,
    };
  }

  async #getCurrentStateInfo(
    targetKind: EntityKind,
    targetId: string,
  ): Promise<{ state: GitHubIssueState; reason?: "completed" | "notPlanned" }> {
    const pending = this.#getPendingStateInfo(targetKind, targetId);
    if (pending) {
      return {
        state: pending.state,
        reason: pending.reason,
      };
    }

    const realId = targetId.startsWith("~") ? this.#resolveProvisionalId(targetId) : targetId;
    if (!realId) {
      const details = targetKind === "issue"
        ? await this.#getIssueDetails(targetId)
        : await this.#getPullRequestDetails(targetId);
      return {
        state: details.state,
        reason: undefined,
      };
    }

    const current = await this.#withApi(api => api.getIssue(this.ctx.props.owner, this.ctx.props.repo, Number(realId)));
    return {
      state: current.state,
      reason: normalizeStateReason(current.state_reason),
    };
  }

  async #getIssueDetails(logicalId: string): Promise<GitHubIssueDetails> {
    if (logicalId.startsWith("~")) {
      const provisional = this.#getProvisionalResource(logicalId);
      if (!provisional || provisional.kind !== "issue") {
        throw new Error(`No provisional issue exists with id ${logicalId}`);
      }

      if (provisional.realId) {
        const remote = await this.#getRemoteIssueDetails(provisional.realId);
        return this.#overlayIssueLike(remote, "issue", logicalId);
      }

      const createAction = this.#findCreateAction(logicalId, "issue") as CreateIssueAction | undefined;
      if (!createAction) {
        throw new Error(`Provisional issue ${logicalId} is no longer available.`);
      }

      const provisionalIssue = await this.#buildProvisionalIssueDetails(createAction);
      return this.#overlayIssueLike(provisionalIssue, "issue", logicalId, true);
    }

    return this.#overlayIssueLike(await this.#getRemoteIssueDetails(logicalId), "issue", logicalId);
  }

  async #getPullRequestDetails(logicalId: string, gitCache?: RpcStub<GitCache>, ttlMs = ENTITY_CACHE_TTL_MS)
      : Promise<GitHubPullRequestDetails> {
    if (logicalId.startsWith("~")) {
      const provisional = this.#getProvisionalResource(logicalId);
      if (!provisional || provisional.kind !== "pull") {
        throw new Error(`No provisional pull request exists with id ${logicalId}`);
      }

      if (provisional.realId) {
        const remote = await this.#getRemotePullRequestDetails(provisional.realId, ttlMs);
        return await this.#overlaySimulatedPullHead(
          this.#overlayIssueLike(remote, "pull", logicalId), gitCache);
      }

      const createAction = this.#findCreateAction(logicalId, "pull") as CreatePullRequestAction | undefined;
      if (!createAction) {
        throw new Error(`Provisional pull request ${logicalId} is no longer available.`);
      }

      const provisionalPull = await this.#buildProvisionalPullRequestDetails(createAction, gitCache);
      return this.#overlayIssueLike(provisionalPull, "pull", logicalId, true);
    }

    return await this.#overlaySimulatedPullHead(
      this.#overlayIssueLike(await this.#getRemotePullRequestDetails(logicalId, ttlMs), "pull", logicalId),
      gitCache);
  }

  /**
   * Overlay queued pushes onto an existing pull request's head: when the (same-repo) head branch
   * has pending pushes, the details read as if they had landed -- simulated head sha and
   * recomputed commit/diff stats. `mergeable` and `mergeState` are dropped: GitHub's verdict
   * describes the remote head, not the simulated one. Degrades to the remote details if the
   * simulation fails.
   */
  async #overlaySimulatedPullHead(
    details: GitHubPullRequestDetails,
    gitCache?: RpcStub<GitCache>,
  ): Promise<GitHubPullRequestDetails> {
    if (gitCache === undefined || !isOwnHead(details)) {
      return details;
    }
    if (this.#pendingPushActions(details.head.ref).length === 0) return details;
    try {
      const simulated =
        await this.#simulatedPullComparison(gitCache, details.base.ref, details.head.ref);
      if (simulated === null) return details;
      return {
        ...details,
        head: { ...details.head, sha: simulated.revision.headSha },
        commits: simulated.totalCommits,
        additions: simulated.additions,
        deletions: simulated.deletions,
        changedFiles: simulated.files.length,
        mergeable: undefined,
        mergeState: "unknown",
      };
    } catch (error) {
      logger.warn("failed to overlay queued pushes onto pull request details", {
        event: "pull.request.simulated.head.overlay.failed", error,
      });
      return details;
    }
  }

  /**
   * The synchronous sibling of `#overlaySimulatedPullHead` for pull request *summaries* (which
   * carry no diff stats): a same-repo head branch with queued pushes reads at its simulated
   * head. The simulated sha is always a queued push's newSha, so `isSimulatedCommitId` already
   * withholds it from session advertising.
   */
  #overlayPullSummaryHead<T extends GitHubPullRequestSummary>(item: T): T {
    if (!isOwnHead(item)) return item;
    if (this.#pendingPushActions(item.head.ref).length === 0) return item;
    const simulated = this.#simulateBranchHead(item.head.ref, item.head.sha);
    if (simulated === null || simulated === item.head.sha) return item;
    return { ...item, head: { ...item.head, sha: simulated } };
  }

  async #getRemoteIssueDetails(realId: string): Promise<GitHubIssueDetails> {
    // v2: milestone joined the details; old ETags cannot migrate normalized cache entries.
    const key = this.#cacheKey("issue-v2", realId);
    const details = await this.#loadCachedWithEtag<GitHubIssueDetails>(key, ENTITY_CACHE_TTL_MS, async etag => {
      const result = await this.#withApi(api =>
        api.getIssueConditional(this.ctx.props.owner, this.ctx.props.repo, Number(realId), { ifNoneMatch: etag })
      );
      if (result.status === 304) {
        return result;
      }
      if (result.data.pull_request) {
        throw new Error(`#${realId} is a pull request, not an issue.`);
      }

      return {
        status: 200,
        headers: result.headers,
        data: normalizeIssueDetails(result.data),
      };
    });
    this.#ensureDiscussionCommentState(realId, details.commentCount);
    return details;
  }

  async #getRemotePullRequestDetails(realId: string, ttlMs = ENTITY_CACHE_TTL_MS): Promise<GitHubPullRequestDetails> {
    // v3: milestone joined the details; a 304 must not preserve the older normalized shape.
    const key = this.#cacheKey("pull-v3", realId);
    const details = await this.#loadCachedWithEtag<GitHubPullRequestDetails>(
      key,
      ttlMs,
      async etag => {
        const result = await this.#withApi(api =>
          api.getPullRequestConditional(this.ctx.props.owner, this.ctx.props.repo, Number(realId), { ifNoneMatch: etag })
        );
        if (result.status === 304) {
          return result;
        }

        return {
          status: 200,
          headers: result.headers,
          data: normalizePullDetails(result.data),
        };
      },
    );
    this.#ensureDiscussionCommentState(realId, details.commentCount);
    this.#ensurePullReviewCommentState(realId);
    return details;
  }

  async #getLiveTopLevelCommentCount(kind: EntityKind, realId: string): Promise<number> {
    if (kind === "issue") {
      const issue = await this.#withApi(api => api.getIssue(this.ctx.props.owner, this.ctx.props.repo, Number(realId)));
      if (issue.pull_request) {
        throw new Error(`#${realId} is a pull request, not an issue.`);
      }
      return issue.comments;
    }

    const pull = await this.#withApi(api => api.getPullRequest(this.ctx.props.owner, this.ctx.props.repo, Number(realId)));
    return pull.comments;
  }

  async #buildProvisionalIssueDetails(action: CreateIssueAction): Promise<GitHubIssueDetails> {
    const viewer = await this.#getViewerActor();
    const { owner, name: repo } = await this.#getRepoMetadata();
    return {
      repo: repoRef(owner, repo),
      id: action.provisionalId,
      url: issueUrl(owner, repo, action.provisionalId),
      title: action.options.title,
      state: "open",
      labels: (action.options.labels ?? []).map(name => ({ name })),
      author: viewer,
      assignees: (action.options.assignees ?? []).map(actorFromLogin),
      createdAt: new Date(action.submittedAt),
      updatedAt: new Date(action.submittedAt),
      commentCount: 0,
      milestone: null,
      bodyMarkdown: action.options.bodyMarkdown ?? "",
    };
  }

  async #buildProvisionalPullRequestDetails(
    action: CreatePullRequestAction,
    gitCache?: RpcStub<GitCache>,
  ): Promise<GitHubPullRequestDetails> {
    const viewer = await this.#getViewerActor();
    const { owner, name: repo } = await this.#getRepoMetadata();
    let baseSha = "";
    let headSha = "";
    let commits = 0;
    let additions = 0;
    let deletions = 0;
    let changedFiles = 0;

    try {
      // The head branch may itself be provisional -- moved, or outright created, by queued
      // pushes. The simulated comparison reads it as if those pushes had landed; only when no
      // overlay applies is GitHub's live compare the truth.
      const simulated =
        await this.#simulatedPullComparison(gitCache, action.options.base, action.options.head);
      if (simulated !== null) {
        baseSha = simulated.revision.baseSha;
        headSha = simulated.revision.headSha;
        commits = simulated.totalCommits;
        additions = simulated.additions;
        deletions = simulated.deletions;
        changedFiles = simulated.files.length;
      } else {
        const comparison = await this.#withApi(api => api.compareBranches(
          this.ctx.props.owner,
          this.ctx.props.repo,
          action.options.base,
          action.options.head,
        ));
        this.#recordCompareMergeBase(comparison);
        baseSha = comparison.base_commit.sha;
        headSha = comparison.commits?.at(-1)?.sha ?? comparison.base_commit.sha;
        commits = comparison.total_commits;
        additions = (comparison.files ?? []).reduce((sum, file) => sum + file.additions, 0);
        deletions = (comparison.files ?? []).reduce((sum, file) => sum + file.deletions, 0);
        changedFiles = comparison.files?.length ?? 0;
      }
    } catch (error) {
      logger.warn("failed to compute provisional pull request comparison", {
        event: "pull.request.provisional.comparison.compute.failed", error,
      });
    }

    return {
      repo: repoRef(owner, repo),
      id: action.provisionalId,
      url: pullUrl(owner, repo, action.provisionalId),
      title: action.options.title,
      state: "open",
      labels: [],
      author: viewer,
      assignees: [],
      createdAt: new Date(action.submittedAt),
      updatedAt: new Date(action.submittedAt),
      commentCount: 0,
      milestone: null,
      bodyMarkdown: action.options.bodyMarkdown ?? "",
      draft: action.options.draft ?? false,
      merged: false,
      head: {
        ref: action.options.head,
        sha: headSha,
        repo: repoRef(owner, repo),
      },
      base: {
        ref: action.options.base,
        sha: baseSha,
        repo: repoRef(owner, repo),
      },
      mergeable: undefined,
      mergeState: "unknown",
      requestedReviewers: [],
      commits,
      additions,
      deletions,
      changedFiles,
    };
  }

  #overlayIssueLike<T extends GitHubIssueSummary | GitHubIssueDetails | GitHubPullRequestSummary | GitHubPullRequestDetails>(
    base: T,
    kind: EntityKind,
    logicalId: string,
    includeCreate = false,
  ): T {
    const result = structuredClone(base);
    const actions = this.#pendingActionsForEntity(kind, logicalId);
    for (const action of actions) {
      switch (action.type) {
        case "setTitle":
          result.title = action.title;
          result.updatedAt = new Date(action.submittedAt);
          break;
        case "setBody":
          if ("bodyMarkdown" in result) {
            result.bodyMarkdown = this.#rewriteKnownReferences(action.bodyMarkdown, false);
            result.updatedAt = new Date(action.submittedAt);
          }
          break;
        case "setMilestone":
          result.milestone = action.milestone;
          result.updatedAt = new Date(action.submittedAt);
          break;
        case "setAssignees":
          result.assignees = action.assignees.map(actorFromLogin);
          result.updatedAt = new Date(action.submittedAt);
          break;
        case "addLabels": {
          const existing = new Set(result.labels.map(label => label.name.toLowerCase()));
          for (const label of action.labels) {
            if (!existing.has(label.toLowerCase())) {
              result.labels.push({ name: label });
            }
          }
          result.labels = dedupeLabels(result.labels);
          result.updatedAt = new Date(action.submittedAt);
          break;
        }
        case "removeLabels":
          result.labels = result.labels.filter(label => !action.labels.some(name => name.toLowerCase() === label.name.toLowerCase()));
          result.updatedAt = new Date(action.submittedAt);
          break;
        case "changeState":
          result.state = action.state;
          result.closedAt = action.state === "closed" ? new Date(action.submittedAt) : undefined;
          result.updatedAt = new Date(action.submittedAt);
          if ("merged" in result && action.state === "open") {
            result.merged = false;
          }
          break;
        case "postComment":
          if (result.commentCount !== undefined) result.commentCount += 1;
          result.updatedAt = new Date(action.submittedAt);
          break;
        case "mergePullRequest":
          if ("merged" in result) {
            result.state = "closed";
            result.merged = true;
            result.closedAt = new Date(action.submittedAt);
            result.updatedAt = new Date(action.submittedAt);
          }
          break;
        default:
          break;
      }
    }

    if (includeCreate) {
      const lastAction = actions.at(-1);
      result.updatedAt = lastAction ? new Date(lastAction.submittedAt) : result.updatedAt;
    }

    return result;
  }

  async #buildTouchedIssueSummaries(
    predicate: (item: GitHubIssueDetails) => boolean,
    compare: (a: GitHubIssueSummary, b: GitHubIssueSummary) => number,
  ): Promise<{ ids: Set<string>; items: GitHubIssueSummary[] }> {
    const ids = this.#pendingExistingEntityIds("issue");
    const items = (await Promise.all([...ids].map(async id => this.#getIssueDetails(id))))
      .filter(predicate)
      .map(details => summarizeIssueDetails(details))
      .toSorted(compare);
    return { ids, items };
  }

  async #buildTouchedPullSummaries(
    predicate: (item: GitHubPullRequestDetails) => boolean,
    compare: (a: GitHubPullRequestSummary, b: GitHubPullRequestSummary) => number,
  ): Promise<{ ids: Set<string>; items: GitHubPullRequestSummary[] }> {
    const ids = this.#pendingExistingEntityIds("pull");
    const items = (await Promise.all([...ids].map(async id => this.#getPullRequestDetails(id))))
      .filter(predicate)
      .map(details => summarizePullDetails(details))
      .toSorted(compare);
    return { ids, items };
  }

  async #listIssueSummaries(filter: GitHubIssueFilter | undefined, pageSize: number): Promise<Cursor<GitHubIssueSummary>> {
    validateMilestoneFilter(filter);
    const compare = issueComparator(filter?.sort, filter?.direction);
    const touched = await this.#buildTouchedIssueSummaries(item => issueMatchesFilter(item, filter), compare);

    const provisionals = (await Promise.all(this.#listPendingActions()
      .filter((action): action is CreateIssueAction => action.type === "createIssue")
      .map(action => this.#buildProvisionalIssueDetails(action).then(issue => this.#overlayIssueLike(issue, "issue", action.provisionalId, true)))))
      .filter(item => issueMatchesFilter(item, filter))
      .toSorted(compare);
    const injectedItems = [...touched.items, ...provisionals].toSorted(compare);

    const owner = this.ctx.props.owner;
    const repo = this.ctx.props.repo;
    // Pull request rows stay as null placeholders so a page keeps its upstream length, which is
    // what ends the walk. v3 also invalidates normalized pages that predate milestone fields.
    return new StreamingCursor<GitHubIssueSummary, GitHubIssueSummary | null>({
      fetchPage: async (page, perPage) => {
        const cacheKey = this.#cacheKey("list-issues-v3", stableKey(filter ?? {}), `p${page}`);
        return await this.#loadCachedWithEtag<(GitHubIssueSummary | null)[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api => api.listIssuesConditional(owner, repo, {
            state: filter?.state,
            labels: filter?.labels?.join(","),
            creator: filter?.author,
            milestone: filter?.milestone,
            assignee: filter?.assignee,
            sort: filter?.sort,
            direction: filter?.direction,
            page,
            per_page: perPage,
          }, { ifNoneMatch: etag }));
          if (raw.status === 304) {
            return raw;
          }

          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.map(item => item.pull_request ? null : normalizeIssueSummary(item)),
          };
        });
      },
      overlay: row => {
        if (row === null || touched.ids.has(row.id)) return null;
        const item = this.#overlayIssueLike(row, "issue", row.id);
        return issueMatchesFilter(item, filter) ? item : null;
      },
      comparator: compare,
      injectedItems,
      pageSize,
    });
  }

  async #searchIssueSummaries(query: GitHubIssueSearch, pageSize: number): Promise<Cursor<GitHubIssueSummary>> {
    validateMilestoneFilter(query);
    const remoteSort = query.sort ?? "created";
    const remoteDirection = query.direction ?? "desc";
    const compare = issueComparator(remoteSort, remoteDirection);
    // GitHub cannot see pending assignee edits. Keep its text/comment matching, but broaden the
    // provider query while such edits exist, then apply the requested assignee to overlaid rows.
    const pendingAssignees = this.#listPendingActions().some(action =>
      action.type === "setAssignees" && action.targetKind === "issue");
    const remoteQuery = pendingAssignees ? { ...query, assignee: undefined } : query;

    const provisionals = (await Promise.all(this.#listPendingActions()
      .filter((action): action is CreateIssueAction => action.type === "createIssue")
      .map(action => this.#buildProvisionalIssueDetails(action).then(issue => this.#overlayIssueLike(issue, "issue", action.provisionalId, true)))))
      .filter(item => issueMatchesSearch(item, query))
      .toSorted(compare);

    return new StreamingCursor<GitHubIssueSummary>({
      fetchPage: async (page, perPage) => {
        // GitHub's search names a repository only by its name, so it is asked by the one the
        // repository has now, read by its id: the name the binding was made with may since have
        // passed to another repository, and GitHub refuses a search by a renamed one's old name.
        const current = await this.#currentRepoName();
        const cacheKey = this.#cacheKey(
          "search-issues-scoped-v2", current.owner, current.repo, stableKey(remoteQuery), `p${page}`);
        const results = await this.#loadCachedWithEtag<CachedIssueSearchResult[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api => api.searchIssuesConditional(
            buildIssueSearchQuery(current.owner, current.repo, remoteQuery), page, perPage, remoteSort,
            remoteDirection, { ifNoneMatch: etag }));
          if (raw.status === 304) {
            return raw;
          }

          assertSearchScope(current, raw.data.items);
          // And had it still once GitHub answered: a name it left during the search may already
          // name another repository, whose issues the search would have found instead.
          const after = await this.#currentRepoName();
          if (after.owner !== current.owner || after.repo !== current.repo) {
            throw new Error("The GitHub repository was renamed during the search. Please retry it.");
          }
          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.items.map(item => ({
              html_url: item.html_url,
              summary: normalizeIssueSummary(item),
            })),
          };
        });
        assertSearchScope(current, results);
        return results.map(item => item.summary);
      },
      // Search scope was validated before results entered the cursor. Re-check the structured
      // predicates after the overlay (a queued close leaves a `state: open` search), but never
      // the text: GitHub's search also matches comments.
      overlay: row => {
        const item = this.#overlayIssueLike(row, "issue", row.id);
        return issueMatchesFilter(item, query) ? item : null;
      },
      comparator: compare,
      injectedItems: provisionals,
      pageSize,
    });
  }

  async #listPullSummaries(
    filter: GitHubPullRequestFilter | undefined,
    pageSize: number,
    gitCache?: RpcStub<GitCache>,
  ): Promise<Cursor<GitHubPullRequestSummary>> {
    const compare = pullComparator(filter?.sort, filter?.direction);
    const touched = await this.#buildTouchedPullSummaries(item => pullMatchesFilter(item, filter), compare);

    const provisionals = (await Promise.all(this.#listPendingActions()
      .filter((action): action is CreatePullRequestAction => action.type === "createPullRequest")
      .map(action => this.#buildProvisionalPullRequestDetails(action, gitCache).then(pull => this.#overlayIssueLike(pull, "pull", action.provisionalId, true)))))
      .filter(item => pullMatchesFilter(item, filter))
      .toSorted(compare);
    const injectedItems = [...touched.items.map(item => this.#overlayPullSummaryHead(item)), ...provisionals]
      .toSorted(compare);

    const owner = this.ctx.props.owner;
    const repo = this.ctx.props.repo;
    return new StreamingCursor<GitHubPullRequestSummary>({
      fetchPage: async (page, perPage) => {
        // v3 invalidates normalized pages that predate milestone fields.
        const cacheKey = this.#cacheKey("list-pulls-v3", stableKey(filter ?? {}), `p${page}`);
        return await this.#loadCachedWithEtag<GitHubPullRequestSummary[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api => api.listPullRequestsConditional(owner, repo, {
            state: filter?.state,
            head: filter?.head
              ? filter.head.includes(":") ? filter.head : `${owner}:${filter.head}`
              : undefined,
            base: filter?.base,
            sort: filter?.sort,
            direction: filter?.direction,
            page,
            per_page: perPage,
          }, { ifNoneMatch: etag }));
          if (raw.status === 304) {
            return raw;
          }

          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.map(item => normalizePullSummary(item)),
          };
        });
      },
      overlay: row => {
        if (touched.ids.has(row.id)) return null;
        const item = this.#overlayPullSummaryHead(this.#overlayIssueLike(row, "pull", row.id));
        return pullMatchesFilter(item, filter) ? item : null;
      },
      comparator: compare,
      injectedItems,
      pageSize,
    });
  }

  async #searchPullSummaries(
    query: GitHubPullRequestSearch,
    pageSize: number,
    gitCache?: RpcStub<GitCache>,
  ): Promise<Cursor<GitHubPullRequestSummary>> {
    const compare = pullComparator("updated", "desc");

    const provisionals = (await Promise.all(this.#listPendingActions()
      .filter((action): action is CreatePullRequestAction => action.type === "createPullRequest")
      .map(action => this.#buildProvisionalPullRequestDetails(action, gitCache).then(pull => this.#overlayIssueLike(pull, "pull", action.provisionalId, true)))))
      .filter(item => pullMatchesSearch(item, query))
      .toSorted(compare);

    const owner = this.ctx.props.owner;
    const repo = this.ctx.props.repo;
    const state = query.state ?? "all";
    // A walk of the `/pulls` listing, newest-updated first, matched after the overlay. Rows keep
    // their body for the text match; keyed by state alone, so every search shares the pages.
    return new StreamingCursor<GitHubPullRequestSummary, PullSearchRow>({
      fetchPage: async (page, perPage) => {
        const cacheKey = this.#cacheKey("search-pulls-v3", state, `p${page}`);
        return await this.#loadCachedWithEtag<PullSearchRow[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api => api.listPullRequestsConditional(owner, repo, {
            state,
            sort: "updated",
            direction: "desc",
            page,
            per_page: perPage,
          }, { ifNoneMatch: etag }));
          if (raw.status === 304) {
            return raw;
          }

          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.map(item => ({ ...normalizePullSummary(item), bodyMarkdown: item.body ?? "" })),
          };
        });
      },
      overlay: row => {
        const item = this.#overlayPullSummaryHead(this.#overlayIssueLike(row, "pull", row.id));
        if (!pullMatchesSearch(item, query)) return null;
        const { bodyMarkdown: _bodyMarkdown, ...summary } = item;
        return summary;
      },
      comparator: compare,
      injectedItems: provisionals,
      pageSize,
    });
  }

  async #getDiscussionCommentPage(realId: string, page: number, perPage: number): Promise<GitHubDiscussionEntry[]> {
    await this.#materializeDiscussionCommentDepth(realId, page * perPage, perPage);
    return this.#readDiscussionCommentSlice(realId, (page - 1) * perPage, perPage);
  }

  async #getDiscussionReviewPage(realId: string, page: number): Promise<GitHubDiscussionEntry[]> {
    // The page is cached without the reviews' diff comments, which are attached below from the
    // review-comment store, synced first (as `readDiffThreads()` does). The page's etag only
    // changes when the reviews do, so diff comments cached along with it went stale: a page
    // first built while the store was empty or behind kept serving no (or old) diff comments
    // until another review was posted, and the store itself was only ever refreshed by
    // `readDiffThreads()`. (v2: v1 pages held their diff comments.)
    const cacheKey = this.#cacheKey("discussion-reviews-v2", realId, `p${page}`);
    const reviews = await this.#loadCachedWithEtag<CachedDiscussionReview[]>(cacheKey, ENTITY_CACHE_TTL_MS, async etag => {
      const raw = await this.#withApi(api =>
        api.listPullRequestReviewsConditional(
          this.ctx.props.owner,
          this.ctx.props.repo,
          Number(realId),
          page,
          100,
          { ifNoneMatch: etag },
        )
      );
      if (raw.status === 304) {
        return raw;
      }

      return {
        status: 200,
        headers: raw.headers,
        data: raw.data.map(review => ({
          kind: "review" as const,
          id: String(review.id),
          author: actorFromUser(review.user),
          bodyMarkdown: review.body ?? "",
          createdAt: new Date(review.submitted_at ?? new Date().toISOString()),
          updatedAt: parseDate(review.submitted_at),
          url: review.html_url,
          decision: reviewDecisionFromState(review.state),
        })),
      };
    });
    if (reviews.length === 0) {
      return [];
    }

    await this.#syncPullReviewComments(realId);
    const commentsByReviewId = new Map<string, GitHubPullRequestReviewCommentResponse[]>();
    for (const comment of await this.#materializeAllPullReviewComments(realId)) {
      const reviewId = comment.pull_request_review_id;
      if (!reviewId) {
        continue;
      }

      const comments = commentsByReviewId.get(String(reviewId));
      if (comments) {
        comments.push(comment);
      } else {
        commentsByReviewId.set(String(reviewId), [comment]);
      }
    }

    return reviews.map(review => ({
      ...review,
      diffComments: (commentsByReviewId.get(review.id) ?? []).map(submittedDiffCommentFromResponse),
    }));
  }

  async #getDiscussion(kind: EntityKind, logicalId: string, pageSize: number): Promise<Cursor<GitHubDiscussionEntry>> {
    const realId = logicalId.startsWith("~") ? this.#resolveProvisionalId(logicalId) : logicalId;
    const compare = (a: GitHubDiscussionEntry, b: GitHubDiscussionEntry) =>
      a.createdAt.getTime() - b.createdAt.getTime();

    // Build provisional entries from pending actions.
    const viewer = await this.#getViewerActor();
    const provisionals: GitHubDiscussionEntry[] = [];
    for (const action of this.#pendingActionsForEntity(kind, logicalId)) {
      if (action.type !== "postComment" && action.type !== "postReview") continue;
      const { owner, name: repo } = await this.#getRepoMetadata();
      if (action.type === "postComment") {
        provisionals.push({
          kind: "comment",
          id: action.provisionalCommentId,
          author: viewer,
          bodyMarkdown: this.#rewriteKnownReferences(action.bodyMarkdown, false),
          createdAt: new Date(action.submittedAt),
          url: `${kind === "issue" ? issueUrl(owner, repo, logicalId) : pullUrl(owner, repo, logicalId)}#comment-${action.provisionalCommentId}`,
        });
      } else if (action.type === "postReview") {
        provisionals.push({
          kind: "review",
          id: action.provisionalReviewId,
          author: viewer,
          bodyMarkdown: this.#rewriteKnownReferences(action.review.bodyMarkdown ?? "", false),
          createdAt: new Date(action.submittedAt),
          url: `${pullUrl(owner, repo, logicalId)}#review-${action.provisionalReviewId}`,
          decision: action.review.decision,
          diffComments: (action.review.diffComments ?? []).map(comment => ({
            id: comment.provisionalCommentId,
            threadId: comment.provisionalCommentId,
            target: comment.target,
            author: viewer,
            bodyMarkdown: this.#rewriteKnownReferences(comment.bodyMarkdown, false),
            createdAt: new Date(action.submittedAt),
            url: `${pullUrl(owner, repo, logicalId)}#discussion-${comment.provisionalCommentId}`,
          })),
        });
      }
    }
    provisionals.sort(compare);

    // Fast path: if there is no real entity yet (pure provisional), return provisionals only.
    if (!realId) {
      return new ArrayCursor(provisionals, pageSize);
    }

    let commentCount = kind === "issue"
      ? (await this.#getRemoteIssueDetails(realId)).commentCount
      : (await this.#getRemotePullRequestDetails(realId)).commentCount;
    const discussionState = this.#ensureDiscussionCommentState(realId, commentCount);
    if (discussionState.depth > commentCount) {
      commentCount = await this.#getLiveTopLevelCommentCount(kind, realId);
    }
    await this.#syncDiscussionComments(realId, commentCount);

    if (kind === "issue") {
      return new StreamingCursor<GitHubDiscussionEntry>({
        fetchPage: async (page, perPage) => await this.#getDiscussionCommentPage(realId, page, perPage),
        overlay: item => item,
        comparator: compare,
        injectedItems: provisionals,
        pageSize,
      });
    }

    // Cache miss: stream discussion entries by merging comment pages and review pages.
    // Stateful closure that merges two sorted streams: comments and reviews.
    let commentPage = 1;
    let reviewPage = 1;
    let commentsDone = false;
    let reviewsDone = false;
    let commentBuf: GitHubDiscussionEntry[] = [];
    let reviewBuf: GitHubDiscussionEntry[] = [];

    const fetchPage = async (_virtualPage: number, perPage: number): Promise<GitHubDiscussionEntry[]> => {
      const result: GitHubDiscussionEntry[] = [];

      while (result.length < perPage) {
        // Refill comment buffer if needed.
        if (commentBuf.length === 0 && !commentsDone) {
          commentBuf = await this.#getDiscussionCommentPage(realId, commentPage, 100);
          commentPage += 1;
          if (commentBuf.length < 100) commentsDone = true;
        }

        // Refill review buffer if needed.
        if (reviewBuf.length === 0 && !reviewsDone) {
          reviewBuf = await this.#getDiscussionReviewPage(realId, reviewPage++);
          if (reviewBuf.length < 100) reviewsDone = true;
        }

        // Both sources empty → done.
        if (commentBuf.length === 0 && reviewBuf.length === 0) break;

        // Take the entry with the earlier createdAt.
        let next: GitHubDiscussionEntry | undefined;
        if (commentBuf.length === 0) {
          next = reviewBuf.shift();
        } else if (reviewBuf.length === 0) {
          next = commentBuf.shift();
        } else if (commentBuf[0].createdAt.getTime() <= reviewBuf[0].createdAt.getTime()) {
          next = commentBuf.shift();
        } else {
          next = reviewBuf.shift();
        }

        if (!next) {
          break;
        }
        result.push(next);
      }
      return result;
    };

    return new StreamingCursor<GitHubDiscussionEntry>({
      fetchPage,
      overlay: item => item, // No per-entry simulation overlay for discussion entries.
      comparator: compare,
      injectedItems: provisionals,
      pageSize,
    });
  }

  async #getDiff(
    logicalId: string,
    pageSize: number,
    gitCache?: RpcStub<GitCache>,
  ): Promise<{ revision: GitHubPullRequestRevision; files: Cursor<GitHubPullRequestDiffFile> }> {
    if (logicalId.startsWith("~") && !this.#resolveProvisionalId(logicalId)) {
      const action = this.#findCreateAction(logicalId, "pull") as CreatePullRequestAction | undefined;
      if (!action) {
        throw new Error(`Provisional pull request ${logicalId} is no longer available.`);
      }

      // The head branch may itself be provisional (moved or created by queued pushes); read the
      // comparison as if those pushes had landed. GitHub's live compare would 404 on a branch
      // that does not exist yet, or silently describe its stale head.
      const simulated = await this.#simulatedPullComparisonOrWarn(
        gitCache, action.options.base, action.options.head);
      if (simulated !== null) {
        return { revision: simulated.revision, files: new ArrayCursor(simulated.files, pageSize) };
      }

      const cached = await this.#compareForProvisionalPull(
        this.#cacheKey("compare-provisional-v2", logicalId), action);
      return { revision: cached.revision, files: new ArrayCursor(cached.files, pageSize) };
    }

    const realId = logicalId.startsWith("~") ? this.#resolveProvisionalId(logicalId)! : logicalId;
    const details = await this.#getRemotePullRequestDetails(realId);
    // An existing pull request whose head branch has queued pushes reads its diff at the
    // simulated head, like every other read of that branch.
    if (gitCache !== undefined && isOwnHead(details) &&
        this.#pendingPushActions(details.head.ref).length > 0) {
      const simulated = await this.#simulatedPullComparisonOrWarn(
        gitCache, details.base.ref, details.head.ref);
      if (simulated !== null) {
        return { revision: simulated.revision, files: new ArrayCursor(simulated.files, pageSize) };
      }
    }
    // "diff-v2": the stored revision gained `mergeBaseSha`, and old-shaped entries under the
    // previous key may outlive the TTL via etag revalidation.
    const cacheKey = this.#cacheKey("diff-v2", realId, details.base.sha || "pending", details.head.sha || "pending");
    const cached = this.#loadCached<{ revision: GitHubPullRequestRevision; files: GitHubPullRequestDiffFile[] }>(cacheKey, ENTITY_CACHE_TTL_MS);
    if (cached) {
      return { revision: cached.revision, files: new ArrayCursor(cached.files, pageSize) };
    }
    const generation = this.#cacheGeneration();

    const revision: GitHubPullRequestRevision = {
      baseSha: details.base.sha,
      headSha: details.head.sha,
      // The PR-files pages below diff against the merge base but never name it; one compare
      // (cached immutably per sha pair) recovers it.
      mergeBaseSha: await this.#mergeBaseOrWarn(details.base.sha, details.head.sha),
    };
    const allFiles: GitHubPullRequestDiffFile[] = [];

    return {
      revision,
      files: new StreamingCursor<GitHubPullRequestDiffFile>({
        fetchPage: async (page, perPage) => {
          const pageCacheKey = this.#cacheKey("diff-files", realId, revision.baseSha || "pending", revision.headSha || "pending", `p${page}`);
          const normalized = await this.#loadCachedWithEtag<GitHubPullRequestDiffFile[]>(
            pageCacheKey,
            ENTITY_CACHE_TTL_MS,
            async etag => {
              const raw = await this.#withApi(api =>
                api.listPullRequestFilesConditional(
                  this.ctx.props.owner,
                  this.ctx.props.repo,
                  Number(realId),
                  page,
                  perPage,
                  { ifNoneMatch: etag },
                )
              );
              if (raw.status === 304) {
                return raw;
              }

              return {
                status: 200,
                headers: raw.headers,
                data: raw.data.map(file => this.#normalizeDiffFile(file)),
              };
            },
          );
          allFiles.push(...normalized);
          if (normalized.length < perPage) {
            this.#storeCached(cacheKey, { revision, files: allFiles }, generation);
          }
          return normalized;
        },
        overlay: item => item,
        comparator: () => 0,
        injectedItems: [],
        pageSize,
      }),
    };
  }

  #normalizeDiffFile(file: GitHubPullFileResponse): GitHubPullRequestDiffFile {
    return {
      path: file.filename,
      previousPath: file.previous_filename,
      // GitHub also reports `changed` (e.g. a mode change) and `unchanged`, outside our union.
      status: file.status === "changed" || file.status === "unchanged" ? "modified" : file.status,
      additions: file.additions,
      deletions: file.deletions,
      // GitHub omits `patch` for binary files and for large text diffs.
      diffOmitted: !file.patch,
      hunks: file.patch ? parseUnifiedPatch(file.patch) : [],
    };
  }

  async #getDiffThreads(logicalId: string, pageSize: number): Promise<Cursor<GitHubDiffThread>> {
    const realId = logicalId.startsWith("~") ? this.#resolveProvisionalId(logicalId) : logicalId;
    const base = realId ? await this.#fetchRemoteDiffThreads(realId) : [];
    // Whether a pending action adds to the threads: an inline review, or a reply in one of them.
    const renders = (action: GitHubAction) => action.type === "postReview"
      ? (action.review.diffComments?.length ?? 0) > 0
      : action.type === "replyToDiffComment" && base.some(thread =>
        thread.id === action.commentId || thread.comments.some(comment => comment.id === action.commentId));
    // Their REST reads run before the optional thread-state scan, whose GraphQL call can trip a
    // secondary limit GitHub shares with them and so fail the read.
    const overlay = this.#pendingActionsForEntity("pull", logicalId).some(renders)
      ? { repo: await this.#getRepoMetadata(), viewer: await this.#getViewerActor() }
      : undefined;
    if (realId) await this.#applyPullThreadStates(realId, base);

    const threads = new Map<string, GitHubDiffThread>(base.map(thread => [thread.id, structuredClone(thread)]));
    if (overlay) {
      // Rechecked after the scan, so a draft approved or discarded meanwhile doesn't render. One
      // queued meanwhile waits for the next read rather than send REST reads after the scan.
      const pending = this.#pendingActionsForEntity("pull", logicalId).filter(renders);
      const { repo: { owner, name: repo }, viewer } = overlay;
      for (const action of pending) {
        if (action.type === "postReview") {
          for (const comment of action.review.diffComments ?? []) {
            threads.set(comment.provisionalCommentId, {
              id: comment.provisionalCommentId,
              target: comment.target,
              isOutdated: false,
              isResolved: false,
              comments: [{
                id: comment.provisionalCommentId,
                reviewId: action.provisionalReviewId,
                author: viewer,
                bodyMarkdown: this.#rewriteKnownReferences(comment.bodyMarkdown, false),
                createdAt: new Date(action.submittedAt),
                url: `${pullUrl(owner, repo, logicalId)}#discussion-${comment.provisionalCommentId}`,
              }],
            });
          }
        } else if (action.type === "replyToDiffComment") {
          const thread = [...threads.values()].find(candidate =>
            candidate.id === action.commentId || candidate.comments.some(comment => comment.id === action.commentId),
          );
          thread?.comments.push({
            id: action.provisionalCommentId,
            author: viewer,
            bodyMarkdown: this.#rewriteKnownReferences(action.bodyMarkdown, false),
            createdAt: new Date(action.submittedAt),
            url: `${pullUrl(owner, repo, logicalId)}#discussion-${action.provisionalCommentId}`,
          });
        }
      }
    }

    const sorted = [...threads.values()].toSorted((a, b) => a.comments[0].createdAt.getTime() - b.comments[0].createdAt.getTime());
    return new ArrayCursor(sorted, pageSize);
  }

  /**
   * Fetch all review comments for a PR and group them into threads. Grouping requires
   * seeing all comments (replies may reference comments from different pages), so this
   * accumulates all pages before grouping.
   */
  async #fetchRemoteDiffThreads(realId: string): Promise<GitHubDiffThread[]> {
    await this.#syncPullReviewComments(realId);
    const comments = await this.#materializeAllPullReviewComments(realId);

    const byThread = new Map<string, GitHubDiffThread>();
    for (const comment of comments) {
      const threadId = String(comment.in_reply_to_id ?? comment.id);
      let thread = byThread.get(threadId);
      if (!thread) {
        thread = {
          id: threadId,
          target: commentTargetFromResponse(comment),
          isOutdated: comment.position == null && comment.original_position != null,
          comments: [],
        };
        byThread.set(threadId, thread);
      }

      thread.comments.push({
        id: String(comment.id),
        reviewId: comment.pull_request_review_id ? String(comment.pull_request_review_id) : undefined,
        author: actorFromUser(comment.user),
        bodyMarkdown: comment.body ?? "",
        createdAt: new Date(comment.created_at),
        updatedAt: parseDate(comment.updated_at),
        url: comment.html_url,
      });
    }

    return [...byThread.values()].toSorted((a, b) => a.comments[0].createdAt.getTime() - b.comments[0].createdAt.getTime());
  }

  /** Sets each thread's resolved and outdated state from GitHub's GraphQL API, where it can. */
  async #applyPullThreadStates(realId: string, threads: GitHubDiffThread[]): Promise<void> {
    if (threads.length === 0) return;
    const threadStates = await this.#getPullThreadStates(realId, threads);
    for (const thread of threads) {
      const state = findThreadState(threadStates, thread);
      if (state !== undefined) {
        thread.isResolved = state.isResolved;
        thread.isOutdated = state.isOutdated;
      }
    }
  }

  #isGraphqlCooledDown(connectionGeneration: string, now = Date.now()): boolean {
    const cooldowns = this.ctx.storage.kv.get<StoredGraphqlCooldowns>(GRAPHQL_REVIEW_THREADS_RETRY_AFTER_KEY);
    return (cooldowns?.[connectionGeneration]?.retryAt ?? 0) > now;
  }

  #recordGraphqlRateLimit(retryAfterAt: number | undefined, connectionGeneration: string, now = Date.now()): void {
    // A streak an hour past its deadline has ended; keep the rest to count consecutive limits.
    const cooldowns: StoredGraphqlCooldowns = Object.fromEntries(
      Object.entries(this.ctx.storage.kv.get<StoredGraphqlCooldowns>(GRAPHQL_REVIEW_THREADS_RETRY_AFTER_KEY) ?? {})
        .filter(([, cooldown]) => now - cooldown.retryAt < GRAPHQL_RATE_LIMIT_BACKOFF_MAX_MS));
    const previous = cooldowns[connectionGeneration];
    const deadline = Number.isFinite(retryAfterAt);
    // A reply to a request already in flight when a cooldown began joins it: only a server deadline
    // may extend it. A limit after it lapsed is a failed retry, which lengthens the backoff.
    if (!deadline && previous !== undefined && previous.retryAt > now) return;
    const strikes = deadline ? 0 : (previous?.strikes ?? 0) + 1;
    const retryAt = Math.max(previous?.retryAt ?? 0, nextGraphqlRetryAt(retryAfterAt, strikes, now));
    cooldowns[connectionGeneration] = { retryAt, strikes };
    this.ctx.storage.kv.put(GRAPHQL_REVIEW_THREADS_RETRY_AFTER_KEY, cooldowns);
  }

  /** GitHub answered: a lapsed cooldown's streak is over. A live one stays, set by another scan. */
  #endGraphqlStreak(connectionGeneration: string, now = Date.now()): void {
    const cooldowns = this.ctx.storage.kv.get<StoredGraphqlCooldowns>(GRAPHQL_REVIEW_THREADS_RETRY_AFTER_KEY);
    if (cooldowns?.[connectionGeneration] === undefined || cooldowns[connectionGeneration].retryAt > now) return;
    delete cooldowns[connectionGeneration];
    this.ctx.storage.kv.put(GRAPHQL_REVIEW_THREADS_RETRY_AFTER_KEY, cooldowns);
  }

  async #getPullThreadStates(
    realId: string,
    threads: readonly GitHubDiffThread[],
  ): Promise<Record<string, PullThreadState>> {
    const key = this.#cacheKey("pull-thread-states", realId);
    const coveredStates = () => {
      const cached = this.#loadCached<CachedPullThreadStates>(key, ENTITY_CACHE_TTL_MS);
      return cached !== undefined && isThreadSetCovered(cached, threads) ? cached.states : undefined;
    };
    const warm = coveredStates();
    if (warm !== undefined) return warm;
    // A scan and its cooldown belong to one connection. Nothing awaits from here until the scan
    // is published, so concurrent readers of one connection coalesce onto one scan.
    let connectionGeneration: string;
    try {
      connectionGeneration = await this.#userAccount().getConnectionGeneration();
    } catch (error) {
      // Only the enrichment needs the account here: briefly out of reach, it leaves the REST threads.
      if (!isTransientDurableObjectError(error)) throw error;
      logger.warn("GitHub account unreachable for review thread states; falling back to REST thread data", {
        event: "pulls.review_threads.account_unavailable",
        error,
      });
      return {};
    }
    let lastJoined: InFlightPullThreadScan | undefined;
    for (;;) {
      const cached = coveredStates();
      if (cached !== undefined) return cached;
      const generation = this.#cacheGeneration();
      const inFlight = this.#inFlightPullThreadScans.get(realId);
      if (
        inFlight !== undefined
        && inFlight !== lastJoined
        && inFlight.generation === generation
        && inFlight.connectionGeneration === connectionGeneration
        && Date.now() - inFlight.startedAt < ENTITY_CACHE_TTL_MS
      ) {
        lastJoined = inFlight;
        const joined = await inFlight.promise;
        if (!joined.complete || isThreadSetCovered(joined, threads)) {
          return joined.states;
        }
        continue;
      }
      if (this.#isGraphqlCooledDown(connectionGeneration)) {
        return {};
      }
      break;
    }
    const startGeneration = this.#cacheGeneration();
    const startedAt = Date.now();
    const promise = (async () => {
      const { states, complete } = await this.#fetchPullThreadStates(realId, connectionGeneration);
      const unmatchedThreadIds = complete
        ? threads.filter(thread => findThreadState(states, thread) === undefined).map(thread => thread.id)
        : [];
      return { states, complete, unmatchedThreadIds };
    })();
    const entry: InFlightPullThreadScan = { generation: startGeneration, connectionGeneration, startedAt, promise };
    this.#inFlightPullThreadScans.set(realId, entry);
    try {
      const result = await promise;
      if (result.complete && this.#inFlightPullThreadScans.get(realId) === entry) {
        this.#storeCached<CachedPullThreadStates>(
          key, { states: result.states, unmatchedThreadIds: result.unmatchedThreadIds },
          startGeneration, undefined, startedAt,
        );
      }
      return result.states;
    } finally {
      if (this.#inFlightPullThreadScans.get(realId) === entry) {
        this.#inFlightPullThreadScans.delete(realId);
      }
    }
  }

  /**
   * Reads every review thread's state as `connectionGeneration`. A reconnect mid-scan ends it
   * incomplete rather than sending its requests, cursor and quota with another connection's token.
   */
  async #fetchPullThreadStates(
    realId: string,
    connectionGeneration: string,
  ): Promise<{ states: Record<string, PullThreadState>; complete: boolean }> {
    const states: Record<string, PullThreadState> = {};
    const seenCursors = new Set<string>();
    let after: string | null = null;
    let complete = true;
    try {
      // The REST repository-name lookup gates the scan too: while GitHub throttles it, the scan
      // can't run, so its limit cools down the enrichment like a GraphQL one.
      const { owner, repo } = await this.#currentRepoName({ preserveErrorStatus: true, connectionGeneration });
      for (;;) {
        if (this.#isGraphqlCooledDown(connectionGeneration)) {
          return { states, complete: false };
        }
        const result = await this.#readApi(api =>
          api.queryRepository<GqlPullReviewThreadsData>(owner, repo, PULL_REVIEW_THREADS_QUERY, {
            pull: Number(realId),
            after,
          }, {
            beforeFetch: () => !this.#isGraphqlCooledDown(connectionGeneration),
          }), { connectionGeneration });
        let rateLimitedPage = false;
        if (result.errors.length > 0) {
          const errorStatus = graphqlErrorStatus(result.errors);
          if (errorStatus === 404) {
            throw new Error("GitHub pull request or repository was not found.");
          }
          if (errorStatus !== 502) {
            throw new Error("GitHub denied access to this pull request's review threads.");
          }
          complete = false;
          if (isGraphqlRateLimitError(result.errors)) {
            rateLimitedPage = true;
            this.#recordGraphqlRateLimit(parseRetryAfterAt(result.headers), connectionGeneration);
            logger.warn("GitHub review threads GraphQL lookup rate-limited; falling back to REST thread data", {
              event: "pulls.review_threads.graphql.failed",
              status: result.httpStatus ?? 200,
              rateLimited: true,
            });
          } else {
            logger.warn("GitHub answered a review threads query with partial data", {
              event: "pulls.review_threads.graphql.partial",
              graphqlErrorCount: result.errors.length,
            });
          }
        }
        if (!rateLimitedPage && result.headers?.get("x-ratelimit-remaining")?.trim() === "0") {
          this.#recordGraphqlRateLimit(parseRetryAfterAt(result.headers), connectionGeneration);
        }
        const reviewThreads = result.data.repository?.pullRequest?.reviewThreads ?? null;
        if (reviewThreads === null) {
          return { states, complete: false };
        }
        if (reviewThreads.nodes === null) {
          complete = false;
        }
        for (const node of reviewThreads.nodes ?? []) {
          if (node === null) {
            complete = false;
            continue;
          }
          const commentNodes = node.comments?.nodes ?? null;
          const commentId = commentNodes?.[0]?.fullDatabaseId;
          if (commentId === null || commentId === undefined) {
            // Only omit threads that actually have zero comments; a null/missing fullDatabaseId
            // (e.g. partial GraphQL error on `comments` or `comments.nodes[0]`) is incomplete.
            if (commentNodes === null || commentNodes.length > 0) {
              complete = false;
            }
            continue;
          }
          states[String(commentId)] = { isResolved: node.isResolved, isOutdated: node.isOutdated };
        }
        if (rateLimitedPage) {
          return { states, complete: false };
        }
        const { hasNextPage, endCursor } = reviewThreads.pageInfo;
        if (!hasNextPage) {
          // A scan that reached its last page ends the streak; one page answering doesn't.
          this.#endGraphqlStreak(connectionGeneration);
          return { states, complete };
        }
        if (endCursor === null || seenCursors.has(endCursor) || this.#isGraphqlCooledDown(connectionGeneration)) {
          return { states, complete: false };
        }
        seenCursors.add(endCursor);
        after = endCursor;
      }
    } catch (error) {
      if (error instanceof GitHubRequestSkippedError) {
        return { states, complete: false };
      }
      if (!isGraphqlAvailabilityError(error)) throw sanitizePullThreadError(error);
      if (error instanceof GitHubApiError && (error.rateLimit === "confirmed" || error.quotaExhausted)) {
        this.#recordGraphqlRateLimit(error.retryAfterAt, connectionGeneration);
      }
      logger.warn("GitHub review threads lookup unavailable; falling back to REST thread data", {
        event: "pulls.review_threads.graphql.failed",
        ...graphqlFailureLogFields(error),
      });
      return { states, complete: false };
    }
  }

  async describe(): Promise<ResourceDescription> {
    switch (this.ctx.props.resourceKind) {
      case "repo": {
        const repo = await this.#getRepoMetadata();
        return {
          url: repo.url,
          title: repo.fullName,
          snippet: repo.description ?? `GitHub repository ${repo.fullName}`,
          suggestedBindingName: "GITHUB_REPO",
          tsType: "GitHubRepo",
          hookTsType: "GitHubEventHook",
        };
      }
      case "issue": {
        const issue = await this.#getIssueDetails(String(this.ctx.props.issueNumber));
        return {
          url: issue.url,
          title: `Issue #${issue.id}: ${issue.title}`,
          snippet: textSnippet(issue.bodyMarkdown, `${issue.state} issue in ${issue.repo.fullName}`),
          suggestedBindingName: "GITHUB_ISSUE",
          tsType: "GitHubIssue",
          hookTsType: "GitHubEventHook",
        };
      }
      case "pull": {
        const pull = await this.#getPullRequestDetails(String(this.ctx.props.issueNumber));
        return {
          url: pull.url,
          title: `Pull Request #${pull.id}: ${pull.title}`,
          snippet: textSnippet(pull.bodyMarkdown, `${pull.state} pull request in ${pull.repo.fullName}`),
          suggestedBindingName: "GITHUB_PULL_REQUEST",
          tsType: "GitHubPullRequest",
          hookTsType: "GitHubEventHook",
        };
      }
    }
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return BINDING_ACTIONS[this.ctx.props.resourceKind].map(kind => ACTION_KINDS[kind]);
  }

  async submitActionForApproval(
    approvalQueue: RpcStub<ApprovalQueue>,
    action: GitHubAction,
    presentation: { title: string; implementsRevert: boolean; pushedCommits?: string[] },
  ): Promise<void> {
    this.#stageAction(action);
    try {
      // The text and the auto-approval verdict come from the staged payload, not the caller, so
      // they always describe what applies.
      await approvalQueue.submitAction(action.approvalId, {
        ...presentation,
        ...describeGitHubAction(action),
        ...autoApprovalOf(action),
      });
    } catch (error) {
      // Rolled back only while still staged: a record that left "staged" was applied, rejected or
      // is held for a retry, which proves the overseer received it and only the reply was lost.
      const state = this.#getActionRecord(action.approvalId)?.state;
      if (state !== undefined && state !== "staged") return;
      this.ctx.storage.kv.delete(this.#actionRecordKey(action.approvalId));
      this.#pendingActionsCache = undefined;
      throw error;
    }

    this.#markActionPending(this.#getLiveActionRecord(action.approvalId));
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<GitHubRepoSession | GitHubIssue | GitHubPullRequest> {
    const queue = approvalQueue.dup();
    switch (this.ctx.props.resourceKind) {
      case "repo":
        return new GitHubRepoSessionImpl(this, queue);
      case "issue":
        return new GitHubIssueImpl(this, queue, String(this.ctx.props.issueNumber), "issue");
      case "pull":
        return new GitHubPullRequestImpl(this, queue, String(this.ctx.props.issueNumber));
    }
  }

  [restore]({ number }: GitHubHookParams): GitHubHookDelivery {
    return new GitHubHookDeliveryImpl((callback, approvalQueue, event) =>
      this.#deliverHookEvent(number, callback, approvalQueue, event));
  }

  /**
   * Binds `hook` to events in the bound repository, or with `target` on one issue or pull request
   * in it (see `GitHubRepo.subscribe()`), first checking that the account may add the webhook
   * that will deliver them.
   */
  async bindEventHook(
    approvalQueue: RpcStub<ApprovalQueue>, target: { kind: EntityKind; id: string } | undefined,
    hook: RpcStub<GitHubEventHookTarget>, options: GitHubSubscribeOptions | undefined,
  ): Promise<void> {
    if (webhookOrigin(this.env) === undefined) throw new Error(HOOKS_NOT_CONFIGURED);
    const { owner, repo, userObjectId } = this.ctx.props;
    const watchable: GitHubEventKind[] = target === undefined
      ? ["issue", "pullRequest", "comment", "review", "push", "tag"]
      : target.kind === "issue" ? ["issue", "comment"] : ["pullRequest", "comment", "review"];
    const events = [...new Set(options?.events ?? watchable)];
    if (events.length === 0 || events.some(kind => !watchable.includes(kind))) {
      throw new TypeError(`This can only watch for ${listEventKinds(watchable, "or")} events.`);
    }
    let number: number | undefined;
    if (target !== undefined) {
      const id = target.id.startsWith("~") ? this.#resolveProvisionalId(target.id) : target.id;
      number = Number(id);
      if (!Number.isSafeInteger(number) || number < 1) {
        throw new Error(`#${target.id} can't be watched until it is created on GitHub.`);
      }
    }
    const pin = await this.#pinnedRepo();
    const { permissions } = await this.#readApi(api => api.getRepo(owner, repo));
    if (!permissions?.admin) {
      throw new Error(`GitHub delivers events to a webhook, which only an admin of ${owner}/${repo} ` +
        "can add, and the connected account is not one.");
    }

    const params: GitHubHookParams = number === undefined ? {} : { number };
    using delivery: RpcStub<GitHubHookDelivery> = await this.ctx.restore(params);
    const controller = this.ctx.exports.GitHubHookController({ props: {
      ...params,
      key: crypto.randomUUID(),
      userObjectId,
      repo: pin,
      events,
      delivery,
    } });
    const watched = number === undefined
      ? `${owner}/${repo}`
      : `${target?.kind === "pull" ? "pull request" : "issue"} #${number} in ${owner}/${repo}`;
    // @ts-expect-error Workers currently widens the controller's hook type across bindHook RPC.
    await approvalQueue.bindHook(controller, hook, {
      title: sanitizeTitle(`Watch ${watched} on GitHub`),
      description: `Call this hook with each ${listEventKinds(events, "and")} event in ${watched}, ` +
        "letting it read each one and queue changes there for approval. Enabling it adds a " +
        "webhook to the repository on GitHub, unless an earlier hook there already has.",
    });
  }

  /**
   * Delivers one event to one firing of a hook on this binding, or (`number`) on one issue or pull
   * request in it, if the binding admits the event: in the bound repository, and its issue or pull
   * request, while the account can still read it. The driver's own filters only spare firings.
   * The delivery is authorized as a read of the bound repository before the hook is called (see
   * authorizeRead), whatever version minted the hook's controller and delivery stub: what it
   * reports comes from the binding's stored pin, never from their props.
   */
  async #deliverHookEvent(
    number: number | undefined, callback: RpcStub<GitHubEventHookTarget>,
    approvalQueue: RpcStub<ApprovalQueue>, stored: GitHubWebhookEvent,
  ): Promise<void> {
    const { resourceKind, issueNumber } = this.ctx.props;
    const pin = await this.#pinnedRepo();
    if (stored.repoId !== pin.id) return;
    // An issue or pull request binding's hooks watch only that one, whatever their parameters say.
    const scope = issueNumber ?? number;
    // A push or a tag concerns no one issue or pull request.
    if (scope !== undefined && !("number" in stored && stored.number === scope)) return;
    const onPullRequest = stored.kind === "pullRequest" || stored.kind === "review"
      || (stored.kind === "comment" && stored.subject.pullRequest);
    if (resourceKind === "issue" && onPullRequest) return;
    if (resourceKind === "pull" && !onPullRequest) return;
    let current: { owner: string; repo: string };
    try {
      // The webhook outlives the account's access to the repository, and its connection, so every
      // delivery asks GitHub afresh, never the cache: a revoked account is refused even moments
      // after a delivery that succeeded. Asked by the repository's id, not its name, which a
      // repository renamed since may have left to another; and with the last answer's ETag, so an
      // unchanged repository answers 304, which costs no rate limit.
      current = await this.#currentRepoName();
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
      // Nothing to retry, and nothing else would tell why the hook went quiet.
      logger.warn("dropped a GitHub event the account can no longer read", {
        event: "hooks.delivery.unreadable",
      });
      return;
    }

    // Released when receiveEvent() returns, or here if it is never called.
    const capabilities: Disposable[] = [];
    const gitCache = new SessionGitCache(approvalQueue, { withhold: commit => this.isSimulatedCommitId(commit) });
    let event: GitHubEvent;
    try {
      const built = this.#hookEvent(stored, approvalQueue, capabilities, current);
      event = built.event;
      await this.authorizeRead(approvalQueue, built.observation);
      if (built.commitIds.length > 0) await gitCache.advertise(built.commitIds);
    } catch (error) {
      for (const capability of capabilities) capability[Symbol.dispose]();
      throw error;
    } finally {
      gitCache.dispose();
    }
    await callback.receiveEvent(event);
  }

  /**
   * The event a hook receives for `stored`, with capabilities on `approvalQueue` (each also
   * pushed to `capabilities`), the observation delivering it makes, and the commits it names.
   */
  #hookEvent(
    stored: GitHubWebhookEvent, approvalQueue: RpcStub<ApprovalQueue>, capabilities: Disposable[],
    { owner, repo }: { owner: string; repo: string },
  ): { event: GitHubEvent; observation: Omit<ObservationDescription, "subresources">; commitIds: GitOid[] } {
    const where = `${owner}/${repo}`;
    const { id, actor } = stored;
    const by = actor ? ` by ${codeSpan(`@${actor.login}`)}` : "";
    const held = <T extends Disposable>(capability: T): T => (capabilities.push(capability), capability);
    const issue = (number: number) =>
      held(new GitHubIssueImpl(this, approvalQueue.dup(), String(number), "issue"));
    const pullRequest = (number: number) =>
      held(new GitHubPullRequestImpl(this, approvalQueue.dup(), String(number)));
    switch (stored.kind) {
      case "issue": {
        const info = normalizeIssueDetails(stored.issue as GitHubIssueResponse);
        return {
          event: { kind: "issue", id, actor, action: stored.action, info, issue: issue(stored.number) },
          observation: {
            title: sanitizeTitle(`GitHub issue #${info.id} ${stored.action}: ${info.title}`),
            description: `Receive issue #${info.id} in ${where}, ${stored.action}${by}: its title, ` +
              "body, author, assignees, and labels.",
          },
          commitIds: [],
        };
      }
      case "pullRequest": {
        const info = normalizePullDetails(stored.pullRequest as GitHubPullRequestResponse);
        const action = PULL_REQUEST_ACTION_WORDS[stored.action];
        return {
          event: {
            kind: "pullRequest", id, actor, action: stored.action, info,
            pullRequest: pullRequest(stored.number),
          },
          observation: {
            title: sanitizeTitle(`GitHub pull request #${info.id} ${action}: ${info.title}`),
            description: `Receive pull request #${info.id} in ${where}, ${action}${by}: its title, ` +
              "description, author, assignees, reviewers, labels, branches, and size.",
          },
          commitIds: commitIdsOfPullSummary(info),
        };
      }
      case "comment": {
        const subject = this.#eventSubject(owner, repo, stored.number, stored.subject);
        const comment = "comment" in stored
          ? discussionCommentFromResponse(stored.comment as GitHubIssueCommentResponse)
          : submittedDiffCommentFromResponse(stored.diffComment as GitHubPullRequestReviewCommentResponse);
        const on = ("target" in comment ? "the diff of " : "") +
          (stored.subject.pullRequest ? "pull request" : "issue");
        return {
          event: {
            kind: "comment", id, actor, subject, comment,
            ...stored.subject.pullRequest
              ? { pullRequest: pullRequest(stored.number) }
              : { issue: issue(stored.number) },
          },
          observation: {
            title: sanitizeTitle(`GitHub comment on #${subject.id}: ${subject.title}`),
            description: `Read a new comment${by} on ${on} #${subject.id} in ${where}.`,
          },
          commitIds: [],
        };
      }
      case "review": {
        const subject = this.#eventSubject(owner, repo, stored.number, stored.subject);
        const review = eventReview(stored.review as GitHubPullRequestReviewResponse);
        return {
          event: { kind: "review", id, actor, subject, review, pullRequest: pullRequest(stored.number) },
          observation: {
            title: sanitizeTitle(`GitHub review of #${subject.id}: ${subject.title}`),
            description: `Read a review${by} of pull request #${subject.id} in ${where}: its decision ` +
              "and summary.",
          },
          commitIds: review.commitId === undefined ? [] : [review.commitId],
        };
      }
      case "push": {
        const { branch, before, after, forced } = stored;
        return {
          event: {
            kind: "push", id, actor, branch, before, after, forced,
            repo: held(new GitHubRepoSessionImpl(this, approvalQueue.dup())),
          },
          observation: {
            title: sanitizeTitle(`GitHub push to ${branch} in ${where}`),
            description: `Receive a push${by} to branch ${codeSpan(branch)} of ${where}, ${refChange(before, after)}.`,
          },
          commitIds: [before, after].filter(commit => commit !== undefined),
        };
      }
      case "tag": {
        const { tag, before, after } = stored;
        return {
          event: {
            kind: "tag", id, actor, tag, before, after,
            repo: held(new GitHubRepoSessionImpl(this, approvalQueue.dup())),
          },
          observation: {
            title: sanitizeTitle(`GitHub push of tag ${tag} in ${where}`),
            description: `Receive a push${by} of tag ${codeSpan(tag)} in ${where}, ${refChange(before, after)}.`,
          },
          // An annotated tag names its tag object, which is no commit to advertise.
          commitIds: [],
        };
      }
    }
  }

  #eventSubject(owner: string, repo: string, number: number, { title, pullRequest }: { title: string; pullRequest: boolean }) {
    const id = String(number);
    return { repo: repoRef(owner, repo), id, url: (pullRequest ? pullUrl : issueUrl)(owner, repo, id), title };
  }

  /**
   * Stream a self-contained raw pack through this resource's authenticated transport.
   * No new observation: the kernel only requests objects from previously observed commits.
   * Cache ingestion and native checkout share this path; credentials never enter the guest.
   */
  async gitPull(oids: GitOid[], options: GitPullHints): Promise<GitPullTransfer> {
    return this.#withApi(api => startGitPull(
      body => this.#gitRequest((owner, repo) => api.fetchGitUploadPack(owner, repo, body), { confirm: true }),
      oids, options));
  }

  async applyAction(actionId: number, cache: RpcStub<GitCache>): Promise<void> {
    const record = this.#requireActionRecord(actionId);
    if (record.state === "approved") {
      // Already applied: the overseer persists its own completion record only after this method
      // returns, so a crash or lost reply in that window re-delivers the apply. Only this durable
      // record can answer it -- the world may have legitimately moved on since -- and throwing
      // would strand the action as forever un-appliable.
      return;
    }
    if (record.state === "rejected") {
      // A cascade retires actions the Workshop still shows as pending until the user discards
      // them too, so this is how an apply learns why it cannot run.
      throw new Error(
        `GitHub action ${actionId} was discarded, or something it depended on was, so it cannot be applied.`);
    }

    const action = record.action;
    // An apply proves the overseer holds the action, even if its submit's reply is yet to arrive
    // or is lost: pending, it is kept for a retry should this apply fail.
    this.#markActionPending(record);
    switch (action.type) {
      case "createIssue": {
        const response = await this.#withApi(api => api.createIssue(action.owner, action.repo, {
          title: action.options.title,
          body: action.options.bodyMarkdown ? this.#rewriteKnownReferences(action.options.bodyMarkdown, true) : undefined,
          labels: action.options.labels,
          assignees: action.options.assignees,
        }));
        this.#setProvisionalResource(action.provisionalId, { kind: "issue", realId: String(response.number) });
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "createPullRequest": {
        let response;
        try {
          response = await this.#withApi(api => api.createPullRequest(action.owner, action.repo, {
            title: action.options.title,
            body: action.options.bodyMarkdown ? this.#rewriteKnownReferences(action.options.bodyMarkdown, true) : undefined,
            head: action.options.head,
            base: action.options.base,
            draft: action.options.draft,
          }));
        } catch (error) {
          // The typical cause of a validation failure here is ordering: the pull request was
          // queued against a branch whose push is still awaiting approval, and this action was
          // approved first (GitHub then sees a missing branch, or one with no commits against
          // the base). The action stays pending; applying it again after the push works.
          if (error instanceof GitHubApiError && error.status === 422 &&
              this.#pendingPushActions(action.options.head).length > 0) {
            throw new Error(
              `Cannot create this pull request yet: branch "${action.options.head}" has a queued ` +
              `push that has not been applied. Approve the push to "${action.options.head}" ` +
              `first, then approve this pull request.`, { cause: error });
          }
          throw error;
        }
        this.#setProvisionalResource(action.provisionalId, { kind: "pull", realId: String(response.number) });
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "setTitle": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) throw new Error(`Target ${action.targetId} has not been created on GitHub yet.`);
        await this.#withApi(api => api.updateIssue(action.owner, action.repo, Number(realId), { title: action.title }));
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "setBody": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) throw new Error(`Target ${action.targetId} has not been created on GitHub yet.`);
        await this.#withApi(api => api.updateIssue(action.owner, action.repo, Number(realId), {
          body: this.#rewriteKnownReferences(action.bodyMarkdown, true),
        }));
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "setProjectField":
        await this.#writeProjectField(action, false);
        return;
      case "setMilestone":
      case "setAssignees": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) throw new Error(`Target ${action.targetId} has not been created on GitHub yet.`);
        await this.#writeAssignment(action, Number(realId), false);
        return;
      }
      case "addLabels": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) throw new Error(`Target ${action.targetId} has not been created on GitHub yet.`);
        await this.#withApi(api => api.addLabels(action.owner, action.repo, Number(realId), action.labels));
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "removeLabels": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) throw new Error(`Target ${action.targetId} has not been created on GitHub yet.`);
        await this.#withApi(api =>
          api.setLabels(action.owner, action.repo, Number(realId), remainingLabels(action)));
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "changeState": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) throw new Error(`Target ${action.targetId} has not been created on GitHub yet.`);
        await this.#withApi(api => api.updateIssue(action.owner, action.repo, Number(realId), {
          state: action.state,
          state_reason: denormalizeStateReason(action.reason),
        }));
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "postComment": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) throw new Error(`Target ${action.targetId} has not been created on GitHub yet.`);
        const response = await this.#withApi(api => api.createIssueComment(
          action.owner,
          action.repo,
          Number(realId),
          this.#rewriteKnownReferences(action.bodyMarkdown, true),
        ));
        const revertInfo: GitHubRevertInfo = {
          type: "issueComment",
          commentId: response.id,
        };
        this.#markActionApproved(action, revertInfo);
        this.#clearCaches();
        return;
      }
      case "postReview": {
        const realId = action.pullId.startsWith("~") ? this.#resolveProvisionalId(action.pullId) : action.pullId;
        if (!realId) throw new Error(`Pull request ${action.pullId} has not been created on GitHub yet.`);
        const { review } = action;
        const pullNumber = Number(realId);
        const summary = review.bodyMarkdown ? this.#rewriteKnownReferences(review.bodyMarkdown, true) : undefined;
        const event = review.decision === "approve"
          ? "APPROVE"
          : review.decision === "requestChanges" ? "REQUEST_CHANGES" : "COMMENT";
        const comments = (review.diffComments ?? []).map(comment => ({
          target: comment.target,
          body: this.#rewriteKnownReferences(comment.bodyMarkdown, true),
        }));
        const lineComments = comments.flatMap(({ target, body }) => target.subjectType === "file" ? [] : [{
          path: target.path,
          body,
          line: target.line,
          side: target.side === "old" ? "LEFT" as const : "RIGHT" as const,
          start_line: target.startLine,
          start_side: !target.startSide ? undefined : target.startSide === "old" ? "LEFT" as const : "RIGHT" as const,
        }]);
        const fileComments = comments.filter(({ target }) => target.subjectType === "file");
        const { owner, repo } = action;
        if (fileComments.length === 0) {
          await this.#withApi(api => api.createPullRequestReview(owner, repo, pullNumber, {
            commit_id: review.revision.headSha, body: summary, event, comments: lineComments,
          }));
          this.#markActionApproved(action);
          this.#clearCaches();
          return;
        }
        // GitHub's create-review takes no file-level comments, but GraphQL can add one to a
        // pending review, so the review is built pending and then submitted. Each step is its own
        // `#withApi`, so a 401 is judged against the token that request presented.
        // The draft's id is kept until it is submitted or deleted: GitHub allows one pending
        // review per reviewer, so a retry must clear a draft an earlier attempt left, and finds a
        // submitted one already applied rather than posting it twice.
        const draftKey = `reviewDraft:${action.approvalId}`;
        const earlier = this.ctx.storage.kv.get<ReviewDraft>(draftKey);
        if (earlier !== undefined) {
          const found = await this.#withApi(api => api.getPullRequestReview(owner, repo, pullNumber, earlier.id))
            .catch((error: unknown) => {
              if (error instanceof GitHubApiError && error.status === 404) return undefined;
              throw error;
            });
          if (found && found.state !== "PENDING") {
            // Only this action's own submit, with its verdict, is this review applied: a person can
            // submit or dismiss a draft on GitHub, with some of its comments still unadded. A
            // dismissal can also follow this action's own submit, so what was published is unknown.
            if (!earlier.submitting || found.state !== SUBMITTED_REVIEW_STATE[event]) {
              throw new Error(
                `The pending review this action started on pull request #${realId} was submitted or dismissed ` +
                `on GitHub, so this action can't confirm what was published. Check the pull request, then discard this action.`);
            }
            this.ctx.storage.kv.delete(draftKey);
            this.#markActionApproved(action);
            this.#clearCaches();
            return;
          }
          if (found) await this.#withApi(api => api.deletePendingPullRequestReview(owner, repo, pullNumber, earlier.id));
          this.ctx.storage.kv.delete(draftKey);
        }
        const draft = await this.#withApi(api => api.createPullRequestReview(
          owner, repo, pullNumber, { commit_id: review.revision.headSha, comments: lineComments }));
        this.ctx.storage.kv.put(draftKey, { id: draft.id } satisfies ReviewDraft);
        try {
          for (const { target, body } of fileComments) {
            await this.#withApi(api => api.addPendingReviewFileThread(draft.node_id, target.path, body));
          }
          this.ctx.storage.kv.put(draftKey, { id: draft.id, submitting: true } satisfies ReviewDraft);
          await this.#withApi(api =>
            api.submitPullRequestReview(owner, repo, pullNumber, draft.id, { event, body: summary }));
        } catch (error) {
          try {
            await this.#withApi(api => api.deletePendingPullRequestReview(owner, repo, pullNumber, draft.id));
            this.ctx.storage.kv.delete(draftKey);
          } catch (deleteError) {
            // Kept under `draftKey`, so the retry clears it.
            logger.warn("failed to delete a pending GitHub review", {
              event: "review.pending_delete.failed", error: deleteError,
            });
          }
          throw error;
        }
        this.ctx.storage.kv.delete(draftKey);
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "replyToDiffComment": {
        const pullId = action.pullId.startsWith("~") ? this.#resolveProvisionalId(action.pullId) : action.pullId;
        if (!pullId) throw new Error(`Pull request ${action.pullId} has not been created on GitHub yet.`);
        const replyTargetId = await this.#resolveReplyTarget(action.commentId);
        const response = await this.#withApi(api => api.replyToPullRequestReviewComment(
          action.owner,
          action.repo,
          Number(pullId),
          replyTargetId,
          this.#rewriteKnownReferences(action.bodyMarkdown, true),
        ));
        this.ctx.storage.kv.put(`diffAlias:${action.provisionalCommentId}`, String(response.id));
        const revertInfo: GitHubRevertInfo = {
          type: "reviewComment",
          commentId: response.id,
        };
        this.#markActionApproved(action, revertInfo);
        this.#clearCaches();
        return;
      }
      case "mergePullRequest": {
        const pullId = action.pullId.startsWith("~") ? this.#resolveProvisionalId(action.pullId) : action.pullId;
        if (!pullId) throw new Error(`Pull request ${action.pullId} has not been created on GitHub yet.`);
        await this.#mergePullRequest(Number(pullId), action);
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
      case "push": {
        // A branch can become the default or protected while the push waits, and the head it
        // compares against does not change, so a push that could apply without a person is
        // checked again.
        if (action.gatedBranch === false) {
          // A branch already at the pushed commit is an apply whose first attempt landed, and that
          // push can itself have gated the branch (created where a ruleset covers it), so it is
          // looked for before the gate is judged again.
          const head = await this.#withApi(api =>
            api.getBranchHead(action.owner, action.repo, action.branch));
          if (head === action.newSha) {
            this.#appliedPushes.record(action.newSha);
            this.#markActionApproved(action);
            this.#clearCaches();
            return;
          }
          const gated = await this.#isGatedBranch(action.branch);
          if (gated === undefined) {
            throw new Error(
              `Could not read whether branch "${action.branch}" is the default or a protected branch, ` +
              `so this push was not applied. Try again.`);
          }
          if (gated) {
            throw new Error(
              `Branch "${action.branch}" has become the default or a protected branch since this push was ` +
              `queued, so it can no longer apply without review. Discard it and push again to have it reviewed.`);
          }
        }
        // No gatekeeper-side object walk: the overseer composes the pack from the action's
        // pending-push marks (`cache.buildPack()` on the action-scoped stub), and this side
        // contributes only send-pack framing plus the ref-update command. The command's old-sha
        // is the queue-time `expectedOldSha` -- receive-pack's compare-and-swap applies to every
        // update, force or not (fast-forward policy was already enforced at queue time), so a
        // branch that moved between approval and apply fails cleanly instead of being clobbered.
        try {
          const pack = await cache.buildPack();
          await this.#withApi(api => pushGitRefUpdate(
            body => this.#gitRequest((owner, repo) => api.fetchGitReceivePack(owner, repo, body), { confirm: false }),
            { branch: action.branch, oldSha: action.expectedOldSha, newSha: action.newSha },
            pack));
        } catch (error) {
          if (!(error instanceof GitRefUpdateRejectedError)) throw error;
          // Desired-state semantics: apply succeeds iff the branch ends up at newSha -- by our
          // CAS'd push, or by finding it already there (a retried apply whose first attempt
          // landed but crashed before this record was persisted, or a third party's
          // byte-identical push -- indistinguishable, and the approved end state holds either
          // way).
          const head = await this.#withApi(api =>
            api.getBranchHead(action.owner, action.repo, action.branch));
          if (head !== action.newSha) throw this.#pushRefusal(action, head, error);
        }
        this.#appliedPushes.record(action.newSha);
        this.#markActionApproved(action);
        this.#clearCaches();
        return;
      }
    }
  }

  /** `PUT …/merge` at the bound head, translating GitHub's refusals into agent-actionable reasons. */
  async #mergePullRequest(pullNumber: number, action: MergePullRequestAction): Promise<void> {
    const { owner, repo, options } = action;
    // Stored data the type cannot vouch for: a merge queued before merges were bound has no head
    // branch, and no head unless the agent passed `expectedHeadSha`, which that release sent as
    // `sha` too. Without a head GitHub would merge whatever the head now is.
    const expectedHeadSha = action.expectedHeadSha ?? options?.expectedHeadSha;
    const headBranch = action.headBranch ?? null;
    if (!expectedHeadSha) {
      throw new Error(`The merge of #${pullNumber} was queued without a bound head commit, so it ` +
        `cannot be applied safely. Discard it and queue the merge again.`);
    }
    try {
      await this.#withApi(api => api.mergePullRequest(owner, repo, pullNumber, {
        merge_method: options?.method,
        commit_title: options?.commitTitle,
        commit_message: options?.commitMessage,
        sha: expectedHeadSha,
      }));
    } catch (error) {
      if (!(error instanceof GitHubApiError)) throw error;
      if (error.status === 405) {
        // "Not mergeable", which is also GitHub's answer once the pull request is merged -- as it
        // is when this apply retries one whose reply was lost. Merged at the bound head is that
        // merge: GitHub checks `sha` before merging, so it can have merged no other.
        const pull = await this.#readApi(api => api.getPullRequest(owner, repo, pullNumber));
        if (pull.merged_at && pull.head.sha === expectedHeadSha) return;
      } else if (error.status === 409) {
        // The usual cause is ordering, as for a create: the merge is bound to the head a queued
        // push will leave, and was approved before that push.
        if (headBranch !== null && this.#pendingPushActions(headBranch)
          .some(push => push.newSha === expectedHeadSha)) {
          throw new Error(
            `Cannot merge #${pullNumber} yet: it was approved at ${expectedHeadSha}, the head the ` +
            `queued push to "${headBranch}" will leave. Approve that push first, then this merge.`,
            { cause: error });
        }
        throw new Error(
          `Pull request #${pullNumber}'s head has moved from ${expectedHeadSha} since the merge ` +
          `was queued; re-read it and merge again so the new commits are reviewed.`,
          { cause: error });
      }
      throw error;
    }
  }

  /** Why receive-pack refused `push`, given the branch's head read back afterwards. */
  #pushRefusal(push: PushAction, head: string | null, error: GitRefUpdateRejectedError): Error {
    const { branch, expectedOldSha } = push;
    const expected = expectedOldSha === ZERO_OID ? null : expectedOldSha;
    const leavesExpected = (action: GitHubAction) =>
      action.type === "push" && action.branch === branch && action.newSha === expected;
    let reason: string;
    if (head === expected) {
      // The compare-and-swap held, so GitHub refused the update itself (a protected branch, a
      // push rule); its reason is passed through, never matched.
      reason = `GitHub refused the push: ${error.reason}`;
    } else if (expected === null) {
      reason = `The push cannot be applied: a branch named "${branch}" was created after this ` +
        `push was queued (the push would have created it). Re-observe the branch and queue a ` +
        `fresh push against its current head.`;
    } else if (this.#listPendingActions().some(leavesExpected)) {
      reason = `The push cannot be applied yet: it builds on ${expected}, the head the queued ` +
        `push to "${branch}" will leave. Approve that push first, then this one.`;
    } else if ([...this.ctx.storage.kv.list<StoredActionRecord>({ prefix: "retiredAction:" })]
      .some(([, record]) => record.state === "rejected" && leavesExpected(record.action))) {
      reason = `The push cannot be applied: it builds on ${expected}, the head of a discarded ` +
        `push to "${branch}". Re-push your commits from the branch's current head.`;
    } else {
      reason = `The push cannot be applied: branch "${branch}" has moved from ${expected}, the ` +
        `head it was approved against. Re-observe the branch and queue a fresh push against ` +
        `its current head.`;
    }
    return new Error(reason, { cause: error });
  }

  async #resolveReplyTarget(commentId: string): Promise<number> {
    const pendingReplies = new Map(
      this.#listPendingActions()
        .filter((action): action is ReplyToDiffCommentAction => action.type === "replyToDiffComment")
        .map(action => [action.provisionalCommentId, action]),
    );

    let resolvedCommentId = commentId;
    const seen = new Set<string>();
    while (pendingReplies.has(resolvedCommentId)) {
      if (seen.size >= MAX_REPLY_TARGET_HOPS) {
        throw new Error(`Reply chain for diff comment ${commentId} exceeded ${MAX_REPLY_TARGET_HOPS} hops.`);
      }
      if (seen.has(resolvedCommentId)) {
        throw new Error(`Reply chain for diff comment ${commentId} contains a cycle.`);
      }

      seen.add(resolvedCommentId);
      const pendingReply = pendingReplies.get(resolvedCommentId);
      if (!pendingReply) {
        break;
      }
      resolvedCommentId = pendingReply.commentId;
    }

    const aliased = this.ctx.storage.kv.get<string>(`diffAlias:${resolvedCommentId}`) ?? resolvedCommentId;
    if (!/^\d+$/.test(aliased)) {
      throw new Error(`Diff comment ${resolvedCommentId} has not been created on GitHub yet.`);
    }

    const comment = await this.#withApi(api => api.getPullRequestReviewComment(
      this.ctx.props.owner,
      this.ctx.props.repo,
      Number(aliased),
    ));
    return comment.in_reply_to_id ?? comment.id;
  }

  /**
   * Deletes the pending review an earlier apply of `action` left on GitHub, if any. Once, and best
   * effort: a discard must succeed whatever GitHub answers.
   */
  async #discardReviewDraft(action: PostReviewAction): Promise<void> {
    const draftKey = `reviewDraft:${action.approvalId}`;
    const draft = this.ctx.storage.kv.get<ReviewDraft>(draftKey);
    if (draft === undefined) return;
    this.ctx.storage.kv.delete(draftKey);
    const realId = action.pullId.startsWith("~") ? this.#resolveProvisionalId(action.pullId) : action.pullId;
    if (!realId) return;
    try {
      await this.#withApi(api =>
        api.deletePendingPullRequestReview(action.owner, action.repo, Number(realId), draft.id));
    } catch (error) {
      logger.warn("failed to delete a discarded review's pending GitHub review", {
        event: "review.pending_delete.failed", error,
      });
    }
  }

  async rejectAction(actionId: number): Promise<void | { restart?: boolean }> {
    const record = this.#requireActionRecord(actionId);
    const action = record.action;
    // Discarded already: a cascade retires actions the Workshop still shows as pending, and the
    // user's discard of one must then succeed rather than strand it.
    if (record.state === "rejected") return;
    if (record.state !== "pending" && record.state !== "staged") {
      throw new Error(`GitHub action ${actionId} is no longer pending.`);
    }

    if (action.type === "push") {
      // A queued pull request may depend on this push for its head (or base) branch to exist at
      // all. With the push rejected, such a pull request can never be created -- cascade-reject
      // it (and, transitively, everything queued against it), mirroring how rejecting a
      // provisional create rejects its dependents. A pull request whose branches still exist --
      // really, or through the remaining queued pushes -- is left queued: a later push can still
      // deliver the branch content.
      const cascaded = await this.#rejectPush(action);
      this.#clearCaches();
      return cascaded ? { restart: true } : undefined;
    }

    this.#markActionRejected(action);
    if (action.type === "createIssue" || action.type === "createPullRequest") {
      this.#rejectActionsForResource(action.type === "createIssue" ? "issue" : "pull", action.provisionalId);
      this.ctx.storage.kv.delete(`provisional:${action.provisionalId}`);
      this.#clearCaches();
      return { restart: true };
    }

    if (action.type === "postReview") {
      this.#rejectReplyDependencyChain((action.review.diffComments ?? []).map(comment => comment.provisionalCommentId));
      // Last, after every storage change: the object can stop while GitHub answers.
      await this.#discardReviewDraft(action);
    } else if (action.type === "replyToDiffComment") {
      this.#rejectReplyDependencyChain([action.provisionalCommentId]);
    }

    this.#clearCaches();
    return;
  }

  async revertAction(actionId: number): Promise<void | { message?: string; canRetry?: boolean; restart?: boolean }> {
    const record = this.#requireActionRecord(actionId);
    const action = record.action;
    const revertInfo = record.revertInfo;
    switch (action.type) {
      case "setTitle": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) return { message: "The target resource no longer exists on GitHub.", canRetry: false };
        await this.#withApi(api => api.updateIssue(action.owner, action.repo, Number(realId), { title: action.previousTitle }));
        this.#clearCaches();
        return;
      }
      case "setBody": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) return { message: "The target resource no longer exists on GitHub.", canRetry: false };
        await this.#withApi(api => api.updateIssue(action.owner, action.repo, Number(realId), { body: action.previousBodyMarkdown }));
        this.#clearCaches();
        return;
      }
      case "setProjectField":
        await this.#writeProjectField(action, true);
        return;
      case "setMilestone":
      case "setAssignees": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) return { message: "The target resource no longer exists on GitHub.", canRetry: false };
        await this.#writeAssignment(action, Number(realId), true);
        return;
      }
      case "addLabels":
      case "removeLabels": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) return { message: "The target resource no longer exists on GitHub.", canRetry: false };
        await this.#withApi(api => api.setLabels(action.owner, action.repo, Number(realId), action.previousLabels));
        this.#clearCaches();
        return;
      }
      case "changeState": {
        const realId = action.targetId.startsWith("~") ? this.#resolveProvisionalId(action.targetId) : action.targetId;
        if (!realId) return { message: "The target resource no longer exists on GitHub.", canRetry: false };
        await this.#withApi(api => api.updateIssue(action.owner, action.repo, Number(realId), {
          state: action.previousState,
          state_reason: denormalizeStateReason(action.previousReason),
        }));
        this.#clearCaches();
        return;
      }
      case "postComment": {
        if (revertInfo?.type !== "issueComment") {
          return { message: "Missing issue comment revert information.", canRetry: false };
        }
        await this.#withApi(api => api.deleteIssueComment(action.owner, action.repo, revertInfo.commentId));
        this.#clearCaches();
        return;
      }
      case "replyToDiffComment": {
        if (revertInfo?.type !== "reviewComment") {
          return { message: "Missing review comment revert information.", canRetry: false };
        }
        await this.#withApi(api => api.deletePullRequestReviewComment(action.owner, action.repo, revertInfo.commentId));
        this.#clearCaches();
        return;
      }
      case "push": {
        // Ref rollback: move the branch back to the head the user approved pushing it from
        // (delete it, if the push created it). The command's old-sha is the pushed commit, so
        // work that landed on the branch after the push is never stomped -- the rollback then
        // fails cleanly instead. The pushed objects stay on the remote (they merely go
        // dangling), which is also why the rollback needs no pack contents: an empty pack
        // accompanies the update, and a deletion sends none (the protocol forbids it).
        const deleting = action.expectedOldSha === ZERO_OID;
        try {
          await this.#withApi(async api => pushGitRefUpdate(
            body => this.#gitRequest((owner, repo) => api.fetchGitReceivePack(owner, repo, body), { confirm: false }),
            {
              branch: action.branch,
              oldSha: action.newSha,
              newSha: deleting ? ZERO_OID : action.expectedOldSha,
            },
            deleting ? null : bytesToStream(await emptyPackBytes())));
        } catch (error) {
          if (error instanceof GitRefUpdateRejectedError) {
            return {
              message: `Branch "${action.branch}" is no longer at the pushed commit ` +
                `${action.newSha}, so it cannot be rolled back automatically. Reset the branch ` +
                `manually if needed.`,
              canRetry: false,
            };
          }
          throw error;
        }
        this.#clearCaches();
        return;
      }
      case "createIssue":
      case "createPullRequest":
      case "postReview":
      case "mergePullRequest":
        return {
          message: "This GitHub action cannot be automatically reverted.",
          canRetry: false,
        };
    }
  }

  /** Serialize writes, persist undo before mutation, and recover from lost replies/restarts.
   * GitHub has no CAS for project fields: a provider edit between the fresh read and mutation
   * is still possible. Never knowingly overwrite a newer value during retry or undo.
   */
  async #writeProjectField(action: SetProjectFieldAction, revert: boolean): Promise<void> {
    await this.#assignmentWrites.run(async () => {
      const record = this.#requireActionRecord(action.approvalId);
      if (!revert && record.state === "approved") return;
      if (record.state === "rejected") throw new Error("This project field action was discarded.");
      let info = record.revertInfo;
      if (revert && info?.type !== "projectFieldAssignment") throw new Error("Missing project field undo state.");
      if (info?.type === "projectFieldAssignment" && info.reverted) return;
      const number = this.#planningNumber(action.targetKind, action.targetId);
      if (number === undefined) throw new Error("The target has not been created on GitHub yet.");
      const snapshot = await this.#readApi(api => issueProjectValues(api, number, action.targetKind, action.itemId));
      if (snapshot.projectId !== action.projectId) throw new Error("The item no longer belongs to the approved project.");
      const field = await this.#readApi(api => issueProjectField(api, action.projectId, action.field.id));
      if (field.dataType !== action.field.dataType) throw new Error("Project field type changed; submit a new change.");
      const current = projectInput(snapshot.values.find(value => value.field?.id === action.field.id)?.value);
      if (!info) {
        info = { type: "projectFieldAssignment", before: current, after: action.value };
        record.revertInfo = info;
        this.#putActionRecord(action.approvalId, record);
      }
      if (info.type !== "projectFieldAssignment") throw new Error("Invalid project field undo state.");
      const desired = validateProjectInput(field, revert ? info.before : info.after);
      if (!sameProjectInput(current, desired)) {
        if (!sameProjectInput(current, revert ? info.after : info.before)) {
          throw new Error("The project field changed on GitHub. Refusing to overwrite a newer value; review it and submit a new change.");
        }
        // Revalidate item ownership immediately before writing, not just when staged.
        const membership = await this.#readApi(api => api.listIssueProjectFields(number, action.targetKind, action.itemId, 1));
        if (membership.projectId !== action.projectId) throw new Error("Project membership changed before writing.");
        try {
          await this.#withApi(api => writeProjectField(api, action.projectId, action.itemId, action.field.id, desired));
        } finally {
          this.#clearCaches();
        }
        const result = await this.#readApi(api => issueProjectValues(api, number, action.targetKind, action.itemId));
        if (result.projectId !== action.projectId || !sameProjectInput(
          projectInput(result.values.find(value => value.field?.id === action.field.id)?.value), desired)) {
          throw new Error("GitHub did not apply the requested project field value. Check project write access.");
        }
      }
      if (revert) {
        info.reverted = true;
        record.revertInfo = info;
        this.#putRetiredActionRecord(action.approvalId, record);
      } else {
        this.#markActionApproved(action, info);
      }
      this.#clearCaches();
    });
  }

  /** Persist apply-time undo state before PATCH, retaining it across failures and lost replies. */
  async #writeAssignment(action: SetMilestoneAction | SetAssigneesAction, realId: number, revert: boolean): Promise<void> {
    await this.#assignmentWrites.run(async () => {
      const record = this.#requireActionRecord(action.approvalId);
      if (!revert && record.state === "approved") return;
      if (record.state === "rejected") throw new Error("This assignment action was discarded.");
      let info = record.revertInfo;
      if (revert && (!info || (info.type !== "milestoneAssignment" && info.type !== "assigneeAssignment"))) {
        throw new Error("This assignment has no apply-time undo state.");
      }
      if ((info?.type === "milestoneAssignment" || info?.type === "assigneeAssignment") && info.reverted) return;
      const current = await this.#readApi(api => api.getIssue(action.owner, action.repo, realId));
      if (!info) {
        info = action.type === "setMilestone"
          ? { type: "milestoneAssignment", before: current.milestone?.number ?? null, after: action.milestone?.number ?? null }
          : { type: "assigneeAssignment", before: (current.assignees ?? []).map(user => user.login), after: [...action.assignees] };
        record.revertInfo = info;
        this.#putActionRecord(action.approvalId, record);
      }
      if (info.type !== "milestoneAssignment" && info.type !== "assigneeAssignment") {
        throw new Error("Invalid assignment undo state.");
      }
      const matches = (result: GitHubIssueResponse, target: "before" | "after") => info.type === "milestoneAssignment"
        ? (result.milestone?.number ?? null) === info[target]
        : sameAssignees((result.assignees ?? []).map(user => user.login), info[target]);
      const target = revert ? "before" : "after";
      if (!matches(current, target)) {
        if (!matches(current, revert ? "after" : "before")) {
          throw new Error("The assignment changed on GitHub. Refusing to overwrite the newer assignment; review it and submit a new change.");
        }
        let result: GitHubIssueResponse;
        try {
          result = await this.#withApi(api => api.updateIssue(action.owner, action.repo, realId,
            info.type === "milestoneAssignment" ? { milestone: info[target] } : { assignees: info[target] }));
        } finally {
          this.#clearCaches();
        }
        if (!matches(result, target)) throw new Error("GitHub did not apply the requested assignment. Check repository write access and assignee eligibility.");
      }
      if (revert) {
        info.reverted = true;
        record.revertInfo = info;
        this.#putRetiredActionRecord(action.approvalId, record);
      } else {
        this.#markActionApproved(action, info);
      }
      this.#clearCaches();
    });
  }

  async listAssignees(pageSize: number, queue: RpcStub<ApprovalQueue>): Promise<Cursor<GitHubActor>> {
    const ownedQueue = queue.dup();
    return new PlanningCursor(async after => {
      const page = Number(after ?? "1");
      const users = await this.#readApi(api => api.listAssignees(this.ctx.props.owner, this.ctx.props.repo, page, pageSize));
      await this.authorizeRead(ownedQueue, { title: "List GitHub assignees", description: "Read assignable users in the connected repository." });
      return { items: actorsFromUsers(users), next: users.length === pageSize ? String(page + 1) : undefined };
    }, () => ownedQueue[Symbol.dispose]());
  }

  async getMilestone(number: number): Promise<GitHubMilestone> {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("Milestone number must be a positive integer.");
    return this.#readApi(api => api.getMilestone(this.ctx.props.owner, this.ctx.props.repo, number));
  }

  async listMilestones(options: GitHubMilestoneFilter, pageSize: number,
    queue: RpcStub<ApprovalQueue>): Promise<Cursor<GitHubMilestone>> {
    const ownedQueue = queue.dup();
    return new PlanningCursor(async after => {
      const page = Number(after ?? "1");
      const items = await this.#readApi(api =>
        api.listMilestones(this.ctx.props.owner, this.ctx.props.repo, options, page, pageSize));
      await this.authorizeRead(ownedQueue, { title: "List GitHub milestones", description: "Read a page of milestones in the connected repository." });
      return { items, next: items.length === pageSize ? String(page + 1) : undefined };
    }, () => ownedQueue[Symbol.dispose]());
  }

  /** Resolve provisional IDs at each page read, so a newly applied create becomes visible. */
  #planningNumber(kind: EntityKind, id: string): number | undefined {
    if (id.startsWith("~")) {
      const provisional = this.#getProvisionalResource(id);
      if (!provisional || provisional.kind !== kind ||
          (!provisional.realId && !this.#findCreateAction(id, kind))) {
        throw new Error(`Provisional ${kind} ${id} is no longer available.`);
      }
      return provisional.realId ? Number(provisional.realId) : undefined;
    }
    const number = Number(id);
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid GitHub issue or pull request number.");
    return number;
  }

  async listIssueProjects(kind: EntityKind, id: string, pageSize: number,
    queue: RpcStub<ApprovalQueue>): Promise<Cursor<GitHubProjectItem>> {
    const ownedQueue = queue.dup();
    return new PlanningCursor(async after => {
      const number = this.#planningNumber(kind, id);
      const page = number === undefined ? { items: [] } : await this.#readApi(api =>
        api.listIssueProjects(number, kind, pageSize, after));
      await this.authorizeProjectObservation(ownedQueue, page.items.map(item => item.project.id),
        { title: `Read GitHub projects for #${id}`, description: "Read a page of project memberships for the connected issue or pull request." });
      return page;
    }, () => ownedQueue[Symbol.dispose]());
  }

  async listIssueProjectFields(kind: EntityKind, id: string, itemId: string, pageSize: number,
    queue: RpcStub<ApprovalQueue>): Promise<Cursor<GitHubProjectFieldValue>> {
    const ownedQueue = queue.dup();
    // Pin cursor mode: an edit queued halfway through a remote cursor must not reinterpret
    // GitHub's opaque pagination token as a simulated offset and repeat the first page.
    const simulate = this.#pendingActionsForEntity(kind, id).some(action =>
      action.type === "setProjectField" && action.itemId === itemId);
    return new PlanningCursor(async after => {
      const number = this.#planningNumber(kind, id);
      if (number === undefined) throw new Error("This issue or pull request has no project items yet.");
      const pending = this.#pendingActionsForEntity(kind, id).filter((action): action is SetProjectFieldAction =>
        action.type === "setProjectField" && action.itemId === itemId);
      let page: { items: GitHubProjectFieldValue[]; next?: string; projectId: string };
      if (simulate) {
        const snapshot = await this.#readApi(api => issueProjectValues(api, number, kind, itemId));
        const values = new Map(snapshot.values.map(value => [value.field?.id, value]));
        for (const action of pending) {
          if (action.projectId !== snapshot.projectId) continue;
          if (action.value === null) values.delete(action.field.id);
          else values.set(action.field.id, projectFieldValue(action.field, action.value));
        }
        // A pending mutation may introduce a previously unset field. Overlay the complete
        // listing before slicing, rather than duplicating it on every upstream page.
        const offset = after?.startsWith("sim:") ? Number(after.slice(4)) : 0;
        const items = [...values.values()];
        page = { projectId: snapshot.projectId, items: items.slice(offset, offset + pageSize),
          next: offset + pageSize < items.length ? `sim:${offset + pageSize}` : undefined };
      } else {
        page = await this.#readApi(api => api.listIssueProjectFields(number, kind, itemId, pageSize, after));
      }
      await this.authorizeProjectObservation(ownedQueue, [page.projectId],
        { title: `Read GitHub project fields for #${id}`, description: "Read a page of populated fields for this issue or pull request in a project." });
      return page;
    }, () => ownedQueue[Symbol.dispose]());
  }

  async listIssueProjectFieldDefinitions(kind: EntityKind, id: string, itemId: string, pageSize: number,
    queue: RpcStub<ApprovalQueue>): Promise<Cursor<GitHubIssueProjectField>> {
    const ownedQueue = queue.dup();
    let projectId: string | undefined;
    return new PlanningCursor(async after => {
      const number = this.#planningNumber(kind, id);
      if (number === undefined) throw new Error("This issue or pull request has no project items yet.");
      const membership = await this.#readApi(api => api.listIssueProjectFields(number, kind, itemId, 1));
      if (projectId && membership.projectId !== projectId) throw new Error("Project membership changed while paging field definitions.");
      const page = await this.#readApi(api => projectFields(api, membership.projectId, pageSize, after));
      await this.authorizeProjectObservation(ownedQueue, [membership.projectId], {
        title: `Read project field definitions for #${id}`, description: "Read field definitions, options and iteration schedules for this issue's project item.",
      });
      projectId = membership.projectId;
      return page;
    }, () => ownedQueue[Symbol.dispose]());
  }

  async repoMetadata(): Promise<GitHubRepoMetadata> {
    return this.#getRepoMetadata();
  }

  async repoReadme(): Promise<string> {
    const { owner, repo } = this.ctx.props;
    return this.#withApi(api => api.readReadme(owner, repo));
  }

  async openIssue(id: string): Promise<GitHubIssueDetails> {
    return this.#getIssueDetails(id);
  }

  async openPullRequest(id: string, gitCache?: RpcStub<GitCache>): Promise<GitHubPullRequestDetails> {
    return await this.#getPullRequestDetails(id, gitCache);
  }

  async issueDiscussion(kind: EntityKind, id: string, pageSize: number): Promise<Cursor<GitHubDiscussionEntry>> {
    return this.#getDiscussion(kind, id, pageSize);
  }

  async pullDiff(id: string, pageSize: number, gitCache?: RpcStub<GitCache>): Promise<{ revision: GitHubPullRequestRevision; files: Cursor<GitHubPullRequestDiffFile> }> {
    return this.#getDiff(id, pageSize, gitCache);
  }

  /**
   * The merge base of a pull request's head and base, resolved like `pullDiff`'s revision (same
   * provisional and queued-push simulation paths) but without fetching any diff. Always a commit
   * GitHub itself knows -- even a simulated head's merge base comes from a live compare against
   * the pending chain's anchor -- so sessions may advertise it.
   */
  async pullMergeBase(id: string, gitCache?: RpcStub<GitCache>): Promise<GitOid> {
    if (id.startsWith("~") && !this.#resolveProvisionalId(id)) {
      const action = this.#findCreateAction(id, "pull") as CreatePullRequestAction | undefined;
      if (!action) {
        throw new Error(`Provisional pull request ${id} is no longer available.`);
      }
      const simulated = await this.#simulatedPullComparisonOrWarn(
        gitCache, action.options.base, action.options.head);
      if (simulated?.revision.mergeBaseSha !== undefined) return simulated.revision.mergeBaseSha;
      const cached = await this.#compareForProvisionalPull(
        this.#cacheKey("compare-provisional-v2", id), action);
      if (cached.revision.mergeBaseSha === undefined) {
        throw new Error(`GitHub did not report a merge base for pull request ${id}.`);
      }
      return cached.revision.mergeBaseSha;
    }

    const realId = id.startsWith("~") ? this.#resolveProvisionalId(id)! : id;
    const details = await this.#getRemotePullRequestDetails(realId);
    // A head branch with queued pushes reads at its simulated head, like every other read of
    // that branch; its comparison already knows the merge base it diffs from.
    if (gitCache !== undefined && isOwnHead(details) &&
        this.#pendingPushActions(details.head.ref).length > 0) {
      const simulated = await this.#simulatedPullComparisonOrWarn(
        gitCache, details.base.ref, details.head.ref);
      if (simulated?.revision.mergeBaseSha !== undefined) return simulated.revision.mergeBaseSha;
    }
    return await this.#getMergeBaseCached(details.base.sha, details.head.sha);
  }

  async pullThreads(id: string, pageSize: number): Promise<Cursor<GitHubDiffThread>> {
    return this.#getDiffThreads(id, pageSize);
  }

  async listIssues(filter: GitHubIssueFilter | undefined, pageSize: number): Promise<Cursor<GitHubIssueSummary>> {
    return this.#listIssueSummaries(filter, pageSize);
  }

  async searchIssues(query: GitHubIssueSearch, pageSize: number): Promise<Cursor<GitHubIssueSummary>> {
    return this.#searchIssueSummaries(query, pageSize);
  }

  async listPullRequests(
    filter: GitHubPullRequestFilter | undefined,
    pageSize: number,
    gitCache?: RpcStub<GitCache>,
  ): Promise<Cursor<GitHubPullRequestSummary>> {
    return this.#listPullSummaries(filter, pageSize, gitCache);
  }

  async searchPullRequests(
    query: GitHubPullRequestSearch,
    pageSize: number,
    gitCache?: RpcStub<GitCache>,
  ): Promise<Cursor<GitHubPullRequestSummary>> {
    return this.#searchPullSummaries(query, pageSize, gitCache);
  }

  /** The queued pushes, oldest first (optionally only those targeting `branch`). */
  #pendingPushActions(branch?: string): PushAction[] {
    return this.#listPendingActions().filter((action): action is PushAction =>
      action.type === "push" && (branch === undefined || action.branch === branch));
  }

  /**
   * Whether `commitId` is the head of a push queued on this gatekeeper -- a commit simulation
   * may hand back that is not on GitHub yet. Session read paths consult this to withhold
   * advertisement of such commits (see `getCommit` for why a cache-served result must not be
   * advertised). Deliberately synchronous, so per-page cursor advertising can check it live as
   * pages are drained; sessions hold this object directly and never call it over RPC.
   */
  isCommitPendingPush(commitId: GitOid): boolean {
    return this.#pendingPushActions().some(action => action.newSha === commitId);
  }

  /**
   * Whether `commitId` is a commit simulation may have handed back that is not on GitHub yet: a
   * queued push's head, or any commit this instance served from the workspace git cache while
   * simulating one (pending chains include the intermediate commits between stacked pushes,
   * which `isCommitPendingPush` alone would miss). Session advertising callbacks consult this,
   * synchronously like `isCommitPendingPush`, to withhold such ids from `advertiseCommit()`.
   */
  isSimulatedCommitId(commitId: GitOid): boolean {
    return this.#servedSimulatedCommitIds.has(commitId) || this.isCommitPendingPush(commitId);
  }

  #repoFullName(): string {
    return `${this.ctx.props.owner}/${this.ctx.props.repo}`;
  }

  /**
   * A branch's current remote head (null if the branch does not exist), cached briefly.
   * Simulation reads use this; the push queue path deliberately keeps using the uncached
   * `getBranchHead`, since a push's expected old head must reflect the remote's live state.
   */
  async #getBranchHeadCached(branch: string): Promise<string | null> {
    const key = this.#cacheKey("branch-head", stableKey(branch));
    const { head } = await this.#cachedRead(key, ENTITY_CACHE_TTL_MS, async () => ({
      head: await this.#withApi(api => api.getBranchHead(this.ctx.props.owner, this.ctx.props.repo, branch)),
    }));
    return head;
  }

  /**
   * Record a compare response's merge base in the pair-keyed immutable cache: the merge base of
   * two fixed commits never changes, so any compare that names one -- whatever read wanted the
   * compare -- makes later merge-base lookups of that pair free. `headSha` is the compare's head
   * commit when the caller knows it by sha; a compare made by ref otherwise names its own head
   * only as the last listed commit (absent when the compared range is empty or truncated by
   * paging, in which case nothing is recorded).
   */
  #recordCompareMergeBase(compare: GitHubCompareResponse, headSha?: string): void {
    const mergeBase = compare.merge_base_commit?.sha;
    const head = headSha ?? compare.commits?.at(-1)?.sha;
    if (mergeBase === undefined || head === undefined || !isCommitOid(head)) return;
    this.#storeCached(this.#cacheKey("merge-base", compare.base_commit.sha, head), mergeBase, this.#cacheGeneration());
  }

  /**
   * The merge base of two commits: answered from the pair-keyed cache when a previous compare
   * already named it, else by one metadata-only compare call -- page 2 of the paged form, since
   * GitHub puts the changed-files array (up to 300 entries, patches included) only on a
   * compare's first page, while every page carries the metadata this read wants.
   */
  async #getMergeBaseCached(baseSha: string, headSha: string): Promise<GitOid> {
    return await this.#cachedRead(this.#cacheKey("merge-base", baseSha, headSha), IMMUTABLE_CACHE_TTL_MS, async () =>
      mergeBaseOfCompare(await this.#withApi(api =>
        api.compareBranches(this.ctx.props.owner, this.ctx.props.repo, baseSha, headSha,
          { perPage: 1, page: 2 }))));
  }

  /**
   * `#getMergeBaseCached`, degrading a failure (or a sha that is not a full commit id, e.g. a
   * provisional pull request's empty one) to undefined with a warning: the diff read this
   * decorates works without a merge base -- for instance a head commit from a deleted fork that
   * GitHub can no longer compare -- so it must not fail outright.
   */
  async #mergeBaseOrWarn(baseSha: string, headSha: string): Promise<GitOid | undefined> {
    if (!isCommitOid(baseSha) || !isCommitOid(headSha)) return undefined;
    try {
      return await this.#getMergeBaseCached(baseSha, headSha);
    } catch (error) {
      logger.warn("failed to determine a pull request's merge base", {
        event: "pull.request.merge.base.failed", error,
      });
      return undefined;
    }
  }

  /** Whether GitHub knows this commit (the anchor test for pending-chain walks). */
  async #isCommitOnGitHub(oid: GitOid): Promise<boolean> {
    try {
      await this.#getRemoteCommitDetails(oid);
      return true;
    } catch (error) {
      // GitHub answers an unknown branch/tag name with 404 but an unknown full commit id with
      // 422 ("No commit found for SHA: ..."), and this probe is always a full id.
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 422)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Walk a simulated branch head down to its **anchor** -- the first commit GitHub already knows
   * -- reading the not-yet-pushed commits from the workspace git cache (which serves this
   * gatekeeper's queued-push closure, pulling objects through on demand). Returns the pending
   * first-parent chain newest-first (what simulated listings show), its anchor, and `pending`:
   * every commit reachable from `head` that GitHub lacks, a local merge's side branches included.
   * A chain that leaves the cache or bottoms out with no GitHub-known ancestor throws, as does
   * exceeding the cap, and callers degrade.
   *
   * Every pending id is recorded in `#servedSimulatedCommitIds`, so sessions withhold it from
   * advertising: listed summaries name their parents, and a side parent advertised as
   * remote-known would be left out of the push's pack, which GitHub then rejects.
   *
   * `realHead` is the branch's remote head, the one ancestor known without a probe. It is the
   * only base the pushes `#simulateBranchHead` consumes start from: every other expectation in
   * that chain is a pending newSha, and a push stranded by a rejection is never consumed, so its
   * never-received expectation must not pass as GitHub's.
   */
  async #collectPendingChain(
    gitCache: RpcStub<GitCache>, head: GitOid, realHead: string | null,
  ): Promise<{
    commits: { summary: GitHubCommitSummary; tree: GitOid }[];
    anchor: GitOid;
    pending: GitOid[];
  }> {
    const commits: { summary: GitHubCommitSummary; tree: GitOid }[] = [];
    const pending: GitOid[] = [];
    const seen = new Set<GitOid>();
    let anchor: GitOid | undefined;
    // Depth-first with first parents on top: the walk descends the first-parent chain until the
    // anchor, then drains the side parents stacked along the way.
    const stack = [head];
    for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
      if (seen.has(current)) continue;
      seen.add(current);
      if (current === realHead || await this.#isCommitOnGitHub(current)) {
        anchor ??= current;
        continue;
      }
      if (pending.length === MAX_PENDING_CHAIN_COMMITS) {
        throw new Error(`More than ${MAX_PENDING_CHAIN_COMMITS} commits are queued for push.`);
      }
      const payload = await gitObjectBytes(await gitCache.get(current), "commit");
      if (payload === null) {
        throw new Error(`Commit ${current} is not available from the workspace git cache.`);
      }
      const parsed = parseGitCommitPayload(payload, current);
      this.#servedSimulatedCommitIds.add(current);
      pending.push(current);
      if (anchor === undefined) {
        if (parsed.parents.length === 0) {
          throw new Error(`Commit ${current} has no ancestor known to GitHub.`);
        }
        commits.push({
          summary: commitDetailsFromGitObject(
            current, payload, canonicalRepoUrl(this.ctx.props.owner, this.ctx.props.repo)),
          tree: parsed.tree,
        });
      }
      stack.push(...parsed.parents.toReversed());
    }
    return { commits, anchor: anchor!, pending };
  }

  /** The tree oid of a commit, from cached bytes when available, else GitHub's commit API. */
  async #treeOidOfCommit(gitCache: RpcStub<GitCache>, sha: GitOid): Promise<GitOid> {
    const payload = await gitObjectBytes(await gitCache.get(sha), "commit");
    if (payload !== null) return parseGitCommitPayload(payload, sha).tree;
    return await this.#cachedRead(this.#cacheKey("commit-tree", sha), ENTITY_CACHE_TTL_MS, async () => {
      const result = await this.#withApi(api =>
        api.getCommitConditional(this.ctx.props.owner, this.ctx.props.repo, sha));
      const tree = result.status === 200 ? result.data.commit.tree?.sha : undefined;
      if (tree === undefined) {
        throw new Error(`Could not resolve the tree of commit ${sha}.`);
      }
      return tree;
    });
  }

  /**
   * Object source for the simulated-diff tree walk: the workspace git cache first (the pending
   * side always resolves there -- the queued-push closure pulls through on demand), falling back
   * to GitHub's git-data API for on-remote objects the cache does not hold.
   */
  #treeDiffSource(gitCache: RpcStub<GitCache>): TreeDiffSource {
    const { owner, repo } = this.ctx.props;
    return {
      getTree: async oid => {
        const payload = await gitObjectBytes(await gitCache.get(oid), "tree");
        if (payload !== null) return parseGitTreePayload(payload, oid);
        const remote = await this.#withApi(api => api.getGitTree(owner, repo, oid));
        if (remote === null || remote.truncated) return null;
        return remote.tree.map(entry => ({ mode: entry.mode, name: entry.path, oid: entry.sha }));
      },
      getBlob: async oid => {
        const cached = bufferedGitObject(await gitCache.get(oid), "blob");
        // A streamed blob is over MAX_DIFF_BLOB_BYTES, so the diff would omit it anyway.
        if (cached !== null) return cached === "streamed" ? "unavailable" : cached;
        const remote = await this.#withApi(api =>
          api.getGitBlob(owner, repo, oid, MAX_DIFF_BLOB_BYTES));
        return remote === null || remote === "oversized" ? "unavailable" : remote;
      },
    };
  }

  /**
   * The simulated `base...head` comparison for a pull request whose head branch has queued
   * pushes, computed as if those pushes had already landed: the head is the simulated branch
   * head, the commit list splices GitHub's `compare(base...anchor)` with the pending chain, and
   * the file diff is a local tree diff from the merge base to the simulated head (GitHub cannot
   * compute it -- the pending commits are not on the remote). Returns null when no overlay
   * applies (no cache, no queued pushes, or the remote has invalidated their expectations), so
   * callers fall through to the ordinary remote reads.
   *
   * Results are cached per (base, simulated head); every write action bumps the cache
   * generation, so a queued/applied/rejected push invalidates them.
   *
   * Known gap: a queued push to the *base* branch is not overlaid here -- the comparison uses
   * the base branch's remote state (the merge base against a not-yet-pushed base commit is
   * unknowable to GitHub).
   */
  async #simulatedPullComparison(
    gitCache: RpcStub<GitCache> | undefined,
    baseRef: string,
    headBranch: string,
  ): Promise<SimulatedPullComparison | null> {
    if (gitCache === undefined) return null;
    if (this.#pendingPushActions(headBranch).length === 0) return null;
    const realHead = await this.#getBranchHeadCached(headBranch);
    const simulatedHead = this.#simulateBranchHead(headBranch, realHead);
    if (simulatedHead === null || simulatedHead === realHead) return null;

    // "-v2": `pendingCommitIds` gained merges' side parents, which a hit withholds from advertising.
    const cacheKey = this.#cacheKey("pull-simulated-v2", stableKey(baseRef), simulatedHead);
    const cached = this.#loadCached<SimulatedPullComparison>(cacheKey, ENTITY_CACHE_TTL_MS);
    if (cached !== undefined) {
      // The served-id set is in-memory; re-record the cached result's pending ids so this
      // instance's advertising filter covers them too.
      for (const id of cached.pendingCommitIds) this.#servedSimulatedCommitIds.add(id);
      return cached;
    }

    const generation = this.#cacheGeneration();
    const chain = await this.#collectPendingChain(gitCache, simulatedHead, realHead);
    const compare = await this.#withApi(api =>
      api.compareBranches(this.ctx.props.owner, this.ctx.props.repo, baseRef, chain.anchor));
    this.#recordCompareMergeBase(compare, chain.anchor);
    // Malformed (merge-base-less) responses throw here, degrading via
    // #simulatedPullComparisonOrWarn: the tree diff below would be wrong against any other base.
    const mergeBase = mergeBaseOfCompare(compare);

    const newTree = chain.commits.length > 0
      ? chain.commits[0].tree
      : await this.#treeOidOfCommit(gitCache, simulatedHead);
    const files = await diffGitTrees(
      this.#treeDiffSource(gitCache), await this.#treeOidOfCommit(gitCache, mergeBase), newTree);

    const result: SimulatedPullComparison = {
      // The pending chain descends from the anchor without touching the base branch, so the
      // diff's merge base is the compare's (base, anchor) one.
      revision: { baseSha: compare.base_commit.sha, headSha: simulatedHead, mergeBaseSha: mergeBase },
      files,
      additions: files.reduce((sum, file) => sum + file.additions, 0),
      deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      totalCommits: compare.total_commits + chain.commits.length,
      // Oldest-first, like GitHub's compare and PR commit listings.
      commitSummaries: [
        ...(compare.commits ?? []).map(normalizeCommitSummary),
        ...chain.commits.map(commit => commit.summary).toReversed(),
      ],
      pendingCommitIds: chain.pending,
    };
    this.#storeCached(cacheKey, result, generation);
    return result;
  }

  /**
   * `#simulatedPullComparison`, degrading a simulation failure (e.g. a chain commit no longer
   * pullable) to null with a warning, so read paths fall back to their remote reads rather than
   * failing outright.
   */
  async #simulatedPullComparisonOrWarn(
    gitCache: RpcStub<GitCache> | undefined,
    baseRef: string,
    headBranch: string,
  ): Promise<SimulatedPullComparison | null> {
    try {
      return await this.#simulatedPullComparison(gitCache, baseRef, headBranch);
    } catch (error) {
      logger.warn("failed to simulate a pull request comparison over queued pushes", {
        event: "pull.request.simulated.comparison.failed", error,
      });
      return null;
    }
  }

  /**
   * GitHub's live `base...head` compare for a provisional pull request with no queued-push
   * overlay, cached and normalized. A 404 -- either branch missing from the remote -- becomes an
   * agent-actionable error instead of a raw API failure. Callers key this under
   * `compare-provisional-v2`: the stored revision gained `mergeBaseSha`, and etag revalidation
   * can keep an old-shaped entry alive past the TTL.
   */
  async #compareForProvisionalPull(cacheKey: string, action: CreatePullRequestAction): Promise<{
    revision: GitHubPullRequestRevision;
    files: GitHubPullRequestDiffFile[];
    commits: GitHubCommitSummary[];
  }> {
    try {
      return await this.#loadCachedWithEtag(cacheKey, ENTITY_CACHE_TTL_MS, async etag => {
        const comparison = await this.#withApi(api =>
          api.compareBranchesConditional(
            this.ctx.props.owner,
            this.ctx.props.repo,
            action.options.base,
            action.options.head,
            { ifNoneMatch: etag },
          )
        );
        if (comparison.status === 304) {
          return comparison;
        }

        this.#recordCompareMergeBase(comparison.data);
        const revision = {
          baseSha: comparison.data.base_commit.sha,
          headSha: comparison.data.commits?.at(-1)?.sha ?? comparison.data.base_commit.sha,
          mergeBaseSha: comparison.data.merge_base_commit?.sha,
        };
        return {
          status: 200,
          headers: comparison.headers,
          data: {
            revision,
            files: (comparison.data.files ?? []).map(file => this.#normalizeDiffFile(file)),
            commits: (comparison.data.commits ?? []).map(normalizeCommitSummary),
          },
        };
      });
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 404) {
        throw new Error(
          `Cannot compare branches "${action.options.base}" and "${action.options.head}" for ` +
          `pull request ${action.provisionalId}: at least one of them does not exist on GitHub. ` +
          `Push the missing branch first.`, { cause: error });
      }
      throw error;
    }
  }

  /**
   * The head a branch reads at once its queued pushes are treated as applied (the kit's
   * `simulateBranchHead` over this branch's pending pushes). This is both the simulation read
   * (`listBranches`/`getCommit`) and what the queue path binds the *next* push's `expectedOldSha` to.
   */
  #simulateBranchHead(branch: string, realHead: string | null): string | null {
    return simulateBranchHead(realHead, this.#pendingPushActions(branch));
  }

  // Reads a commit queued for push (or already proven on this remote) from the workspace git
  // cache and synthesizes the details shape from its exact bytes; null if the cache's scoped
  // view doesn't serve it as a commit.
  async #tryReadCachedCommitDetails(
    gitCache: RpcStub<GitCache>, oid: string,
  ): Promise<GitHubCommitDetails | null> {
    const payload = await gitObjectBytes(await gitCache.get(oid), "commit");
    if (payload === null) return null;
    return commitDetailsFromGitObject(
      oid, payload, canonicalRepoUrl(this.ctx.props.owner, this.ctx.props.repo));
  }

  async listBranches(filter: GitHubBranchFilter | undefined, pageSize: number): Promise<Cursor<GitHubBranchSummary>> {
    const owner = this.ctx.props.owner;
    const repo = this.ctx.props.repo;

    // Simulation: a branch a queued push *creates* is injected (protected: false, like any new
    // branch) -- but only while the remote still lacks the name, checked against the live
    // branch here, mirroring how a head overlay stops applying once the remote invalidates its
    // expectation (and the same condition apply's zero-id CAS will enforce). If the branch has
    // appeared remotely in the interim, nothing is injected and the real row is listed (with
    // the ordinary head overlay), so reads never hide a branch that genuinely exists. The
    // name filter below only closes the race between this check and the page fetch.
    const injectedNames = new Set<string>();
    const injectedItems: GitHubBranchSummary[] = [];
    const creationsChecked = new Set<string>();
    for (const action of this.#pendingPushActions()) {
      if (action.expectedOldSha !== ZERO_OID || creationsChecked.has(action.branch)) continue;
      creationsChecked.add(action.branch);
      const realHead = await this.#withApi(api =>
        api.getBranchHead(this.ctx.props.owner, this.ctx.props.repo, action.branch));
      if (realHead !== null) continue;
      const head = this.#simulateBranchHead(action.branch, null);
      if (head === null) continue;
      injectedNames.add(action.branch);
      if (filter?.protected !== true) {
        // Served-simulated recording (not just isCommitPendingPush coverage): the page carrying
        // this row may be drained after the push is rejected, and the advertising callback must
        // still withhold a head that never reached the remote.
        this.#servedSimulatedCommitIds.add(head);
        injectedItems.push({ name: action.branch, headCommit: head, protected: false });
      }
    }

    return new StreamingCursor<GitHubBranchSummary>({
      fetchPage: async (page, perPage) => {
        const cacheKey = this.#cacheKey("list-branches", stableKey(filter ?? {}), `p${page}`);
        return await this.#loadCachedWithEtag<GitHubBranchSummary[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api => api.listBranchesConditional(owner, repo, {
            protected: filter?.protected,
            page,
            per_page: perPage,
          }, { ifNoneMatch: etag }));
          if (raw.status === 304) {
            return raw;
          }

          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.map(normalizeBranchSummary),
          };
        });
      },
      // A branch a queued push moves reads at the pushed head (see #simulateBranchHead). The
      // simulated head is recorded as served so the advertising callback withholds it even if
      // the push is rejected between this overlay and the page's advertisement.
      overlay: item => {
        if (injectedNames.has(item.name)) return null;
        const head = this.#simulateBranchHead(item.name, item.headCommit) ?? item.headCommit;
        if (head === item.headCommit) return item;
        this.#servedSimulatedCommitIds.add(head);
        return { ...item, headCommit: head };
      },
      comparator: () => 0,
      injectedItems,
      // Injected rows are snapshots from cursor-build time, but a queued creation can be
      // rejected (or superseded) before the page carrying its row is drained -- re-simulate from
      // the live queue at serve time, dropping the row when no queued creation remains, so a
      // rejected push's branch stops being listed. (The eager loop above already verified the
      // branch is absent remotely; a branch appearing mid-drain is the documented filter race.)
      revalidateInjected: item => {
        const head = this.#simulateBranchHead(item.name, null);
        if (head === null) return null;
        this.#servedSimulatedCommitIds.add(head);
        return head === item.headCommit ? item : { ...item, headCommit: head };
      },
      pageSize,
    });
  }

  async listTags(pageSize: number): Promise<Cursor<GitHubTagSummary>> {
    const owner = this.ctx.props.owner;
    const repo = this.ctx.props.repo;
    return new StreamingCursor<GitHubTagSummary>({
      fetchPage: async (page, perPage) => {
        const cacheKey = this.#cacheKey("list-tags", `p${page}`);
        return await this.#loadCachedWithEtag<GitHubTagSummary[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api => api.listTagsConditional(owner, repo, {
            page,
            per_page: perPage,
          }, { ifNoneMatch: etag }));
          if (raw.status === 304) {
            return raw;
          }

          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.map(normalizeTagSummary),
          };
        });
      },
      overlay: item => item,
      comparator: () => 0,
      injectedItems: [],
      pageSize,
    });
  }

  /**
   * Look up a commit for the session. `fromCache` reports whether the details were served from
   * the workspace git cache rather than from GitHub; the session must not advertise a
   * cache-served result -- either the commit was populated from this remote in the first place
   * (its provenance is already recorded, so advertising again is a no-op) or it is part of a
   * pending push (not on the remote yet, and an advertisement would outlive a rejection as a
   * permanently wrong pull-routing hint that also makes future push marking walks skip the
   * object as remote-known).
   */
  async getCommit(refOrDefault: string | undefined, gitCache?: RpcStub<GitCache>)
      : Promise<{ details: GitHubCommitDetails, fromCache: boolean }> {
    // An omitted ref means the default branch, resolved here rather than passed through to
    // GitHub so a queued push to the default branch still simulates.
    const ref = refOrDefault ?? (await this.#getRepoMetadata()).defaultBranch;
    // Simulation: a branch name with queued pushes resolves to its simulated head, read from the
    // workspace git cache (a queued commit reads exactly as it will once pushed).
    if (gitCache !== undefined && this.#pendingPushActions(ref).length > 0) {
      let realHead: string | null = null;
      try {
        realHead = (await this.#getRemoteCommitDetails(ref)).id;
      } catch (error) {
        if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
      }
      const simulated = this.#simulateBranchHead(ref, realHead);
      if (simulated !== null && simulated !== realHead) {
        const details = await this.#tryReadCachedCommitDetails(gitCache, simulated);
        if (details !== null) return { details, fromCache: true };
      }
      if (realHead === null) {
        throw new Error(`No commit found for ref "${ref}".`);
      }
      // The overlay was a no-op (e.g. the remote invalidated the queued push's expectation);
      // fall through to the real read.
    }

    try {
      return { details: await this.#getRemoteCommitDetails(ref), fromCache: false };
    } catch (error) {
      // A full commit id GitHub doesn't know yet may be queued for push; serve it from the
      // workspace git cache so the caller sees the world as if the push had landed. GitHub
      // reports an unknown full commit id as 422 ("No commit found for SHA: ..."), not 404 --
      // but accept both, since the guard already requires a full id.
      if (gitCache !== undefined && isCommitOid(ref) &&
          error instanceof GitHubApiError && (error.status === 404 || error.status === 422)) {
        const details = await this.#tryReadCachedCommitDetails(gitCache, ref);
        if (details !== null) return { details, fromCache: true };
      }
      throw error;
    }
  }

  async #getRemoteCommitDetails(ref: string): Promise<GitHubCommitDetails> {
    // Commits are immutable, but `ref` may be a branch or tag name, so the short TTL still applies.
    const cacheKey = this.#cacheKey("commit", stableKey(ref));
    return await this.#loadCachedWithEtag<GitHubCommitDetails>(cacheKey, ENTITY_CACHE_TTL_MS, async etag => {
      const result = await this.#withApi(api =>
        api.getCommitConditional(this.ctx.props.owner, this.ctx.props.repo, ref, { ifNoneMatch: etag })
      );
      if (result.status === 304) {
        return result;
      }

      return {
        status: 200,
        headers: result.headers,
        data: normalizeCommitDetails(result.data),
      };
    });
  }

  /**
   * Resolve a ref to a full commit id for the session, without `getCommit`'s full-commit REST
   * read (whose response carries the commit's whole diff). Same simulation semantics: a branch
   * with queued pushes resolves to its simulated head, and a queued-push commit id GitHub does
   * not know yet is confirmed from the workspace git cache -- both reported as `fromCache`,
   * which the session must not advertise (see `getCommit`).
   */
  async resolveRef(refOrDefault: string | undefined, gitCache?: RpcStub<GitCache>)
      : Promise<{ id: GitOid; fromCache: boolean }> {
    const ref = refOrDefault ?? (await this.#getRepoMetadata()).defaultBranch;
    if (gitCache !== undefined && this.#pendingPushActions(ref).length > 0) {
      const realHead = await this.#getBranchHeadCached(ref);
      const simulated = this.#simulateBranchHead(ref, realHead);
      if (simulated !== null && simulated !== realHead) {
        // Confirm the commit is actually served by the cache's scoped view (as getCommit does)
        // before answering with an id GitHub does not know.
        if ((await gitCache.stat(simulated))?.type === "commit") {
          return { id: simulated, fromCache: true };
        }
      }
      if (realHead === null) {
        throw new Error(`No commit found for ref "${ref}".`);
      }
      // The overlay was a no-op; fall through to the real read.
    }

    try {
      return { id: await this.#resolveRemoteRef(ref), fromCache: false };
    } catch (error) {
      // A full commit id GitHub doesn't know yet may be queued for push; confirm it from the
      // workspace git cache so the caller sees the world as if the push had landed. As in
      // getCommit, GitHub's unknown-full-commit-id answer is 422, not 404; accept both.
      if (gitCache !== undefined && isCommitOid(ref) &&
          error instanceof GitHubApiError && (error.status === 404 || error.status === 422)) {
        if ((await gitCache.stat(ref))?.type === "commit") return { id: ref, fromCache: true };
      }
      throw error;
    }
  }

  async #resolveRemoteRef(ref: string): Promise<GitOid> {
    // Like #getRemoteCommitDetails: the resolution of a branch or tag name is mutable, hence the
    // short TTL.
    const cacheKey = this.#cacheKey("resolve-ref", stableKey(ref));
    return await this.#loadCachedWithEtag<GitOid>(cacheKey, ENTITY_CACHE_TTL_MS, async etag => {
      const result = await this.#withApi(api =>
        api.getCommitShaConditional(this.ctx.props.owner, this.ctx.props.repo, ref, { ifNoneMatch: etag })
      );
      if (result.status === 304) {
        return result;
      }

      const sha = result.data.trim();
      if (!isCommitOid(sha)) {
        throw new Error(`GitHub returned an unexpected response for ref "${ref}".`);
      }
      return { status: 200, headers: result.headers, data: sha };
    });
  }

  async listCommits(
    filter: GitHubCommitFilter | undefined,
    pageSize: number,
    gitCache?: RpcStub<GitCache>,
  ): Promise<Cursor<GitHubCommitSummary>> {
    const owner = this.ctx.props.owner;
    const repo = this.ctx.props.repo;

    // A ref naming a branch with queued pushes enumerates from the simulated head: the pending
    // chain (locally filtered) is injected newest-first ahead of GitHub's listing, which starts
    // from the chain's anchor -- the first commit GitHub actually knows. Without this, a branch
    // a queued push creates 404s, and a moved one lists its stale history. An omitted ref means
    // the default branch (see GitHubCommitFilter.ref, matching GitHub's own default for the
    // listing endpoint), so it is resolved before the queued-push check -- otherwise a
    // parameterless listing after a queued default-branch push would show stale remote history
    // while getCommit()/resolveRef() already show the pending head. The metadata read is gated
    // on there being any queued push at all.
    let injected: GitHubCommitSummary[] = [];
    let startRef = filter?.ref;
    if (gitCache !== undefined && this.#pendingPushActions().length > 0) {
      const ref = filter?.ref ?? (await this.#getRepoMetadata()).defaultBranch;
      if (this.#pendingPushActions(ref).length > 0) {
        // From here on the listing names the resolved ref explicitly (simulation success
        // narrows it to the chain's anchor below): the pending check just consulted `ref`, and
        // a listing left to GitHub's live default could name a *different* branch than the one
        // simulated against if the default changed under the cached metadata -- disagreeing
        // with getCommit()/resolveRef(), which resolve from the same cache.
        startRef = ref;
        const realHead = await this.#getBranchHeadCached(ref);
        const simulatedHead = this.#simulateBranchHead(ref, realHead);
        if (simulatedHead !== null && simulatedHead !== realHead) {
          try {
            const chain = await this.#collectPendingChain(gitCache, simulatedHead, realHead);
            injected = await this.#filterPendingCommitsForListing(gitCache, chain, filter);
            startRef = chain.anchor;
          } catch (error) {
            logger.warn("failed to simulate a commit listing over queued pushes", {
              event: "commits.list.simulated.failed", error,
            });
            if (realHead === null) {
              throw new Error(
                `Branch "${ref}" does not exist on GitHub yet and the commits queued to ` +
                `create it could not be read. Retry, or list commits from an existing ref.`,
                { cause: error });
            }
          }
        }
      }
    }

    return new StreamingCursor<GitHubCommitSummary>({
      fetchPage: async (page, perPage) => {
        const cacheKey = this.#cacheKey("list-commits", stableKey({ ...filter, ref: startRef }), `p${page}`);
        return await this.#loadCachedWithEtag<GitHubCommitSummary[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api => api.listCommitsConditional(owner, repo, {
            sha: startRef,
            path: filter?.path,
            author: filter?.author,
            since: filter?.since?.toISOString(),
            until: filter?.until?.toISOString(),
            page,
            per_page: perPage,
          }, { ifNoneMatch: etag }));
          if (raw.status === 304) {
            return raw;
          }

          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.map(normalizeCommitSummary),
          };
        });
      },
      overlay: item => item,
      // Injected pending commits are newer than everything the remote lists (newest-first).
      comparator: () => -1,
      injectedItems: injected,
      pageSize,
    });
  }

  /**
   * Apply a commit listing's filters to a pending chain locally, the way GitHub would have:
   * author matches the commit identity's name or email, since/until compare the committer date,
   * and path membership is decided by a tree diff against the commit's first parent.
   */
  async #filterPendingCommitsForListing(
    gitCache: RpcStub<GitCache>,
    chain: { commits: { summary: GitHubCommitSummary; tree: GitOid }[]; anchor: GitOid },
    filter: GitHubCommitFilter | undefined,
  ): Promise<GitHubCommitSummary[]> {
    const results: GitHubCommitSummary[] = [];
    const path = filter?.path === undefined ? undefined : stripTrailingSlashes(filter.path);
    for (let index = 0; index < chain.commits.length; index++) {
      const { summary, tree } = chain.commits[index];
      if (filter?.author !== undefined &&
          summary.author.email !== filter.author && summary.author.name !== filter.author) {
        continue;
      }
      const date = summary.committer.date ?? summary.author.date;
      if (filter?.since !== undefined && (date === undefined || date < filter.since)) continue;
      if (filter?.until !== undefined && (date === undefined || date > filter.until)) continue;
      if (path !== undefined) {
        const parentTree = index + 1 < chain.commits.length
          ? chain.commits[index + 1].tree
          : await this.#treeOidOfCommit(gitCache, chain.anchor);
        const changed =
          await changedPathsBetweenTrees(this.#treeDiffSource(gitCache), parentTree, tree);
        if (!changed.some(candidate => candidate === path || candidate.startsWith(`${path}/`))) {
          continue;
        }
      }
      results.push(summary);
    }
    return results;
  }

  async pullCommits(
    logicalId: string,
    pageSize: number,
    gitCache?: RpcStub<GitCache>,
  ): Promise<Cursor<GitHubCommitSummary>> {
    const owner = this.ctx.props.owner;
    const repo = this.ctx.props.repo;
    if (logicalId.startsWith("~") && !this.#resolveProvisionalId(logicalId)) {
      const action = this.#findCreateAction(logicalId, "pull") as CreatePullRequestAction | undefined;
      if (!action) {
        throw new Error(`Provisional pull request ${logicalId} is no longer available.`);
      }

      // The pull request doesn't exist on GitHub yet; simulate its commit list. When the head
      // branch has queued pushes, the spliced simulation is the truth (GitHub's compare would
      // 404 on a branch the queued push creates, or miss the pushed commits); otherwise the
      // branch comparison is, the same source #getDiff uses for provisional pull requests.
      const simulated = await this.#simulatedPullComparisonOrWarn(
        gitCache, action.options.base, action.options.head);
      if (simulated !== null) {
        return new ArrayCursor(simulated.commitSummaries, pageSize);
      }

      const cached = await this.#compareForProvisionalPull(
        this.#cacheKey("compare-provisional-v2", logicalId), action);
      return new ArrayCursor(cached.commits, pageSize);
    }

    const realId = logicalId.startsWith("~") ? this.#resolveProvisionalId(logicalId)! : logicalId;
    // An existing pull request whose head branch has queued pushes: list the simulated
    // comparison instead of the remote pages (a force push may even have replaced the listed
    // history, so splicing pages with the pending chain would misreport it).
    if (gitCache !== undefined && this.#pendingPushActions().length > 0) {
      const details = await this.#getRemotePullRequestDetails(realId);
      if (isOwnHead(details) && this.#pendingPushActions(details.head.ref).length > 0) {
        const simulated = await this.#simulatedPullComparisonOrWarn(
          gitCache, details.base.ref, details.head.ref);
        if (simulated !== null) {
          return new ArrayCursor(simulated.commitSummaries, pageSize);
        }
      }
    }
    return new StreamingCursor<GitHubCommitSummary>({
      fetchPage: async (page, perPage) => {
        const cacheKey = this.#cacheKey("pull-commits", realId, `p${page}`);
        return await this.#loadCachedWithEtag<GitHubCommitSummary[]>(cacheKey, LIST_CACHE_TTL_MS, async etag => {
          const raw = await this.#withApi(api =>
            api.listPullRequestCommitsConditional(owner, repo, Number(realId), page, perPage, { ifNoneMatch: etag })
          );
          if (raw.status === 304) {
            return raw;
          }

          return {
            status: 200,
            headers: raw.headers,
            data: raw.data.map(normalizeCommitSummary),
          };
        });
      },
      overlay: item => item,
      comparator: () => 0,
      injectedItems: [],
      pageSize,
    });
  }

  // -- CI ---------------------------------------------------------------------------------------
  //
  // Status reads are never cached: CI moves on its own, and a poll must see it move. Finished job
  // logs are (#ciLogs), revalidated against GitHub before each use. A pull request binding sees
  // CI only on the pull request's own commits (#assertPullCommitOf).

  /** Finished job logs, so following up on one (another page, a search) does not refetch it. */
  readonly #ciLogs = new CiLogCache(this.ctx.storage.kv);
  /** When this gatekeeper's pushes made each commit a head: the absence policy's best source. */
  readonly #appliedPushes = new AppliedPushLog(this.ctx.storage.kv);

  /**
   * A GitHub read that only refines a verdict already in hand: a refusal, timeout or lost
   * connection yields `fallback` and a warning (`event`) rather than failing the read. Only an
   * expired connection, which withAccountApi() wraps around the marked error, still fails it: the
   * owner has to reconnect.
   */
  async #bestEffort<T>(read: (api: GitHubApi) => Promise<T>, fallback: T, event: string): Promise<T> {
    try {
      return await this.#withApi(read);
    } catch (error) {
      if (isConnectionExpired(error)) throw error;
      logger.warn("a best-effort CI read failed", { event, error });
      return fallback;
    }
  }

  /**
   * When `sha` became a head, for the absence policy: this gatekeeper's record of pushing it, else
   * GitHub's record of an update (push, force push, creation) that left `branch` at it, else its
   * committer date. GitHub's record is asked for only once the committer date is out of the window,
   * since an update cannot predate its commit and so could only move the time later; it is best-effort.
   */
  async #becameHeadAt(
    sha: GitOid, branch: string | undefined, committedAt: number | undefined, now: number,
  ): Promise<number | undefined> {
    const applied = this.#appliedPushes.get(sha);
    if (applied !== undefined) return applied;
    if (branch === undefined || withinCiStartWindow(committedAt, now)) return committedAt;
    const updates = await this.#bestEffort(api =>
      api.listBranchActivity(this.ctx.props.owner, this.ctx.props.repo, branch), [], "ci.pushes.read.failed");
    const update = updates.find(entry => entry.after === sha);
    return update === undefined ? committedAt : Date.parse(update.timestamp);
  }

  /**
   * Whether a GitHub Actions run of `sha` created under PENDING_RUN_WINDOW_MS ago waits on its
   * concurrency group. Such a run has no check runs until it starts, so the rollup cannot show
   * it. Best-effort.
   */
  async #hasPendingRun(sha: GitOid, now: number): Promise<boolean> {
    const [run] = await this.#bestEffort(api => api.listWorkflowRuns(this.ctx.props.owner, this.ctx.props.repo,
      { head_sha: sha, status: "pending", page: 1, per_page: 1 }), [], "ci.pending_runs.read.failed");
    return run !== undefined && now - Date.parse(run.created_at) < PENDING_RUN_WINDOW_MS;
  }

  /**
   * A commit's status check rollup through GraphQL: its entries (paged, at most
   * MAX_CHECK_ENTRIES), GitHub's counts by state over all of them, and from the first page what the
   * absence policy needs. `pullNumber` asks each entry whether that pull request requires it.
   * Undefined when GitHub does not have the commit.
   */
  async #fetchRollup(sha: GitOid, pullNumber: number | undefined): Promise<{
    state: GitHubCommitChecks["state"];
    entries: RollupEntry[];
    /** GitHub's counts over every entry; undefined when it gave none, and `entries` must be tallied. */
    counts: Partial<Record<GitHubCheckState, number>> | undefined;
    /** Whether entries were left out: past MAX_CHECK_ENTRIES, or ones GitHub returned as null. */
    truncated: boolean;
    committedAt: number | undefined;
    ciExpected: boolean;
  } | undefined> {
    const { owner, repo } = this.ctx.props;
    const entries: RollupEntry[] = [];
    let first: {
      state: GitHubCommitChecks["state"];
      counts: Partial<Record<GitHubCheckState, number>> | undefined;
      committedAt: number | undefined;
      ciExpected: boolean;
    } | undefined;
    let after: string | null = null;
    let dropped = false;
    for (;;) {
      const result: GitHubGraphqlResult<GqlRollupData> = await this.#readApi(api =>
        api.queryRepository<GqlRollupData>(owner, repo, ROLLUP_QUERY, {
          oid: sha, workflows: `${sha}:.github/workflows`, after, first: first === undefined,
          withPull: pullNumber !== undefined, pull: pullNumber ?? null,
        }));
      if (result.errors.length > 0) {
        logger.warn("GitHub answered a CI query with partial data", {
          event: "ci.graphql.partial", graphqlErrorCount: result.errors.length,
        });
      }
      const commit = result.data.repository?.object;
      // A field GitHub nulled with an error was not read, which is not absence: no commit, no CI,
      // or no more entries would each mislead. Only the side fields the absence policy reads (the
      // parent's rollup, the workflows tree) may fail without failing the read.
      const unread = result.errors.some(error => !error.path?.some(key => key === "parents" || key === "workflows"));
      if (unread && !commit?.statusCheckRollup?.contexts) {
        throw new Error("GitHub could not read this commit's CI just now; read again shortly.");
      }
      if (!commit?.committedDate) return undefined;
      const rollup = commit.statusCheckRollup ?? null;
      if (first === undefined) {
        const checkRuns = rollup?.contexts.checkRunCountsByState;
        const statuses = rollup?.contexts.statusContextCountsByState;
        const committedAt = Date.parse(commit.committedDate);
        first = {
          state: rollupStateOf(rollup?.state),
          counts: rollup === null ? {}
            : checkRuns && statuses ? countsFromRollup(checkRuns, statuses) : undefined,
          committedAt: Number.isNaN(committedAt) ? undefined : committedAt,
          ciExpected: hasWorkflowFiles(result.data.repository?.workflows?.entries) ||
            commit.parents?.nodes?.[0]?.statusCheckRollup != null,
        };
      }
      // GitHub's schema lets the list be null without an error: entries were left out, not absent.
      if (rollup !== null && !rollup.contexts.nodes) dropped = true;
      for (const node of rollup?.contexts.nodes ?? []) {
        if (node === null || entries.length >= MAX_CHECK_ENTRIES) dropped = true;
        else entries.push(rollupEntryOf(node));
      }
      const page = rollup?.contexts.pageInfo;
      if (!page?.hasNextPage || page.endCursor === null || entries.length >= MAX_CHECK_ENTRIES) {
        return {
          ...first,
          entries,
          truncated: dropped || page?.hasNextPage === true,
        };
      }
      after = page.endCursor;
    }
  }

  /**
   * CI on a commit (`ci`): the rollup and its phase, or for a commit nothing has reported on, the
   * absence policy's. `required` names the checks a pull request's base branch requires; those
   * that have not reported (`missingRequired`; none when entries were left out, since a required
   * one may be among them) keep the commit `expected`, as GitHub's own rollup does for a required
   * commit status, and a failure stays a failure. A verdict of `done` reads `active` while a run of
   * the commit waits on its concurrency group (`#hasPendingRun`); otherwise an `expected` commit
   * with nothing else unfinished is bounded by `awaitingRequiredPhase`. `branch` is a branch the commit is or was the
   * head of, whose push record GitHub may have; `openedAt`, when the pull request it heads was
   * opened, which starts CI without a push. Undefined when GitHub does not have the commit.
   */
  async #commitChecks(sha: GitOid, options: {
    branch?: string; pullNumber?: number; openedAt?: number; required?: Promise<string[]>;
  }): Promise<{ ci: Omit<GitHubCommitChecks, "checks"> & { checks: RollupEntry[] }; missingRequired: string[] } | undefined> {
    const rollup = await this.#fetchRollup(sha, options.pullNumber);
    if (rollup === undefined) return undefined;
    const now = Date.now();
    let since: Promise<number | undefined> | undefined;
    const becameHeadAt = () => since ??= this.#becameHeadAt(sha, options.branch, rollup.committedAt, now)
      .then(at => at === undefined ? options.openedAt : Math.max(at, options.openedAt ?? at));
    const phases = rollup.entries.map(entry => entry.phase);
    if (rollup.truncated) phases.push(...leftOutPhases(rollup.state, rollup.counts));
    let phase = rollupPhaseOf(phases);
    if (phase === undefined) {
      const pushQueued = this.isCommitPendingPush(sha);
      phase = absencePhaseOf({
        pushQueued,
        ciExpected: rollup.ciExpected,
        becameHeadAt: pushQueued || !rollup.ciExpected ? undefined : await becameHeadAt(),
        now,
      });
    }
    const reported = new Set(rollup.entries.map(entryName));
    const missingRequired = rollup.truncated ? [] : (await options.required ?? []).filter(name => !reported.has(name));
    const state = missingRequired.length > 0 && rollup.state !== "failure" ? "expected" : rollup.state;
    // Asked only of a verdict that would end polling, since it costs a request.
    if (phase === "done" && await this.#hasPendingRun(sha, now)) phase = "active";
    if (state === "expected" && phase === "done") phase = awaitingRequiredPhase(await becameHeadAt(), now);
    const counts = rollup.counts ?? countStates(rollup.entries.map(entry => entry.state));
    return { ci: { commitId: sha, state, phase, counts, checks: rollup.entries }, missingRequired };
  }

  /**
   * CI on the commit `ref` reads at, as `resolveRef` resolves it: a branch with queued pushes reads
   * at its simulated head. A commit GitHub does not have yet, which only a queued push will
   * deliver, has had nothing reported on it, and GitHub is not asked. `fromCache` as for
   * `resolveRef`: the session must not advertise such a commit.
   */
  async repoChecks(refOrDefault: string | undefined, gitCache: RpcStub<GitCache>)
      : Promise<{ checks: GitHubCommitChecks, fromCache: boolean }> {
    const ref = refOrDefault ?? (await this.#getRepoMetadata()).defaultBranch;
    const { id, fromCache } = await this.resolveRef(ref, gitCache);
    if (fromCache) return { checks: queuedCommitChecks(id), fromCache };
    const read = await this.#commitChecks(id,
      { branch: isCommitOid(ref) ? undefined : ref.replace(/^refs\/heads\//, "") });
    if (read === undefined) throw new Error(`Commit ${id} was not found in ${this.#repoFullName()}.`);
    return { checks: read.ci, fromCache };
  }

  /**
   * A pull request's details as CI reads see them (the head counting queued pushes), with its
   * number on GitHub once it has one. Revalidated on every read (a 304 is free): a push someone
   * else made must not leave CI reading the previous head as current.
   */
  async #pullForCi(logicalId: string, gitCache: RpcStub<GitCache>): Promise<GitHubPullRequestDetails> {
    return await this.#getPullRequestDetails(logicalId, gitCache, 0);
  }

  /**
   * Throws unless `sha` is one of the pull request's commits: its head (counting queued pushes), or
   * among the first MAX_PULL_COMMITS its commit listing shows (GitHub lists no more). `subject`
   * names what ran on `sha`, for the refusal; omitted, the refusal is about the commit itself.
   */
  async #assertPullCommitOf(
    logicalId: string, details: GitHubPullRequestDetails, sha: string, gitCache: RpcStub<GitCache>,
    subject?: string,
  ): Promise<void> {
    if (sha === details.head.sha) return;
    const cursor = await this.pullCommits(logicalId, REMOTE_PAGE_SIZE, gitCache);
    for (let seen = 0, page = await cursor.next(); page !== null && seen < MAX_PULL_COMMITS;
         seen += page.length, page = await cursor.next()) {
      if (page.slice(0, MAX_PULL_COMMITS - seen).some(commit => commit.id === sha)) return;
    }
    // A refused run's commit is never named: run ids are sequential, and a pull request binding
    // must not learn where other runs in the repository ran.
    throw new Error(`${subject === undefined ? `Commit ${sha} is not one of` : `${subject} did not run on one of`} ` +
      `pull request #${logicalId}'s commits: only its head and the first ${MAX_PULL_COMMITS} commits ` +
      `listCommits() lists are.`);
  }

  /** `#assertPullCommitOf`, for a session holding a check run's or workflow run's commit. */
  async assertPullCommit(logicalId: string, sha: string, gitCache: RpcStub<GitCache>, subject: string): Promise<void> {
    const details = await this.#pullForCi(logicalId, gitCache);
    await this.#assertPullCommitOf(logicalId, details, sha, gitCache, subject);
  }

  /**
   * The status checks `branch` requires before merging, from the rulesets that apply to it and its
   * classic protection, as far as this account can see them. Best-effort: a source GitHub does not
   * show (403, 404, or a renamed branch's redirect) counts as requiring nothing; a rate limit's 403
   * fails the read, since it would hide a required check.
   */
  async #requiredContexts(branch: string): Promise<string[]> {
    const { owner, repo } = this.ctx.props;
    return await this.#cachedRead(this.#cacheKey("required-checks", stableKey(branch)), ENTITY_CACHE_TTL_MS, async () => {
      const visible = async <T>(read: (api: GitHubApi) => Promise<T>): Promise<T | undefined> => {
        try {
          return await this.#withApi(read);
        } catch (error) {
          if (error instanceof GitHubApiError && [301, 403, 404].includes(error.status) && error.rateLimit === false) return undefined;
          throw error;
        }
      };
      const [rules, protection] = await Promise.all([
        visible(api => api.getBranchRules(owner, repo, branch)),
        visible(api => api.getBranchProtectionChecks(owner, repo, branch)),
      ]);
      const names = new Set<string>();
      for (const rule of rules ?? []) {
        if (rule.type !== "required_status_checks") continue;
        for (const check of rule.parameters?.required_status_checks ?? []) names.add(check.context);
      }
      for (const context of protection?.contexts ?? []) names.add(context);
      for (const check of protection?.checks ?? []) names.add(check.context);
      return [...names];
    });
  }

  /**
   * CI on one of a pull request's commits, by default its head (counting queued pushes), with what
   * the base branch requires. A commit GitHub does not have yet has had nothing reported on it.
   */
  async pullChecks(logicalId: string, commitId: string | undefined, gitCache: RpcStub<GitCache>)
      : Promise<GitHubPullRequestChecks> {
    if (commitId !== undefined && !isCommitOid(commitId)) {
      throw new Error(`getChecks() takes a full 40-character commit id; got ${JSON.stringify(commitId)}.`);
    }
    const details = await this.#pullForCi(logicalId, gitCache);
    const realId = logicalId.startsWith("~") ? this.#resolveProvisionalId(logicalId) : logicalId;
    const sha = commitId ?? details.head.sha;
    if (!isCommitOid(sha)) throw new Error(`Pull request #${logicalId} has no head commit yet.`);
    await this.#assertPullCommitOf(logicalId, details, sha, gitCache);
    // GitHub is asked even for a commit a queued push will deliver: the same commit may already be
    // there under another branch, with CI. One it does not have yet reads as queued.
    const branch = isOwnHead(details) ? details.head.ref : undefined;
    // Opening the pull request starts CI on the head it opened with, however old its push.
    const openedAt = sha === details.head.sha ? details.createdAt.getTime() : undefined;
    const pullNumber = realId === undefined ? undefined : Number(realId);
    const requiredRead = this.#requiredContexts(details.base.ref);
    const [read, required] = await Promise.all([
      this.#commitChecks(sha, { branch, pullNumber, openedAt, required: requiredRead }),
      requiredRead,
    ]);
    if (read === undefined) return { ...queuedCommitChecks(sha), checks: [], missingRequired: [] };
    const { ci, missingRequired } = read;
    const requiredNames = new Set(required);
    return {
      ...ci,
      checks: ci.checks.map(entry => {
        const { isRequired, ...rest } = entry;
        // A pull request not yet created on GitHub has no number to ask GitHub with; the base
        // branch's rules answer instead.
        const isRequiredHere = isRequired ?? requiredNames.has(entryName(entry));
        return { ...rest, required: isRequiredHere } as GitHubPullRequestChecks["checks"][number];
      }),
      missingRequired,
    };
  }

  /**
   * Opens a check run by its id, or by the id of the GitHub Actions job behind it (which Actions
   * job URLs carry), returning the check run's id and commit. Not an observation.
   */
  async openCheckRun(id: string): Promise<{ id: number; commitId: string }> {
    const { owner, repo } = this.ctx.props;
    const number = parseCiId(id, "check run");
    try {
      const run = await this.#withApi(api => api.getCheckRun(owner, repo, number));
      return { id: run.id, commitId: run.head_sha };
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
    }
    let job: GitHubWorkflowJobResponse;
    try {
      job = await this.#withApi(api => api.getWorkflowJob(owner, repo, number));
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
      throw new Error(`No check run or GitHub Actions job ${id} exists in ${this.#repoFullName()}.`, { cause: error });
    }
    const checkRunId = checkRunIdOfUrl(job.check_run_url);
    if (checkRunId === undefined) throw new Error(`GitHub Actions job ${id} has no check run.`);
    return { id: checkRunId, commitId: job.head_sha };
  }

  async checkRunDetails(checkRunId: number): Promise<GitHubCheckRunDetails> {
    const { owner, repo } = this.ctx.props;
    const run = await this.#withApi(api => api.getCheckRun(owner, repo, checkRunId));
    const [job, pending] = await Promise.all([
      run.app?.slug === ACTIONS_APP_SLUG
        ? this.#withApi(api => api.getWorkflowJob(owner, repo, actionsJobIdOf(run)))
        : undefined,
      // A waiting job is held by a deployment environment, which only GraphQL describes.
      run.status === "waiting"
        ? this.#readApi(api => api.graphql<{ node: { pendingDeploymentRequest?: GqlDeploymentRequest | null } | null }>(
          PENDING_DEPLOYMENT_QUERY, { id: run.node_id })).then(result => result.data.node?.pendingDeploymentRequest)
        : undefined,
    ]);
    return checkRunDetailsOf(run, job, pendingDeploymentOf(pending));
  }

  async checkRunAnnotations(checkRunId: number, pageSize: number): Promise<Cursor<GitHubAnnotation>> {
    const { owner, repo } = this.ctx.props;
    return new StreamingCursor<GitHubAnnotation, GitHubCheckAnnotationResponse>({
      fetchPage: (page, perPage) =>
        this.#withApi(api => api.listCheckRunAnnotations(owner, repo, checkRunId, page, perPage)),
      overlay: annotationOf,
      comparator: () => 0,
      injectedItems: [],
      pageSize,
    });
  }

  /**
   * One page of a GitHub Actions job's log, with the check run's name for the observation. The
   * check run is re-read first, uncached: its status says whether the log is final, and an
   * unfinished job's log is not read. A finished log is downloaded once and cached, but each read
   * first asks GitHub for the log again -- it answers with a short-lived download location, not
   * the log -- so a log GitHub has deleted stops being served. The download goes to GitHub's blob
   * storage, without the token.
   */
  async readCheckRunLog(checkRunId: number, options: GitHubLogOptions | undefined)
      : Promise<{ name: string; page: GitHubLogPage }> {
    validateCiLogOptions(options);
    const { owner, repo } = this.ctx.props;
    const run = await this.#withApi(api => api.getCheckRun(owner, repo, checkRunId));
    if (run.app?.slug !== ACTIONS_APP_SLUG) {
      // Static: nothing GitHub reported about the check run is shown before it is observed.
      throw new Error("This check run was not reported by GitHub Actions, so it has no log here; " +
        "getDetails() returns its output and detailsUrl.");
    }
    if (run.status !== "completed") return { name: run.name, page: pageCiLog(EMPTY_CI_LOG, options, false) };
    const jobId = actionsJobIdOf(run);
    const cache = this.#ciLogs;
    const cacheKey = String(jobId);
    const location = await this.#withApi(api => api.getWorkflowJobLogLocation(owner, repo, jobId));
    if (location === null) {
      // Static, like every refusal here: nothing GitHub reported about the run is shown before it is observed.
      throw new Error(cache.delete(cacheKey)
        ? "GitHub has deleted this job's log."
        : "GitHub has no log for this job: it has been deleted, or is not available yet.");
    }
    let log = cache.get(cacheKey);
    if (log === undefined) {
      try {
        log = await readCiLog(await this.#withApi(api => api.downloadJobLog(location)), normalizeGitHubLogLine);
      } catch (error) {
        if (!(error instanceof CiLogTooLargeError)) throw error;
        throw new Error("This job's log is too large to read here; open it on GitHub at getDetails().url.",
          { cause: error });
      }
      cache.put(cacheKey, log);
    }
    return { name: run.name, page: pageCiLog(log, options, true) };
  }

  async listWorkflowRuns(filter: GitHubWorkflowRunFilter | undefined, pageSize: number)
      : Promise<Cursor<GitHubWorkflowRunSummary>> {
    const { owner, repo } = this.ctx.props;
    if (filter?.commitId !== undefined && !isCommitOid(filter.commitId)) {
      throw new Error(`commitId must be a full 40-character commit id; got ${JSON.stringify(filter.commitId)}.`);
    }
    const status = workflowRunStatusFilter(filter?.state);
    return new StreamingCursor<GitHubWorkflowRunSummary, GitHubWorkflowRunResponse>({
      fetchPage: (page, perPage) => this.#withApi(api => api.listWorkflowRuns(owner, repo, {
        branch: filter?.branch, head_sha: filter?.commitId, event: filter?.event, status, page, per_page: perPage,
      })),
      // GitHub's status filter is broader than some states (a startup failure has none of its own).
      overlay: run => {
        const summary = workflowRunSummaryOf(run);
        return filter?.state === undefined || summary.state === filter.state ? summary : null;
      },
      comparator: () => 0,
      injectedItems: [],
      pageSize,
    });
  }

  /** The workflow runs of a pull request's head commit; none yet for one GitHub does not have. */
  async pullWorkflowRuns(logicalId: string, pageSize: number, gitCache: RpcStub<GitCache>)
      : Promise<Cursor<GitHubWorkflowRunSummary>> {
    const details = await this.#pullForCi(logicalId, gitCache);
    const sha = details.head.sha;
    if (!isCommitOid(sha)) return new ArrayCursor([], pageSize);
    return await this.listWorkflowRuns({ commitId: sha }, pageSize);
  }

  /** Opens a workflow run, returning its id and commit. Not an observation. */
  async openWorkflowRun(id: string): Promise<{ id: number; commitId: string }> {
    const number = parseCiId(id, "workflow run");
    try {
      const run = await this.#withApi(api =>
        api.getWorkflowRun(this.ctx.props.owner, this.ctx.props.repo, number));
      return { id: run.id, commitId: run.head_sha };
    } catch (error) {
      if (!(error instanceof GitHubApiError && error.status === 404)) throw error;
      throw new Error(`No workflow run ${id} exists in ${this.#repoFullName()}.`, { cause: error });
    }
  }

  async workflowRunDetails(runId: number): Promise<GitHubWorkflowRunDetails> {
    return workflowRunDetailsOf(await this.#withApi(api =>
      api.getWorkflowRun(this.ctx.props.owner, this.ctx.props.repo, runId)));
  }

  async workflowRunJobs(runId: number, attempt: number | undefined, pageSize: number)
      : Promise<Cursor<GitHubCheckRunSummary>> {
    const { owner, repo } = this.ctx.props;
    return new StreamingCursor<GitHubCheckRunSummary, GitHubWorkflowJobResponse>({
      fetchPage: (page, perPage) =>
        this.#withApi(api => api.listWorkflowRunJobs(owner, repo, runId, attempt, page, perPage)),
      overlay: jobSummaryOf,
      comparator: () => 0,
      injectedItems: [],
      pageSize,
    });
  }

  async prepareCreateIssue(options: GitHubCreateIssueOptions): Promise<CreateIssueAction> {
    return {
      type: "createIssue",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      provisionalId: this.#nextProvisionalResourceId(),
      options,
    };
  }

  async prepareCreatePullRequest(options: GitHubCreatePullRequestOptions): Promise<CreatePullRequestAction> {
    // Queue-time validation: both branches must exist -- on the remote, or as the not-yet-applied
    // outcome of queued pushes (`#simulateBranchHead` overlays those). Failing here surfaces a
    // typo'd or forgotten-to-push branch to the caller immediately, instead of queuing an action
    // GitHub will later refuse.
    for (const [role, branch] of [["head", options.head], ["base", options.base]] as const) {
      const realHead = await this.#getBranchHeadCached(branch);
      if (this.#simulateBranchHead(branch, realHead) === null) {
        throw new Error(role === "head"
          ? `Cannot create a pull request from branch "${branch}": the branch does not exist in ` +
            `${this.#repoFullName()}. Push your commits to the branch first (see push()), then ` +
            `create the pull request.`
          : `Cannot create a pull request into branch "${branch}": the base branch does not ` +
            `exist in ${this.#repoFullName()}.`);
      }
    }
    return {
      type: "createPullRequest",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      provisionalId: this.#nextProvisionalResourceId(),
      options,
    };
  }

  async prepareSetTitle(targetKind: EntityKind, targetId: string, title: string): Promise<SetTitleAction> {
    const details = targetKind === "issue" ? await this.#getIssueDetails(targetId) : await this.#getPullRequestDetails(targetId);
    return {
      type: "setTitle",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      targetKind,
      targetId,
      title,
      previousTitle: details.title,
    };
  }

  async prepareSetBody(targetKind: EntityKind, targetId: string, bodyMarkdown: string): Promise<SetBodyAction> {
    const details = targetKind === "issue" ? await this.#getIssueDetails(targetId) : await this.#getPullRequestDetails(targetId);
    return {
      type: "setBody",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      targetKind,
      targetId,
      bodyMarkdown,
      previousBodyMarkdown: details.bodyMarkdown,
    };
  }

  async prepareSetProjectField(targetKind: EntityKind, targetId: string, itemId: string,
    fieldId: string, value: GitHubProjectFieldInput | null, queue: RpcStub<ApprovalQueue>): Promise<SetProjectFieldAction> {
    const number = this.#planningNumber(targetKind, targetId);
    if (number === undefined) throw new Error("This issue or pull request has no project items yet.");
    const snapshot = await this.#readApi(api => issueProjectValues(api, number, targetKind, itemId));
    await this.authorizeProjectObservation(queue, [snapshot.projectId], {
      title: `Read project field for #${targetId}`, description: "Read the project field and its previous value before staging a change.",
    });
    const field = await this.#readApi(api => issueProjectField(api, snapshot.projectId, fieldId));
    const input = validateProjectInput(field, value);
    let previousValue = projectInput(snapshot.values.find(value => value.field?.id === fieldId)?.value);
    for (const pending of this.#pendingActionsForEntity(targetKind, targetId)) {
      if (pending.type === "setProjectField" && pending.itemId === itemId && pending.field.id === fieldId && pending.projectId === snapshot.projectId) {
        previousValue = pending.value;
      }
    }
    return { type: "setProjectField", approvalId: this.#nextActionId(), submittedAt: Date.now(),
      owner: this.ctx.props.owner, repo: this.ctx.props.repo, targetKind, targetId,
      projectId: snapshot.projectId, itemId, field, value: input, previousValue };
  }

  async prepareSetMilestone(targetKind: EntityKind, targetId: string, number: number | null): Promise<SetMilestoneAction> {
    if (number !== null && (!Number.isSafeInteger(number) || number < 1)) throw new Error("Milestone number must be a positive integer.");
    const details = targetKind === "issue" ? await this.#getIssueDetails(targetId) : await this.#getPullRequestDetails(targetId);
    const milestone = number === null ? null : await this.getMilestone(number);
    return { type: "setMilestone", approvalId: this.#nextActionId(), submittedAt: Date.now(),
      owner: this.ctx.props.owner, repo: this.ctx.props.repo, targetKind, targetId,
      milestone, previousMilestone: details.milestone?.number ?? null };
  }

  async prepareSetAssignees(targetKind: EntityKind, targetId: string, logins: string[]): Promise<SetAssigneesAction> {
    if (logins.some(login => !/^[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?$/.test(login))) {
      throw new Error("Assignees must be GitHub logins, without @ prefixes or whitespace.");
    }
    const assignees = [...new Map(logins.map(login => [login.toLowerCase(), login])).values()];
    if (assignees.length > 10) throw new Error("At most 10 assignees can be assigned.");
    const details = targetKind === "issue" ? await this.#getIssueDetails(targetId) : await this.#getPullRequestDetails(targetId);
    for (const login of assignees) await this.#readApi(api => api.checkAssignee(this.ctx.props.owner, this.ctx.props.repo, login));
    return { type: "setAssignees", approvalId: this.#nextActionId(), submittedAt: Date.now(),
      owner: this.ctx.props.owner, repo: this.ctx.props.repo, targetKind, targetId,
      assignees, previousAssignees: details.assignees.map(actor => actor.login) };
  }

  async prepareAddLabels(targetKind: EntityKind, targetId: string, labels: string[]): Promise<AddLabelsAction> {
    const details = targetKind === "issue" ? await this.#getIssueDetails(targetId) : await this.#getPullRequestDetails(targetId);
    return {
      type: "addLabels",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      targetKind,
      targetId,
      labels,
      previousLabels: details.labels.map(label => label.name),
    };
  }

  async prepareRemoveLabels(targetKind: EntityKind, targetId: string, labels: string[]): Promise<RemoveLabelsAction> {
    const details = targetKind === "issue" ? await this.#getIssueDetails(targetId) : await this.#getPullRequestDetails(targetId);
    return {
      type: "removeLabels",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      targetKind,
      targetId,
      labels,
      previousLabels: details.labels.map(label => label.name),
    };
  }

  async prepareChangeState(
    targetKind: EntityKind,
    targetId: string,
    state: GitHubIssueState,
    reason?: "completed" | "notPlanned",
  ): Promise<ChangeStateAction> {
    const current = await this.#getCurrentStateInfo(targetKind, targetId);
    return {
      type: "changeState",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      targetKind,
      targetId,
      state,
      reason,
      previousState: current.state,
      previousReason: current.reason,
    };
  }

  async preparePostComment(targetKind: EntityKind, targetId: string, bodyMarkdown: string): Promise<PostCommentAction> {
    return {
      type: "postComment",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      targetKind,
      targetId,
      bodyMarkdown,
      provisionalCommentId: this.#nextProvisionalCommentId("comment"),
    };
  }

  async preparePostReview(pullId: string, review: GitHubPullRequestReviewDraft): Promise<PostReviewAction> {
    return {
      type: "postReview",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      pullId,
      provisionalReviewId: this.#nextProvisionalCommentId("review"),
      review: {
        ...review,
        diffComments: review.diffComments?.map(comment => ({
          ...comment,
          provisionalCommentId: this.#nextProvisionalCommentId("diff"),
        })),
      },
    };
  }

  async prepareReplyToDiffComment(pullId: string, commentId: string, bodyMarkdown: string): Promise<ReplyToDiffCommentAction> {
    return {
      type: "replyToDiffComment",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      pullId,
      commentId,
      bodyMarkdown,
      provisionalCommentId: this.#nextProvisionalCommentId("reply"),
    };
  }

  /**
   * Binds the head the merge is approved against: without it, commits pushed between approval
   * and apply -- a fork contributor's, or the agent's own through another approved push -- would
   * merge unreviewed. A same-repo head reads at its simulated head (queued pushes treated as
   * applied, from the queue records rather than the git cache, so a merge queued behind the
   * agent's own push binds that push's commit); a fork's head reads as GitHub reports it; a
   * provisional pull request's at its head branch's simulated head.
   */
  async prepareMergePullRequest(pullId: string, options?: GitHubPullRequestMergeOptions): Promise<MergePullRequestAction> {
    const realId = pullId.startsWith("~") ? this.#resolveProvisionalId(pullId) : pullId;
    let headBranch: string | null;
    let headSha: string | null;
    if (realId === undefined) {
      const create = this.#findCreateAction(pullId, "pull") as CreatePullRequestAction | undefined;
      if (!create) throw new Error(`Provisional pull request ${pullId} is no longer available.`);
      headBranch = create.options.head;
      headSha = this.#simulateBranchHead(headBranch, await this.#getBranchHeadCached(headBranch));
    } else {
      const pull = await this.#getRemotePullRequestDetails(realId);
      headBranch = isOwnHead(pull) ? pull.head.ref : null;
      headSha = headBranch === null ? pull.head.sha : this.#simulateBranchHead(headBranch, pull.head.sha);
    }
    const label = pullId.startsWith("~") ? pullId : `#${pullId}`;
    if (!headSha) {
      throw new Error(
        `Pull request ${label}'s head could not be determined (its head branch does not exist), ` +
        `so the merge cannot be bound to a reviewed state.`);
    }
    if (options?.expectedHeadSha !== undefined && options.expectedHeadSha !== headSha) {
      throw new Error(
        `Cannot merge pull request ${label}: its head is ${headSha}, not the expected ` +
        `${options.expectedHeadSha}. Re-read it and review the new commits before merging.`);
    }
    return {
      type: "mergePullRequest",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      pullId,
      options,
      expectedHeadSha: headSha,
      headBranch,
    };
  }

  /**
   * Prepare a push action, binding the expected remote ref state at queue time: reads the
   * branch's current head and overlays this repo's earlier queued pushes (see
   * `#simulateBranchHead` -- stacked pushes bind each `expectedOldSha` to the previous push's
   * `newSha`, so approving them in order applies cleanly). Returns null when the (simulated)
   * branch is already at `commitId`: the desired end state already holds and there is no side
   * effect to queue.
   *
   * A non-force push must be a fast-forward: `expectedOldSha` must be an ancestor of `commitId`,
   * checked here -- before anything is queued -- by walking the workspace-cached commit chain
   * (`GitCache.isAncestor()`; the chain from an agent-authored commit down to a pulled base is
   * locally cached by construction). Branch creation is exempt (there is no old head to
   * fast-forward from; the zero-id compare-and-swap at apply protects against a branch appearing
   * in the interim), and `force` skips only this policy check -- it does not loosen the old-sha
   * match at apply.
   *
   * It also records whether the branch is the default or a protected branch, which keeps the push
   * from auto-approving (see `autoApprovalOf`).
   */
  async preparePush(branch: string, commitId: string, force: boolean,
                    gitCache: RpcStub<GitCache>): Promise<PushAction | null> {
    const { owner, repo } = this.ctx.props;
    const [realHead, gatedBranch] = await Promise.all([
      this.#withApi(api => api.getBranchHead(owner, repo, branch)),
      this.#isGatedBranch(branch).then(gated => gated ?? true),
    ]);
    const expectedOldSha = this.#simulateBranchHead(branch, realHead) ?? ZERO_OID;
    if (expectedOldSha === commitId) return null;
    if (!force && expectedOldSha !== ZERO_OID &&
        !(await gitCache.isAncestor(expectedOldSha, commitId))) {
      throw new Error(
        `Cannot push to branch "${branch}": its current head ${expectedOldSha} is not an ` +
        `ancestor of ${commitId}, so this push is not a fast-forward -- the branch has moved ` +
        `past the head this work was based on. Pull the branch's new head and rebase onto it, ` +
        `or pass force: true to overwrite the branch.`);
    }
    return {
      type: "push",
      approvalId: this.#nextActionId(),
      submittedAt: Date.now(),
      owner: this.ctx.props.owner,
      repo: this.ctx.props.repo,
      branch,
      expectedOldSha,
      newSha: commitId,
      force,
      gatedBranch,
    };
  }

  /**
   * Whether a push to `branch` must wait for a person: it is the repository's default branch,
   * GitHub reports it protected, or a ruleset applies to it (which covers a branch the push would
   * create). Rules a ruleset applies to the whole repository, such as `repository_delete`, do not
   * protect a branch, as GitHub's own `protected` flag agrees. All three are read live. GitHub
   * refusing this account the protection or the rulesets counts as neither protecting the branch;
   * any other failed read, a rate limit included, answers undefined, which callers treat as
   * gated. A push into an empty repository is gated too, since GitHub makes the first branch the
   * default. A classic protection rule's pattern is shown only to admins, so a branch the push
   * would create is not matched against those.
   */
  async #isGatedBranch(branch: string): Promise<boolean | undefined> {
    const { owner, repo } = this.ctx.props;
    const unlessRefused = <T>(read: Promise<T>, refused: T): Promise<T> => read.catch(error => {
      if (error instanceof GitHubApiError && error.status === 403 && error.rateLimit === false) return refused;
      throw error;
    });
    try {
      const [repository, isProtected, rules] = await Promise.all([
        this.#withApi(api => api.getRepo(owner, repo)),
        unlessRefused(this.#withApi(api => api.isBranchProtected(owner, repo, branch)), false),
        unlessRefused(this.#withApi(api => api.getBranchRules(owner, repo, branch)), []),
      ]);
      if (branch === repository.default_branch || isProtected ||
          rules.some(rule => !rule.type.startsWith("repository_"))) return true;
      // An empty repository has no head on its default branch (GitHub answers 404 or 409).
      return await this.#withApi(api => api.getBranchHead(owner, repo, repository.default_branch)) === null;
    } catch (error) {
      logger.warn("failed to read whether a push target is gated", {
        event: "push.branch.gate.read.failed",
        ...(error instanceof GitHubApiError ? { status: error.status } : { error }),
      });
      return undefined;
    }
  }

  /**
   * Repository access covers issues and milestones. Projects have independent ACLs: retain
   * both pending and observed project IDs so failed reads and concurrent admissions fail closed.
   */
  async authorizeProjectObservation(queue: RpcStub<ApprovalQueue>, projectIds: string[],
    description: ObservationDescription): Promise<void> {
    const pending = [...new Set(projectIds)].filter(id =>
      this.ctx.storage.kv.get<string>(`projectObservation:${id}`) !== "observed");
    for (const id of pending) this.ctx.storage.kv.put(`projectObservation:${id}`, "pending");
    const excluded: string[] = [];
    for (const [key, verifier] of this.ctx.storage.kv.list<Fetcher<GitHubVerifierApi>>({ prefix: "projectObserver:" })) {
      for (const id of pending) {
        if (!(await verifier.hasProjectAccess(id))) {
          excluded.push(key.slice("projectObserver:".length));
          break;
        }
      }
    }
    await this.authorizeRead(queue, { ...description, excludeObservers: excluded.length ? excluded : undefined });
    for (const id of pending) this.ctx.storage.kv.put(`projectObservation:${id}`, "observed");
  }

  /**
   * Checks legacy repository reads by name and, once pinned, by id, using only the observer's
   * account so admission still works when the owner's grant has lapsed. Project reads have
   * independent ACLs: check every pending or observed project before retaining the verifier
   * for future project observations.
   */
  async addObserver(id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    const verifier = user as Fetcher<GitHubVerifierApi>;
    const { owner, repo } = this.ctx.props;
    const repoId = this.ctx.storage.kv.get<number>("repoId");
    const [byId, byName] = await Promise.all([
      repoId === undefined || verifier.hasRepoAccess(repoId), verifier.hasRepoNameAccess(owner, repo),
    ]);
    if (!byId || !byName) {
      throw new Error(
        `This collaborator does not have read access to the GitHub repository ${owner}/${repo}, ` +
        `so they cannot be allowed to observe data this workspace read from it.`);
    }
    const checked = new Set<string>();
    for (;;) {
      const pending = [...this.ctx.storage.kv.list<string>({ prefix: "projectObservation:" })]
        .map(([key]) => key.slice("projectObservation:".length)).filter(projectId => !checked.has(projectId));
      if (!pending.length) break;
      for (const projectId of pending) {
        if (!(await verifier.hasProjectAccess(projectId))) {
          throw new Error("This collaborator cannot read a GitHub project observed by this workspace.");
        }
        checked.add(projectId);
      }
    }
    // No await between the last scan and admission: a new project's read will check this verifier.
    this.ctx.storage.kv.put(`projectObserver:${id}`, verifier);
  }

  async removeObserver(id: string): Promise<void> {
    this.ctx.storage.kv.delete(`projectObserver:${id}`);
  }

  /**
   * Checks the repository subresources this binding's reads report (see authorizeRead), failing
   * the whole call for any other ID. A public repository allows every observer, so their own
   * accounts aren't asked, and one whose credentials have expired doesn't refuse a read anyone could
   * make (see #reportsPublicRepo). Otherwise an observer is allowed when their own account can read
   * each repository, as their UserAccount last learned (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    const repoIds = subresources.map(parseRepoSubresource);
    if (await this.#reportsPublicRepo(repoIds)) {
      return { allowedObserverIds: observers.map(({ id }) => id) };
    }
    return await verifyRepoAccess(observers, subresources);
  }

  /**
   * Whether `repoIds` name only the repository this binding is pinned to, and its owner's account
   * finds it public now, reusing an answer for up to REPO_VISIBILITY_TTL_MS from when its request
   * started. Visibility is the repository's own, whoever's token reads it, and every read through
   * the binding uses the owner's token, so that token has just worked whenever a read is checked.
   * Anything else -- no pin, another repository, a private or internal one, or an answer that says
   * nothing either way (expired owner credentials, a rate limit, an outage), which is not cached --
   * is false, leaving observers to their own accounts. Never pins: the pin is taken by the first
   * read, before any read can be checked.
   */
  async #reportsPublicRepo(repoIds: number[]): Promise<boolean> {
    const id = this.ctx.storage.kv.get<number>("repoId");
    if (id === undefined || repoIds.length === 0 || !repoIds.every(repoId => repoId === id)) return false;
    try {
      return await this.#repoVisibility.cached(String(id), REPO_VISIBILITY_TTL_MS, async () => {
        const result = await withAccountApi(this.#userAccount(),
          api => api.getRepoByIdConditional(id), { replayable: true });
        if (result.status !== 200 || result.data.id !== id) {
          throw new Error(`GitHub answered for repository ${id} with another.`);
        }
        return result.data.visibility === "public" && result.data.private === false;
      });
    } catch (error) {
      logger.warn("could not learn whether the GitHub repository is public; checking observers' accounts",
        { event: "observers.public_check.failed", error });
      return false;
    }
  }
}

/**
 * The page size a listing serves per `next()`: the caller's `resultsPerPage`, or the method's
 * default. Checked once here, at the RPC boundary, because the cursors assume a positive
 * integer (a zero page would answer `[]` forever). Capped at one remote page (100).
 */
function pageSizeOf(options: GitHubPageOptions | undefined, fallback = 50): number {
  const requested = options?.resultsPerPage;
  if (requested === undefined) return fallback;
  if (!Number.isInteger(requested) || requested < 1) throw new Error("resultsPerPage must be a positive integer.");
  return Math.min(requested, 100);
}

/**
 * A listing's cursor that authorizes each page before returning it (see observedListing), so that
 * what a page discloses is checked against the audience of the moment it leaves, however long
 * after the listing began. Every answer is authorized, an empty page and a walk's first `null`
 * included, since "nothing here" is an answer from the repository too; only a `null` after an
 * answered page is not. With `advertise`, the page's commit ids are then advertised, only once it
 * is authorized; a page whose advertisement fails is held for the retry, as SessionGitCache.wrap
 * holds one.
 *
 * A refused page ends the listing: every later call fails as it did. The listing has already
 * consumed the page and overlaid its rows with the actions pending then, so offering it again
 * could show the effects of actions rejected since; a listing made afresh shows the current ones.
 */
@validateRpc()
class ObservedCursor<T> extends RpcTarget implements Cursor<T>, Disposable {
  readonly #inner: Cursor<T>;
  readonly #authorize: (page: number) => Promise<void>;
  readonly #advertise: ((items: readonly T[]) => Promise<void>) | undefined;
  readonly #release: () => void;
  readonly #queue = new SerialTaskQueue();
  #answered = 0;
  /** An authorized page whose advertisement failed. */
  #held?: { items: T[] | null };
  #refusal: unknown;
  #disposed = false;

  constructor(inner: Cursor<T>, options: {
    /** Authorizes the `page`th answer (1-based) before it is returned. */
    authorize: (page: number) => Promise<void>;
    advertise?: (items: readonly T[]) => Promise<void>;
    /** Releases the stubs the hooks hold, when the cursor is disposed. */
    release: () => void;
  }) {
    super();
    this.#inner = inner;
    this.#authorize = options.authorize;
    this.#advertise = options.advertise;
    this.#release = options.release;
  }

  /** @returns The next page, or `null` at the end. Concurrent calls are serialized. */
  next(): Promise<T[] | null> {
    return this.#queue.run(async () => {
      if (this.#refusal !== undefined) throw this.#refusal;
      if (this.#held === undefined) {
        const items = await this.#inner.next();
        if (items === null && this.#answered > 0) return null;
        try {
          await this.#authorize(this.#answered + 1);
        } catch (error) {
          this.#refusal = error;
          throw error;
        }
        this.#answered++;
        this.#held = { items };
      }
      const { items } = this.#held;
      if (items !== null) await this.#advertise?.(items);
      this.#held = undefined;
      return items;
    });
  }

  /** Releases the hooks' stubs. Idempotent, since the runtime may dispose a target twice. */
  [Symbol.dispose](): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#release();
  }
}

/**
 * `cursor`, a listing the gatekeeper built, with each page authorized as `observation` describes
 * the listing (see GitHubGatekeeperImpl.authorizeRead and ObservedCursor) and then, with
 * `advertising`, the commit ids on it advertised, withholding simulated ones as SessionGitCache
 * does. The cursor holds its own duplicates of the session's stubs, so it keeps working if the
 * session is disposed before it is drained.
 */
async function observedListing<T>(
  gatekeeper: Pick<GitHubGatekeeperImpl, "authorizeRead" | "isSimulatedCommitId">,
  approvalQueue: RpcStub<ApprovalQueue>, cursor: Cursor<T>,
  observation: Omit<ObservationDescription, "subresources">,
  advertising?: { gitCache: SessionGitCache; commitIds: (item: T) => readonly GitOid[] },
): Promise<Cursor<T>> {
  const cache = advertising && (await advertising.gitCache.stub()).dup();
  const queue = approvalQueue.dup();
  return new ObservedCursor(cursor, {
    authorize: page => gatekeeper.authorizeRead(queue, page === 1
      ? observation
      : { ...observation, title: `${observation.title} (page ${page})` }),
    advertise: cache && advertisePages(cache, advertising.commitIds,
      { withhold: id => gatekeeper.isSimulatedCommitId(id) }),
    release: () => {
      queue[Symbol.dispose]();
      cache?.[Symbol.dispose]();
    },
  });
}

// Exported (like the impls below) for the workerd wiring tests, which instantiate sessions
// directly against fake gatekeepers -- see __tests__/workerd/session-git.test.ts.
@validateRpc()
export class GitHubRepoSessionImpl extends RpcTarget implements GitHubRepoSession {
  #gatekeeper: GitHubGatekeeperImpl;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #gitCache: SessionGitCache;

  constructor(gatekeeper: GitHubGatekeeperImpl, approvalQueue: RpcStub<ApprovalQueue>) {
    super();
    this.#gatekeeper = gatekeeper;
    this.#approvalQueue = approvalQueue;
    this.#gitCache = new SessionGitCache(approvalQueue, { withhold: id => gatekeeper.isSimulatedCommitId(id) });
  }

  [Symbol.dispose](): void {
    this.#gitCache.dispose();
    (this.#approvalQueue as RpcStub<ApprovalQueue> & { [Symbol.dispose](): void })[Symbol.dispose]();
  }

  async listMilestones(options?: GitHubMilestoneFilter): Promise<Cursor<GitHubMilestone>> {
    return this.#gatekeeper.listMilestones(options ?? {}, pageSizeOf(options), this.#approvalQueue);
  }

  async listAssignees(options?: GitHubPageOptions): Promise<Cursor<GitHubActor>> {
    return this.#gatekeeper.listAssignees(pageSizeOf(options), this.#approvalQueue);
  }

  async getMilestone(number: number): Promise<GitHubMilestone> {
    const milestone = await this.#gatekeeper.getMilestone(number);
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, { title: `Read GitHub milestone #${number}`, description: "Read a milestone in the connected repository." });
    return milestone;
  }

  async getMetadata(): Promise<GitHubRepoMetadata> {
    const metadata = await this.#gatekeeper.repoMetadata();
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, {
      title: `Read repository metadata for ${metadata.fullName}`,
      description: `Read basic metadata for the GitHub repository ${metadata.fullName}.`,
    });
    return metadata;
  }

  async readReadme(): Promise<string> {
    await this.#approvalQueue.authorizeObservation({
      title: "Read repository README",
      description: "Read the default-branch README of the connected GitHub repository.",
    });
    return this.#gatekeeper.repoReadme();
  }

  async createIssue(options: GitHubCreateIssueOptions): Promise<GitHubIssue> {
    const action = await this.#gatekeeper.prepareCreateIssue(options);
    await this.#gatekeeper.submitActionForApproval(this.#approvalQueue, action, {
      title: `Create issue ${options.title}`,
      implementsRevert: false,
    });
    return new GitHubIssueImpl(this.#gatekeeper, this.#approvalQueue.dup(), action.provisionalId, "issue");
  }

  async createPullRequest(options: GitHubCreatePullRequestOptions): Promise<GitHubPullRequest> {
    const action = await this.#gatekeeper.prepareCreatePullRequest(options);
    await this.#gatekeeper.submitActionForApproval(this.#approvalQueue, action, {
      title: `Create pull request ${options.title}`,
      implementsRevert: false,
    });
    return new GitHubPullRequestImpl(this.#gatekeeper, this.#approvalQueue.dup(), action.provisionalId);
  }

  /**
   * Opening a capability is not an observation: the caller learns only that the number exists,
   * and the returned stub's getDetails() records the actual read.
   */
  async getIssue(id: string): Promise<GitHubIssue> {
    await this.#gatekeeper.openIssue(id);
    return new GitHubIssueImpl(this.#gatekeeper, this.#approvalQueue.dup(), id, "issue");
  }

  async getPullRequest(id: string): Promise<GitHubPullRequest> {
    await this.#gatekeeper.openPullRequest(id, await this.#gitCache.stub());
    return new GitHubPullRequestImpl(this.#gatekeeper, this.#approvalQueue.dup(), id);
  }

  async listIssues(options?: GitHubIssueFilter): Promise<Cursor<GitHubIssueSummary>> {
    return await observedListing(this.#gatekeeper, this.#approvalQueue,
      await this.#gatekeeper.listIssues(options, pageSizeOf(options)), {
        title: `List issues`,
        description: `List issues in the GitHub repository.`,
      });
  }

  async searchIssues(query: GitHubIssueSearch): Promise<Cursor<GitHubIssueSummary>> {
    return await observedListing(this.#gatekeeper, this.#approvalQueue,
      await this.#gatekeeper.searchIssues(query, pageSizeOf(query)), {
        title: `Search issues for "${query.text}"`,
        description: `Search issues in the GitHub repository for "${query.text}".`,
      });
  }

  async listPullRequests(options?: GitHubPullRequestFilter): Promise<Cursor<GitHubPullRequestSummary>> {
    const cursor = await this.#gatekeeper.listPullRequests(
      options, pageSizeOf(options), await this.#gitCache.stub());
    // Simulated ids -- heads of queued pushes, which listings show as if already pushed -- are
    // withheld from advertising: they are not on GitHub yet, and the hint would outlive a
    // rejection (see GitHubGatekeeperImpl.isSimulatedCommitId). Checked live per page, since a
    // push may be queued while the cursor is being drained.
    return await observedListing(this.#gatekeeper, this.#approvalQueue, cursor, {
      title: `List pull requests`,
      description: `List pull requests in the GitHub repository.`,
    }, { gitCache: this.#gitCache, commitIds: commitIdsOfPullSummary });
  }

  async searchPullRequests(query: GitHubPullRequestSearch): Promise<Cursor<GitHubPullRequestSummary>> {
    const cursor = await this.#gatekeeper.searchPullRequests(
      query, pageSizeOf(query), await this.#gitCache.stub());
    // Simulated ids withheld from advertising, as in listPullRequests.
    return await observedListing(this.#gatekeeper, this.#approvalQueue, cursor, {
      title: `Search pull requests for "${query.text}"`,
      description: `Search pull requests in the GitHub repository for "${query.text}".`,
    }, { gitCache: this.#gitCache, commitIds: commitIdsOfPullSummary });
  }

  async listBranches(options?: GitHubBranchFilter): Promise<Cursor<GitHubBranchSummary>> {
    const cursor = await this.#gatekeeper.listBranches(options, pageSizeOf(options));
    // A simulated head -- a queued push's commit, which the listing shows as if already pushed
    // -- is withheld from advertising: it is not on GitHub yet, and the hint would outlive a
    // rejection (see GitHubGatekeeperImpl.isSimulatedCommitId). Checked live per page, since a
    // push may be queued while the cursor is being drained.
    return await observedListing(this.#gatekeeper, this.#approvalQueue, cursor, {
      title: `List branches`,
      description: `List branches in the GitHub repository.`,
    }, { gitCache: this.#gitCache, commitIds: branch => [branch.headCommit] });
  }

  async listTags(options?: GitHubPageOptions): Promise<Cursor<GitHubTagSummary>> {
    const cursor = await this.#gatekeeper.listTags(pageSizeOf(options));
    return await observedListing(this.#gatekeeper, this.#approvalQueue, cursor, {
      title: `List tags`,
      description: `List tags in the GitHub repository.`,
    }, { gitCache: this.#gitCache, commitIds: tag => [tag.commit] });
  }

  async resolveRef(ref?: string): Promise<string> {
    const { id, fromCache } =
      await this.#gatekeeper.resolveRef(ref, await this.#gitCache.stub());
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, {
      title: `Resolve ${ref ?? "the default branch"} to a commit id`,
      description: `Resolve ${ref === undefined ? "the default branch" : `"${ref}"`}`
        + ` to commit ${id} in the GitHub repository.`,
    });
    // A cache-served resolution is never advertised, for the same reasons as getCommit.
    if (!fromCache) {
      await this.#gitCache.advertise([id]);
    }
    return id;
  }

  async getCommit(ref?: string): Promise<GitHubCommitDetails> {
    const { details, fromCache } =
      await this.#gatekeeper.getCommit(ref, await this.#gitCache.stub());
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, {
      title: `Read commit ${details.id.slice(0, 12)}`,
      description: `Read commit ${details.id}`
        + `${ref === undefined ? " (head of the default branch)"
          : ref === details.id ? "" : ` (resolved from "${ref}")`} in the GitHub repository.`,
    });
    // A cache-served read is never advertised: either the commit was populated from this remote
    // in the first place (provenance already recorded; re-advertising is a no-op) or it is part
    // of a pending push (not on the remote yet -- the hint would outlive a rejection).
    if (!fromCache) {
      await this.#gitCache.advertise(commitIdsOfSummary(details));
    }
    return details;
  }

  async push(branch: string, commitId: string, options?: { force?: boolean }): Promise<void> {
    validateBranchName(branch);
    if (!isCommitOid(commitId)) {
      throw new Error(
        `push() requires a full 40-character commit id; got ${JSON.stringify(commitId)}. ` +
        `Use resolveRef() to resolve a truncated id.`);
    }
    const action = await this.#gatekeeper.preparePush(
      branch, commitId, options?.force ?? false, await this.#gitCache.stub());
    if (action === null) return;  // the branch is already at commitId: nothing to do
    await this.#gatekeeper.submitActionForApproval(this.#approvalQueue, action, {
      title: `Push ${commitId.slice(0, 12)} to ${branch}`,
      pushedCommits: [commitId],
      implementsRevert: true,
    });
  }

  async listCommits(options?: GitHubCommitFilter): Promise<Cursor<GitHubCommitSummary>> {
    const cursor = await this.#gatekeeper.listCommits(
      options, pageSizeOf(options), await this.#gitCache.stub());
    // Pending (queued-push) commits in a simulated listing are withheld from advertising; their
    // GitHub-known parents still advertise.
    return await observedListing(this.#gatekeeper, this.#approvalQueue, cursor, {
      title: `List commit history`,
      description: `List commits in the GitHub repository.`,
    }, { gitCache: this.#gitCache, commitIds: commitIdsOfSummary });
  }

  async getChecks(ref?: string): Promise<GitHubCommitChecks> {
    const { checks, fromCache } = await this.#gatekeeper.repoChecks(ref, await this.#gitCache.stub());
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, {
      title: `Read CI on ${checks.commitId.slice(0, 12)}`,
      description: `Read the check runs and commit statuses on commit ${checks.commitId}`
        + `${ref === undefined ? " (head of the default branch)"
          : ref === checks.commitId ? "" : ` (resolved from "${ref}")`} in the GitHub repository.`,
    });
    // A cache-served commit is never advertised, for the same reasons as getCommit: an
    // intermediate commit of a queued push is not on GitHub, and the hint would outlive a rejection.
    if (!fromCache) await this.#gitCache.advertise([checks.commitId]);
    return checks;
  }

  /** Opening is not an observation (see getIssue); the stub's reads record their own. */
  async getCheckRun(id: string): Promise<GitHubCheckRun> {
    const run = await this.#gatekeeper.openCheckRun(id);
    return new GitHubCheckRunImpl(this.#gatekeeper, this.#approvalQueue.dup(), run.id);
  }

  async listWorkflowRuns(options?: GitHubWorkflowRunFilter): Promise<Cursor<GitHubWorkflowRunSummary>> {
    const cursor = await this.#gatekeeper.listWorkflowRuns(options, pageSizeOf(options));
    return await observedListing(this.#gatekeeper, this.#approvalQueue, cursor, {
      title: `List workflow runs`,
      description: `List GitHub Actions workflow runs in the GitHub repository.`,
    }, { gitCache: this.#gitCache, commitIds: run => [run.commitId] });
  }

  /** Opening is not an observation (see getIssue); the stub's reads record their own. */
  async getWorkflowRun(id: string): Promise<GitHubWorkflowRun> {
    const run = await this.#gatekeeper.openWorkflowRun(id);
    return new GitHubWorkflowRunImpl(this.#gatekeeper, this.#approvalQueue.dup(), run.id);
  }

  async subscribe(hook: RpcStub<GitHubEventHookTarget>, options?: GitHubSubscribeOptions): Promise<void> {
    await this.#gatekeeper.bindEventHook(this.#approvalQueue, undefined, hook, options);
  }
}

@validateRpc()
class GitHubIssueImpl extends RpcTarget implements GitHubIssue {
  protected gatekeeper: GitHubGatekeeperImpl;
  protected approvalQueue: RpcStub<ApprovalQueue>;
  protected logicalId: string;
  protected kind: EntityKind;

  constructor(
    gatekeeper: GitHubGatekeeperImpl,
    approvalQueue: RpcStub<ApprovalQueue>,
    logicalId: string,
    kind: EntityKind,
  ) {
    super();
    this.gatekeeper = gatekeeper;
    this.approvalQueue = approvalQueue;
    this.logicalId = logicalId;
    this.kind = kind;
  }

  [Symbol.dispose](): void {
    (this.approvalQueue as RpcStub<ApprovalQueue> & { [Symbol.dispose](): void })[Symbol.dispose]();
  }

  async listProjects(options?: GitHubPageOptions): Promise<Cursor<GitHubProjectItem>> {
    return this.gatekeeper.listIssueProjects(this.kind, this.logicalId, pageSizeOf(options), this.approvalQueue);
  }

  async listProjectFields(itemId: string, options?: GitHubPageOptions): Promise<Cursor<GitHubProjectFieldValue>> {
    return this.gatekeeper.listIssueProjectFields(this.kind, this.logicalId, itemId, pageSizeOf(options), this.approvalQueue);
  }

  async listProjectFieldDefinitions(itemId: string, options?: GitHubPageOptions): Promise<Cursor<GitHubIssueProjectField>> {
    return this.gatekeeper.listIssueProjectFieldDefinitions(this.kind, this.logicalId, itemId, pageSizeOf(options), this.approvalQueue);
  }

  async setProjectField(itemId: string, fieldId: string, value: GitHubProjectFieldInput | null): Promise<void> {
    const action = await this.gatekeeper.prepareSetProjectField(this.kind, this.logicalId, itemId, fieldId, value, this.approvalQueue);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Edit project field for #${this.logicalId}`, implementsRevert: true,
    });
  }

  async getDetails(): Promise<GitHubIssueDetails> {
    const details = await this.gatekeeper.openIssue(this.logicalId);
    await this.gatekeeper.authorizeRead(this.approvalQueue, {
      title: `Read issue #${details.id}: ${details.title}`,
      description: `Read the full details of issue #${details.id} in ${details.repo.fullName}.`,
    });
    return details;
  }

  async setTitle(title: string): Promise<void> {
    const action = await this.gatekeeper.prepareSetTitle(this.kind, this.logicalId, title);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Rename #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async setBody(bodyMarkdown: string): Promise<void> {
    const action = await this.gatekeeper.prepareSetBody(this.kind, this.logicalId, bodyMarkdown);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Edit body of #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async setMilestone(number: number | null): Promise<void> {
    const action = await this.gatekeeper.prepareSetMilestone(this.kind, this.logicalId, number);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Set milestone for #${this.logicalId}`, implementsRevert: true,
    });
  }

  async setAssignees(logins: string[]): Promise<void> {
    const action = await this.gatekeeper.prepareSetAssignees(this.kind, this.logicalId, logins);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Set assignees for #${this.logicalId}`, implementsRevert: true,
    });
  }

  async addLabels(labels: string[]): Promise<void> {
    const action = await this.gatekeeper.prepareAddLabels(this.kind, this.logicalId, labels);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Add labels to #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async removeLabels(labels: string[]): Promise<void> {
    const action = await this.gatekeeper.prepareRemoveLabels(this.kind, this.logicalId, labels);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Remove labels from #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async close(reason?: "completed" | "notPlanned"): Promise<void> {
    const action = await this.gatekeeper.prepareChangeState(this.kind, this.logicalId, "closed", reason);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Close #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async reopen(): Promise<void> {
    const action = await this.gatekeeper.prepareChangeState(this.kind, this.logicalId, "open");
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Reopen #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async readDiscussion(options?: GitHubPageOptions): Promise<Cursor<GitHubDiscussionEntry>> {
    return await observedListing(this.gatekeeper, this.approvalQueue,
      await this.gatekeeper.issueDiscussion(this.kind, this.logicalId, pageSizeOf(options)), {
        title: `Read discussion for #${this.logicalId}`,
        description: `Read the discussion thread for #${this.logicalId}.`,
      });
  }

  async postComment(bodyMarkdown: string): Promise<void> {
    const action = await this.gatekeeper.preparePostComment(this.kind, this.logicalId, bodyMarkdown);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Comment on #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async subscribe(hook: RpcStub<GitHubEventHookTarget>, options?: GitHubSubscribeOptions): Promise<void> {
    await this.gatekeeper.bindEventHook(
      this.approvalQueue, { kind: this.kind, id: this.logicalId }, hook, options);
  }
}

@validateRpc()
export class GitHubPullRequestImpl extends GitHubIssueImpl implements GitHubPullRequest {
  #gitCache: SessionGitCache;

  constructor(gatekeeper: GitHubGatekeeperImpl, approvalQueue: RpcStub<ApprovalQueue>, logicalId: string) {
    super(gatekeeper, approvalQueue, logicalId, "pull");
    this.#gitCache = new SessionGitCache(approvalQueue, { withhold: id => gatekeeper.isSimulatedCommitId(id) });
  }

  override [Symbol.dispose](): void {
    this.#gitCache.dispose();
    super[Symbol.dispose]();
  }

  async getDetails(): Promise<GitHubPullRequestDetails> {
    const details =
      await this.gatekeeper.openPullRequest(this.logicalId, await this.#gitCache.stub());
    await this.gatekeeper.authorizeRead(this.approvalQueue, {
      title: `Read pull request #${details.id}: ${details.title}`,
      description: `Read the full details of pull request #${details.id} in ${details.repo.fullName}.`,
    });
    // A provisional pull request may carry empty branch shas (advertise() skips them) or a
    // simulated head -- a queued push's commit, withheld from advertising because it is not on
    // GitHub yet and the hint would outlive a rejection.
    await this.#gitCache.advertise(commitIdsOfPullSummary(details));
    return details;
  }

  async readDiff(options?: GitHubPageOptions): Promise<GitHubPullRequestDiff> {
    await this.gatekeeper.authorizeRead(this.approvalQueue, {
      title: `Read diff for #${this.logicalId}`,
      description: `Read the diff for pull request #${this.logicalId}.`,
    });
    const diff = await this.gatekeeper.pullDiff(
      this.logicalId, pageSizeOf(options, 20), await this.#gitCache.stub());
    // A simulated head revision (a queued push's commit) is withheld from advertising.
    await this.#gitCache.advertise(
      [diff.revision.baseSha, diff.revision.headSha, diff.revision.mergeBaseSha ?? ""]);
    return {
      ...diff,
      files: await observedListing(this.gatekeeper, this.approvalQueue, diff.files, {
        title: `Read changed files of #${this.logicalId}`,
        description: `Read the changed files and their patches in the diff of pull request #${this.logicalId}.`,
      }),
    };
  }

  async getMergeBase(): Promise<string> {
    await this.gatekeeper.authorizeRead(this.approvalQueue, {
      title: `Read merge base for #${this.logicalId}`,
      description: `Read the merge base commit of pull request #${this.logicalId}.`,
    });
    const mergeBase = await this.gatekeeper.pullMergeBase(
      this.logicalId, await this.#gitCache.stub());
    // A merge base is always a commit GitHub itself knows (see pullMergeBase), so it is never
    // withheld.
    await this.#gitCache.advertise([mergeBase]);
    return mergeBase;
  }

  async listCommits(options?: GitHubPageOptions): Promise<Cursor<GitHubCommitSummary>> {
    const cursor = await this.gatekeeper.pullCommits(
      this.logicalId, pageSizeOf(options), await this.#gitCache.stub());
    // Pending (queued-push) commits in a simulated listing are withheld from advertising; their
    // GitHub-known parents still advertise. Checked live per page.
    return await observedListing(this.gatekeeper, this.approvalQueue, cursor, {
      title: `List commits for #${this.logicalId}`,
      description: `List the commits of pull request #${this.logicalId}.`,
    }, { gitCache: this.#gitCache, commitIds: commitIdsOfSummary });
  }

  async readDiffThreads(options?: GitHubPageOptions): Promise<Cursor<GitHubDiffThread>> {
    return await observedListing(this.gatekeeper, this.approvalQueue,
      await this.gatekeeper.pullThreads(this.logicalId, pageSizeOf(options, 20)), {
        title: `Read diff threads for #${this.logicalId}`,
        description: `Read diff discussion threads for pull request #${this.logicalId}.`,
      });
  }

  async postReview(review: GitHubPullRequestReviewDraft): Promise<void> {
    const action = await this.gatekeeper.preparePostReview(this.logicalId, review);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Submit review for #${this.logicalId}`,
      implementsRevert: false,
    });
  }

  async replyToDiffComment(commentId: string, bodyMarkdown: string): Promise<void> {
    if (commentId.startsWith("~")) {
      throw new Error(
        "Replies to provisional diff comments are not supported until the parent review is approved and GitHub assigns real comment IDs.",
      );
    }
    const action = await this.gatekeeper.prepareReplyToDiffComment(this.logicalId, commentId, bodyMarkdown);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Reply to diff thread on #${this.logicalId}`,
      implementsRevert: true,
    });
  }

  async merge(options?: GitHubPullRequestMergeOptions): Promise<void> {
    const action = await this.gatekeeper.prepareMergePullRequest(this.logicalId, options);
    await this.gatekeeper.submitActionForApproval(this.approvalQueue, action, {
      title: `Merge pull request #${this.logicalId}`,
      implementsRevert: false,
    });
  }

  async getChecks(commitId?: string): Promise<GitHubPullRequestChecks> {
    const checks =
      await this.gatekeeper.pullChecks(this.logicalId, commitId, await this.#gitCache.stub());
    await this.gatekeeper.authorizeRead(this.approvalQueue, {
      title: `Read CI on #${this.logicalId}`,
      description: `Read the check runs and commit statuses on commit ${checks.commitId} of pull request`
        + ` #${this.logicalId}, and which checks its base branch requires.`,
    });
    // A simulated head (a queued push's commit) is withheld from advertising.
    await this.#gitCache.advertise([checks.commitId]);
    return checks;
  }

  /** Opening is not an observation (see getIssue); the stub's reads record their own. */
  async getCheckRun(id: string): Promise<GitHubCheckRun> {
    const run = await this.gatekeeper.openCheckRun(id);
    await this.gatekeeper.assertPullCommit(
      this.logicalId, run.commitId, await this.#gitCache.stub(), `Check run ${id}`);
    return new GitHubCheckRunImpl(this.gatekeeper, this.approvalQueue.dup(), run.id);
  }

  async listWorkflowRuns(options?: GitHubPageOptions): Promise<Cursor<GitHubWorkflowRunSummary>> {
    const cursor = await this.gatekeeper.pullWorkflowRuns(
      this.logicalId, pageSizeOf(options), await this.#gitCache.stub());
    return await observedListing(this.gatekeeper, this.approvalQueue, cursor, {
      title: `List workflow runs for #${this.logicalId}`,
      description: `List the GitHub Actions workflow runs of pull request #${this.logicalId}'s head commit.`,
    }, { gitCache: this.#gitCache, commitIds: run => [run.commitId] });
  }

  /** Opening is not an observation (see getIssue); the stub's reads record their own. */
  async getWorkflowRun(id: string): Promise<GitHubWorkflowRun> {
    const run = await this.gatekeeper.openWorkflowRun(id);
    await this.gatekeeper.assertPullCommit(
      this.logicalId, run.commitId, await this.#gitCache.stub(), `Workflow run ${id}`);
    return new GitHubWorkflowRunImpl(this.gatekeeper, this.approvalQueue.dup(), run.id);
  }
}

/** A check run opened through a repository or pull request session. */
@validateRpc()
class GitHubCheckRunImpl extends RpcTarget implements GitHubCheckRun {
  readonly #gatekeeper: GitHubGatekeeperImpl;
  readonly #approvalQueue: RpcStub<ApprovalQueue>;
  readonly #gitCache: SessionGitCache;
  readonly #id: number;

  constructor(gatekeeper: GitHubGatekeeperImpl, approvalQueue: RpcStub<ApprovalQueue>, id: number) {
    super();
    this.#gatekeeper = gatekeeper;
    this.#approvalQueue = approvalQueue;
    this.#gitCache = new SessionGitCache(approvalQueue, { withhold: commit => gatekeeper.isSimulatedCommitId(commit) });
    this.#id = id;
  }

  [Symbol.dispose](): void {
    this.#gitCache.dispose();
    (this.#approvalQueue as RpcStub<ApprovalQueue> & { [Symbol.dispose](): void })[Symbol.dispose]();
  }

  async getDetails(): Promise<GitHubCheckRunDetails> {
    const details = await this.#gatekeeper.checkRunDetails(this.#id);
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, {
      title: `Read check run \`${details.name}\` #${this.#id}`,
      description: `Read the state and output of check run \`${details.name}\` #${this.#id}`
        + ` (${details.state}) on commit ${details.commitId}.`,
    });
    await this.#gitCache.advertise([details.commitId]);
    return details;
  }

  async listAnnotations(options?: GitHubPageOptions): Promise<Cursor<GitHubAnnotation>> {
    return await observedListing(this.#gatekeeper, this.#approvalQueue,
      await this.#gatekeeper.checkRunAnnotations(this.#id, pageSizeOf(options)), {
        title: `List annotations of check run #${this.#id}`,
        description: `List the file annotations of check run #${this.#id}.`,
      });
  }

  async readLog(options?: GitHubLogOptions): Promise<GitHubLogPage> {
    const { name, page } = await this.#gatekeeper.readCheckRunLog(this.#id, options);
    const first = page.lines[0]?.number;
    const range = first === undefined ? "no lines" : `lines ${first}–${page.lines.at(-1)!.number}`;
    const search = options?.search === undefined ? "" : ` matching "${options.search}"`;
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, {
      title: `Read log of job \`${name}\` #${this.#id}, ${range}`,
      description: `Read ${range}${search} of the log of GitHub Actions job \`${name}\` #${this.#id}`
        + ` (${page.totalLines} lines in all).`,
    });
    return page;
  }
}

/** A workflow run opened through a repository or pull request session. */
@validateRpc()
class GitHubWorkflowRunImpl extends RpcTarget implements GitHubWorkflowRun {
  readonly #gatekeeper: GitHubGatekeeperImpl;
  readonly #approvalQueue: RpcStub<ApprovalQueue>;
  readonly #gitCache: SessionGitCache;
  readonly #id: number;

  constructor(gatekeeper: GitHubGatekeeperImpl, approvalQueue: RpcStub<ApprovalQueue>, id: number) {
    super();
    this.#gatekeeper = gatekeeper;
    this.#approvalQueue = approvalQueue;
    this.#gitCache = new SessionGitCache(approvalQueue, { withhold: commit => gatekeeper.isSimulatedCommitId(commit) });
    this.#id = id;
  }

  [Symbol.dispose](): void {
    this.#gitCache.dispose();
    (this.#approvalQueue as RpcStub<ApprovalQueue> & { [Symbol.dispose](): void })[Symbol.dispose]();
  }

  async getDetails(): Promise<GitHubWorkflowRunDetails> {
    const details = await this.#gatekeeper.workflowRunDetails(this.#id);
    await this.#gatekeeper.authorizeRead(this.#approvalQueue, {
      title: `Read workflow run ${details.name} #${this.#id}`,
      description: `Read the state of GitHub Actions workflow run ${details.name} #${this.#id}`
        + ` (${details.state}, attempt ${details.attempt}) on commit ${details.commitId}.`,
    });
    await this.#gitCache.advertise([details.commitId]);
    return details;
  }

  async listJobs(options?: { attempt?: number } & GitHubPageOptions): Promise<Cursor<GitHubCheckRunSummary>> {
    const attempt = options?.attempt;
    if (attempt !== undefined && (!Number.isInteger(attempt) || attempt < 1)) {
      throw new Error("attempt must be a positive integer.");
    }
    return await observedListing(this.#gatekeeper, this.#approvalQueue,
      await this.#gatekeeper.workflowRunJobs(this.#id, attempt, pageSizeOf(options)), {
        title: `List jobs of workflow run #${this.#id}`,
        description: `List the jobs of GitHub Actions workflow run #${this.#id}`
          + `${attempt === undefined ? "" : `, attempt ${attempt}`}.`,
      });
  }
}

/** What a hook's delivery stub restores to: the binding's facet, narrowed to delivering. */
@validateRpc()
class GitHubHookDeliveryImpl extends RpcTarget implements GitHubHookDelivery {
  readonly #deliver: GitHubHookDelivery["deliver"];

  constructor(deliver: GitHubHookDelivery["deliver"]) {
    super();
    this.#deliver = deliver;
  }

  deliver(callback: RpcStub<GitHubEventHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
          event: GitHubWebhookEvent): Promise<void> {
    return this.#deliver(callback, approvalQueue, event);
  }
}
