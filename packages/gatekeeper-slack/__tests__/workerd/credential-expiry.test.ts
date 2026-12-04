import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatekeeperConnectCallback } from "@gadgets/workshop-shared/gatekeeper";
import type { UserAccount } from "../../src/slack";

type UserAccountInternals = UserAccount & {
  ctx: DurableObjectState;
  env: {
    CLIENT_ID?: string;
    CLIENT_SECRET?: string;
    BASE_URL?: string;
  };
};

let counter = 0;
function freshAccountStub() {
  return env.USER_ACCOUNT.getByName(`slack-cred-expiry-${++counter}`);
}

function makeFakeCallback() {
  const completeCalls: Array<{ expiresAt: Date | undefined }> = [];
  const restoredCalls: Array<{ expiresAt: Date | undefined }> = [];
  const callback = {
    async complete(_account: unknown, expiresAt?: Date) {
      completeCalls.push({ expiresAt });
      return { url: "https://workshop.example/handoff" };
    },
    async reconnectComplete(_stageId: string, expiresAt?: Date) {
      completeCalls.push({ expiresAt });
      return { url: "https://workshop.example/handoff" };
    },
    async credentialsExpired() {},
    async credentialsRestored(expiresAt?: Date) {
      restoredCalls.push({ expiresAt });
    },
  };
  return {
    callback: callback as unknown as Fetcher<GatekeeperConnectCallback>,
    completeCalls,
    restoredCalls,
  };
}

function stubCallback(kv: SyncKvStorage, callback: Fetcher<GatekeeperConnectCallback>) {
  const realGet = kv.get.bind(kv);
  vi.spyOn(kv, "get").mockImplementation((key: string) =>
    key === "callback" ? callback : realGet(key));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Slack UserAccount credential expiry reporting", () => {
  it("omits Workshop expiresAt for refreshable grants and passes it for non-refreshable grants", async () => {
    // 1. Refreshable grant (rotating access token + refresh_token) -> expiresAt must be undefined.
    const refreshableStub = freshAccountStub();
    await runInDurableObject(refreshableStub, async (instance) => {
      const account = instance as UserAccountInternals;
      account.env = { ...account.env, CLIENT_ID: "cid", CLIENT_SECRET: "csec", BASE_URL: "https://slack.gk.example" };
      const { callback, completeCalls } = makeFakeCallback();
      stubCallback(account.ctx.storage.kv, callback);
      account.ctx.storage.kv.put("nonce", {
        value: "nonce-1",
        expiresAt: Date.now() + 60_000,
        stage: "oauth",
        reconnect: false,
      });

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        Response.json({
          ok: true,
          team: { id: "T1", name: "Acme" },
          authed_user: {
            id: "U1",
            access_token: "xoxe.xoxp-fresh",
            refresh_token: "xoxe-1-refresh",
            expires_in: 43200,
            scope: "channels:read",
          },
        }),
      );

      await account.acceptAuthCode("auth-code", "nonce-1");
      expect(completeCalls).toEqual([{ expiresAt: undefined }]);
    });

    // 2. Non-refreshable grant (no refresh_token, has expires_in) -> expiresAt is passed through.
    const nonRefreshableStub = freshAccountStub();
    await runInDurableObject(nonRefreshableStub, async (instance) => {
      const account = instance as UserAccountInternals;
      account.env = { ...account.env, CLIENT_ID: "cid", CLIENT_SECRET: "csec", BASE_URL: "https://slack.gk.example" };
      const { callback, completeCalls } = makeFakeCallback();
      stubCallback(account.ctx.storage.kv, callback);
      account.ctx.storage.kv.put("nonce", {
        value: "nonce-2",
        expiresAt: Date.now() + 60_000,
        stage: "oauth",
        reconnect: false,
      });

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        Response.json({
          ok: true,
          team: { id: "T1", name: "Acme" },
          authed_user: {
            id: "U1",
            access_token: "xoxp-non-refreshable",
            expires_in: 3600,
            scope: "channels:read",
          },
        }),
      );

      await account.acceptAuthCode("auth-code", "nonce-2");
      expect(completeCalls).toHaveLength(1);
      expect(completeCalls[0]!.expiresAt).toBeInstanceOf(Date);
    });
  });

  it("notifies Workshop credentialsRestored() with no expiry after refreshing an expired access token", async () => {
    const stub = freshAccountStub();
    await runInDurableObject(stub, async (instance) => {
      const account = instance as UserAccountInternals;
      account.env = { ...account.env, CLIENT_ID: "cid", CLIENT_SECRET: "csec", BASE_URL: "https://slack.gk.example" };
      const { callback, restoredCalls } = makeFakeCallback();
      stubCallback(account.ctx.storage.kv, callback);
      account.ctx.storage.kv.put("accessToken", {
        token: "xoxe.xoxp-expired",
        expires: new Date(Date.now() - 60_000),
      });
      account.ctx.storage.kv.put("refreshToken", "xoxe-1-refresh");

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
        Response.json({
          ok: true,
          access_token: "xoxe.xoxp-refreshed",
          refresh_token: "xoxe-2-refresh",
          expires_in: 43200,
          scope: "channels:read",
        }),
      );

      const token = await account.getAccessToken();
      expect(token.token).toBe("xoxe.xoxp-refreshed");
      await vi.waitFor(() => expect(restoredCalls).toEqual([{ expiresAt: undefined }]));
    });
  });
});
