import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONNECT_FORM_NONCE_FIELD } from "@gadgets/gatekeeper-kit/connect-pages";
import type {
  AiUsageResult,
  AlphaSenseCompany,
  AlphaSenseSourceType,
  AlphaSenseWatchlist,
  GenSearchConversation,
  GenSearchRunResult,
  GenSearchThread,
  RequestOutcome,
  RequestReceipt,
  SearchDocumentsResult,
  SuperAnalystArtifactList,
  SuperAnalystBinaryContent,
  SuperAnalystFileList,
  SuperAnalystMessageList,
  SuperAnalystSession,
  SuperAnalystSessionList,
  WorkflowAgentExecutionResult,
  WorkflowAgentListResult,
} from "../src/types";
import {
  FakeAlphaSenseServer,
  USER_ALICE,
  USER_BOB,
  failure,
  testHooks,
  unwrap,
} from "./fake-alphasense";

const BASE = "http://localhost:8787/gatekeeper/alphasense";

function actionText(desc: unknown): string {
  return JSON.stringify(desc);
}

describe("AlphaSense free reads, credit-gated AI actions, error handling & branch conformance", () => {
  let fake: FakeAlphaSenseServer;
  let aliceAccountId: string;

  beforeEach(async () => {
    fake = new FakeAlphaSenseServer();
    aliceAccountId = await testHooks().seedAccount({
      clientId: USER_ALICE.clientId,
      clientSecret: USER_ALICE.clientSecret,
      apiKey: USER_ALICE.apiKey,
      refreshToken: USER_ALICE.ssoRefreshToken,
    });
  });

  afterEach(() => {
    fake.restore();
  });

  it("executes all free GraphQL & SuperAnalyst reads immediately with 0 paid mutations", async () => {
    const hooks = testHooks();
    const facet = `free-reads-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const run = (method: string, ...args: unknown[]) => hooks.run(facet, props, [[method, ...args]]);

    // 1. GraphQL free reads
    const search = unwrap(
      await run("searchDocuments", { filter: { keyword: { query: "Workers AI" } }, limit: 10 }),
    ) as SearchDocumentsResult;
    expect(search.totalCount).toBe(2);
    expect(search.documents[0]?.companyTicker).toBe("NET");
    expect(search.documents[0]?.snippets[0]?.text).toContain("Workers AI");

    const companies = unwrap(await run("lookupCompanies", "NET")) as AlphaSenseCompany[];
    expect(companies[0]?.id).toBe("100043");

    const watchlists = unwrap(await run("listWatchlists")) as AlphaSenseWatchlist[];
    expect(watchlists).toHaveLength(2);

    const sourceTypes = unwrap(await run("listSourceTypes")) as AlphaSenseSourceType[];
    expect(sourceTypes[0]?.id).toBe("10-K");

    const workflows = unwrap(await run("listWorkflowAgents")) as WorkflowAgentListResult;
    expect(workflows.agents[0]?.estimatedCredits).toBe(25);
    expect(workflows.agents[1]?.estimatedCredits).toBe(100);

    const usage = unwrap(await run("getAiUsage")) as AiUsageResult;
    expect(usage.totalCount).toBe(3);
    expect(usage.pageCredits).toBe(135);
    expect(usage.creditsByMode.DEEP_RESEARCH).toBe(100);

    const conv = unwrap(await run("getGenSearchConversation", "conv-1")) as GenSearchConversation;
    expect(conv.progress).toBe(1.0);

    const thread = unwrap(await run("getGenSearchThread", "conv-1")) as GenSearchThread;
    expect(thread.messages[0]?.prompt).toContain("Cloudflare");

    // 2. SuperAnalyst (Beta) free reads (verifying single URL-encoding of opaque IDs with `:`)
    const sessions = unwrap(await run("listSuperAnalystSessions")) as SuperAnalystSessionList;
    expect(sessions.sessions[0]?.id).toBe("session:alpha:1");

    const session = unwrap(await run("getSuperAnalystSession", "session:alpha:1")) as SuperAnalystSession;
    expect(session.status).toBe("completed");
    expect(fake.calls.some(c => c.path.includes("session%3Aalpha%3A1"))).toBe(true);

    const messages = unwrap(await run("listSuperAnalystMessages", "session:alpha:1")) as SuperAnalystMessageList;
    expect(messages.messages[0]?.parts[0]?.text).toBe("Analysis complete.");

    const artifacts = unwrap(await run("listSuperAnalystArtifacts", "session:alpha:1")) as SuperAnalystArtifactList;
    expect(artifacts.artifacts[0]?.id).toBe("artifact:doc:1");

    const artifactBin = unwrap(
      await run("downloadSuperAnalystArtifact", "artifact:doc:1"),
    ) as SuperAnalystBinaryContent;
    expect(new TextDecoder().decode(artifactBin.bytes)).toBe("EXCEL-BINARY");
    expect(artifactBin.filename).toBe("q4-model.xlsx");

    const files = unwrap(await run("listSuperAnalystFiles")) as SuperAnalystFileList;
    expect(files.files[0]?.id).toBe("file:pdf:9");

    const fileBin = unwrap(await run("downloadSuperAnalystFile", "file:pdf:9")) as SuperAnalystBinaryContent;
    expect(new TextDecoder().decode(fileBin.bytes)).toBe("PDF-BYTES");

    expect(fake.paidMutationCalls()).toHaveLength(0);
    expect((await hooks.queueLog(facet)).submitted).toHaveLength(0);
  });

  it("gates GenSearch with credit cost + live org spend on approval card, executes on approval, and blocks on reject", async () => {
    const hooks = testHooks();
    const facet = `gensearch-gate-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const run = (method: string, ...args: unknown[]) => hooks.run(facet, props, [[method, ...args]]);

    // No action is auto-approvable.
    expect(unwrap(await hooks.getAutoApprovableActions(facet, props))).toEqual([]);

    // Reject mutually exclusive filters + documents eagerly.
    const badErr = failure(
      await run("requestGenSearch", {
        prompt: "Compare margins",
        filters: { companies: ["100043"] },
        documents: ["doc-1"],
      }),
    );
    expect(badErr).toMatch(/mutually exclusive/i);

    // 1. Submit Deep Research (100 credits)
    const receipt = unwrap(
      await run("requestGenSearch", {
        prompt: "Analyze Cloudflare competitive moat in SASE",
        mode: "deepResearch",
        useWebSearch: true,
      }),
    ) as RequestReceipt;
    expect(receipt.status).toBe("pending");
    expect(receipt.estimatedCredits).toBe(100);

    // Zero paid mutations have fired before approval.
    expect(fake.paidMutationCalls()).toHaveLength(0);

    const { submitted } = await hooks.queueLog(facet);
    expect(submitted).toHaveLength(1);
    const first = submitted[0]!;
    expect(first.description.autoApprovable).toBe(false);
    expect(first.description.title).toContain("deepResearch");
    expect(first.description.title).toContain("100 credits");
    // Approval card includes exact cost AND live 30-day org credit spend from aiUsage.
    const text = actionText(first.description);
    expect(text).toContain("100 AI credits");
    expect(text).toContain("135 credits spent across 3 org AI run(s)");
    expect(text).toContain("Admin Credit Usage Dashboard");

    // 2. Approve & apply -> executes mutation and stores conversationId.
    const applyRes = unwrap(await hooks.applyActions(facet, props, [first.actionId]));
    expect(applyRes.applied).toEqual([first.actionId]);
    expect(fake.paidMutationCalls()).toHaveLength(1);

    const outcome = unwrap(await run("getRequestResult", receipt.ticket)) as RequestOutcome;
    expect(outcome.status).toBe("completed");
    expect((outcome.data as GenSearchRunResult).conversationId).toMatch(/^conv-deepResearch-/);
    expect((outcome.data as GenSearchRunResult).estimatedCredits).toBe(100);

    // 3. Submit a second query and REJECT it -> never hits AlphaSense.
    const receipt2 = unwrap(
      await run("requestGenSearch", { prompt: "Quick earnings recap", mode: "fast" }),
    ) as RequestReceipt;
    const { submitted: submitted2 } = await hooks.queueLog(facet);
    const id2 = submitted2[submitted2.length - 1]!.actionId;
    unwrap(await hooks.rejectAction(facet, props, id2));
    expect(fake.paidMutationCalls()).toHaveLength(1);

    const outcome2 = unwrap(await run("getRequestResult", receipt2.ticket)) as RequestOutcome;
    expect(outcome2.status).toBe("rejected");
  });

  it("looks up Workflow Agent mode & cost for approval card and gracefully degrades when aiUsage beta is off", async () => {
    const hooks = testHooks();
    const facet = `workflow-gate-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const run = (method: string, ...args: unknown[]) => hooks.run(facet, props, [[method, ...args]]);

    fake.disableAiUsageBeta = true;

    const receipt = unwrap(await run("requestWorkflowAgent", { agentId: "wf-comp-01" })) as RequestReceipt;
    expect(receipt.estimatedCredits).toBe(25);
    expect(fake.paidMutationCalls()).toHaveLength(0);

    const { submitted } = await hooks.queueLog(facet);
    const card = submitted[0]!;
    expect(card.description.title).toContain("Competitive Earnings Tear-Sheet");
    const text = actionText(card.description);
    expect(text).toContain("25 AI credits");
    expect(text).toContain("aiUsage Credit Usage API beta not enabled");

    const applyRes = unwrap(await hooks.applyActions(facet, props, [card.actionId]));
    expect(applyRes.applied).toEqual([card.actionId]);

    const outcome = unwrap(await run("getRequestResult", receipt.ticket)) as RequestOutcome;
    expect(outcome.status).toBe("completed");
    expect((outcome.data as WorkflowAgentExecutionResult).agentName).toBe("Competitive Earnings Tear-Sheet");
    expect((outcome.data as WorkflowAgentExecutionResult).conversationId).toMatch(/^wf-conv-/);
  });

  it("gates SuperAnalyst session creation, follow-ups, and cancellation with proper 409 / 500 error classification", async () => {
    const hooks = testHooks();
    const facet = `superanalyst-gate-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const run = (method: string, ...args: unknown[]) => hooks.run(facet, props, [[method, ...args]]);

    // 1. Create SuperAnalyst session
    const rCreate = unwrap(
      await run("requestSuperAnalystSession", { prompt: "Build a margin bridge for NET", model: "superanalyst-v1" }),
    ) as RequestReceipt;
    expect(fake.paidMutationCalls()).toHaveLength(0);

    let log = await hooks.queueLog(facet);
    const createCard = log.submitted[0]!;
    expect(actionText(createCard.description)).toContain("SuperAnalyst (Beta)");
    expect(actionText(createCard.description)).toContain("cannot be deleted");
    unwrap(await hooks.applyActions(facet, props, [createCard.actionId]));

    const created = unwrap(await run("getRequestResult", rCreate.ticket)) as RequestOutcome;
    expect(created.status).toBe("completed");
    const newSessionId = (created.data as SuperAnalystSession).id;
    expect(newSessionId).toMatch(/^session:new:/);

    // 2. Follow-up hitting 409 SESSION_BUSY -> terminal ActionApplyError (outcome known: did NOT start)
    fake.nextSuperAnalyst409Count = 1;
    const rFollow409 = unwrap(
      await run("requestSuperAnalystFollowUp", { sessionId: newSessionId, prompt: "Add peer multiples" }),
    ) as RequestReceipt;
    log = await hooks.queueLog(facet);
    const id409 = log.submitted[log.submitted.length - 1]!.actionId;
    const res409 = unwrap(await hooks.applyActions(facet, props, [id409]));
    expect(res409.failed).toBeDefined();
    expect(res409.failed?.outcomeUnknown).toBeFalsy();
    const out409 = unwrap(await run("getRequestResult", rFollow409.ticket)) as RequestOutcome;
    expect(out409.status).toBe("failed");
    expect(out409.error).toContain("SESSION_BUSY");

    // 3. Follow-up hitting 500 -> ActionOutcomeUnknownError (never auto-replay credit spend!)
    fake.nextSuperAnalyst500Count = 1;
    unwrap(await run("requestSuperAnalystFollowUp", { sessionId: newSessionId, prompt: "Retry multiples" }));
    log = await hooks.queueLog(facet);
    const id500 = log.submitted[log.submitted.length - 1]!.actionId;
    const res500 = unwrap(await hooks.applyActions(facet, props, [id500]));
    expect(res500.failed).toBeDefined();
    expect(res500.failed?.outcomeUnknown).toBe(true);

    // 4. Cancel running turn
    const rCancel = unwrap(await run("cancelSuperAnalystTurn", { sessionId: newSessionId })) as RequestReceipt;
    log = await hooks.queueLog(facet);
    const idCancel = log.submitted[log.submitted.length - 1]!.actionId;
    const resCancel = unwrap(await hooks.applyActions(facet, props, [idCancel]));
    expect(resCancel.applied).toEqual([idCancel]);
    const outCancel = unwrap(await run("getRequestResult", rCancel.ticket)) as RequestOutcome;
    expect(outCancel.status).toBe("completed");
  });

  it("treats CREDIT_LIMIT_EXHAUSTED as terminal (known not started) and GraphQL 500 as outcomeUnknown", async () => {
    const hooks = testHooks();
    const facet = `gql-errors-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const run = (method: string, ...args: unknown[]) => hooks.run(facet, props, [[method, ...args]]);

    // 1. CREDIT_LIMIT_EXHAUSTED (HTTP 200 GraphQL error) -> known not started
    fake.creditLimitExhausted = true;
    unwrap(await run("requestGenSearch", { prompt: "Deep check", mode: "deepResearch" }));
    let log = await hooks.queueLog(facet);
    const idCredit = log.submitted[log.submitted.length - 1]!.actionId;
    const resCredit = unwrap(await hooks.applyActions(facet, props, [idCredit]));
    expect(resCredit.failed).toBeDefined();
    expect(resCredit.failed?.outcomeUnknown).toBeFalsy();

    // 2. GraphQL 500 on start mutation -> outcomeUnknown
    fake.creditLimitExhausted = false;
    unwrap(await run("requestGenSearch", { prompt: "Auto check", mode: "auto" }));
    log = await hooks.queueLog(facet);
    const id500 = log.submitted[log.submitted.length - 1]!.actionId;
    fake.nextGql500Count = 1;
    const res500 = unwrap(await hooks.applyActions(facet, props, [id500]));
    expect(res500.failed).toBeDefined();
    expect(res500.failed?.outcomeUnknown).toBe(true);
  });

  it("fences pending credit-spending actions across an account reconnect", async () => {
    const hooks = testHooks();
    const facet = `reconnect-fence-${crypto.randomUUID()}`;
    const props = { userObjectId: aliceAccountId };
    const run = (method: string, ...args: unknown[]) => hooks.run(facet, props, [[method, ...args]]);

    unwrap(await run("requestGenSearch", { prompt: "Before reconnect", mode: "fast" }));
    const { submitted } = await hooks.queueLog(facet);
    const actionId = submitted[0]!.actionId;

    // Reconnect account to Bob (new connection generation).
    const nonce = "9".repeat(64);
    await hooks.prepareReconnect(aliceAccountId, nonce);
    const formHtml = await (await SELF.fetch(`${BASE}/${aliceAccountId}/${nonce}`)).text();
    const formNonce = new RegExp(`name="${CONNECT_FORM_NONCE_FIELD}"[^>]*value="([^"]+)"`).exec(formHtml)![1]!;
    const handoffHtml = await (
      await SELF.fetch(`${BASE}/${aliceAccountId}/credentials`, {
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
      })
    ).text();
    const stageId = /var ticket = "([^"]+)";/.exec(handoffHtml)![1]!;
    unwrap(await hooks.commitReconnect(aliceAccountId, stageId));

    // Applying the stale action fails cleanly at the authority fence without hitting AlphaSense.
    const res = unwrap(await hooks.applyActions(facet, props, [actionId]));
    expect(res.applied).toEqual([]);
    expect(res.failed).toBeDefined();
    expect(fake.paidMutationCalls()).toHaveLength(0);
  });

  it("passes the full @gadgets/gatekeeper-kit branch conformance harness", async () => {
    const hooks = testHooks();
    const results = await hooks.runBranchConformance({ userObjectId: aliceAccountId });
    expect(results.length).toBeGreaterThan(0);
    const failures = results.filter(r => r.error !== undefined);
    expect(failures).toEqual([]);
  });
});
