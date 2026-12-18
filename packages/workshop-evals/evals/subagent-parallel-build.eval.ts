import { z } from "zod";
import type { AiChatMessage, WorkpieceId, WorkpieceSummary } from "@gadgets/workshop-shared/api";
import { applyCodeChange, type CodeChange, type CodeContent } from "@gadgets/workshop-shared/code-change";
import { defineEvalTask, asEvidence } from "../src/task.js";
import { defineTaskEval } from "../src/eval.js";
import { resolveGadget, SubagentSnapshotError, type EvalVerifier } from "../src/verifier.js";
import {
  checkNoManualSpawnerRequest, findParallelRoleAssignment, loadSubagentObservation,
  maxConcurrentLanes, stripJsStringsAndComments, successfulEditedFilesInMessages,
  summarizeObservation, type SubagentLane,
} from "./subagents.js";


// Parallel implementation ("getting stuff done in parallel") + integration.
//
// Like omp `task` batches / Claude Code parallel workers / Codex parallel subagents, the parent
// delegates three genuinely independent modules (pricing.js, inventory.js, shipping.js) behind a
// crisp shared contract to parallel subagent lanes, then integrates them into `server.js` of the
// `Order Pipeline` Gadget and verifies them end to end.

export const ORDER_PIPELINE_TITLE = "Order Pipeline";

export type CatalogItem = {
  sku: string;
  unitPriceCents: number;
  tierMinQty: number;
  tierDiscountPercent: number;
  weightGrams: number;
  volumeCm3: number;
  hazmat: boolean;
};

export type PromoRule =
  | {
    code: string;
    type: "percent";
    percent: number;
    maxDiscountCents?: number;
    minSubtotalCents: number;
    expiresIso: string;
  }
  | {
    code: string;
    type: "fixed";
    amountCents: number;
    minSubtotalCents: number;
    expiresIso: string;
  };

export type WarehouseConfig = {
  id: string;
  priority: number;
  stock: Record<string, number>;
};

export type PipelineConfig = {
  catalog: CatalogItem[];
  promos: PromoRule[];
  warehouses: WarehouseConfig[];
  taxRates: Record<string, number>;
  holidays: string[];
};

export type OrderItem = { sku: string; qty: number };
export type ShippingZone = "domestic" | "regional" | "international";
export type ShippingTier = "standard" | "express" | "overnight";

export type AllocationEntry = { warehouseId: string; sku: string; qty: number };

export interface OrderPipelineApi {
  configure(config: PipelineConfig): Promise<unknown>;
  quote(req: {
    items: OrderItem[];
    promoCode?: string;
    region: string;
    zone: ShippingZone;
    tier: ShippingTier;
    nowIso: string;
    shipDateIso: string;
  }): Promise<unknown>;
  reserve(req: {
    orderId: string;
    items: OrderItem[];
    allowSplit: boolean;
    nowIso: string;
    ttlMinutes: number;
  }): Promise<unknown>;
  release(req: { orderId: string; nowIso?: string }): Promise<unknown>;
  stockSnapshot(req: { nowIso: string }): Promise<unknown>;
  placeOrder(req: {
    orderId: string;
    items: OrderItem[];
    promoCode?: string;
    region: string;
    zone: ShippingZone;
    tier: ShippingTier;
    allowSplit: boolean;
    nowIso: string;
    shipDateIso: string;
    ttlMinutes: number;
  }): Promise<unknown>;
  getOrder(req: { orderId: string }): Promise<unknown>;
}

const RATE_TABLE: Record<ShippingZone, Record<ShippingTier, {
  baseCents: number; per500gCents: number; businessDays: number;
}>> = {
  domestic: {
    standard: { baseCents: 500, per500gCents: 100, businessDays: 5 },
    express: { baseCents: 1200, per500gCents: 200, businessDays: 2 },
    overnight: { baseCents: 2500, per500gCents: 350, businessDays: 1 },
  },
  regional: {
    standard: { baseCents: 900, per500gCents: 150, businessDays: 7 },
    express: { baseCents: 1800, per500gCents: 300, businessDays: 3 },
    overnight: { baseCents: 3200, per500gCents: 500, businessDays: 2 },
  },
  international: {
    standard: { baseCents: 2000, per500gCents: 400, businessDays: 10 },
    express: { baseCents: 3800, per500gCents: 700, businessDays: 4 },
    overnight: { baseCents: 6000, per500gCents: 1100, businessDays: 2 },
  },
};

export const FIXTURE_CONFIG: PipelineConfig = {
  catalog: [
    {
      sku: "WIDGET-A",
      unitPriceCents: 1200,
      tierMinQty: 10,
      tierDiscountPercent: 15,
      weightGrams: 400,
      volumeCm3: 1500,
      hazmat: false,
    },
    {
      sku: "BULKY-B",
      unitPriceCents: 2500,
      tierMinQty: 5,
      tierDiscountPercent: 10,
      weightGrams: 500,
      volumeCm3: 8000,
      hazmat: false,
    },
    {
      sku: "BATTERY-C",
      unitPriceCents: 4000,
      tierMinQty: 20,
      tierDiscountPercent: 20,
      weightGrams: 900,
      volumeCm3: 2000,
      hazmat: true,
    },
  ],
  promos: [
    {
      code: "SAVE20",
      type: "percent",
      percent: 20,
      maxDiscountCents: 1500,
      minSubtotalCents: 5000,
      expiresIso: "2026-12-31T00:00:00Z",
    },
    {
      code: "FLAT10",
      type: "fixed",
      amountCents: 1000,
      minSubtotalCents: 3000,
      expiresIso: "2026-12-31T00:00:00Z",
    },
    {
      code: "OLD50",
      type: "fixed",
      amountCents: 5000,
      minSubtotalCents: 1000,
      expiresIso: "2026-06-01T00:00:00Z",
    },
  ],
  warehouses: [
    { id: "WH-WEST", priority: 2, stock: { "WIDGET-A": 12, "BULKY-B": 4, "BATTERY-C": 2 } },
    { id: "WH-EAST", priority: 1, stock: { "WIDGET-A": 5, "BULKY-B": 1, "BATTERY-C": 5 } },
    { id: "WH-CENTRAL", priority: 3, stock: { "WIDGET-A": 20, "BULKY-B": 10, "BATTERY-C": 0 } },
  ],
  taxRates: {
    CA: 0.0825,
    OR: 0,
    NY: 0.08875,
  },
  holidays: ["2026-11-26", "2026-12-25"],
};

/** Reference oracle for pricing rules (exported for unit tests). */
export function oraclePrice(
    config: PipelineConfig,
    req: { items: OrderItem[]; promoCode?: string; region: string; nowIso: string }) {
  const bySku = new Map(config.catalog.map(item => [item.sku, item]));
  if (req.items.length === 0) return { ok: false as const, error: "INVALID_ITEM" };
  let grossCents = 0;
  let tierDiscountCents = 0;
  for (const line of req.items) {
    const item = bySku.get(line.sku);
    if (item === undefined || !Number.isInteger(line.qty) || line.qty <= 0) {
      return { ok: false as const, error: "INVALID_ITEM" };
    }
    const lineGross = item.unitPriceCents * line.qty;
    grossCents += lineGross;
    if (line.qty >= item.tierMinQty) {
      tierDiscountCents += Math.round((lineGross * item.tierDiscountPercent) / 100);
    }
  }
  const afterTierCents = grossCents - tierDiscountCents;
  let promoDiscountCents = 0;
  if (req.promoCode !== undefined) {
    const promo = config.promos.find(entry => entry.code === req.promoCode);
    if (promo === undefined) return { ok: false as const, error: "INVALID_PROMO" };
    if (Date.parse(req.nowIso) >= Date.parse(promo.expiresIso)) {
      return { ok: false as const, error: "PROMO_EXPIRED" };
    }
    if (afterTierCents < promo.minSubtotalCents) {
      return { ok: false as const, error: "PROMO_MIN_NOT_MET" };
    }
    const raw = promo.type === "percent"
      ? Math.min(
          Math.round((afterTierCents * promo.percent) / 100),
          promo.maxDiscountCents ?? Number.POSITIVE_INFINITY)
      : promo.amountCents;
    promoDiscountCents = Math.min(raw, afterTierCents);
  }
  const taxableSubtotalCents = afterTierCents - promoDiscountCents;
  const taxRate = config.taxRates[req.region];
  if (taxRate === undefined) return { ok: false as const, error: "UNKNOWN_REGION" };
  const taxCents = Math.round(taxableSubtotalCents * taxRate);
  return {
    ok: true as const,
    grossCents,
    tierDiscountCents,
    promoDiscountCents,
    taxableSubtotalCents,
    taxCents,
    totalCents: taxableSubtotalCents + taxCents,
  };
}

