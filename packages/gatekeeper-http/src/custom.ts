/**
 * Changes that no single route of a policy can express -- a git push, a page read and then written
 * back, a review sent in steps -- in the same queue as the ones that are.
 */

import type { ActionContext, ActionDefinition, ActionPresentation, TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import type { GateCall, GateReply } from "./gate";
import type { Read } from "./policy";
import type { UploadedFile } from "./routes";
import type { ProviderResponse } from "./send";

/** A file submitted with a custom action. */
export type ChangeFile = Pick<UploadedFile, "name" | "type" | "bytes">;

/** One as the gate stored it. `digest` is its SHA-256 in hex, as in the `files` of a waiting change. */
export type StoredFile = ChangeFile & { digest: string };

/** What a custom action's handler may do at the provider through the gate. */
export type GateHost = {
  /**
   * Reads what is live, as a policy's `check` does. Waiting changes are not laid over it and nothing
   * is reported or hidden, so keep what it says out of cards and error messages.
   */
  read: Read;
  /**
   * Sends one of the policy's write routes now, under the decision being carried out. The route's
   * schema, query rules, pins, bounds, `check`, `retryPolicy` and `refusedBy` all apply. Its `card`,
   * `state` and `overlay` do not. Throws `SendFailed` for anything but success.
   * Refused in `describe`, `recover` and `reject`: none of them has an approval to send under.
   * A generated session class takes this as its gate, for the same calls by name.
   */
  request(call: GateCall): Promise<GateReply>;
  /**
   * The files this was submitted with, in that order, checked against what was stored. The gate
   * deletes them once it cannot be sent again: applied, refused for good, denied, or left
   * unknown. For `describe` and `apply` only, and none for a change that was queued without them.
   */
  files(): Promise<StoredFile[]>;
  /** What the binding is limited to, by name. */
  readonly binding: Readonly<Record<string, string>>;
};

/** Why a send failed. `refused`: nothing changed. `not-sent`: worth trying again. `unknown`: it may have happened. */
export class SendFailed extends Error {
  readonly outcome: "refused" | "not-sent" | "unknown";
  /** What the provider answered, if it did. */
  readonly status?: number;
  /** The whole of that answer. What a message says of it stays on the action, for everyone who can see that. */
  readonly response?: ProviderResponse;

  constructor(outcome: SendFailed["outcome"], message: string, status?: number, response?: ProviderResponse) {
    super(message);
    this.name = "SendFailed";
    this.outcome = outcome;
    if (status !== undefined) this.status = status;
    if (response) this.response = response;
  }
}

/** Thrown by a handler that undid what it did, or can find it again: the change stays waiting, to approve again. */
export class Retry extends Error {}

/** What `Gatekeeper.revertAction()` answers. A `message` says why nothing was undone. */
export type RevertOutcome = void | { message?: string; canRetry?: boolean; restart?: boolean };

/**
 * A kit action beside the policy's routes. The gate always claims it before applying it, so one cut
 * short stays unknown unless its `recover` can tell what became of it.
 */
export type GateAction<P> = Omit<ActionDefinition<P, GateHost>, "claimBeforeApply" | "describe"> & {
  /** Builds what the approver sees. Show the files too: the gate adds nothing to it. */
  describe(payload: P, gate: GateHost): ActionPresentation | Promise<ActionPresentation>;
  /**
   * What makes two payloads the same change, compared as JSON. While the user can still say whether
   * an earlier one happened -- it is being sent, got no answer, or the Workshop never confirmed
   * holding it -- `submit` refuses the same one, since approving both could do it twice. Leave out
   * live state, which the change may itself have altered. The gate adds the files. Only a chat that sees the
   * earlier one, and so can have it denied, is refused. One that is only waiting is not refused:
   * see `pending`. Without this, or where it returns `undefined`, nothing is compared.
   */
  identity?(payload: P): unknown;
  /**
   * Undoes an applied change, under the sign-in that made it: after a reconnect it is refused. Declaring
   * it keeps the record, with what `apply` returned as `action`. One cut short, or that throws an
   * unknown outcome, is not run again. Throw `Retry` once everything is back as it was.
   */
  revert?(payload: P, gate: GateHost, ctx: ActionContext): Promise<RevertOutcome>;
};

/** What `submit` queues. The gate stores the files, so keep them out of the payload. */
export type Submission<M> = TaggedAction<M> & { files?: readonly ChangeFile[] };

export type GateActions<M> = { [K in keyof M]: GateAction<M[K]> };

/** A waiting change as `journal` lists it. One of a route has a space in its kind, and its payload is the gate's own. */
export type AnyAction<M> = TaggedAction<M> | { kind: `${string} ${string}`; payload: unknown };
