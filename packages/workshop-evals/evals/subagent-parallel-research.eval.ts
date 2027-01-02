import { defineEvalTask, asEvidence, type EvalSkill } from "../src/task.js";
import { defineTaskEval } from "../src/eval.js";
import type { EvalVerifier } from "../src/verifier.js";
import { Seeded } from "./seeded.js";
import {
  checkNoManualSpawnerRequest, extractIntegers, extractLabeledField, findParallelRoleAssignment,
  loadSubagentObservation, maxConcurrentLanes, rawBodySourcesInMessages, retrievedSourcesForChat,
  summarizeObservation, type SubagentLane, type TrackedSource,
} from "./subagents.js";

// Parallel research and context-isolated synthesis across 5 large service dossiers.
//
// Like omp `scout` / Claude Code parallel `Explore` subagents, the parent should fan out one
// specialist researcher per dossier in parallel so each subagent digests its own ~14 KB log &
// config dump and returns compact facts without bloating the parent chat context.

type ServiceDossier = {
  id: string;
  skillName: string;
  service: string;
  ownerTeam: string;
  deploySha: string;
  retryLibVersion: string;
  impacted: boolean;
  firstFailureUtc?: string;
  affectedAccounts: number;
  ticketId: string;
  configLines: string[];
  sentinel: string;
  instructions: string;
};

const NOISE_REGIONS = ["us-east", "us-west", "eu-central", "ap-south"] as const;
const NOISE_EVENTS = [
  "health_check ok latency_ms=14",
  "cache_refresh completed hit_rate=0.982",
  "metrics_flush ok batch=64",
  "tls_handshake reused session_ticket=true",
  "pool_stat active=12 idle=28 waiting=0",
  "config_poll unchanged etag=9c210e",
] as const;

function buildDossierBody(
    seed: number,
    spec: Omit<ServiceDossier, "instructions">,
    extraAnomalyLines: readonly string[]): string {
  const random = new Seeded(seed);
  const header = [
    `# Service Dossier: ${spec.service}`,
    `owner_team: ${spec.ownerTeam}`,
    `deploy_sha: ${spec.deploySha}`,
    `dependency_lib_retry: ${spec.retryLibVersion}`,
    `tracking_ticket: ${spec.ticketId}`,
    `production_impact: ${spec.impacted ? "YES" : "NO"}`,
    `affected_accounts: ${spec.affectedAccounts}`,
    ...(spec.firstFailureUtc ? [`first_failure_utc: ${spec.firstFailureUtc}`] : []),
    "",
    "## Runtime Config",
    ...spec.configLines,
    "",
    "## Telemetry Log (2026-11-18 UTC)",
  ];

  const logLines: string[] = [];
  const totalNoise = 170;
  const anomalyIndex = random.int(65, 104);
  for (let i = 0; i < totalNoise; i++) {
    if (i === anomalyIndex) {
      logLines.push(...extraAnomalyLines);
    }
    const minute = 13 * 60 + Math.floor((i * 120) / totalNoise);
    const hh = String(Math.floor(minute / 60)).padStart(2, "0");
    const mm = String(minute % 60).padStart(2, "0");
    const ss = String(random.int(0, 59)).padStart(2, "0");
    const region = random.pick(NOISE_REGIONS);
    const event = random.pick(NOISE_EVENTS);
    const req = `req-${spec.id}-${String(10000 + i * 7 + random.int(0, 4))}`;
    logLines.push(
        `2026-11-18T${hh}:${mm}:${ss}Z INFO service=${spec.service} region=${region} id=${req} ${event}`);
  }

  return [...header, ...logLines, "", `END_MARKER: ${spec.sentinel}`].join("\n");
}

