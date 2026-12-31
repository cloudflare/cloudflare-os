import { expect, test } from "vitest";
import type { Json } from "../../src/workers/change";
import { matchRoute } from "../../src/workers/paths";
import { addWaiting, findWaiting, readWaiting, type Waiting } from "../../src/workers/waiting";

const LIST = "https://api.cloudflare.com/client/v4/accounts/a/workers/scripts/my%20api/deployments";
const change = (id: number, version: string): Waiting => ({
  id,
  change: {
    kind: "deploy",
    payload: {
      title: "",
      url: LIST,
      body: JSON.stringify({ strategy: "percentage", versions: [version], id: "mine", extra: 1 }),
      queuedAt: "2026-12-27T12:00:00.000Z",
      state: { facts: {}, live: [] },
    },
  },
});
const add = (text: string, body: unknown, waiting: Waiting[]) => {
  const url = new URL(text);
  const shown = structuredClone(body);
  addWaiting(matchRoute("GET", url)!, url.searchParams, shown, waiting);
  return shown as { result: { deployments: { id: string }[] }; result_info: unknown };
};
const LIVE = { result: { deployments: [{ id: "d1" }] }, result_info: { page: 1 } };
const idsAt = (url: string) =>
  add(url, LIVE, [change(1, "v1"), change(2, "v2")]).result.deployments.map(({ id }) => id);
const BOTH = ["waiting-for-approval-2", "waiting-for-approval-1", "d1"];

test("changes lead the list, newest first, with only the named fields", () => {
  const shown = add(LIST, LIVE, [change(1, "v1")]);
  expect(shown.result_info).toEqual({ page: 1 });
  expect(shown.result.deployments[0]).toEqual({
    id: "waiting-for-approval-1",
    created_on: "2026-12-27T12:00:00.000Z",
    source: "api",
    strategy: "percentage",
    versions: ["v1"],
  });
  expect(idsAt(LIST)).toEqual(BOTH);
});

test.each([
  ["another spelling of the name", LIST.replace("my%20api", "%6Dy%20api"), BOTH],
  ["the first page", `${LIST}?page=1&per_page=5`, BOTH],
  ["a later page", `${LIST}?page=2`, ["d1"]],
  ["a range that ends before the change", `${LIST}?until=2026-12-26T00:00:00Z`, ["d1"]],
  ["a range that reaches the change", `${LIST}?until=2026-12-28T00:00:00Z`, BOTH],
  ["a range that starts after the change", `${LIST}?since=2026-12-28T00:00:00Z`, ["d1"]],
  ["a range that starts before the change", `${LIST}?since=2026-12-26T00:00:00Z`, BOTH],
  ["a range of only that moment", `${LIST}?since=2026-12-27T12:00:00Z&until=2026-12-27T12:00:00Z`, BOTH],
  ["a name the Worker was given since", LIST.replace("my%20api", "web"), BOTH],
  ["another path", `${LIST}/d1`, ["d1"]],
])("%s", (_, url, ids) => {
  expect(idsAt(url)).toEqual(ids);
});

test("a list that cannot show the change is an error, not a silent omission", () => {
  for (const body of [{}, { result: null }, { result: { deployments: {} } }]) {
    expect(() => add(LIST, body, [change(1, "v1")])).toThrow("no list");
    expect(add(LIST, body, [])).toEqual(body);
  }
});

test("a waiting change is read by its own ID only", async () => {
  const find = (path: string) => findWaiting(matchRoute("GET", new URL(`${LIST}/${path}`))!, [change(1, "v1")]);
  const none = () => Promise.reject(new Error("no files"));
  expect(await readWaiting(find("waiting-for-approval-1")!, new URLSearchParams(), none)).toMatchObject({
    success: true,
    result: { id: "waiting-for-approval-1", versions: ["v1"] },
  });
  expect(find("waiting-for-approval-2")).toBeUndefined();
  expect(find("d1")).toBeUndefined();
});

test("the values of a waiting upload's variables are hidden, as they are once it is a version", async () => {
  const bindings = [
    { type: "plain_text", name: "A", text: "the-secret" },
    { type: "json", name: "B", json: { key: "the-secret" } },
    { type: "inherit", name: "C", version_id: "v1" },
  ];
  const upload: Waiting = change(1, "v1");
  upload.change = { kind: "upload", payload: { ...upload.change.payload, body: JSON.stringify({ bindings }) } };
  const { result } = await readWaiting(upload, new URLSearchParams(), async () => []);
  expect((result as Json).bindings).toEqual([
    { type: "plain_text", name: "A", text: "[hidden]" },
    { type: "json", name: "B", json: "[hidden]" },
    bindings[2],
  ]);
});
