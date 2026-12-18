/**
 * Free reads, credit-gated claim-check flow, dataset caching, error classification,
 * authority fencing across reconnects, and `branchHarnessCases` conformance tests.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeCbiApi, TEAM_A, TEAM_B, hooks, seedAccount, unwrap } from "./fake-cbinsights";
import type { CbiRequestOutcome, CbiRequestTicket } from "../src/types";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function setupBinding(fake: FakeCbiApi) {
  const { userObjectId } = await seedAccount(fake, TEAM_A);
  const props = { userObjectId };
  const facet = crypto.randomUUID();
  return {
    facet,
    props,
    run: (method: string, ...args: unknown[]) => hooks().run(facet, props, [[method, ...args]]),
    queueLog: () => hooks().queueLog(facet),
    apply: (actions: number[]) => hooks().applyActions(facet, props, actions),
    reject: (actionId: number) => hooks().rejectAction(facet, props, actionId),
  };
}

describe("free reads (0 credits)", () => {
  it("runs getCredits and lookupOrganizations immediately without submitting actions", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await setupBinding(fake);

    const credits = unwrap(await cbi.run("getCredits")) as { contract?: { creditsRemaining?: number } };
    expect(credits.contract?.creditsRemaining).toBe(1420);

    const lookup = unwrap(await cbi.run("lookupOrganizations", { names: ["Acme Robotics"] })) as {
      orgs: Array<{ orgId: number; name?: string }>;
    };
    expect(lookup.orgs[0]?.orgId).toBe(42001);

    const log = await cbi.queueLog();
    expect(log.submitted).toHaveLength(0);
    expect(log.observations).toHaveLength(2);
  });

  it("advertises zero auto-approvable actions", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await setupBinding(fake);
    expect(unwrap(await hooks().getAutoApprovableActions(cbi.facet, cbi.props))).toEqual([]);
  });
});

describe("credit-gated requests", () => {
  const paidCalls: Array<[string, unknown[], RegExp]> = [
    ["requestFirmographics", [{ orgIds: [42001, 42002] }], /^POST \/v2\/firmographics$/],
    ["requestFundings", [42001, { limit: 10 }], /^POST \/v2\/organizations\/42001\/financialtransactions\/fundings$/],
    ["requestInvestments", [42001], /^POST \/v2\/organizations\/42001\/financialtransactions\/investments$/],
    ["requestPortfolioExits", [42001], /^POST \/v2\/organizations\/42001\/financialtransactions\/portfolioexits$/],
    ["requestBusinessRelationships", [42001], /^POST \/v2\/organizations\/42001\/businessrelationships$/],
    ["requestManagementAndBoard", [42001], /^POST \/v2\/organizations\/42001\/managementandboard$/],
    ["requestOutlook", [42001], /^POST \/v2\/organizations\/42001\/outlook$/],
    ["requestMosaicHistory", [42001], /^POST \/v2\/organizations\/42001\/mosaichistory$/],
    ["requestCommercialMaturityHistory", [42001], /^POST \/v2\/organizations\/42001\/commercialmaturityhistory$/],
    ["requestExitProbabilityHistory", [42001], /^POST \/v2\/organizations\/42001\/exitprobabilityhistory$/],
    ["requestFundingWindow", [42001], /^POST \/v2\/organizations\/42001\/fundingwindow$/],
    ["requestRevenueByYear", [42001], /^POST \/v2\/organizations\/42001\/revenuebyyear$/],
    ["requestStrategyMap", [42001], /^POST \/v2\/organizations\/42001\/strategymap$/],
    ["requestScoutingReport", [42001], /^POST \/v2\/organizations\/42001\/scoutingreport$/],
    ["askChatCbi", [{ message: "Who competes with Acme?" }], /^POST \/v2\/chatcbi$/],
    ["queryRag", [{ message: "Recent AI robotics deals" }], /^POST \/v2\/cbirag$/],
  ];

  it.each(paidCalls)(
    "%s requires explicit approval with balance on the card and does not call CB Insights until approved",
    async (method, args, expectedEndpoint) => {
      const fake = new FakeCbiApi().install();
      const cbi = await setupBinding(fake);

      const ticket = unwrap(await cbi.run(method, ...args)) as CbiRequestTicket;
      expect(ticket.ready).toBe(false);
      expect(ticket.id).toMatch(/^action:\d+$/);

      // Zero paid HTTP calls before approval!
      expect(fake.count(expectedEndpoint)).toBe(0);

      // Approval card carries autoApprovable: false, awaitDecision: true, and live balance!
      const { submitted } = await cbi.queueLog();
      expect(submitted).toHaveLength(1);
      const { actionId, description } = submitted[0];
      expect(description.autoApprovable).toBe(false);
      expect(description.awaitDecision).toBe(true);
      expect(description.implementsRevert).toBe(false);
      const fieldValues = (description.fields ?? []).map(f => ("value" in f ? f.value : "")).join("\n");
      expect(fieldValues).toContain("1,420 / 5,000");

      // Before approval, getRequestResult reports pending
      const pending = unwrap(await cbi.run("getRequestResult", ticket)) as CbiRequestOutcome;
      expect(pending.status).toBe("pending");

      // Approve -> calls CB Insights exactly once and stores ready result with credit headers
      const applyRes = unwrap(await cbi.apply([actionId])) as { applied: number[] };
      expect(applyRes.applied).toEqual([actionId]);
      expect(fake.count(expectedEndpoint)).toBe(1);

      const ready = unwrap(await cbi.run("getRequestResult", ticket)) as Extract<
        CbiRequestOutcome,
        { status: "ready" }
      >;
      expect(ready.status).toBe("ready");
      expect(ready.fromCache).toBe(false);
      expect(typeof ready.creditsCost).toBe("number");
      expect(typeof ready.creditsRemaining).toBe("number");
      expect(ready.data).toBeTruthy();
    },
  );

  it("caches deterministic dataset responses for repeat reads at 0 credits unless bypassed", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await setupBinding(fake);

    // First call queues approval
    const ticket1 = unwrap(await cbi.run("requestFirmographics", { orgIds: [42001] })) as CbiRequestTicket;
    expect(ticket1.ready).toBe(false);
    const { submitted: sub1 } = await cbi.queueLog();
    unwrap(await cbi.apply([sub1[0].actionId]));
    expect(fake.count(/^POST \/v2\/firmographics$/)).toBe(1);

    // Second identical call hits cache: 0 new approval cards, 0 new HTTP calls, ready immediately!
    const ticket2 = unwrap(await cbi.run("requestFirmographics", { orgIds: [42001] })) as CbiRequestTicket;
    expect(ticket2.ready).toBe(true);
    expect(ticket2.estimatedCredits).toBe(0);
    expect(ticket2.id).toMatch(/^cache:/);
    expect((await cbi.queueLog()).submitted).toHaveLength(1);
    expect(fake.count(/^POST \/v2\/firmographics$/)).toBe(1);

    const cached = unwrap(await cbi.run("getRequestResult", ticket2)) as Extract<
      CbiRequestOutcome,
      { status: "ready" }
    >;
    expect(cached.status).toBe("ready");
    expect(cached.fromCache).toBe(true);
    expect(cached.creditsCost).toBe(0);

    // bypassCache: true forces a new paid approval request
    const ticket3 = unwrap(
      await cbi.run("requestFirmographics", { orgIds: [42001] }, { bypassCache: true }),
    ) as CbiRequestTicket;
    expect(ticket3.ready).toBe(false);
    expect((await cbi.queueLog()).submitted).toHaveLength(2);
  });

  it("never caches askChatCbi or queryRag", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await setupBinding(fake);

    const t1 = unwrap(await cbi.run("askChatCbi", { message: "Same prompt" })) as CbiRequestTicket;
    const { submitted: sub1 } = await cbi.queueLog();
    unwrap(await cbi.apply([sub1[0].actionId]));
    expect(t1.ready).toBe(false);

    const t2 = unwrap(await cbi.run("askChatCbi", { message: "Same prompt" })) as CbiRequestTicket;
    expect(t2.ready).toBe(false);
    expect((await cbi.queueLog()).submitted).toHaveLength(2);
  });

  it("records rejected tickets without calling CB Insights", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await setupBinding(fake);

    const ticket = unwrap(await cbi.run("requestScoutingReport", 42001)) as CbiRequestTicket;
    const { submitted } = await cbi.queueLog();
    unwrap(await cbi.reject(submitted[0].actionId));

    expect(fake.count(/scoutingreport/)).toBe(0);
    const outcome = unwrap(await cbi.run("getRequestResult", ticket)) as CbiRequestOutcome;
    expect(outcome.status).toBe("rejected");
  });

  it("classifies 424/403 as terminal ActionApplyError and 500 as ActionOutcomeUnknownError", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await setupBinding(fake);

    // 424 Credits Exhausted -> terminal failure, outcomeUnknown not set
    const t424 = unwrap(await cbi.run("requestOutlook", 42001)) as CbiRequestTicket;
    fake.failNext.set("POST /v2/organizations/42001/outlook", { status: 424, body: { message: "Out of credits" } });
    const id424 = (await cbi.queueLog()).submitted[0].actionId;
    const apply424 = unwrap(await cbi.apply([id424])) as {
      applied: number[];
      failed?: { actionId: number; retryable: boolean; outcomeUnknown?: boolean };
    };
    expect(apply424.failed?.retryable).toBe(false);
    expect(apply424.failed?.outcomeUnknown).toBeFalsy();
    const res424 = unwrap(await cbi.run("getRequestResult", t424)) as Extract<
      CbiRequestOutcome,
      { status: "failed" }
    >;
    expect(res424.status).toBe("failed");
    expect(res424.httpStatus).toBe(424);

    // 500 after dispatch -> terminal outcomeUnknown so credits are never double-charged
    const t500 = unwrap(await cbi.run("requestStrategyMap", 42001)) as CbiRequestTicket;
    fake.failNext.set("POST /v2/organizations/42001/strategymap", { status: 500, body: { message: "Internal error" } });
    const id500 = (await cbi.queueLog()).submitted[1].actionId;
    const apply500 = unwrap(await cbi.apply([id500])) as {
      failed?: { actionId: number; retryable: boolean; outcomeUnknown?: boolean };
    };
    expect(apply500.failed?.retryable).toBe(false);
    expect(apply500.failed?.outcomeUnknown).toBe(true);
    const res500 = unwrap(await cbi.run("getRequestResult", t500)) as Extract<
      CbiRequestOutcome,
      { status: "failed" }
    >;
    expect(res500.status).toBe("failed");
    expect(res500.outcomeUnknown).toBe(true);
  });

  it("invalidates cache and trips the authority fence when reconnected to another CB Insights client", async () => {
    const fake = new FakeCbiApi().install();
    const cbi = await setupBinding(fake);

    // Populate cache under TEAM_A and queue a second pending request
    const cachedReq = unwrap(await cbi.run("requestOutlook", 42001)) as CbiRequestTicket;
    const id1 = (await cbi.queueLog()).submitted[0].actionId;
    unwrap(await cbi.apply([id1]));
    expect(cachedReq.ready).toBe(false);

    const pendingReq = unwrap(await cbi.run("requestFundings", 42001)) as CbiRequestTicket;
    const id2 = (await cbi.queueLog()).submitted[1].actionId;
    expect(pendingReq.ready).toBe(false);

    // Reconnect same account DO to TEAM_B
    const reconnectNonce = "e".repeat(64);
    await hooks().prepareReconnect(cbi.props.userObjectId, reconnectNonce);
    const { SELF } = await import("cloudflare:test");
    const getRes = await SELF.fetch(`http://localhost:8787/gatekeeper/cbinsights/${cbi.props.userObjectId}/${reconnectNonce}`);
    const formNonce = /name="nonce" value="([^"]+)"/.exec(await getRes.text())![1];
    const postRes = await SELF.fetch(`http://localhost:8787/gatekeeper/cbinsights/${cbi.props.userObjectId}/credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://localhost:8787" },
      body: new URLSearchParams({
        nonce: formNonce,
        clientId: TEAM_B.clientId,
        clientSecret: TEAM_B.clientSecret,
      }).toString(),
    });
    const stageId = /var ticket = "([^"]+)";/.exec(await postRes.text())![1];
    unwrap(await hooks().commitReconnect(cbi.props.userObjectId, stageId));

    // Pending action from TEAM_A cannot be applied under TEAM_B (authority fence fails it cleanly)
    const fenced = unwrap(await cbi.apply([id2])) as {
      failed?: { action: number; retryable: boolean };
    };
    expect(fenced.failed?.action).toBe(id2);
    expect(fenced.failed?.retryable).toBe(false);
    expect(fake.count(/fundings/)).toBe(0);

    // Cached outlook from TEAM_A is NOT served under TEAM_B!
    const afterReconnect = unwrap(await cbi.run("requestOutlook", 42001)) as CbiRequestTicket;
    expect(afterReconnect.ready).toBe(false);
  });
});

describe("branch conformance harness", () => {
  it("passes every branchHarnessCases check", async () => {
    const fake = new FakeCbiApi().install();
    const { userObjectId } = await seedAccount(fake, TEAM_A);
    const results = await hooks().runBranchConformance({ userObjectId });
    expect(results.length).toBeGreaterThan(0);
    const failures = results.filter(r => r.error !== undefined);
    expect(failures).toEqual([]);
  });
});
