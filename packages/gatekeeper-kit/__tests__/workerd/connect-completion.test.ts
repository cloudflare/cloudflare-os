import type { GatekeeperUser } from "@gadgets/workshop-shared/gatekeeper";
import { describe, expect, it, vi } from "vitest";
import {
  commitOAuthReconnect,
  completeOAuthAttempt,
  type ConnectCompletionCallback,
  type OAuthDisposalReason,
} from "../../src/connect-completion";
import { advanceToOAuth, markConnectAttempted, putInitiation } from "../../src/connect-handshake";
import { peekStagedCredentials, stageCredentials } from "../../src/credential-stage";
import { CredentialCoordinator } from "../../src/credentials";
import type { KvMutable } from "../../src/kv";
import { fakeKv } from "../fake-kv";

type Grant = { accessToken: string; refreshToken: string; expiresAt: number };
type Attempt = { firstConnect?: boolean; startedUnder: string; codeVerifier: string };
type Extra = { identity?: string };
type Stage = { grant: Grant; startedUnder: string } & Extra;
const USER = {} as Fetcher<GatekeeperUser>;
const createUser = () => USER;

const MESSAGES = {
  disconnected: "The account was disconnected while authorizing.",
  superseded: "The account was reconnected again while finishing.",
};

function makeHarness() {
  const base = fakeKv();
  // Mirror DO KV's persisted Fetcher support for `"callback"` while keeping `structuredClone` on
  // every data key written by the kit.
  let storedCallback: ConnectCompletionCallback | undefined;
  const kv: KvMutable & { keys(): string[] } = {
    get: <T>(key: string) => (key === "callback" ? storedCallback as T | undefined : base.get<T>(key)),
    put: (key, value) => {
      if (key === "callback") storedCallback = value as ConnectCompletionCallback;
      else base.put(key, value);
    },
    delete: key => {
      if (key === "callback") {
        const had = storedCallback !== undefined;
        storedCallback = undefined;
        return had;
      }
      return base.delete(key);
    },
    keys: () => [...(storedCallback !== undefined ? ["callback"] : []), ...base.keys()],
  };
  const creds = new CredentialCoordinator<Grant>(kv, { expiresAt: g => g.expiresAt });
  const complete = vi.fn(async (_user: Fetcher<GatekeeperUser>) => ({ ticket: "ticket-first", targetOrigin: "https://ws.example" }));
  const reconnectComplete = vi.fn(async (stageId: string) => ({
    ticket: `ticket-${stageId}`,
    targetOrigin: "https://ws.example",
  }));
  const callback: ConnectCompletionCallback = { complete, reconnectComplete };
  const dispose = vi.fn(async (_grant: Grant, _reason: OAuthDisposalReason) => {});
  kv.put("callback", callback);
  return { kv, creds, complete, reconnectComplete, dispose };
}

function armOAuth(
  kv: KvMutable,
  creds: CredentialCoordinator<Grant>,
  options: { firstConnect?: unknown; omitStartedUnder?: boolean } = {},
): string {
  const now = Date.now();
  putInitiation(kv, "init-nonce", now, options.firstConnect ? { firstConnect: options.firstConnect } : undefined);
  const oauthNonce = advanceToOAuth<Attempt>(kv, "init-nonce", now, () => ({
    codeVerifier: "verifier-1",
    // An incomplete record, as one written without the generation would be.
    ...(options.omitStartedUnder ? {} : { startedUnder: creds.connectionGeneration() }),
  }) as Attempt);
  if (!oauthNonce) throw new Error("failed to advance to oauth");
  return oauthNonce;
}

