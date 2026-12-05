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
  const reconnectCompleteCalls: Array<{ stageId: string; expiresAt: Date | undefined }> = [];
  const callback = {
    async complete(_account: unknown, expiresAt?: Date) {
      completeCalls.push({ expiresAt });
      return { url: "https://workshop.example/handoff" };
    },
    async reconnectComplete(stageId: string, expiresAt?: Date) {
      reconnectCompleteCalls.push({ stageId, expiresAt });
      return { url: "https://workshop.example/handoff" };
    },
    async credentialsExpired() {},
    async credentialsRestored() {},
  };
  return {
    callback: callback as unknown as Fetcher<GatekeeperConnectCallback>,
    completeCalls,
    reconnectCompleteCalls,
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

  it("omits Workshop expiresAt on reconnectComplete() for refreshable grants and passes it for non-refreshable grants", async () => {
    for (const refreshable of [true, false]) {
      const stub = freshAccountStub();
      await runInDurableObject(stub, async (instance) => {
        const account = instance as UserAccountInternals;
        account.env = { ...account.env, CLIENT_ID: "cid", CLIENT_SECRET: "csec", BASE_URL: "https://slack.gk.example" };
        const { callback, completeCalls, reconnectCompleteCalls } = makeFakeCallback();
        stubCallback(account.ctx.storage.kv, callback);
        account.ctx.storage.kv.put("nonce", {
          value: "nonce-reconnect",
          expiresAt: Date.now() + 60_000,
          stage: "oauth",
          reconnect: true,
        });

        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          Response.json({
            ok: true,
            team: { id: "T1", name: "Acme" },
            authed_user: {
              id: "U1",
              access_token: "xoxe.xoxp-fresh",
              ...(refreshable ? { refresh_token: "xoxe-1-refresh" } : {}),
              expires_in: 43200,
              scope: "channels:read",
            },
          }),
        );

        await account.acceptAuthCode("auth-code", "nonce-reconnect");
        expect(completeCalls).toEqual([]);
        expect(reconnectCompleteCalls).toHaveLength(1);
        expect(reconnectCompleteCalls[0]!.stageId).toBeTruthy();
        if (refreshable) {
          expect(reconnectCompleteCalls[0]!.expiresAt).toBeUndefined();
        } else {
          expect(reconnectCompleteCalls[0]!.expiresAt).toBeInstanceOf(Date);
        }
      });
    }
  });
});