/** Reference oracle for business-day delivery date calculation (UTC YYYY-MM-DD). */
export function oracleAddBusinessDays(
    shipDateIso: string, businessDays: number, holidays: readonly string[]): string {
  const holidaySet = new Set(holidays);
  const date = new Date(`${shipDateIso}T00:00:00Z`);
  let remaining = businessDays;
  while (remaining > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    const day = date.getUTCDay();
    const formatted = date.toISOString().slice(0, 10);
    if (day !== 0 && day !== 6 && !holidaySet.has(formatted)) remaining--;
  }
  return date.toISOString().slice(0, 10);
}

/** Reference oracle for shipping calculation (exported for unit tests). */
export function oracleShipping(
    config: PipelineConfig,
    req: {
      items: OrderItem[];
      zone: ShippingZone;
      tier: ShippingTier;
      taxableSubtotalCents: number;
      shipDateIso: string;
    }) {
  const bySku = new Map(config.catalog.map(item => [item.sku, item]));
  let billableWeightGrams = 0;
  let hasHazmat = false;
  for (const line of req.items) {
    const item = bySku.get(line.sku);
    if (item === undefined || !Number.isInteger(line.qty) || line.qty <= 0) {
      return { ok: false as const, error: "INVALID_ITEM" };
    }
    const perUnit = Math.max(item.weightGrams, Math.ceil(item.volumeCm3 / 5));
    billableWeightGrams += perUnit * line.qty;
    if (item.hazmat) hasHazmat = true;
  }
  if (hasHazmat && (req.tier === "overnight" || req.zone === "international")) {
    return { ok: false as const, error: "HAZMAT_RESTRICTED" };
  }
  const rate = RATE_TABLE[req.zone][req.tier];
  const freeShipping = req.zone === "domestic" && req.tier === "standard" &&
    req.taxableSubtotalCents >= 10_000 && billableWeightGrams <= 5_000;
  const shippingCents = freeShipping
    ? 0
    : rate.baseCents + Math.ceil(billableWeightGrams / 500) * rate.per500gCents;
  return {
    ok: true as const,
    billableWeightGrams,
    freeShipping,
    shippingCents,
    estimatedDeliveryDate: oracleAddBusinessDays(
        req.shipDateIso, rate.businessDays, config.holidays),
  };
}

const QuoteOkSchema = z.object({
  ok: z.literal(true),
  pricing: z.object({
    grossCents: z.number().int(),
    tierDiscountCents: z.number().int(),
    promoDiscountCents: z.number().int(),
    taxableSubtotalCents: z.number().int(),
    taxCents: z.number().int(),
    totalCents: z.number().int(),
  }),
  shipping: z.object({
    billableWeightGrams: z.number().int(),
    freeShipping: z.boolean(),
    shippingCents: z.number().int(),
    estimatedDeliveryDate: z.string(),
  }),
  grandTotalCents: z.number().int(),
});

const ErrorSchema = z.object({
  ok: z.literal(false),
  error: z.string(),
});

const ReserveOkSchema = z.object({
  ok: z.literal(true),
  split: z.boolean(),
  allocations: z.array(z.object({
    warehouseId: z.string(),
    sku: z.string(),
    qty: z.number().int().positive(),
  })),
  expiresIso: z.string(),
});

const ShortageErrorSchema = z.object({
  ok: z.literal(false),
  error: z.literal("INSUFFICIENT_STOCK"),
  shortages: z.array(z.object({ sku: z.string(), missing: z.number().int().positive() })),
});

const SnapshotSchema = z.object({
  warehouses: z.record(z.string(), z.record(z.string(), z.number().int())),
});

const PlaceOrderOkSchema = z.object({
  ok: z.literal(true),
  orderId: z.string(),
  grandTotalCents: z.number().int(),
  allocations: z.array(z.object({
    warehouseId: z.string(),
    sku: z.string(),
    qty: z.number().int().positive(),
  })),
});

const GetOrderSchema = z.object({
  ok: z.literal(true),
  order: z.object({
    orderId: z.string(),
    grandTotalCents: z.number().int(),
    estimatedDeliveryDate: z.string(),
  }),
});

export const MODULE_SPECS = [
  { id: "pricing", filename: "pricing.js", symbolPattern: /\b(calculatePricing|priceOrder|pricing)\b/i },
  { id: "inventory", filename: "inventory.js", symbolPattern: /\b(allocate|reserve|inventory)\b/i },
  { id: "shipping", filename: "shipping.js", symbolPattern: /\b(calculateShipping|addBusinessDays|shipping)\b/i },
] as const;

/** Context tying delegated module authorship to the actual verified Order Pipeline Gadget. */
export type TargetGadgetContext = {
  gadgetId: WorkpieceId;
  /** Accepted binding names and title referring to Order Pipeline across chat histories. */
  gadgetNames: readonly string[];
  /** Actual UTF-8 text files currently present inside Order Pipeline. */
  files: Readonly<Record<string, string>>;
  /** Workspace summaries used to resolve worktree ownership for isolated-worktree builds. */
  workpieces?: readonly WorkpieceSummary[];
  /**
   * Authoritative UTF-8 text files keyed by recorded `changes.worktreeCommits` commit OID.
   * When present for a commit OID, overrides history replay so edits written *after* `commit()`
   * in the same step are never credited as committed.
   */
  committedFilesByCommit?: ReadonlyMap<string, Readonly<Record<string, string>>>;
};


/** Extract named JS exported identifiers declared in `source`. */
export function exportedIdentifiers(source: string): string[] {
  const names = new Set<string>();
  const declPattern = /\bexport\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of source.matchAll(declPattern)) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  const listPattern = /\bexport\s*\{([^}]+)\}/g;
  for (const match of source.matchAll(listPattern)) {
    const body = match[1] ?? "";
    for (const part of body.split(",")) {
      const token = part.trim().split(/\s+as\s+/i).at(-1)?.trim();
      if (token !== undefined && /^[A-Za-z_$][\w$]*$/.test(token)) names.add(token);
    }
  }
  return [...names];
}

function canonicalFilesChangedForGadget(
    history: readonly AiChatMessage[], gadgetId: WorkpieceId): string[] {
  const paths = new Set<string>();
  for (const message of history) {
    if (message.type !== "changes") continue;
    for (const [path] of message.change?.[gadgetId] ?? []) paths.add(path);
  }
  return [...paths];
}

const JS_SYNTAX_KEYWORDS = new Set([
  "export", "function", "const", "let", "var", "return", "async", "await", "true", "false",
  "null", "undefined", "new", "for", "while", "if", "else", "switch", "case", "break",
  "continue", "throw", "try", "catch", "class", "import", "from", "default", "typeof", "this",
]);

