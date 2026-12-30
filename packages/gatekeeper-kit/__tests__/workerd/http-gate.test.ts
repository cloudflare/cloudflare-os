import { env, runInDurableObject } from "cloudflare:test";
import { RpcStub, RpcTarget } from "cloudflare:workers";
import type { ApprovalQueue } from "@gadgets/workshop-shared/gatekeeper";
import { expect, it } from "vitest";
import { createHttpGate } from "../../src/http-gate/gate";
import { failure, outcome } from "../../src/testing";
import { TrackerSession } from "../fixtures/http-gate/generated/caller";
import type { TrackerSession as Methods } from "../fixtures/http-gate/generated/session";
import { routes } from "../fixtures/http-gate/generated/routes";
import { policy } from "../fixtures/http-gate/policy";

// Node covers the gate's behavior. This covers what it fakes: real stubs, storage and requests.

class Queue extends RpcTarget {
  readonly submitted: number[] = [];
  readonly reported: (string[] | undefined)[] = [];
  async authorizeObservation({ subresources }: { subresources?: string[] }): Promise<void> { this.reported.push(subresources); }
  async submitAction(id: number): Promise<void> { this.submitted.push(id); }
  async holdsAction(id: number): Promise<boolean> { return this.submitted.includes(id); }
  async requireLive(): Promise<void> {}
}

it("reads, queues and applies over a Durable Object's own storage", async () => {
  await runInDurableObject(env.STORAGE_HOST.getByName("http-gate"), async (_, state) => {
    const sent: string[] = [];
    const gate = createHttpGate({
      policy, routes, binding: { account: "acme", project: "web" }, storage: state.storage, vendorId: "tracker",
      connect: async () => ({ generation: "one", headers: { authorization: "Bearer secret-token" }, secrets: ["secret-token"] }),
      fetch: async request => {
        sent.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json(request.url.includes("/issues/7") ? { id: "7", title: "Old", project: { id: "web" } } : { items: [] });
      },
    });
    const queue = new Queue();
    const stub = new RpcStub(queue) as unknown as RpcStub<ApprovalQueue>;
    using session = await gate.open(stub);
    await session.request({ route: "PATCH /issues/{issue}", path: { issue: "7" }, body: { title: "New" } });
    await session.request({
      route: "POST /issues/{issue}/attachments", path: { issue: "7" }, body: { comment: "Logs" },
      files: [{ field: "file", name: "a.txt", type: "text/plain", bytes: new TextEncoder().encode("hello") }],
    });
    const { data } = await session.request({ route: "GET /issues/{issue}", path: { issue: "7" } });
    expect(data).toMatchObject({ title: "New" });
    expect(queue.reported.at(-1)).toEqual(["account/acme", "project/web/issue/7", "issue/7"]);
    expect(sent.filter(line => !line.startsWith("GET"))).toEqual([]);
    expect(await gate.applyActions({ branch: null }, queue.submitted)).toEqual({ applied: [1, 2] });
    expect(sent.filter(line => !line.startsWith("GET"))).toEqual(["PATCH /v1/issues/7", "POST /v1/issues/7/attachments"]);
  });
});

it("serves the generated session over RPC", async () => {
  await runInDurableObject(env.STORAGE_HOST.getByName("http-gate-caller"), async (_, state) => {
    const sent: string[] = [];
    const gate = createHttpGate({
      policy, routes, binding: { account: "acme", project: "web" }, storage: state.storage, vendorId: "tracker",
      connect: async () => ({ generation: "one", headers: {}, secrets: [] }),
      fetch: async request => {
        sent.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json({ id: "7", title: "Old", project: { id: "web" } });
      },
    });
    const queue = new Queue();
    const target = new TrackerSession(await gate.open(new RpcStub(queue) as unknown as RpcStub<ApprovalQueue>));
    // What an agent holds: the declared methods, over a stub of the class behind them.
    const session = new RpcStub(target) as unknown as Methods & Disposable;
    expect(await session.issues.update({ issue: "7", title: "New" })).toEqual({ queued: true, actionId: 1, repeated: false });
    expect((await session.issues.get({ issue: "7" })).data.title).toBe("New");
    const before = sent.length;
    expect(failure(await outcome(async () => session.issues.update({ issue: "7", title: (() => "x") as never })))).toContain("expected");
    expect(failure(await outcome(async () => session.issues.update({ issue: "7", title: new Map() as never })))).toContain("expected");
    expect(failure(await outcome(async () => session.issues.get({ issue: "7", extra: "1" } as never)))).toContain("takes no");
    expect(failure(await outcome(async () => session.projects.get({ project: undefined })))).toContain("is undefined");
    expect(sent).toHaveLength(before);
    await session.projects.get({});
    expect(sent.at(-1)).toBe("GET /v1/projects/web");
    expect(queue.submitted).toEqual([1]);
    expect(await gate.applyActions({ branch: null }, [1])).toEqual({ applied: [1] });
  });
});
