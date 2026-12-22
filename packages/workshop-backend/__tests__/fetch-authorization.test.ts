import { afterAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import type { OverseerDurableObject } from "../src/overseer.js";

let doCounter = 0;

// Runs `fn` against a fresh workspace whose admin settings are `config`, restricted if `restricted`.
async function inOverseer(
    config: { restrictedWebFetchHosts?: string[]; restrictedWebFetchApprovals?: boolean },
    restricted: boolean, fn: (impl: any) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`fetch-authorization-${++doCounter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    // (Bracket access reaches the private field.)
    let impl = instance["impl"] as any;
    impl.ownerId = "owner";
    impl.env = { ...impl.env, BLUEPRINTS: { get: async () => JSON.stringify(config) } };
    impl.storage.containsRestrictedData.put(restricted);
    await fn(impl);
  });
}

const AGENT = { from: "agent", chatId: 1 } as const;

// A fetcher is kept by whatever code it was handed to, and a rollback puts the fetch policy back
// with everything else: a workspace restored to before it observed restricted data no longer
// knows that it did, while the code holding the fetcher may still hold that data.
describe("a fetcher minted before the workspace was rolled back", () => {
  const GADGET = { from: "gadget", gadgetId: 2 } as const;
  const URL = "https://example.com/";
  const REFUSED = { allowed: false, message: expect.stringContaining("restored to an earlier time") };
  const ALLOWED = { allowed: true, restricted: false, approved: false };

  // Runs `fn` on the workspace's object, whose owner's account says it was last rolled back at
  // `rolledBack` (a time relative to when this instance started), never, or cannot say.
  async function withFetchers(rolledBack: number | undefined,
      fn: (instance: any, impl: any, at: (since: number) => number) => Promise<void>) {
    let stub = env.TEST_OVERSEER.getByName(`fetch-authorization-${++doCounter}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"] as any;
      impl.ownerId = "owner";
      impl.env = { ...impl.env, BLUEPRINTS: { get: async () => "{}" } };
      let at = (since: number) => impl.streamGeneration + since;
      vi.spyOn(impl, "rolledBackAt")
          .mockResolvedValue(rolledBack === undefined || rolledBack === 0 ? rolledBack : at(rolledBack));
      await fn(instance, impl, at);
    });
  }

  it("is refused, and one minted since is not", async () => {
    await withFetchers(-30_000, async (instance, impl, at) => {
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL, at(-60_000)))
          .toEqual(REFUSED);
      // From before fetchers said when they were minted.
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL)).toEqual(REFUSED);
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL, at(-10_000)))
          .toEqual(ALLOWED);
      // One this instance minted came back with no rollback, and its owner's account is not
      // asked about it.
      impl.rolledBackAt.mockClear();
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL, at(0))).toEqual(ALLOWED);
      expect(impl.rolledBackAt).not.toHaveBeenCalled();
    });
  });

  it("is allowed in a workspace never rolled back, and refused while it cannot tell", async () => {
    await withFetchers(0, async (instance, _impl, at) => {
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL, at(-60_000)))
          .toEqual(ALLOWED);
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL)).toEqual(ALLOWED);
    });
    await withFetchers(undefined, async (instance, _impl, at) => {
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL, at(-60_000)))
          .toEqual(REFUSED);
    });
  });

  // As the code that kept it uses it. A gatekeeper's fetcher sends a request to a trusted host
  // without asking the workspace (see trustedHostAuthorizer()): the admin's list allows it, and
  // not the workspace's fetch policy, which is what a rollback puts back.
  it("is refused through fetch() wherever the workspace is asked, which it is not about a " +
      "trusted host", async () => {
    await withFetchers(-30_000, async (_instance, impl, at) => {
      using sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok"));
      let asked = vi.spyOn(impl, "authorizeFetch");
      let fetcher = impl.ctx.exports.FetchLoopback({ props: {
        overseerId: impl.ctx.id.toString(), caller: GADGET, agentDriven: false,
        trustedHosts: ["docs.example.com"], mintedAt: at(-60_000),
      } });

      let response = await fetcher.fetch("https://other.example/");
      expect(response.status).toBe(403);
      expect(response.headers.get("cloudflare-os-fetch-refused")).toBe("denied");
      expect(await response.text()).toMatch(/restored to an earlier time/);
      // Refused for its age, before the policy was read.
      expect(asked).not.toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();

      response = await fetcher.fetch("https://docs.example.com/page");
      expect(await response.text()).toBe("ok");
      expect(sent).toHaveBeenCalledTimes(1);
      expect(asked).not.toHaveBeenCalled();
    });
  });

  it("says when it was minted, and a deleted workspace's is refused as deleted", async () => {
    await withFetchers(-30_000, async (instance, impl, at) => {
      using minted = vi.spyOn(impl.ctx.exports, "FetchLoopback").mockReturnValue("fetcher");
      let before = Date.now();
      expect(impl.makeFetchLoopback(GADGET, { agentDriven: false })).toBe("fetcher");
      let [[{ props }]] = minted.mock.calls as any;
      expect(props).toMatchObject({ caller: GADGET, agentDriven: false });
      expect(props.mintedAt).toBeGreaterThanOrEqual(before);

      impl.ownerId = undefined;
      expect(await instance.authorizeFetch(GADGET, undefined, "GET", URL, at(-60_000)))
          .toEqual({ allowed: false, message: "Workspace has been deleted." });
    });
  });
});

