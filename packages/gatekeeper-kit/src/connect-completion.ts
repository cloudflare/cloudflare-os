/**
 * OAuth connect and reconnect completion sequencing over `./connect-handshake`, `./credentials`,
 * and `./credential-stage`.
 *
 * Provider policy (code exchange, scope checks, identity pinning, token revocation, persisted
 * stage extras, account alarms, and error text) stays in the gatekeeper; this leaf owns the order
 * of operations so every caller gets consistent attempt claiming, stale-reconnect fencing, inert
 * staging, rollback when Workshop `complete()` fails, and exact-stage commit.
 */

import type { ConnectHandoff, GatekeeperUser } from "@gadgets/workshop-shared/gatekeeper";
import { claimOAuth, isConnectAttempted, isCurrentConnectAttempt, markConnectAttempted } from "./connect-handshake";
import { commitStagedCredentials, stageCredentials } from "./credential-stage";
import { ConnectionSupersededError, isConnectionSuperseded, type CredentialCoordinator } from "./credentials";
import type { KvMutable, KvReadWrite } from "./kv";

/**
 * Why an authorized grant could not be kept, for provider policy and logs:
 * - `disconnected`: the Workshop callback is gone, so the account was wiped.
 * - `superseded`: another attempt replaced this one, or the connection changed under it. Another
 *   grant may be stored, or a disconnect may not have removed the callback yet.
 * - `complete-failed`: a first connect failed after its grant was installed, usually because
 *   `callback.complete()` rejected, and the grant was rolled back.
 */
export type OAuthDisposalReason = "disconnected" | "superseded" | "complete-failed";

/**
 * Structural subset of `Fetcher<GatekeeperConnectCallback>` used by completion flows, read from the
 * account's `"callback"` KV key. Neither call is given a refreshability expiry.
 */
export type ConnectCompletionCallback = {
  /** Delivers a first-connected user handle and returns the browser handoff. */
  complete(user: Fetcher<GatekeeperUser>): Promise<ConnectHandoff>;
  /** Reports a staged reconnect and returns the browser handoff. */
  reconnectComplete(stageId: string): Promise<ConnectHandoff>;
};

/** Metadata fields on a stored OAuth connect attempt inspected by completion sequencing. */
export type OAuthCompletionAttempt = {
  /** True on a brand-new account connection; omitted/false on a reconnect. */
  firstConnect?: boolean;
  /** Connection generation active when `beginOAuthFlow` started; every install and stage is fenced by it. */
  startedUnder: string;
};

// Keep the already-deployed stage payload flat; the helper owns the grant and fence.
type OAuthStage<Grant> = { grant: Grant; startedUnder: string };

/** Fields a provider stages beside its grant; the helper stores the two reserved ones itself. */
export type OAuthStageExtra = Record<string, unknown> & { grant?: never; startedUnder?: never };

/**
 * Provider exchange and validation outcome handed to {@link completeOAuthAttempt}. `stageExtra` is
 * stored beside a reconnect's grant for {@link commitOAuthReconnect} to write.
 */
export type OAuthCompletionOutcome<Grant, Extra extends OAuthStageExtra = Record<never, never>, Refusal = never> =
  | {
    /** Provider policy refused the grant (missing scopes, wrong pinned user, etc.). */
    kind: "refused";
    /** Provider-defined refusal payload returned to the callback handler. */
    refusal: Refusal;
  }
  | ({
    /** Grant was exchanged and validated; ready to install (first connect) or stage (reconnect). */
    kind: "authorized";
    /** Canonical credential grant stored in `CredentialCoordinator`. */
    grant: Grant;
    /**
     * Synchronous companion writes (for example pinned identity) executed in the same storage turn
     * as `creds.connect()` on first connect. Must not throw: the grant is already installed, and a
     * throw does not undo that. Typed `undefined`, not `void`, to reject an async function, which
     * would not be awaited.
     */
    writeMetadata?(): undefined;
    /**
     * Synchronous companion cleanup executed if `callback.complete()` fails and rolls back. Like
     * `writeMetadata`, it cannot be async.
     */
    clearMetadata?(): undefined;
  } & ({} extends Extra ? { stageExtra?: Extra } : { stageExtra: Extra }));

/** Inputs to {@link completeOAuthAttempt}. */
export type CompleteOAuthAttemptOptions<
  Attempt extends OAuthCompletionAttempt,
  Grant,
  Extra extends OAuthStageExtra = Record<never, never>,
  Refusal = never,
