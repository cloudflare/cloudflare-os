// The refresh path of `UserAccount.getAccessToken`: only a refresh the provider refuses outright
// expires the account, concurrent reads redeem a rotating refresh token once, and a reconnect that
// lands mid-refresh is neither overwritten by the refresh it overtook nor made to wait for it.
//
// Each test runs inside the account's own context: a promise the test resolves would otherwise hand
// the account's continuation to the test's context, which may not touch the account's I/O.

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WORKER_OBSERVABILITY_RESOURCE,
  workerObservabilityUrl,
} from "../../src/resources.js";
import {
  callbackHooks,
  connectFailures,
  descriptionRefreshNotices,
  expiryNotices,
  flushUserWaitUntils,
  restoredNotices,
  type TestExports,
  type UserAccount,
} from "../worker.js";
type StoredAccessToken = { token: string; expires: number };

afterEach(() => vi.unstubAllGlobals());

let accounts = 0;

/** Runs `test` in a connected account holding `refresh-1`, whose cached `access-1` expires at `expires`. */
function inAccount<R>(expires: number,
  test: (account: UserAccount, state: DurableObjectState) => Promise<R>): Promise<R> {
  return runInDurableObject(env.USER_ACCOUNT.getByName(`account-${accounts++}`), (account, state) => {
    state.storage.kv.put("refreshToken", "refresh-1");
    state.storage.kv.put<StoredAccessToken>("accessToken", { token: "access-1", expires });
    return test(account, state);
  });
}

/**
 * Stubs the token endpoint, answering with `respond(refreshToken)`; each response waits for
 * `release`, if one is given.
 */
