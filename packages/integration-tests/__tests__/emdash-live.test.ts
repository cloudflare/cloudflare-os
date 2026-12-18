import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RpcStub } from "capnweb";
import { expect, it } from "vitest";
import { diffFiles } from "@gadgets/workshop-shared/code-change";
import type { PickerApi } from "../../gatekeeper-emdash/src/configurator/picker-types";
import { startHarness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, listConnectedAccounts, logIn, nextUsernames, signUp, stubFor, waitFor, WorkpieceRecorder,
} from "../src/rpc-client.js";

const site = "https://emdash.example.org";
const instance = process.env.EMDASH_TEST_INSTANCE;

const code = `import { DurableObject } from "cloudflare:workers";
export class Gadget extends DurableObject {
  async read(id, markdown) {
    const entry = await this.env.POSTS.getEntry(id);
    try {
      const row = await entry.read(markdown ? { richText: "markdown" } : {});
      if (row.title !== row.fields.title) throw new Error("Inconsistent entry title");
      return { id: row.id, title: row.title, revision: row.revision, status: row.status };
    } finally { entry[Symbol.dispose](); }
  }
  async duplicate(id) {
    const copy = await this.env.POSTS.duplicate(id);
    try { return await copy.getId(); }
    finally { copy[Symbol.dispose](); }
  }
  async publish(id, revision) {
    const entry = await this.env.POSTS.getEntry(id);
    try { await entry.publish(revision); }
    finally { entry[Symbol.dispose](); }
  }
  async comment(id) {
    const entry = await this.env.POSTS.getEntry(id);
    try {
      await entry.postComment({ authorName: "Reader", authorEmail: "reader@example.org", body: "Hello" });
    } finally { entry[Symbol.dispose](); }
  }
  async rename(id, revision, title) {
    const entry = await this.env.POSTS.getEntry(id);
    try { await entry.update(revision, { fields: { title } }); }
    finally { entry[Symbol.dispose](); }
  }
}
`;
type Desk = RpcStub<{
  read(id: string, markdown?: boolean): Promise<{ id: string; title: string; revision: string; status: string }>;
  duplicate(id: string): Promise<string>;
  publish(id: string, revision: string): Promise<void>;
  comment(id: string): Promise<void>;
  rename(id: string, revision: string, title: string): Promise<void>;
}>;

