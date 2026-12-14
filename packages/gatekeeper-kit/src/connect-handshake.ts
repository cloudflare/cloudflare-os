/** Connect-flow handshake state: the initiation-to-OAuth nonce handoff and the once-only `complete()`. */

import {
  constantTimeEqual,
  generateNonce,
  INITIATION_NONCE_LIFETIME_MS,
  isLiveNonce,
  OAUTH_NONCE_LIFETIME_MS,
  type TimedNonce,
} from "./connect-nonce";
import type { KvMutable } from "./kv";

/** The Durable Object KV surface this module needs. */
export type ConnectNonceKv = KvMutable;

/** KV key holding the in-flight connect nonce. Unchanged from every current gatekeeper. */
export const NONCE_KEY = "nonce";

// Unchanged from the gatekeepers that already record the attempt.
const CONNECT_ATTEMPTED_KEY = "connectAttempted";

/** Stages in the connect handshake (`claimed` marks an OAuth nonce spent and in flight). */
export type ConnectStage = "initiation" | "oauth" | "claimed";

/** Fields the record owns; provider metadata may not redeclare them. */
const RESERVED_KEYS = ["value", "expiresAt", "stage"] as const;

/** Reserved record fields that provider metadata may not declare. */
export type NonceExtra = { [K in (typeof RESERVED_KEYS)[number]]?: never };

/** A stored nonce and optional provider-owned state for one connect attempt. */
export type StoredNonce<Extra extends object = Record<never, never>> = TimedNonce &
  { stage: ConnectStage } & Extra;

function rejectReservedKeys(extra: object): void {
  for (const key of RESERVED_KEYS) {
    if (key in extra) {
      throw new Error(`Connect attempt metadata may not carry the reserved key "${key}".`);
    }
  }
}

/**
 * Stores a connect-flow initiation nonce, with provider metadata decided when the link is minted —
 * what it was minted *for* (a reconnect, say) — rather than inferred when it is used. The metadata
 * rides the attempt: `advanceToOAuth` carries it into the OAuth record, and `claimOAuth` returns it.
 * @param kv Durable Object nonce storage.
 * @param initiationNonce Nonce carried by the connect link.
 * @param now Current Unix time in milliseconds.
 * @param meta Provider metadata to retain through the callback.
 */
export function putInitiation<Meta extends object>(
  kv: ConnectNonceKv,
  initiationNonce: string,
  now: number,
  meta?: Meta & NonceExtra,
): void {
  if (meta) rejectReservedKeys(meta);
  kv.put(NONCE_KEY, {
    ...meta,
    value: initiationNonce,
    expiresAt: now + INITIATION_NONCE_LIFETIME_MS,
    stage: "initiation",
  } satisfies StoredNonce);
}

/**
 * Advances a valid connect attempt to OAuth, keeping the metadata `putInitiation` stored.
 * @param kv Durable Object nonce storage.
 * @param initiationNonce Nonce carried by the connect link.
 * @param now Current Unix time in milliseconds.
 * @param extra Provider metadata (or a synchronous factory evaluated only after the initiation
 * nonce validates) to retain through the callback, overriding initiation metadata of the same name.
 * Passing a factory ensures invalid or expired initiation links never trigger storage writes such
 * as minting a connection generation or migrating legacy keys.
 * @returns The OAuth nonce, or `null` when invalid.
 *
 * @example
 * ```ts
 * putInitiation(ctx.storage.kv, linkNonce, Date.now());
 *
 * // On form submission, rotate the link nonce and retain callback state in one write.
 * const state = advanceToOAuth(
 *   ctx.storage.kv, linkNonce, Date.now(), () => ({ codeVerifier, startedUnder: creds.connectionGeneration() }),
 * );
 * if (state === null) {
 *   return htmlResponse(errorPageHtml("Connection expired", "Start again."), 400);
 * }
 * return Response.redirect(authorizationUrl({ state }));
 * ```
 */
export function advanceToOAuth<Extra extends object>(
  kv: ConnectNonceKv,
  initiationNonce: string,
  now: number,
  extra?: (Extra & NonceExtra) | (() => Extra & NonceExtra),
): string | null {
  const stored = kv.get<StoredNonce>(NONCE_KEY);
  if (stored?.stage !== "initiation" || !isLiveNonce(stored, initiationNonce, now)) return null;

  const resolved = typeof extra === "function" ? extra() : extra;
  // A reserved key would be silently overwritten by the record's own fields.
  if (resolved) rejectReservedKeys(resolved);

  const oauthNonce = generateNonce();
  // The record's own fields come last, so the initiation stage's value, expiry and stage go.
  kv.put(NONCE_KEY, {
    ...stored,
    ...resolved,
    value: oauthNonce,
    expiresAt: now + OAUTH_NONCE_LIFETIME_MS,
    stage: "oauth",
  } satisfies StoredNonce);
  return oauthNonce;
}

