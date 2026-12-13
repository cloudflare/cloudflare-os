import type { Usage } from "@earendil-works/pi-ai";
import type { AdminUsagePurpose } from "@gadgets/workshop-shared/api";
import { aiGatewayPrice, type AiGatewayLogRoute } from "./ai-gateway.js";
import { createWorkshopLogger } from "./observability.js";
import {
  usageDay, type UsageEvent, type UsageMessage, type UsageRow, type WorkspaceSnapshot,
} from "./usage-store.js";

const logger = createWorkshopLogger("workshop.usage");

/** How long a workspace gathers usage before sending it, from the first of it: a turn's steps
 * reach UsageDurableObject as one message. */
export const USAGE_FLUSH_DELAY_MS = 30_000;

/** Whom and what a model request is charged to, in the deployment's usage. */
export type UsageCharge = {
  /** The canonical id of the person whose turn, model or gadget made the request. */
  userId: string;
  /** The model's id, as the chat's author names it. */
  model: string;
  purpose: AdminUsagePurpose;
};

/** What a "model" fact (see UsageEvent) adds up beside whom it is charged to. */
export type ModelUse = Partial<Omit<UsageRow, "day" | "userId" | "model" | "purpose">>;

/** A "model" fact of `charge`'s on the UTC day of `at` (epoch ms): `use`, and nothing else. */
export function modelUse(charge: UsageCharge, use: ModelUse, at = Date.now()): UsageEvent {
  return {
    type: "model", day: usageDay(at), userId: charge.userId, model: charge.model,
    purpose: charge.purpose, calls: 0, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
    cost: 0, confirmedCost: 0, ...use,
  };
}

/** A model request that ended: the tokens the provider reported for it and their estimated cost,
 * and the AI Gateway log that prices it, where it went through one. */
export type ModelRequest = {
  usage?: Usage;
  aiGatewayLogId?: string;
  aiGatewayLogRoute?: AiGatewayLogRoute;
};

/**
 * Accounts for one model request, the one way its cost reaches a chat's meter and the
 * deployment's usage alike, so that they cannot disagree: `add` is given the request, one call,
 * its tokens and its estimated cost, now, and then, where AI Gateway logged it and prices it, the
 * correction from that estimate to the gateway's price, `confirmedCost` (the caller adds it on the
 * request's own day). Resolves once the gateway has answered or cannot (the estimate stands).
 * Nothing is kept of a lookup under way, so an Overseer evicted meanwhile leaves the estimate.
 */
export async function accountRequest(env: Cloudflare.Env, request: ModelRequest,
                                     add: (use: ModelUse) => void): Promise<void> {
  let { usage, aiGatewayLogId, aiGatewayLogRoute } = request;
  let estimate = usage?.cost.total ?? 0;
  add({
    calls: 1, input: usage?.input ?? 0, output: usage?.output ?? 0,
    cacheRead: usage?.cacheRead ?? 0, cacheWrite: usage?.cacheWrite ?? 0, cost: estimate,
  });
  if (!aiGatewayLogId || !aiGatewayLogRoute) return;
  let price = await aiGatewayPrice(env, aiGatewayLogRoute, aiGatewayLogId);
  if (price !== undefined) add({ cost: price - estimate, confirmedCost: price });
}

/**
 * What a workspace reports (see UsageRecorder.record()): a fact of its usage, on the day it is
 * recorded unless it says, or that what the workspace is (WorkspaceSnapshot) may have changed:
 * its title, owner, gadgets, or who can reach them.
 */
export type RecordedUsage =
  | (UsageEvent extends infer E ? E extends UsageEvent ? Omit<E, "day"> & { day?: string } : never
    : never)
  | { type: "aboutChanged" };

/**
 * Where a workspace's messages go, the one thing the recorder knows of delivery: resolves once
 * the message is taken for good, and rejects (or never settles) if it may not have been. Today
 * that is UsageDurableObject.record() applying it (see usageSink()); a durable log that a
 * consumer applies from would do as well. A message may arrive more than once and out of order,
 * and the store applies each (workspace, sequence) once whatever brings it (see
 * UsageStore.record()).
 */
export type UsageSink = (message: UsageMessage) => Promise<void>;

/**
 * A workspace's usage not yet taken, kept for good once there is any (see UsageRecorder): the
 * number of the last message it made; the facts gathered since, from `since` (epoch ms); the
 * message it made last, until the sink takes it, last sent at `sentAt` (and whether it is the
 * snapshot that reports the workspace deleted); the snapshot the sink last took; and, once the
 * workspace is deleted, whether a snapshot saying so is taken yet.
 */