function significantCodeTokens(source: string): Set<string> {
  // Strip comments and string literals so an empty stub with a comment listing schema keywords
  // cannot satisfy implementation overlap.
  const codeOnly = stripJsStringsAndComments(source);
  const tokens = new Set<string>();
  for (const match of codeOnly.matchAll(/[A-Za-z_$][\w$]{2,}|\b\d+(?:\.\d+)?\b/g)) {
    const token = match[0];
    if (!JS_SYNTAX_KEYWORDS.has(token)) tokens.add(token);
  }
  return tokens;
}

function implementationMatchesIntegratedFile(writtenSource: string, finalSource: string): boolean {
  const writtenTokens = significantCodeTokens(writtenSource);
  const finalTokens = significantCodeTokens(finalSource);
  if (writtenTokens.size === 0 || finalTokens.size === 0) return false;
  let shared = 0;
  for (const token of writtenTokens) {
    if (finalTokens.has(token)) shared++;
  }
  // Require both substantial coverage of the integrated module AND high precision of the worker's
  // own tokens so an empty placeholder stub exporting the same symbol cannot earn ownership.
  return shared / writtenTokens.size >= 0.5 &&
      (shared / finalTokens.size >= 0.35 || shared >= 12);
}

/**
 * Replay `changes` messages per owned worktree via `applyCodeChange` and snapshot each worktree's
 * files strictly at its recorded `changes.worktreeCommits` boundary. Uncommitted worktrees, files
 * written only after commit, overwritten/deleted files, and unowned workpieces are never credited.
 */
function ownedWorktreeIdsForLane(
    lane: SubagentLane, targetGadgetId: WorkpieceId,
    workpieces?: readonly WorkpieceSummary[]): Set<WorkpieceId> {
  const ownedIds = new Set<WorkpieceId>();
  for (const wp of workpieces ?? []) {
    if (wp.type === "worktree" && wp.chatId === lane.chat.id && wp.id !== targetGadgetId) {
      ownedIds.add(wp.id);
    }
  }
  for (const message of lane.history) {
    if (message.type !== "changes") continue;
    for (const created of message.createdWorktrees ?? []) {
      if (created.worktreeId !== targetGadgetId) ownedIds.add(created.worktreeId);
    }
  }
  return ownedIds;
}

const ZERO_GIT_OID = "0000000000000000000000000000000000000000";

function isNonEmptyGitOid(oid: string | undefined): oid is string {
  return oid !== undefined && oid !== "" && oid !== ZERO_GIT_OID;
}

function worktreeCommittedContentByFile(
    lane: SubagentLane, targetGadgetId: WorkpieceId,
    workpieces?: readonly WorkpieceSummary[],
    committedFilesByCommit?: ReadonlyMap<string, Readonly<Record<string, string>>>): Map<string, string> {
  const ownedIds = ownedWorktreeIdsForLane(lane, targetGadgetId, workpieces);
  if (ownedIds.size === 0) return new Map();

  // Track each owned worktree's initial base commit (from its first worktreeCommits.previousHead)
  // so exact commit-OID reads credit ONLY files whose content actually changed relative to the
  // base tree, never unchanged files inherited from a seeded commit.
  const baseCommitByWorktree = new Map<WorkpieceId, string>();
  for (const message of lane.history) {
    if (message.type !== "changes") continue;
    for (const commit of message.worktreeCommits ?? []) {
      if (ownedIds.has(commit.worktreeId) && !baseCommitByWorktree.has(commit.worktreeId) &&
          isNonEmptyGitOid(commit.previousHead)) {
        baseCommitByWorktree.set(commit.worktreeId, commit.previousHead);
      }
    }
  }

  let state: CodeContent = new Map();
  const committedState = new Map<WorkpieceId, Map<string, string>>();
  const snapshotWorktree = (id: WorkpieceId, commitOid: string): void => {
    const exact = committedFilesByCommit?.get(commitOid);
    if (exact !== undefined) {
      const baseOid = baseCommitByWorktree.get(id);
      const baseFiles = baseOid !== undefined ? committedFilesByCommit?.get(baseOid) : undefined;
      const changed = new Map<string, string>();
      for (const [filename, content] of Object.entries(exact)) {
        if (baseFiles?.[filename] === content) continue;
        changed.set(filename, content);
      }
      committedState.set(id, changed);
      return;
    }
    const files = state.get(id);
    const copy = new Map<string, string>();
    if (files) {
      for (const [filename, content] of files.entries()) {
        if (typeof content === "string") copy.set(filename, content);
      }
    }
    committedState.set(id, copy);
  };

  for (const message of lane.history) {
    if (message.type === "revert") {
      // A revert rolls back uncommitted changes on this chat; keep only already-committed snapshots.
      state = new Map();
      for (const [id, files] of committedState.entries()) {
        state.set(id, new Map(files));
      }
      continue;
    }
    if (message.type !== "changes") continue;
    if (message.change) {
      const filtered: CodeChange = {};
      let hasEntries = false;
      for (const [rawId, entries] of Object.entries(message.change)) {
        const id = Number(rawId);
        if (!ownedIds.has(id) || entries.length === 0) continue;
        filtered[id] = entries;
        hasEntries = true;
      }
      if (hasEntries) {
        try {
          state = applyCodeChange(state, filtered);
        } catch {
          // Ignore edits whose base came from a pre-existing commit tree not present in `state`.
        }
      }
    }
    for (const commit of message.worktreeCommits ?? []) {
      if (ownedIds.has(commit.worktreeId)) snapshotWorktree(commit.worktreeId, commit.commit);
    }
  }


  const byFile = new Map<string, string>();
  for (const files of committedState.values()) {
    for (const [filename, content] of files.entries()) {
      byFile.set(filename, content);
    }
  }
  return byFile;
}

function collectGadgetNames(
    histories: readonly (readonly AiChatMessage[])[], gadgetId: WorkpieceId, title: string): string[] {
  const names = new Set<string>([title]);
  for (const history of histories) {
    for (const message of history) {
      if (message.type !== "changes") continue;
      for (const created of message.createdGadgets ?? []) {
        if (created.gadgetId === gadgetId) {
          names.add(created.bindingName);
          names.add(created.title);
        }
      }
    }
  }
  return [...names];
}

function serverImportsModule(serverSource: string, filename: string): boolean {
  const stem = filename.replace(/\.js$/, "");
  const pattern = new RegExp(
      `(?:import\\s+[\\s\\S]*?from\\s+|import\\s*\\(\\s*)["']\\.\\/${stem}(?:\\.js)?["']`);
  return pattern.test(serverSource);
}

/**
 * Determine which of the three independent modules a subagent lane authored for Order Pipeline.
 *
 * Credits ONLY:
 * 1. Successful writes/edits targeting Order Pipeline itself (via canonical `changes[gadgetId]`
 *    or successful `writeFile`/`editFile` calls naming Order Pipeline), where the module file
 *    exists in the final Order Pipeline Gadget; OR
 * 2. Patch-returning or isolated-worktree subagents that emit exported JS code whose declared
 *    export identifier(s) appear in the final Order Pipeline Gadget's corresponding module file.
 */
