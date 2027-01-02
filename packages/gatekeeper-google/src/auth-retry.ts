// Shared fetch helper for the Google gatekeeper API clients.
//
// Two independent retry concerns compose here:
//
//   1. Auth (401). The access token we send can be stale or invalidated before its recorded expiry
//      — e.g. after a re-consent/re-grant, an explicit revoke-then-reconnect, or a refresh-token
//      rotation. The token is cached in the gatekeeper Durable Object's memory and in KV, so a
//      stale-but-unexpired token would otherwise be served on every request and the 401 could not
//      self-heal. On a 401 we mint a fresh token via `getAccessToken({ forceRefresh: true })` and
//      retry exactly once. This is safe on any HTTP method: a 401 is rejected before the request
//      takes effect, so a write is never applied twice.
//
//      A 403 is an insufficient-scope error, so minting cannot fix it: the same grant produces the
//      same scopes. A *re-grant* can, and it always arrives as a different stored token — so on a
//      403 we re-read the authority's stored token and replay only if it actually changed, minting
//      nothing. That is what lets a binding whose resource gained scopes recover from the user's
//      reconnect instead of failing until the memoized token happens to expire.
//
//   2. Transient failures (429 / 5xx / network timeout). Retried with exponential backoff plus full
//      jitter, honoring `Retry-After` when present, on requests that are safe to replay: GETs, and
//      non-GETs that opt in via `idempotent`. A 429, a 5xx and a timeout all leave it ambiguous
//      whether the server already applied a write. Retrying writes needs a per-request idempotency
//      key (`X-Goog-Client-Request-Id` on Gmail send, a client-supplied event id on
//      `events.insert`); that is a follow-up, not this change.
//
// Both concerns share a single attempt counter, so the worst case is a predictable `retries + 2`
// requests: `retries` transient attempts plus one each for the 401 refresh and the 403 reload.

import { GOOGLE_API_SOURCE, googleService, recordCall } from "./call-metrics";

/**
 * Options for requesting an access token.
 *
 * `forceRefresh` means "do not serve me a cached token" — the caller saw a 401, so any token cached
 * against its recorded expiry is known-bad.
 */
export type AccessTokenRequest = {
  forceRefresh?: boolean;
  /** The token the caller just had rejected. Never log this. */
  staleToken?: string;
  /**
   * Bypass the per-Durable-Object memo and answer from the authority's stored token, minting
   * nothing. The caller saw a 403, which only a re-granted scope can fix; a mint of the same grant
   * would cost a token exchange per failing call and return the same scopes.
   */
  reloadStored?: boolean;
};

export type AccessTokenProvider = (opts?: AccessTokenRequest) => Promise<string>;

export type FetchWithAuthRetryOptions = {
  /**
   * Total attempts for transient failures, including the first. Defaults to 3. The one-shot 401
   * refresh does not consume this budget, so the worst case is `retries + 1` requests.
   */
  retries?: number;
  /** Per-attempt abort timeout in milliseconds. Omitted means no timeout is imposed. */
  timeoutMs?: number;
  /**
   * Asserts this request is safe to replay on 429 / 5xx / timeout. Must only be set for a request
   * that performs no writes. Non-GET methods default to unsafe; this is the opt-in for a POST that
   * is still just a read (Drive's batch `files.get` envelope).
   */
  idempotent?: boolean;
  /** What the request does, a literal, for the metrics. The HTTP method unless given. */
  operation?: string;
  /**
   * Runs before each attempt is sent, once its token is in hand, to check what the request depends
   * on. `afterUncertainAttempt` says whether an earlier attempt had an unknown outcome (see
   * `onUncertainRetry`): false for the first attempt, and for a replay after a refused token. It
   * throwing ends the request with its error, sending nothing more.
   */
  beforeSend?: (afterUncertainAttempt: boolean) => Promise<void>;
  /** False hands a 429 back at once, for a caller that backs off from it itself. Defaults to true. */
  retryOn429?: boolean;
  /**
   * False hands a 403 back at once, for a caller no other stored token would do: waiting for one
   * could outlast `init.signal`, whose abort would hide the refusal. Defaults to true.
   */
  reloadOn403?: boolean;
  /**
   * True hands a 401 back, without its body, once `init.signal` aborts the wait for a fresh token, for
   * a caller to whom the abort's reason would hide the refusal. A refresh that itself fails still
   * rejects with its own error. Defaults to false: the call rejects with the signal's reason.
   */
  return401OnAbort?: boolean;
  /**
   * Least wait before retrying a 429 that names no `Retry-After`, for a service whose quotas reset
   * on a known interval. Omitted means the usual backoff alone.
   */
  rateLimitDelayMs?: number;
  /**
   * Called before retrying an attempt whose outcome is unknown (a 429, a 5xx, a timeout or a
   * network failure), so a caller can tell that a later refusal may follow a write that landed.
   */
  onUncertainRetry?: () => void;
};