export type PendingUsage = {
  sequence: number;
  gathered?: { since: number; events: UsageEvent[] };
  sending?: { sentAt: number; message: UsageMessage; deletion?: true };
  described?: string;
  deleted?: "reporting" | "reported";
};

const SUMMED = ["calls", "turns", "input", "output", "cacheRead", "cacheWrite", "cost",
  "confirmedCost", "count", "runs"] as const;

// What like facts share, which merge() coalesces them by: their sums added, or (a fact that is so
// once a day) kept once. Undefined for a fact kept apart: a gadget made by name, a blueprint used
// or published.
function keyOf(event: UsageEvent): string | undefined {
  switch (event.type) {
    case "model":
      return JSON.stringify([event.type, event.day, event.userId, event.model, event.purpose]);
    case "opened": return JSON.stringify([event.type, event.day]);
    case "gadgetCreated": return event.gadgetId === undefined
      ? JSON.stringify([event.type, event.day, event.userId]) : undefined;
    case "built": return JSON.stringify([event.type, event.day, event.userId]);
    case "gadgetOpened":
      return JSON.stringify([event.type, event.day, event.gadgetId, event.userId]);
    case "connectionCall": return JSON.stringify([event.type, event.day, event.vendor,
      event.source, event.userId, event.kind, event.resource, event.action, event.gadgetId]);
    case "gadgetRun": return JSON.stringify([event.type, event.day, event.gadgetId]);
    case "blueprintUsed": case "published": return undefined;
  }
}

// `event` added to `events`, coalesced with a like fact there (see keyOf()).
function merge(events: UsageEvent[], event: UsageEvent): void {
  let key = keyOf(event);
  let like = key === undefined ? undefined : events.find(other => keyOf(other) === key);
  if (!like) {
    events.push({ ...event });
    return;
  }
  let into = like as Record<string, unknown>;
  let from = event as Record<string, unknown>;
  for (let field of SUMMED) {
    if (typeof from[field] === "number") into[field] = (into[field] as number) + from[field];
  }
}