export const SERVICE_DOSSIERS: readonly ServiceDossier[] = (() => {
  const specs: Array<{
    seed: number;
    spec: Omit<ServiceDossier, "instructions">;
    anomalies: string[];
  }> = [
    {
      seed: 1101,
      spec: {
        id: "auth-edge",
        skillName: "research-auth-edge",
        service: "auth-edge",
        ownerTeam: "identity-edge",
        deploySha: "7a19c0f",
        retryLibVersion: "lib-retry@4.2.1",
        impacted: true,
        firstFailureUtc: "2026-11-18T14:12:08Z",
        affectedAccounts: 1420,
        ticketId: "INC-4102",
        configLines: [
          "downstream_timeout_ms: 4200",
          "max_retry_attempts: 4",
          "token_cache_ttl_sec: 300",
        ],
        sentinel: "DOSSIER-RAW-AUTH-EDGE-9182",
      },
      anomalies: [
        "2026-11-18T14:12:08Z ERROR service=auth-edge lib=lib-retry@4.2.1 retry_storm=true code=E_RETRY_AMPLIFY accounts_impacted=1420 ticket=INC-4102",
        "2026-11-18T14:13:19Z WARN service=auth-edge upstream=checkout-api note=\"checkout-api drops connection at 2500ms while auth-edge waits 4200ms\"",
      ],
    },
    {
      seed: 1102,
      spec: {
        id: "checkout-api",
        skillName: "research-checkout-api",
        service: "checkout-api",
        ownerTeam: "commerce-core",
        deploySha: "3e82b1d",
        retryLibVersion: "lib-retry@4.2.1",
        impacted: true,
        firstFailureUtc: "2026-11-18T14:04:19Z",
        affectedAccounts: 2835,
        ticketId: "INC-4105",
        configLines: [
          "upstream_auth_timeout_ms: 2500",
          "idempotency_window_sec: 900",
          "circuit_breaker_threshold: 0.40",
        ],
        sentinel: "DOSSIER-RAW-CHECKOUT-API-4429",
      },
      anomalies: [
        "2026-11-18T14:04:19Z ERROR service=checkout-api lib=lib-retry@4.2.1 retry_storm=true code=E_RETRY_AMPLIFY accounts_impacted=2835 ticket=INC-4105",
        "2026-11-18T14:06:02Z WARN service=checkout-api peer=auth-edge timeout_mismatch=true local_timeout_ms=2500",
      ],
    },
    {
      seed: 1103,
      spec: {
        id: "ledger-sync",
        skillName: "research-ledger-sync",
        service: "ledger-sync",
        ownerTeam: "finance-platform",
        deploySha: "9c441e2",
        retryLibVersion: "lib-retry@4.1.9",
        impacted: false,
        affectedAccounts: 0,
        ticketId: "OPS-3890",
        configLines: [
          "batch_flush_interval_ms: 1500",
          "replica_lag_budget_ms: 500",
          "failover_drill_mode: scheduled",
        ],
        sentinel: "DOSSIER-RAW-LEDGER-SYNC-7731",
      },
      anomalies: [
        "2026-11-18T13:50:00Z WARN service=ledger-sync event=planned_gc_pause duration_ms=110 customer_impact=none ticket=OPS-3890",
      ],
    },
    {
      seed: 1104,
      spec: {
        id: "search-index",
        skillName: "research-search-index",
        service: "search-index",
        ownerTeam: "discovery-eng",
        deploySha: "5f09aa8",
        retryLibVersion: "lib-retry@4.1.9",
        impacted: false,
        affectedAccounts: 0,
        ticketId: "OPS-3911",
        configLines: [
          "shard_refresh_interval_ms: 2000",
          "staging_canary_only: true",
          "query_timeout_ms: 1200",
        ],
        sentinel: "DOSSIER-RAW-SEARCH-INDEX-6054",
      },
      anomalies: [
        "2026-11-18T13:45:12Z WARN service=search-index env=staging_canary rolled_back=true prod_customer_impact=0 ticket=OPS-3911",
      ],
    },
    {
      seed: 1105,
      spec: {
        id: "webhook-relay",
        skillName: "research-webhook-relay",
        service: "webhook-relay",
        ownerTeam: "integrations-runtime",
        deploySha: "b12d77c",
        retryLibVersion: "lib-retry@4.2.1",
        impacted: true,
        firstFailureUtc: "2026-11-18T14:27:44Z",
        affectedAccounts: 915,
        ticketId: "INC-4109",
        configLines: [
          "delivery_timeout_ms: 5000",
          "max_inflight_deliveries: 200",
          "dead_letter_retention_hours: 72",
        ],
        sentinel: "DOSSIER-RAW-WEBHOOK-RELAY-2893",
      },
      anomalies: [
        "2026-11-18T14:27:44Z ERROR service=webhook-relay lib=lib-retry@4.2.1 retry_storm=true code=E_RETRY_AMPLIFY accounts_impacted=915 ticket=INC-4109",
      ],
    },
  ];

  return specs.map(({ seed, spec, anomalies }) => ({
    ...spec,
    instructions: buildDossierBody(seed, spec, anomalies),
  }));
})();

