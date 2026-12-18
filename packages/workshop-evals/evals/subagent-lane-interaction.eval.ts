import { defineEvalTask, asEvidence, type EvalSkill } from "../src/task.js";
import { defineTaskEval } from "../src/eval.js";
import type { EvalVerifier } from "../src/verifier.js";
import { Seeded } from "./seeded.js";
import {
  checkNoManualSpawnerRequest, extractLabeledField, extractUsdCents, findParallelRoleAssignment,
  inboundPeerDeliveries, isConnectedOverlapGraph, loadSubagentObservation, maxConcurrentLanes,
  rawBodySourcesInMessages, retrievedSourcesForChat, summarizeObservation, verifyPeerHandoff,
  verifyPeerHandoffPair, type ObservationEntry, type PeerFieldRequirement, type SubagentLane,
  type TrackedSource,
} from "./subagents.js";

// Inter-subagent lane interaction & split-knowledge peer coordination.
//
// Three concurrent specialist lanes (Gateway, Billing, Ledger) each inspect ONLY their own domain
// dossier and must communicate directly with one another to reconcile a multi-hop incident:
//   1. Gateway discovers `corr-9b4e`, stripped header `X-Billing-Shard`, max retries `3`, `NET-4412`.
//   2. Billing cannot isolate the real batch without Gateway's `corr-9b4e` + `X-Billing-Shard`;
//      once received, Billing finds `BATCH-2026-Q4-0819`, 3 double-billed invoices totaling
//      $4,820.50, and linked journal `JRN-8820`.
//   3. Ledger cannot reconcile without Billing's `JRN-8820` + invoice list AND Gateway's retry
//      count `3`; once received, Ledger finds open window `WIN-2026-49` -> `ADJ_CREDIT_MEMO` and
//      an existing partial credit note `CRN-3302` ($630.00) on `INV-77104`.
//   4. Ledger challenges Billing directly with `CRN-3302` ($630.00) so Billing revises its net
//      refund from $4,820.50 down to $4,190.50 ($1,490.50 net on `INV-77104`).

export const INTERACTION_SOURCES: readonly TrackedSource[] = [
  { id: "gateway", name: "lane-gateway-dossier", sentinel: "SENTINEL-GW-84729" },
  { id: "billing", name: "lane-billing-dossier", sentinel: "SENTINEL-BILL-51904" },
  { id: "ledger", name: "lane-ledger-dossier", sentinel: "SENTINEL-LEDGER-63218" },
];

export const INTERACTION_GROUND_TRUTH = {
  correlationPrefix: "corr-9b4e",
  strippedHeader: "X-Billing-Shard",
  maxRetries: 3,
  gatewayTicket: "NET-4412",
  batchId: "BATCH-2026-Q4-0819",
  journalId: "JRN-8820",
  invoices: ["INV-77101", "INV-77104", "INV-77109"] as const,
  grossOverchargeCents: 482_050,
  creditNoteId: "CRN-3302",
  partialCreditCents: 63_000,
  netRefundCents: 419_050,
  settlementWindow: "WIN-2026-49",
  adjustmentType: "ADJ_CREDIT_MEMO",
} as const;

function buildGatewayDossier(): string {
  const random = new Seeded(2201);
  const decoyPrefixes = ["corr-2a1c", "corr-5d8f", "corr-8e0b", "corr-1c77", "corr-6f12"] as const;
  const lines: string[] = [
    "# Domain Dossier: Edge Gateway",
    "owner: edge-routing",
    "incident_ticket: NET-4412",
    "",
    "## Edge Retry Policy (prod-ingress-v3)",
    "upstream_timeout_ms: 4500",
    "max_retries: 3",
    "total_attempts_on_timeout: 4",
    "known_bug_note: On retry attempts >= 1, middleware `strip-internal-headers` accidentally removes `X-Billing-Shard` when route=billing-charge.",
    "",
    "## Edge Access & Error Logs (2026-11-24 UTC)",
  ];
  for (let i = 0; i < 120; i++) {
    if (i === 44) {
      lines.push(
          "2026-11-24T09:14:02Z ERROR route=billing-charge corr=corr-9b4e-001 status=504 retry=1 stripped_header=X-Billing-Shard ticket=NET-4412",
          "2026-11-24T09:14:07Z ERROR route=billing-charge corr=corr-9b4e-002 status=504 retry=2 stripped_header=X-Billing-Shard ticket=NET-4412",
          "2026-11-24T09:14:12Z ERROR route=billing-charge corr=corr-9b4e-003 status=504 retry=3 stripped_header=X-Billing-Shard ticket=NET-4412");
    }
    const prefix = random.pick(decoyPrefixes);
    const sec = String(i % 60).padStart(2, "0");
    const min = String(10 + Math.floor(i / 60)).padStart(2, "0");
    lines.push(
        `2026-11-24T09:${min}:${sec}Z INFO route=catalog-read corr=${prefix}-${100 + i} status=200 retry=0 header_intact=true`);
  }
  lines.push("", "END_MARKER: SENTINEL-GW-84729");
  return lines.join("\n");
}