describe("completeOAuthAttempt", () => {
  it("returns invalid-nonce when the nonce does not match a live OAuth attempt", async () => {
    const { kv, creds, dispose } = makeHarness();
    const exchange = vi.fn();

    const result = await completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce: "missing",
      exchange, createUser, dispose, messages: MESSAGES,
    });

    expect(result).toEqual({ kind: "invalid-nonce" });
    expect(exchange).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("rejects before calling exchange when the Workshop callback is already absent", async () => {
    const { kv, creds } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    kv.delete("callback");
    const exchange = vi.fn();

    await expect(completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange, createUser, messages: MESSAGES,
    })).rejects.toThrow("Took too long");
    expect(exchange).not.toHaveBeenCalled();
  });

  it("installs a first-connect grant, writes metadata, and calls complete()", async () => {
    const { kv, creds, complete, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };

    const result = await completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange: async (attempt, firstConnect) => {
        expect(attempt.codeVerifier).toBe("verifier-1");
        expect(firstConnect).toBe(true);
        return {
          kind: "authorized",
          grant,
          writeMetadata: () => { kv.put("identity", "alice"); },
          clearMetadata: () => { kv.delete("identity"); },
        };
      },
      createUser, dispose, messages: MESSAGES,
    });

    expect(result).toEqual({
      kind: "handoff", firstConnect: true, handoff: { ticket: "ticket-first", targetOrigin: "https://ws.example" },
    });
    expect(creds.stored()).toEqual(grant);
    expect(kv.get("identity")).toBe("alice");
    expect(complete).toHaveBeenCalledWith(USER);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("rolls back credentials and metadata before disposing the rotated grant when complete() fails", async () => {
    const { kv, creds, complete, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const initial: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };
    const rotated: Grant = { accessToken: "tok-rotated", refreshToken: "ref-rotated", expiresAt: 200_000 };

    complete.mockImplementationOnce(async () => {
      // Simulate Workshop calling describe() during complete() which rotated the stored grant.
      await creds.rotate(async () => rotated);
      throw new Error("Workshop rejected complete()");
    });
    dispose.mockImplementationOnce(async () => {
      // Local storage must already be cleared before disposal awaits provider I/O.
      expect(creds.stored()).toBeUndefined();
      expect(kv.get("identity")).toBeUndefined();
    });

    await expect(completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange: async () => ({
        kind: "authorized",
        grant: initial,
        writeMetadata: () => { kv.put("identity", "alice"); },
        clearMetadata: () => { kv.delete("identity"); },
      }),
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow("Workshop rejected complete()");

    expect(dispose).toHaveBeenCalledExactlyOnceWith(rotated, "complete-failed");
  });

  it.each([
    { name: "a disconnect wiped the account", successor: undefined },
    {
      name: "another connection replaced this one",
      successor: { accessToken: "successor", refreshToken: "ref-s", expiresAt: 200_000 },
    },
  ])("leaves the account as it is when complete() rejects after $name", async ({ successor }) => {
    const { kv, creds, complete, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };
    const clearMetadata = vi.fn();

    complete.mockImplementationOnce(async () => {
      if (successor) creds.connect(successor);
      else for (const k of kv.keys()) kv.delete(k);
      throw new Error("Workshop rejected complete()");
    });

    await expect(completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange: async () => ({
        kind: "authorized",
        grant,
        writeMetadata: () => { kv.put("identity", "alice"); },
        clearMetadata,
      }),
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow("Workshop rejected complete()");

    if (successor) expect(creds.stored()).toEqual(successor);
    else expect(kv.keys()).toEqual([]);
    expect(clearMetadata).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("returns a provider refusal without installing or staging anything", async () => {
    const { kv, creds } = makeHarness();
    const refusal = { title: "Missing scopes" };

    await expect(completeOAuthAttempt<Attempt, Grant, Extra, typeof refusal>({
      kv, creds, oauthNonce: armOAuth(kv, creds, { firstConnect: true }), createUser, messages: MESSAGES,
      exchange: async () => ({ kind: "refused", refusal }),
    })).resolves.toEqual({ kind: "refused", refusal });
    expect(creds.stored()).toBeUndefined();
    expect(peekStagedCredentials(kv, Date.now())).toBeNull();
  });

  it.each([
    { name: "has wiped the account", wiped: true },
    { name: "has cleared the credentials but not yet the callback", wiped: false },
  ])("disposes and rejects when a disconnect during code exchange $name", async ({ wiped }) => {
    const { kv, creds, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };

    await expect(completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange: async () => {
        creds.clear();
        if (wiped) for (const k of kv.keys()) kv.delete(k);
        return { kind: "authorized", grant };
      },
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.disconnected);

    expect(dispose).toHaveBeenCalledWith(grant, wiped ? "disconnected" : "superseded");
    expect(creds.stored()).toBeUndefined();
    if (wiped) expect(kv.keys()).toEqual([]);
  });

  it.each([
    { stored: "absent", mode: undefined },
    { stored: "not exactly true", mode: "false" },
  ])("stages a reconnect inertly and commits it when firstConnect is $stored", async ({ mode }) => {
    const { kv, creds, reconnectComplete, dispose } = makeHarness();
    const live: Grant = { accessToken: "live-1", refreshToken: "ref-live", expiresAt: 100_000 };
    creds.connect(live);
    // As the account's first connect left it: the marker must not refuse a reconnect.
    markConnectAttempted(kv);
    kv.put("identity", "alice-old");
    const oauthNonce = armOAuth(kv, creds, { firstConnect: mode });
    const next: Grant = { accessToken: "next-2", refreshToken: "ref-next", expiresAt: 200_000 };

    const result = await completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange: async (_attempt, firstConnect) => {
        expect(firstConnect).toBe(false);
        return {
          kind: "authorized",
          grant: next,
          stageExtra: { identity: "alice-new" },
        };
      },
      createUser, dispose, messages: MESSAGES,
    });

    expect(result).toMatchObject({ kind: "handoff", firstConnect: false });
    expect(reconnectComplete).toHaveBeenCalledTimes(1);
    const stageId = reconnectComplete.mock.calls[0]![0];
    // Still serving the old live grant until commit.
    expect(creds.stored()).toEqual(live);
    expect(kv.get("identity")).toBe("alice-old");

    await commitOAuthReconnect<Grant, Extra>({
      kv, creds, stageId,
      writeMetadata: extra => {
        // Only the extra fields: the writer is not handed the grant.
        expect(extra).toEqual({ identity: "alice-new" });
        kv.put("identity", extra.identity);
      },
      dispose, messages: MESSAGES,
    });

    expect(creds.stored()).toEqual(next);
    expect(kv.get("identity")).toBe("alice-new");
    expect(dispose).not.toHaveBeenCalled();
  });

  it("discards a first connect whose link was re-armed during code exchange", async () => {
    const { kv, creds, complete, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "old-attempt", refreshToken: "ref-o", expiresAt: 100_000 };

    await expect(completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange: async () => {
        // Re-arming replaces the nonce but leaves the connection generation alone.
        putInitiation(kv, "init-nonce-2", Date.now(), { firstConnect: true });
        return { kind: "authorized", grant };
      },
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.superseded);

    expect(complete).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledWith(grant, "superseded");
    expect(creds.stored()).toBeUndefined();
  });

  it.each([false, true])("never calls complete twice on one account (first reply lost: %s)", async lostReply => {
    const { kv, creds, complete, dispose } = makeHarness();
    const first: Grant = { accessToken: "first", refreshToken: "ref-first", expiresAt: 100_000 };
    const second: Grant = { accessToken: "second", refreshToken: "ref-second", expiresAt: 200_000 };
    const options = { kv, creds, createUser, dispose, messages: MESSAGES };
    const exchange = vi.fn(async () => ({
      kind: "authorized" as const, grant: second,
    }));
    const retry = () => completeOAuthAttempt<Attempt, Grant, Extra>({
      ...options, oauthNonce: armOAuth(kv, creds, { firstConnect: true }), exchange,
    });
    const firstNonce = armOAuth(kv, creds, { firstConnect: true });
    let retryInFlight: ReturnType<typeof retry> | undefined;
    complete.mockImplementationOnce(async () => {
      if (lostReply) throw new Error("RPC reply lost");
      retryInFlight = retry();
      await retryInFlight;
      return { ticket: "ticket-first", targetOrigin: "https://ws.example" };
    });
    const connecting = completeOAuthAttempt<Attempt, Grant, Extra>({
      ...options, oauthNonce: firstNonce,
      exchange: async () => ({
        kind: "authorized", grant: first,
      }),
    });
    if (lostReply) {
      await expect(connecting).rejects.toThrow("RPC reply lost");
      await expect(retry()).resolves.toEqual({ kind: "invalid-nonce" });
    } else {
      await connecting;
      await expect(retryInFlight).resolves.toEqual({ kind: "invalid-nonce" });
    }
    expect(exchange).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(creds.stored()).toEqual(lostReply ? undefined : first);
  });

  it("consumes and disposes an exact stage from a stale connection generation without replacing live state", async () => {
    const { kv, creds, dispose } = makeHarness();
    const stale: Grant = { accessToken: "stale", refreshToken: "ref-stale", expiresAt: 100_000 };
    const winner: Grant = { accessToken: "winner", refreshToken: "ref-winner", expiresAt: 200_000 };
    const stageId = stageCredentials<Stage>(kv, {
      grant: stale, startedUnder: creds.connectionGeneration(), identity: "stale-user",
    }, Date.now());
    creds.connect(winner);
    kv.put("identity", "winner-user");

    await expect(commitOAuthReconnect<Grant, Extra>({
      kv, creds, stageId, dispose, messages: MESSAGES,
      writeMetadata: ({ identity }) => { kv.put("identity", identity); },
    })).rejects.toThrow(MESSAGES.superseded);
    expect(creds.stored()).toEqual(winner);
    expect(kv.get("identity")).toBe("winner-user");
    expect(peekStagedCredentials(kv, Date.now())).toBeNull();
    expect(dispose).toHaveBeenCalledExactlyOnceWith(stale, "superseded");
  });

  it("leaves a live flat stage committable when a different stage id is presented", async () => {
    const { kv, creds, dispose } = makeHarness();
    const grant: Grant = { accessToken: "pending", refreshToken: "ref-pending", expiresAt: 100_000 };
    const stageId = stageCredentials<Stage>(kv, {
      grant, startedUnder: creds.connectionGeneration(), identity: "pending-user",
    }, Date.now());
    const options = {
      kv, creds, dispose, messages: MESSAGES,
      writeMetadata: ({ identity }: Extra): undefined => { kv.put("identity", identity); },
    };

    await expect(commitOAuthReconnect({ ...options, stageId: "other-stage" })).rejects.toThrow(
      "No reconnect is awaiting confirmation",
    );
    expect(creds.stored()).toBeUndefined();
    expect(kv.get("identity")).toBeUndefined();
    expect(dispose).not.toHaveBeenCalled();
    await commitOAuthReconnect({ ...options, stageId });
    expect(creds.stored()).toEqual(grant);
    expect(kv.get("identity")).toBe("pending-user");
  });

  it("refuses an attempt or stage missing startedUnder instead of installing it unfenced", async () => {
    const { kv, creds, dispose } = makeHarness();
    const live: Grant = { accessToken: "live-1", refreshToken: "ref-live", expiresAt: 100_000 };
    creds.connect(live);
    const exchange = vi.fn();

    const oauthNonce = armOAuth(kv, creds, { firstConnect: false, omitStartedUnder: true });
    await expect(completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce, exchange, createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow("out of date");
    expect(exchange).not.toHaveBeenCalled();

    const stale: Grant = { accessToken: "stale", refreshToken: "ref-s", expiresAt: 200_000 };
    const stageId = stageCredentials(kv, { grant: stale }, Date.now());
    await expect(commitOAuthReconnect<Grant, Extra>({
      kv, creds, stageId,
      dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.superseded);
    expect(dispose).toHaveBeenCalledWith(stale, "superseded");
    expect(creds.stored()).toEqual(live);
  });

  it.each([
    { name: "another reconnect committed", linkOnly: false },
    { name: "a newer link was opened", linkOnly: true },
  ])("discards a reconnect before staging when $name during code exchange", async ({ linkOnly }) => {
    const { kv, creds, reconnectComplete, dispose } = makeHarness();
    creds.connect({ accessToken: "live-1", refreshToken: "ref-1", expiresAt: 100_000 });
    const oauthNonce = armOAuth(kv, creds, { firstConnect: false });
    const slowGrant: Grant = { accessToken: "slow-2", refreshToken: "ref-slow", expiresAt: 200_000 };

    await expect(completeOAuthAttempt<Attempt, Grant, Extra>({
      kv, creds, oauthNonce,
      exchange: async () => {
        // A commit moves the connection but not the nonce; opening a link does the reverse.
        if (linkOnly) putInitiation(kv, "newer-init", Date.now());
        else creds.connect({ accessToken: "winner-2", refreshToken: "ref-w", expiresAt: 200_000 });
        return { kind: "authorized", grant: slowGrant };
      },
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.superseded);

    expect(dispose).toHaveBeenCalledWith(slowGrant, "superseded");
    expect(reconnectComplete).not.toHaveBeenCalled();
    expect(peekStagedCredentials(kv, Date.now())).toBeNull();
  });
});