/**
 * Reads a valid OAuth-stage attempt without claiming it, for a flow whose user may try again: a
 * form whose pasted key is checked with the provider before anything is spent. Check the nonce
 * with this, ask the provider, then `claimOAuth()` and go on only if that claim succeeds, taking
 * the attempt's metadata from the claim. A refused key leaves the attempt as it was, so the form
 * can be shown again with the same nonce, once a second check finds it still open; a newer link,
 * a disconnect or the attempt's expiry while the provider was asked makes the claim fail. Two
 * submissions may both reach the provider, and only one can claim.
 * @param kv Durable Object nonce storage.
 * @param oauthNonce Nonce the form or provider returned.
 * @param now Current Unix time in milliseconds.
 * @returns Stored provider metadata, or `null` when invalid.
 *
 * @example
 * ```ts
 * if (peekOAuth(kv, submittedNonce, Date.now()) === null) return null;
 * if (!(await providerAccepts(key))) {
 *   // The attempt may have ended meanwhile, and a form shown for it could not be posted.
 *   return peekOAuth(kv, submittedNonce, Date.now()) === null ? null : { retry: "The provider refused that key." };
 * }
 * const attempt = claimOAuth<ConnectAttempt>(kv, submittedNonce, Date.now());
 * if (attempt === null) return null;
 * ```
 */
export function peekOAuth<Extra extends object = Record<never, never>>(
  kv: ConnectNonceKv,
  oauthNonce: string,
  now: number,
): StoredNonce<Extra> | null {
  const stored = kv.get<StoredNonce<Extra>>(NONCE_KEY);
  return stored?.stage === "oauth" && isLiveNonce(stored, oauthNonce, now) ? stored : null;
}

/**
 * Claims a valid OAuth callback. The claim is irrevocable: the nonce is consumed whatever happens
 * next, so a consumer whose `complete()` or credential persistence fails after the provider
 * exchange must roll back anything it just persisted itself — the storage shape is provider-owned,
 * and a second callback with the same nonce will not arrive.
 * @param kv Durable Object nonce storage.
 * @param oauthNonce Provider-returned nonce.
 * @param now Current Unix time in milliseconds.
 * @returns Stored provider metadata, or `null` when invalid.
 */
export function claimOAuth<Extra extends object = Record<never, never>>(
  kv: ConnectNonceKv,
  oauthNonce: string,
  now: number,
): StoredNonce<Extra> | null {
  const stored = peekOAuth<Extra>(kv, oauthNonce, now);
  if (stored !== null) {
    // Overwrite NONCE_KEY with a minimal claimed marker (dropping provider metadata such as PKCE
    // verifiers) so replays fail immediately and isCurrentConnectAttempt needs one key read.
    kv.put(NONCE_KEY, { value: oauthNonce, expiresAt: 0, stage: "claimed" } satisfies StoredNonce);
  }
  return stored;
}

/**
 * Whether this account has called `GatekeeperConnectCallback.complete()`. Each call stages another
 * Workshop ticket, and an unredeemed ticket revokes the account, so a second call can destroy the
 * connection the first made, even when the first threw or lost its reply. Refuse the connect when
 * this is true.
 * @param kv Durable Object storage.
 * @returns Whether the account's one `complete()` was attempted.
 */
export function isConnectAttempted(kv: ConnectNonceKv): boolean {
  return kv.get<boolean>(CONNECT_ATTEMPTED_KEY) === true;
}

/**
 * Records the account's one `complete()` attempt. Re-check `isConnectAttempted`, write the live
 * credential, and mark with no `await` among them, then await `complete()`. Never cleared; revoking
 * the account deletes it with the rest of storage.
 * @param kv Durable Object storage.
 *
 * @example
 * ```ts
 * if (isConnectAttempted(kv)) return refuse();
 * creds.connect(grant);
 * markConnectAttempted(kv);
 * const handoff = await callback.complete(user);
 * ```
 */
export function markConnectAttempted(kv: ConnectNonceKv): void {
  kv.put(CONNECT_ATTEMPTED_KEY, true);
}

/**
 * Whether `oauthNonce` is still the latest claimed connect attempt and no newer attempt has been
 * armed since.
 *
 * `claimOAuth` replaces `NONCE_KEY` with a minimal `stage: "claimed"` marker before the provider
 * token exchange so replays fail immediately while the claimed nonce stays identifiable until a
 * newer `putInitiation()`, `delete(NONCE_KEY)`, or `deleteAll()` replaces or removes it. Checking
 * this synchronously before staging a reconnect prevents a slower older callback from clobbering
 * a newer reconnect's staged grant, and rolled-back readers treat `stage: "claimed"` as inert.
 *
 * Pure read-only: never writes to storage, so a late callback after `deleteAll()` cannot resurrect
 * a wiped Durable Object.
 * @param kv Read-only Durable Object nonce storage.
 * @param oauthNonce OAuth nonce previously claimed via `claimOAuth`.
 * @returns Whether no newer connect attempt has been armed or claimed since `oauthNonce`.
 */
export function isCurrentConnectAttempt(
  kv: Pick<ConnectNonceKv, "get">,
  oauthNonce: string,
): boolean {
  if (oauthNonce === "") return false;
  const stored = kv.get<StoredNonce>(NONCE_KEY);
  return stored?.stage === "claimed" && constantTimeEqual(stored.value, oauthNonce);
}
