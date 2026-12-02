// Per-user model entitlements end to end: a deployment that gates registration
// (DENY_NEW_ACCOUNT_MODELS) creates accounts with no model access, a deployment admin assigns a
// policy over the real admin API, and the backend enforces the allowlist and the daily cap on the
// turn itself -- not in the picker.
import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcStub } from "capnweb";
import type { AdminApi } from "@gadgets/workshop-shared/api";
import { openAgentSession } from "../src/agent-session.js";
import { ADMIN_USERNAME, type Harness, startHarness } from "../src/harness.js";
import {
  scriptedChatCompletions, SCRIPTED_MODEL_CONFIG, SCRIPTED_MODEL_ID, SCRIPTED_MODEL_PROFILE,
} from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, logIn, signUp } from "../src/rpc-client.js";

// Every turn in this file answers at once; the script is replayed per request.
const model = scriptedChatCompletions(Array.from({ length: 12 }, () => ({ text: "Done." })));
const network = new NetworkInterceptor({ handlers: [model.handler] });

let harness: Harness;
let admin: RpcStub<AdminApi>;
const disposables: Disposable[] = [];

beforeAll(async () => {
  network.install();
  harness = await startHarness({
    gatekeepers: [],
    patchWorkshop: config => {
      config.vars = { ...config.vars, ADMINS: [ADMIN_USERNAME], DENY_NEW_ACCOUNT_MODELS: "on" };
    },
  });
  const publicApi = connect(harness.url);
  disposables.push(publicApi);
  const adminApi = await signUp(publicApi, ADMIN_USERNAME);
  disposables.push(adminApi);
  const stub = await adminApi.getAdminApi();
  if (stub === null) throw new Error("The deployment admin API was unavailable");
  admin = stub;
  disposables.push(stub);
});

afterAll(async () => {
  try {
    for (const item of disposables.toReversed()) item[Symbol.dispose]();
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

/** A signed-up account with the scripted model added, as every case here needs. */
async function openSession(prefix: string) {
  return await openAgentSession(harness.url, {
    usernamePrefix: prefix,
    modelId: SCRIPTED_MODEL_ID,
    userModel: { profile: SCRIPTED_MODEL_PROFILE, config: SCRIPTED_MODEL_CONFIG },
  });
}

/**
 * The opaque handle the admin API addresses an account by. An admin finds it the way the account
 * list does -- from listUsers() -- rather than deriving it, which is the point of it: nothing
 * outside the deployment can turn an email address into one.
 */
async function tokenFor(username: string): Promise<string> {
  const { users } = await admin.listUsers({ query: username });
  const row = users.find(user => user.id === username);
  if (!row) throw new Error(`No account listed for "${username}"`);
  return row.token;
}

it("denies a gated account every model until an admin assigns a policy", async () => {
  await using session = await openSession("entitled");
  const token = await tokenFor(session.username);

  // Born denied: the account cannot run even the model it added itself, and no allowance either.
  expect(await admin.getUserModelEntitlement(token)).toMatchObject({
    user: { id: session.username, isAdmin: false, token },
    policy: { allowedModelIds: [], dailyCallLimit: 0, spendLimitUsd: 0 },
  });
  await expect(session.runTurn("Hello.")).rejects.toThrow(/not enabled for your account/);

  // The admin assigns the model, a cap of one request a day, and an allowance to spend.
  await admin.setUserModelEntitlement(token,
      { allowedModelIds: [SCRIPTED_MODEL_ID], dailyCallLimit: 1, spendLimitUsd: 10 });

  const allowed = await session.runTurn("Hello.");
  expect(allowed.outcome).toEqual({ status: "completed" });

  // The cap is spent, so the next turn ends as a usage limit rather than an error.
  const refused = await session.runTurn("Again.");
  expect(refused.outcome).toMatchObject({ status: "error", code: "usage_limit" });
  // The admin sees the request counted, and the tokens the mock model reported behind it.
  const after = await admin.getUserModelEntitlement(token);
  expect(after).toMatchObject({ usage: { used: 1, limit: 1, remaining: 0 } });
  expect(after.usage.requests).toBeGreaterThan(0);
  expect(after.usage.inputTokens + after.usage.outputTokens).toBeGreaterThan(0);

  // And the account reads the same figures about itself, over a session of its own and with no
  // admin capability anywhere in it.
  {
    using publicApi = connect(harness.url);
    using own = await logIn(publicApi, session.username);
    expect(await own.getAdminApi()).toBeNull();
    expect(await own.getOwnModelUsage())
        .toMatchObject({ used: after.usage.used, requests: after.usage.requests });
  }

  // Raising the limits is the lever: the same account runs again once it has room.
  await admin.setUserModelEntitlement(token,
      { allowedModelIds: [SCRIPTED_MODEL_ID], dailyCallLimit: 5, spendLimitUsd: 10 });
  expect((await session.runTurn("Once more.")).outcome).toEqual({ status: "completed" });
});

it("refuses to let a gated user repoint a model their policy allows", async () => {
  await using session = await openSession("repoint");
  await admin.setUserModelEntitlement(await tokenFor(session.username),
      { allowedModelIds: [SCRIPTED_MODEL_ID], dailyCallLimit: 5, spendLimitUsd: null });

  // The allowlist names an id, and this model is one the user added -- so without the guard they
  // could delete it and re-add the same id pointing anywhere. Reached over a session of the
  // user's own, as the model settings page would.
  using publicApi = connect(harness.url);
  using own = await logIn(publicApi, session.username);
  await expect(own.deleteModel(SCRIPTED_MODEL_ID)).rejects.toThrow(/assigned to your account/);
});

it("refuses an admin a policy naming a model the account cannot run", async () => {
  await using session = await openSession("unknownmodel");
  await expect(admin.setUserModelEntitlement(await tokenFor(session.username),
      { allowedModelIds: ["no-such-model"], dailyCallLimit: 1, spendLimitUsd: null }))
      .rejects.toThrow(/unavailable to this account/);
});

it("refuses a handle that names no account, however it is malformed", async () => {
  // The same answer either way, so probing cannot tell a real handle from an invented one.
  for (const handle of ["", "not-a-handle", "f".repeat(64)]) {
    await expect(admin.getUserModelEntitlement(handle)).rejects.toThrow();
  }
});

it("offers no entitlement API to an ordinary user", async () => {
  using publicApi = connect(harness.url);
  using ordinary = await signUp(publicApi, "entitlementoutsider");
  expect(await ordinary.getAdminApi()).toBeNull();
});