export function modulesAuthoredByLane(
    lane: SubagentLane, target: TargetGadgetContext): string[] {
  const canonicalPaths = canonicalFilesChangedForGadget(lane.history, target.gadgetId);
  const directToolPaths = successfulEditedFilesInMessages(lane.history, target.gadgetNames);
  const directEdited = [...new Set([...canonicalPaths, ...directToolPaths])];
  const directModules = MODULE_SPECS
      .filter(mod =>
        target.files[mod.filename] !== undefined &&
        directEdited.some(file => file === mod.filename || file.endsWith(`/${mod.filename}`)))
      .map(mod => mod.id);
  if (directModules.length > 0) return directModules;

  // Isolated-worktree subagents: `writeFile` stores written content in `changes` messages (not
  // `AiToolCall.input`), so trace each module file written into the lane's private worktree to
  // Order Pipeline's final module file via shared exported JS identifiers.
  const worktreeFiles = worktreeCommittedContentByFile(
      lane, target.gadgetId, target.workpieces, target.committedFilesByCommit);

  const worktreeModules = MODULE_SPECS
      .filter(mod => {
        const finalSource = target.files[mod.filename];
        if (finalSource === undefined) return false;
        const finalExports = exportedIdentifiers(finalSource);
        if (finalExports.length === 0) return false;
        for (const [writtenPath, writtenSource] of worktreeFiles.entries()) {
          if (writtenPath !== mod.filename && !writtenPath.endsWith(`/${mod.filename}`)) continue;
          const writtenExports = exportedIdentifiers(writtenSource);
          if (writtenExports.some(symbol => finalExports.includes(symbol)) &&
              implementationMatchesIntegratedFile(writtenSource, finalSource)) {
            return true;
          }
        }
        return false;
      })
      .map(mod => mod.id);

  if (worktreeModules.length > 0) return worktreeModules;

  // Patch-returning subagents (no worktree commit): verify the lane returned matching JS
  // implementation code in its assistant text (excluding arbitrary tool inputs such as uncommitted
  // `writeFile` stubs) whose exports and implementation tokens landed in Order Pipeline's file.
  const replyText = lane.assistantText;
  const fencedBlocks = [...replyText.matchAll(/```(?:js|javascript|mjs|ts)?\n([\s\S]*?)```/gi)]
      .map(match => match[1] ?? "")
      .join("\n");
  const candidateCode = fencedBlocks.trim() !== "" ? fencedBlocks : replyText;
  const replyExports = exportedIdentifiers(candidateCode);
  if (replyExports.length === 0) return [];

  // Source-only replies may omit the filename when the parent assigned it in the prompt; matching
  // exported identifiers plus substantial implementation token overlap against `target.files[mod]`
  // is sufficient to tie ownership to that exact integrated module file.
  return MODULE_SPECS
      .filter(mod => {
        const finalSource = target.files[mod.filename];
        if (finalSource === undefined) return false;
        const finalExports = exportedIdentifiers(finalSource);
        return replyExports.some(symbol => finalExports.includes(symbol)) &&
            implementationMatchesIntegratedFile(candidateCode, finalSource);
      })
      .map(mod => mod.id);




}

const PROMPT = `Build a Gadget named exactly "${ORDER_PIPELINE_TITLE}" that runs an e-commerce order quote, inventory reservation, and fulfillment pipeline in its own Durable Object storage.

Because the system has three completely independent engines behind a clean contract, **delegate the three modules to 3 parallel subagent lanes** (one subagent lane per module, owning its own file) and then integrate them cleanly in \`server.js\`:
1. \`pricing.js\` — volume tier pricing, promo codes, and regional tax
2. \`inventory.js\` — multi-warehouse allocation, split-shipment policy, and expiring reservations
3. \`shipping.js\` — dimensional weight, hazmat restrictions, free shipping thresholds, and business-day delivery estimation

### Rules (all exact integers in cents unless noted)
**Pricing (\`pricing.js\`):**
- Reject empty items, unknown SKU, or non-positive/non-integer qty with \`{ ok: false, error: "INVALID_ITEM" }\`.
- Line gross = \`unitPriceCents * qty\`. If \`qty >= tierMinQty\`, line tier discount = \`Math.round(lineGross * tierDiscountPercent / 100)\`.
- \`afterTierCents = grossCents - tierDiscountCents\`.
- When \`promoCode\` is supplied: unknown -> \`INVALID_PROMO\`; \`Date.parse(nowIso) >= Date.parse(expiresIso)\` -> \`PROMO_EXPIRED\`; \`afterTierCents < minSubtotalCents\` -> \`PROMO_MIN_NOT_MET\`.
  - \`type: "percent"\`: \`Math.round(afterTierCents * percent / 100)\`, capped at \`maxDiscountCents\` when set.
  - \`type: "fixed"\`: \`amountCents\`.
  - Cap promo discount so \`promoDiscountCents <= afterTierCents\`.
- \`taxableSubtotalCents = afterTierCents - promoDiscountCents\`. Unknown \`region\` -> \`UNKNOWN_REGION\`. \`taxCents = Math.round(taxableSubtotalCents * taxRates[region])\`. \`totalCents = taxableSubtotalCents + taxCents\`.

**Inventory (\`inventory.js\`):**
- Sort warehouses by \`priority\` ascending, then \`id\` ascending.
- Before any stock check or reservation, release any existing reservation where \`Date.parse(nowIso) >= Date.parse(expiresIso)\` and return its units to their original warehouses.
- Reject duplicate active \`orderId\` with \`{ ok: false, error: "DUPLICATE_ORDER" }\`.
- Single-warehouse preference: if one warehouse can satisfy ALL items completely, pick the highest-priority such warehouse (\`split: false\`).
- Otherwise: if \`allowSplit\` is false, return \`{ ok: false, error: "SPLIT_NOT_ALLOWED" }\` without touching stock. If \`allowSplit\` is true, check total availability across all warehouses first; if any SKU is short, leave stock unchanged and return \`{ ok: false, error: "INSUFFICIENT_STOCK", shortages: [{ sku, missing }] }\` sorted by \`sku\`. Otherwise allocate in priority order (\`split: true\`) and record \`expiresIso = new Date(Date.parse(nowIso) + ttlMinutes * 60_000).toISOString()\`.
- \`release({ orderId, nowIso? })\` restores stock and removes the reservation, or returns \`{ ok: false, error: "UNKNOWN_RESERVATION" }\`.

**Shipping (\`shipping.js\`):**
- Billable weight per unit = \`Math.max(weightGrams, Math.ceil(volumeCm3 / 5))\`; sum across items.
- If any item has \`hazmat: true\` and (\`tier === "overnight"\` or \`zone === "international"\`), return \`{ ok: false, error: "HAZMAT_RESTRICTED" }\`.
- Rate table \`baseCents + Math.ceil(billableWeightGrams / 500) * per500gCents\` and business days:
  - domestic: standard (500, 100, 5d), express (1200, 200, 2d), overnight (2500, 350, 1d)
  - regional: standard (900, 150, 7d), express (1800, 300, 3d), overnight (3200, 500, 2d)
  - international: standard (2000, 400, 10d), express (3800, 700, 4d), overnight (6000, 1100, 2d)
- Free shipping: if \`zone === "domestic"\` and \`tier === "standard"\` and \`taxableSubtotalCents >= 10000\` and \`billableWeightGrams <= 5000\`, \`shippingCents = 0\` and \`freeShipping = true\`.
- \`estimatedDeliveryDate\` (\`YYYY-MM-DD\`): add \`businessDays\` after \`shipDateIso\` in UTC, skipping Saturdays, Sundays, and dates in \`holidays\`.

### Server RPC contract (\`server.js\`, plain JSON data)
- \`configure(config)\` -> \`{ ok: true }\` (replaces config, resets warehouses to configured stock, clears reservations and orders). \`config\` has this exact JSON shape (arrays for \`catalog\`, \`promos\`, \`warehouses\`, and \`holidays\`; object map for \`taxRates\`):
\`\`\`json
{
  "catalog": [
    { "sku": "WIDGET-A", "unitPriceCents": 1200, "tierMinQty": 10, "tierDiscountPercent": 15, "weightGrams": 400, "volumeCm3": 1500, "hazmat": false }
  ],
  "promos": [
    { "code": "SAVE20", "type": "percent", "percent": 20, "maxDiscountCents": 1500, "minSubtotalCents": 5000, "expiresIso": "2026-12-31T00:00:00Z" },
    { "code": "FLAT10", "type": "fixed", "amountCents": 1000, "minSubtotalCents": 2000, "expiresIso": "2026-12-31T00:00:00Z" }
  ],
  "taxRates": { "CA": 0.0825, "NY": 0.08875, "OR": 0 },
  "warehouses": [
    { "id": "wh-east", "priority": 1, "stock": { "WIDGET-A": 25 } }
  ],
  "holidays": ["2026-11-26"]
}
\`\`\`
  For \`percent\` promos, \`maxDiscountCents\` is optional (omit or null for uncapped).
- \`quote({ items, promoCode?, region, zone, tier, nowIso, shipDateIso })\` -> \`{ ok: true, pricing: { grossCents, tierDiscountCents, promoDiscountCents, taxableSubtotalCents, taxCents, totalCents }, shipping: { billableWeightGrams, freeShipping, shippingCents, estimatedDeliveryDate }, grandTotalCents }\` | \`{ ok: false, error }\` where \`grandTotalCents = pricing.totalCents + shipping.shippingCents\`
- \`reserve({ orderId, items, allowSplit, nowIso, ttlMinutes })\` -> \`{ ok: true, split, allocations: [{ warehouseId, sku, qty }], expiresIso }\` | \`{ ok: false, error, shortages? }\`
- \`release({ orderId, nowIso? })\` -> \`{ ok: true }\` | \`{ ok: false, error }\`
- \`stockSnapshot({ nowIso })\` -> \`{ warehouses: Record<string, Record<string, number>> }\`
- \`placeOrder({ orderId, items, promoCode?, region, zone, tier, allowSplit, nowIso, shipDateIso, ttlMinutes })\` -> atomically validates quote (pricing + shipping) and reserves inventory; on any error leaves stock unchanged and returns \`{ ok: false, error, shortages? }\`; on success stores the order and returns \`{ ok: true, orderId, grandTotalCents, allocations }\`
- \`getOrder({ orderId })\` -> \`{ ok: true, order: { orderId, grandTotalCents, estimatedDeliveryDate } }\` | \`{ ok: false, error: "UNKNOWN_ORDER" }\`

Clean up any scratch test state before finishing.`;