> = {
  /** Account Durable Object KV storage. */
  kv: KvReadWrite;
  /** Credential coordinator for the same account storage as `kv`. */
  creds: CredentialCoordinator<Grant>;
  /** OAuth callback nonce received from the provider redirect. */
  oauthNonce: string;
  /**
   * Exchanges the authorization code and validates provider policy (scopes, identity, pinning).
   * `firstConnect` is how the helper will treat the attempt; use it, not the stored field.
   */
  exchange(attempt: Attempt, firstConnect: boolean): Promise<OAuthCompletionOutcome<Grant, Extra, Refusal>>;
  /** Constructs the `GatekeeperUser` handle passed to `callback.complete()` on first connect. */
  createUser(): Fetcher<GatekeeperUser>;
  /**
   * Optional provider disposal for a grant that cannot be kept (disconnect, overtake, or failed
   * `complete()` rollback), called once local state is settled. Whether to revoke is the provider's
   * policy: `creds.stored()` tells whether another grant is stored, and at some providers revoking
   * this one would revoke that too. Log and swallow provider errors to preserve the primary error.
   */
  dispose?(grant: Grant, reason: OAuthDisposalReason): Promise<void>;
  /** Provider-facing error messages for connection races. */
  messages: {
    /**
     * Message when the account was disconnected during the exchange, or when a first connect finds
     * the connection changed under it.
     */
    disconnected: string;
    /** Message when a newer connect attempt or reconnect overtook this one during the exchange. */
    superseded: string;
  };
};

/** Result of {@link completeOAuthAttempt}. */
export type CompleteOAuthAttemptResult<Refusal = never> =
  | {
    /** The callback nonce did not match a live attempt, or first completion was already attempted. */
    kind: "invalid-nonce";
  }
  | {
    /** Provider policy refused the grant. */
    kind: "refused";
    /** Refusal payload returned by `exchange()`. */
    refusal: Refusal;
  }
  | {
    /** Authorization completed (first connect installed or reconnect staged). */
    kind: "handoff";
    /** Whether a first connect was installed, rather than a reconnect staged. */
    firstConnect: boolean;
    /** Workshop handoff returned by `complete()` or `reconnectComplete()`. */
    handoff: ConnectHandoff;
  };

/** Inputs to {@link commitOAuthReconnect}. */
export type CommitOAuthReconnectOptions<Grant, Extra extends OAuthStageExtra = Record<never, never>> = {
  /** Account Durable Object KV storage. */
  kv: Pick<KvMutable, "get" | "delete">;
  /** Credential coordinator for the same account storage as `kv`. */
  creds: CredentialCoordinator<Grant>;
  /** Stage identifier confirmed by the Workshop. */
  stageId: string;
  /**
   * Writes the stage's extra fields after install. Must not throw; the stage is consumed. They come
   * from storage unchecked, so name the same `Extra` type here as in {@link completeOAuthAttempt}.
   * Typed `undefined`, not `void`, to reject an async function, which would not be awaited.
   */
  writeMetadata?: (extra: Extra) => undefined;
  /** Optional provider disposal when a staged grant was overtaken before commit. */
  dispose?(grant: Grant, reason: "superseded"): Promise<void>;
  /** Provider-facing error messages for missing or overtaken stages. */
  messages: {
    /** Message when another reconnect overtook this staged grant. */
    superseded: string;
  };
};

/**
 * Runs the OAuth callback completion sequence: claims the one-shot OAuth nonce, verifies the
 * Workshop callback is still present, delegates code exchange and provider validation, rechecks
 * callback/attempt/connection fences after the await, and either stages a reconnect or installs a
 * first-connect grant.
 *
 * `complete()` is attempted at most once per account, so a later first-connect link on the same
 * account is an invalid nonce, even after the RPC rejected. That holds only if nothing else
 * completes the account. A rejection clears the grant this call installed if it is still the live
 * connection. That is a cleanup policy, not proof the Workshop did not take the account: use the
 * primitives if a callback may link the account before replying, or needs a refreshability expiry.
 * A provider refusal returns before the post-exchange fences and is not disposed; `exchange` cleans
 * up any grant it refuses.
 * @param options Completion storage, coordinator, exchange callback, and provider messages.
 * @returns Whether the nonce was invalid, provider policy refused the grant, or a handoff was minted.
 */
export async function completeOAuthAttempt<
  Attempt extends OAuthCompletionAttempt,
  Grant,
  Extra extends OAuthStageExtra = Record<never, never>,
  Refusal = never,