it.skipIf(!instance)("holds a gadget's EmDash edit for review and saves only approved changes", async () => {
  const { port, token } = JSON.parse(readFileSync(instance!, "utf8")) as { port: number; token: string };
  const local = "http://127.0.0.1:" + Number(port);
  const events: string[] = [];
  // Route only the test site's API to the local EmDash server. Never synthesize responses.
  const network = new NetworkInterceptor({ handlers: [async (url, method, headers, request) => {
    if (url.origin !== site || !url.pathname.startsWith("/_emdash/api/")) return null;
    if (method === "POST" && url.pathname.startsWith("/_emdash/api/comments/")) events.push("visitor_comment");
    const dest = new Headers(headers);
    dest.delete("host");
    dest.delete("content-length");
    dest.set("accept-encoding", "identity");
    if (dest.has("origin")) dest.set("origin", local);
    const body = request.body ? await request.arrayBuffer() : undefined;
    const rpc = url.pathname.endsWith("/mcp") && body ? JSON.parse(new TextDecoder().decode(body)) : null;
    const event = rpc?.params?.name ?? rpc?.method;
    const response = await fetch(local + url.pathname + url.search, {
      method, headers: dest, ...(body && { body }), redirect: "manual",
    });
    if (event) events.push(event);
    return response;
  }] });
  // Independent REST client for fixtures and assertions about EmDash's stored state.
  async function cms(id: string, init: RequestInit = {}) {
    const response = await fetch(local + "/_emdash/api/content/posts" + (id ? "/" + id : ""), {
      ...init, redirect: "error",
      headers: { Authorization: "Bearer " + token, Origin: local, "Content-Type": "application/json" },
    });
    const result = await response.json() as {
      error?: { code: string };
      data: { item: { id: string; status: string; data: { title: string } }; _rev: string };
    };
    if (!response.ok) throw new Error("EmDash " + response.status + " " + result.error?.code);
    return result.data;
  }

  const createDraft = () => cms("", {
    method: "POST",
    body: JSON.stringify({
      data: { title: "Original" }, slug: "workshop-" + crypto.randomUUID(), status: "draft",
    }),
  });
  const { item: { id } } = await createDraft();
  const initial = await cms(id);
  expect(initial.item.status).toBe("draft");
  expect(initial.item.data.title).toBe("Original");
  expect(initial._rev).toBeTruthy();

  await using cleanup = new AsyncDisposableStack();
  network.install();
  cleanup.defer(() => network.uninstall());
  const harness = await startHarness({
    enableGadgetExecution: true,
    gatekeepers: [{
      binding: "EMDASH", dir: resolve(import.meta.dirname, "../../gatekeeper-emdash"),
      patch(config) {
        delete config.build;
        config.vars = { ...config.vars, BASE_URL: "http://workshop.test/gatekeeper/emdash" };
      },
    }],
  });
  cleanup.defer(async () => { await harness.server.close(); });
  using stack = new DisposableStack();
  const username = nextUsernames("editor")[0]!;
  const api = stack.use(await signUp(stack.use(connect(harness.url)), username));
  const vendor = (await api.listGatekeeperVendors()).find(v => v.id === "emdash")!;
  // Use only the grantable IDs on the selected Workshop card, as the Connect modal does.
  const card = (cardId: string) => vendor.supportedResources
    .filter(r => r.grantable && (r.groupedWith ?? r.id) === cardId).map(r => r.id!);
  expect(card("users")).toEqual(["users"]);
  const users = await api.connectAccount("emdash", card("users"));
  const form = await harness.fetchWorker("gatekeeper-emdash", users.url);
  expect(await form.text()).toContain("Requested scopes include admin.");
  const popup = stack.use(await logIn(stack.use(connect(harness.url)), username));
  async function authorize({ url, nonce }: { url: string; nonce: string }, replace = false) {
    const result = await harness.fetchWorker("gatekeeper-emdash", url, {
      method: "POST",
      headers: { Origin: new URL(url).origin, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ site, token, ...(replace ? { replace: "yes" } : {}) }).toString(),
    });
    expect(result.status).toBe(200);
    const literal = /var ticket = (".*?");\n/.exec(await result.text());
    if (!literal) throw new Error("Missing handoff ticket");
    return () => popup.completeConnectHandoff(JSON.parse(literal[1]!), nonce);
  }
  const confirm = await authorize(await api.connectAccount("emdash", card("collection")));
  await confirm();
  const account = await waitFor("connected EmDash account", async () =>
    (await listConnectedAccounts(api)).find(a => a.vendorId === "emdash") ?? null);

  expect(account.description.grantedResourceTypeIds).toEqual(["collection", "entry"]);
  expect(account.description.uniqueName).toContain(new URL(site).host);
  const confirmMedia = await authorize(await api.connectAccount("emdash", card("media-library")));
  await confirmMedia();
  const media = await waitFor("separate EmDash media account", async () =>
    (await listConnectedAccounts(api)).find(a => a.vendorId === "emdash" && a.id !== account.id) ?? null);
  expect(media.description.uniqueName).toBeTruthy();
  expect(media.description.uniqueName).not.toBe(account.description.uniqueName);
  expect(media.description.grantedResourceTypeIds).toEqual(card("media-library"));
  expect(await api.ensureAccountResources(account.id, ["entry"])).toBeNull();
  const expansion = await api.ensureAccountResources(account.id, card("users"));
  if (!expansion) throw new Error("Expected separate consent for Users");
  const reconnect = await harness.fetchWorker("gatekeeper-emdash", expansion.url);
  expect(await reconnect.text()).toContain("Connect new account");
  const confirmUsers = await authorize(expansion, true);
  const grants = async () => (await listConnectedAccounts(api)).find(a => a.id === account.id)
    ?.description.grantedResourceTypeIds;
  expect(await grants()).toEqual(["collection", "entry"]);
  await confirmUsers();
  await waitFor("confirmed Users grant", async () => (await grants())?.includes("users") || null);
  expect(await grants()).toEqual(["collection", "entry", "users"]);
  const ws = stack.use(await api.newWorkspace());
  const after = await listConnectedAccounts(api);
  expect(after.find(a => a.id === account.id)?.description.uniqueName).toBe(account.description.uniqueName);
  expect(after.find(a => a.id === media.id)?.description).toEqual(media.description);
  const mediaBinding = await ws.newGatekeeper(media.id, site + "/_emdash/admin/media");
  if (!mediaBinding) throw new Error("Missing separate media grant");
  stack.use(mediaBinding);
  const frame = await api.startResourceConfigurator(account.id, "collection");
  const picker = stack.use(frame.ui as typeof frame.ui & RpcStub<PickerApi>);
  const { items: [posts] } = await picker.browse({ parentId: "root", query: "Posts", cursor: null });
  const entryPattern = vendor.supportedResources.find(r => r.id === "entry")!.urlPattern;
  const entries = async (query: string) => (await picker.browse({
    parentId: posts!.id, query, cursor: null,
  }, [entryPattern])).items;
  expect((await entries("Original")).map(d => d.id)).toContain(site + "/_emdash/admin/content/posts/" + id);
  const selected = await picker.selected(posts!.id);
  expect(selected).toBe(site + "/_emdash/admin/content/posts");
  const binding = await ws.newGatekeeper(account.id, selected);
  if (!binding) throw new Error("Missing posts binding");
  stack.use(binding);

  // Run the gadget on the review chat's branch until its actions are decided.
  // A mainline gadget's writes go to staging and can apply immediately.
  const workpieces = new WorkpieceRecorder();
  stack.use(await ws.subscribeToWorkpieces(stack.use(stubFor(workpieces))));
  const gadget = stack.use(await ws.createGadget("Editorial desk", undefined, "DESK"));
  const gadgetId = await gadget.getId();
  await gadget.bind("POSTS", await binding.getId());
  const baseCommit = await waitFor("empty gadget", async () => {
    const s = workpieces.summaries.get(gadgetId);
    return s?.type === "gadget" ? s.commitId ?? null : null;
  });
  async function prepareDesk(label: string) {
    const chat = await ws.newChat(label, null, "review");
    await ws.submitCodeChange(chat, {
      generation: 0, revision: 0, clientId: "editor", seq: 1, pins: [{ gadgetId, baseCommit }],
      change: diffFiles(new Map([[gadgetId, new Map()]]),
        new Map([[gadgetId, new Map([["server.js", code]])]])),
    });
    await ws.finalizeChatDraft(chat);
    return chat;
  }
  const chat = await prepareDesk("Install the editorial desk");
  const otherChat = await prepareDesk("Review the original post independently");
  const openDesk = async () => stack.use(await gadget.connectToGadget(chat) as Desk);
  let desk = await openDesk();
  const pending = () => waitFor("one pending edit", async () => {
    const { entries: edits } = await ws.listActions({ filter: "pending" });
    return edits.length === 1 ? edits[0]! : null;
  });

  // The preview includes the pending edit, while a direct EmDash read sees the original.
  const before = await desk.read(id);
  expect(before).toEqual({ id, title: "Original", revision: initial._rev, status: "draft" });
  expect((await desk.read(id, true)).title).toBe("Original");
  await desk.rename(id, before.revision, "Approved");
  const edit = await pending();
  expect(edit.chatId).toBe(chat);
  expect((await desk.read(id)).title).toBe("Approved");
  expect((await cms(id)).item.data.title).toBe("Original");
  expect(events).not.toContain("content_update");
  // Workshop restarts the gadget when switching chats. Keep the second chat
  // open across approval to check that its next read picks up the saved edit.
  {
    using other = await gadget.connectToGadget(otherChat) as Desk;
    expect(await other.read(id)).toEqual(before);
    await ws.approveAction(edit.id);
    expect((await other.read(id)).title).toBe("Approved");
  }
  const saved = await cms(id);
  expect(saved.item.data.title).toBe("Approved");
  expect(saved.item.status).toBe("draft");
  expect(saved._rev).not.toBe(initial._rev);
  // EmDash filters q against the original title before it overlays this saved revision.
  const renamed = await entries("Approved");
  expect(renamed).toContainEqual(expect.objectContaining({
    id: site + "/_emdash/admin/content/posts/" + id, title: "Approved",
  }));
  expect((await entries("Original")).map(d => d.id))
    .not.toContain(site + "/_emdash/admin/content/posts/" + id);
  desk = await openDesk();
  expect((await desk.read(id)).revision).toBe(saved._rev);

  await desk.rename(id, saved._rev, "Rejected");
  const rejected = await pending();
  expect((await desk.read(id)).title).toBe("Rejected");
  await ws.rejectAction(rejected.id);
  // Rejection restarts this branch's gadget to clear state derived from the preview.
  desk = await openDesk();
  expect((await desk.read(id)).title).toBe("Approved");
  expect((await cms(id))._rev).toBe(saved._rev);
  expect((await ws.listActions({ filter: "pending" })).entries).toHaveLength(0);
  const log = (await ws.listActions({ filter: "action" })).entries;
  expect(log.find(a => a.id === edit.id)?.state).toBe("approved");
  expect(log.find(a => a.id === rejected.id)?.state).toBe("rejected");

  await desk.publish(id, saved._rev);
  const publication = await pending();
  expect((await cms(id)).item.status).toBe("draft");
  await ws.approveAction(publication.id);
  const published = await cms(id);
  expect(published.item.status).toBe("published");
  expect(published.item.data.title).toBe("Approved");
  expect((await desk.read(id)).status).toBe("published");

  // Each copy gets the same title. Only the ID survives the end of the session.
  const copies = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const provisional = await desk.duplicate(id);
    expect(provisional).toMatch(/^pending:/);
    const duplicate = await pending();
    await expect(desk.read(provisional)).rejects.toThrow("create the duplicate");
    using other = await gadget.connectToGadget(otherChat) as Desk;
    expect((await other.read(id)).status).toBe("published");
    await ws.approveAction(duplicate.id);
    desk = await openDesk();
    const reopened = await desk.read(provisional);
    expect(reopened).toMatchObject({ title: "Approved (Copy)", status: "draft" });
    expect((await cms(reopened.id)).item.data.title).toBe(reopened.title);
    copies.add(reopened.id);
  }
  expect(copies.size).toBe(2);

  // The visitor endpoint is anonymous and the PAT exposes no scope proof.
  await expect(desk.comment(id)).rejects.toThrow("OAuth content:write");
  expect(events).not.toContain("visitor_comment");

  // An editor changes the second draft outside Workshop while its approval is pending.
  const second = (await createDraft()).item.id;
  const { revision } = await desk.read(second);
  await desk.rename(second, revision, "Stale change");
  const stale = await pending();
  await cms(second, {
    method: "PUT", body: JSON.stringify({ _rev: revision, data: { title: "Another editor" } }),
  });
  await expect(ws.approveAction(stale.id)).rejects.toThrow(/changed/);
  expect((await cms(second)).item.data.title).toBe("Another editor");
  await ws.rejectAction(stale.id);
  expect((await ws.listActions({ filter: "pending" })).entries).toHaveLength(0);
  expect((await ws.mergeChanges(chat)).outcome).toBe("merged");
  using merged = await gadget.connectToGadget() as Desk;
  expect((await merged.read(id)).title).toBe("Approved");
  expect(events.filter(e => e === "content_publish")).toHaveLength(1);
  expect(events).toContain("tools/list");
  expect(events).toContain("content_get");
  expect(events.filter(e => e === "content_update")).toHaveLength(1);
  expect(network.getUnmockedCalls()).toEqual([]);
});
