/**
 * Credit-gated & mutating AlphaSense action definitions, approval descriptions, and cost helpers.
 *
 * Every credit-spending AlphaSense operation is declared here with:
 * - `autoApprovable: false` (spends billed AlphaSense AI credits or mutates a SuperAnalyst session)
 * - `delivery: "await-decision"` (returns a claim-check ticket; caller inspects `getRequestResult`)
 * - `claimBeforeApply: true` (network/5xx failure after dispatch becomes an unknown outcome rather
 *   than blindly replaying and double-charging AI credits)
 * - `implementsRevert: false` (AI credit spend and created SuperAnalyst sessions cannot be undone)
 */

import {
  buildDescription,
  sanitizeTitle,
  type ActionDescriptionBuilder,
} from "@gadgets/gatekeeper-kit/action-description";
import {
  defineActions,
  type ActionContext,
  type ActionPresentation,
} from "@gadgets/gatekeeper-kit/actions";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import {
  GENSEARCH_MODE_CREDITS,
  GENSEARCH_MODE_ETA,
  WORKFLOW_MODE_CREDITS,
} from "./alphasense-api";
import type {
  AlphaSenseRequestKind,
  GenSearchMode,
  GenSearchRequestInput,
  SuperAnalystCancelInput,
  SuperAnalystFollowUpInput,
  SuperAnalystSessionInput,
  WorkflowAgentRunInput,
} from "./types";

// ---------------------------------------------------------------------------
// Action payload types
// ---------------------------------------------------------------------------

export type CommonActionPayload = {
  /** Short human-readable summary shown in tickets, `listRequests()`, and approval titles. */
  summary: string;
  /** Estimated AI credit cost (or null for variable SuperAnalyst turns / unknown workflow modes). */
  estimatedCredits: number | null;
  /** Human-readable cost + runtime description shown on the approval card. */
  estimatedCostText: string;
  /** Live 30-day org AI credit spend snapshot fetched via free `aiUsage` at submission time. */
  orgSpendText: string;
  /** Pinned AlphaSense `userId` that staged the request. */
  userId: string;
  /** ISO-8601 timestamp when the ticket was created. */
  createdAt: string;
};

export type GenSearchActionPayload = CommonActionPayload & {
  mode: GenSearchMode;
  input: GenSearchRequestInput;
};

export type WorkflowAgentActionPayload = CommonActionPayload & {
  input: WorkflowAgentRunInput;
  resolvedName?: string;
  resolvedMode?: string;
};

export type SuperAnalystSessionActionPayload = CommonActionPayload & {
  input: SuperAnalystSessionInput;
};

export type SuperAnalystFollowUpActionPayload = CommonActionPayload & {
  input: SuperAnalystFollowUpInput;
};

export type SuperAnalystCancelActionPayload = CommonActionPayload & {
  input: SuperAnalystCancelInput;
};

export type AlphaSenseActionMap = {
  gensearch: GenSearchActionPayload;
  "workflow-agent": WorkflowAgentActionPayload;
  "superanalyst-session": SuperAnalystSessionActionPayload;
  "superanalyst-followup": SuperAnalystFollowUpActionPayload;
  "superanalyst-cancel": SuperAnalystCancelActionPayload;
};

export type AlphaSenseTaggedAction = {
  [K in AlphaSenseRequestKind]: { kind: K; payload: AlphaSenseActionMap[K] };
}[AlphaSenseRequestKind];

/** Host callbacks invoked by `defineActions` handlers on apply and reject. */
export type AlphaSenseActionHost = {
  executeRequest<K extends AlphaSenseRequestKind>(
    actionId: number,
    kind: K,
    payload: AlphaSenseActionMap[K],
    ctx: ActionContext,
  ): Promise<void>;
  recordRejected(
    actionId: number,
    kind: AlphaSenseRequestKind,
    payload: CommonActionPayload,
  ): Promise<void>;
};

// ---------------------------------------------------------------------------
// Action kind metadata & formatting helpers
// ---------------------------------------------------------------------------

const ACTION_KINDS: Record<AlphaSenseRequestKind, ActionKind> = {
  gensearch: {
    tag: "gensearch",
    label: "Run AlphaSense GenSearch",
  },
  "workflow-agent": {
    tag: "workflow-agent",
    label: "Run AlphaSense Workflow Agent",
  },
  "superanalyst-session": {
    tag: "superanalyst-session",
    label: "Start AlphaSense SuperAnalyst Session",
  },
  "superanalyst-followup": {
    tag: "superanalyst-followup",
    label: "Send AlphaSense SuperAnalyst Follow-Up",
  },
  "superanalyst-cancel": {
    tag: "superanalyst-cancel",
    label: "Cancel AlphaSense SuperAnalyst Turn",
  },
};

export function estimateWorkflowCredits(mode?: string): number | null {
  if (!mode) return null;
  return mode in WORKFLOW_MODE_CREDITS ? WORKFLOW_MODE_CREDITS[mode]! : null;
}

export function formatGenSearchCost(mode: GenSearchMode): string {
  const credits = GENSEARCH_MODE_CREDITS[mode];
  const eta = GENSEARCH_MODE_ETA[mode];
  return `${credits} AI credits (mode: ${mode}, typical runtime ${eta})`;
}

