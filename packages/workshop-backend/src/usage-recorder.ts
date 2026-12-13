import type { Usage } from "@earendil-works/pi-ai";
import type {
  AdminUsageConnectionSource, AdminUsagePurpose, NamedUser,
} from "@gadgets/workshop-shared/api";
import { createWorkshopLogger } from "./observability.js";
import { usageDay, type BlueprintUseKind, type UsageBatch, type UsageRow } from "./usage-store.js";

const logger = createWorkshopLogger("workshop.usage");

/** How long a workspace gathers usage before sending it, from the first of it: a turn's steps,
 * and the AI Gateway costs that land after it, reach UsageDurableObject as one batch. */
export const USAGE_FLUSH_DELAY_MS = 30_000;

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

/** What a workspace gathers into a batch: a UsageBatch less its workspace, number and `about`. */
export type GatheredUsage = Omit<UsageBatch, "workspaceId" | "sequence" | "about">;

/**
 * A workspace's usage not yet acknowledged, kept for good once there is any (see UsageRecorder):
 * the number of the last batch it made; what it has gathered since, from `since` (epoch ms); the
 * batch it made last, until UsageDurableObject acknowledges it, last sent at `sentAt` (and
 * whether it is the one that reports the workspace deleted); what
 * `about` it reported that UsageDurableObject acknowledged; and, once the workspace is deleted,
 * whether a batch saying so is acknowledged yet.
 * A record from before batches were numbered is `{since, batch}`, still gathering.
 */