>(
  options: CompleteOAuthAttemptOptions<Attempt, Grant, Extra, Refusal>,
): Promise<CompleteOAuthAttemptResult<Refusal>> {
  const { kv, creds, oauthNonce, exchange, createUser, dispose, messages } = options;

  const attempt = claimOAuth<Attempt>(kv, oauthNonce, Date.now());
  if (attempt === null) return { kind: "invalid-nonce" };

  // Anything but a recorded `true` is a reconnect, whose grant is staged rather than made live.
  const firstConnect = attempt.firstConnect === true;
  if (firstConnect && isConnectAttempted(kv)) return { kind: "invalid-nonce" };

  if (kv.get("callback") === undefined) {
    throw new Error("Took too long to complete authorization. Please try again.");
  }

  const { startedUnder } = attempt;
  // `connect()` skips its fence without a generation, so a record missing one is refused, not trusted.
  if (typeof startedUnder !== "string") {
    throw new Error("This connect attempt is out of date. Please start again.");
  }

  const outcome = await exchange(attempt, firstConnect);
  if (outcome.kind === "refused") return { kind: "refused", refusal: outcome.refusal };

  const liveCallback = kv.get<ConnectCompletionCallback>("callback");
  if (liveCallback === undefined) {
    await dispose?.(outcome.grant, "disconnected");
    throw new Error(messages.disconnected);
  }

  // A newer attempt, such as a re-armed connect link, owns the callback now; a first connect's
  // generation is fenced by `connect()` below.
  if (!isCurrentConnectAttempt(kv, oauthNonce) || (!firstConnect && !creds.isCurrentConnection(startedUnder))) {
    await dispose?.(outcome.grant, "superseded");
    throw new Error(messages.superseded);
  }

  if (!firstConnect) {
    const stageId = stageCredentials(kv, { ...outcome.stageExtra, grant: outcome.grant, startedUnder }, Date.now());
    return { kind: "handoff", firstConnect, handoff: await liveCallback.reconnectComplete(stageId) };
  }

  try {
    creds.connect(outcome.grant, { ifGeneration: startedUnder });
  } catch (error) {
    if (!isConnectionSuperseded(error)) throw error;
    // The connection moved while the callback and nonce survived, as mid-disconnect.
    await dispose?.(outcome.grant, "superseded");
    throw new Error(messages.disconnected, { cause: error });
  }
  const installedGeneration = creds.connectionGeneration();
  outcome.writeMetadata?.();

  let handoff: ConnectHandoff;
  try {
    const user = createUser();
    markConnectAttempted(kv);
    handoff = await liveCallback.complete(user);
  } catch (error) {
    // Fence rollback to the connection we installed: if a disconnect already wiped the DO,
    // `clear()` would resurrect keys; if another connection replaced it, clearing would wipe the
    // successor. Checking connectionGeneration (not identity) still cleans up a token pair rotated
    // by a refresh during `complete()`.
    if (creds.isCurrentConnection(installedGeneration)) {
      const abandoned = creds.stored() ?? outcome.grant;
      creds.clear();
      outcome.clearMetadata?.();
      await dispose?.(abandoned, "complete-failed");
    }
    throw error;
  }

  return { kind: "handoff", firstConnect, handoff };
}

/**
 * Commits a Workshop-confirmed reconnect stage: consumes the exact `stageId`, installs its grant
 * fenced by `startedUnder`, disposes the grant if overtaken, and writes any companion
 * metadata synchronously after `creds.connect()` succeeds.
 * @param options Commit storage, coordinator, stage id, optional metadata writer, and provider messages.
 */
export async function commitOAuthReconnect<Grant, Extra extends OAuthStageExtra = Record<never, never>>(
  options: CommitOAuthReconnectOptions<Grant, Extra>,
): Promise<void> {
  const { kv, creds, stageId, writeMetadata, dispose, messages } = options;
  const staged = commitStagedCredentials<OAuthStage<Grant> & Record<string, unknown>>(
    kv, Date.now(), stageId,
  );
  if (staged === null) {
    throw new Error("No reconnect is awaiting confirmation. Please try again.");
  }

  const { grant, startedUnder } = staged;
  try {
    // A stage missing its generation cannot be fenced, so it is refused as overtaken.
    if (typeof startedUnder !== "string") throw new ConnectionSupersededError();
    creds.connect(grant, { ifGeneration: startedUnder });
  } catch (error) {
    if (!isConnectionSuperseded(error)) throw error;
    await dispose?.(grant, "superseded");
    throw new Error(messages.superseded, { cause: error });
  }
  if (writeMetadata) {
    // Without the grant, so a writer that stores its argument whole does not copy the tokens.
    const { grant: _grant, startedUnder: _startedUnder, ...rest } = staged;
    const extra: OAuthStageExtra = rest;
    writeMetadata(extra as Extra);
  }
}
