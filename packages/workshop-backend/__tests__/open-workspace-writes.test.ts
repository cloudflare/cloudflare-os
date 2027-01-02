// Opening a workspace takes a transfer held for the caller only where ADMIN_WORKSPACE_WRITES is on
// at the API Worker as well as at the workspace: a deployment under way can leave a workspace on
// an older version, with writes still on. This is the API Worker's half: what it tells the
// workspace as it opens it, whatever the workspace's own environment says.

import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import type { PublicApi } from "@gadgets/workshop-shared/api";
import { describe, expect, it } from "vitest";
import type { UserDurableObject } from "../src/user.js";
import server from "../src/server.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const ORIGIN = "https://workshop.example";
const WORKSPACE_ID = "a".repeat(64);

// No admin config is stored: every read of it gets the defaults.
const BLUEPRINTS = { get: async () => null } as unknown as KVNamespace;

/**
 * A PublicApi session on an API Worker whose environment has `vars`, with a workspace namespace
 * that only records what open() was called with (`opens`) and refuses.
 */
async function connect(vars: object, opens: unknown[][]): Promise<RpcStub<PublicApi>> {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "exports", { value: Object.create(ctx.exports, {
    // The first /api request installs the bundled blueprints, which needs storage these tests lack.
    AdminSettings: { value: { getByName: () => ({ ensureBundledBlueprintsInstalled: async () => true }) } },
    OverseerDurableObject: { value: {
      idFromString: (id: string) => id,
      get: () => ({
        open: async (...args: unknown[]) => {
          opens.push(args);
          throw new Error("The workspace is not opened here.");
        },
      }),
    } },
  }) });
  const response = await server.fetch(
      new Request(`${ORIGIN}/api`, { headers: { Upgrade: "websocket", Origin: ORIGIN } }),
      { ...env, BLUEPRINTS, ...vars } as Cloudflare.Env, ctx);
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new TypeError("Expected a WebSocket response.");
  socket.accept();
  return newWebSocketRpcSession<PublicApi>(socket);
}

/** A password account's session token, made directly in its user DO. */
async function account(): Promise<string> {
  const username = "opener" + crypto.randomUUID().replaceAll("-", "");
  const secret = await env.TEST_USER.getByName(username)
      .createAccount(username, username, new Uint8Array([1, 2, 3]));
  if (secret === null) throw new Error(`${username} exists already.`);
  return `${username}:${secret}`;
}

describe("AuthenticatedApi.openWorkspace", () => {
  it.each([
    ["on", { ADMIN_WORKSPACE_WRITES: "on" }, true],
    ["off", { ADMIN_WORKSPACE_WRITES: "off" }, false],
    ["unset", { ADMIN_WORKSPACE_WRITES: undefined }, false],
  ])("tells the workspace whether writes are on at the API Worker: %s", async (_label, vars, writesOn) => {
    const opens: unknown[][] = [];
    using api = await connect(vars, opens);
    using session = api.authenticate(await account());
    await expect(session.openWorkspace(WORKSPACE_ID)).rejects.toThrow("The workspace is not opened here.");

    expect(opens).toHaveLength(1);
    // open(userId, profileId, notifyClosed, shareKey, configureObservers, named, writesOn)
    expect(opens[0]![6]).toBe(writesOn);
  });
});
