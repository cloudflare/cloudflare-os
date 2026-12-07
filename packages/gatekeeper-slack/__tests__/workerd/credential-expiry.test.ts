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

const ROTATING_GRANT_RESPONSE = {
  ok: true,
  team: { id: "T1", name: "Acme" },
  authed_user: {
    id: "U1",
    access_token: "xoxe.xoxp-fresh",
    refresh_token: "xoxe-1-refresh",
    expires_in: 43200,
    scope: "channels:read",
  },
};

describe("Slack UserAccount credential expiry reporting", () => {
  it("omits Workshop expiresAt on both complete() and reconnectComplete()", async () => {
    // Connect
    await runInDurableObject(freshAccountStub(), async (instance) => {
      const account = instance as UserAccountInternals;
      account.env = { ...account.env, CLIENT_ID: "cid", CLIENT_SECRET: "csec", BASE_URL: "https://slack.gk.example" };
      const { callback, completeCalls } = makeFakeCallback();
      stubCallback(account.ctx.storage.kv, callback);
      account.ctx.storage.kv.put("nonce", {
        value: "nonce-connect",
        expiresAt: Date.now() + 60_000,
        stage: "oauth",
        reconnect: false,
      });

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(ROTATING_GRANT_RESPONSE));
      await account.acceptAuthCode("auth-code", "nonce-connect");
      expect(completeCalls).toEqual([{ expiresAt: undefined }]);
    });

    // Reconnect (also verifies the captured stageId is accepted by commitReconnect)
    await runInDurableObject(freshAccountStub(), async (instance) => {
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

      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(ROTATING_GRANT_RESPONSE));
      await account.acceptAuthCode("auth-code", "nonce-reconnect");
      expect(completeCalls).toEqual([]);
      expect(reconnectCompleteCalls).toHaveLength(1);
      expect(reconnectCompleteCalls[0]!.expiresAt).toBeUndefined();
      await account.commitReconnect(reconnectCompleteCalls[0]!.stageId);
    });
  });
});
