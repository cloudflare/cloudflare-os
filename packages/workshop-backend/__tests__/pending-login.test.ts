import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  LOGIN_PENDING_LIFETIME_MS, type LoginConnectCallbackImpl, type PendingLogin,
} from "../src/auth/login-flow.js";
import type { UserDurableObject } from "../src/user.js";
import {
  hashPresentedSecret, hashSecret, newSecretToken, PENDING_HANDOFF_LIFETIME_MS,
} from "../src/connect-handoff.js";
import type { FakeGatekeeperAccount } from "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_PENDING_LOGIN: DurableObjectNamespace<PendingLogin>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

// What a test reaches into the user DO for: the collections behind the callback's effects.
type UserInternals = UserDurableObject & {
  storage: {
    connectedAccounts: { get(id: number): Record<string, unknown> | undefined; put(record: unknown): void };
    pendingHandoffs: { list(): Iterable<Record<string, unknown>> };
    nextAccountId: { put(n: number): void };
  };
  ctx: DurableObjectState & {
    exports: {
      FakeGatekeeperAccount(options: { props: { name: string } }): Fetcher<FakeGatekeeperAccount>;
      TestLoginCallback(options: { props: { pendingId: string; vendorId: string } })
        : Fetcher<LoginConnectCallbackImpl>;
    };
  };
};

let counter = 0;
const fresh = () => env.TEST_PENDING_LOGIN.getByName(`pending-login-${++counter}`);

// The DO as startGatekeeperLogin() names it (the hash newSecretToken() pairs with the nonce) and as
// confirmLogin() finds it again (hashPresentedSecret of the nonce the popup presents): both
// derivations must name the same DO, or every real popup would confirm against one that never began.
async function forNonce() {
  const { secret, hash } = await newSecretToken();
  const nonce = secret.toHex();
  expect(await hashPresentedSecret(nonce)).toBe(hash);
  return { nonce, stub: env.TEST_PENDING_LOGIN.getByName(hash) };
}

// Confirms over the stub the way the popup's page does, reporting the outcome as a value (a native
// RPC promise left to `.rejects` is also flagged as an unhandled rejection by the pool).
async function confirm(stub: DurableObjectStub<PendingLogin>, ticket: string): Promise<string> {
  try {
    await stub.confirm(ticket);
    return "ok";
  } catch (err) {
    return `error:${(err as Error).message}`;
  }
}

// Polls over the stub the way the login tab does, reporting the outcome as a value.
async function receive(stub: DurableObjectStub<PendingLogin>): Promise<string> {
  try {
    const token = await stub.receive();
    return token === null ? "null" : `token:${token}`;
  } catch (err) {
    return `error:${(err as Error).message}`;
  }
}

const EXPIRED = "error:This sign-in attempt has expired. Please try again.";

// Age the stored result without running the alarm; the result is the DO's only entry here.
const age = (stub: DurableObjectStub<PendingLogin>) =>
  runInDurableObject(stub, async (instance: PendingLogin) => {
    const [[key, stored]] = [...instance.ctx.storage.kv.list()] as [string, { expiresAt: number }][];
    expect(stored.expiresAt).toBeGreaterThan(Date.now());
    instance.ctx.storage.kv.put(key, { ...stored, expiresAt: Date.now() - 1 });
  });