export function formatWorkflowCost(mode?: string, credits?: number | null): string {
  if (credits !== null && credits !== undefined) {
    return `${credits} AI credits${mode ? ` (executionMode: ${mode})` : ""}`;
  }
  return `Variable AI credits (10-100 depending on agent executionMode${mode ? `: ${mode}` : ""})`;
}

function buildCard(
  endpoint: string,
  payload: CommonActionPayload,
  intro: string,
  addFields: (builder: ActionDescriptionBuilder) => void,
  includeCreditLines = true,
): ActionPresentation {
  const builder = buildDescription(intro).inline("Endpoint", endpoint);
  if (includeCreditLines) {
    builder
      .inline("Estimated cost", payload.estimatedCostText)
      .inline("Org credit usage & balance", payload.orgSpendText);
  }
  addFields(builder);
  return {
    title: sanitizeTitle(payload.summary),
    ...builder.finish(),
    implementsRevert: false,
  };
}

// ---------------------------------------------------------------------------
// Action definitions
// ---------------------------------------------------------------------------

export const ALPHASENSE_ACTIONS = defineActions<AlphaSenseActionHost, AlphaSenseActionMap>(
  {
    gensearch: {
      kind: ACTION_KINDS.gensearch,
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload =>
        buildCard(
          `POST /gql (mutation genSearch.${payload.mode})`,
          payload,
          "Start an AlphaSense GenSearch query. Approving this action calls AlphaSense and consumes AI credits.",
          builder => {
            if (payload.input.conversationId) {
              builder.inline("Follow-up conversation", payload.input.conversationId);
            }
            if (payload.input.documents?.length) {
              builder.inline("AskInDoc document IDs", payload.input.documents.join(", "));
            }
            if (payload.input.filters && Object.keys(payload.input.filters).length > 0) {
              builder.verbatim("Filters", JSON.stringify(payload.input.filters, null, 2));
            }
            if (payload.input.useWebSearch !== undefined) {
              builder.inline("Web search", payload.input.useWebSearch ? "Enabled" : "Disabled");
            }
            builder.verbatim("Prompt", payload.input.prompt);
          },
        ),
      apply: (payload, host, ctx) => host.executeRequest(ctx.id, "gensearch", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "gensearch", payload),
    },

    "workflow-agent": {
      kind: ACTION_KINDS["workflow-agent"],
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload =>
        buildCard(
          "POST /gql (mutation genSearch.agentExecution)",
          payload,
          "Execute a saved AlphaSense Workflow Agent. Approving this action calls AlphaSense and consumes AI credits.",
          builder => {
            builder.inline("Agent ID", payload.input.agentId);
            if (payload.resolvedName) {
              builder.inline("Agent name", payload.resolvedName);
            }
            if (payload.resolvedMode) {
              builder.inline("Execution mode", payload.resolvedMode);
            }
          },
        ),
      apply: (payload, host, ctx) => host.executeRequest(ctx.id, "workflow-agent", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "workflow-agent", payload),
    },

    "superanalyst-session": {
      kind: ACTION_KINDS["superanalyst-session"],
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload =>
        buildCard(
          "POST /superanalysts/default/sessions",
          payload,
          "Start a new AlphaSense SuperAnalyst (Beta) session. Approving this action consumes AI credits and creates a persistent session in AlphaSense that cannot be deleted.",
          builder => {
            if (payload.input.model) {
              builder.inline("Model", payload.input.model);
            }
            if (payload.input.metadata && Object.keys(payload.input.metadata).length > 0) {
              builder.verbatim("Metadata", JSON.stringify(payload.input.metadata, null, 2));
            }
            builder.verbatim("Prompt", payload.input.prompt);
          },
        ),
      apply: (payload, host, ctx) => host.executeRequest(ctx.id, "superanalyst-session", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "superanalyst-session", payload),
    },

    "superanalyst-followup": {
      kind: ACTION_KINDS["superanalyst-followup"],
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload =>
        buildCard(
          `POST /superanalysts/default/sessions/${payload.input.sessionId}/messages`,
          payload,
          "Send a follow-up prompt to an existing AlphaSense SuperAnalyst (Beta) session. Approving this action consumes AI credits.",
          builder => {
            builder.inline("Session ID", payload.input.sessionId);
            builder.verbatim("Prompt", payload.input.prompt);
          },
        ),
      apply: (payload, host, ctx) => host.executeRequest(ctx.id, "superanalyst-followup", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "superanalyst-followup", payload),
    },

    "superanalyst-cancel": {
      kind: ACTION_KINDS["superanalyst-cancel"],
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload =>
        buildCard(
          `POST /superanalysts/default/sessions/${payload.input.sessionId}/cancel`,
          payload,
          "Cancel the active generation turn in this AlphaSense SuperAnalyst (Beta) session.",
          builder => {
            builder.inline("Session ID", payload.input.sessionId);
          },
          false,
        ),
      apply: (payload, host, ctx) => host.executeRequest(ctx.id, "superanalyst-cancel", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "superanalyst-cancel", payload),
    },
  },
  {
    fence: "authority",
    vendorId: "alphasense",
  },
);

export { GENSEARCH_MODE_CREDITS };
