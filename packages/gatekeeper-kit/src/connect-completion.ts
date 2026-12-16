/**
 * OAuth connect and reconnect completion sequencing over `./connect-handshake`, `./credentials`,
 * and `./credential-stage`.
 *
 * Provider policy (code exchange, scope checks, identity pinning, token revocation, persisted
 * stage shape, and error text) stays in the gatekeeper; this leaf owns the order of operations so
 * every caller gets consistent attempt claiming, stale-reconnect fencing, inert staging, rollback
 * when Workshop `complete()` fails, and exact-stage commit.
 */

import type { ConnectHandoff, GatekeeperUser } from "@gadgets/workshop-shared/gatekeeper";
import { claimOAuth, isCurrentConnectAttempt } from "./connect-handshake";
import { commitStagedCredentials, stageCredentials } from "./credential-stage";
import { ConnectionSupersededError, isConnectionSuperseded, type CredentialCoordinator } from "./credentials";
import type { KvMutable } from "./kv";

/** Why an authorized grant could not be kept and is handed back to provider disposal. */
export type OAuthDisposalReason = "disconnected" | "superseded" | "complete-failed";

/** Minimal Durable Object storage surface needed to clear the incomplete-connect alarm. */
export type ConnectCompletionAlarmStorage = {
  /** Deletes the pending incomplete-connect alarm once authorization settles. */
  deleteAlarm(): Promise<void>;
};

