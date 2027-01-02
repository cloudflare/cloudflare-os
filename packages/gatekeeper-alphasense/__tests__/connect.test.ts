import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONNECT_FORM_NONCE_FIELD } from "@gadgets/gatekeeper-kit/connect-pages";
import {
  FakeAlphaSenseServer,
  USER_ALICE,
  USER_BOB,
  failure,
  testHooks,
  unwrap,
} from "./fake-alphasense";

const BASE = "http://localhost:8787/gatekeeper/alphasense";

function extractNonce(html: string): string {
  const match = new RegExp(`name="${CONNECT_FORM_NONCE_FIELD}"[^>]*value="([^"]+)"`).exec(html);
  if (!match) throw new Error(`Could not find hidden nonce input in form HTML:\n${html}`);
  return match[1]!;
}

describe("AlphaSense connect form, dual auth modes, token refresh & reconnect", () => {
  let fake: FakeAlphaSenseServer;

  beforeEach(() => {
    fake = new FakeAlphaSenseServer();
  });

  afterEach(() => {
    fake.restore();
  });

  it("connects via SSO Refresh Token form, retries bad creds without burning nonce, and rejects cross-origin POST", async () => {
    const hooks = testHooks();
    const initNonce = "1".repeat(64);
    const doId = await hooks.createPendingAccount(initNonce);

    // 1. GET form rotates initiation nonce -> form nonce.
    const formResp = await SELF.fetch(`${BASE}/${doId}/${initNonce}`);
    expect(formResp.status).toBe(200);
    const html = await formResp.text();
    const formNonce = extractNonce(html);

    // Initiation link cannot be reused.
    const replayResp = await SELF.fetch(`${BASE}/${doId}/${initNonce}`);
    expect(replayResp.status).toBe(400);

    // 2. Cross-origin POST is refused by CSRF check.
    const csrfResp = await SELF.fetch(`${BASE}/${doId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({
        [CONNECT_FORM_NONCE_FIELD]: formNonce,
        clientId: USER_ALICE.clientId,
        clientSecret: USER_ALICE.clientSecret,
        apiKey: USER_ALICE.apiKey,
        refreshToken: USER_ALICE.ssoRefreshToken,
      }),
    });
    expect(csrfResp.status).toBe(403);

    // 3. Invalid credentials return 400 retry page WITHOUT burning the form nonce.
    const badResp = await SELF.fetch(`${BASE}/${doId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://localhost:8787",
      },
      body: new URLSearchParams({
        [CONNECT_FORM_NONCE_FIELD]: formNonce,
        clientId: USER_ALICE.clientId,
        clientSecret: "wrong-secret",
        apiKey: USER_ALICE.apiKey,
        refreshToken: USER_ALICE.ssoRefreshToken,
      }),
    });
    expect(badResp.status).toBe(400);
    expect(await badResp.text()).toContain("rejected those credentials");

    // 4. Corrected SSO Refresh Token credentials succeed with handoff page.
    const okResp = await SELF.fetch(`${BASE}/${doId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://localhost:8787",
      },
      body: new URLSearchParams({
        [CONNECT_FORM_NONCE_FIELD]: formNonce,
        clientId: USER_ALICE.clientId,
        clientSecret: USER_ALICE.clientSecret,
        apiKey: USER_ALICE.apiKey,
        refreshToken: USER_ALICE.ssoRefreshToken,
      }),
    });
    expect(okResp.status).toBe(200);
    expect(await okResp.text()).toContain("connected");

    const identity = await hooks.getAccountIdentity(doId);
    expect(identity?.userId).toBe(USER_ALICE.userId);
    expect(identity?.userEmail).toBe(USER_ALICE.email);
  });

  it("supports legacy password-grant connect, discards password, and rotates refresh tokens on 401", async () => {
    const hooks = testHooks();
    const doId = await hooks.seedAccount({
      clientId: USER_ALICE.clientId,
      clientSecret: USER_ALICE.clientSecret,
      apiKey: USER_ALICE.apiKey,
      username: USER_ALICE.email,
      password: USER_ALICE.password,
    });

    const passwordCalls = fake.calls.filter(
      c => c.path === "/auth" && (c.body as Record<string, string>).grant_type === "password",
    );
    expect(passwordCalls).toHaveLength(1);

    // Force a 401 on the next GraphQL call; gatekeeper must renew via grant_type=refresh_token (NOT password!)
    // and persist the newly rotated refresh token for subsequent renewals.
    fake.invalidateTokensFor(USER_ALICE.userId);
    const facet = `legacy-refresh-${crypto.randomUUID()}`;
    const res1 = unwrap(await hooks.run(facet, { userObjectId: doId }, [["listWatchlists"]]));
    expect(Array.isArray(res1)).toBe(true);

    // Invalidate again — must use the NEW rotated refresh token (reusing the old one would fail!).
    fake.invalidateTokensFor(USER_ALICE.userId);
    const res2 = unwrap(await hooks.run(facet, { userObjectId: doId }, [["listWatchlists"]]));
    expect(Array.isArray(res2)).toBe(true);

    const passwordCallsAfter = fake.calls.filter(
      c => c.path === "/auth" && (c.body as Record<string, string>).grant_type === "password",
    );
    const refreshCalls = fake.calls.filter(
      c => c.path === "/auth" && (c.body as Record<string, string>).grant_type === "refresh_token",
    );
    expect(passwordCallsAfter).toHaveLength(1);
    expect(refreshCalls).toHaveLength(2);
    expect((refreshCalls[0]!.body as Record<string, string>).refresh_token).not.toBe(
      (refreshCalls[1]!.body as Record<string, string>).refresh_token,
    );
  });

  it("handles AlphaSense /auth HTTP 200 error body and notifies Workshop once when refresh fails", async () => {
    const hooks = testHooks();
    const doId = await hooks.seedAccount({
      clientId: USER_ALICE.clientId,
      clientSecret: USER_ALICE.clientSecret,
      apiKey: USER_ALICE.apiKey,
      username: USER_ALICE.email,
      password: USER_ALICE.password,
    });

    fake.invalidateTokensFor(USER_ALICE.userId);
    fake.returnHttp200AuthError = true;

    const facet = `expiry-latch-${crypto.randomUUID()}`;
    const err1 = failure(await hooks.run(facet, { userObjectId: doId }, [["listWatchlists"]]));
    expect(err1).toMatch(/expired|reconnect/i);

    const err2 = failure(await hooks.run(facet, { userObjectId: doId }, [["listWatchlists"]]));
    expect(err2).toMatch(/expired|reconnect/i);

    // Workshop credentialsExpired notification is latched once per expiry cycle.
    expect(await hooks.expiredNotices(doId)).toBe(1);
  });

  it("stages reconnects without disturbing the active connection until commitReconnect is called", async () => {
    const hooks = testHooks();
    const doId = await hooks.seedAccount({
      clientId: USER_ALICE.clientId,
      clientSecret: USER_ALICE.clientSecret,
      apiKey: USER_ALICE.apiKey,
      refreshToken: USER_ALICE.ssoRefreshToken,
    });

    const reconnNonce = "2".repeat(64);
    await hooks.prepareReconnect(doId, reconnNonce);
    const formResp = await SELF.fetch(`${BASE}/${doId}/${reconnNonce}`);
    const formNonce = extractNonce(await formResp.text());

    const postResp = await SELF.fetch(`${BASE}/${doId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "http://localhost:8787",
      },
      body: new URLSearchParams({
        [CONNECT_FORM_NONCE_FIELD]: formNonce,
        clientId: USER_BOB.clientId,
        clientSecret: USER_BOB.clientSecret,
        apiKey: USER_BOB.apiKey,
        refreshToken: USER_BOB.ssoRefreshToken,
      }),
    });
    expect(postResp.status).toBe(200);
    const handoffHtml = await postResp.text();
    const ticketMatch = /var ticket = "([^"]+)";/.exec(handoffHtml);
    expect(ticketMatch).not.toBeNull();
    const stageId = ticketMatch![1]!;

    // Before commitReconnect, active identity is still Alice.
    expect((await hooks.getAccountIdentity(doId))?.userId).toBe(USER_ALICE.userId);

    // After commitReconnect, active identity switches to Bob.
    unwrap(await hooks.commitReconnect(doId, stageId));
    expect((await hooks.getAccountIdentity(doId))?.userId).toBe(USER_BOB.userId);
  });
});