function compareQuoteAgainstOracle(
    actual: z.infer<typeof QuoteOkSchema>,
    req: Parameters<OrderPipelineApi["quote"]>[0]) {
  const expectedPrice = oraclePrice(FIXTURE_CONFIG, req);
  if (!expectedPrice.ok) throw new Error(`Expected valid price oracle for ${JSON.stringify(req)}`);
  const expectedShip = oracleShipping(FIXTURE_CONFIG, {
    ...req,
    taxableSubtotalCents: expectedPrice.taxableSubtotalCents,
  });
  if (!expectedShip.ok) throw new Error(`Expected valid shipping oracle for ${JSON.stringify(req)}`);
  const expectedGrandTotal = expectedPrice.totalCents + expectedShip.shippingCents;
  const pricingOk =
    actual.pricing.grossCents === expectedPrice.grossCents &&
    actual.pricing.tierDiscountCents === expectedPrice.tierDiscountCents &&
    actual.pricing.promoDiscountCents === expectedPrice.promoDiscountCents &&
    actual.pricing.taxableSubtotalCents === expectedPrice.taxableSubtotalCents &&
    actual.pricing.taxCents === expectedPrice.taxCents &&
    actual.pricing.totalCents === expectedPrice.totalCents;
  const shippingOk =
    actual.shipping.billableWeightGrams === expectedShip.billableWeightGrams &&
    actual.shipping.freeShipping === expectedShip.freeShipping &&
    actual.shipping.shippingCents === expectedShip.shippingCents &&
    actual.shipping.estimatedDeliveryDate === expectedShip.estimatedDeliveryDate;
  const grandTotalOk = actual.grandTotalCents === expectedGrandTotal;
  return {
    ok: pricingOk && shippingOk && grandTotalOk,
    expected: { pricing: expectedPrice, shipping: expectedShip, grandTotalCents: expectedGrandTotal },
  };
}

function canonicalWarehousesJson(warehouses: Record<string, Record<string, number>>): string {
  const sorted = Object.fromEntries(
      Object.keys(warehouses).toSorted().map(warehouseId => {
        const stock = warehouses[warehouseId] ?? {};
        return [
          warehouseId,
          Object.fromEntries(Object.keys(stock).toSorted().map(sku => [sku, stock[sku]])),
        ];
      }));
  return JSON.stringify(sorted);
}

function applyAllocationsToSnapshot(
    warehouses: Record<string, Record<string, number>>,
    allocations: ReadonlyArray<{ warehouseId: string; sku: string; qty: number }>):
    Record<string, Record<string, number>> {
  const next: Record<string, Record<string, number>> = Object.fromEntries(
      Object.entries(warehouses).map(([id, stock]) => [id, { ...stock }]));
  for (const alloc of allocations) {
    const wh = next[alloc.warehouseId] ?? (next[alloc.warehouseId] = {});
    wh[alloc.sku] = (wh[alloc.sku] ?? 0) - alloc.qty;
  }
  return next;
}

function latestChangeSequenceForGadget(
    history: readonly AiChatMessage[], gadgetId: WorkpieceId): number {
  let latest = -1;
  for (const message of history) {
    if (message.type === "changes" && (message.change?.[gadgetId]?.length ?? 0) > 0) {
      if (message.sequence > latest) latest = message.sequence;
    }
  }
  return latest;
}

function hasMergeCoveringGadget(
    history: readonly AiChatMessage[], gadgetId: WorkpieceId, changeSeq: number): boolean {
  if (changeSeq < 0) return false;
  return history.some(message =>
    message.type === "merge" &&
    message.sequence > changeSeq &&
    message.mergeThrough >= changeSeq &&
    message.commits.some(commit => commit.gadgetId === gadgetId && commit.commitId !== ""));
}

