import { expect, test } from "vitest";
import { canRead } from "../../src/workers/connection";
import { parseSubresource, subresourceId } from "../../src/workers/resources";

const ACCOUNT = "a".repeat(32);

/** Answers with `status`, and a body that never ends. */
function endless(status: number) {
  let read = 0;
  let cancelled = 0;
  const fetch = async ({ url }: Request) => {
    if (url.endsWith("/workers/workers/w1")) {
      return Response.json({ result: { id: "w1", name: "api" } });
    }
    const body = new ReadableStream({
      pull(controller) {
        read += 1;
        controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel() {
        cancelled += 1;
      },
    });
    return new Response(body, { status });
  };
  return { connection: { token: "the-token", generation: "one", fetch }, counts: () => ({ read, cancelled }) };
}

test.each([
  [200, true],
  [403, false],
])("whether a collaborator may see code of any size depends on HTTP %s alone", async (status, may) => {
  const { connection, counts } = endless(status);
  const code = { accountId: ACCOUNT, workerId: "w1", source: true };
  expect(await canRead(connection, code)).toBe(may);
  // A stream reads one chunk ahead before anyone asks.
  expect(counts()).toEqual({ read: 1, cancelled: 1 });
});

/** Answers what the account may not do with 403, and says what it was asked. */
function account(denied: RegExp) {
  const asked: string[] = [];
  const fetch = async ({ method, url }: Request) => {
    const path = url.split("/workers/").slice(1).join("/workers/") || "scripts";
    asked.push(`${method} ${path}`);
    if (denied.test(path)) return new Response("{}", { status: 403 });
    return Response.json({ result: { id: "w1", name: "api" } });
  };
  return { asked, connection: { token: "the-token", generation: "one", fetch } };
}

test.each([
  ["the account", {}, ["GET scripts"]],
  ["one Worker", { workerId: "w1" }, ["GET workers/w1"]],
  [
    "one Worker's code",
    { workerId: "w1", source: true },
    ["GET workers/w1", "GET scripts/api/content/v2", "GET workers/w1"],
  ],
  ["the logs", { logs: true }, ["POST observability/telemetry/keys"]],
])("access to %s is asked for on its own", async (_, kind, requests) => {
  const { asked, connection } = account(/^never$/);
  expect(await canRead(connection, { accountId: ACCOUNT, ...kind })).toBe(true);
  expect(asked).toEqual(requests);
  // Each request can decide on its own.
  for (const path of new Set(requests.map((request) => request.split(" ")[1]!))) {
    const without = account(new RegExp(`^${path}$`));
    expect(await canRead(without.connection, { accountId: ACCOUNT, ...kind })).toBe(false);
  }
});

test.each([
  ["was renamed", { id: "w1", name: "old-api" }],
  ["was deleted", undefined],
])("access to code says nothing about a Worker that %s meanwhile", async (_, later) => {
  let now: object | undefined = { id: "w1", name: "api" };
  const fetch = async ({ url }: Request) => {
    // The name passes to another Worker, whose code the collaborator may read.
    if (url.endsWith("/scripts/api/content/v2")) {
      now = later;
      return new Response("code");
    }
    return now ? Response.json({ result: now }) : new Response("{}", { status: 404 });
  };
  const code = { accountId: ACCOUNT, workerId: "w1", source: true };
  expect(await canRead({ token: "the-token", generation: "one", fetch }, code)).toBe(false);
});

test("whoever may read a Worker's code may read that it has none", async () => {
  const fetch = async ({ url }: Request) =>
    url.endsWith("/content/v2")
      ? new Response(null, { status: 204 })
      : Response.json({ result: { id: "w1", name: "api" } });
  const connection = { token: "the-token", generation: "one", fetch };
  expect(await canRead(connection, { accountId: ACCOUNT, workerId: "w1", source: true })).toBe(true);
});

test("an outage is not taken for a lack of access", async () => {
  const connection = { token: "the-token", generation: "one", fetch: async () => new Response("{}", { status: 503 }) };
  for (const kind of [{}, { workerId: "w1" }, { logs: true }]) {
    await expect(canRead(connection, { accountId: ACCOUNT, ...kind })).rejects.toThrow("HTTP 503");
  }
});

test("what a read reports can be read back, and nothing else can", () => {
  const ids = [
    ...["w1", "w2"].map((workerId) => subresourceId({ accountId: ACCOUNT, workerId })),
    subresourceId({ accountId: ACCOUNT, logs: true }),
  ];
  expect(ids).toEqual(["/worker/w1", "/worker/w2", "/telemetry/workers"].map((id) => `account/${ACCOUNT}${id}`));
  for (const id of [...ids, `account/${ACCOUNT}`, `account/${ACCOUNT}/source/w1`]) expect(subresourceId(parseSubresource(id))).toBe(id);
  for (const id of ["/telemetry/r2", "/telemetry/workers/worker/w1", "/zone/w1", "/worker/w1/source/w1"]) {
    expect(() => parseSubresource(`account/${ACCOUNT}${id}`)).toThrow();
  }
});

test.each([
  ["cut short", '{"result":{"id":"w1","env":{"KEY":"the-secret'],
  ["not JSON", "the-secret"],
  ["without a name", '{"result":{"id":"w1","env":"the-secret"}}'],
])("an answer %s is not quoted by the error, which gets logged", async (_, body) => {
  const connection = { token: "the-token", generation: "one", fetch: async () => new Response(body) };
  const resource = { accountId: ACCOUNT, workerId: "w1", source: false };
  const error: Error = await canRead(connection, resource).then(
    () => expect.unreachable(),
    (reason) => reason,
  );
  expect(error.message).toBe("Cloudflare's answer about a Worker could not be read.");
  expect(error.cause).toBeUndefined();
  expect(error.stack).not.toContain("the-s");
});
