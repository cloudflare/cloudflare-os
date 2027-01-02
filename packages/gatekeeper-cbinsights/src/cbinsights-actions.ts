/**
 * Credit-gated CB Insights action definitions, approval descriptions, credit estimation,
 * and deterministic dataset cache keys.
 *
 * Every paid CB Insights v2 endpoint is declared here with:
 * - `autoApprovable: false` (spends billed CB Insights credits)
 * - `delivery: "await-decision"` (the caller receives a claim-check ticket and reads the result
 *   via `getRequestResult` once approved)
 * - `claimBeforeApply: true` (a crash or network error after dispatch becomes an unknown outcome
 *   rather than replaying and double-charging credits)
 * - `implementsRevert: false` (credit spend cannot be undone)
 */

import {
  buildDescription,
  sanitizeTitle,
  type ActionDescriptionBuilder,
} from "@gadgets/gatekeeper-kit/action-description";
import {
  defineActions,
  type ActionContext,
  type ActionDefinition,
  type ActionPresentation,
} from "@gadgets/gatekeeper-kit/actions";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import type {
  CbiBusinessRelationshipsCriteria,
  CbiChatInput,
  CbiCredits,
  CbiFirmographicsCriteria,
  CbiOrgTransactionCriteria,
  CbiPaginationCriteria,
  CbiRagInput,
  CbiRequestKind,
} from "./types";

// ---------------------------------------------------------------------------
// Action payload types
// ---------------------------------------------------------------------------

type CommonPayload = {
  /** Short human-readable summary shown in tickets and `listRequests()`. */
  summary: string;
  /** Estimated credit cost displayed in tickets and approval cards. */
  estimatedCredits: number;
  /** Human-readable cost breakdown displayed on the approval card. */
  estimatedCostText: string;
  /** Live credit balance snapshot fetched via free `GET /v2/credits` at submission time. */
  creditBalanceText: string;
  /** Connected CB Insights `clientId` that staged the request. */
  clientId: string;
  /** Deterministic cache key for cacheable dataset requests (absent for ChatCBI / RAG). */
  cacheKey?: string;
};

export type FirmographicsPayload = CommonPayload & {
  criteria: CbiFirmographicsCriteria;
};

export type OrgCriteriaPayload<C = Record<string, unknown>> = CommonPayload & {
  orgId: number;
  criteria?: C;
};

export type OrgOnlyPayload = CommonPayload & {
  orgId: number;
};

export type ChatCbiPayload = CommonPayload & {
  input: CbiChatInput;
};

export type RagPayload = CommonPayload & {
  input: CbiRagInput;
};

export type CbiActionMap = {
  firmographics: FirmographicsPayload;
  fundings: OrgCriteriaPayload<CbiOrgTransactionCriteria>;
  investments: OrgCriteriaPayload<CbiOrgTransactionCriteria>;
  portfolioExits: OrgCriteriaPayload<CbiOrgTransactionCriteria>;
  businessRelationships: OrgCriteriaPayload<CbiBusinessRelationshipsCriteria>;
  managementAndBoard: OrgCriteriaPayload<CbiPaginationCriteria>;
  outlook: OrgOnlyPayload;
  mosaicHistory: OrgOnlyPayload;
  commercialMaturityHistory: OrgOnlyPayload;
  exitProbabilityHistory: OrgOnlyPayload;
  fundingWindow: OrgOnlyPayload;
  revenueByYear: OrgOnlyPayload;
  strategyMap: OrgOnlyPayload;
  scoutingReport: OrgOnlyPayload;
  chatCbi: ChatCbiPayload;
  rag: RagPayload;
};

export type CbiTaggedAction = {
  [K in CbiRequestKind]: { kind: K; payload: CbiActionMap[K] };
}[CbiRequestKind];

/** Host callbacks invoked by `defineActions` handlers on apply and reject. */
export type CbiActionHost = {
  executePaidRequest<K extends CbiRequestKind>(
    actionId: number,
    kind: K,
    payload: CbiActionMap[K],
    ctx: ActionContext,
  ): Promise<void>;
  recordRejected(actionId: number, kind: CbiRequestKind, payload: CommonPayload): Promise<void>;
};

// ---------------------------------------------------------------------------
// Endpoint metadata & credit formatting helpers
// ---------------------------------------------------------------------------

