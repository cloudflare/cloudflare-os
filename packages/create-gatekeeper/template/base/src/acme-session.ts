// The capability a gadget holds for one item. A read asks the provider, reports what it depends
// on, and only then returns; a change is staged for the user's approval and never made here.

import { RpcTarget, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type { ApprovalQueue, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { ActionFence, ActionSession } from "@gadgets/gatekeeper-kit/actions";
import type { AcmeActions } from "./acme-actions";
import type { Rest, WireItem } from "./acme-api";
import { itemSubresourceId } from "./acme-resources";
// #if hooks
import type { AcmeEventHookTarget } from "./acme-hooks";
// #endif
import { itemUrl } from "./acme-urls";
import type { AcmeItem, AcmeItemInfo } from "./types";

/** What a session may ask of the gatekeeper Durable Object that minted it. */
export type SessionHost = {
  /** Runs a read as the connected user; safe to repeat with a refreshed credential. */
  read<T>(op: (api: Rest) => Promise<T>): Promise<T>;
  /** The authority a staged action is fenced on (the connected user the binding is pinned to). */
  fence(): Promise<ActionFence>;
  // #if hooks
  /** Asks the user to approve a hook on the binding's item. */
  subscribe(queue: RpcStub<ApprovalQueue>, hook: RpcStub<AcmeEventHookTarget>): Promise<void>;
  // #endif
};

/**
 * Authorizes a read. Every read goes through here, which requires the `subresources` the shared
 * type leaves optional: a read that names none adds no requirement.
 */
export async function authorizeRead(
  queue: RpcStub<ApprovalQueue>, description: ObservationDescription & { subresources: string[] },
): Promise<void> {
  await queue.authorizeObservation(description);
}

/** An item as gadgets see it. Checked first: a reply's type is only the description's word for it. */
export function toItem({ id, title, updated_at }: WireItem): AcmeItemInfo {
  const updatedAt = typeof updated_at === "string" ? Date.parse(updated_at) : NaN;
  if (typeof id !== "string" || typeof title !== "string" || Number.isNaN(updatedAt)) {
    throw new Error("Acme Service sent an item this gatekeeper can't read.");
  }
  // As ISO 8601, which gadgets are promised, whatever form the provider sent.
  return { id, title, updatedAt: new Date(updatedAt).toISOString(), url: itemUrl(id) };
}

@validateRpc()
export class AcmeItemImpl extends RpcTarget implements AcmeItem {
  readonly #host: SessionHost;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #actions: ActionSession<AcmeActions>;
  readonly #itemId: string;

  constructor(
    host: SessionHost,
    queue: RpcStub<ApprovalQueue>,
    actions: ActionSession<AcmeActions>,
    itemId: string,
  ) {
    super();
    this.#host = host;
    this.#queue = queue;
    this.#actions = actions;
    this.#itemId = itemId;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  async get(): Promise<AcmeItemInfo> {
    // What is waiting in this session's view, taken before the read: a rename approved while the
    // item is read or authorized leaves the journal, and would show in neither. One applied before
    // the read is laid over its own result, which changes nothing.
    const pending = this.#actions.pending();
    // Mapped before it is authorized: a reply this can't read is no read to record.
    let item = toItem((await this.#host.read(api => api.get("/items/{id}", { path: { id: this.#itemId } }))).data);
    // Authorized after the read and before anything is returned, with every dependency named.
    await authorizeRead(this.#queue, {
      title: "Read the Acme Service item",
      description: `Read item ${this.#itemId}.`,
      subresources: [itemSubresourceId(this.#itemId)],
    });
    // A rename still waiting for approval shows, since its action goes on with a simulated result.
    for (const { action: { kind, payload } } of pending) {
      if (kind === "rename" && payload.itemId === this.#itemId) {
        item = { ...item, title: payload.title, updatedAt: payload.stagedAt };
      }
    }
    return item;
  }

  async rename(title: string): Promise<void> {
    if (title.trim() === "") throw new Error("title must be a non-empty string.");
    // Nothing read here is returned to the caller, so nothing is reported as an observation.
    await this.#actions.submit(
      "rename",
      { itemId: this.#itemId, title, stagedAt: new Date().toISOString() },
      { fence: await this.#host.fence() },
    );
  }
  // #if hooks

  async subscribe(hook: RpcStub<AcmeEventHookTarget>): Promise<void> {
    // The hook is not stored here: it is bound to this session, and the overseer hands it back,
    // bound to a new one, for each delivery.
    await this.#host.subscribe(this.#queue, hook);
  }
  // #endif
}
