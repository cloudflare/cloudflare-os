/**
 * Connect & reconnect flow tests: pasted CB Insights API credentials form, live verification
 * against `/v2/authorize` + `/v2/credits`, retry without consuming nonce, CSRF origin check,
 * reconnect staging/commit, and automatic token refresh / expiry notification.
 */

import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeCbiApi, TEAM_A, TEAM_B, failure, hooks, seedAccount, unwrap } from "./fake-cbinsights";

const BASE = "http://localhost:8787/gatekeeper/cbinsights";
const ORIGIN = "http://localhost:8787";

afterEach(() => {
  vi.unstubAllGlobals();
});

function extractHiddenNonce(html: string): string {
  const match = /name="nonce" value="([^"]+)"/.exec(html);
  if (!match) throw new Error(`No hidden nonce input found in HTML:\n${html}`);
  return match[1];
}

describe("connect form flow", () => {
  it("renders the connect form, retries invalid credentials without burning the nonce, and completes on valid credentials", async () => {
    const fake = new FakeCbiApi().install();
    const initiationNonce = "b".repeat(64);
    const userObjectId = await hooks().createPendingAccount(initiationNonce);

    // 1. GET connect link -> hardened form page
    const getRes = await SELF.fetch(`${BASE}/${userObjectId}/${initiationNonce}`);
    expect(getRes.status).toBe(200);
    const formHtml = await getRes.text();
    expect(formHtml).toContain("Connect CB Insights");
    expect(formHtml).toContain('name="clientId"');
    expect(formHtml).toContain('name="clientSecret"');
    const formNonce = extractHiddenNonce(formHtml);
    expect(formNonce).not.toBe(initiationNonce);

    // Replaying the initiation link now fails (nonce was rotated on GET)
    const replayRes = await SELF.fetch(`${BASE}/${userObjectId}/${initiationNonce}`);
    expect(replayRes.status).toBe(400);

    // 2. POST wrong credentials -> 400 form re-rendered with error, same nonce still live
    const badPost = await SELF.fetch(`${BASE}/${userObjectId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({
        nonce: formNonce,
        clientId: TEAM_A.clientId,
        clientSecret: "wrong-secret",
      }).toString(),
    });
    expect(badPost.status).toBe(400);
    const retryHtml = await badPost.text();
    expect(retryHtml).toContain("CB Insights rejected those credentials");
    expect(extractHiddenNonce(retryHtml)).toBe(formNonce);

    // 3. POST valid credentials with the same nonce -> handoff page
    const goodPost = await SELF.fetch(`${BASE}/${userObjectId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({
        nonce: formNonce,
        clientId: TEAM_A.clientId,
        clientSecret: TEAM_A.clientSecret,
      }).toString(),
    });
    expect(goodPost.status).toBe(200);
    const handoffHtml = await goodPost.text();
    expect(handoffHtml).toContain('var ticket = "connected";');
    expect(handoffHtml).toContain('"/connect/handoff#"');
    expect(await hooks().getAccountClientId(userObjectId)).toBe(TEAM_A.clientId);
    expect(fake.count(/^POST \/v2\/authorize$/)).toBe(2);
    expect(fake.count(/^GET \/v2\/credits$/)).toBe(1);

    // 4. Replaying the spent form nonce fails with 400
    const replayPost = await SELF.fetch(`${BASE}/${userObjectId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({
        nonce: formNonce,
        clientId: TEAM_A.clientId,
        clientSecret: TEAM_A.clientSecret,
      }).toString(),
    });
    expect(replayPost.status).toBe(400);
  });

  it("refuses cross-origin credential submissions", async () => {
    new FakeCbiApi().install();
    const initiationNonce = "c".repeat(64);
    const userObjectId = await hooks().createPendingAccount(initiationNonce);
    const getRes = await SELF.fetch(`${BASE}/${userObjectId}/${initiationNonce}`);
    const formNonce = extractHiddenNonce(await getRes.text());

    const crossOrigin = await SELF.fetch(`${BASE}/${userObjectId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: "https://evil.example",
      },
      body: new URLSearchParams({
        nonce: formNonce,
        clientId: TEAM_A.clientId,
        clientSecret: TEAM_A.clientSecret,
      }).toString(),
    });
    expect(crossOrigin.status).toBe(403);
    expect(await hooks().getAccountClientId(userObjectId)).toBeNull();
  });

  it("stages reconnect credentials without replacing live credentials until commitReconnect", async () => {
    const fake = new FakeCbiApi().install();
    const { userObjectId } = await seedAccount(fake, TEAM_A);
    expect(await hooks().getAccountClientId(userObjectId)).toBe(TEAM_A.clientId);

    const reconnectNonce = "d".repeat(64);
    await hooks().prepareReconnect(userObjectId, reconnectNonce);

    const getRes = await SELF.fetch(`${BASE}/${userObjectId}/${reconnectNonce}`);
    expect(getRes.status).toBe(200);
    const formNonce = extractHiddenNonce(await getRes.text());

    const postRes = await SELF.fetch(`${BASE}/${userObjectId}/credentials`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: ORIGIN,
      },
      body: new URLSearchParams({
        nonce: formNonce,
        clientId: TEAM_B.clientId,
        clientSecret: TEAM_B.clientSecret,
      }).toString(),
    });
    expect(postRes.status).toBe(200);
    const handoffHtml = await postRes.text();
    const stageMatch = /var ticket = "([^"]+)";/.exec(handoffHtml);
    expect(stageMatch).not.toBeNull();
    const stageId = stageMatch![1];

    // Live grant is STILL TEAM_A before commitReconnect!
    expect(await hooks().getAccountClientId(userObjectId)).toBe(TEAM_A.clientId);

    // Committing swaps to TEAM_B
    unwrap(await hooks().commitReconnect(userObjectId, stageId));
    expect(await hooks().getAccountClientId(userObjectId)).toBe(TEAM_B.clientId);
  });

  it("refreshes on 401 and notifies Workshop once when stored credentials are revoked", async () => {
    const fake = new FakeCbiApi().install();
    const { userObjectId } = await seedAccount(fake, TEAM_A);
    const facet = crypto.randomUUID();

    // First call succeeds
    unwrap(await hooks().run(facet, { userObjectId }, [["getCredits"]]));

    // Simulate upstream 401 on the next /v2/credits call while clientSecret is still valid -> auto-refreshes!
    const authCountBefore = fake.count(/^POST \/v2\/authorize$/);
    fake.failNext.set("GET /v2/credits", { status: 401 });
    const credits = unwrap(await hooks().run(facet, { userObjectId }, [["getCredits"]])) as {
      contract?: { creditsRemaining?: number };
    };
    expect(credits.contract?.creditsRemaining).toBe(TEAM_A.creditsRemaining);
    expect(fake.count(/^POST \/v2\/authorize$/)).toBe(authCountBefore + 1);
    expect(await hooks().expiredNotices(userObjectId)).toBe(0);

    // Now revoke the client in CB Insights -> next call fails permanently and notifies Workshop once
    fake.revokedClients.add(TEAM_A.clientId);
    expect(failure(await hooks().run(facet, { userObjectId }, [["getCredits"]]))).toMatch(/expired|rejected/i);
    expect(await hooks().expiredNotices(userObjectId)).toBe(1);

    // Second call fails without re-notifying
    expect(failure(await hooks().run(facet, { userObjectId }, [["getCredits"]]))).toMatch(/expired|reconnect/i);
    expect(await hooks().expiredNotices(userObjectId)).toBe(1);
  });
});