export type PendingUsage = {
  sequence: number;
  gathered?: { since: number; batch: GatheredUsage };
  sending?: { sentAt: number; batch: UsageBatch; deletion?: true };
  described?: string;
  deleted?: "reporting" | "reported";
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

const SUMMED = ["calls", "turns", "input", "output", "cacheRead", "cacheWrite", "cost",
  "confirmedCost"] as const;

// `from` added into `into`, coalesced by the keys UsageStore rolls up by.
function merge(into: GatheredUsage, from: GatheredUsage): void {
  for (let row of from.usage ?? []) {
    let sum = (into.usage ??= []).find(other => other.day === row.day &&
        other.userId === row.userId && other.model === row.model && other.purpose === row.purpose);
    if (!sum) into.usage.push({ ...row });
    else for (let field of SUMMED) sum[field] += row[field];
  }
  for (let gadgets of from.gadgetsCreated ?? []) {
    // One naming its gadget stays apart, its maker to be recorded.
    let list = into.gadgetsCreated ??= [];
    let sum = gadgets.gadgetId === undefined ? list.find(other => other.day === gadgets.day &&
      other.userId === gadgets.userId && other.gadgetId === undefined) : undefined;
    if (sum) sum.count += gadgets.count;
    else list.push({ ...gadgets });
  }
  for (let day of from.opened ?? []) {
    if (!(into.opened ??= []).includes(day)) into.opened.push(day);
  }
  for (let open of from.gadgetOpens ?? []) {
    if (!(into.gadgetOpens ??= []).some(other => other.day === open.day &&
        other.gadgetId === open.gadgetId && other.userId === open.userId)) {
      into.gadgetOpens.push({ ...open });
    }
  }
  for (let call of from.connectionCalls ?? []) {
    let sum = (into.connectionCalls ??= []).find(other => other.day === call.day &&
        other.vendor === call.vendor && other.source === call.source &&
        other.userId === call.userId && other.kind === call.kind &&
        other.resource === call.resource &&
        other.action === call.action && other.gadgetId === call.gadgetId);
    if (sum) sum.calls += call.calls;
    else into.connectionCalls.push({ ...call });
  }
  for (let build of from.built ?? []) {
    if (!(into.built ??= []).some(other => other.day === build.day &&
        other.userId === build.userId)) {
      into.built.push({ ...build });
    }
  }
  for (let run of from.gadgetRuns ?? []) {
    let sum = (into.gadgetRuns ??= []).find(other =>
      other.day === run.day && other.gadgetId === run.gadgetId);
    if (sum) sum.runs += run.runs;
    else into.gadgetRuns.push({ ...run });
  }
  if (from.blueprintUses?.length) (into.blueprintUses ??= []).push(...from.blueprintUses);
  if (from.published?.length) (into.published ??= []).push(...from.published);
}

/**
 * Where a workspace's batches go, the one thing the recorder knows of delivery: resolves once the
 * batch is taken for good, and rejects (or never settles) if it may not have been. Today that is
 * UsageDurableObject.record() applying it (see usageSink()); a durable log that a consumer applies
 * from would do as well. A batch may arrive more than once, and the store applies each
 * (workspace, sequence) once whatever brings it (see UsageStore.record()).
 */
export type UsageSink = (batch: UsageBatch) => Promise<void>;

/**
 * Gathers one workspace's usage (model requests, turns, days active, gadgets made, opened and
 * woken, connection calls, blueprints used and published), coalesced as UsageStore rolls it up,
 * and sends it (`send`) as one UsageBatch, never per request, with what the
 * workspace is now (UsageBatch.about) when that changed. What is gathered is stored with the
 * workspace as it is gathered (`storage`), so that eviction loses none of it, and the Overseer's
 * alarm sends it once USAGE_FLUSH_DELAY_MS have passed (see dueAt()).
 *
 * Each batch is made once, numbered (UsageBatch.sequence), and stored as made until `send` takes
 * it: until then it is sent again, unchanged, USAGE_FLUSH_DELAY_MS after each failed send, and what
 * is gathered meanwhile waits for the next batch, so that the store, which ignores a batch it has
 * applied, counts a batch whose send was applied but whose answer was lost once. A deleted
 * workspace (deleted()) does the same, its last batch reporting no gadgets, and the Overseer keeps
 * its storage until that is taken (see reportingDeletion()): what is gathered after that is lost
 * with it.
 */
export class UsageRecorder {
  constructor(private workspaceId: string,
              private send: UsageSink,
              private storage: {
                get(): PendingUsage | undefined;
                put(pending: PendingUsage | undefined): void;
              },
              // Called when dueAt() changes, so that the alarm is set for it.
              private onPending: () => void,
              // What the workspace is now, which every batch reports.
              private about: () => Promise<NonNullable<UsageBatch["about"]>>) {}

  /** A model request that cost `cost` dollars, confirmed when AI Gateway priced it. */
  charge(charge: UsageCharge, cost: number, confirmed: boolean): void {
    this.#add({ usage: [chargeRow(charge, cost, confirmed)] });
  }

  /** An agent turn `userId` started (or that ran on their model), on `model`. */
  turn(userId: string, model: string, purpose: AdminUsagePurpose): void {
    this.#add({ usage: [{
      day: usageDay(Date.now()), userId, model, purpose, calls: 0, turns: 1, input: 0, output: 0,
      cacheRead: 0, cacheWrite: 0, cost: 0, confirmedCost: 0,
    }] });
  }

  /** Someone opened the workspace today (UTC). */
  opened(): void {
    this.#add({ opened: [usageDay(Date.now())] });
  }

  /** `userId` opened gadget `gadgetId` today, as someone other than the workspace's owner if
   * `other`. */
  gadgetOpened(gadgetId: string, userId: string, other: boolean): void {
    this.#add({ gadgetOpens: [{ day: usageDay(Date.now()), gadgetId, userId, other }] });
  }

  /** What a batch reports of the workspace (its title, owner, gadgets, or who can reach them) may
   * have changed: the next batch reports it if it did. */
  aboutChanged(): void {
    this.#aboutChanges++;
    this.#add({});
  }

  // Calls to aboutChanged() in this instance, so that a change made while `about` is read is not
  // taken for read.
  #aboutChanges = 0;

  /** `userId` merged changes that touched a gadget or automation today. */
  built(userId: string): void {
    this.#add({ built: [{ day: usageDay(Date.now()), userId }] });
  }

  /** A hook firing woke gadget `gadgetId`. */
  gadgetRun(gadgetId: string): void {
    this.#add({ gadgetRuns: [{ day: usageDay(Date.now()), gadgetId, runs: 1 }] });
  }

  /** A read made, or an action applied, for a connection of `vendor`, charged to `userId`, made
   * by gadget `gadgetId`'s code, UI or hook if one made it. */
  connectionCall(call: { vendor: string; source: AdminUsageConnectionSource; userId: string;
                         kind: "read" | "action"; resource?: string; action?: string;
                         gadgetId?: string }): void {
    this.#add({ connectionCalls: [{ day: usageDay(Date.now()), ...call, calls: 1 }] });
  }

  /** Gadget `gadgetId`, which `userId` made permanent. */
  gadgetCreated(userId: string, gadgetId: string): void {
    this.#add({ gadgetsCreated: [{ day: usageDay(Date.now()), userId, count: 1, gadgetId }] });
  }

  /** A gadget `userId` made from a blueprint, which `title` and `author` name. */
  blueprintUsed(blueprintId: string, title: string, userId: string, kind: BlueprintUseKind,
                author?: NamedUser): void {
    this.#add({ blueprintUses: [{
      blueprintId, title, userId, kind, day: usageDay(Date.now()),
      ...author && { author: { id: author.id, name: author.name } },
    }] });
  }

  /** A blueprint first published from this workspace, created at `workspaceCreated` if known:
   * its build cost is the workspace's spend up to now, which the same batch brings up to date. */
  published(blueprintId: string, title: string, author: NamedUser, workspaceCreated?: Date): void {
    this.#add({ published: [{
      blueprintId, title, author: { id: author.id, name: author.name },
      ...workspaceCreated && { workspaceCreated: usageDay(workspaceCreated.getTime()) },
    }] });
  }

  /** When what is unacknowledged is due to be sent, in epoch ms; undefined when nothing is. */
  dueAt(): number | undefined {
    let { sending, gathered } = this.#pending() ?? {};
    if (sending) return sending.sentAt + USAGE_FLUSH_DELAY_MS;
    return gathered && gathered.since + USAGE_FLUSH_DELAY_MS;
  }

  // What is stored, as numbered batches keep it.
  #pending(): PendingUsage | undefined {
    let stored = this.storage.get() as PendingUsage | { since: number; batch: GatheredUsage } |
        undefined;
    return stored && "batch" in stored
      ? { sequence: 0, gathered: { since: stored.since, batch: stored.batch } } : stored;
  }

  #add(batch: GatheredUsage): void {
    let pending = this.#pending() ?? { sequence: 0 };
    if (pending.gathered) {
      merge(pending.gathered.batch, batch);
      this.storage.put(pending);
    } else {
      this.storage.put({ ...pending, gathered: { since: Date.now(), batch } });
      if (!pending.sending) this.onPending();
    }
  }

  // The current flush(), which another waits for rather than sending the same batch beside it.
  #flushing?: Promise<void>;

  /** Send what is unacknowledged, now or (`onlyDue`) if it is due: the batch made last, then, once
   * that is acknowledged, one of what is gathered, if that is due too or not `onlyDue`. A failure
   * is logged, and the batch kept, to be sent again USAGE_FLUSH_DELAY_MS on. Never throws. */
  async flush(onlyDue = false): Promise<void> {
    while (this.#flushing) await this.#flushing;
    let due = this.dueAt();
    if (due === undefined || (onlyDue && due > Date.now())) return;
    this.#flushing = this.#flush(!onlyDue).finally(() => this.#flushing = undefined);
    await this.#flushing;
  }

  async #flush(now: boolean): Promise<void> {
    try {
      for (;;) {
        let pending = this.#pending();
        if (!pending) return;
        if (!pending.sending) {
          let { gathered } = pending;
          if (!gathered || !(now || pending.deleted === "reporting" ||
              gathered.since + USAGE_FLUSH_DELAY_MS <= Date.now())) {
            return;
          }
          now = false;
          pending = await this.#make();
          if (!pending.sending) continue;
        }
        let { batch, deletion } = pending.sending!;
        await this.send(batch);
        // Acknowledged.
        pending = this.#pending()!;
        delete pending.sending;
        if (batch.about) pending.described = JSON.stringify(batch.about);
        if (deletion) pending.deleted = "reported";
        this.storage.put(pending);
        this.onPending();
      }
    } catch (error) {
      logger.warn("failed to record workspace usage", { event: "usage.record.failed", error });
      let pending = this.#pending();
      if (pending?.sending) {
        pending.sending.sentAt = Date.now();
        this.storage.put(pending);
        this.onPending();
      }
    }
  }

  // Make what is gathered the next batch, with what the workspace is now if that is not what
  // UsageDurableObject last acknowledged.
  async #make(): Promise<PendingUsage> {
    let changes = this.#aboutChanges;
    let about = await this.about();
    let pending = this.#pending()!;
    if (pending.deleted) about = { ...about, gadgets: [] };
    let described = JSON.stringify(about);
    let { sequence, gathered } = pending;
    let changed = this.#aboutChanges !== changes;
    if (described === pending.described && !Object.keys(gathered!.batch).length) {
      // Nothing to send.
      let { gathered: _, ...rest } = pending;
      this.storage.put(changed ? { ...rest, gathered: { since: Date.now(), batch: {} } } : rest);
      if (changed) this.onPending();
      return this.#pending()!;
    }
    let batch: UsageBatch = {
      workspaceId: this.workspaceId, sequence: sequence + 1, ...gathered!.batch,
      ...described !== pending.described && { about },
    };
    let made: PendingUsage = { ...pending, sequence: sequence + 1, sending: { sentAt: Date.now(),
      batch, ...pending.deleted === "reporting" && { deletion: true as const } } };
    delete made.gathered;
    // A change while `about` was read, which it may have missed, waits for the next batch.
    if (changed) made.gathered = { since: Date.now(), batch: {} };
    this.storage.put(made);
    return made;
  }

  /** Report the workspace deleted, which leaves it no gadgets, as the next batch, and send it. The
   * workspace's storage is to be kept while reportingDeletion(), which this makes true before it
   * returns its promise, the alarm sending it again meanwhile. Never throws. */
  async deleted(): Promise<void> {
    this.#add({});
    let pending = this.#pending()!;
    pending.deleted ??= "reporting";
    // Said in the batch whatever it said before, since it must be acknowledged.
    delete pending.described;
    this.storage.put(pending);
    await this.flush();
  }

  /** Whether the workspace was deleted (deleted()) and UsageDurableObject has yet to acknowledge a
   * batch saying so. */
  reportingDeletion(): boolean {
    return this.#pending()?.deleted === "reporting";
  }
}
