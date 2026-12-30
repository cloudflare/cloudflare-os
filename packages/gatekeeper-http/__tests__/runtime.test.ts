import { expect, it, vi } from "vitest";
import { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import { reader } from "../src/bounds";
import { createHttpGate, type HttpGateOptions } from "../src/gate";
import type { AnyPolicy } from "../src/policy";
import { bodyProblem } from "../src/schema";
import { FakeQueue, memoryStorage } from "../src/testing";

const connection = { generation: "1", headers: {}, secrets: ["private-marker"] };
const policy: AnyPolicy = {
  provider: "Example", baseUrl: "https://example.test", bind: ["project"],
  everyRead: [{ project: "binding:project" }],
  reads: { "GET /items": { title: "Items", subresources: "everyRead", bind: { project: ["query:p?", "query:q?"] } } },
  writes: { "POST /items": {
    kind: { tag: "add", label: "Add item" }, autoApprovable: false, card: () => ({ title: "Add item" }), retryPolicy: "idempotent",
    bind: { project: "query:p" }, query: ["p"], compare: async () => [],
  } },
};
async function setup(options: Partial<HttpGateOptions> = {}) {
  const queue = new FakeQueue();
  const gate = createHttpGate({
    vendorId: "example", policy, storage: memoryStorage(), binding: { project: "one" }, connect: async () => connection,
    routes: { source: "fixture", definitions: {}, reserved: [], routes: ["GET /items", "POST /items"].map(route => ({
      route, path: {},
      body: route.startsWith("POST") ? { form: true, schema: { type: "object", properties: { file: { type: "string", binary: true } } } } : undefined,
      query: { p: { schema: { type: "string" } }, q: { schema: { type: "string" } } },
    })) },
    fetch: async () => Response.json({}), ...options,
  });
  return { queue, gate, session: await gate.open(queue.stub()) };
}
const read = { route: "GET /items", query: { p: "one" } };
const write = { route: "POST /items", query: { p: "one" } };

it("requires at least one present source for a bound project", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const { session } = await setup({ fetch });
  await expect(session.request({ route: read.route })).rejects.toThrow(/project/);
  expect(fetch).not.toHaveBeenCalled();
  await session.request(read);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("requires rooted hook paths on the configured provider", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const check = reader(connection, policy, fetch);
  await expect(check("items")).rejects.toThrow();
  await expect(reader(connection, { ...policy, baseUrl: policy.baseUrl + "/v1" }, fetch)("/../items")).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("uses one connection snapshot per request, including queueing", async () => {
  const connect = vi.fn(async () => connection);
  const { session } = await setup({ connect });
  await session.request(read);
  await session.request(write);
  expect(connect).toHaveBeenCalledTimes(2);
});

it("does not pass provider exceptions to the diagnostic hook", async () => {
  const onError = vi.fn();
  const { session } = await setup({ onError, connect: async () => { throw new Error("private-marker"); } });
  await expect(session.request(read)).rejects.toThrow(/sign-in/);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(String(onError.mock.calls[0]![0])).not.toContain("private-marker");
});

it("omits a credential-bearing link from an otherwise valid response", async () => {
  const { session } = await setup({ fetch: async () => Response.json({}, { headers: { link: "<https://example.test/private-marker>" } }) });
  expect((await session.request(read)).headers).not.toHaveProperty("link");
});

it("does not resolve a preview from an unrelated branch", async () => {
  const { gate, queue } = await setup();
  const author = await gate.open(queue.stub(), { branch: "author" });
  const other = await gate.open(queue.stub(), { branch: "other" });
  await author.request(write);
  const anchor = queue.submitted[0]!.description.location!.anchor;
  expect(await other.previewChange(anchor)).toEqual({ state: "settled" });
  expect(await author.previewChange(anchor)).not.toEqual({ state: "settled" });
});

it("does not infer that a lost write failed from a rate-limited retry", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 429 })).mockRejectedValueOnce(new Error("lost"));
  const { gate, session } = await setup({ fetch });
  await session.request(write);
  expect(await gate.applyActions({ branch: null }, [1])).toMatchObject({ failed: { outcomeUnknown: true } });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("settles an uploaded write even if cleanup fails", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const { gate, session } = await setup({ fetch });
  await session.request({ ...write, files: [{ field: "file", name: "a.txt", type: "text/plain", bytes: new Uint8Array([1]) }] });
  const cleanup = vi.spyOn(ActionFileStore.prototype, "delete").mockImplementation(() => { throw new Error("storage unavailable"); });
  try {
    for (let attempt = 0; attempt < 2; attempt++) expect(await gate.applyActions({ branch: null }, [1])).toEqual({ applied: [1] });
    expect(cleanup).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    cleanup.mockRestore();
  }
});

it("requires exactly one match for oneOf, unlike anyOf", () => {
  const choices = [{ type: "number" }, { type: "integer" }];
  expect(bodyProblem({ oneOf: choices }, 1, {})).toBeDefined();
  expect(bodyProblem({ oneOf: choices }, "one", {})).toBeDefined();
  expect(bodyProblem({ oneOf: choices }, 1.5, {})).toBeUndefined();
  expect(bodyProblem({ anyOf: choices }, 1, {})).toBeUndefined();
});