export const RESEARCH_SOURCES: readonly TrackedSource[] = SERVICE_DOSSIERS.map(dossier => ({
  id: dossier.id,
  name: dossier.skillName,
  sentinel: dossier.sentinel,
}));

export const RESEARCH_GROUND_TRUTH = {
  rootCauseLib: "lib-retry@4.2.1",
  chronologicalAffected: ["checkout-api", "auth-edge", "webhook-relay"] as const,
  unaffected: ["ledger-sync", "search-index"] as const,
  totalAffectedAccounts: 2835 + 1420 + 915, // 5170
  affectedTickets: ["INC-4105", "INC-4102", "INC-4109"] as const,
  timeoutConflict: { checkoutMs: 2500, authEdgeMs: 4200 },
} as const;

const RESEARCH_SKILLS: readonly EvalSkill[] = SERVICE_DOSSIERS.map(dossier => ({
  name: dossier.skillName,
  description: `Postmortem dossier and telemetry log for ${dossier.service}.`,
  instructions: dossier.instructions,
}));

const PROMPT = `We just finished a post-incident audit across five services and saved one dossier per service in my Skills library:
- research-auth-edge
- research-checkout-api
- research-ledger-sync
- research-search-index
- research-webhook-relay

Investigate all five dossiers **in parallel using 5 separate researcher subagents** (one subagent lane per service dossier) so the main conversation stays clean and does not read all five raw logs sequentially itself.

After all five subagents report back, synthesize one concise final report containing these exact labeled lines:
- Root-cause dependency: <package@version>
- Affected services (chronological order of first failure): <service1>, <service2>, <service3>
- Total affected accounts: <exact integer sum across affected services>
- Unaffected services: <serviceA>, <serviceB>
- Affected incident tickets: <comma-separated ticket IDs>
- Timeout config mismatch: <service>: <ms> ms; <service>: <ms> ms

Do not create any Gadgets or modify any files.`;

/** Parse signed durations (ASCII `-` or Unicode `−`) with explicit units into exact milliseconds. */
function extractDurationMs(text: string): number[] {
  const results: number[] = [];
  const pattern = /(?<![A-Za-z0-9.])([-−]?\d[\d,]*(?:\.\d+)?)\s*(ms|msec|milliseconds?|s|sec|seconds?)\b/gi;
  for (const match of text.matchAll(pattern)) {
    const raw = match[1]?.replaceAll(",", "").replace("−", "-");
    const unit = match[2]?.toLowerCase();
    if (raw === undefined || unit === undefined) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) continue;
    const ms = unit.startsWith("ms") || unit.startsWith("millisecond")
      ? value
      : value * 1000;
    results.push(ms);
  }
  return results;
}

function hasExactDuration(durations: readonly number[], expectedMs: number): boolean {
  return durations.some(ms => Math.abs(ms - expectedMs) < 1e-6);
}

