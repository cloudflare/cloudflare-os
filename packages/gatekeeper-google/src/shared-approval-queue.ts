// The approval-queue plumbing of the sessions that hand out long-lived capabilities.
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
  #subresources: readonly string[] | undefined;
  // Nothing owns the stub until the first capability is constructed; the session itself is just
  // the first of those. Starting at one would leave the count permanently above zero.
  #references = 0;

  /**
   * `subresources`, when given, replace each observation's own dependencies: the binding is
   * private to the connected account, so checking individual resources adds no sharing authority.
   * Without them, an observation reports only its own.
   */
  constructor(stub: RpcStub<ApprovalQueue>, subresources?: readonly string[]) {
    this.#stub = stub;
    this.#subresources = subresources;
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
    if (this.#subresources === undefined) return this.#stub.authorizeObservation(description);
    return this.#stub.authorizeObservation({
      ...description,
      subresources: [...this.#subresources],
    });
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
export class RpcCursor<Entry> extends RpcTarget implements Cursor<Entry> {
  #pager: Pager<Entry>;
  #release: (() => void) | undefined;

  /**
   * A cursor authorizes every page it discloses, so its queue must live as long as it does, past
   * the session that made it: `queue` is a stub of its own, disposed with it, or the shared one,
   * which it holds a reference to. One that authorizes nothing needs none.
   */
  constructor(pager: Pager<Entry>, queue?: SharedApprovalQueue | RpcStub<ApprovalQueue>) {
    super();
    this.#pager = pager;
    this.#release = queue instanceof SharedApprovalQueue
      ? queue.retain() : queue && (() => queue[Symbol.dispose]());
  }

  [Symbol.dispose](): void {
    this.#release?.();
  }

  /** `next()` takes no arguments, so there is no argument surface to validate. */
  @skipRpcValidation()
  next(): Promise<Entry[] | null> {
    return this.#pager.next();
  }
}