/** Structural subset of `Fetcher<GatekeeperConnectCallback>` used by completion flows. */
export type ConnectCompletionCallback<User = Fetcher<GatekeeperUser>> = {
  /** Delivers a first-connected user handle and returns the browser handoff. */
  complete(user: User): Promise<ConnectHandoff>;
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

/** Provider exchange and validation outcome handed to {@link completeOAuthAttempt}. */
export type OAuthCompletionOutcome<Grant, Stage, Refusal = never> =
  | {
    /** Provider policy refused the grant (missing scopes, wrong pinned user, etc.). */
    kind: "refused";
    /** Provider-defined refusal payload returned to the callback handler. */
    refusal: Refusal;
  }
  | {
    /** Grant was exchanged and validated; ready to install (first connect) or stage (reconnect). */
    kind: "authorized";
    /** Canonical credential grant stored in `CredentialCoordinator`. */
    grant: Grant;
    /** Exact persisted stage payload stored when this attempt is a reconnect. */
    stage: Stage;
    /**
     * Synchronous companion writes (for example pinned identity) executed in the same storage turn
     * as `creds.connect()` on first connect. Must not throw: the grant is already installed, and a
     * throw does not undo that.
     */
    writeMetadata?(): void;
    /** Synchronous companion cleanup executed if `callback.complete()` fails and rolls back. */
    clearMetadata?(): void;
    /**
     * Optional hook after `callback.complete()` succeeds on first connect (for example scheduling
     * an ephemeral auth-only self-destruct alarm). Return `true` to keep the alarm instead of
     * calling `storage.deleteAlarm()`.
     */
    afterFirstConnect?(): Promise<boolean | void> | boolean | void;
  };

/** Inputs to {@link completeOAuthAttempt}. */
export type CompleteOAuthAttemptOptions<
  Attempt extends OAuthCompletionAttempt,
  Grant,
  Stage,
  Refusal = never,
  User = Fetcher<GatekeeperUser>,
> = {
  /** Account Durable Object KV storage. */
  kv: KvMutable;
  /** Account Durable Object storage (for clearing the incomplete-connect alarm). */
  storage: ConnectCompletionAlarmStorage;
  /** Account's credential coordinator. */
  creds: CredentialCoordinator<Grant>;
  /** OAuth callback nonce received from the provider redirect. */
  oauthNonce: string;
  /** Optional clock override in Unix milliseconds (defaults to `Date.now()`). */
  now?: number;
  /** KV key holding the Workshop connect callback (defaults to `"callback"`). */
  callbackKey?: string;
  /** Exchanges the authorization code and validates provider policy (scopes, identity, pinning). */
  exchange(
    attempt: Attempt,
    context: { firstConnect: boolean; startedUnder: string },
  ): Promise<OAuthCompletionOutcome<Grant, Stage, Refusal>>;
  /** Constructs the `GatekeeperUser` handle passed to `callback.complete()` on first connect. */
  createUser(): User;
  /**
   * Optional provider disposal for a grant that cannot be kept (disconnect, overtake, or failed
   * `complete()` rollback). Always invoked after any local rollback writes have already completed.
   * Disposal should log and swallow provider errors if the caller wants to preserve the primary
   * completion error.
   */
  dispose?(grant: Grant, reason: OAuthDisposalReason): Promise<void>;
  /** Provider-facing error messages for connection races and missing callbacks. */
  messages: {
    /** Message when the callback is already absent before calling `exchange()` (defaults to `disconnected`). */
    missingCallback?: string;
    /** Message when the account was disconnected before or during the exchange. */
    disconnected: string;
    /** Message when a newer connect attempt or reconnect overtook this one during the exchange. */
    superseded: string;
  };
};

/** Result of {@link completeOAuthAttempt}. */
export type CompleteOAuthAttemptResult<Refusal = never> =
  | {
    /** The callback nonce did not match a live OAuth attempt. */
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
    /** Workshop handoff returned by `complete()` or `reconnectComplete()`. */
    handoff: ConnectHandoff;
  };

/** Inputs to {@link commitOAuthReconnect}. */
export type CommitOAuthReconnectOptions<Grant, Stage> = {
  /** Account Durable Object KV storage. */
  kv: KvMutable;
  /** Account's credential coordinator. */
  creds: CredentialCoordinator<Grant>;
  /** Stage identifier confirmed by the Workshop. */
  stageId: string;
  /** Optional clock override in Unix milliseconds (defaults to `Date.now()`). */
  now?: number;
  /** Projects the provider's persisted stage payload into the grant, fence, and optional metadata write. */
  extract(staged: Stage): {
    /** Canonical credential grant to install. */
    grant: Grant;
    /** Connection generation active when the reconnect started. */
    startedUnder: string;
    /**
     * Synchronous companion write executed after `creds.connect()` succeeds. Must not throw: the
     * stage is consumed and the grant installed, and a throw does not undo either.
     */
    writeMetadata?(): void;
  };
  /** Optional provider disposal when a staged grant was overtaken before commit. */
  dispose?(grant: Grant, reason: "superseded"): Promise<void>;
  /** Provider-facing error messages for missing or overtaken stages. */
  messages: {
    /** Message when no live stage matches `stageId`. */
    noStage?: string;
    /** Message when another reconnect overtook this staged grant. */
    superseded: string;
  };
};

/**
 * Runs the OAuth callback completion sequence: claims the one-shot OAuth nonce, verifies the
 * Workshop callback is still present, delegates code exchange and provider validation, rechecks
 * callback/attempt/connection fences after the await, and either stages a reconnect or installs a
 * first-connect grant with generation-fenced rollback if `callback.complete()` fails. Provider
 * `{ kind: "refused" }` outcomes return directly without running the post-exchange install fences.
 * @param options Completion storage, coordinator, exchange callback, and provider messages.
 * @returns Whether the nonce was invalid, provider policy refused the grant, or a handoff was minted.
 */
export async function completeOAuthAttempt<
  Attempt extends OAuthCompletionAttempt,
  Grant,
  Stage,
  Refusal = never,
  User = Fetcher<GatekeeperUser>,
>(
  options: CompleteOAuthAttemptOptions<Attempt, Grant, Stage, Refusal, User>,
): Promise<CompleteOAuthAttemptResult<Refusal>> {
  const { kv, storage, creds, oauthNonce, exchange, createUser, dispose, messages } = options;
  const callbackKey = options.callbackKey ?? "callback";

  const attempt = claimOAuth<Attempt>(kv, oauthNonce, options.now ?? Date.now());
  if (attempt === null) return { kind: "invalid-nonce" };

  if (kv.get<ConnectCompletionCallback<User>>(callbackKey) === undefined) {
    throw new Error(messages.missingCallback ?? messages.disconnected);
  }

  const firstConnect = Boolean(attempt.firstConnect);
  const { startedUnder } = attempt;
  // `connect()` skips its fence without a generation, so a record missing one is refused, not trusted.
  if (typeof startedUnder !== "string") {
    throw new Error("This connect attempt is out of date. Please start again.");
  }

  const outcome = await exchange(attempt, { firstConnect, startedUnder });
  if (outcome.kind === "refused") return { kind: "refused", refusal: outcome.refusal };

  const liveCallback = kv.get<ConnectCompletionCallback<User>>(callbackKey);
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
    const stageId = stageCredentials<Stage>(kv, outcome.stage, options.now ?? Date.now());
    const handoff = await liveCallback.reconnectComplete(stageId);
    await storage.deleteAlarm();
    return { kind: "handoff", handoff };
  }

  try {
    creds.connect(outcome.grant, { ifGeneration: startedUnder });
  } catch (error) {
    if (!isConnectionSuperseded(error)) throw error;
    await dispose?.(outcome.grant, "disconnected");
    throw new Error(messages.disconnected, { cause: error });
  }
  const installedGeneration = creds.connectionGeneration();
  outcome.writeMetadata?.();

  let handoff: ConnectHandoff;
  try {
    handoff = await liveCallback.complete(createUser());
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

  const keepAlarm = await outcome.afterFirstConnect?.();
  if (!keepAlarm) await storage.deleteAlarm();
  return { kind: "handoff", handoff };
}

/**
 * Commits a Workshop-confirmed reconnect stage: consumes the exact `stageId`, installs its grant
 * fenced by `startedUnder`, disposes the grant if overtaken, and writes any companion
 * metadata synchronously after `creds.connect()` succeeds.
 * @param options Commit storage, coordinator, stage id, extractor, and provider messages.
 * @returns The committed stage payload.
 */
export async function commitOAuthReconnect<Grant, Stage>(
  options: CommitOAuthReconnectOptions<Grant, Stage>,
): Promise<Stage> {
  const { kv, creds, stageId, extract, dispose, messages } = options;
  const staged = commitStagedCredentials<Stage>(kv, options.now ?? Date.now(), stageId);
  if (staged === null) {
    throw new Error(messages.noStage ?? "No reconnect is awaiting confirmation. Please try again.");
  }

  const { grant, startedUnder, writeMetadata } = extract(staged);
  try {
    // A stage missing its generation cannot be fenced, so it is refused as overtaken.
    if (typeof startedUnder !== "string") throw new ConnectionSupersededError();
    creds.connect(grant, { ifGeneration: startedUnder });
  } catch (error) {
    if (!isConnectionSuperseded(error)) throw error;
    await dispose?.(grant, "superseded");
    throw new Error(messages.superseded, { cause: error });
  }
  writeMetadata?.();
  return staged;
}