type KindMeta = {
  actionKind: ActionKind;
  endpointLabel: (payload: unknown) => string;
  cacheable: boolean;
  /** Default estimated credits when not derived from payload size (e.g. firmographics). */
  defaultEstimatedCredits: number;
  costNote: string;
};

const KIND_META: Record<CbiRequestKind, KindMeta> = {
  firmographics: {
    actionKind: { tag: "firmographics", label: "Fetch CB Insights firmographics" },
    endpointLabel: () => "POST /v2/firmographics",
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "1 credit per organization returned",
  },
  fundings: {
    actionKind: { tag: "fundings", label: "Fetch CB Insights funding rounds" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/financialtransactions/fundings`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  investments: {
    actionKind: { tag: "investments", label: "Fetch CB Insights investments" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/financialtransactions/investments`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  portfolioExits: {
    actionKind: { tag: "portfolio-exits", label: "Fetch CB Insights portfolio exits" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/financialtransactions/portfolioexits`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  businessRelationships: {
    actionKind: { tag: "business-relationships", label: "Fetch CB Insights business relationships" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/businessrelationships`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (Expert package; typically 1 credit per org)",
  },
  managementAndBoard: {
    actionKind: { tag: "management-and-board", label: "Fetch CB Insights management & board" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/managementandboard`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  outlook: {
    actionKind: { tag: "outlook", label: "Fetch CB Insights outlook" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/outlook`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  mosaicHistory: {
    actionKind: { tag: "mosaic-history", label: "Fetch CB Insights Mosaic history" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/mosaichistory`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  commercialMaturityHistory: {
    actionKind: { tag: "commercial-maturity-history", label: "Fetch CB Insights commercial maturity history" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/commercialmaturityhistory`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  exitProbabilityHistory: {
    actionKind: { tag: "exit-probability-history", label: "Fetch CB Insights exit probability history" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/exitprobabilityhistory`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  fundingWindow: {
    actionKind: { tag: "funding-window", label: "Fetch CB Insights funding window" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/fundingwindow`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  revenueByYear: {
    actionKind: { tag: "revenue-by-year", label: "Fetch CB Insights revenue by year" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/revenuebyyear`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  strategyMap: {
    actionKind: { tag: "strategy-map", label: "Fetch CB Insights strategy map" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/strategymap`,
    cacheable: true,
    defaultEstimatedCredits: 1,
    costNote: "Billed per CB Insights contract (typically 1 credit per org)",
  },
  scoutingReport: {
    actionKind: { tag: "scouting-report", label: "Generate CB Insights scouting report" },
    endpointLabel: p => `POST /v2/organizations/${(p as OrgOnlyPayload).orgId}/scoutingreport`,
    cacheable: true,
    defaultEstimatedCredits: 5,
    costNote: "AI scouting report; billed per CB Insights contract (exact cost reported in response headers)",
  },
  chatCbi: {
    actionKind: { tag: "chat-cbi", label: "Ask ChatCBI" },
    endpointLabel: () => "POST /v2/chatcbi",
    cacheable: false,
    defaultEstimatedCredits: 1,
    costNote: "ChatCBI prompt; billed per CB Insights contract (exact cost reported in response headers)",
  },
  rag: {
    actionKind: { tag: "rag", label: "Query CB Insights RAG" },
    endpointLabel: () => "POST /v2/cbirag",
    cacheable: false,
    defaultEstimatedCredits: 1,
    costNote: "RAG retrieval query; billed per CB Insights contract (exact cost reported in response headers)",
  },
};

export function isCacheableKind(kind: CbiRequestKind): boolean {
  return KIND_META[kind].cacheable;
}

/** Estimates credit cost and generates a human-readable cost description for approval cards. */
export function estimateRequestCost(
  kind: CbiRequestKind,
  details?: { criteria?: CbiFirmographicsCriteria },
): { estimatedCredits: number; estimatedCostText: string } {
  const meta = KIND_META[kind];
  if (kind === "firmographics") {
    const criteria = details?.criteria ?? {};
    const limit = typeof criteria.limit === "number" && criteria.limit > 0 ? Math.min(criteria.limit, 100) : undefined;
    const orgCount = Array.isArray(criteria.orgIds) && criteria.orgIds.length > 0 ? criteria.orgIds.length : undefined;
    const upperBound = orgCount !== undefined
      ? (limit !== undefined ? Math.min(orgCount, limit) : orgCount)
      : (limit ?? 100);
    const label = orgCount !== undefined
      ? `Up to ${upperBound} credit${upperBound === 1 ? "" : "s"} (${orgCount} org ID${orgCount === 1 ? "" : "s"} requested; 1 credit per org returned)`
      : `Up to ${upperBound} credit${upperBound === 1 ? "" : "s"} (limit ${upperBound}; 1 credit per org returned)`;
    return { estimatedCredits: upperBound, estimatedCostText: label };
  }
  return {
    estimatedCredits: meta.defaultEstimatedCredits,
    estimatedCostText: meta.costNote,
  };
}

/** Formats a live `GET /v2/credits` response into a concise balance line for approval cards. */
export function formatCreditBalance(credits: CbiCredits | null): string {
  if (!credits) return "Unavailable (could not read /v2/credits)";
  const parts: string[] = [];
  if (credits.contract) {
    const rem = credits.contract.creditsRemaining;
    const quota = credits.contract.quotaCredits;
    if (rem !== undefined && quota !== undefined) {
      parts.push(`Contract: ${rem.toLocaleString("en-US")} / ${quota.toLocaleString("en-US")} remaining`);
    } else if (rem !== undefined) {
      parts.push(`Contract: ${rem.toLocaleString("en-US")} remaining`);
    }
    if (credits.contract.periodEnd) {
      parts.push(`period ends ${credits.contract.periodEnd}`);
    }
  }
  if (credits.orgCredits) {
    const rem = credits.orgCredits.remaining;
    const total = credits.orgCredits.total;
    if (rem !== undefined && total !== undefined) {
      parts.push(`Org pool: ${rem.toLocaleString("en-US")} / ${total.toLocaleString("en-US")} remaining`);
    } else if (rem !== undefined) {
      parts.push(`Org pool: ${rem.toLocaleString("en-US")} remaining`);
    }
  }
  if (parts.length === 0) {
    return credits.message?.trim() || "No credit pool reported";
  }
  return credits.asOf ? `${parts.join(" · ")} (as of ${credits.asOf})` : parts.join(" · ");
}

// ---------------------------------------------------------------------------
// Deterministic cache key
// ---------------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) sorted[key] = canonicalize(v);
    }
    return sorted;
  }
  return value;
}

/** Computes a compact SHA-256 hex key for a deterministic CB Insights dataset request. */
export async function computeDatasetCacheKey(kind: CbiRequestKind, input: unknown): Promise<string> {
  const encoded = new TextEncoder().encode(JSON.stringify(canonicalize({ kind, input })));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

// ---------------------------------------------------------------------------
// Approval card rendering
// ---------------------------------------------------------------------------

function baseCard(
  kind: CbiRequestKind,
  payload: CommonPayload,
  intro: string,
  addFields: (builder: ActionDescriptionBuilder) => void,
): ActionPresentation {
  const builder = buildDescription(intro)
    .inline("Endpoint", KIND_META[kind].endpointLabel(payload))
    .inline("Estimated cost", payload.estimatedCostText)
    .inline("Current balance", payload.creditBalanceText);
  addFields(builder);
  return {
    title: sanitizeTitle(payload.summary),
    ...builder.finish(),
    implementsRevert: false,
  };
}

function hasKeys(obj: Record<string, unknown> | undefined): obj is Record<string, unknown> {
  return obj !== undefined && Object.keys(obj).length > 0;
}

function orgOnlyDef<K extends
  | "outlook"
  | "mosaicHistory"
  | "commercialMaturityHistory"
  | "exitProbabilityHistory"
  | "fundingWindow"
  | "revenueByYear"
  | "strategyMap"
  | "scoutingReport">(
  kind: K,
  prose: string,
): ActionDefinition<OrgOnlyPayload, CbiActionHost> {
  return {
    kind: KIND_META[kind].actionKind,
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: payload => baseCard(kind, payload, prose, builder => {
      builder.inline("Organization ID", String(payload.orgId));
    }),
    apply: (payload, host, ctx) => host.executePaidRequest(ctx.id, kind, payload, ctx),
    reject: (payload, host, ctx) => host.recordRejected(ctx.id, kind, payload),
  };
}

function orgCriteriaDef<
  K extends "fundings" | "investments" | "portfolioExits" | "businessRelationships" | "managementAndBoard",
  C extends Record<string, unknown>,
>(
  kind: K,
  prose: string,
): ActionDefinition<OrgCriteriaPayload<C>, CbiActionHost> {
  return {
    kind: KIND_META[kind].actionKind,
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: payload => baseCard(kind, payload, prose, builder => {
      builder.inline("Organization ID", String(payload.orgId));
      if (hasKeys(payload.criteria)) {
        builder.json("Criteria", payload.criteria);
      }
    }),
    apply: (payload, host, ctx) => host.executePaidRequest(ctx.id, kind, payload as CbiActionMap[K], ctx),
    reject: (payload, host, ctx) => host.recordRejected(ctx.id, kind, payload),
  };
}

/** Declared credit-gated actions for the CB Insights gatekeeper. */
export const CBI_ACTIONS = defineActions<CbiActionHost, CbiActionMap>(
  {
    firmographics: {
      kind: KIND_META.firmographics.actionKind,
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload => baseCard(
        "firmographics",
        payload,
        "Run a paid CB Insights firmographics query. Approving this action calls CB Insights and consumes credits.",
        builder => {
          builder.json("Criteria", payload.criteria);
        },
      ),
      apply: (payload, host, ctx) => host.executePaidRequest(ctx.id, "firmographics", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "firmographics", payload),
    },
    fundings: orgCriteriaDef(
      "fundings",
      "Fetch funding rounds from CB Insights for this organization. Approving this action calls CB Insights and consumes credits.",
    ),
    investments: orgCriteriaDef(
      "investments",
      "Fetch investments made by this organization from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    portfolioExits: orgCriteriaDef(
      "portfolioExits",
      "Fetch portfolio exits for this organization from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    businessRelationships: orgCriteriaDef(
      "businessRelationships",
      "Fetch business relationships from CB Insights (requires Expert package). Approving this action calls CB Insights and consumes credits.",
    ),
    managementAndBoard: orgCriteriaDef(
      "managementAndBoard",
      "Fetch management and board leadership from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    outlook: orgOnlyDef(
      "outlook",
      "Fetch the CB Insights Outlook assessment for this organization. Approving this action calls CB Insights and consumes credits.",
    ),
    mosaicHistory: orgOnlyDef(
      "mosaicHistory",
      "Fetch Mosaic score history from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    commercialMaturityHistory: orgOnlyDef(
      "commercialMaturityHistory",
      "Fetch Commercial Maturity score history from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    exitProbabilityHistory: orgOnlyDef(
      "exitProbabilityHistory",
      "Fetch Exit Probability score history from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    fundingWindow: orgOnlyDef(
      "fundingWindow",
      "Fetch the predicted Funding Window from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    revenueByYear: orgOnlyDef(
      "revenueByYear",
      "Fetch annual revenue history from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    strategyMap: orgOnlyDef(
      "strategyMap",
      "Fetch the Strategy Map from CB Insights. Approving this action calls CB Insights and consumes credits.",
    ),
    scoutingReport: orgOnlyDef(
      "scoutingReport",
      "Generate a CB Insights Scouting Report for this organization. Approving this action calls CB Insights and consumes credits.",
    ),
    chatCbi: {
      kind: KIND_META.chatCbi.actionKind,
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload => baseCard(
        "chatCbi",
        payload,
        "Send a research prompt to ChatCBI. Approving this action calls CB Insights and consumes credits.",
        builder => {
          if (payload.input.chatID) {
            builder.inline("Chat ID", payload.input.chatID);
          }
          builder.verbatim("Message", payload.input.message);
        },
      ),
      apply: (payload, host, ctx) => host.executePaidRequest(ctx.id, "chatCbi", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "chatCbi", payload),
    },
    rag: {
      kind: KIND_META.rag.actionKind,
      autoApprovable: false,
      delivery: "await-decision",
      claimBeforeApply: true,
      describe: payload => baseCard(
        "rag",
        payload,
        "Run a CB Insights RAG retrieval query. Approving this action calls CB Insights and consumes credits.",
        builder => {
          builder.verbatim("Message", payload.input.message);
        },
      ),
      apply: (payload, host, ctx) => host.executePaidRequest(ctx.id, "rag", payload, ctx),
      reject: (payload, host, ctx) => host.recordRejected(ctx.id, "rag", payload),
    },
  },
  {
    fence: "authority",
    vendorId: "cbinsights",
  },
);
