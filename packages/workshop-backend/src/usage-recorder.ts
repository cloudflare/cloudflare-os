import type { Usage } from "@earendil-works/pi-ai";
import type { AdminUsagePurpose, NamedUser } from "@gadgets/workshop-shared/api";
import { createWorkshopLogger } from "./observability.js";
import {
  usageDay, type BlueprintUse, type BlueprintUseKind, type UsageBatch, type UsageRow,
} from "./usage-store.js";

const logger = createWorkshopLogger("workshop.usage");

// How long a recorder gathers usage before sending it: a turn's steps, and the AI Gateway costs
// that land after it, reach the directory as one batch.
const FLUSH_DELAY_MS = 5_000;

/** Whom and what a model request is charged to, in the deployment's usage. */
export type UsageCharge = {
  /** The canonical id of the person whose turn, model or gadget made the request. */
  userId: string;
  /** The model's id, as the chat's author names it. */
  model: string;
  purpose: AdminUsagePurpose;
  /** The request's tokens, as the provider reported them. */
  usage: Usage;
};

/** The usage row one model request adds: one call, its tokens, and `cost` dollars, all of them
 * confirmed when AI Gateway priced it. */
export function chargeRow(charge: UsageCharge, cost: number, confirmed: boolean,
                          at = Date.now()): UsageRow {
  let { usage } = charge;
  return {
    day: usageDay(at), userId: charge.userId, model: charge.model, purpose: charge.purpose,
    calls: 1, turns: 0, input: usage.input, output: usage.output, cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite, cost, confirmedCost: confirmed ? cost : 0,
  };
}

/**
 * Gathers one workspace's usage (model requests, turns, gadgets made, blueprints used and
 * published) and sends it to the deployment directory a few seconds after the first of it, as one
 * UsageBatch: never per request. Held in memory, so what a restart catches unsent is lost, as the
 * directory's other feeds are best-effort.
 */
export class UsageRecorder {
  #rows = new Map<string, UsageRow>();
  #gadgets = new Map<string, { day: string; userId: string; count: number }>();
  #uses: BlueprintUse[] = [];
  #published: NonNullable<UsageBatch["published"]> = [];
  #scheduled = false;

  /** `send` delivers a batch to the directory; `waitUntil` keeps the object up until it has. */
  constructor(private workspaceId: string, private send: (batch: UsageBatch) => Promise<void>,
              private waitUntil: (promise: Promise<unknown>) => void) {}

  /** A model request that cost `cost` dollars, confirmed when AI Gateway priced it. */
  charge(charge: UsageCharge, cost: number, confirmed: boolean): void {
    this.#add(chargeRow(charge, cost, confirmed));
  }

  /** An agent turn `userId` started (or that ran on their model), on `model`. */
  turn(userId: string, model: string, purpose: AdminUsagePurpose): void {
    this.#add({
      day: usageDay(Date.now()), userId, model, purpose, calls: 0, turns: 1, input: 0, output: 0,
      cacheRead: 0, cacheWrite: 0, cost: 0, confirmedCost: 0,
    });
  }

  /** A gadget `userId` made permanent. */
  gadgetCreated(userId: string): void {
    let day = usageDay(Date.now());
    let key = JSON.stringify([day, userId]);
    let entry = this.#gadgets.get(key);
    if (entry) entry.count++;
    else this.#gadgets.set(key, { day, userId, count: 1 });
    this.#schedule();
  }

  /** A gadget `userId` made from a blueprint, which `title` and `author` name. */
  blueprintUsed(blueprintId: string, title: string, userId: string, kind: BlueprintUseKind,
                author?: NamedUser): void {
    this.#uses.push({
      blueprintId, title, userId, kind, day: usageDay(Date.now()),
      ...author && { author: { id: author.id, name: author.name } },
    });
    this.#schedule();
  }

  /** A blueprint first published from this workspace: its build cost is the workspace's spend
   * up to now, which the same batch brings up to date. */
  published(blueprintId: string, title: string, author: NamedUser): void {
    this.#published.push({ blueprintId, title, author: { id: author.id, name: author.name } });
    this.#schedule();
  }

  #add(row: UsageRow): void {
    let key = JSON.stringify([row.day, row.userId, row.model, row.purpose]);
    let sum = this.#rows.get(key);
    if (sum) {
      for (let field of ["calls", "turns", "input", "output", "cacheRead", "cacheWrite", "cost",
                         "confirmedCost"] as const) {
        sum[field] += row[field];
      }
    } else {
      this.#rows.set(key, row);
    }
    this.#schedule();
  }

  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    // Only the send is waited for: waiting out the delay too would hold the object up for it.
    setTimeout(() => this.waitUntil(this.flush()), FLUSH_DELAY_MS);
  }

  /** Send what has gathered now. Logs a failure, losing that batch, and never throws. */
  async flush(): Promise<void> {
    this.#scheduled = false;
    let batch: UsageBatch = { workspaceId: this.workspaceId };
    if (this.#rows.size) batch.usage = [...this.#rows.values()];
    if (this.#gadgets.size) batch.gadgetsCreated = [...this.#gadgets.values()];
    if (this.#uses.length) batch.blueprintUses = this.#uses;
    if (this.#published.length) batch.published = this.#published;
    this.#rows = new Map();
    this.#gadgets = new Map();
    this.#uses = [];
    this.#published = [];
    if (Object.keys(batch).length === 1) return;
    try {
      await this.send(batch);
    } catch (error) {
      logger.warn("failed to record workspace usage", { event: "usage.record.failed", error });
    }
  }
}