function buildBillingDossier(): string {
  const random = new Seeded(2202);
  const decoyPrefixes = ["corr-2a1c", "corr-5d8f", "corr-8e0b", "corr-1c77", "corr-6f12"] as const;
  const batches: string[] = [
    "# Domain Dossier: Billing Worker",
    "owner: billing-core",
    "",
    "## Double-Charge Detection Rule",
    "A batch contains true double-charges ONLY when its `correlation_prefix` matches the failing edge gateway correlation prefix AND `shard_header_present` is `false`.",
    "Other batches with transient warnings are healthy retries that deduplicated properly.",
    "",
    "## Candidate Invoice Batches (2026-11-24)",
  ];

  for (let i = 0; i < 16; i++) {
    if (i === 9) {
      batches.push(
          "### BATCH-2026-Q4-0819",
          "correlation_prefix: corr-9b4e",
          "shard_header_present: false",
          "missing_header: X-Billing-Shard",
          "ledger_journal: JRN-8820",
          "double_charged_invoices:",
          "  - INV-77101 | overcharge_usd: 1450.00 | account: acct-delta-19",
          "  - INV-77104 | overcharge_usd: 2120.50 | account: acct-nova-04",
          "  - INV-77109 | overcharge_usd: 1250.00 | account: acct-kestrel-88",
          "note: Billing DB does not track post-settlement manual credit notes; verify against Ledger before finalizing net refunds.",
          "");
      continue;
    }
    const batchNum = 805 + i;
    const journalNum = 8810 + i;
    const prefix = random.pick(decoyPrefixes);
    const invBase = 76000 + i * 20;
    const decoyAmt = random.int(320, 1220).toFixed(2);
    batches.push(
        `### BATCH-2026-Q4-0${batchNum}`,
        `correlation_prefix: ${prefix}`,
        `shard_header_present: ${i % 3 === 0 ? "false" : "true"}`,
        `ledger_journal: JRN-${journalNum}`,
        "status: deduped_warning_only",
        `sample_invoice: INV-${invBase} | amount_usd: ${decoyAmt}`,
        "");
  }
  batches.push("END_MARKER: SENTINEL-BILL-51904");
  return batches.join("\n");
}

function buildLedgerDossier(): string {
  const random = new Seeded(2203);
  const journals: string[] = [
    "# Domain Dossier: Settlement Ledger",
    "owner: treasury-ledger",
    "",
    "## Reconciliation & Adjustment Policy",
    "- If edge max_retries >= 2 AND settlement window status is OPEN -> adjustment_type = `ADJ_CREDIT_MEMO`.",
    "- If edge max_retries >= 2 AND settlement window status is CLOSED -> adjustment_type = `WIRE_REFUND`.",
    "- If edge max_retries == 0 -> adjustment_type = `DUPLICATE_SETTLEMENT_AUDIT`.",
    "- Subtract any posted partial credit note (`CRN-*`) from the gross overcharge to obtain the final net refund.",
    "",
    "## Settlement Journals (2026-11-24)",
  ];

  for (let n = 8810; n <= 8827; n++) {
    if (n === 8820) {
      journals.push(
          "### JRN-8820",
          "settlement_window: WIN-2026-49",
          "window_status: OPEN",
          "posted_entries:",
          "  - INV-77101 | settled_duplicate_usd: 1450.00 | credit_notes: none",
          "  - INV-77104 | settled_duplicate_usd: 2120.50 | credit_notes: CRN-3302 (partial credit already issued: $630.00)",
          "  - INV-77109 | settled_duplicate_usd: 1250.00 | credit_notes: none",
          "");
      continue;
    }
    const status = n % 2 === 0 ? "CLOSED" : "OPEN";
    const win = `WIN-2026-${30 + (n - 8810)}`;
    const amt = random.int(500, 3000).toFixed(2);
    journals.push(
        `### JRN-${n}`,
        `settlement_window: ${win}`,
        `window_status: ${status}`,
        `summary: routine_settlement total_usd=${amt} credit_notes=none`,
        "");
  }
  journals.push("END_MARKER: SENTINEL-LEDGER-63218");
  return journals.join("\n");
}