describe("PendingLogin", () => {
  it("releases the token once, and only after the popup confirms the matching ticket", async () => {
    const { stub } = await forNonce();
    await stub.begin();
    expect(await receive(stub)).toBe("null");

    const { secret, hash } = await newSecretToken();
    await stub.deliver("alice@example.com:session", hash);
    await runInDurableObject(stub, async (instance: PendingLogin) => {
      expect(await instance.ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
      expect(await instance.ctx.storage.getAlarm()).toBeLessThanOrEqual(
        Date.now() + PENDING_HANDOFF_LIFETIME_MS);
    });
    // Holding the attempt is not enough: the token stays parked until the popup confirms it.
    expect(await receive(stub)).toBe("null");

    expect(await confirm(stub, secret.toHex())).toBe("ok");
    expect(await receive(stub)).toBe("token:alice@example.com:session");
    expect(await receive(stub)).toBe(EXPIRED);
    await runInDurableObject(stub, async (instance: PendingLogin) => {
      expect(await instance.ctx.storage.getAlarm()).toBeNull();
      expect([...instance.ctx.storage.kv.list()]).toEqual([]);
    });
  });

  it("refuses a wrong or malformed ticket without spending the result", async () => {
    // A guess must not consume what the right ticket is about to confirm.
    const stub = fresh();
    const { secret, hash } = await newSecretToken();
    await stub.deliver("alice@example.com:session", hash);

    expect(await confirm(stub, (await newSecretToken()).secret.toHex())).toBe(EXPIRED);
    expect(await confirm(stub, "not-a-ticket")).toBe(EXPIRED);
    expect(await confirm(stub, secret.toHex().toUpperCase())).toBe(EXPIRED);
    expect(await receive(stub)).toBe("null");

    expect(await confirm(stub, secret.toHex())).toBe("ok");
    expect(await receive(stub)).toBe("token:alice@example.com:session");
  });

  it("refuses a ticket before delivery and keeps the attempt pending", async () => {
    // A ticket cannot precede the delivery that minted it, so one arriving while the user is still
    // at the provider's consent screen is a guess: it must neither settle the attempt as expired nor
    // confirm anything; the attempt keeps waiting.
    const stub = fresh();
    await stub.begin();
    await runInDurableObject(stub, async (instance: PendingLogin) => {
      // The wait for the gatekeeper outlives a delivered result, which has the shorter lifetime.
      expect(await instance.ctx.storage.getAlarm()).toBeGreaterThan(
        Date.now() + PENDING_HANDOFF_LIFETIME_MS);
      expect(await instance.ctx.storage.getAlarm()).toBeLessThanOrEqual(
        Date.now() + LOGIN_PENDING_LIFETIME_MS);
    });
    expect(await confirm(stub, (await newSecretToken()).secret.toHex())).toBe(EXPIRED);
    expect(await confirm(stub, "not-a-ticket")).toBe(EXPIRED);
    expect(await receive(stub)).toBe("null");

    const { secret, hash } = await newSecretToken();
    await stub.deliver("alice@example.com:session", hash);
    expect(await confirm(stub, secret.toHex())).toBe("ok");
    expect(await receive(stub)).toBe("token:alice@example.com:session");
  });

  it("expires an attempt that never delivered", async () => {
    const stub = fresh();
    await stub.begin();
    await age(stub);

    expect(await receive(stub)).toBe(EXPIRED);
    expect(await confirm(stub, (await newSecretToken()).secret.toHex())).toBe(EXPIRED);
  });

  it("reports the gatekeeper's failure to whoever confirms or receives", async () => {
    const reason = "This account has no verified email, so it can't be used to sign in.";
    const confirming = fresh();
    await confirming.fail(reason);
    expect(await confirm(confirming, "f".repeat(64))).toBe(`error:${reason}`);
    expect(await receive(confirming)).toBe(EXPIRED);

    const receiving = fresh();
    await receiving.fail(reason);
    expect(await receive(receiving)).toBe(`error:${reason}`);
    expect(await confirm(receiving, "f".repeat(64))).toBe(EXPIRED);
  });

  it("wipes an unconfirmed and an unreceived token from the alarm", async () => {
    const unconfirmed = fresh();
    const { secret, hash } = await newSecretToken();
    await unconfirmed.deliver("alice@example.com:session", hash);
    await runInDurableObject(unconfirmed, (instance: PendingLogin) => instance.alarm());
    expect(await confirm(unconfirmed, secret.toHex())).toBe(EXPIRED);

    const unreceived = fresh();
    await unreceived.deliver("alice@example.com:session", hash);
    expect(await confirm(unreceived, secret.toHex())).toBe("ok");
    await runInDurableObject(unreceived, (instance: PendingLogin) => instance.alarm());
    expect(await receive(unreceived)).toBe(EXPIRED);
  });

  it("refuses a result past its lifetime even if the alarm has not fired", async () => {
    // Validity must not depend on the alarm. Confirming rewrites only the result key, keeping its
    // expiry, so the aged entry is the one it finds.
    const { secret, hash } = await newSecretToken();

    const unconfirmed = fresh();
    await unconfirmed.deliver("alice@example.com:session", hash);
    await age(unconfirmed);
    expect(await confirm(unconfirmed, secret.toHex())).toBe(EXPIRED);

    const unreceived = fresh();
    await unreceived.deliver("alice@example.com:session", hash);
    expect(await confirm(unreceived, secret.toHex())).toBe("ok");
    await age(unreceived);
    expect(await receive(unreceived)).toBe(EXPIRED);
  });

  it("keeps the account link after the result is confirmed, received or swept", async () => {
    // The link is what lets the gatekeeper's callback reach the linked account for the rest of its
    // life, so neither redeeming the sign-in nor the expiry sweep may take it with the result.
    const stub = fresh();
    const { secret, hash } = await newSecretToken();
    await stub.link("user-do-id", 3);
    await stub.deliver("alice@example.com:session", hash);
    expect(await confirm(stub, secret.toHex())).toBe("ok");
    expect(await stub.getLink()).toEqual({ userId: "user-do-id", accountId: 3 });
    expect(await receive(stub)).toBe("token:alice@example.com:session");
    expect(await stub.getLink()).toEqual({ userId: "user-do-id", accountId: 3 });

    await stub.deliver("alice@example.com:again", hash);
    await runInDurableObject(stub, (instance: PendingLogin) => instance.alarm());
    expect(await receive(stub)).toBe(EXPIRED);
    expect(await stub.getLink()).toEqual({ userId: "user-do-id", accountId: 3 });
  });

  it("stores only the ticket's hash, before and after confirmation", async () => {
    const stub = fresh();
    const { secret, hash } = await newSecretToken();
    await stub.deliver("alice@example.com:session", hash);

    const atRest = () => runInDurableObject(stub, async (instance: PendingLogin) => {
      const stored = JSON.stringify([...instance.ctx.storage.kv.list()]);
      expect(stored).not.toContain(secret.toHex());
      expect(stored).toContain(await hashSecret(secret));
    });
    await atRest();
    expect(await confirm(stub, secret.toHex())).toBe("ok");
    await atRest();
  });

  it("refuses to confirm an attempt that never began, and stores nothing for it", async () => {
    // confirmLogin() addresses the DO by the nonce's hash, so any nonce names some DO: one that no
    // startGatekeeperLogin() began holds no result and must not gain one.
    const { stub } = await forNonce();
    expect(await confirm(stub, "f".repeat(64))).toBe(EXPIRED);
    await runInDurableObject(stub, async (instance: PendingLogin) => {
      expect([...instance.ctx.storage.kv.list()]).toEqual([]);
      expect(await instance.ctx.storage.getAlarm()).toBeNull();
    });
  });
});

describe("LoginConnectCallbackImpl", () => {
  const STAGE_ID = "5".repeat(64);

  // The callback as the gatekeeper holds it, minted inside the user DO (whose `ctx.exports` is the
  // only way to reach a callback entrypoint from a test).
  function callbackFor(user: UserInternals, pendingId: string) {
    return user.ctx.exports.TestLoginCallback({ props: { pendingId, vendorId: "cloudflare" } });
  }

  it("routes a linked account's reconnect and expiry to its user", async () => {
    // Cloudflare sign-in persists a connected account whose callback is this object for life, so
    // the account must be able to reconnect and be marked expired like one connected the usual way.
    const pending = fresh();
    const userStub = env.TEST_USER.getByName("login-callback-linked");
    await pending.link(userStub.id.toString(), 0);
    const pendingId = pending.id.toString();
    await runInDurableObject(userStub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      user.storage.nextAccountId.put(1);
      user.storage.connectedAccounts.put({
        id: 0, account: user.ctx.exports.FakeGatekeeperAccount({ props: { name: "cf" } }),
        vendorId: "cloudflare", description: { displayName: "cf" },
      });
      const callback = callbackFor(user, pendingId);

      const handoff = await callback.reconnectComplete(STAGE_ID, new Date("2027-01-01"));
      expect(handoff.ticket).toMatch(/^[0-9a-f]{64}$/);
      expect([...user.storage.pendingHandoffs.list()]).toMatchObject([
        { kind: "restore", accountId: 0, stageId: STAGE_ID },
      ]);
      expect(user.storage.connectedAccounts.get(0)?.credentialsExpired).toBeUndefined();

      await callback.credentialsExpired();
      expect(user.storage.connectedAccounts.get(0)?.credentialsExpired).toBe(true);
      await callback.credentialsRestored(new Date("2027-02-01"));
      expect(user.storage.connectedAccounts.get(0)).toMatchObject({
        credentialsExpired: false, credentialExpiresAt: new Date("2027-02-01"),
      });
    });
  });

  it("has nothing to reconnect or update for a transient sign-in grant", async () => {
    const pendingId = fresh().id.toString();
    const userStub = env.TEST_USER.getByName("login-callback-unlinked");
    await runInDurableObject(userStub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      const callback = callbackFor(user, pendingId);
      let outcome = "ok";
      try {
        await callback.reconnectComplete(STAGE_ID);
      } catch (err) {
        outcome = (err as Error).message;
      }
      expect(outcome).toBe("Sign-in flows cannot be reconnected.");
      await callback.credentialsExpired();
      expect([...user.storage.pendingHandoffs.list()]).toEqual([]);
    });
  });

  it("does not resurrect a disconnected account when credentialsRestored races with disconnectAccount", async () => {
    const pending = fresh();
    const userStub = env.TEST_USER.getByName("login-callback-disconnect-race");
    await pending.link(userStub.id.toString(), 0);
    const pendingId = pending.id.toString();
    await runInDurableObject(userStub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      const fakeAccount = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "cf-race" } });
      user.storage.nextAccountId.put(1);
      user.storage.connectedAccounts.put({
        id: 0, account: fakeAccount,
        vendorId: "cloudflare", description: { displayName: "cf-race" },
      });
        await fakeAccount.pauseDescriptions(true);
        const callback = callbackFor(user, pendingId);
        const restoreResult = callback.credentialsRestored().then(
          () => null,
          (err: unknown) => err,
        );
        try {
          // Wait until markCredentialsRestored has entered account.describe() before disconnecting.
          while (!(await fakeAccount.calls()).includes("describe")) {
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
          await instance.disconnectAccount(0);
          expect(user.storage.connectedAccounts.get(0)).toBeUndefined();
        } finally {
          await fakeAccount.pauseDescriptions(false);
        }
        const restoreErr = await restoreResult;
        expect(restoreErr).toBeInstanceOf(Error);
        expect((restoreErr as Error).message).toMatch(/description was not updated/);
        expect(user.storage.connectedAccounts.get(0)).toBeUndefined();
    });
  });

  it("rejects credentialsRestored when describe() fails so gatekeepers retry description sync", async () => {
    const pending = fresh();
    const userStub = env.TEST_USER.getByName("login-callback-describe-fail");
    await pending.link(userStub.id.toString(), 0);
    const pendingId = pending.id.toString();
    await runInDurableObject(userStub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      const fakeAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: { name: "cf-describe-fail", failDescribe: true },
      });
      user.storage.nextAccountId.put(1);
      user.storage.connectedAccounts.put({
        id: 0, account: fakeAccount,
        vendorId: "cloudflare", description: { displayName: "cf-stale" },
        credentialsExpired: true,
      });

      const callback = callbackFor(user, pendingId);
      let caught: unknown;
      try {
        await callback.credentialsRestored();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/description was not updated/);
      // Credentials are still marked live, while description remains stale until retry succeeds.
      expect(user.storage.connectedAccounts.get(0)?.credentialsExpired).toBe(false);
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual({ displayName: "cf-stale" });
    });
  });

  it("does not overwrite a newer grant description when an older credentialsRestored describe() finishes late", async () => {
    const pending = fresh();
    const userStub = env.TEST_USER.getByName("login-callback-upgrade-race");
    await pending.link(userStub.id.toString(), 0);
    const pendingId = pending.id.toString();
    await runInDurableObject(userStub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      const fakeAccount = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "cf-upgrade-race" } });
      user.storage.nextAccountId.put(1);
      user.storage.connectedAccounts.put({
        id: 0, account: fakeAccount,
        vendorId: "cloudflare", description: { displayName: "cf-initial" },
      });
      await fakeAccount.enqueueDescription({
        displayName: "cf-stale-pre-upgrade",
        grantedResourcePatterns: ["https://dash.cloudflare.com/:accountId/billing"],
      }, true);
      await fakeAccount.enqueueDescription({
        displayName: "cf-upgraded",
        grantedResourcePatterns: [
          "https://dash.cloudflare.com/:accountId/billing",
          "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
        ],
      }, false);

      const callback = callbackFor(user, pendingId);
      const staleSyncResult = callback.credentialsRestored().then(
        () => null,
        (err: unknown) => err,
      );
      try {
        while (!(await fakeAccount.calls()).includes("describe")) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await callback.credentialsRestored();
        expect(user.storage.connectedAccounts.get(0)?.description).toEqual({
          displayName: "cf-upgraded",
          grantedResourcePatterns: [
            "https://dash.cloudflare.com/:accountId/billing",
            "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
          ],
        });
      } finally {
        await fakeAccount.releasePausedDescriptions();
      }
      const staleSyncErr = await staleSyncResult;
      expect(staleSyncErr).toBeInstanceOf(Error);
      expect((staleSyncErr as Error).message).toMatch(/description was not updated/);
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual({
        displayName: "cf-upgraded",
        grantedResourcePatterns: [
          "https://dash.cloudflare.com/:accountId/billing",
          "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
        ],
      });
    });
  });

  it("refreshDescription does not clear credentialsExpired when racing with expiry (1398-P14-1)", async () => {
    const pending = fresh();
    const userStub = env.TEST_USER.getByName("login-callback-refresh-expiry-race");
    await pending.link(userStub.id.toString(), 0);
    const pendingId = pending.id.toString();
    await runInDurableObject(userStub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      const fakeAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: { name: "cf-refresh-expiry" },
      });
      user.storage.nextAccountId.put(1);
      user.storage.connectedAccounts.put({
        id: 0, account: fakeAccount,
        vendorId: "cloudflare", description: { displayName: "cf-before" },
        credentialsExpired: true,
      });

      // 1. Calling refreshDescription on an already-expired account updates description
      //    while keeping credentialsExpired = true.
      const callback = callbackFor(user, pendingId);
      await callback.refreshDescription?.();
      expect(user.storage.connectedAccounts.get(0)?.credentialsExpired).toBe(true);
        expect(user.storage.connectedAccounts.get(0)?.description).toMatchObject({
          displayName: "cf-refresh-expiry",
        });

      // 2. If credentials expire while refreshDescription's describe() is in flight, the stale
      //    describe() result is fenced out and credentialsExpired remains true.
      user.storage.connectedAccounts.put({
        id: 0, account: fakeAccount,
        vendorId: "cloudflare", description: { displayName: "cf-live-before-expiry" },
        credentialsExpired: false,
      });
      await fakeAccount.enqueueDescription({ displayName: "cf-stale-pre-expiry" }, true);
      const refreshResult = (callback.refreshDescription?.() ?? Promise.resolve()).then(
        () => null,
        (err: unknown) => err,
      );
      try {
        while ((await fakeAccount.calls()).filter((c) => c === "describe").length < 2) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        await callback.credentialsExpired();
        expect(user.storage.connectedAccounts.get(0)?.credentialsExpired).toBe(true);
      } finally {
        await fakeAccount.releasePausedDescriptions();
      }
      const refreshErr = await refreshResult;
      expect(refreshErr).toBeInstanceOf(Error);
      expect((refreshErr as Error).message).toMatch(/description was not updated/);
      expect(user.storage.connectedAccounts.get(0)?.credentialsExpired).toBe(true);
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual({
        displayName: "cf-live-before-expiry",
      });
    });
  });

  it("fences description refreshes and retries ensureAccountResources when sign-in replaces an account (#1398-P13-1)", async () => {
    const userStub = env.TEST_USER.getByName("login-replace-ensure-race");
    await runInDurableObject(userStub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      const oldDesc = {
        displayName: "cf-old-workers",
        uniqueName: "cf-user-replace",
        grantedResourcePatterns: [
          "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
        ],
      };
      const replacementDesc = {
        displayName: "cf-new-billing-only",
        uniqueName: "cf-user-replace",
        grantedResourcePatterns: ["https://dash.cloudflare.com/:accountId/billing"],
      };
      const oldAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-old-describe-race",
          alreadyCoversResources: true,
          description: oldDesc,
        },
      });
      const replacementAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-new-describe-race",
          alreadyCoversResources: false,
          description: replacementDesc,
        },
      });
      user.storage.nextAccountId.put(1);
      user.storage.connectedAccounts.put({
        id: 0,
        account: oldAccount,
        vendorId: "cloudflare",
        description: {
          displayName: "cf-old-workers",
          uniqueName: "cf-user-replace",
          grantedResourcePatterns: [],
        },
      });

      // Case 1: Sign-in replaces the account while ensureAccountResources's stale describe() is in flight.
      await oldAccount.pauseDescriptions(true);
      const ensurePromise = user.ensureAccountResources(0, ["workers"]);
      while (!(await oldAccount.calls()).includes("describe")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const replacedId = await user.linkConnectedAccountFromLogin(replacementAccount, "cloudflare");
      expect(replacedId).toBe(0);
      await oldAccount.pauseDescriptions(false);
      const flow = await ensurePromise;
      expect(flow?.url).toBe("https://gk.example/expand/cf-new-describe-race");
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual(replacementDesc);

      // Case 2: Sign-in replaces the account while ensureResources() itself is in flight.
      const oldAccount2 = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-old-ensure-race",
          alreadyCoversResources: true,
          description: oldDesc,
        },
      });
      const replacementAccount2 = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-new-ensure-race",
          alreadyCoversResources: false,
          description: replacementDesc,
        },
      });
      user.storage.connectedAccounts.put({
        id: 0,
        account: oldAccount2,
        vendorId: "cloudflare",
        description: oldDesc,
      });
      await oldAccount2.pauseEnsureResources(true);
      const ensurePromise2 = user.ensureAccountResources(0, ["workers"]);
      while (!(await oldAccount2.calls()).includes("ensureResources(workers)")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await user.linkConnectedAccountFromLogin(replacementAccount2, "cloudflare");
      await oldAccount2.pauseEnsureResources(false);
      const flow2 = await ensurePromise2;
      expect(flow2?.url).toBe("https://gk.example/expand/cf-new-ensure-race");
      expect(await oldAccount2.calls()).not.toContain("describe");
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual(replacementDesc);

      // Case 3 (1398-P15-1): Sign-in replaces the account while the old account's describe() is in
      // flight and then throws (e.g. because the old grant was revoked). ensureAccountResources must
      // still detect the replacement and recheck the replacement grant instead of returning null.
      const oldAccount3 = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-old-describe-fail-race",
          alreadyCoversResources: true,
          failDescribe: true,
          description: oldDesc,
        },
      });
      const replacementAccount3 = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-new-describe-fail-race",
          alreadyCoversResources: false,
          description: replacementDesc,
        },
      });
      user.storage.connectedAccounts.put({
        id: 0,
        account: oldAccount3,
        vendorId: "cloudflare",
        description: oldDesc,
      });
      await oldAccount3.pauseDescriptions(true);
      const ensurePromise3 = user.ensureAccountResources(0, ["workers"]);
      while (!(await oldAccount3.calls()).includes("describe")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await user.linkConnectedAccountFromLogin(replacementAccount3, "cloudflare");
      await oldAccount3.pauseDescriptions(false);
      const flow3 = await ensurePromise3;
      expect(flow3?.url).toBe("https://gk.example/expand/cf-new-describe-fail-race");
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual(replacementDesc);

      // Case 4 (1398-P15-1): A concurrent refreshAccountDescription on the same account does not
      // look like an account replacement; ensureAccountResources finishes without spurious retry
      // while still fencing the stale describe() result so the newer description wins.
      const fresherDesc = {
        displayName: "cf-fresher-desc",
        uniqueName: "cf-user-replace",
        grantedResourcePatterns: [
          "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
        ],
      };
      const sameAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-same-account-concurrent-refresh",
          alreadyCoversResources: true,
          description: oldDesc,
        },
      });
      await sameAccount.enqueueDescription(oldDesc, true);
      await sameAccount.enqueueDescription(fresherDesc);
      user.storage.connectedAccounts.put({
        id: 0,
        account: sameAccount,
        vendorId: "cloudflare",
        description: {
          displayName: "cf-initial",
          uniqueName: "cf-user-replace",
          grantedResourcePatterns: [],
        },
      });
      const ensurePromise4 = user.ensureAccountResources(0, ["workers"]);
      while (!(await sameAccount.calls()).includes("describe")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(await user.refreshAccountDescription(0)).toBe(true);
      await sameAccount.releasePausedDescriptions();
      const flow4 = await ensurePromise4;
      expect(flow4).toBeNull();
      expect((await sameAccount.calls()).filter((c) => c === "ensureResources(workers)")).toHaveLength(1);
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual(fresherDesc);

      // Case 5 (1398-P17-1): A newer overlapping same-grant refresh that fails must not discard
      // an earlier in-flight reconnect/description refresh that succeeds.
      const restoredDesc = {
        displayName: "cf-restored-after-fail",
        uniqueName: "cf-user-replace",
        grantedResourcePatterns: ["https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName"],
      };
      const overlapAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: { name: "cf-same-account-fail-overlap", alreadyCoversResources: true, description: oldDesc },
      });
      await overlapAccount.enqueueDescription(restoredDesc, true);
      await overlapAccount.enqueueDescriptionFailure("transient provider 503", false);
      user.storage.connectedAccounts.put({
        id: 0,
        account: overlapAccount,
        vendorId: "cloudflare",
        description: { id: "cf-initial", displayName: "cf-initial", uniqueName: "cf-user-replace", grantedResourcePatterns: [] },
        credentialsExpired: true,
      });

      const restorePromise = user.markCredentialsRestored(0);
      while (!(await overlapAccount.calls()).includes("describe")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      // Second same-grant refresh starts while the first is in flight, and fails.
      expect(await user.refreshAccountDescription(0)).toBe(false);
      await overlapAccount.releasePausedDescriptions();
      expect(await restorePromise).toBe(true);
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual(restoredDesc);

      // Case 6 (1398-P17-1): markCredentialsExpired fences an in-flight describe() separately from
      // committed same-grant refreshes so stale pre-expiry metadata cannot overwrite after expiry.
      const preExpiryDesc = {
        displayName: "cf-pre-expiry",
        uniqueName: "cf-user-replace",
        grantedResourcePatterns: ["https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName"],
      };
      const expiryAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: { name: "cf-expiry-fence", alreadyCoversResources: true, description: preExpiryDesc },
      });
      await expiryAccount.enqueueDescription(preExpiryDesc, true);
      const beforeExpiryDesc = {
        displayName: "cf-before-expiry",
        uniqueName: "cf-user-replace",
        grantedResourcePatterns: [],
      };
      user.storage.connectedAccounts.put({
        id: 0,
        account: expiryAccount,
        vendorId: "cloudflare",
        description: beforeExpiryDesc,
        credentialsExpired: false,
      });

      const refreshBeforeExpiry = user.refreshAccountDescription(0);
      while (!(await expiryAccount.calls()).includes("describe")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      await user.markCredentialsExpired(0);
      await expiryAccount.releasePausedDescriptions();
      expect(await refreshBeforeExpiry).toBe(false);
      expect(user.storage.connectedAccounts.get(0)?.credentialsExpired).toBe(true);
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual(beforeExpiryDesc);

      // Case 7 (1398-P18-2): refreshAccountDescription preserves previously stored displayName
      // and uniqueName when a refreshed description omits identity fields (e.g. transient /user 503).
      const partialDescAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-partial-desc",
          alreadyCoversResources: true,
          description: {
            displayName: undefined,
            uniqueName: undefined,
            grantedResourceUrlPatterns: ["https://dash.cloudflare.com/:accountId/workers-and-pages/observability"],
            grantedResourceTypeIds: ["account-observability"],
          },
        },
      });
      user.storage.connectedAccounts.put({
        id: 0,
        account: partialDescAccount,
        vendorId: "cloudflare",
        description: {
          displayName: "Legacy User",
          uniqueName: "legacy@example.com",
          grantedResourceUrlPatterns: [
            "https://dash.cloudflare.com/:accountId/workers-and-pages/observability",
            "https://dash.cloudflare.com/:accountId/workers/services/view/:workerName/production/observability",
          ],
        },
        credentialsExpired: false,
      });
      expect(await user.refreshAccountDescription(0)).toBe(true);
      expect(user.storage.connectedAccounts.get(0)?.description).toEqual({
        displayName: "Legacy User",
        uniqueName: "legacy@example.com",
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/:accountId/workers-and-pages/observability"],
        grantedResourceTypeIds: ["account-observability"],
      });

      // Case 8 (1398-P19-1): markCredentialsRestored() commits a reconnect that may switch to a
      // different account omitting uniqueName (e.g. Confluence with no email); must NOT carry
      // over the previous account's email, even if the first post-reconnect describe() fails.
      const reconnectedAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "confluence-no-email",
          alreadyCoversResources: true,
          description: {
            displayName: "New Confluence Site",
            uniqueName: undefined,
            grantedResourceUrlPatterns: ["https://new.atlassian.net/wiki"],
            grantedResourceTypeIds: ["confluence"],
          },
        },
      });
      user.storage.connectedAccounts.put({
        id: 1,
        account: reconnectedAccount,
        vendorId: "confluence",
        description: {
          displayName: "Old Confluence Site",
          uniqueName: "old-user@example.com",
          grantedResourceUrlPatterns: ["https://old.atlassian.net/wiki"],
          grantedResourceTypeIds: ["confluence"],
        },
        credentialsExpired: true,
      });
      expect(await user.markCredentialsRestored(1)).toBe(true);
      expect(user.storage.connectedAccounts.get(1)?.description).toEqual({
        displayName: "New Confluence Site",
        uniqueName: undefined,
        grantedResourceUrlPatterns: ["https://new.atlassian.net/wiki"],
        grantedResourceTypeIds: ["confluence"],
      });

      const retryNoEmailAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "confluence-retry-no-email",
          alreadyCoversResources: true,
          description: {
            displayName: "Recovered Site",
            uniqueName: undefined,
            grantedResourceUrlPatterns: ["https://recovered.atlassian.net/wiki"],
            grantedResourceTypeIds: ["confluence"],
          },
        },
      });
      await retryNoEmailAccount.enqueueDescriptionFailure("transient upstream outage", false);
      await retryNoEmailAccount.enqueueDescription(
        {
          displayName: "Recovered Site",
          uniqueName: undefined,
          grantedResourceUrlPatterns: ["https://recovered.atlassian.net/wiki"],
          grantedResourceTypeIds: ["confluence"],
        },
        false,
      );
      user.storage.connectedAccounts.put({
        id: 2,
        account: retryNoEmailAccount,
        vendorId: "confluence",
        description: {
          displayName: "Previous Site",
          uniqueName: "previous-user@example.com",
          grantedResourceUrlPatterns: ["https://previous.atlassian.net/wiki"],
          grantedResourceTypeIds: ["confluence"],
        },
        credentialsExpired: true,
      });
      expect(await user.markCredentialsRestored(2)).toBe(false);
      expect(user.storage.connectedAccounts.get(2)?.reconnectIdentityPending).toBe(true);
      expect(await user.refreshAccountDescription(2)).toBe(true);
      expect(user.storage.connectedAccounts.get(2)?.reconnectIdentityPending).toBeUndefined();
      expect(user.storage.connectedAccounts.get(2)?.description).toEqual({
        displayName: "Recovered Site",
        uniqueName: undefined,
        grantedResourceUrlPatterns: ["https://recovered.atlassian.net/wiki"],
        grantedResourceTypeIds: ["confluence"],
      });

      // Case 9 (1398-P20-1): Persisted reconnectIdentityPending survives DO hibernation/restart
      // (a stored record with reconnectIdentityPending: true and no in-memory state still clears
      // stale identity fields when the subsequent refresh succeeds).
      const postRestartNoEmailAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "confluence-post-restart-no-email",
          alreadyCoversResources: true,
          description: {
            displayName: "Post-Restart Site",
            uniqueName: undefined,
            grantedResourceUrlPatterns: ["https://post-restart.atlassian.net/wiki"],
            grantedResourceTypeIds: ["confluence"],
          },
        },
      });
      user.storage.connectedAccounts.put({
        id: 3,
        account: postRestartNoEmailAccount,
        vendorId: "confluence",
        description: {
          displayName: "Old Pre-Restart Site",
          uniqueName: "old-pre-restart@example.com",
          grantedResourceUrlPatterns: ["https://previous.atlassian.net/wiki"],
          grantedResourceTypeIds: ["confluence"],
        },
        credentialsExpired: false,
        reconnectIdentityPending: true,
      });
      expect(await user.refreshAccountDescription(3)).toBe(true);
      expect(user.storage.connectedAccounts.get(3)?.reconnectIdentityPending).toBeUndefined();
      expect(user.storage.connectedAccounts.get(3)?.description).toEqual({
        displayName: "Post-Restart Site",
        uniqueName: undefined,
        grantedResourceUrlPatterns: ["https://post-restart.atlassian.net/wiki"],
        grantedResourceTypeIds: ["confluence"],
      });

      // Case 10 (1398-P21-1): A failed storage.connectedAccounts.put() on a newer refresh must
      // not advance #accountDescriptionRev and suppress an earlier in-flight refresh.
      const earlierDesc = {
        displayName: "Earlier Persisted Refresh",
        uniqueName: "earlier@example.com",
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName"],
        grantedResourceTypeIds: ["workers-observability"],
      };
      const failingWriteDesc = {
        displayName: "Newer Failed Put Refresh",
        uniqueName: "newer-failed@example.com",
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/:accountId/billing"],
        grantedResourceTypeIds: ["billing"],
      };
      const putFailAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: "cf-put-fail-race",
          alreadyCoversResources: true,
          description: earlierDesc,
        },
      });
      await putFailAccount.enqueueDescription(earlierDesc, true);
      await putFailAccount.enqueueDescription(failingWriteDesc, false);
      user.storage.connectedAccounts.put({
        id: 4,
        account: putFailAccount,
        vendorId: "cloudflare",
        description: {
          displayName: "Initial",
          uniqueName: "initial@example.com",
          grantedResourceUrlPatterns: [],
          grantedResourceTypeIds: [],
        },
        credentialsExpired: false,
      });
      const earlierRefresh = user.refreshAccountDescription(4);
      while (!(await putFailAccount.calls()).includes("describe")) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const origPut = user.storage.connectedAccounts.put.bind(user.storage.connectedAccounts);
      let failNextPut = true;
      user.storage.connectedAccounts.put = ((record: Parameters<typeof origPut>[0]) => {
        if (record.id === 4 && failNextPut) {
          failNextPut = false;
          throw new Error("Simulated storage write failure");
        }
        return origPut(record);
      }) as typeof origPut;
      try {
        expect(await user.refreshAccountDescription(4)).toBe(false);
        await putFailAccount.releasePausedDescriptions();
        expect(await earlierRefresh).toBe(true);
        expect(user.storage.connectedAccounts.get(4)?.description).toEqual(earlierDesc);
      } finally {
        user.storage.connectedAccounts.put = origPut;
      }
    });
  });

  it("connectFailed fails an unlinked PendingLogin promptly and ignores already-linked logins (1398-P18-3)", async () => {
    const stub = fresh();
    await stub.begin();
    const callback = env.TEST_USER.getByName("connect-failed-user");
    const reason = "Could not verify which Cloudflare user authorized this connection. Please try again.";
    await runInDurableObject(callback, async (user) => {
      const loginCb = user.ctx.exports.TestLoginCallback({
        props: { pendingId: stub.id.toString(), vendorId: "cloudflare" },
      });
      await loginCb.connectFailed(reason);
    });
    expect(await receive(stub)).toBe(`error:${reason}`);

    // Once linked, a stray connectFailed must not overwrite the pending login state.
    const linkedStub = fresh();
    await linkedStub.begin();
    await linkedStub.link(callback.id.toString(), 0);
    await runInDurableObject(callback, async (user) => {
      const loginCb = user.ctx.exports.TestLoginCallback({
        props: { pendingId: linkedStub.id.toString(), vendorId: "cloudflare" },
      });
      await loginCb.connectFailed("stale failure");
    });
    expect(await receive(linkedStub)).toBe("null");
  });
});