function tokenEndpoint(respond: (refreshToken: string | null) => Response | Promise<Response>,
  release?: Promise<void>) {
  const reached = Promise.withResolvers<void>();
  const fetch = vi.fn(async (_input: string, init: RequestInit) => {
    reached.resolve();
    await release;
    return respond((init.body as URLSearchParams).get("refresh_token"));
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, reached: reached.promise };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("Expected a rejection.");
}

describe("UserAccount.getAccessToken", () => {
  it("serves the unexpired cached token through a transient refresh failure", async () => {
    const { fetch } = tokenEndpoint(() => new Response("unavailable", { status: 503 }));

    // Inside the refresh skew, so each read refreshes, but the cached token still works.
    await inAccount(Date.now() + 30_000, async account => {
      expect(await account.getAccessToken()).toBe("access-1");
      // Not expired: the next read tries again rather than giving up on the grant.
      expect(await account.getAccessToken()).toBe("access-1");
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("surfaces a transient failure once the cached token has expired", async () => {
    tokenEndpoint(() => new Response("unavailable", { status: 503 }));

    const error = await inAccount(Date.now() - 1000, account => rejection(account.getAccessToken()));

    expect(error).toMatchObject({ name: "OAuthResponseError", httpStatus: 503 });
  });

  it("notifies expiry only when the provider refuses the refresh", async () => {
    const responses = [
      () => new Response("unavailable", { status: 503 }),
      () => Response.json({ error: "invalid_grant" }, { status: 400 }),
    ];
    tokenEndpoint(() => responses.shift()!());

    await inAccount(Date.now() - 1000, async (account, { storage, exports }) => {
      const callback = (label: string) =>
        (exports as unknown as TestExports).TestConnectCallback({ props: { label } });
      storage.kv.put("callback", callback("failed"));
      await rejection(account.getAccessToken());
      storage.kv.put("callback", callback("refused"));
      expect(await account.getAccessToken()).toBeNull();
    });

    // Notices are unawaited, so one sent for the failure would arrive before the refusal's.
    await vi.waitFor(() => expect(expiryNotices).toContain("refused"));
    expect(expiryNotices).toEqual(["refused"]);
  });


  it.each([
    ["a new refresh token", "refresh-new"],
    ["the refresh token it overtook", "refresh-1"],
  ])("keeps a reconnect with %s that lands while a refresh is in flight", async (_, refreshToken) => {
    const release = Promise.withResolvers<void>();
    const { reached } = tokenEndpoint(() => Response.json({
      access_token: "access-stale", refresh_token: "refresh-stale", expires_in: 3600, scope: "account:read",
    }), release.promise);
    const grant = {
      refreshToken,
      accessToken: { token: "access-new", expires: Date.now() + 3_600_000 },
      grantedScopes: ["user:read", "offline_access"],
      identity: { id: "cf-user-test", email: "test@example.com", verified: true },
    };

    await inAccount(Date.now() - 1000, async (account, { storage }) => {
      const read = account.getAccessToken();
      await reached;
      await account.commitReconnect(stageCredentials(storage.kv, grant, Date.now()));
      release.resolve();

      expect(await read).toBe("access-new");
      expect(storage.kv.get("refreshToken")).toBe(refreshToken);
      expect(storage.kv.get("accessToken")).toEqual(grant.accessToken);
      expect(storage.kv.get("grantedScopes")).toEqual(grant.grantedScopes);
    });
  });


  it("forces refresh when staleToken matches the unexpired cached token and never falls back to it on 503", async () => {
    const responses = [
      () => new Response("unavailable", { status: 503 }),
      () => Response.json({
        access_token: "access-refreshed",
        refresh_token: "refresh-2",
        expires_in: 3600,
      }),
    ];
    const { fetch } = tokenEndpoint(() => responses.shift()!());

    await inAccount(Date.now() + 3_600_000, async (account, { storage }) => {
      // Even though access-1 is far from expiry, forceRefresh with matching staleToken hits the token endpoint
      // and surfaces a 503 rather than falling back to the rejected access-1 token.
      const err = await rejection(account.getAccessToken({ forceRefresh: true, staleToken: "access-1" }));
      expect(err).toMatchObject({ name: "OAuthResponseError", httpStatus: 503 });

      // Next forced refresh succeeds and stores the new token.
      expect(await account.getAccessToken({ forceRefresh: true, staleToken: "access-1" })).toBe("access-refreshed");
      expect(storage.kv.get("refreshToken")).toBe("refresh-2");

      // A stale caller carrying the old token gets the already-refreshed token without another network call.
      expect(await account.getAccessToken({ forceRefresh: true, staleToken: "access-1" })).toBe("access-refreshed");
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("invalidates cached telemetry access immediately when refresh ends in invalid_grant", async () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.includes("/oauth2/token")) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({ success: true, result: [] });
    }));

    await inAccount(Date.now() + 3_600_000, async (account, { storage }) => {
      storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]);
      expect(await account.checkTelemetryAccess([accountId])).toEqual([true]);

      // A forced refresh hits invalid_grant -> grant dies and telemetry cache is cleared.
      expect(await account.getAccessToken({ forceRefresh: true, staleToken: "access-1" })).toBeNull();
      expect(await account.checkTelemetryAccess([accountId])).toEqual([false]);
    });
  });


  it("returns the replacement grant's token and drains in-flight credentialsExpired() before reconnect completes", async () => {
    const label = "reconnect-during-expiry-notify";
    let workshopExpired = false;
    let commitResolved = false;
    const notifyEntered = Promise.withResolvers<void>();
    const releaseNotify = Promise.withResolvers<void>();
    callbackHooks.set(label, {
      onCredentialsExpired: async () => {
        notifyEntered.resolve();
        await releaseNotify.promise;
        workshopExpired = true;
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    ));

    try {
      await inAccount(Date.now() - 1000, async (account, { storage, exports }) => {
        const callback = (exports as unknown as TestExports).TestConnectCallback({ props: { label } });
        storage.kv.put("callback", callback);

        const read = account.getAccessToken();
        await notifyEntered.promise;
        // Simulate Workshop's completeConnectHandoff: commitReconnect() followed by markCredentialsRestored().
        const handoff = (async () => {
          await account.commitReconnect(stageCredentials(storage.kv, {
            refreshToken: "refresh-reconnected",
            accessToken: { token: "access-reconnected", expires: Date.now() + 3_600_000 },
            grantedScopes: ["offline_access"],
            identity: { id: "cf-user-test", email: "test@example.com", verified: true },
          }, Date.now()));
          commitResolved = true;
          workshopExpired = false;
        })();
        await Promise.resolve();
        await Promise.resolve();
        expect(commitResolved).toBe(false);

        releaseNotify.resolve();
        await handoff;

        expect(await read).toBe("access-reconnected");
        expect(workshopExpired).toBe(false);
        expect(storage.kv.get("credentialsExpiryPending")).toBeUndefined();
      });
    } finally {
      callbackHooks.delete(label);
    }
  });

  it("reports stageId when a newly committed grant expires during reconnect drain instead of suppressing expiry", async () => {
    const label = "new-grant-expires-during-drain";
    const observedStages: Array<string | undefined> = [];
    const oldNotifyEntered = Promise.withResolvers<void>();
    const releaseOldNotify = Promise.withResolvers<void>();
    const newNotifyEntered = Promise.withResolvers<void>();
    callbackHooks.set(label, {
      onCredentialsExpired: async (stageId) => {
        observedStages.push(stageId);
        if (stageId === undefined) {
          oldNotifyEntered.resolve();
          await releaseOldNotify.promise;
        } else {
          newNotifyEntered.resolve();
        }
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    ));

    try {
      await inAccount(Date.now() - 1000, async (account, { storage, exports }) => {
        const callback = (exports as unknown as TestExports).TestConnectCallback({ props: { label } });
        storage.kv.put("callback", callback);

        // 1. Old grant starts failing refresh and blocks inside its credentialsExpired() callback.
        const oldRead = account.getAccessToken();
        await oldNotifyEntered.promise;

        // 2. Reconnect stages a new grant whose access token is already expired, and begins
        //    commitReconnect(newStageId), which installs the new grant and waits for old expiry to drain.
        const newStageId = stageCredentials(storage.kv, {
          refreshToken: "refresh-revoked-immediately",
          accessToken: { token: "access-expired-new", expires: Date.now() - 1000 },
          grantedScopes: ["offline_access"],
          identity: { id: "cf-user-test", email: "test@example.com", verified: true },
        }, Date.now());
        const committing = account.commitReconnect(newStageId);

        // 3. While commitReconnect is draining the old expiry notification, a concurrent read on
        //    the newly installed grant hits invalid_grant. It MUST emit credentialsExpired(newStageId)
        //    rather than being suppressed during drain.
        const newRead = account.getAccessToken();
        await newNotifyEntered.promise;

        releaseOldNotify.resolve();
        await committing;

        expect(await oldRead).toBeNull();
        expect(await newRead).toBeNull();
        expect(observedStages).toEqual([undefined, newStageId]);
      });
    } finally {
      callbackHooks.delete(label);
    }
  });






  it("pins Cloudflare user identity on initial connect and rejects cross-user reconnects", async () => {
    let nextIdentity = { id: "cf-user-owner", email: "owner@example.com", verified: true };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/client/v4/user")) {
        return Response.json({ success: true, errors: [], messages: [], result: nextIdentity });
      }
      return Response.json({
        access_token: `access-${nextIdentity.id}`,
        refresh_token: `refresh-${nextIdentity.id}`,
        expires_in: 3600,
        scope: "offline_access user-details.read",
      });
    }));

    const label = "identity-pin-test";
    await runInDurableObject(env.USER_ACCOUNT.getByName("identity-pin-account"), async (account, { storage, exports }) => {
      Object.defineProperty(exports, "GatekeeperUserImpl", { value: Reflect.get(exports, "TestUser") });
      const callback = (exports as unknown as TestExports).TestConnectCallback({ props: { label } });
      await account.setCallback(callback, "init-initial-pin", ["offline_access", "user-details.read"]);
      const begun1 = await account.beginOAuthFlow("init-initial-pin");
      expect(begun1).not.toBeNull();
      const handoff1 = await account.acceptAuthCode("code-owner", begun1!.oauthNonce);
      expect(handoff1).not.toBeNull();
      expect(await account.getAuthorityId()).toBe("cf-user:cf-user-owner");

      // Now attempt a reconnect where Cloudflare authorizes a different user account.
      nextIdentity = { id: "cf-user-intruder", email: "intruder@example.com", verified: true };
      await account.prepareReconnect("init-intruder-reconnect", ["offline_access", "user-details.read"]);
      const begun2 = await account.beginOAuthFlow("init-intruder-reconnect");
      expect(begun2).not.toBeNull();
      const mismatch = await rejection(account.acceptAuthCode("code-intruder", begun2!.oauthNonce));
      expect(String(mismatch)).toMatch(/pinned to a different Cloudflare account/);
      expect(String(mismatch)).not.toContain("owner@example.com");
      expect(String(mismatch)).not.toContain("cf-user-owner");
      expect(String(mismatch)).not.toContain("intruder@example.com");
      expect(String(mismatch)).not.toContain("cf-user-intruder");
      // Pinned identity and original refresh token must remain untouched.
      expect(await account.getAuthorityId()).toBe("cf-user:cf-user-owner");
      expect(storage.kv.get("refreshToken")).toBe("refresh-cf-user-owner");
    });
  });

  it("keeps the pinned Cloudflare identity out of the public /oauth callback error page", async () => {
    let nextIdentity = { id: "cf-user-owner", email: "owner@example.com", verified: true };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/client/v4/user")) {
        return Response.json({ success: true, errors: [], messages: [], result: nextIdentity });
      }
      return Response.json({
        access_token: `access-${nextIdentity.id}`,
        refresh_token: `refresh-${nextIdentity.id}`,
        expires_in: 3600,
        scope: "offline_access user-details.read",
      });
    }));

    const accountStub = env.USER_ACCOUNT.getByName("identity-pin-public-oauth");
    const userObjectId = accountStub.id.toString();
    let reconnectNonce = "";

    await runInDurableObject(accountStub, async (account, { exports }) => {
      Object.defineProperty(exports, "GatekeeperUserImpl", { value: Reflect.get(exports, "TestUser") });
      const callback = (exports as unknown as TestExports).TestConnectCallback({ props: { label: "public-oauth-pin" } });
      await account.setCallback(callback, "init-public-pin", ["offline_access", "user-details.read"]);
      const begun1 = await account.beginOAuthFlow("init-public-pin");
      expect(begun1).not.toBeNull();
      expect(await account.acceptAuthCode("code-owner", begun1!.oauthNonce)).not.toBeNull();

      nextIdentity = { id: "cf-user-intruder", email: "intruder@example.com", verified: true };
      await account.prepareReconnect("init-public-reconnect", ["offline_access", "user-details.read"]);
      const begun2 = await account.beginOAuthFlow("init-public-reconnect");
      expect(begun2).not.toBeNull();
      reconnectNonce = begun2!.oauthNonce;
    });

    const state = `${userObjectId}:${reconnectNonce}`;
    const response = await SELF.fetch(
      `https://gatekeeper.test/gatekeeper/cloudflare/oauth?code=code-intruder&state=${encodeURIComponent(state)}`,
    );
    expect(response.status).toBe(409);
    const html = await response.text();
    expect(html).toContain("different Cloudflare account");
    expect(html).not.toContain("owner@example.com");
    expect(html).not.toContain("cf-user-owner");
    expect(html).not.toContain("intruder@example.com");
    expect(html).not.toContain("cf-user-intruder");
  });


  it("fails closed on legacy 403 code 10000 when the stored grant includes user-details.read (1398-P5-1)", async () => {
    let legacyUserProbes = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/client/v4/user")) {
        const auth = input instanceof Request
          ? input.headers.get("Authorization")
          : new Headers(init?.headers).get("Authorization");
        if (auth === "Bearer access-1") {
          legacyUserProbes++;
          return Response.json(
            { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
            { status: 403 },
          );
        }
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { id: "cf-user-intruder", email: "intruder@example.com", verified: true },
        });
      }
      return Response.json({
        access_token: "access-intruder",
        refresh_token: "refresh-intruder",
        expires_in: 3600,
        scope: "offline_access user-details.read",
      });
    }));

    // Both an explicit grant containing user-details.read and a pre-resource-grants account
    // (absent grantedScopes, implying BILLING_SCOPES) must fail closed on 403 code 10000.
    for (const storedScopes of [["offline_access", "user-details.read"], undefined] as const) {
      legacyUserProbes = 0;
      await inAccount(Date.now() + 3_600_000, async (account, { storage, exports }) => {
        if (storedScopes !== undefined) {
          storage.kv.put("grantedScopes", [...storedScopes]);
        }
        const callback = (exports as unknown as TestExports).TestConnectCallback({ props: { label: "legacy-403-fail-closed" } });
        storage.kv.put("callback", callback);

        await account.prepareReconnect("init-legacy-403-fc", ["offline_access", "user-details.read"]);
        const begun = await account.beginOAuthFlow("init-legacy-403-fc");
        expect(begun).not.toBeNull();

        await expect(account.acceptAuthCode("code-intruder", begun!.oauthNonce))
          .rejects.toThrow(/Could not verify the existing Cloudflare connection identity/);
        expect(legacyUserProbes).toBe(1);
        expect(storage.kv.get("identity")).toBeUndefined();
        expect(storage.kv.get("refreshToken")).toBe("refresh-1");
      });
    }
  });

  it("falls through legacy identity backfill only when definitively revoked on 401 or when stored grant lacks identity scope (1398-P5-1)", async () => {
    for (const scenario of [
      { status: 401 as const, storedScopes: undefined },
      { status: 403 as const, storedScopes: ["offline_access", "aig.read"] },
    ]) {
      let legacyUserProbes = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/client/v4/user")) {
          const auth = input instanceof Request
            ? input.headers.get("Authorization")
            : new Headers(init?.headers).get("Authorization");
          if (auth === "Bearer access-1") {
            legacyUserProbes++;
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
              { status: scenario.status },
            );
          }
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { id: "cf-user-owner", email: "owner@example.com", verified: true },
          });
        }
        const body = init?.body ? String(init.body) : "";
        if (body.includes("grant_type=refresh_token")) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: "access-reconnected",
          refresh_token: "refresh-reconnected",
          expires_in: 3600,
          scope: "offline_access user-details.read",
        });
      }));

      await inAccount(Date.now() + 3_600_000, async (account, { storage, exports }) => {
        if (scenario.storedScopes !== undefined) {
          storage.kv.put("grantedScopes", [...scenario.storedScopes]);
        }
        const callback = (exports as unknown as TestExports).TestConnectCallback({ props: { label: `legacy-${scenario.status}` } });
        storage.kv.put("callback", callback);

        await account.prepareReconnect(`init-legacy-${scenario.status}`, ["offline_access", "user-details.read"]);
        const begun = await account.beginOAuthFlow(`init-legacy-${scenario.status}`);
        expect(begun).not.toBeNull();

        const handoff = await account.acceptAuthCode(`code-${scenario.status}`, begun!.oauthNonce);
        expect(handoff).not.toBeNull();
        const stageId = handoff!.ticket.replace(/^reconnect-/, "");
        await account.commitReconnect(stageId);

        expect(legacyUserProbes).toBe(1);
        expect(await account.getAuthorityId()).toBe("cf-user:cf-user-owner");
        expect(storage.kv.get("refreshToken")).toBe("refresh-reconnected");
      });
    }
  });


  it("fences legacy identity backfill against a concurrent reconnect committing a new grant", async () => {
    let legacyProbeStarted!: () => void;
    let releaseLegacyProbe!: () => void;
    const legacyProbeStartedP = new Promise<void>((r) => { legacyProbeStarted = r; });
    const legacyProbeReleaseP = new Promise<void>((r) => { releaseLegacyProbe = r; });

    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/client/v4/user")) {
        const auth = input instanceof Request
          ? input.headers.get("Authorization")
          : new Headers(init?.headers).get("Authorization");
        if (auth === "Bearer access-1") {
          legacyProbeStarted();
          await legacyProbeReleaseP;
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { id: "cf-user-stale-legacy", email: "stale@example.com", verified: true },
          });
        }
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { id: "cf-user-fresh", email: "fresh@example.com", verified: true },
        });
      }
      const body = init?.body ? String(init.body) : "";
      if (body.includes("code=code-flow2")) {
        return Response.json({
          access_token: "access-flow2",
          refresh_token: "refresh-flow2",
          expires_in: 3600,
          scope: "offline_access user-details.read",
        });
      }
      return Response.json({
        access_token: "access-flow1",
        refresh_token: "refresh-flow1",
        expires_in: 3600,
        scope: "offline_access user-details.read",
      });
    }));

    await inAccount(Date.now() + 3_600_000, async (account, { storage, exports }) => {
      const callback = (exports as unknown as TestExports).TestConnectCallback({ props: { label: "legacy-race" } });
      storage.kv.put("callback", callback);

      // Start Flow 1 against a legacy grant (no pinned identity yet).
      await account.prepareReconnect("init-flow1", ["offline_access", "user-details.read"]);
      const begun1 = await account.beginOAuthFlow("init-flow1");
      expect(begun1).not.toBeNull();
      const flow1P = account.acceptAuthCode("code-flow1", begun1!.oauthNonce);
      await legacyProbeStartedP;

      // While Flow 1's legacy /user probe is in flight, revoke and complete a fresh connect as cf-user-fresh.
      await account.revoke();
      storage.kv.put("callback", callback);
      await account.prepareReconnect("init-flow2", ["offline_access", "user-details.read"]);
      const begun2 = await account.beginOAuthFlow("init-flow2");
      expect(begun2).not.toBeNull();
      const handoff2 = await account.acceptAuthCode("code-flow2", begun2!.oauthNonce);
      expect(handoff2).not.toBeNull();
      await account.commitReconnect(handoff2!.ticket.replace(/^reconnect-/, ""));
      expect(await account.getAuthorityId()).toBe("cf-user:cf-user-fresh");

      // Release Flow 1's stale legacy probe: it must fail without overwriting the new pinned identity.
      releaseLegacyProbe();
      await expect(flow1P).rejects.toThrow(/credentials changed while verifying/);
      expect(await account.getAuthorityId()).toBe("cf-user:cf-user-fresh");
      expect(storage.kv.get("refreshToken")).toBe("refresh-flow2");
    });
  });

  it("rejects an identity-less staged grant on commitReconnect without overwriting live credentials (#1398.1)", async () => {
    await inAccount(Date.now() + 3_600_000, async (account, { storage }) => {
      storage.kv.put("identity", { id: "cf-user-owner", email: "owner@example.com", verified: true });

      const preUpgradeStageId = stageCredentials(
        storage.kv,
        {
          refreshToken: "refresh-pre-upgrade",
          accessToken: { token: "access-pre-upgrade", expires: Date.now() + 3_600_000 },
          grantedScopes: ["offline_access"],
        },
        Date.now(),
      );

      await expect(account.commitReconnect(preUpgradeStageId)).rejects.toThrow(
        /could not verify the Cloudflare account identity/i,
      );
      expect(storage.kv.get("refreshToken")).toBe("refresh-1");
      expect(await account.getAuthorityId()).toBe("cf-user:cf-user-owner");
    });

    await inAccount(Date.now() + 3_600_000, async (account, { storage }) => {
      const unpinnedStageId = stageCredentials(
        storage.kv,
        {
          refreshToken: "refresh-unpinned-legacy",
          accessToken: { token: "access-unpinned-legacy", expires: Date.now() + 3_600_000 },
          grantedScopes: ["offline_access"],
        },
        Date.now(),
      );

      await expect(account.commitReconnect(unpinnedStageId)).rejects.toThrow(
        /could not verify the Cloudflare account identity/i,
      );
      expect(storage.kv.get("refreshToken")).toBe("refresh-1");
    });
  });




  it("sanitizes OAuthResponseError during telemetry access refresh without leaking provider description (1398-P2-2)", async () => {
    const SECRET_DESC = "PROVIDER_OAUTH_DESC_SECRET_1398";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { error: "temporarily_unavailable", error_description: SECRET_DESC },
          { status: 503 },
        ),
      ),
    );

    await inAccount(Date.now() - 1000, async (account, { storage }) => {
      storage.kv.put("grantedScopes", ["offline_access", "workers-observability.read"]);
      let caught: unknown;
      try {
        await account.checkTelemetryAccess(["0123456789abcdef0123456789abcdef"]);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown; description?: unknown };
      expect(err.name).toBe("Error");
      expect(err.message).toBe("Could not refresh Cloudflare credentials.");
      expect(err.cause).toBeUndefined();
      expect(err.description).toBeUndefined();
      expect(JSON.stringify(Object.getOwnPropertyNames(err))).not.toContain("description");
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(SECRET_DESC);
    });
  });

  it("refreshes legacy observability-only description once and gates Worker observability binding on workers-scripts.metadata_read (1398-P9-1)", async () => {
    restoredNotices.length = 0;
    descriptionRefreshNotices.length = 0;
    const accountId = "0123456789abcdef0123456789abcdef";
    const workerUrl = workerObservabilityUrl(accountId, "billing-worker");

    await inAccount(Date.now() + 3_600_000, async (_account, state) => {
      const exports = state.exports as unknown as TestExports;
      state.storage.kv.put("grantedScopes", ["offline_access", "workers-observability.read"]);
      state.storage.kv.put(
        "callback",
        exports.TestConnectCallback({ props: { label: "legacy-worker-sync" } }),
      );
      const user = exports.TestUser({ props: { userObjectId: state.id.toString() } });

      // Legacy account has not yet synced its stale Workshop description; getSupportedResources triggers one description refresh (never credentialsRestored).
      const supported = await user.getSupportedResources();
      expect(supported.map(r => r.urlPattern)).toContain(WORKER_OBSERVABILITY_RESOURCE.urlPattern);
      await vi.waitFor(() => expect(descriptionRefreshNotices).toEqual(["legacy-worker-sync"]));
      expect(restoredNotices).toEqual([]);

      // Subsequent calls do not re-trigger refreshDescription once synced.
      await user.getSupportedResources();
      await flushUserWaitUntils();
      expect(descriptionRefreshNotices).toEqual(["legacy-worker-sync"]);
      expect(restoredNotices).toEqual([]);

      // Worker configurator reports missing Workers Metadata Read access until granted.
      const workerFrame = await user.startResourceConfigurator(
        WORKER_OBSERVABILITY_RESOURCE.urlPattern,
      );
      const workerUi = workerFrame.ui as unknown as {
        hasWorkerObservabilityAccess(): Promise<boolean>;
        [Symbol.dispose](): void;
      };
      try {
        expect(await workerUi.hasWorkerObservabilityAccess()).toBe(false);
      } finally {
        workerUi[Symbol.dispose]();
      }

      // Direct binding via getGatekeeperClassFor fails closed for legacy observability-only grants.
      let legacyErr: unknown;
      try {
        await user.getGatekeeperClassFor(workerUrl);
      } catch (err) {
        legacyErr = err;
      }
      expect(legacyErr).toBeInstanceOf(Error);
      expect((legacyErr as Error).message).toMatch(/workers-scripts\.metadata_read/);

      // Once workers-scripts.metadata_read is granted, both the configurator check and binding succeed.
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]);
      const upgradedFrame = await user.startResourceConfigurator(
        WORKER_OBSERVABILITY_RESOURCE.urlPattern,
      );
      const upgradedUi = upgradedFrame.ui as unknown as {
        hasWorkerObservabilityAccess(): Promise<boolean>;
        [Symbol.dispose](): void;
      };
      try {
        expect(await upgradedUi.hasWorkerObservabilityAccess()).toBe(true);
      } finally {
        upgradedUi[Symbol.dispose]();
      }
      const resolved = await user.getGatekeeperClassFor(workerUrl);
      expect(resolved.resource.urlPattern).toBe(WORKER_OBSERVABILITY_RESOURCE.urlPattern);
    });
  });







  it("keeps grantDescriptionSyncRequired pending after commitReconnect until Workshop confirms refreshDescription (1398-P16-1)", async () => {
    restoredNotices.length = 0;
    descriptionRefreshNotices.length = 0;
    let refreshAttempts = 0;
    callbackHooks.set("reconnect-sync", {
      onRefreshDescription: async () => {
        refreshAttempts++;
        if (refreshAttempts === 1) {
          throw new Error("Connected account description was not updated.");
        }
      },
    });
    try {
      await inAccount(Date.now() + 3_600_000, async (account, state) => {
        const exports = state.exports as unknown as TestExports;
        state.storage.kv.put("identity", { id: "user-1", email: "user@example.com" });
        state.storage.kv.put("grantedScopes", ["offline_access", "workers-observability.read"]);
        state.storage.kv.put(
          "callback",
          exports.TestConnectCallback({ props: { label: "reconnect-sync" } }),
        );
        const stageId = stageCredentials(
          state.storage.kv,
          {
            refreshToken: "refresh-2",
            accessToken: { token: "access-2", expires: Date.now() + 3_600_000 },
            grantedScopes: [
              "offline_access",
              "workers-observability.read",
              "workers-scripts.metadata_read",
            ],
            identity: { id: "user-1", email: "user@example.com" },
          },
          Date.now(),
        );
        await account.commitReconnect(stageId);
        expect(state.storage.kv.get("grantDescriptionSyncRequired")).toBe(true);

        const user = exports.TestUser({ props: { userObjectId: state.id.toString() } });
        // First account load after a failed handoff describe() retries refreshDescription().
        await user.getSupportedResources();
        await flushUserWaitUntils();
        expect(refreshAttempts).toBe(1);
        expect(state.storage.kv.get("grantDescriptionSyncRequired")).toBe(true);

        // Once Workshop confirms refreshDescription(), the pending flag clears.
        await user.getSupportedResources();
        await vi.waitFor(() => {
          expect(refreshAttempts).toBe(2);
          expect(state.storage.kv.get("grantDescriptionSyncRequired")).toBeUndefined();
        });

        // Subsequent loads do not re-trigger refreshDescription().
        await user.getSupportedResources();
        await flushUserWaitUntils();
        expect(refreshAttempts).toBe(2);
        expect(restoredNotices).toEqual([]);
      });
    } finally {
      callbackHooks.delete("reconnect-sync");
    }
  });



  it("renders a safe 503 page and notifies connectFailed when /user returns 503 during OAuth callback (1398-P18-3)", async () => {
    connectFailures.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.href;
        if (url === "https://dash.cloudflare.com/oauth2/token") {
          return Response.json({
            access_token: "access-fresh",
            refresh_token: "refresh-fresh",
            expires_in: 3600,
            scope: "offline_access user-details.read",
          });
        }
        if (url === "https://api.cloudflare.com/client/v4/user") {
          return new Response("upstream unavailable", { status: 503 });
        }
        return new Response("unexpected", { status: 500 });
      }),
    );

    const stub = env.USER_ACCOUNT.getByName(`oauth-user-503-${accounts++}`);
    const { doId, oauthNonce } = await runInDurableObject(stub, async (account, state) => {
      const exports = state.exports as unknown as TestExports;
      await account.setCallback(
        exports.TestConnectCallback({ props: { label: "oauth-user-503" } }),
        "init-503",
        ["offline_access", "user-details.read"],
        false,
      );
      const begun = await account.beginOAuthFlow("init-503");
      if (!begun) throw new Error("expected beginOAuthFlow to succeed");
      return { doId: state.id.toString(), oauthNonce: begun.oauthNonce };
    });

    const resp = await SELF.fetch(
      `https://gatekeeper.test/gatekeeper/cloudflare/oauth?code=auth-code-503&state=${encodeURIComponent(`${doId}:${oauthNonce}`)}`,
    );
    expect(resp.status).toBe(503);
    const body = await resp.text();
    expect(body).toContain("Cloudflare Authorization Failed");
    expect(body).toContain("Could not verify which Cloudflare user authorized this connection");
    expect(connectFailures).toEqual([
      {
        label: "oauth-user-503",
        reason: "Could not verify which Cloudflare user authorized this connection. Please try again.",
      },
    ]);

    const hasRefresh = await runInDurableObject(stub, async (account) => account.hasRefreshToken());
    expect(hasRefresh).toBe(false);

    // Provider refusal (?error=access_denied) must also notify connectFailed on initial connect.
    connectFailures.length = 0;
    const deniedStub = env.USER_ACCOUNT.getByName(`oauth-denied-${accounts++}`);
    const denied = await runInDurableObject(deniedStub, async (account, state) => {
      const exports = state.exports as unknown as TestExports;
      await account.setCallback(
        exports.TestConnectCallback({ props: { label: "oauth-denied" } }),
        "init-denied",
        ["offline_access", "user-details.read"],
        false,
      );
      const begun = await account.beginOAuthFlow("init-denied");
      if (!begun) throw new Error("expected beginOAuthFlow to succeed");
      return { doId: state.id.toString(), oauthNonce: begun.oauthNonce };
    });
    const deniedResp = await SELF.fetch(
      `https://gatekeeper.test/gatekeeper/cloudflare/oauth?error=access_denied&state=${encodeURIComponent(`${denied.doId}:${denied.oauthNonce}`)}`,
    );
    expect(deniedResp.status).toBe(400);
    expect(connectFailures).toEqual([
      { label: "oauth-denied", reason: "Cloudflare authorization failed. Please try again." },
    ]);
  });

  it("refreshes a rejected unexpired token during legacy grant-description identity backfill instead of deferring sync", async () => {
    descriptionRefreshNotices.length = 0;
    let userCalls = 0;
    let tokenRefreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/oauth2/token")) {
          tokenRefreshCalls++;
          return Response.json({
            access_token: "fresh-after-401",
            refresh_token: "refresh-2",
            expires_in: 3600,
            scope: "offline_access user-details.read workers-observability.read",
          });
        }
        if (url.endsWith("/client/v4/user")) {
          userCalls++;
          const auth =
            input instanceof Request
              ? input.headers.get("authorization")
              : new Headers(init?.headers).get("authorization");
          if (auth === "Bearer access-1") {
            return Response.json(
              { success: false, errors: [{ code: 10000, message: "Authentication error" }] },
              { status: 401 },
            );
          }
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { id: "cf-legacy-1", email: "legacy@example.com", first_name: "Legacy", last_name: "User" },
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    await inAccount(Date.now() + 3_600_000, async (_account, state) => {
      const exports = state.exports as unknown as TestExports;
      state.storage.kv.put("grantedScopes", ["offline_access", "user-details.read", "workers-observability.read"]);
      state.storage.kv.put(
        "callback",
        exports.TestConnectCallback({ props: { label: "legacy-401-refresh" } }),
      );
      const user = exports.TestUser({ props: { userObjectId: state.id.toString() } });
      await user.getSupportedResources();
      await vi.waitFor(() => expect(descriptionRefreshNotices).toEqual(["legacy-401-refresh"]));
      expect(tokenRefreshCalls).toBe(1);
      expect(userCalls).toBe(2);
      expect(state.storage.kv.get("identity")).toEqual({
        id: "cf-legacy-1",
        email: "legacy@example.com",
        displayName: "Legacy User",
      });
    });
  });

  it("renews identityVerifiedAt after a successful /user lookup even when profile fields are unchanged", async () => {
    let userCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/client/v4/user")) {
          userCalls++;
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { id: "cf-user-1", email: "same@example.com", first_name: "Same", last_name: "User" },
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    await inAccount(Date.now() + 3_600_000, async (_account, state) => {
      const exports = state.exports as unknown as TestExports;
      state.storage.kv.put("grantedScopes", ["offline_access", "user-details.read", "workers-observability.read"]);
      state.storage.kv.put("identity", {
        id: "cf-user-1",
        email: "same@example.com",
        displayName: "Same User",
      });
      // Seed an expired freshness timestamp (> 60s old).
      const staleAt = Date.now() - 120_000;
      state.storage.kv.put("identityVerifiedAt", staleAt);

      const user = exports.TestUser({ props: { userObjectId: state.id.toString() } });
      await user.describe();
      expect(userCalls).toBe(1);
      expect(state.storage.kv.get<number>("identityVerifiedAt")).toBeGreaterThan(staleAt);

    // A second describe() immediately after should reuse the freshly verified identity without hitting /user
    await user.describe();
    expect(userCalls).toBe(1);

    // Mismatched /user identity rejected by syncStoredIdentity() must NOT replace the pinned description
    state.storage.kv.put("identityVerifiedAt", staleAt);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.href;
      if (url.endsWith("/client/v4/user")) {
        return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-OTHER", email: "other@example.com", first_name: "Other", last_name: "User" } });
      }
      throw new Error(`Unexpected URL ${url}`);
    }));
    const desc = await user.describe();
    expect(desc.uniqueName).toBe("same@example.com");
    expect(desc.displayName).toBe("Same User");
  });
  });

  it("rejects an incomplete Worker observability step-up without replacing the existing grant (1398-R4-2)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/oauth2/token")) {
          // Cloudflare omits workers-scripts.metadata_read and even narrows out workers-observability.read.
          return Response.json({
            access_token: "access-incomplete",
            refresh_token: "refresh-incomplete",
            expires_in: 3600,
            scope: "offline_access user-details.read",
          });
        }
        if (url.endsWith("/client/v4/user")) {
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { id: "cf-user-1", email: "owner@example.com", verified: true },
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    const stub = env.USER_ACCOUNT.getByName(`incomplete-stepup-${accounts++}`);
    let oauthNonce = "";
    const doId = stub.id.toString();

    await runInDurableObject(stub, async (account, state) => {
      const exports = state.exports as unknown as TestExports;
      state.storage.kv.put("refreshToken", "refresh-original");
      state.storage.kv.put("accessToken", {
        token: "access-original",
        expires: Date.now() + 3_600_000,
      });
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "user-details.read",
        "workers-observability.read",
      ]);
      state.storage.kv.put("identity", { id: "cf-user-1", email: "owner@example.com" });
      state.storage.kv.put("grantDescriptionSyncVersion", 1);
      state.storage.kv.put(
        "callback",
        exports.TestConnectCallback({ props: { label: "incomplete-stepup" } }),
      );

      const user = exports.TestUser({ props: { userObjectId: doId } });
      const stepUp = await user.ensureResources([WORKER_OBSERVABILITY_RESOURCE.urlPattern]);
      expect(stepUp.url).toBeDefined();
      const initiationNonce = new URL(stepUp.url!).pathname.split("/").pop()!;
      const begun = await account.beginOAuthFlow(initiationNonce);
      expect(begun).not.toBeNull();
      oauthNonce = begun!.oauthNonce;
    });

    const resp = await SELF.fetch(
      `https://gatekeeper.test/gatekeeper/cloudflare/oauth?code=code-narrow&state=${encodeURIComponent(`${doId}:${oauthNonce}`)}`,
    );
    expect(resp.status).toBe(403);
    const body = await resp.text();
    expect(body).toContain("Missing Cloudflare Permissions");
    expect(body).toContain("workers-scripts.metadata_read");

    await runInDurableObject(stub, async (_account, state) => {
      expect(state.storage.kv.get("refreshToken")).toBe("refresh-original");
      expect(state.storage.kv.get("grantedScopes")).toEqual([
        "offline_access",
        "user-details.read",
        "workers-observability.read",
      ]);
    });
  });

  it("keeps Cloudflare account identities out of commitReconnect mismatch errors (1398-R4-3)", async () => {
    await inAccount(Date.now() + 3_600_000, async (account, state) => {
      state.storage.kv.put("identity", { id: "cf-owner-id", email: "owner@example.com" });
      const stageId = stageCredentials(
        state.storage.kv,
        {
          refreshToken: "refresh-other",
          accessToken: { token: "access-other", expires: Date.now() + 3_600_000 },
          grantedScopes: ["offline_access", "user-details.read"],
          identity: { id: "cf-other-id", email: "other@example.com" },
        },
        Date.now(),
      );
      const mismatch = await rejection(account.commitReconnect(stageId));
      expect(String(mismatch)).toMatch(/pinned to a different Cloudflare account/);
      expect(String(mismatch)).not.toContain("owner@example.com");
      expect(String(mismatch)).not.toContain("cf-owner-id");
      expect(String(mismatch)).not.toContain("other@example.com");
      expect(String(mismatch)).not.toContain("cf-other-id");
    });
  });

  it("completes legacy grant-description sync even when /user is unavailable during backfill (1398-R4-1)", async () => {
    descriptionRefreshNotices.length = 0;
    restoredNotices.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/client/v4/user")) {
          return new Response("upstream unavailable", { status: 503 });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    await inAccount(Date.now() + 3_600_000, async (_account, state) => {
      const exports = state.exports as unknown as TestExports;
      state.storage.kv.put("grantedScopes", [
        "offline_access",
        "user-details.read",
        "workers-observability.read",
      ]);
      state.storage.kv.put(
        "callback",
        exports.TestConnectCallback({ props: { label: "legacy-user-503" } }),
      );
      const user = exports.TestUser({ props: { userObjectId: state.id.toString() } });
      await user.getSupportedResources();
      await vi.waitFor(() => expect(descriptionRefreshNotices).toEqual(["legacy-user-503"]));
      expect(restoredNotices).toEqual([]);
      expect(state.storage.kv.get("grantDescriptionSyncVersion")).toBe(1);
    });
  });

  it("validates default connectAccount against all advertised resource scopes while keeping explicit [] billing-only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/oauth2/token")) {
          // Token omits workers-scripts.metadata_read (only grants billing + workers-observability.read)
          return Response.json({
            access_token: "access-partial",
            refresh_token: "refresh-partial",
            expires_in: 3600,
            scope: "offline_access user-details.read aig.read aig.run account-settings.read workers-observability.read",
          });
        }
        if (url.endsWith("/client/v4/user")) {
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { id: "cf-user-connect", email: "connect@example.com", verified: true },
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }),
    );

    // 1. Default connectAccount (no resource selector) requires all advertised Observability scopes.
    let defaultDoId = "";
    let defaultOauthNonce = "";
    await inAccount(Date.now() + 3_600_000, async (_account, state) => {
      const exports = state.exports as unknown as TestExports;
      const res = await exports.TestVendor.connectAccount(
        exports.TestConnectCallback({ props: { label: "default-connect" } }),
      );
      const segments = new URL(res.url).pathname.split("/").filter(Boolean);
      defaultDoId = segments.at(-2)!;
      const initiationNonce = segments.at(-1)!;
      const stub = env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(defaultDoId));
      const begun = await stub.beginOAuthFlow(initiationNonce);
      expect(begun).not.toBeNull();
      defaultOauthNonce = begun!.oauthNonce;
    });
    const defaultResp = await SELF.fetch(
      `https://gatekeeper.test/gatekeeper/cloudflare/oauth?code=code-partial&state=${encodeURIComponent(`${defaultDoId}:${defaultOauthNonce}`)}`,
    );
    expect(defaultResp.status).toBe(403);
    const defaultBody = await defaultResp.text();
    expect(defaultBody).toContain("Missing Cloudflare Permissions");
    expect(defaultBody).toContain("workers-scripts.metadata_read");

    // 2. Explicit `resourceUrlPatterns: []` preserves billing-only onboarding without observability scopes.
    let billingDoId = "";
    let billingOauthNonce = "";
    await inAccount(Date.now() + 3_600_000, async (_account, state) => {
      const exports = state.exports as unknown as TestExports;
      const res = await exports.TestVendor.connectAccount(
        exports.TestConnectCallback({ props: { label: "billing-only-connect" } }),
        { resourceUrlPatterns: [] },
      );
      const segments = new URL(res.url).pathname.split("/").filter(Boolean);
      billingDoId = segments.at(-2)!;
      const initiationNonce = segments.at(-1)!;
      const stub = env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(billingDoId));
      const begun = await stub.beginOAuthFlow(initiationNonce);
      expect(begun).not.toBeNull();
      billingOauthNonce = begun!.oauthNonce;
    });
    const billingResp = await SELF.fetch(
      `https://gatekeeper.test/gatekeeper/cloudflare/oauth?code=code-partial&state=${encodeURIComponent(`${billingDoId}:${billingOauthNonce}`)}`,
    );
    expect(billingResp.status).toBe(200);
  });

});
