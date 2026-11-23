// A staged action of a generated gatekeeper, through the kit's test host: what a session shows
// while it waits, and what applying and rejecting it do.

import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { failure, seedCredentials, unwrap } from "@gadgets/gatekeeper-kit/testing";

const ITEM = { id: "item1", title: "First", updated_at: "2026-01-01T00:00:00Z" };
const testEnv = env as any;

/** The provider with one item, which a `PATCH` retitles. */
function fakeProvider(item: object = { ...ITEM }): string[] {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    if (request.method === "PATCH") Object.assign(item, await request.json());
    return Response.json(item);
  });
  return requests;
}

async function scenario() {
  const id = testEnv.USER_ACCOUNT.newUniqueId();
  await runInDurableObject(testEnv.USER_ACCOUNT.get(id), async (_account: unknown, state: DurableObjectState) => {
    seedCredentials(state.storage.kv, { accessToken: "key" });
    state.storage.kv.put("identity", { userId: "u-alice", name: "Alice", fetchedAt: Date.now() });
  });
  const host = testEnv.TEST_HOST.get(testEnv.TEST_HOST.idFromName("host"));
  const facet = crypto.randomUUID();
  const props = { userObjectId: id.toString(), itemId: ITEM.id };
  const title = async () => (unwrap(await host.run(facet, props, [["get"]])) as { title: string }).title;
  const staged = async () => (await host.queueLog(facet)).submitted.map(({ actionId }: { actionId: number }) => actionId);
  return { host, facet, props, title, staged };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("shows a rename while it waits, and drops it when it is rejected", async () => {
  const requests = fakeProvider();
  const { host, facet, props, title, staged } = await scenario();

  unwrap(await host.run(facet, props, [["rename", "Second"]]));
  const [actionId] = await staged();
  expect(await title()).toBe("Second");
  // The ID is a field of the approval, shown as written: its prose is rendered as Markdown.
  const [{ description }] = (await host.queueLog(facet)).submitted;
  expect(description.fields).toContainEqual({ label: "Item ID", kind: "inline", value: ITEM.id });

  unwrap(await host.rejectAction(facet, props, actionId));
  expect(await title()).toBe("First");
  expect(requests).not.toContain("PATCH /items/item1");
});

it("applies an approved rename to the provider", async () => {
  const requests = fakeProvider();
  const { host, facet, props, title, staged } = await scenario();

  unwrap(await host.run(facet, props, [["rename", "Second"]]));
  const ids = await staged();
  const applied = unwrap(await host.applyActions(facet, props, ids));
  expect(applied).toEqual({ applied: ids });
  expect(requests).toContain("PATCH /items/item1");
  expect(await title()).toBe("Second");
});

it("passes the kit's branch harness", async () => {
  fakeProvider();
  const { host, facet, props } = await scenario();

  unwrap(await host.runBranches(facet, props));
});

it("refuses an item that lacks what a gadget is promised, and records no read of it", async () => {
  // One field at a time: with two wrong, a check that missed one would be covered by the other.
  for (const wrong of [{ id: 1 }, { title: { en: "First" } }, { updated_at: null }, { updated_at: "yesterday" }]) {
    fakeProvider({ ...ITEM, ...wrong });
    const { host, facet, props } = await scenario();

    expect(failure(await host.run(facet, props, [["get"]]))).toContain("sent an item this gatekeeper can't read");
    expect((await host.queueLog(facet)).observations).toEqual([]);
  }
});

it("reports the step that failed, not the cleanup after it", async () => {
  fakeProvider();
  const { host, facet, props } = await scenario();

  // `rename` returns nothing, so there is nothing to call `get` on.
  const message = failure(await host.run(facet, props, [["rename", "Second"], ["get"]]));
  expect(message).toMatch(/undefined/);
  expect(message).not.toMatch(/dispose/);
});