const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 10_000;

/**
 * Whether a transient failure status is worth replaying.
 *
 * Neither a 429 nor a 5xx tells us whether the request took effect before the response, so both are
 * only replayed when the caller has asserted the request is safe to send twice.
 */
function canRetry(status: number, idempotent: boolean): boolean {
  if (status === 429 || (status >= 500 && status <= 599)) return idempotent;
  return false;
}

/** The wait a `Retry-After` header asks for, in seconds or until an HTTP date, in milliseconds; undefined for neither. */
export function parseRetryAfter(retryAfter: string | null): number | undefined {
  if (!retryAfter) return undefined;
  if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
  let at = Date.parse(retryAfter);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

function backoffDelayMs(attempt: number, retryAfter: string | null): number {
  // Prefer the server's Retry-After when present, capped.
  let asked = parseRetryAfter(retryAfter);
  if (asked !== undefined) return Math.min(asked, MAX_DELAY_MS);
  // Exponential backoff with full jitter.
  let capped = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
  return Math.random() * capped;
}

/**
 * `wait`, or a rejection with `signal`'s reason once it aborts, as an aborted fetch rejects. What
 * `wait` stands for is not stopped: a token being minted is still minted, for the next request.
 */
export function untilAborted<T>(wait: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return wait;
  return new Promise<T>((resolve, reject) => {
    let stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    wait.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

const transportErrors = new WeakSet<object>();

/**
 * Whether the connection failed with `error`: thrown by `fetch()` after `fetchWithAuthRetry`
 * exhausted its retries, or marked by markTransportError().
 */
export function isTransportError(error: unknown): boolean {
  return typeof error === "object" && error !== null && transportErrors.has(error);
}

/** Has isTransportError() recognize `error`, thrown while the body of an answer was read. */
export function markTransportError(error: unknown): void {
  if (typeof error === "object" && error !== null) transportErrors.add(error);
}

/** Waits out `ms` milliseconds, rejecting with `signal`'s reason as soon as it aborts. */
function pause(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    let stop = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    let timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

// Counts one request: `answer` is the status it was answered with, or why it threw. Nothing here
// may throw, since a metric cannot fail the request it counts.
function recordAttempt(
  url: string, operation: string, startedAt: number, answer: number | "timeout" | "network",
): void {
  try {
    let call = {
      source: GOOGLE_API_SOURCE, service: googleService(url), operation,
      durationMs: Date.now() - startedAt,
    };
    if (typeof answer !== "number") {
      recordCall({ ...call, outcome: "error", reason: answer });
    } else if (answer < 400) {
      recordCall({ ...call, outcome: "success", httpStatus: answer });
    } else if (answer === 429) {
      recordCall({ ...call, outcome: "refused", reason: "rate", httpStatus: answer });
    } else {
      recordCall({ ...call, outcome: "error", reason: "http", httpStatus: answer });
    }
  } catch {
    // The request goes uncounted.
  }
}

/**
 * Perform an authenticated fetch, injecting a Bearer token and applying both retry concerns
 * described at the top of this file. The `Authorization` header is set from the (possibly
 * refreshed) token on every attempt, so callers must NOT set it themselves; any other headers in
 * `init.headers` are preserved. Aborting `init.signal` ends every wait here, for a token or out a
 * retry's pause, as it ends the request itself: the call rejects with the signal's reason, but for a
 * 401 with `return401OnAbort`.
 */
export async function fetchWithAuthRetry(
  url: string,
  init: RequestInit,
  getAccessToken: AccessTokenProvider,
  opts: FetchWithAuthRetryOptions = {},
): Promise<Response> {
  let method = (init.method ?? "GET").toUpperCase();
  let retries = opts.retries ?? 3;
  let idempotent = method === "GET" || opts.idempotent === true;
  let operation = opts.operation ?? method;
  // A request can only be replayed if its body can be sent again. A string or byte-array body
  // (what the call sites use today) re-serializes fine; a stream is consumed by the first
  // attempt, so retrying it would send an empty or errored body. Nothing to replay is likewise
  // fine.
  let replayable = init.body === undefined || init.body === null ||
    typeof init.body === "string" || init.body instanceof Uint8Array;

  // One-shot each: a 401 buys one refreshed retry, a 403 one reloaded retry.
  let refreshed = false;
  let reloaded = false;
  let token = await untilAborted(getAccessToken(), init.signal);
  let attempt = 0;
  let uncertain = false;
  const uncertainRetry = () => {
    uncertain = true;
    opts.onUncertainRetry?.();
  };

  while (true) {
    await opts.beforeSend?.(uncertain);
    // A fresh timeout signal per attempt so a retry gets the full budget, combined with any
    // caller-supplied signal.
    let signals: AbortSignal[] = [];
    let timeout = opts.timeoutMs === undefined ? undefined : AbortSignal.timeout(opts.timeoutMs);
    if (timeout) signals.push(timeout);
    if (init.signal) signals.push(init.signal);
    let signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;

    let headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);

    let response: Response;
    // An attempt begun once its caller's signal has aborted is never sent.
    let unsent = init.signal?.aborted === true;
    let startedAt = Date.now();
    try {
      response = await fetch(url, {
        ...init,
        headers,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      // A request its caller gave up is not one the service failed, and is not counted. A caller
      // that times its own wait for an answer aborts with a `TimeoutError`, though, and that is
      // the service not answering, unless the wait ran out before this attempt was sent. Only the
      // reason's name is read.
      let waitedOut = init.signal?.reason?.name === "TimeoutError";
      if (!unsent && (!init.signal?.aborted || waitedOut)) {
        recordAttempt(
          url, operation, startedAt, timeout?.aborted || waitedOut ? "timeout" : "network");
      }
      // Network error or timeout: ambiguous, so retry only when the request is safe to replay,
      // and never once the caller's own signal has aborted it.
      if (replayable && idempotent && attempt < retries - 1 && !init.signal?.aborted) {
        uncertainRetry();
        await pause(backoffDelayMs(attempt, null), init.signal);
        attempt++;
        continue;
      }
      if (!init.signal?.aborted) markTransportError(error);
      throw error;
    }
    // Every answer is counted, one that is then retried with another token included.
    recordAttempt(url, operation, startedAt, response.status);

    if (response.status === 401 && !refreshed && replayable) {
      // Deliberately does not touch `attempt`: the refresh is one-shot, so it can add at most one
      // request to the budget rather than doubling it.
      refreshed = true;
      // Naming the rejected token lets the authority collapse a concurrent burst of 401s into a
      // single token exchange — see AccessTokenRequest.
      let fresh: string | undefined;
      try {
        let refresh = getAccessToken({ forceRefresh: true, staleToken: token });
        fresh = await untilAborted(refresh, init.signal).catch(async (error: unknown) => {
          if (!opts.return401OnAbort || !init.signal?.aborted) throw error;
          // Throws the refresh's own failure, if it has already failed, rather than hide that.
          await Promise.race([refresh, undefined]);
          return undefined;
        });
      } catch (error) {
        discard(response);
        throw error;
      }
      if (fresh === undefined) {
        // Without the body, which the abort has ended too.
        discard(response);
        return new Response(null, { status: response.status, statusText: response.statusText });
      }
      // A provider that cannot refresh (a fixed token) hands back the one just rejected.
      if (fresh !== token) {
        token = fresh;
        discard(response);
        continue;
      }
    }

    if (response.status === 403 && !reloaded && replayable && opts.reloadOn403 !== false) {
      // Also one-shot, and it replays only on a token that really changed: an unchanged one means
      // the grant itself is insufficient, and re-sending it would just 403 again.
      reloaded = true;
      let stored = await releasingOnFailure(
        response, untilAborted(getAccessToken({ reloadStored: true }), init.signal));
      if (stored !== token) {
        token = stored;
        discard(response);
        continue;
      }
    }

    let handedBack = response.status === 429 && opts.retryOn429 === false;
    if (replayable && canRetry(response.status, idempotent) && !handedBack && attempt < retries - 1) {
      let retryAfter = response.headers.get("Retry-After");
      let delay = backoffDelayMs(attempt, retryAfter);
      if (response.status === 429 && !retryAfter && opts.rateLimitDelayMs !== undefined) {
        delay = Math.max(delay, opts.rateLimitDelayMs);
      }
      discard(response);
      uncertainRetry();
      await pause(delay, init.signal);
      attempt++;
      continue;
    }

    return response;
  }
}

/** Await `token`, letting go of the refused response if it fails. */
async function releasingOnFailure(response: Response, token: Promise<string>): Promise<string> {
  try {
    return await token;
  } catch (error) {
    discard(response);
    throw error;
  }
}

/**
 * Lets go of an answer that is not returned, without waiting on it: cancelling a body can stall,
 * or fail with the body's own error, and neither may hold up or replace what the call does next.
 */
function discard(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

/**
 * How far ahead of an access token's recorded expiry we treat it as already expired, so a token
 * doesn't lapse mid-request. Shared by `AccessTokenCache` and `UserAccount.getAccessToken`, which
 * must agree — otherwise the caching layer happily serves a token the authoritative layer would
 * already have replaced.
 */
export const ACCESS_TOKEN_EXPIRY_SAFETY_MS = 60 * 1000;

/**
 * Mints an access token, bypassing any cache of its own when `forceRefresh` is set.
 */
export type MintedAccessToken = { token: string; expires: Date };

export type MintAccessToken = (opts?: AccessTokenRequest) => Promise<MintedAccessToken>;

/**
 * Per-Durable-Object memo of the access token minted by the `UserAccount`, so a gatekeeper doesn't
 * pay an RPC on every API call. The token is re-minted once it is within `skewMs` of expiring, and
 * `forceRefresh` discards it outright — which is what makes the 401 retry in `fetchWithAuthRetry`
 * able to heal a token that Google invalidated ahead of its recorded expiry.
 *
 * Each gatekeeper Durable Object holds its own instance, so these can briefly diverge: two
 * gatekeepers may sit on different vintages of a token, both valid. They converge because every miss
 * goes to the same `UserAccount`, which is the single authority and the only thing that mints.
 *
 * Divergence stops being harmless once a resource's scopes grow: the memo would keep serving a token
 * minted under the narrower grant, and Google answers that with a 403 no mint can repair. So
 * `reloadStored` bypasses the memo without asking the authority to mint, which is how the 403 retry
 * picks up the token a reconnect just stored.
 */
export class AccessTokenCache {
  #cached: MintedAccessToken | undefined;
  #mint: MintAccessToken;
  #skewMs: number;

  constructor(mint: MintAccessToken, skewMs: number = ACCESS_TOKEN_EXPIRY_SAFETY_MS) {
    this.#mint = mint;
    this.#skewMs = skewMs;
  }

  /**
   * Whether the memoized token can answer this request.
   *
   * The `staleToken` arm mirrors the re-check the authority performs, one layer up: a caller whose
   * token was just rejected can be served locally if this cache has already moved past that token,
   * because some earlier caller in the same 401 burst already replaced it.
   *
   * `reloadStored` is never satisfiable here: its whole purpose is to find out whether the authority
   * holds something newer than this memo.
   */
  #satisfies(cached: MintedAccessToken | undefined, opts?: AccessTokenRequest)
      : cached is MintedAccessToken {
    if (!cached) return false;
    if (opts?.reloadStored) return false;
    if (cached.expires.valueOf() <= Date.now() + this.#skewMs) return false;
    if (opts?.staleToken !== undefined) return cached.token !== opts.staleToken;
    return !opts?.forceRefresh;
  }

  async get(opts?: AccessTokenRequest): Promise<string> {
    let cached = this.#cached;
    if (!this.#satisfies(cached, opts)) {
      cached = await this.#mint(opts);
      this.#cached = cached;
    }
    return cached.token;
  }
}
