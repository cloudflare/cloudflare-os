/**
 * New-gatekeeper observer verification contract tests:
 * - Every read (including empty pages, cache hits, ticket reads, ChatCBI) reports `client/<clientId>`.
 * - Refused observations return nothing.
 * - `verifyObserverAccess` admits collaborators with a live connection to the SAME `clientId`,
 *   denies collaborators on a DIFFERENT `clientId`, and throws on revoked/expired/unreachable
 *   credentials or malformed subresource IDs.
 * - `getHistoricalSubresources()` returns `[]`, and `addObserver()`/`removeObserver()` are no-ops.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeCbiApi, TEAM_A, TEAM_B, failure, hooks, seedAccount, unwrap } from "./fake-cbinsights";
import type { CbiRequestTicket } from "../src/types";

const TEAM_A_SUBRESOURCE = `client/${TEAM_A.clientId}`;

afterEach(() => {
  vi.unstubAllGlobals();
});

async function teamABinding(fake: FakeCbiApi) {
  const { userObjectId } = await seedAccount(fake, TEAM_A);
  const props = { userObjectId };
  const facet = crypto.randomUUID();
  return {
    facet,
    props,
    run: (method: string, ...args: unknown[]) => hooks().run(facet, props, [[method, ...args]]),
    observations: async () => (await hooks().queueLog(facet)).observations,
    apply: (ids: number[]) => hooks().applyActions(facet, props, ids),
  };
}

describe("explicit subresource observations", () => {
  it("reports client/<clientId> on getCredits, lookupOrganizations (hit & empty), ticket reads, cache hits, and listRequests", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);

    unwrap(await cbi.run("getCredits"));
    unwrap(await cbi.run("lookupOrganizations", { names: ["Acme Robotics"] }));
    unwrap(await cbi.run("lookupOrganizations", { names: ["NoMatchCo"] }));

    // Paid firmographics -> approve -> read result -> repeat for cache hit -> read cached result -> listRequests
    const t1 = unwrap(await cbi.run("requestFirmographics", { orgIds: [42001] })) as CbiRequestTicket;
    unwrap(await cbi.run("getRequestResult", t1)); // pending read
    const { submitted } = await hooks().queueLog(cbi.facet);
    unwrap(await cbi.apply([submitted[0].actionId]));
    unwrap(await cbi.run("getRequestResult", t1)); // ready read
    const t2 = unwrap(await cbi.run("requestFirmographics", { orgIds: [42001] })) as CbiRequestTicket; // cache hit
    unwrap(await cbi.run("getRequestResult", t2)); // cached read
    unwrap(await cbi.run("listRequests"));
    unwrap(await cbi.run("getRequestResult", "action:999999")); // not_found read

    const obs = await cbi.observations();
    expect(obs.length).toBeGreaterThanOrEqual(8);
    for (const o of obs) {
      expect(o.subresources).toEqual([TEAM_A_SUBRESOURCE]);
    }
  });

  it("reports client/<clientId> on ChatCBI results", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);

    const ticket = unwrap(await cbi.run("askChatCbi", { message: "Summarize Acme Robotics" })) as CbiRequestTicket;
    const { submitted } = await hooks().queueLog(cbi.facet);
    unwrap(await cbi.apply([submitted[0].actionId]));
    unwrap(await cbi.run("getRequestResult", ticket));

    const obs = await cbi.observations();
    expect(obs).toHaveLength(1);
    expect(obs[0].subresources).toEqual([TEAM_A_SUBRESOURCE]);
  });

  it("returns nothing when an observation is refused", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);
    await hooks().refuseObservations(cbi.facet, true);
    const res = await cbi.run("lookupOrganizations", { names: ["Acme Robotics"] });
    expect("ok" in res).toBe(false);
    expect(failure(res)).toMatch(/refused/i);
  });
});

describe("verifyObserverAccess", () => {
  it("admits collaborators with a live connection to the same clientId and denies different clientId", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);

    const sameTeam = await seedAccount(fake, TEAM_A);
    const otherTeam = await seedAccount(fake, TEAM_B);

    const result = unwrap(
      await hooks().verifyObserverAccess(
        cbi.facet,
        cbi.props,
        [
          { id: "teammate-same-client", userObjectId: sameTeam.userObjectId },
          { id: "teammate-other-client", userObjectId: otherTeam.userObjectId },
        ],
        [TEAM_A_SUBRESOURCE],
      ),
    );
    expect(result).toEqual({ allowedObserverIds: ["teammate-same-client"] });
  });

  it("throws when a collaborator's credentials are revoked or CB Insights is unreachable", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);

    const revokedClient = { clientId: "revoked-client", clientSecret: "secret-r" };
    fake.addClient(revokedClient);
    const revokedAccount = await seedAccount(fake, revokedClient);
    fake.revokedClients.add(revokedClient.clientId);

    expect(
      failure(
        await hooks().verifyObserverAccess(
          cbi.facet,
          cbi.props,
          [{ id: "revoked-observer", userObjectId: revokedAccount.userObjectId }],
          [TEAM_A_SUBRESOURCE],
        ),
      ),
    ).toMatch(/expired|rejected/i);

    // Provider 503 outage also throws rather than silently returning false
    const healthyObserver = await seedAccount(fake, TEAM_A);
    fake.failNext.set("GET /v2/credits", { status: 503, body: { message: "Service unavailable" } });
    expect(
      failure(
        await hooks().verifyObserverAccess(
          cbi.facet,
          cbi.props,
          [{ id: "healthy-during-outage", userObjectId: healthyObserver.userObjectId }],
          [TEAM_A_SUBRESOURCE],
        ),
      ),
    ).toMatch(/Service unavailable|503/i);
  });

  it.each([
    "client/",
    "org/42001",
    "client/team-alpha-client/org/42001",
    "client/team%2dalpha",
    "",
  ])("rejects malformed or uncanonical subresource ID %j", async badId => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);
    const sameTeam = await seedAccount(fake, TEAM_A);

    expect(
      failure(
        await hooks().verifyObserverAccess(
          cbi.facet,
          cbi.props,
          [{ id: "same-team", userObjectId: sameTeam.userObjectId }],
          [TEAM_A_SUBRESOURCE, badId],
        ),
      ),
    ).toMatch(/subresource ID/i);
  });

  it("rejects an empty subresource list", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);
    const sameTeam = await seedAccount(fake, TEAM_A);

    expect(
      failure(
        await hooks().verifyObserverAccess(
          cbi.facet,
          cbi.props,
          [{ id: "same-team", userObjectId: sameTeam.userObjectId }],
          [],
        ),
      ),
    ).toMatch(/no subresources/i);
  });
});

describe("new-gatekeeper compatibility hooks", () => {
  it("returns [] from getHistoricalSubresources and treats addObserver/removeObserver as no-ops", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await teamABinding(fake);
    const otherTeam = await seedAccount(fake, TEAM_B);

    expect(unwrap(await hooks().getHistoricalSubresources(cbi.facet, cbi.props))).toEqual([]);
    unwrap(await hooks().addObserver(cbi.facet, cbi.props, "obs-1", otherTeam.userObjectId));
    unwrap(await hooks().removeObserver(cbi.facet, cbi.props, "obs-1"));
  });
});