describe("OverseerImpl.authorizeFetch", () => {
  it("allows any public host in an unrestricted workspace, and records the request", async () => {
    await inOverseer({}, false, async impl => {
      let before = impl.storage.nextActionId.get();
      expect(await impl.authorizeFetch(AGENT, undefined, "HEAD", "https://example.com/a?q=1"))
          .toEqual({ allowed: true, restricted: false, approved: false });
      expect(impl.storage.actions.get(before)).toMatchObject({
        type: "observation", state: "approved", caller: AGENT,
        resourceUrl: "https://example.com/a?q=1",
        description: { title: "Fetched example.com", description: "HEAD `https://example.com/a?q=1`" },
      });
    });
  });

  it("allows only the trusted hosts once restricted, recording only what it allows", async () => {
    await inOverseer({ restrictedWebFetchHosts: ["docs.example.com"] }, true, async impl => {
      let gadget = { from: "gadget", gadgetId: 2 };
      expect(await impl.authorizeFetch(gadget, undefined, "GET", "https://docs.example.com/"))
          .toEqual({ allowed: true, restricted: true, approved: false });
      let before = impl.storage.nextActionId.get();
      for (let [url, message] of [
        ["https://other.example/", /may only fetch from docs\.example\.com/],
        ["https://docs.example.com/?q=secret", /query string/],
      ] as const) {
        expect(await impl.authorizeFetch(gadget, undefined, "GET", url))
            .toEqual({ allowed: false, message: expect.stringMatching(message) });
      }
      expect(impl.storage.nextActionId.get()).toBe(before);
    });
  });

  it("asks the user only on an agent's behalf where approvals are on", async () => {
    await inOverseer({ restrictedWebFetchApprovals: true }, true, async impl => {
      for (let caller of [{ from: "gadget", chatId: 1, gadgetId: 2 }, { from: "hook" }, { from: "user" }]) {
        expect(await impl.authorizeFetch(caller, undefined, "GET", "https://example.com/"))
            .toEqual({ allowed: false, message: expect.stringMatching(/prohibited from fetching/) });
      }
      expect(impl.consumeCapturedDecisionRequests(1)).toEqual([]);

      expect(await impl.authorizeFetch(AGENT, undefined, "GET", "https://example.com/"))
          .toEqual({ allowed: false, approvalRequested: true,
                     message: expect.stringMatching(/needs the user's approval/) });
      expect(impl.consumeCapturedDecisionRequests(1)).toEqual([expect.objectContaining({
        type: "webFetchRequest", url: "https://example.com/", state: "pending",
      })]);
    });
  });

  it("holds an approval through its turn, which a held callback does not end", async () => {
    await inOverseer({ restrictedWebFetchApprovals: true }, true, async impl => {
      let author = { type: "agent", id: "model", name: "Model" };
      let append = (message: object) => impl.storage.chats.put({
        chatId: 1, sequence: impl.nextChatSequence(1), timestamp: impl.getChatTimestamp(), author,
        ...message,
      });
      let fetch = () => impl.authorizeFetch(AGENT, undefined, "GET", "https://example.com/");
      let callback = { type: "agentCallback", methodName: "run", argsSummary: "" };
      expect(await fetch()).toMatchObject({ allowed: false, approvalRequested: true });
      let [request] = impl.consumeCapturedDecisionRequests(1);
      append({ ...request, state: "approved" });
      expect(await fetch()).toEqual({ allowed: true, restricted: true, approved: true });

      // A call held since a rollback is shown and starts no turn: the one under way goes on.
      append({ ...callback, held: true });
      expect(await fetch()).toEqual({ allowed: true, restricted: true, approved: true });
      // One that is delivered starts the next, which the approval does not cover.
      append(callback);
      expect(await fetch()).toMatchObject({ allowed: false, approvalRequested: true });
    });
  });

  it("refuses once the workspace is deleted, recording nothing", async () => {
    // A deleted workspace's storage is wiped, so it reads as unrestricted.
    await inOverseer({}, false, async impl => {
      impl.ownerId = undefined;
      let before = impl.storage.nextActionId.get();
      for (let caller of [{ from: "hook" }, { from: "gadget", chatId: 1, gadgetId: 2 }, AGENT]) {
        expect(await impl.authorizeFetch(caller, undefined, "GET", "https://example.com/"))
            .toEqual({ allowed: false, message: "Workspace has been deleted." });
      }
      expect(impl.storage.nextActionId.get()).toBe(before);
    });
  });

  it("refuses an agent's execution that has ended or was stopped, without asking", async () => {
    await inOverseer({ restrictedWebFetchApprovals: true }, false, async impl => {
      impl.isLiveExecution = () => false;
      expect(await impl.authorizeFetch(AGENT, "exec", "GET", "https://example.com/"))
          .toEqual({ allowed: false, message: expect.stringMatching(/has ended/) });
      impl.isLiveExecution = () => true;
      impl.isStoppedExecution = () => true;
      expect(await impl.authorizeFetch(AGENT, "exec", "GET", "https://example.com/"))
          .toEqual({ allowed: false, message: expect.stringMatching(/stopped/) });
      impl.isStoppedExecution = () => false;
      expect(await impl.authorizeFetch(AGENT, "exec", "GET", "https://example.com/"))
          .toEqual({ allowed: true, restricted: false, approved: false });
    });
    await inOverseer({ restrictedWebFetchApprovals: true }, true, async impl => {
      impl.isLiveExecution = () => false;
      expect(await impl.authorizeFetch(AGENT, "exec", "GET", "https://example.com/"))
          .toEqual({ allowed: false, message: expect.stringMatching(/has ended/) });
      expect(impl.consumeCapturedDecisionRequests(1)).toEqual([]);
    });
  });
});

describe("ApprovalQueueImpl.getFetcher", () => {
  // A session's queue on a gatekeeper connection, as the gatekeeper receives it.
  async function openQueue(impl: any, caller: object, executionId?: string) {
    impl.storage.gatekeepers.put({ id: 7, class: impl.ctx.exports.ReplicaGitSource({}),
      creationSpec: { type: "gatekeeper", vendorId: "testvendor", typeUrlPattern: "https://*" } });
    return await impl.openGatekeeperSession(
        7, { startSession: (queue: unknown) => queue } as never, caller, executionId);
  }

  it("mints a fetcher for the queue's caller that trusts the admin's trusted hosts", async () => {
    await inOverseer({ restrictedWebFetchHosts: ["docs.example.com"] }, false, async impl => {
      let minted = vi.spyOn(impl, "makeFetchLoopback");
      let queue = await openQueue(impl, AGENT, "exec");
      impl.isLiveExecution = () => true;
      impl.isStoppedExecution = () => false;
      let fetcher = await queue.getFetcher();
      expect(minted.mock.calls).toEqual([
        [AGENT, { executionId: "exec", agentDriven: false, trustedHosts: ["docs.example.com"] }],
      ]);

      // The workspace decides another host's request by its policy as it stands now.
      impl.storage.containsRestrictedData.put(true);
      let asked = vi.spyOn(impl, "authorizeFetch");
      let response = await fetcher.fetch("https://other.example/");
      expect(response.status).toBe(403);
      expect(response.headers.get("cloudflare-os-fetch-refused")).toBe("denied");
      expect(await response.text()).toMatch(/may only fetch from docs\.example\.com/);
      expect(asked).toHaveBeenCalledWith(AGENT, "exec", "GET", "https://other.example/");
    });
  });

  it("throws once the session has ended", async () => {
    await inOverseer({}, false, async impl => {
      let queue = await openQueue(impl, AGENT, "exec");
      impl.isLiveExecution = () => false;
      await expect(queue.getFetcher()).rejects.toThrow(/code execution this session belongs to has ended/);
      queue = await openQueue(impl, { from: "user" });
      impl.removeGatekeeper(7);
      await expect(queue.getFetcher()).rejects.toThrow(/connection has been removed/);
    });
  });
});

afterAll(() => abortAllDurableObjects());