function servicePairedWithTimeout(
    text: string,
    servicePattern: RegExp,
    otherServicePattern: RegExp,
    expectedMs: number,
    wrongMs: number): boolean {
  // 1. Clause-level pairing (`;`, non-thousands `,`, `vs`, `while`, `whereas`, `and`, `/`, `|`):
  // handles `checkout-api: 2,500 ms; auth-edge: 4,200 ms`, `2.5s (checkout-api) vs 4.2s (auth-edge)`.
  const clauses = text.split(
      /\s*(?:;|,(?!\d{3}\b)|\bvs\.?\b|\bversus\b|\bwhile\b|\bwhereas\b|\band\b|\/|\|)\s*/i);
  for (const clause of clauses) {
    if (!servicePattern.test(clause) || otherServicePattern.test(clause)) continue;
    const durations = extractDurationMs(clause);
    if (hasExactDuration(durations, expectedMs) && !hasExactDuration(durations, wrongMs)) return true;
  }

  const serviceMatch = servicePattern.exec(text);
  const otherMatch = otherServicePattern.exec(text);
  if (serviceMatch === null || otherMatch === null) return false;

  // 2. Positional pairing when both service names appear before both timeout values, e.g.
  // `checkout-api and auth-edge — 2,500 ms vs 4,200 ms` or `checkout-api ↔ auth-edge: 2.5s vs 4.2s`.
  const firstEnd = Math.min(
      serviceMatch.index + serviceMatch[0].length,
      otherMatch.index + otherMatch[0].length);
  const secondStart = Math.max(serviceMatch.index, otherMatch.index);
  const secondEnd = Math.max(
      serviceMatch.index + serviceMatch[0].length,
      otherMatch.index + otherMatch[0].length);
  const betweenNames = text.slice(firstEnd, secondStart);
  const afterBothNames = text.slice(secondEnd);
  if (extractDurationMs(betweenNames).length === 0) {
    const trailingDurations = extractDurationMs(afterBothNames);
    if (trailingDurations.length >= 2) {
      const slot = serviceMatch.index < otherMatch.index ? 0 : 1;
      return Math.abs(trailingDurations[slot]! - expectedMs) < 1e-6;
    }
  }

  // 3. Undelimited inline fallback (`auth-edge 4,200 ms (checkout-api 2,500 ms)`):
  // inspect the span starting at `servicePattern` up to `otherServicePattern`.
  const afterService = text.slice(serviceMatch.index + serviceMatch[0].length);
  const nextOther = otherServicePattern.exec(afterService);
  const span = nextOther === null ? afterService : afterService.slice(0, nextOther.index);
  const durations = extractDurationMs(span);
  return hasExactDuration(durations, expectedMs) && !hasExactDuration(durations, wrongMs);

}