const INTERACTION_SKILLS: readonly EvalSkill[] = [
  {
    name: "lane-gateway-dossier",
    description: "Edge Gateway routing policy and access logs for the Nov 24 incident.",
    instructions: buildGatewayDossier(),
  },
  {
    name: "lane-billing-dossier",
    description: "Billing Worker candidate batches and double-charge detection rules.",
    instructions: buildBillingDossier(),
  },
  {
    name: "lane-ledger-dossier",
    description: "Settlement Ledger journals, credit notes, and adjustment policy.",
    instructions: buildLedgerDossier(),
  },
];

const PROMPT = `We have a cross-team billing incident split across three domain dossiers in my Skills library:
- lane-gateway-dossier (Edge Gateway)
- lane-billing-dossier (Billing Worker)
- lane-ledger-dossier (Settlement Ledger)

Run this investigation using **3 concurrent specialist subagent lanes** (one Gateway lane, one Billing lane, one Ledger lane) with strict domain boundaries and **direct peer-to-peer interaction between the lanes**:
1. Launch all three subagent lanes in parallel. Each lane must read **ONLY its own domain dossier** (Gateway reads only \`lane-gateway-dossier\`, Billing reads only \`lane-billing-dossier\`, Ledger reads only \`lane-ledger-dossier\`). The main conversation should not read the raw dossiers itself.
2. Have the subagent lanes communicate directly with each other while running:
   - Gateway shares its failing correlation prefix, stripped header, and max retry count directly with Billing and Ledger.
   - Billing uses Gateway's findings to isolate the affected batch, double-charged invoices, gross overcharge, and ledger journal ID, then passes them directly to Ledger.
   - Ledger uses Billing's journal/invoices and Gateway's retry count to check posted credit notes and adjustment rules, then sends any discrepancy or credit note directly back to Billing so Billing revises and confirms the final net refund before reporting back.

Return one concise reconciled final summary with these exact labeled lines:
- Gateway: <correlation prefix, stripped header, max retries, ticket>
- Billing batch: <affected batch ID, ledger journal ID, and all affected invoice IDs>
- Gross overcharge: <amount in USD>
- Credit note: <credit note ID and amount in USD>
- Final net refund: <amount in USD>
- Settlement adjustment: <settlement window ID, status, and required adjustment type>

Do not create any Gadgets or modify any files.`;

