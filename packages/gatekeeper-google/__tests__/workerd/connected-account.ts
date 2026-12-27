// Google accounts connected without the OAuth flow, and the answers their requests get.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {onTestFinished, vi} from "vitest";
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
 * Has the stubbed Google never finish answering the requests to `path`: it sends nothing, or with
 * `status`, that status and none of its body. As a fetch does, each fails once its signal aborts. A
 * 30-second limit passes after 50 ms. Returns how many requests stalled, and what ends the stall.
 */
export function stallGoogle(path: string, matches: (init: RequestInit) => boolean = () => true, status?: number) {
  const google = fetch;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const shortened = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 30_000 ? 50 : ms));
  onTestFinished(() => shortened.mockRestore());
  const stalled = {count: 0, end: () => vi.stubGlobal("fetch", google)};
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    if (new URL(String(input)).pathname !== path || !matches(init)) return google(input, init);
    stalled.count++;
    const {promise, reject} = Promise.withResolvers<never>();
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    return status === undefined ? promise : new Response(new ReadableStream({start: () => promise}), {status});
  });
  return stalled;
}
