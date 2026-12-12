// The approval-queue plumbing shared by the gatekeepers whose sessions hand out long-lived
// capabilities (Gmail, Chat).
//
// A message or draft capability can outlive the session that produced it, so the session's
// approval-queue stub is reference-counted rather than owned by whichever object happened to be
// created first: every capability retains it on construction and releases it on dispose, and the
// stub itself is disposed when the last holder goes away.

import { RpcStub, RpcTarget } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import type {
  ActionDescription, ApprovalQueue, Cursor, HookController, HookDescription, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { Pager } from "./cursor";

export class SharedApprovalQueue {
  #stub: RpcStub<ApprovalQueue>;
  // Nothing owns the stub until the first capability is constructed; the session itself is just
  // the first of those. Starting at one would leave the count permanently above zero.
  #references = 0;

  constructor(stub: RpcStub<ApprovalQueue>) {
    this.#stub = stub;
  }

  retain(): () => void {
    this.#references++;
    let retained = true;
    return () => {
      if (!retained) return;
      retained = false;
      if (--this.#references === 0) this.#stub[Symbol.dispose]();
    };
  }

  authorizeObservation(description: ObservationDescription): Promise<void> {
    return this.#stub.authorizeObservation(description);
  }

  submitAction(actionId: number, description: ActionDescription): Promise<void> {
    return this.#stub.submitAction(actionId, description);
  }

  bindHook<Hook extends RpcTarget>(
    controller: Fetcher<HookController<Hook>>, callback: RpcStub<Hook>, description: HookDescription,
  ): Promise<void> {
    // @ts-expect-error Workers currently widens the controller's hook type across bindHook RPC.
    return this.#stub.bindHook(controller, callback, description);
  }
}

/**
 * A shared approval queue whose every observation reports the binding's `subresources` in place
 * of its own dependencies: the binding is private to the connected account, so checking
 * individual resources adds no sharing authority.
 */
export class ScopedApprovalQueue extends SharedApprovalQueue {
  #subresources: readonly string[];

  constructor(stub: RpcStub<ApprovalQueue>, subresources: readonly string[]) {
    super(stub);
    this.#subresources = subresources;
  }

  override authorizeObservation(description: Omit<ObservationDescription, "subresources">): Promise<void> {
    return super.authorizeObservation({ ...description, subresources: [...this.#subresources] });
  }
}

/** An RPC capability that holds one reference to the shared approval queue until disposed. */
export class ApprovalQueueRpcTarget extends RpcTarget {
  #release: () => void;

  constructor(approvalQueue: SharedApprovalQueue) {
    super();
    this.#release = approvalQueue.retain();
  }

  [Symbol.dispose](): void {
    this.#release();
  }
}

/** The one-method `RpcTarget` that carries a `CursorPager` across the wire. */
@validateRpc()
export class RpcCursor<Entry> extends ApprovalQueueRpcTarget implements Cursor<Entry> {
  #pager: Pager<Entry>;

  constructor(pager: Pager<Entry>, approvalQueue: SharedApprovalQueue) {
    super(approvalQueue);
    this.#pager = pager;
  }

  /** `next()` takes no arguments, so there is no argument surface to validate. */
  @skipRpcValidation()
  next(): Promise<Entry[] | null> {
    return this.#pager.next();
  }
}
