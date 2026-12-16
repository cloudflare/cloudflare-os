import { describe, expect, it, vi } from "vitest";
import {
  commitOAuthReconnect,
  completeOAuthAttempt,
  type ConnectCompletionCallback,
  type OAuthDisposalReason,
} from "../../src/connect-completion";
import { advanceToOAuth, putInitiation } from "../../src/connect-handshake";
import { peekStagedCredentials, stageCredentials } from "../../src/credential-stage";
import { CredentialCoordinator } from "../../src/credentials";
import type { KvMutable } from "../../src/kv";
import { fakeKv } from "../fake-kv";

type Grant = { accessToken: string; refreshToken: string; expiresAt: number };
type Attempt = { firstConnect?: boolean; startedUnder: string; codeVerifier: string };
type Stage = { grant: Grant; startedUnder: string; identity?: string };
type Refusal = { title: string; detail: string };

const MESSAGES = {
  missingCallback: "Took too long to complete authorization.",
  disconnected: "The account was disconnected while authorizing.",
  superseded: "The account was reconnected again while finishing.",
};

function makeHarness() {
  const base = fakeKv();
  // Mirror DO KV's persisted Fetcher support for `"callback"` while keeping `structuredClone` on
  // every data key written by the kit.
  let storedCallback: ConnectCompletionCallback<string> | undefined;
  const kv: KvMutable & { keys(): string[] } = {
    get: <T>(key: string) => (key === "callback" ? storedCallback as T | undefined : base.get<T>(key)),
    put: (key, value) => {
      if (key === "callback") storedCallback = value as ConnectCompletionCallback<string>;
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
  const deleteAlarm = vi.fn(async () => {});
  const complete = vi.fn(async (_user: string) => ({ ticket: "ticket-first", targetOrigin: "https://ws.example" }));
  const reconnectComplete = vi.fn(async (stageId: string) => ({
    ticket: `ticket-${stageId}`,
    targetOrigin: "https://ws.example",
  }));
  const callback: ConnectCompletionCallback<string> = { complete, reconnectComplete };
  const dispose = vi.fn(async (_grant: Grant, _reason: OAuthDisposalReason) => {});
  const createUser = vi.fn(() => "user-stub");
  kv.put("callback", callback);
  return { kv, creds, storage: { deleteAlarm }, callback, complete, reconnectComplete, dispose, createUser };
}

function armOAuth(
  kv: KvMutable,
  creds: CredentialCoordinator<Grant>,
  options: { firstConnect?: boolean; now?: number; omitStartedUnder?: boolean } = {},
): string {
  const now = options.now ?? 1_000;
  putInitiation<Pick<Attempt, "firstConnect">>(
    kv, "init-nonce", now, options.firstConnect ? { firstConnect: true } : undefined,
  );
  const oauthNonce = advanceToOAuth<Attempt>(kv, "init-nonce", now + 1, () => ({
    codeVerifier: "verifier-1",
    // An incomplete record, as one written without the generation would be.
    ...(options.omitStartedUnder ? {} : { startedUnder: creds.connectionGeneration() }),
  }) as Attempt);
  if (!oauthNonce) throw new Error("failed to advance to oauth");
  return oauthNonce;
}

describe("completeOAuthAttempt", () => {
  it("returns invalid-nonce when the nonce does not match a live OAuth attempt", async () => {
    const { kv, creds, storage, createUser, dispose } = makeHarness();
    const exchange = vi.fn();

    const result = await completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce: "missing", now: 1_000,
      exchange, createUser, dispose, messages: MESSAGES,
    });

    expect(result).toEqual({ kind: "invalid-nonce" });
    expect(exchange).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("rejects before calling exchange when the Workshop callback is already absent", async () => {
    const { kv, creds, storage, createUser } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    kv.delete("callback");
    const exchange = vi.fn();

    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange, createUser, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.missingCallback);
    expect(exchange).not.toHaveBeenCalled();
  });

  it("installs a first-connect grant, writes metadata, calls complete(), and clears the alarm", async () => {
    const { kv, creds, storage, complete, createUser, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };

    const result = await completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (attempt, ctx) => {
        expect(attempt.codeVerifier).toBe("verifier-1");
        expect(ctx.firstConnect).toBe(true);
        return {
          kind: "authorized",
          grant,
          stage: { grant, startedUnder: ctx.startedUnder },
          writeMetadata: () => { kv.put("identity", "alice"); },
          clearMetadata: () => { kv.delete("identity"); },
        };
      },
      createUser, dispose, messages: MESSAGES,
    });

    expect(result).toEqual({ kind: "handoff", handoff: { ticket: "ticket-first", targetOrigin: "https://ws.example" } });
    expect(creds.stored()).toEqual(grant);
    expect(kv.get("identity")).toBe("alice");
    expect(complete).toHaveBeenCalledWith("user-stub");
    expect(storage.deleteAlarm).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("keeps the alarm when afterFirstConnect returns true (e.g. ephemeral sign-in)", async () => {
    const { kv, creds, storage, createUser } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "tok-ephemeral", refreshToken: "ref-e", expiresAt: 100_000 };
    const afterFirstConnect = vi.fn(async () => true);

    const result = await completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (_attempt, ctx) => ({
        kind: "authorized",
        grant,
        stage: { grant, startedUnder: ctx.startedUnder },
        afterFirstConnect,
      }),
      createUser, messages: MESSAGES,
    });

    expect(result.kind).toBe("handoff");
    expect(afterFirstConnect).toHaveBeenCalledTimes(1);
    expect(storage.deleteAlarm).not.toHaveBeenCalled();
  });

  it("rolls back credentials and metadata before disposing the rotated grant when complete() fails", async () => {
    const { kv, creds, storage, complete, createUser, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const initial: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };
    const rotated: Grant = { accessToken: "tok-rotated", refreshToken: "ref-rotated", expiresAt: 200_000 };
    const order: string[] = [];

    complete.mockImplementationOnce(async () => {
      // Simulate Workshop calling describe() during complete() which rotated the stored grant.
      await creds.rotate(async () => rotated);
      throw new Error("Workshop rejected complete()");
    });
    dispose.mockImplementationOnce(async (grant, reason) => {
      // Local storage must already be cleared before disposal awaits provider I/O.
      expect(creds.stored()).toBeUndefined();
      expect(kv.get("identity")).toBeUndefined();
      order.push(`dispose:${reason}:${grant.accessToken}`);
    });

    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (_attempt, ctx) => ({
        kind: "authorized",
        grant: initial,
        stage: { grant: initial, startedUnder: ctx.startedUnder },
        writeMetadata: () => { kv.put("identity", "alice"); order.push("writeMetadata"); },
        clearMetadata: () => { kv.delete("identity"); order.push("clearMetadata"); },
      }),
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow("Workshop rejected complete()");

    expect(order).toEqual(["writeMetadata", "clearMetadata", "dispose:complete-failed:tok-rotated"]);
    expect(storage.deleteAlarm).not.toHaveBeenCalled();
  });

  it("skips rollback and disposal when complete() rejects after the DO was wiped or replaced", async () => {
    // Case 1: disconnect wipes the DO while complete() is pending -> must not resurrect keys.
    {
      const { kv, creds, storage, complete, createUser, dispose } = makeHarness();
      const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
      const grant: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };
      const clearMetadata = vi.fn();

      complete.mockImplementationOnce(async () => {
        for (const k of kv.keys()) kv.delete(k);
        throw new Error("Workshop rejected complete()");
      });

      await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
        kv, storage, creds, oauthNonce, now: 1_005,
        exchange: async (_attempt, ctx) => ({
          kind: "authorized",
          grant,
          stage: { grant, startedUnder: ctx.startedUnder },
          writeMetadata: () => { kv.put("identity", "alice"); },
          clearMetadata,
        }),
        createUser, dispose, messages: MESSAGES,
      })).rejects.toThrow("Workshop rejected complete()");

      expect(kv.keys()).toEqual([]);
      expect(clearMetadata).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
    }

    // Case 2: a replacement connection lands while complete() is pending -> must not clear successor.
    {
      const { kv, creds, storage, complete, createUser, dispose } = makeHarness();
      const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
      const initial: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };
      const successor: Grant = { accessToken: "tok-successor", refreshToken: "ref-s", expiresAt: 200_000 };
      const clearMetadata = vi.fn();

      complete.mockImplementationOnce(async () => {
        creds.connect(successor);
        kv.put("identity", "bob");
        throw new Error("Workshop rejected complete()");
      });

      await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
        kv, storage, creds, oauthNonce, now: 1_005,
        exchange: async (_attempt, ctx) => ({
          kind: "authorized",
          grant: initial,
          stage: { grant: initial, startedUnder: ctx.startedUnder },
          writeMetadata: () => { kv.put("identity", "alice"); },
          clearMetadata,
        }),
        createUser, dispose, messages: MESSAGES,
      })).rejects.toThrow("Workshop rejected complete()");

      expect(creds.stored()).toEqual(successor);
      expect(kv.get("identity")).toBe("bob");
      expect(clearMetadata).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
    }
  });

  it("returns provider refusals without installing or staging credentials", async () => {
    const { kv, creds, storage, createUser, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });

    const result = await completeOAuthAttempt<Attempt, Grant, Stage, Refusal, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async () => ({ kind: "refused", refusal: { title: "Missing scopes", detail: "Need write." } }),
      createUser, dispose, messages: MESSAGES,
    });

    expect(result).toEqual({ kind: "refused", refusal: { title: "Missing scopes", detail: "Need write." } });
    expect(creds.stored()).toBeUndefined();
    expect(peekStagedCredentials(kv, 1_005)).toBeNull();
    expect(dispose).not.toHaveBeenCalled();
  });

  it("disposes and rejects when the account is disconnected during code exchange", async () => {
    const { kv, creds, storage, createUser, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "tok-1", refreshToken: "ref-1", expiresAt: 100_000 };

    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (_attempt, ctx) => {
        // Disconnect wipes the account while exchange is in flight.
        for (const k of kv.keys()) kv.delete(k);
        return { kind: "authorized", grant, stage: { grant, startedUnder: ctx.startedUnder } };
      },
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.disconnected);

    expect(dispose).toHaveBeenCalledWith(grant, "disconnected");
    expect(kv.keys()).toEqual([]);
  });

  it("stages reconnect credentials inertly and commits them via commitOAuthReconnect", async () => {
    const { kv, creds, storage, reconnectComplete, createUser, dispose } = makeHarness();
    const live: Grant = { accessToken: "live-1", refreshToken: "ref-live", expiresAt: 100_000 };
    creds.connect(live);
    kv.put("identity", "alice-old");
    const oauthNonce = armOAuth(kv, creds, { firstConnect: false });
    const next: Grant = { accessToken: "next-2", refreshToken: "ref-next", expiresAt: 200_000 };

    const result = await completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (_attempt, ctx) => {
        expect(ctx.firstConnect).toBe(false);
        return {
          kind: "authorized",
          grant: next,
          stage: { grant: next, startedUnder: ctx.startedUnder, identity: "alice-new" },
        };
      },
      createUser, dispose, messages: MESSAGES,
    });

    expect(result.kind).toBe("handoff");
    expect(reconnectComplete).toHaveBeenCalledTimes(1);
    const stageId = reconnectComplete.mock.calls[0]![0];
    // Still serving the old live grant until commit.
    expect(creds.stored()).toEqual(live);
    expect(kv.get("identity")).toBe("alice-old");

    const committed = await commitOAuthReconnect<Grant, Stage>({
      kv, creds, stageId, now: 1_010,
      extract: staged => ({
        grant: staged.grant,
        startedUnder: staged.startedUnder,
        writeMetadata: () => { if (staged.identity) kv.put("identity", staged.identity); },
      }),
      dispose, messages: MESSAGES,
    });

    expect(committed.identity).toBe("alice-new");
    expect(creds.stored()).toEqual(next);
    expect(kv.get("identity")).toBe("alice-new");
    expect(dispose).not.toHaveBeenCalled();
  });

  it("discards a first connect whose link was re-armed during code exchange", async () => {
    const { kv, creds, storage, complete, createUser, dispose } = makeHarness();
    const oauthNonce = armOAuth(kv, creds, { firstConnect: true });
    const grant: Grant = { accessToken: "old-attempt", refreshToken: "ref-o", expiresAt: 100_000 };

    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (_attempt, ctx) => {
        // Re-arming replaces the nonce but leaves the connection generation alone.
        putInitiation(kv, "init-nonce-2", 1_004, { firstConnect: true });
        return { kind: "authorized", grant, stage: { grant, startedUnder: ctx.startedUnder } };
      },
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.superseded);

    expect(complete).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledWith(grant, "superseded");
    expect(creds.stored()).toBeUndefined();
  });

  it("refuses an attempt or stage missing startedUnder instead of installing it unfenced", async () => {
    const { kv, creds, storage, createUser, dispose } = makeHarness();
    const live: Grant = { accessToken: "live-1", refreshToken: "ref-live", expiresAt: 100_000 };
    creds.connect(live);
    const exchange = vi.fn();

    const oauthNonce = armOAuth(kv, creds, { firstConnect: false, omitStartedUnder: true });
    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005, exchange, createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow("out of date");
    expect(exchange).not.toHaveBeenCalled();

    const stale: Grant = { accessToken: "stale", refreshToken: "ref-s", expiresAt: 200_000 };
    const stageId = stageCredentials(kv, { grant: stale }, 1_005);
    await expect(commitOAuthReconnect<Grant, Stage>({
      kv, creds, stageId, now: 1_010,
      extract: staged => ({ grant: staged.grant, startedUnder: staged.startedUnder }),
      dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.superseded);
    expect(dispose).toHaveBeenCalledWith(stale, "superseded");
    expect(creds.stored()).toEqual(live);
  });

  it("discards an overtaken reconnect before staging when a newer reconnect starts during exchange", async () => {
    const { kv, creds, storage, reconnectComplete, createUser, dispose } = makeHarness();
    const live: Grant = { accessToken: "live-1", refreshToken: "ref-live", expiresAt: 100_000 };
    creds.connect(live);
    const slowNonce = armOAuth(kv, creds, { firstConnect: false, now: 1_000 });
    const slowGrant: Grant = { accessToken: "slow-2", refreshToken: "ref-slow", expiresAt: 200_000 };

    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce: slowNonce, now: 1_005,
      exchange: async (_attempt, ctx) => {
        // Newer reconnect arms and stages while slow exchange is still in flight.
        putInitiation(kv, "newer-init", 1_006);
        stageCredentials<Stage>(kv, {
          grant: { accessToken: "newer-3", refreshToken: "ref-newer", expiresAt: 300_000 },
          startedUnder: ctx.startedUnder,
        }, 1_006);
        return { kind: "authorized", grant: slowGrant, stage: { grant: slowGrant, startedUnder: ctx.startedUnder } };
      },
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.superseded);

    expect(dispose).toHaveBeenCalledWith(slowGrant, "superseded");
    expect(reconnectComplete).not.toHaveBeenCalled();
    expect(peekStagedCredentials<Stage>(kv, 1_007)?.creds.grant.accessToken).toBe("newer-3");
  });

  it("discards a reconnect when connection generation moved even if callback and claimed nonce survive", async () => {
    const { kv, creds, storage, reconnectComplete, createUser, dispose } = makeHarness();
    creds.connect({ accessToken: "live-1", refreshToken: "ref-1", expiresAt: 100_000 });
    const oauthNonce = armOAuth(kv, creds, { firstConnect: false, now: 1_000 });
    const slowGrant: Grant = { accessToken: "slow-2", refreshToken: "ref-slow", expiresAt: 200_000 };

    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (_attempt, ctx) => {
        // Another reconnect commits (moving connectionGeneration) without touching NONCE_KEY or callback.
        creds.connect({ accessToken: "winner-2", refreshToken: "ref-w", expiresAt: 200_000 });
        return { kind: "authorized", grant: slowGrant, stage: { grant: slowGrant, startedUnder: ctx.startedUnder } };
      },
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow(MESSAGES.superseded);

    expect(dispose).toHaveBeenCalledWith(slowGrant, "superseded");
    expect(reconnectComplete).not.toHaveBeenCalled();
    expect(peekStagedCredentials(kv, 1_005)).toBeNull();
  });

  it("leaves the staged grant committable when reconnectComplete() rejects after staging", async () => {
    const { kv, creds, storage, reconnectComplete, createUser, dispose } = makeHarness();
    creds.connect({ accessToken: "live-1", refreshToken: "ref-1", expiresAt: 100_000 });
    const oauthNonce = armOAuth(kv, creds, { firstConnect: false, now: 1_000 });
    const next: Grant = { accessToken: "next-2", refreshToken: "ref-next", expiresAt: 200_000 };
    let capturedStageId = "";

    reconnectComplete.mockImplementationOnce(async stageId => {
      capturedStageId = stageId;
      throw new Error("RPC reply lost");
    });

    await expect(completeOAuthAttempt<Attempt, Grant, Stage, never, string>({
      kv, storage, creds, oauthNonce, now: 1_005,
      exchange: async (_attempt, ctx) => ({
        kind: "authorized",
        grant: next,
        stage: { grant: next, startedUnder: ctx.startedUnder },
      }),
      createUser, dispose, messages: MESSAGES,
    })).rejects.toThrow("RPC reply lost");

    expect(storage.deleteAlarm).not.toHaveBeenCalled();
    expect(creds.stored()?.accessToken).toBe("live-1");
    await commitOAuthReconnect<Grant, Stage>({
      kv, creds, stageId: capturedStageId, now: 1_010,
      extract: staged => ({ grant: staged.grant, startedUnder: staged.startedUnder }),
      dispose, messages: MESSAGES,
    });
    expect(creds.stored()).toEqual(next);
  });
});
