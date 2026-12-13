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

/** What a workspace has gathered and not yet sent: a UsageBatch less its workspace, and when the
 * first of it was gathered (or a send of it last failed), in epoch ms. */
export type PendingUsage = { since: number; batch: Omit<UsageBatch, "workspaceId"> };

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
function merge(into: PendingUsage["batch"], from: PendingUsage["batch"]): void {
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
        other.userId === call.userId && other.resource === call.resource &&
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
 * Gathers one workspace's usage (model requests, turns, days active, gadgets made, changed, opened
 * and woken, connection calls, blueprints used and published), coalesced as UsageStore rolls it
 * up, and sends it to UsageDurableObject as one UsageBatch with what the workspace is now
 * (UsageBatch.about), never per request. What is gathered is stored with the workspace as it is
 * gathered (`storage`), so that eviction loses none of it: the Overseer's alarm sends it once
 * USAGE_FLUSH_DELAY_MS have passed (see dueAt()), and keeps it for the next try when a send fails.
 * Lost all the same: what a workspace gathered when a send at its deletion (deleted()) fails.
 * Counted twice: a batch whose send was applied but whose answer was lost.
 */
export class UsageRecorder {
  constructor(private workspaceId: string,
              private send: (batch: UsageBatch) => Promise<void>,
              private storage: {
                get(): PendingUsage | undefined;
                put(pending: PendingUsage | undefined): void;
              },
              // Called when usage is first gathered, so that the alarm is set for dueAt().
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

  /** The workspace was active today (UTC). */
  opened(): void {
    this.#add({ opened: [usageDay(Date.now())] });
  }

  /** `userId` opened gadget `gadgetId` today, as someone other than the workspace's owner if
   * `other`. */
  gadgetOpened(gadgetId: string, userId: string, other: boolean): void {
    this.#add({ gadgetOpens: [{ day: usageDay(Date.now()), gadgetId, userId, other }] });
  }

  /** The workspace's gadgets changed: the next batch reports them. */
  gadgetsChanged(): void {
    this.#add({});
  }

  /** `userId` merged changes that touched a gadget or automation today. */
  built(userId: string): void {
    this.#add({ built: [{ day: usageDay(Date.now()), userId }] });
  }

  /** A hook firing woke gadget `gadgetId`. */
  gadgetRun(gadgetId: string): void {
    this.#add({ gadgetRuns: [{ day: usageDay(Date.now()), gadgetId, runs: 1 }] });
  }

  /** A read or action mediated for a connection of `vendor`, charged to `userId`, made by gadget
   * `gadgetId`'s code, UI or hook if one made it. */
  connectionCall(call: { vendor: string; source: AdminUsageConnectionSource; userId: string;
                         resource?: string; action?: string; gadgetId?: string }): void {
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

  /** When what is gathered is due to be sent, in epoch ms; undefined when nothing is. */
  dueAt(): number | undefined {
    let pending = this.storage.get();
    return pending && pending.since + USAGE_FLUSH_DELAY_MS;
  }

  #add(batch: PendingUsage["batch"]): void {
    let pending = this.storage.get();
    if (pending) {
      merge(pending.batch, batch);
      this.storage.put(pending);
    } else {
      this.storage.put({ since: Date.now(), batch });
      this.onPending();
    }
  }

  /** Send what is gathered, now or (`onlyDue`) if it is due. A failure is logged, and what failed
   * is kept, to be sent with what is gathered meanwhile USAGE_FLUSH_DELAY_MS on. Never throws. */
  async flush(onlyDue = false): Promise<void> {
    let pending = this.storage.get();
    if (!pending || (onlyDue && pending.since + USAGE_FLUSH_DELAY_MS > Date.now())) return;
    this.storage.put(undefined);
    try {
      let about = await this.about();
      await this.send({ workspaceId: this.workspaceId, ...pending.batch, about });
    } catch (error) {
      logger.warn("failed to record workspace usage", { event: "usage.record.failed", error });
      let meanwhile = this.storage.get();
      if (meanwhile) merge(pending.batch, meanwhile.batch);
      this.storage.put({ since: Date.now(), batch: pending.batch });
      if (!meanwhile) this.onPending();
    }
  }

  /** Send what is gathered as the workspace is deleted, which leaves it no gadgets, and leaves
   * the workspace's storage as the deletion left it. A failure is logged, losing it, and never
   * throws. */
  async deleted(): Promise<void> {
    let pending = this.storage.get();
    try {
      let about = await this.about();
      await this.send({ workspaceId: this.workspaceId, ...pending?.batch,
        about: { ...about, gadgets: [] } });
    } catch (error) {
      logger.warn("failed to record a deleted workspace's usage", {
        event: "usage.record.failed", error,
      });
    }
  }
}