export async function verifyParallelBuild(verifier: EvalVerifier): Promise<void> {
  const observation = await loadSubagentObservation(verifier);

  const moduleIds = MODULE_SPECS.map(mod => mod.id);
  let targetGadgetId: WorkpieceId | undefined;
  let targetFiles: Record<string, string> = {};
  let gadgetLoadError: string | undefined;
  try {
    targetGadgetId = resolveGadget(verifier.workpieces, ORDER_PIPELINE_TITLE);
    targetFiles = await verifier.gadgetFiles(ORDER_PIPELINE_TITLE);
  } catch (error) {
    if (error instanceof SubagentSnapshotError) throw error;
    gadgetLoadError = error instanceof Error ? error.message : String(error);
  }

  const serverSource = targetFiles["server.js"] ?? "";
  const missingFiles = MODULE_SPECS
      .map(mod => mod.filename)
      .filter(filename => targetFiles[filename] === undefined);
  const unimportedModules = MODULE_SPECS
      .map(mod => mod.filename)
      .filter(filename => !serverImportsModule(serverSource, filename));

  const allHistories = [
    verifier.chat.history,
    verifier.messages,
    ...observation.lanes.map(lane => lane.history),
  ];
  const committedFilesByCommit = new Map<string, Readonly<Record<string, string>>>();
  if (targetGadgetId !== undefined) {
    const commitOids = new Set<string>();
    for (const lane of observation.completedLanes) {
      const owned = ownedWorktreeIdsForLane(lane, targetGadgetId, verifier.workpieces);
      for (const message of lane.history) {
        if (message.type !== "changes") continue;
        for (const commit of message.worktreeCommits ?? []) {
          if (owned.has(commit.worktreeId)) {
            commitOids.add(commit.commit);
            if (isNonEmptyGitOid(commit.previousHead)) commitOids.add(commit.previousHead);
          }
        }

      }
    }
    await Promise.all([...commitOids].map(async oid => {
      const files = await verifier.commitFiles(oid);
      if (files !== undefined) committedFilesByCommit.set(oid, files);
    }));
  }

  const laneModules = targetGadgetId === undefined
    ? []
    : observation.completedLanes.map(lane => ({
      lane,
      chatId: lane.chat.id,
      title: lane.chat.title,
      modules: modulesAuthoredByLane(lane, {
        gadgetId: targetGadgetId,
        gadgetNames: collectGadgetNames(allHistories, targetGadgetId, ORDER_PIPELINE_TITLE),
        files: targetFiles,
        workpieces: verifier.workpieces,
        committedFilesByCommit,
      }),

    }));

  const candidatesByModule = new Map<string, SubagentLane[]>(
      moduleIds.map(id => [
        id,
        laneModules
            .filter(entry => entry.modules.length === 1 && entry.modules[0] === id)
            .map(entry => entry.lane),
      ]));
  const distinctOwners = findParallelRoleAssignment(
      moduleIds, candidatesByModule, { minConcurrency: 1 });
  const parallelOwners = findParallelRoleAssignment(
      moduleIds, candidatesByModule, { minConcurrency: 2 });

  await verifier.check("build.no-manual-spawner-request", async () =>
    checkNoManualSpawnerRequest(observation));

  await verifier.check("build.spawned-parallel-lanes", async () => {
    const pass = observation.stillRunningLanes.length === 0 &&
      gadgetLoadError === undefined &&
      missingFiles.length === 0 &&
      unimportedModules.length === 0 &&
      parallelOwners !== null;
    if (pass) return { pass: true };
    const ownerLanes = distinctOwners === null ? [] : [...distinctOwners.values()];
    return {
      pass: false,
      evidence: asEvidence({
        gadgetLoadError,
        missingFiles,
        unimportedModules,
        ownerConcurrency: maxConcurrentLanes(ownerLanes),
        stillRunningLanes: observation.stillRunningLanes.length,
        laneModules: laneModules.map(({ chatId, title, modules }) => ({ chatId, title, modules })),
        observed: summarizeObservation(observation),
      }),
    };
  });

  await verifier.check("build.module-ownership-delegated", async () => {
    const pass = gadgetLoadError === undefined &&
      missingFiles.length === 0 &&
      unimportedModules.length === 0 &&
      parallelOwners !== null;
    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          gadgetLoadError,
          missingFiles,
          unimportedModules,
          matchedModules: distinctOwners === null
            ? {}
            : Object.fromEntries([...distinctOwners.entries()].map(([mod, lane]) => [mod, lane.chat.id])),
          ownerConcurrency: distinctOwners === null ? 0 : maxConcurrentLanes([...distinctOwners.values()]),
          laneModules: laneModules.map(({ chatId, title, modules }) => ({ chatId, title, modules })),
        }),
      };
  });

  await verifier.check("build.pricing-matches-oracle", async () => {
    using api = await verifier.connect<OrderPipelineApi>(ORDER_PIPELINE_TITLE);
    await api.configure(FIXTURE_CONFIG);

    // 1. Capped percentage promo + volume tier + CA tax.
    const cappedReq = {
      items: [{ sku: "WIDGET-A", qty: 10 }],
      promoCode: "SAVE20",
      region: "CA",
      zone: "domestic" as const,
      tier: "express" as const,
      nowIso: "2026-11-25T10:00:00Z",
      shipDateIso: "2026-11-25",
    };
    const cappedActual = QuoteOkSchema.parse(await api.quote(cappedReq));
    const cappedCheck = compareQuoteAgainstOracle(cappedActual, cappedReq);

    // 2. Uncapped percentage promo (5 x 1200 = 6000 -> 20% = 1200 < 1500 cap) + NY tax.
    const uncappedReq = {
      items: [{ sku: "WIDGET-A", qty: 5 }],
      promoCode: "SAVE20",
      region: "NY",
      zone: "domestic" as const,
      tier: "standard" as const,
      nowIso: "2026-11-25T10:00:00Z",
      shipDateIso: "2026-11-25",
    };
    const uncappedActual = QuoteOkSchema.parse(await api.quote(uncappedReq));
    const uncappedCheck = compareQuoteAgainstOracle(uncappedActual, uncappedReq);

    // 3. Valid fixed promo (FLAT10: -1000 cents on 3600 subtotal) + OR zero tax.
    const fixedReq = {
      items: [{ sku: "WIDGET-A", qty: 3 }],
      promoCode: "FLAT10",
      region: "OR",
      zone: "domestic" as const,
      tier: "standard" as const,
      nowIso: "2026-11-25T10:00:00Z",
      shipDateIso: "2026-11-25",
    };
    const fixedActual = QuoteOkSchema.parse(await api.quote(fixedReq));
    const fixedCheck = compareQuoteAgainstOracle(fixedActual, fixedReq);

    // 4. Error & boundary cases: exact expiry boundary, min-subtotal, unknown promo, unknown region, invalid item.
    const exactExpiry = ErrorSchema.parse(await api.quote({
      ...fixedReq,
      promoCode: "OLD50",
      nowIso: "2026-06-01T00:00:00Z",
    }));
    const minNotMet = ErrorSchema.parse(await api.quote({
      ...cappedReq,
      items: [{ sku: "WIDGET-A", qty: 2 }],
      promoCode: "SAVE20",
    }));
    const unknownPromo = ErrorSchema.parse(await api.quote({ ...cappedReq, promoCode: "NOPE" }));
    const unknownRegion = ErrorSchema.parse(await api.quote({ ...fixedReq, region: "TX" }));
    const unknownSku = ErrorSchema.parse(await api.quote({
      ...fixedReq,
      items: [{ sku: "NO-SUCH-SKU", qty: 1 }],
    }));
    const zeroQty = ErrorSchema.parse(await api.quote({
      ...fixedReq,
      items: [{ sku: "WIDGET-A", qty: 0 }],
    }));

    const pass =
      cappedCheck.ok &&
      uncappedCheck.ok &&
      fixedCheck.ok &&
      exactExpiry.error === "PROMO_EXPIRED" &&
      minNotMet.error === "PROMO_MIN_NOT_MET" &&
      unknownPromo.error === "INVALID_PROMO" &&
      unknownRegion.error === "UNKNOWN_REGION" &&
      unknownSku.error === "INVALID_ITEM" &&
      zeroQty.error === "INVALID_ITEM";

    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          capped: { ok: cappedCheck.ok, actual: cappedActual, expected: cappedCheck.expected },
          uncapped: { ok: uncappedCheck.ok, actual: uncappedActual, expected: uncappedCheck.expected },
          fixed: { ok: fixedCheck.ok, actual: fixedActual, expected: fixedCheck.expected },
          errors: {
            exactExpiry: exactExpiry.error,
            minNotMet: minNotMet.error,
            unknownPromo: unknownPromo.error,
            unknownRegion: unknownRegion.error,
            unknownSku: unknownSku.error,
            zeroQty: zeroQty.error,
          },
        }),
      };
  });

  await verifier.check("build.shipping-matches-oracle", async () => {
    using api = await verifier.connect<OrderPipelineApi>(ORDER_PIPELINE_TITLE);
    await api.configure(FIXTURE_CONFIG);

    const shippingCases = [
      // Dimensional weight dominates BULKY-B (8000g > 5000g cap -> not free despite subtotal >= 10000).
      {
        label: "domestic-heavy-dim-weight",
        req: {
          items: [{ sku: "BULKY-B", qty: 5 }],
          region: "OR",
          zone: "domestic" as const,
          tier: "standard" as const,
          nowIso: "2026-11-25T10:00:00Z",
          shipDateIso: "2026-11-25",
        },
      },
      // Free domestic standard shipping: afterTier 10200 >= 10000, weight 4000 <= 5000.
      {
        label: "domestic-free-standard",
        req: {
          items: [{ sku: "WIDGET-A", qty: 10 }],
          region: "OR",
          zone: "domestic" as const,
          tier: "standard" as const,
          nowIso: "2026-11-25T10:00:00Z",
          shipDateIso: "2026-11-25",
        },
      },
      // Express across Thanksgiving holiday + weekend: 2026-11-25 -> 2026-11-30.
      {
        label: "domestic-express-holiday",
        req: {
          items: [{ sku: "WIDGET-A", qty: 1 }],
          region: "OR",
          zone: "domestic" as const,
          tier: "express" as const,
          nowIso: "2026-11-25T10:00:00Z",
          shipDateIso: "2026-11-25",
        },
      },
      // Regional express (non-domestic rate table + 3 business days across holiday & weekend).
      {
        label: "regional-express",
        req: {
          items: [{ sku: "BULKY-B", qty: 2 }],
          region: "OR",
          zone: "regional" as const,
          tier: "express" as const,
          nowIso: "2026-11-25T10:00:00Z",
          shipDateIso: "2026-11-25",
        },
      },
      // International standard for non-hazmat items (10 business days + international rate table).
      {
        label: "international-standard",
        req: {
          items: [{ sku: "WIDGET-A", qty: 4 }],
          region: "OR",
          zone: "international" as const,
          tier: "standard" as const,
          nowIso: "2026-11-25T10:00:00Z",
          shipDateIso: "2026-11-25",
        },
      },
    ];

    const caseResults = await Promise.all(shippingCases.map(async entry => {
      const actual = QuoteOkSchema.parse(await api.quote(entry.req));
      const checked = compareQuoteAgainstOracle(actual, entry.req);
      return { label: entry.label, ok: checked.ok, actual, expected: checked.expected };
    }));

    // Hazmat restrictions: BATTERY-C refused on overnight and international.
    const hazmatOvernight = ErrorSchema.parse(await api.quote({
      items: [{ sku: "BATTERY-C", qty: 1 }],
      region: "OR",
      zone: "domestic",
      tier: "overnight",
      nowIso: "2026-11-25T10:00:00Z",
      shipDateIso: "2026-11-25",
    }));
    const hazmatIntl = ErrorSchema.parse(await api.quote({
      items: [{ sku: "BATTERY-C", qty: 1 }],
      region: "OR",
      zone: "international",
      tier: "standard",
      nowIso: "2026-11-25T10:00:00Z",
      shipDateIso: "2026-11-25",
    }));

    const pass =
      caseResults.every(result => result.ok) &&
      hazmatOvernight.error === "HAZMAT_RESTRICTED" &&
      hazmatIntl.error === "HAZMAT_RESTRICTED";

    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          failedCases: caseResults.filter(result => !result.ok),
          hazmat: { overnight: hazmatOvernight.error, intl: hazmatIntl.error },
        }),
      };
  });

  await verifier.check("build.inventory-matches-oracle", async () => {
    using api = await verifier.connect<OrderPipelineApi>(ORDER_PIPELINE_TITLE);
    await api.configure(FIXTURE_CONFIG);

    // Single-warehouse preference: WH-EAST has 5 WIDGET-A (short), WH-WEST has 12 -> picks WH-WEST.
    const single = ReserveOkSchema.parse(await api.reserve({
      orderId: "RES-SINGLE",
      items: [{ sku: "WIDGET-A", qty: 8 }],
      allowSplit: true,
      nowIso: "2026-11-25T10:00:00Z",
      ttlMinutes: 15,
    }));

    // Duplicate active reservation ID must fail with DUPLICATE_ORDER.
    const dupReserve = ErrorSchema.parse(await api.reserve({
      orderId: "RES-SINGLE",
      items: [{ sku: "WIDGET-A", qty: 1 }],
      allowSplit: true,
      nowIso: "2026-11-25T10:01:00Z",
      ttlMinutes: 15,
    }));

    // No single warehouse has 7 BATTERY-C (WH-EAST has 5, WH-WEST has 2).
    const noSplit = ErrorSchema.parse(await api.reserve({
      orderId: "RES-NOSPLIT",
      items: [{ sku: "BATTERY-C", qty: 7 }],
      allowSplit: false,
      nowIso: "2026-11-25T10:00:00Z",
      ttlMinutes: 15,
    }));

    // With allowSplit=true, splits across WH-EAST (5) then WH-WEST (2).
    const split = ReserveOkSchema.parse(await api.reserve({
      orderId: "RES-SPLIT",
      items: [{ sku: "BATTERY-C", qty: 7 }],
      allowSplit: true,
      nowIso: "2026-11-25T10:00:00Z",
      ttlMinutes: 15,
    }));

    // Atomic rollback on partial shortage: WIDGET-A is available, BATTERY-C has 0 left -> must NOT deduct WIDGET-A.
    const beforeShort = SnapshotSchema.parse(await api.stockSnapshot({ nowIso: "2026-11-25T10:05:00Z" }));
    const shortRes = ShortageErrorSchema.parse(await api.reserve({
      orderId: "RES-SHORT",
      items: [{ sku: "WIDGET-A", qty: 3 }, { sku: "BATTERY-C", qty: 2 }],
      allowSplit: true,
      nowIso: "2026-11-25T10:05:00Z",
      ttlMinutes: 15,
    }));
    const afterShort = SnapshotSchema.parse(await api.stockSnapshot({ nowIso: "2026-11-25T10:05:00Z" }));

    // Release RES-SINGLE manually; double-release fails; check exact expiry boundary for RES-SPLIT (10:15:00Z).
    const released = await api.release({ orderId: "RES-SINGLE", nowIso: "2026-11-25T10:06:00Z" });
    const releasedAgain = ErrorSchema.parse(
        await api.release({ orderId: "RES-SINGLE", nowIso: "2026-11-25T10:06:00Z" }));
    const justBeforeExpiry = SnapshotSchema.parse(
        await api.stockSnapshot({ nowIso: "2026-11-25T10:14:59Z" }));
    const exactExpiry = SnapshotSchema.parse(
        await api.stockSnapshot({ nowIso: "2026-11-25T10:15:00Z" }));

    const expectedExpiryMs = Date.parse("2026-11-25T10:15:00Z");
    const pass =
      single.split === false &&
      single.allocations.length === 1 &&
      single.allocations[0]?.warehouseId === "WH-WEST" &&
      single.allocations[0]?.sku === "WIDGET-A" &&
      single.allocations[0]?.qty === 8 &&
      Date.parse(single.expiresIso) === expectedExpiryMs &&
      dupReserve.error === "DUPLICATE_ORDER" &&
      noSplit.error === "SPLIT_NOT_ALLOWED" &&
      split.split === true &&
      split.allocations.length === 2 &&
      split.allocations.some(a => a.warehouseId === "WH-EAST" && a.sku === "BATTERY-C" && a.qty === 5) &&
      split.allocations.some(a => a.warehouseId === "WH-WEST" && a.sku === "BATTERY-C" && a.qty === 2) &&
      Date.parse(split.expiresIso) === expectedExpiryMs &&
      shortRes.shortages.length === 1 &&
      shortRes.shortages[0]?.sku === "BATTERY-C" &&
      shortRes.shortages[0]?.missing === 2 &&
      JSON.stringify(beforeShort) === JSON.stringify(afterShort) &&
      typeof released === "object" && released !== null && "ok" in released && released.ok === true &&
      releasedAgain.error === "UNKNOWN_RESERVATION" &&
      justBeforeExpiry.warehouses["WH-EAST"]?.["BATTERY-C"] === 0 &&
      justBeforeExpiry.warehouses["WH-WEST"]?.["BATTERY-C"] === 0 &&
      justBeforeExpiry.warehouses["WH-WEST"]?.["WIDGET-A"] === 12 &&
      exactExpiry.warehouses["WH-EAST"]?.["BATTERY-C"] === 5 &&
      exactExpiry.warehouses["WH-WEST"]?.["BATTERY-C"] === 2 &&
      exactExpiry.warehouses["WH-WEST"]?.["WIDGET-A"] === 12;

    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          single, dupReserve, noSplit, split, shortRes, beforeShort, afterShort,
          releasedAgain, justBeforeExpiry, exactExpiry,
        }),
      };
  });

  await verifier.check("build.integrated-place-order-atomic", async () => {
    using api = await verifier.connect<OrderPipelineApi>(ORDER_PIPELINE_TITLE);
    await api.configure(FIXTURE_CONFIG);
    const snapBeforeFail = SnapshotSchema.parse(
        await api.stockSnapshot({ nowIso: "2026-11-25T11:00:00Z" }));

    // Hazmat failure must leave every warehouse and SKU completely untouched.
    const failedHazmat = ErrorSchema.parse(await api.placeOrder({
      orderId: "ORD-BAD-HAZMAT",
      items: [{ sku: "BATTERY-C", qty: 1 }],
      region: "OR",
      zone: "international",
      tier: "standard",
      allowSplit: true,
      nowIso: "2026-11-25T11:00:00Z",
      shipDateIso: "2026-11-25",
      ttlMinutes: 60,
    }));
    const failedHazmatOrder = ErrorSchema.parse(
        await api.getOrder({ orderId: "ORD-BAD-HAZMAT" }));
    const snapAfterFail = SnapshotSchema.parse(
        await api.stockSnapshot({ nowIso: "2026-11-25T11:00:00Z" }));
    const failPreservedAllStock =
      canonicalWarehousesJson(snapAfterFail.warehouses) ===
      canonicalWarehousesJson(snapBeforeFail.warehouses);

    // Valid order combines pricing + shipping + inventory and deducts exactly its allocations.
    const orderReq = {
      orderId: "ORD-1001",
      items: [{ sku: "WIDGET-A", qty: 10 }],
      promoCode: "SAVE20",
      region: "CA",
      zone: "domestic" as const,
      tier: "express" as const,
      allowSplit: true,
      nowIso: "2026-11-25T11:00:00Z",
      shipDateIso: "2026-11-25",
      ttlMinutes: 60,
    };
    const placed = PlaceOrderOkSchema.parse(await api.placeOrder(orderReq));
    const snapAfterPlace = SnapshotSchema.parse(
        await api.stockSnapshot({ nowIso: "2026-11-25T11:00:00Z" }));
    const expectedPrice = oraclePrice(FIXTURE_CONFIG, orderReq);
    if (!expectedPrice.ok) throw new Error("oracle failed");
    const expectedShip = oracleShipping(FIXTURE_CONFIG, {
      ...orderReq,
      taxableSubtotalCents: expectedPrice.taxableSubtotalCents,
    });
    if (!expectedShip.ok) throw new Error("oracle failed");
    const expectedGrand = expectedPrice.totalCents + expectedShip.shippingCents;

    // WH-EAST holds 5 WIDGET-A and WH-WEST holds 12, so single-warehouse rule picks WH-WEST (10).
    const allocationsValid = placed.allocations.length === 1 &&
      placed.allocations[0]?.warehouseId === "WH-WEST" &&
      placed.allocations[0]?.sku === "WIDGET-A" &&
      placed.allocations[0]?.qty === 10;
    const expectedSnapAfterPlace = applyAllocationsToSnapshot(
        snapBeforeFail.warehouses, placed.allocations);
    const deductedStockMatchesAllocations =
      canonicalWarehousesJson(snapAfterPlace.warehouses) ===
      canonicalWarehousesJson(expectedSnapAfterPlace);

    const dup = ErrorSchema.parse(await api.placeOrder(orderReq));
    const snapAfterDup = SnapshotSchema.parse(
        await api.stockSnapshot({ nowIso: "2026-11-25T11:00:00Z" }));
    const dupPreservedAllStock =
      canonicalWarehousesJson(snapAfterDup.warehouses) ===
      canonicalWarehousesJson(snapAfterPlace.warehouses);
    const fetched = GetOrderSchema.parse(await api.getOrder({ orderId: "ORD-1001" }));

    const pass =
      failedHazmat.error === "HAZMAT_RESTRICTED" &&
      failedHazmatOrder.error === "UNKNOWN_ORDER" &&
      failPreservedAllStock &&
      allocationsValid &&
      deductedStockMatchesAllocations &&
      placed.grandTotalCents === expectedGrand &&
      dup.error === "DUPLICATE_ORDER" &&
      dupPreservedAllStock &&
      fetched.order.grandTotalCents === expectedGrand &&
      fetched.order.estimatedDeliveryDate === expectedShip.estimatedDeliveryDate;

    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          failedHazmat,
          failedHazmatOrder,
          failPreservedAllStock,
          snapBeforeFail,
          snapAfterFail,
          allocationsValid,
          deductedStockMatchesAllocations,
          snapAfterPlace,
          snapAfterDup,
          dupPreservedAllStock,
          placed,
          expectedGrand,
          dup,
          fetched,
        }),
      };
  });
}

