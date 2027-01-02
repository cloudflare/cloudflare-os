import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatUserSubresourceId } from "../src/alphasense";
import {
  FakeAlphaSenseServer,
  USER_ALICE,
  USER_BOB,
  failure,
  testHooks,
  unwrap,
} from "./fake-alphasense";

describe("AlphaSense explicit subresource observations & observer access verification", () => {
  let fake: FakeAlphaSenseServer;
  let aliceAccountId: string;
  let bobAccountId: string;

  beforeEach(async () => {
    fake = new FakeAlphaSenseServer();
    aliceAccountId = await testHooks().seedAccount({
      clientId: USER_ALICE.clientId,
      clientSecret: USER_ALICE.clientSecret,
      apiKey: USER_ALICE.apiKey,
      refreshToken: USER_ALICE.ssoRefreshToken,
    });
    bobAccountId = await testHooks().seedAccount({
      clientId: USER_BOB.clientId,
      clientSecret: USER_BOB.clientSecret,
      apiKey: USER_BOB.apiKey,
      refreshToken: USER_BOB.ssoRefreshToken,
    });
  });

  afterEach(() => {
    fake.restore();
  });

  it("reports explicit user/<userId> subresources on every read, including empty results and ticket lookups", async () => {
    const hooks = testHooks();
    const facet = `obs-reads-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const expectedSub = formatUserSubresourceId(USER_ALICE.userId);
    const run = (method: string, ...args: unknown[]) => hooks.run(facet, props, [[method, ...args]]);

    unwrap(await run("searchDocuments", { filter: { keyword: { query: "__EMPTY__" } } }));
    unwrap(await run("listWatchlists"));
    unwrap(await run("listSuperAnalystSessions"));
    unwrap(await run("getRequestResult", "action:999"));
    unwrap(await run("listRequests"));

    const { observations } = await hooks.queueLog(facet);
    expect(observations.length).toBe(5);
    for (const obs of observations) {
      expect(obs.subresources).toEqual([expectedSub]);
    }
  });

  it("refuses reads without leaking data when authorizeObservation rejects", async () => {
    const hooks = testHooks();
    const facet = `obs-deny-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };

    await hooks.refuseObservations(facet, true);
    const res = await hooks.run(facet, props, [["listWatchlists"]]);
    expect("ok" in res).toBe(false);
    expect(failure(res)).toMatch(/refused/i);
  });

  it("verifyObserverAccess admits same user, denies different user, and fails closed on expired/503/malformed inputs", async () => {
    const hooks = testHooks();
    const facet = `obs-verify-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const aliceSub = formatUserSubresourceId(USER_ALICE.userId);

    // Another live connection for Alice is admitted; Bob is denied.
    const aliceSecondId = await hooks.seedAccount({
      clientId: USER_ALICE.clientId,
      clientSecret: USER_ALICE.clientSecret,
      apiKey: USER_ALICE.apiKey,
      refreshToken: USER_ALICE.ssoRefreshToken,
    });

    const verified = unwrap(
      await hooks.verifyObserverAccess(
        facet,
        props,
        [
          { id: "obs-alice", userObjectId: aliceSecondId },
          { id: "obs-bob", userObjectId: bobAccountId },
        ],
        [aliceSub],
      ),
    );
    expect(verified.allowedObserverIds).toEqual(["obs-alice"]);

    // Malformed / uncanonical / empty subresource IDs throw (fail closed).
    expect(
      failure(await hooks.verifyObserverAccess(facet, props, [{ id: "obs-alice", userObjectId: aliceSecondId }], [])),
    ).toMatch(/at least one subresource/i);
    expect(
      failure(
        await hooks.verifyObserverAccess(facet, props, [{ id: "obs-alice", userObjectId: aliceSecondId }], ["client/foo"]),
      ),
    ).toMatch(/Invalid AlphaSense subresource ID/);

    // Expired collaborator credentials fail closed (excluded / throws, never falsely admitted).
    fake.invalidateTokensFor(USER_ALICE.userId);
    fake.revokeSsoRefreshFor.add(USER_ALICE.userId);
    const expiredOutcome = await hooks.verifyObserverAccess(
      facet,
      props,
      [{ id: "obs-alice", userObjectId: aliceSecondId }],
      [aliceSub],
    );
    if ("ok" in expiredOutcome) {
      expect(expiredOutcome.ok.allowedObserverIds).toEqual([]);
    }
    fake.revokeSsoRefreshFor.delete(USER_ALICE.userId);

    // Upstream 503 fails closed (never admits during outage).
    const freshAliceId = await hooks.seedAccount({
      clientId: USER_ALICE.clientId,
      clientSecret: USER_ALICE.clientSecret,
      apiKey: USER_ALICE.apiKey,
      refreshToken: USER_ALICE.ssoRefreshToken,
    });
    fake.unavailable503 = true;
    const outageOutcome = await hooks.verifyObserverAccess(
      facet,
      props,
      [{ id: "obs-alice", userObjectId: freshAliceId }],
      [aliceSub],
    );
    if ("ok" in outageOutcome) {
      expect(outageOutcome.ok.allowedObserverIds).toEqual([]);
    }
    fake.unavailable503 = false;

    // Historical subresources returns [] and addObserver/removeObserver are no-ops.
    expect(unwrap(await hooks.getHistoricalSubresources(facet, props))).toEqual([]);
    unwrap(await hooks.addObserver(facet, props, "obs-1", bobAccountId));
    unwrap(await hooks.removeObserver(facet, props, "obs-1"));
  });
});