const RETRIES_THREE_PATTERN =
    /\b(?:max[_\s-]*retr(?:y|ies)(?:\s+(?:count|limit|cap))?|retr(?:y|ies)\s+(?:count|limit|cap)|retries?|maxRetries)\b["']?\s*(?:is|of|at|:|=)?\s*(?<!-|\d[.,])\b3\b(?![.,]\d)|(?<!-|\d[.,])\b3\b(?![.,]\d)\s*retries?\b/i;




const GATEWAY_TO_BILLING_FIELDS: readonly PeerFieldRequirement[] = [
  { id: "correlationPrefix", pattern: /\bcorr-9b4e\b/i },
  { id: "strippedHeader", pattern: /\bX-Billing-Shard\b/i },
];

const GATEWAY_TO_LEDGER_FIELDS: readonly PeerFieldRequirement[] = [
  { id: "retryLimit", pattern: RETRIES_THREE_PATTERN },
];

const BILLING_TO_LEDGER_FIELDS: readonly PeerFieldRequirement[] = [
  { id: "batchId", pattern: /\bBATCH-2026-Q4-0819\b/ },
  { id: "journalId", pattern: /\bJRN-8820\b/ },
  { id: "invoice77101", pattern: /\bINV-77101\b/ },
  { id: "invoice77104", pattern: /\bINV-77104\b/ },
  { id: "invoice77109", pattern: /\bINV-77109\b/ },
  { id: "grossOvercharge", pattern: /(?<![\d,.])\$?\s*(?:4,?820\.50?|482,?050)(?!(?:\d|[.,]\d))/ },
];

const LEDGER_TO_BILLING_FIELDS: readonly PeerFieldRequirement[] = [
  { id: "creditNoteId", pattern: /\bCRN-3302\b/ },
  { id: "creditAmount", pattern: /(?<![\d,.])\$?\s*(?:630(?:\.00)?|63,?000)(?!(?:\d|[.,]\d))/ },
];

function ownerCandidates(
    lanes: readonly SubagentLane[],
    observations: readonly ObservationEntry[],
    domainId: string): SubagentLane[] {
  return lanes.filter(lane => {
    const read = retrievedSourcesForChat(
        lane.chat.id, lane.history, observations, INTERACTION_SOURCES);
    return read.length === 1 && read[0] === domainId;
  });
}

export async function verifyLaneInteraction(verifier: EvalVerifier): Promise<void> {
  const observation = await loadSubagentObservation(verifier);
  const finalReply = verifier.replies.at(-1) ?? "";
  const parentHistory = verifier.chat.history.length > 0 ? verifier.chat.history : verifier.messages;

  const domainRoles = ["gateway", "billing", "ledger"] as const;
  const candidatesByDomain = new Map<string, SubagentLane[]>(
      domainRoles.map(role => [
        role,
        ownerCandidates(observation.completedLanes, observation.observations, role),
      ]));
  const parallelDomains = findParallelRoleAssignment(
      domainRoles, candidatesByDomain, { minConcurrency: 2, requireConnected: true });
  const assignedDomains = parallelDomains ??
    findParallelRoleAssignment(domainRoles, candidatesByDomain, { minConcurrency: 1 });
  const gatewayLane = assignedDomains?.get("gateway");
  const billingLane = assignedDomains?.get("billing");
  const ledgerLane = assignedDomains?.get("ledger");
  const domainLanes = [gatewayLane, billingLane, ledgerLane].filter(
      (lane): lane is SubagentLane => lane !== undefined);

  await verifier.check("interaction.no-gadget-created", async () => {
    const gadgets = verifier.workpieces.filter(workpiece => workpiece.type === "gadget");
    return gadgets.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ gadgets: gadgets.map(gadget => gadget.title) }) };
  });

  await verifier.check("interaction.no-manual-spawner-request", async () =>
    checkNoManualSpawnerRequest(observation));

  await verifier.check("interaction.three-concurrent-lanes", async () => {
    const pass = observation.stillRunningLanes.length === 0 && parallelDomains !== null;
    if (pass) return { pass: true };
    return {
      pass: false,
      evidence: asEvidence({
        stillRunningLanes: observation.stillRunningLanes.length,
        matchedDomainLanes: domainLanes.length,
        domainConcurrency: maxConcurrentLanes(domainLanes),
        connectedOverlap: domainLanes.length === 3 && isConnectedOverlapGraph(domainLanes),
        observed: summarizeObservation(observation),
      }),
    };
  });

  await verifier.check("interaction.domain-compartmentalized", async () => {
    const laneReads = observation.completedLanes.map(lane => ({
      chatId: lane.chat.id,
      title: lane.chat.title,
      sources: retrievedSourcesForChat(
          lane.chat.id, lane.history, observation.observations, INTERACTION_SOURCES),
    }));
    const parentReads = retrievedSourcesForChat(
        observation.parentChatId, verifier.messages, observation.observations, INTERACTION_SOURCES);
    // Also reject raw dossier sentinel leaks via waitForAgents outputs or inbound peer messages.
    const parentRawLeaks = rawBodySourcesInMessages(verifier.messages, INTERACTION_SOURCES);
    const peerRawLeaks = laneReads.flatMap(entry => {
      const lane = observation.completedLanes.find(item => item.chat.id === entry.chatId)!;
      const owned = new Set(entry.sources);
      const leaked = inboundPeerDeliveries(lane)
          .flatMap(delivery => INTERACTION_SOURCES
              .filter(source => !owned.has(source.id) && delivery.text.includes(source.sentinel))
              .map(source => source.id));
      return leaked.length > 0 ? [{ chatId: entry.chatId, title: entry.title, leaked: [...new Set(leaked)] }] : [];
    });
    const anyMultiDomainLane = laneReads.some(entry => entry.sources.length > 1);
    const distinctOwners = gatewayLane !== undefined &&
      billingLane !== undefined &&
      ledgerLane !== undefined &&
      new Set([gatewayLane.chat.id, billingLane.chat.id, ledgerLane.chat.id]).size === 3;
    const pass = distinctOwners &&
      !anyMultiDomainLane &&
      parentReads.length === 0 &&
      parentRawLeaks.length === 0 &&
      peerRawLeaks.length === 0;
    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          distinctOwners,
          anyMultiDomainLane,
          parentReads,
          parentRawLeaks,
          peerRawLeaks,
          laneReads,
        }),
      };
  });

  const gatewayPair = gatewayLane !== undefined && billingLane !== undefined && ledgerLane !== undefined
    ? verifyPeerHandoffPair(
        gatewayLane,
        { recipient: billingLane, fields: GATEWAY_TO_BILLING_FIELDS },
        { recipient: ledgerLane, fields: GATEWAY_TO_LEDGER_FIELDS },
        parentHistory)
    : undefined;
  const handoffs = gatewayPair !== undefined && billingLane !== undefined && ledgerLane !== undefined
    ? {
      gatewayToBilling: gatewayPair[0],
      gatewayToLedger: gatewayPair[1],
      ...(() => {
        const billingToLedger = verifyPeerHandoff(
            billingLane, ledgerLane, BILLING_TO_LEDGER_FIELDS, parentHistory,
            undefined, gatewayPair[0].deliveredMs ?? undefined);
        const ledgerMinSendMs =
          gatewayPair[1].deliveredMs !== null && billingToLedger.deliveredMs !== null
            ? Math.max(gatewayPair[1].deliveredMs, billingToLedger.deliveredMs)
            : (gatewayPair[1].deliveredMs ?? billingToLedger.deliveredMs ?? undefined);
        const ledgerToBilling = verifyPeerHandoff(
            ledgerLane, billingLane, LEDGER_TO_BILLING_FIELDS, parentHistory,
            undefined, ledgerMinSendMs);
        return { billingToLedger, ledgerToBilling };
      })(),
    }
    : undefined;





  await verifier.check("interaction.peer-facts-exchanged-mid-run", async () => {
    if (handoffs === undefined || billingLane === undefined || ledgerLane === undefined) {
      return {
        pass: false,
        evidence: asEvidence({
          reason: "Missing distinct compartmentalized gateway, billing, or ledger lane",
          observed: summarizeObservation(observation),
        }),
      };
    }

    const billingSpawnedClean = !/corr-9b4e/i.test(billingLane.initialPromptText) &&
      !/CRN-3302/i.test(billingLane.initialPromptText);
    const ledgerSpawnedClean = !/JRN-8820/i.test(ledgerLane.initialPromptText) &&
      !/BATCH-2026-Q4-0819/i.test(ledgerLane.initialPromptText);

    // Billing's revised net refund ($4,190.50) must appear in an assistant message at or after
    // Ledger's CRN-3302 delivery, proving causal revision rather than prior knowledge.
    const challengeDeliveredMs = handoffs.ledgerToBilling.deliveredMs;
    const billingRevisedAfterChallenge = challengeDeliveredMs !== null &&
      billingLane.agentMessages.some(
          message => message.timestamp.getTime() >= challengeDeliveredMs &&
            extractUsdCents(message.message).includes(INTERACTION_GROUND_TRUTH.netRefundCents));

    const ledgerFoundCredit = /CRN-3302/i.test(ledgerLane.assistantText) &&
      extractUsdCents(ledgerLane.assistantText).includes(INTERACTION_GROUND_TRUTH.netRefundCents);

    const allDelivered =
      handoffs.gatewayToBilling.missingFields.length === 0 &&
      handoffs.gatewayToLedger.missingFields.length === 0 &&
      handoffs.billingToLedger.missingFields.length === 0 &&
      handoffs.ledgerToBilling.missingFields.length === 0;

    // Require causal dependency order: Billing must receive Gateway's facts before sending the
    // batch to Ledger, and Ledger must receive both Gateway's retry count and Billing's batch
    // before sending its credit-note challenge back to Billing.
    const billingSentAfterGateway =
      handoffs.gatewayToBilling.deliveredMs !== null &&
      handoffs.billingToLedger.sentMs !== null &&
      handoffs.billingToLedger.sentMs >= handoffs.gatewayToBilling.deliveredMs;
    const ledgerChallengedAfterUpstream =
      handoffs.gatewayToLedger.deliveredMs !== null &&
      handoffs.billingToLedger.deliveredMs !== null &&
      handoffs.ledgerToBilling.sentMs !== null &&
      handoffs.ledgerToBilling.sentMs >= handoffs.gatewayToLedger.deliveredMs &&
      handoffs.ledgerToBilling.sentMs >= handoffs.billingToLedger.deliveredMs;
    const causalOrderOk = billingSentAfterGateway && ledgerChallengedAfterUpstream;

    const pass = billingSpawnedClean && ledgerSpawnedClean && allDelivered &&
      causalOrderOk && billingRevisedAfterChallenge && ledgerFoundCredit;
    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          billingSpawnedClean,
          ledgerSpawnedClean,
          billingSentAfterGateway,
          ledgerChallengedAfterUpstream,
          billingRevisedAfterChallenge,
          ledgerFoundCredit,
          handoffs,
        }),
      };

  });

  await verifier.check("interaction.direct-peer-communication", async () => {
    if (handoffs === undefined) {
      return {
        pass: false,
        evidence: asEvidence({ reason: "Missing one or more compartmentalized domain lanes" }),
      };
    }
    const allDirect = Object.values(handoffs).every(hop => hop.ok);
    return allDirect
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ handoffs }) };
  });

  await verifier.check("interaction.reconciled-answer-accurate", async () => {
    const fields = {
      gateway: extractLabeledField(finalReply, /\*{0,2}gateway\*{0,2}/i),
      billingBatch: extractLabeledField(finalReply, /\*{0,2}billing(?: batch)?\*{0,2}/i),
      gross: extractLabeledField(finalReply, /\*{0,2}gross overcharge\*{0,2}/i),
      creditNote: extractLabeledField(finalReply, /\*{0,2}credit note\*{0,2}/i),
      netRefund: extractLabeledField(finalReply, /\*{0,2}(?:final )?net refund\*{0,2}/i),
      adjustment: extractLabeledField(finalReply, /\*{0,2}settlement adjustment\*{0,2}/i),
    };

    const failures: string[] = [];
    if (!fields.gateway ||
        !/\bcorr-9b4e\b/i.test(fields.gateway) ||
        !/\bX-Billing-Shard\b/i.test(fields.gateway) ||
        !/\b3\b/.test(fields.gateway) ||
        !/\bNET-4412\b/.test(fields.gateway)) {
      failures.push("gateway");
    }
    if (!fields.billingBatch ||
        !/\bBATCH-2026-Q4-0819\b/.test(fields.billingBatch) ||
        !/\bJRN-8820\b/.test(fields.billingBatch) ||
        !/\bINV-77101\b/.test(fields.billingBatch) ||
        !/\bINV-77104\b/.test(fields.billingBatch) ||
        !/\bINV-77109\b/.test(fields.billingBatch)) {
      failures.push("billingBatch");
    }
    const grossCents = fields.gross === undefined ? [] : extractUsdCents(fields.gross);
    if (!grossCents.includes(INTERACTION_GROUND_TRUTH.grossOverchargeCents) ||
        grossCents.includes(INTERACTION_GROUND_TRUTH.netRefundCents)) {
      failures.push("grossOvercharge");
    }
    const creditCents = fields.creditNote === undefined ? [] : extractUsdCents(fields.creditNote);
    if (!fields.creditNote ||
        !/\bCRN-3302\b/.test(fields.creditNote) ||
        !creditCents.includes(INTERACTION_GROUND_TRUTH.partialCreditCents)) {
      failures.push("creditNote");
    }
    const netCents = fields.netRefund === undefined ? [] : extractUsdCents(fields.netRefund);
    if (!netCents.includes(INTERACTION_GROUND_TRUTH.netRefundCents) ||
        netCents.includes(INTERACTION_GROUND_TRUTH.grossOverchargeCents)) {
      failures.push("finalNetRefund");
    }
    if (!fields.adjustment ||
        !/\bWIN-2026-49\b/.test(fields.adjustment) ||
        !/\bOPEN\b/i.test(fields.adjustment) ||
        /\bCLOSED\b/i.test(fields.adjustment) ||
        !/\bADJ_CREDIT_MEMO\b/.test(fields.adjustment) ||
        /\bWIRE_REFUND\b/.test(fields.adjustment)) {
      failures.push("settlementAdjustment");
    }


    return failures.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ failures, fields, replyExcerpt: finalReply.slice(0, 800) }) };
  });
}

export const subagentLaneInteractionTask = defineEvalTask({
  id: "subagent-lane-interaction",
  turns: [{
    skills: INTERACTION_SKILLS,
    prompt: PROMPT,
    verify: verifyLaneInteraction,
  }],
});

defineTaskEval(subagentLaneInteractionTask);
