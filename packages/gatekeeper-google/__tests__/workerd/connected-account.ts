// Google accounts connected without the OAuth flow, and the answers their requests get.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {expect, onTestFinished, vi} from "vitest";
import type {TestHooks, UserAccount} from "./worker";

/** The test Worker's Durable Objects, which the generated `Env` does not name. */
export const testEnv = env as unknown as {
  ChatHookDriver: DurableObjectNamespace;
  GmailHookDriver: DurableObjectNamespace;
  TestHooks: DurableObjectNamespace<TestHooks>;
  UserAccount: DurableObjectNamespace<UserAccount>;
};

/**
 * Connects the account `name`, holding `token` for an hour, and returns its object's ID. `stored`
 * is what else the account holds, or holds instead, by storage key.
 */
export async function connectAccount(
    name: string, token: string, stored: Record<string, unknown> = {}): Promise<string> {
  const id = testEnv.UserAccount.idFromName(name);
  await runInDurableObject(testEnv.UserAccount.get(id), (_instance: unknown, {storage}: DurableObjectState) => {
    for (const [key, value] of Object.entries({
      refreshToken: `${token}-refresh`,
      accessToken: {token, expires: new Date(Date.now() + 3_600_000)},
      ...stored,
    })) storage.kv.put(key, value);
  });
  return id.toString();
}

/** A Google API's JSON answer. */
export const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(value, {status, headers});

/**
 * Has the stubbed Google leave each request `matches` picks unanswered until `released`, or else
 * until the test ends. Returns the URLs of those it has left so.
 */
export function holdGoogle(
    matches: (url: URL, init: RequestInit) => boolean,
    released = new Promise<void>(resolve => onTestFinished(() => resolve()))): string[] {
  const google = fetch;
  const held: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (matches(url, init)) {
      held.push(url.href);
      await released;
    }
    return google(input, init);
  });
  return held;
}

/**
 * Expects `check`, which makes a request `matches` picks for each of eight units, to have six of
 * them unanswered and make no more until they are answered.
 */
export async function expectSixAtOnce(matches: (url: URL) => boolean, check: () => Promise<unknown>) {
  const {promise: released, resolve: release} = Promise.withResolvers<void>();
  const held = holdGoogle(matches, released);
  const checked = check();
  try {
    await vi.waitFor(() => expect(held).toHaveLength(6));
    await scheduler.wait(100);
    expect(held).toHaveLength(6);
  } finally {
    release();
    await checked;
  }
  expect(held).toHaveLength(8);
}