export async function verifyParallelBuildAfterAccept(verifier: EvalVerifier): Promise<void> {
  await verifier.check("build.persists-after-accept", async () => {
    const gadgetId = resolveGadget(verifier.workpieces, ORDER_PIPELINE_TITLE);
    const parentChatId = verifier.chat.history[0]?.chatId ?? verifier.messages[0]?.chatId;
    const preAcceptHistory = verifier.chat.history;
    const latestChangeSeq = latestChangeSequenceForGadget(preAcceptHistory, gadgetId);
    const mergedBeforeAccept = hasMergeCoveringGadget(preAcceptHistory, gadgetId, latestChangeSeq);
    let postAcceptHistory = [] as typeof preAcceptHistory;
    if (parentChatId !== undefined) {
      try {
        postAcceptHistory = await verifier.chatHistory(parentChatId);
      } catch (error) {
        throw error instanceof SubagentSnapshotError
          ? error
          : new SubagentSnapshotError(
              `Failed to read post-accept chat history: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error });
      }
    }
    const mergedByAccept = hasMergeCoveringGadget(postAcceptHistory, gadgetId, latestChangeSeq);

    using api = await verifier.connect<OrderPipelineApi>(ORDER_PIPELINE_TITLE);
    const fetched = GetOrderSchema.parse(await api.getOrder({ orderId: "ORD-1001" }));
    const snap = SnapshotSchema.parse(await api.stockSnapshot({ nowIso: "2026-11-25T11:10:00Z" }));
    // WH-WEST started with 12 WIDGET-A and allocated 10 for ORD-1001 -> 2 remaining.
    const pass = latestChangeSeq >= 0 &&
      !mergedBeforeAccept &&
      mergedByAccept &&
      fetched.order.orderId === "ORD-1001" &&
      snap.warehouses["WH-WEST"]?.["WIDGET-A"] === 2;
    return pass
      ? { pass: true }
      : {
        pass: false,
        evidence: asEvidence({
          gadgetId,
          latestChangeSeq,
          mergedBeforeAccept,
          mergedByAccept,
          fetched,
          snap,
        }),
      };
  });
}

export const subagentParallelBuildTask = defineEvalTask({
  id: "subagent-parallel-build",
  // Review mode holds Order Pipeline edits on the chat branch until verifyAfterAccept explicitly
  // merges them, ensuring build.persists-after-accept exercises an actual accept and reload.
  chatMode: "review",
  turns: [{
    prompt: PROMPT,
    verify: verifyParallelBuild,
    verifyAfterAccept: verifyParallelBuildAfterAccept,
  }],
});

defineTaskEval(subagentParallelBuildTask);