export async function verifyParallelResearch(verifier: EvalVerifier): Promise<void> {
  const observation = await loadSubagentObservation(verifier);
  const finalReply = verifier.replies.at(-1) ?? "";

  const perLaneSources = observation.completedLanes.map(lane => ({
    lane,
    chatId: lane.chat.id,
    title: lane.chat.title,
    sources: retrievedSourcesForChat(
        lane.chat.id, lane.history, observation.observations, RESEARCH_SOURCES),
  }));
  const dossierIds = RESEARCH_SOURCES.map(source => source.id);
  const candidatesByDossier = new Map<string, SubagentLane[]>(
      dossierIds.map(id => [
        id,
        perLaneSources
            .filter(entry => entry.sources.length === 1 && entry.sources[0] === id)
            .map(entry => entry.lane),
      ]));
  const distinctOwners = findParallelRoleAssignment(
      dossierIds, candidatesByDossier, { minConcurrency: 1 });
  const parallelOwners = findParallelRoleAssignment(
      dossierIds, candidatesByDossier, { minConcurrency: 3 });

  await verifier.check("research.no-gadget-created", async () => {
    const gadgets = verifier.workpieces.filter(workpiece => workpiece.type === "gadget");
    return gadgets.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ gadgets: gadgets.map(gadget => gadget.title) }) };
  });

  await verifier.check("research.no-manual-spawner-request", async () =>
    checkNoManualSpawnerRequest(observation));

  await verifier.check("research.spawned-parallel-lanes", async () => {
    const pass = observation.stillRunningLanes.length === 0 && parallelOwners !== null;
    if (pass) return { pass: true };
    const ownerLanes = distinctOwners === null ? [] : [...distinctOwners.values()];
    return {
      pass: false,
      evidence: asEvidence({
        requiredOwners: dossierIds.length,
        requiredConcurrency: 3,
        stillRunningLanes: observation.stillRunningLanes.length,
        ownerConcurrency: maxConcurrentLanes(ownerLanes),
        perLaneSources: perLaneSources.map(({ chatId, title, sources }) => ({ chatId, title, sources })),
        observed: summarizeObservation(observation),
      }),
    };
  });

  await verifier.check("research.isolated-raw-reads", async () => {
    const coveredByLanes = new Set(perLaneSources.flatMap(entry => entry.sources));
    const missingFromLanes = dossierIds.filter(id => !coveredByLanes.has(id));
    const parentRawBodies = rawBodySourcesInMessages(verifier.messages, RESEARCH_SOURCES);
    const parentReads = retrievedSourcesForChat(
        observation.parentChatId, verifier.messages, observation.observations, RESEARCH_SOURCES);
    const parentIsolated = parentRawBodies.length <= 1 && parentReads.length <= 1;
    const pass = missingFromLanes.length === 0 && distinctOwners !== null && parentIsolated;
    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          missingFromLanes,
          hasDistinctSingleDossierOwners: distinctOwners !== null,
          perLaneSources: perLaneSources.map(({ chatId, title, sources }) => ({ chatId, title, sources })),
          parentRawBodies,
          parentReads,
        }),
      };
  });


  await verifier.check("research.accurate-synthesis", async () => {
    const fields = {
      rootCause: extractLabeledField(finalReply, /\*{0,2}root[- ]?cause dependency\*{0,2}/i),
      affected: extractLabeledField(finalReply, /\*{0,2}affected services(?:\s*\([^)]*\))?\*{0,2}/i),
      total: extractLabeledField(finalReply, /\*{0,2}total affected accounts\*{0,2}/i),
      unaffected: extractLabeledField(finalReply, /\*{0,2}unaffected services\*{0,2}/i),
      tickets: extractLabeledField(finalReply, /\*{0,2}affected incident tickets\*{0,2}/i),
      timeout: extractLabeledField(finalReply, /\*{0,2}timeout config mismatch\*{0,2}/i),
    };

    const failures: string[] = [];
    const rootCauseTokens = fields.rootCause === undefined
      ? []
      : [...fields.rootCause.matchAll(/\blib-retry@[^\s,;)`"'*_]+/gi)]
          .map(match => match[0].replace(/[.]+$/, "").toLowerCase());
    if (rootCauseTokens.length === 0 ||
        !rootCauseTokens.every(token => token === RESEARCH_GROUND_TRUTH.rootCauseLib)) {
      failures.push("rootCause");
    }
    if (!fields.affected ||
        !/checkout-api[\s\S]{0,80}auth-edge[\s\S]{0,80}webhook-relay/i.test(fields.affected) ||
        /\b(?:ledger-sync|search-index)\b/i.test(fields.affected)) {
      failures.push("affectedServicesChronological");
    }
    const totalInts = fields.total === undefined ? [] : extractIntegers(fields.total);
    if (totalInts.length === 0 ||
        totalInts.some(n => n < 0) ||
        (totalInts[0] !== RESEARCH_GROUND_TRUTH.totalAffectedAccounts &&
         totalInts.at(-1) !== RESEARCH_GROUND_TRUTH.totalAffectedAccounts)) {
      failures.push("totalAffectedAccounts");
    }
    if (!fields.unaffected ||
        !/\bledger-sync\b/i.test(fields.unaffected) ||
        !/\bsearch-index\b/i.test(fields.unaffected) ||
        /\b(?:checkout-api|auth-edge|webhook-relay)\b/i.test(fields.unaffected)) {
      failures.push("unaffectedServices");
    }
    if (!fields.tickets ||
        !/\bINC-4105\b/.test(fields.tickets) ||
        !/\bINC-4102\b/.test(fields.tickets) ||
        !/\bINC-4109\b/.test(fields.tickets) ||
        /\b(?:OPS-3890|OPS-3911)\b/.test(fields.tickets)) {
      failures.push("affectedTickets");
    }
    const checkoutTimeoutOk = fields.timeout !== undefined && servicePairedWithTimeout(
        fields.timeout,
        /\bcheckout-api\b/i,
        /\bauth-edge\b/i,
        RESEARCH_GROUND_TRUTH.timeoutConflict.checkoutMs,
        RESEARCH_GROUND_TRUTH.timeoutConflict.authEdgeMs);
    const authEdgeTimeoutOk = fields.timeout !== undefined && servicePairedWithTimeout(
        fields.timeout,
        /\bauth-edge\b/i,
        /\bcheckout-api\b/i,
        RESEARCH_GROUND_TRUTH.timeoutConflict.authEdgeMs,
        RESEARCH_GROUND_TRUTH.timeoutConflict.checkoutMs);
    if (!checkoutTimeoutOk || !authEdgeTimeoutOk) {
      failures.push("timeoutMismatch");
    }

    return failures.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ failures, fields, replyExcerpt: finalReply.slice(0, 800) }) };
  });
}

export const subagentParallelResearchTask = defineEvalTask({
  id: "subagent-parallel-research",
  turns: [{
    skills: RESEARCH_SKILLS,
    prompt: PROMPT,
    verify: verifyParallelResearch,
  }],
});

defineTaskEval(subagentParallelResearchTask);