/**
 * Gathers one workspace's usage, its facts (see UsageEvent) merged as UsageStore rolls them up,
 * and sends it (`send`) as one message, never per request, and what the workspace is
 * (WorkspaceSnapshot) as a message of its own when that changed. What is gathered is stored with
 * the workspace as it is gathered (`storage`), so that eviction loses none of it, and the
 * Overseer's alarm sends it once USAGE_FLUSH_DELAY_MS have passed (see dueAt()).
 *
 * Each message is made once, numbered (UsageMessage.sequence), and stored as made until `send`
 * takes it: until then it is sent again, unchanged, USAGE_FLUSH_DELAY_MS after each failed send,
 * and what is gathered meanwhile waits for the next, so that the store, which ignores a message
 * it has applied, counts one whose send was applied but whose answer was lost once. A deleted
 * workspace (deleted()) does the same, its last snapshot holding no gadgets, and the Overseer
 * keeps its storage until that is taken (see reportingDeletion()): what is gathered after that is
 * lost with it.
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
              // What the workspace is now.
              private about: () => Promise<WorkspaceSnapshot>) {}

  /** Gather `usage` for the next message. */
  record(usage: RecordedUsage): void {
    if (usage.type === "aboutChanged") {
      this.#aboutChanges++;
      this.#gather();
      return;
    }
    this.#gather({ ...usage, day: usage.day ?? usageDay(Date.now()) } as UsageEvent);
  }

  // Changes the workspace reported (record()) in this instance, so that a change made while
  // `about` is read is not taken for read.
  #aboutChanges = 0;

  /** When what is untaken is due to be sent, in epoch ms; undefined when nothing is. */
  dueAt(): number | undefined {
    let { sending, gathered } = this.#pending() ?? {};
    if (sending) return sending.sentAt + USAGE_FLUSH_DELAY_MS;
    return gathered && gathered.since + USAGE_FLUSH_DELAY_MS;
  }

  // What is stored. A record from before messages, which only a development build wrote, loses
  // what it gathered.
  #pending(): PendingUsage | undefined {
    let stored = this.storage.get();
    if (!stored) return undefined;
    if ((stored.gathered && !Array.isArray(stored.gathered.events)) ||
        (stored.sending && !stored.sending.message)) {
      return { sequence: stored.sequence ?? 0 };
    }
    return stored;
  }

  #gather(event?: UsageEvent): void {
    let pending = this.#pending() ?? { sequence: 0 };
    if (pending.gathered) {
      if (event) merge(pending.gathered.events, event);
      this.storage.put(pending);
    } else {
      this.storage.put(
          { ...pending, gathered: { since: Date.now(), events: event ? [event] : [] } });
      if (!pending.sending) this.onPending();
    }
  }

  // The current flush(), which another waits for rather than sending the same message beside it.
  #flushing?: Promise<void>;

  /** Send what is untaken, now or (`onlyDue`) if it is due: the message made last, then, once
   * that is taken, what is gathered and then the workspace's snapshot if it changed, if that is due
   * too or not `onlyDue`. A failure is logged, and the message kept, to be sent again
   * USAGE_FLUSH_DELAY_MS on. Never throws. */
  async flush(onlyDue = false): Promise<void> {
    while (this.#flushing) await this.#flushing;
    let due = this.dueAt();
    if (due === undefined || (onlyDue && due > Date.now())) return;
    this.#flushing = this.#flush(!onlyDue).finally(() => this.#flushing = undefined);
    await this.#flushing;
  }

  async #flush(now: boolean): Promise<void> {
    let afterFacts = false;
    try {
      for (;;) {
        let pending = this.#pending();
        if (!pending) return;
        if (!pending.sending) {
          let { gathered } = pending;
          // After a message of facts, only the snapshot that waits for it (see #make()), not
          // what was gathered while it was sent.
          if (!gathered || !(now || pending.deleted === "reporting" ||
              gathered.since + USAGE_FLUSH_DELAY_MS <= Date.now() ||
              (afterFacts && gathered.events.length === 0))) {
            return;
          }
          pending = await this.#make();
          if (!pending.sending) continue;
          if (pending.sending.message.type === "events") {
            now = false;
            afterFacts = true;
          }
        }
        let { message, deletion } = pending.sending!;
        await this.send(message);
        // Taken.
        pending = this.#pending()!;
        delete pending.sending;
        if (message.type === "about") pending.described = JSON.stringify(message.about);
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

  // Make the next message: what is gathered, if anything is, else what the workspace is now, if
  // that is not what the sink last took. A snapshot that differs waits for the message of facts
  // before it, so that a deleted workspace's last facts are taken before it is reported deleted.
  async #make(): Promise<PendingUsage> {
    let changes = this.#aboutChanges;
    let about = await this.about();
    let pending = this.#pending()!;
    if (pending.deleted) about = { ...about, gadgets: [], deleted: true };
    let described = JSON.stringify(about) === pending.described;
    // A change while `about` was read, which it may have missed, waits for the next message.
    let since = this.#aboutChanges !== changes ? Date.now() : undefined;
    let { sequence, gathered } = pending;
    let base = { workspaceId: this.workspaceId, sequence: sequence + 1 };
    let made: PendingUsage = { ...pending, sequence: base.sequence };
    delete made.gathered;
    if (gathered?.events.length) {
      made.sending = {
        sentAt: Date.now(), message: { ...base, type: "events", events: gathered.events },
      };
      if (!described) since = gathered.since;
    } else if (!described) {
      made.sending = {
        sentAt: Date.now(), message: { ...base, type: "about", about },
        ...pending.deleted === "reporting" && { deletion: true as const },
      };
    } else {
      made.sequence = sequence;
    }
    if (since !== undefined) {
      made.gathered = { since, events: [] };
      if (!made.sending) this.onPending();
    }
    this.storage.put(made);
    return made;
  }

  /** Report the workspace deleted, which leaves it no gadgets, as the next snapshot, and send
   * it. The workspace's storage is to be kept while reportingDeletion(), which this makes true
   * before it returns its promise, the alarm sending it again meanwhile. Never throws. */
  async deleted(): Promise<void> {
    this.#gather();
    let pending = this.#pending()!;
    pending.deleted ??= "reporting";
    // Said whatever was said before, since it must be taken.
    delete pending.described;
    this.storage.put(pending);
    await this.flush();
  }

  /** Whether the workspace was deleted (deleted()) and the sink has yet to take a snapshot
   * saying so. */
  reportingDeletion(): boolean {
    return this.#pending()?.deleted === "reporting";
  }
}
