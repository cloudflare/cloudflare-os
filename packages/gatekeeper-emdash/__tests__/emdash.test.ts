import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { McpResponseLimitError } from "@gadgets/mcp-shared/client";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "@gadgets/mcp-shared/fetch";
import { describe, it, expect, vi } from "vitest";
import { Actions, Session } from "../src/session";
import {
  parseGrant,
  requestedScopes,
  resources,
  sessionTypes,
  type Grant,
  type Ref,
} from "../src/resources";
import {
  obj,
  parseJson,
  sha256Hex,
  EmDashApi,
  ProviderError,
  supports,
  type Data,
  type Source,
  segment,
} from "../src/wire";
import pluginPicker from "../src/configurator/plugins-configurator-ui";
import picker from "../src/configurator/resource-configurator-ui";
import { effectiveMediaChanges, lookup } from "../src/reads";
import { overlay } from "../src/simulation";
import { animated, pixel, pixelHash, rotatedJpeg } from "./image-fixtures";
import { canRead, checkObserverBatches, requirements } from "../src/access";
import { allowedKinds, verdict } from "../src/policy";
import { checkEdit, sendChange, type Change } from "../src/writes";
import source from "../src/types.d.ts?raw";
import type {
  ActionDescription,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";

const origin = "https://news.example.com";
const base = origin + "/_emdash/admin";
const article: Ref = { kind: "Entry", collection: "posts", id: "en1", locale: "en", single: true };
const collectionEntry: Ref = { ...article, single: false };
const deletedAt = "2026-06-01T08:00:00Z";
function trashArgs(method: string) {
  return method === "deletePermanently" ? { expectedDeletedAt: deletedAt } : {};
}
const model = {
  id: "c1",
  slug: "posts",
  label: "Posts",
  supports: ["revisions"],
  fields: [{ id: "f1", slug: "slugShared", translatable: false }],
};
const story = {
  id: "en1",
  type: "posts",
  locale: "en",
  status: "draft",
  slug: "city",
  data: { title: "News" },
  translationGroup: "g1",
};
const grant: Grant = { origin, url: base, ref: { kind: "Site" } };
const stagedPlan = { blockers: [], packageDigest: "package" };
const stagedDigests = {
  packageDigest: stagedPlan.packageDigest,
  planDigest: "sha256:11067a1346359ebb016f7dc2003df4263ba325c73a6fb7ba65bad00be76bca52",
};
const stagedResponse = { plan: stagedPlan, planDigest: stagedDigests.planDigest };
// EmDash content hash of the 5000-byte fixture returned by setup().
const fixtureHash = "sha1:044ef48af264fd3e304ab9e64f9656f37af763a6";
async function replaceImage(asset: Session, input: Data) {
  const { replacementVersion } = await asset.read<Data>("read");
  return asset.write("replaceImage", { ...input, expectedVersion: replacementVersion });
}
function setupMediaEditor() {
  const fixture = setup();
  const settings = vi.fn(async (): Promise<Data> => ({}));
  let current: Data | undefined;
  const inventory = vi.fn(async (_args: Data): Promise<Data> => ({
    items: [current],
    totalCount: 1,
  }));
  fixture.api.get = async (path, args) => {
    if (path === "auth/me") throw new ProviderError(403, "INSUFFICIENT_SCOPE");
    if (path === "settings") return settings();
    if (path === "media" && args?.page === 1) return inventory(args);
    const value = await (args ? fixture.get(path, args) : fixture.get(path));
    if (path.startsWith("media/") && value.item) current = value.item as Data;
    return value;
  };
  return { ...fixture, settings, inventory };
}
async function replaceBlocks(section: Session, patch: Data) {
  const { id, contentFingerprint } = await section.read<Data>("read");
  return section.write("update", {
    patch: { ...patch, expectedSectionId: id, expectedContentFingerprint: contentFingerprint },
  });
}
async function deleteMenuItem(menu: Session, id: string) {
  const { items } = await menu.read<{ items: Data[] }>("read");
  return menu.write("deleteItem", {
    id,
    expectedSubtreeVersion: items.find((item) => item.id === id)?.subtreeVersion,
  });
}
function setupMenu() {
  const fixture = setup();
  fixture.api.tools = async () => [{ name: "menu_set_items" }];
  return fixture;
}
function setupRevisions() {
  const fixture = setup();
  fixture.api.tools = async () => [{ name: "revision_list" }, { name: "revision_restore" }];
  return fixture;
}
const titleField = { item: { slug: "title", type: "string", id: "title" } };
const bodyField = { item: { slug: "body", type: "portableText", id: "body" } };
function withBlock(text: string) {
  return {
    item: {
      ...story,
      data: {
        ...story.data,
        body: [
          {
            _type: "block",
            _key: "b",
            children: [
              { _type: "span", text: text.slice(0, 1) },
              { _type: "link", text: "ignored" },
              { _type: "span", text: text.slice(1) },
            ],
          },
        ],
      },
    },
    _rev: "1",
  };
}
function taxonomyInventory(items: Data[], params?: Data) {
  const locale = params?.locale;
  return {
    taxonomies: items.filter(
      (item) => !locale || String(item.locale).toLowerCase() === String(locale).toLowerCase(),
    ),
  };
}

/** The account a profile, role or access change names. Its approval shows these saved values. */
const savedUser = { id: "p", name: "Pat", email: "pat@example.org", role: 30, disabled: false };
function setup(binding: Grant = grant) {
  const get = vi.fn(async (path: string, _options?: Data): Promise<Data> => {
    if (path === "admin/transfer/imports/staged/plan") return stagedResponse;
    if (path === "taxonomies") return { taxonomies: [] };
    if (path === "manifest") return { i18n: { defaultLocale: "en", locales: ["en", "fr"] } };
    if (path === "content/pages") return { items: [] };
    if (path === "taxonomies/main" || path === "taxonomies/topics")
      throw new ProviderError(404, "NOT_FOUND");
    if (path === "schema/collections") return { items: [model] };
    if (path === "schema/collections/posts") return { item: model };
    if (path === "revisions/old" || path === "revisions/saved")
      return { item: { id: path.split("/")[1], entryId: story.id, collection: "posts", data: {} } };
    if (path === "content/posts/en1") return { item: story, _rev: "1" };
    if (path === "admin/users/p") return { user: savedUser };
    if (
      path === "content/posts" ||
      path === "content/posts/trash" ||
      path.endsWith("/revisions/editors")
    )
      return { items: [] };
    throw new Error("Unexpected read " + path);
  });
  const send = vi.fn<Source["send"]>(async () => ({ item: story, _rev: "2" }));
  const tool = vi.fn<Source["tool"]>(async () => ({}));
  const epoch = vi.fn(async () => "first");
  const api: Source = {
    origin,
    get,
    send,
    tool,
    tools: async () => [],
    transferScopes: async () => [],
    pluginPage: async () => [],
    plugins: async () => [],
    epoch,
    forAction: (_epoch, onDispatch) => ({
      ...api,
      send(...args) {
        onDispatch();
        return send(...args);
      },
      tool(...args) {
        if (args[2]) onDispatch();
        return tool(...args);
      },
    }),
    binary: vi.fn<Source["binary"]>(async (path, params) => {
      if (path === "media/file/fixture/image") return new Response(new Uint8Array(5000));
      if (params) await get(path, params);
      else await get(path);
      return new Response();
    }),
    uploadTarget: vi.fn(),
  };
  const store = new Map<string, unknown>();
  const storage = {
    transactionSync: <T>(fn: () => T) => fn(),
    kv: {
      get: (key: string) => structuredClone(store.get(key)),
      put: (key: string, v: unknown) => store.set(key, structuredClone(v)),
      delete: (key: string) => store.delete(key),
      list: ({ prefix }: { prefix: string }) =>
        new Map(
          [...store]
            .filter(([k]) => k.startsWith(prefix))
            .toSorted(([a], [b]) => a.localeCompare(b)),
        ),
    },
  };
  const host = new Actions(storage as never, api, binding);
  const queue = {
    submitAction: vi.fn(async (_id: number, _d: ActionDescription) => {}),
    authorizeObservation: vi.fn(async (_d: ObservationDescription) => {}),
    holdsAction: vi.fn(async (_id: number) => false),
    dup: () => queue,
    [Symbol.dispose]() {},
  };
  const session = (ref: Ref, branch: string | null = null) =>
    Session.open(host, ref, queue as never, { branch });
  const applyResult = async (id: number, branch: string | null = null) =>
    host.applyList({ branch }, [id]);
  const actions = {
    applyList: (ids: number[], branch: string | null = null) => host.applyList({ branch }, ids),
    stageList: (ids: number[], branch: string) => host.bound.stageList({ branch }, ids),
    applyResult,
    apply: async (id: number, branch: string | null = null) => {
      const result = await applyResult(id, branch);
      if (result.failed) throw new Error(result.failed.message);
      return result.applied;
    },
    reject: (id: number) => host.bound.rejectAction(id),
  };
  // Compare independent review decisions against the same saved revision.
  const alternativeEdit = async (changes: Data) => {
    const entry = await session(collectionEntry, "variant-" + queue.submitAction.mock.calls.length);
    try {
      await entry.write("update", { revision: "1", changes });
    } finally {
      entry.close();
    }
  };
  return { api, actions, session, queue, epoch, get, send, tool, store, alternativeEdit };
}

async function pendingDeletion() {
  const { session, api, get, queue, actions, send } = setup();
  const schema = await session({ kind: "Schema" }, "edit");
  const access: {
    error?: ProviderError;
    draftsDenied?: boolean;
    entries?: Data[];
    trash?: Data[];
    overflow?: string;
  } = {};
  const pages = {
    id: "pages1",
    slug: "pages",
    label: "Pages",
    fields: [
      {
        id: "field-1",
        slug: "featured",
        type: "reference",
        validation: { relation: "featured_posts", targetCollection: "posts" },
      },
    ],
  };
  const relations: Data[] = [
    {
      id: "r1",
      slug: "featured_posts",
      parentCollection: "pages",
      childCollection: "posts",
      linkCount: 2,
      boundFields: [{ collectionSlug: "pages", fieldSlug: "featured", side: "parent" }],
    },
  ];
  get.mockImplementation(async (path) => {
    if (path === access.overflow) throw new ResponseTooLargeError();
    if (path === "relations") {
      if (access.error) throw access.error;
      return { relations };
    }
    if (path === "content/posts/trash") {
      if (access.draftsDenied) throw new ProviderError(403, "FORBIDDEN");
      return { items: access.trash ?? [] };
    }
    if (path === "content/posts") return { items: access.entries ?? [] };
    if (path.endsWith("/posts/fields")) return { items: model.fields };
    if (path === "schema/collections") return { items: [model, pages] };
    if (path.endsWith("/pages/fields")) return { items: pages.fields };
    if (path.endsWith("/pages/fields/featured")) return { item: pages.fields[0] };
    return { item: path === "schema/collections/pages" ? pages : model };
  });
  await schema.write("deleteCollection", { slug: "posts" });
  return { session, schema, queue, actions, send, access, pages, relations, api, get };
}

function termRoutes(terms: Data[]) {
  return async (path: string, query?: Data) => {
    const rows = terms.filter(
      (row) => !query?.locale || row.locale === String(query.locale).toLowerCase(),
    );
    if (path.startsWith("taxonomies/topics/terms/")) {
      const term = rows.find((row) => path.endsWith("/" + row.slug));
      if (!term) throw new ProviderError(404, "NOT_FOUND");
      return { term };
    }
    return { terms: rows };
  };
}

function hierarchicalTerms() {
  const fixture = setup();
  fixture.api.get = async (path, query) =>
    path === "taxonomies/topics"
      ? { taxonomy: { name: "topics", id: "family", hierarchical: true } }
      : fixture.get(path, query);
  return fixture;
}

describe("resource grants", () => {
  it("round trips each site-qualified resource with its own reachable declarations", () => {
    for (const { resource, kind } of resources) {
      const url =
        resource.urlPattern
          .replace("https://*:*", origin)
          .replace(":collection", "posts")
          .replace(":id", "en1")
          .replace(":locale", "en") + (kind === "PluginTools" ? "#tool=acme__info" : "");
      expect(parseGrant(url, origin).kind).toBe(kind);
      const text = sessionTypes(source, kind);
      expect(text).toContain("export interface EmDash" + kind + " ");
      if (kind !== "Administration" && kind !== "Users")
        expect(text).not.toContain("interface EmDashUsers ");
    }
    expect(sessionTypes(source, "Entry")).not.toContain("interface EmDashCollection ");
  });
  it("accepts an explicit HTTPS port only at the bound origin", () => {
    const port = origin + ":8443";
    const entry = resources.find((x) => x.kind === "Entry")!.resource;
    const value = port + "/_emdash/admin/content/posts/post";
    expect(
      picker.isReady({
        values: { mode: "url", value },
        acceptedResourceUrlPatterns: [entry.urlPattern],
      }),
    ).toBe(true);
    expect(parseGrant(value, port).ref.id).toBe("post");
    expect(() => parseGrant(value, origin)).toThrow("connected");
  });
  it("keeps Save disabled for pasted and prefilled URLs outside the accepted type", () => {
    const acceptedResourceUrlPatterns = [
      resources.find((r) => r.kind === "Entry")!.resource.urlPattern,
    ];
    const ready = (value: string) =>
      picker.isReady({ values: { mode: "url", value }, acceptedResourceUrlPatterns });
    expect(ready(base + "/content/posts")).toBe(false);
    expect(ready("not a URL")).toBe(false);
    expect(ready(base + "/content/posts/one")).toBe(true);
    expect(ready(base + "/content/posts/one/")).toBe(true);
  });
  it("groups only resources using identical OAuth scopes", () => {
    for (const { resource, kind } of resources) {
      if (!resource.groupedWith) continue;
      const target = resources.find((x) => x.resource.id === resource.groupedWith)!;
      expect(target.resource.groupedWith).toBeUndefined();
      expect(scopes(kind)).toEqual(scopes(target.kind));
    }
  });
  it("enables the plugin picker for one to fifty distinct tools", () => {
    const names = Array.from({ length: 51 }, (_, i) => "editor__tool" + i);
    for (const tools of [null, "", "same,same", "one", "one,", "one:bad"])
      expect(pluginPicker.isReady({ values: { tools } })).toBe(false);
    expect(pluginPicker.isReady({ values: { tools: "one:" + "a".repeat(64) } })).toBe(true);
    for (const count of [50, 51]) {
      const params = new URLSearchParams();
      for (const name of names.slice(0, count)) params.append("tool", name);
      const resourceUrl = base + "/plugins/tools#" + params;
      const values = pluginPicker.initialValuesFromResourceUrl({
        resourceUrl,
        resourceUrlPattern: resources.find((r) => r.kind === "PluginTools")!.resource.urlPattern,
        ui: { browse: vi.fn(), selected: vi.fn() },
      });
      expect(pluginPicker.isReady({ values })).toBe(count === 50);
      if (count === 50) expect(parseGrant(resourceUrl, origin).names).toHaveLength(50);
      else expect(() => parseGrant(resourceUrl, origin)).toThrow("fifty");
    }
  });
  it("preserves a prefilled plugin URL on rename and keeps individual pins on edits", async () => {
    const ui = { browse: vi.fn(), selected: vi.fn(async (value: string) => value) };
    const resourceUrlPattern = resources.find((r) => r.kind === "PluginTools")!.resource.urlPattern;
    const url = base + "/plugins/tools#tool=example__one&tool=example__two";
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    for (const resourceUrl of [url, url + "&version=" + a, url + "&version=v2." + a + "." + b]) {
      const values = pluginPicker.initialValuesFromResourceUrl({
        resourceUrl,
        resourceUrlPattern,
        ui,
      });
      expect(pluginPicker.isReady({ values })).toBe(true);
      expect(await pluginPicker.resourceUrl({ values, ui })).toBe(resourceUrl);
      if (resourceUrl.includes("v2.")) {
        expect(values.tools).toBe("example__one:" + a + ",example__two:" + b);
        const [one, two] = values.tools.split(",");
        values.tools = two + "," + one;
        expect(await pluginPicker.resourceUrl({ values, ui })).toBe(resourceUrl);
        values.tools = two + ",example__one:" + b;
        expect(await pluginPicker.resourceUrl({ values, ui })).toBe(values.tools);
        values.tools = two;
        expect(pluginPicker.isReady({ values })).toBe(true);
        expect(await pluginPicker.resourceUrl({ values, ui })).toBe("example__two:" + b);
      } else {
        values.tools = "example__two";
        expect(pluginPicker.isReady({ values })).toBe(false);
        values.tools += ",example__one:" + a;
        expect(pluginPicker.isReady({ values })).toBe(false);
        values.tools = "example__one:" + a;
        expect(pluginPicker.isReady({ values })).toBe(true);
      }
    }
    expect(pluginPicker.isReady({ values: { tools: "name:" + a + ",name:" + b } })).toBe(false);
  });
  it("does not broaden invalid selections", () => {
    expect(parseGrant(base + "/content/posts", origin).ref).toEqual({
      kind: "Collection",
      id: "posts",
    });
    for (const url of [
      base + "/content/posts/%2e%2e/..",
      base + "/content/posts/..",
      "https://other.example.com",
      base + "/content/a/b%2Fc",
      base + "/plugins/tools",
      base + "#tool=x",
      base + "/content//id",
      base + "/menus/pending%3A" + crypto.randomUUID() + "/en",
      base + "/widget-areas/revision%3Apending%3A" + crypto.randomUUID(),
    ])
      expect(() => parseGrant(url, origin)).toThrow();
    for (const id of ["..", "a/b", "%2f", "a\\b", ""]) expect(() => segment(id)).toThrow();
  });
  it("checks a folder asset again after a move", async () => {
    const { get, api } = setup();
    const ref: Ref = { kind: "Asset", id: "a", folder: "one" };
    get
      .mockResolvedValueOnce({ item: { id: "one" } })
      .mockResolvedValueOnce({ item: { id: "a", folderId: "two" } });
    await expect(lookup(api, grant, ref, "read")).rejects.toThrow("outside");
  });
});

describe("observations", () => {
  it("checks empty and terminal pages under the caller's queue", async () => {
    const { session, queue } = setup();
    const pager = (await session({ kind: "Collection", id: "posts" })).pages("listEntries");
    expect(await pager.next()).toEqual([]);
    expect(await pager.next()).toBeNull();
    expect(queue.authorizeObservation.mock.calls.map(([d]) => d.subresources)).toEqual([
      requirements(origin, [["editorial", "posts"]]),
      requirements(origin, [["editorial", "posts"]]),
    ]);
  });
  it("lists exact translations without loading a large entry, including when the requested ID comes last", async () => {
    const { session, get, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    get.mockImplementation(async (path) => {
      if (path.endsWith("/trash")) throw new ProviderError(403, "FORBIDDEN");
      if (path === "content/posts/en1/translations")
        return {
          translations: [
            { id: "fr1", locale: "fr", status: "published" },
            { id: story.id, locale: "en", status: "published" },
          ],
        };
      throw new ResponseTooLargeError();
    });
    expect(await posts.read("translations", { entryId: story.id })).toMatchObject([
      { id: "fr1" },
      { id: story.id },
    ]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [
        ["list", "posts"],
        ["published", "posts", "fr1"],
        ["published", "posts", story.id],
      ]),
    );
  });
  it("rejects slugs before recording translation dependencies and checks stable IDs after a rename", async () => {
    const { api, session, get, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    let slug = story.slug;
    get.mockImplementation(async (path) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path.endsWith("/translations")) return { translations: [{ ...story, slug }] };
      return { item: { ...story, slug }, _rev: "1" };
    });
    await expect(posts.read("translations", { entryId: story.slug })).rejects.toThrow(
      "different resource",
    );
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    expect(await posts.read("translations", { entryId: story.id })).toMatchObject([
      { id: story.id },
    ]);
    expect(
      get.mock.calls.every(([path]) => path.endsWith("/translations") || path.endsWith("/trash")),
    ).toBe(true);
    const needs = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(needs).toEqual(
      requirements(origin, [
        ["editorial", "posts"],
        ["draft", "posts", story.id],
      ]),
    );
    slug = "renamed";
    expect(await canRead(api, needs)).toEqual([true, true]);
  });
  it.each([
    [{ order: "asc" }, "createdAt"],
    [{ order: "desc" }, "createdAt"],
    [{ order: "asc", orderBy: "slug" }, "slug"],
  ] as const)("keeps the sort on every entry page for %j", async (sort, field) => {
    const { session, get } = setup();
    get.mockImplementation(async (path, params) =>
      path === "content/posts" && !params?.cursor
        ? { items: [], nextCursor: "second" }
        : { items: [] },
    );
    const posts = await session({ kind: "Collection", id: "posts" });
    const pages = posts.pages("listEntries", { options: { status: "published", ...sort } });
    expect(await pages.next()).toEqual([]);
    expect(await pages.next()).toEqual([]);
    expect(await pages.next()).toBeNull();
    pages.close();
    for (const cursor of [undefined, "second"])
      expect(get).toHaveBeenCalledWith(
        "content/posts",
        expect.objectContaining({ cursor, order: sort.order, orderBy: field }),
      );
  });
  it.each(["asc", "desc"])(
    "places new drafts on the newest page for %s creation order",
    async (order) => {
      const { session, get, queue } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      const first = await posts.write("createDraft", { input: { fields: { title: "First" } } });
      const next = await posts.write("createDraft", { input: { fields: { title: "Next" } } });
      const fallback = get.getMockImplementation()!;
      const saved = order === "asc" ? ["oldest", "latest"] : ["latest", "oldest"];
      get.mockImplementation(async (path, params) =>
        path === "content/posts"
          ? {
              items: [{ ...story, id: saved[params?.cursor ? 1 : 0] }],
              nextCursor: params?.cursor ? undefined : "second",
            }
          : fallback(path, params),
      );
      const pages = posts.pages<Data[]>("listEntries", { options: { order, status: "draft" } });
      expect((await pages.next())?.map((row) => row.id)).toEqual(
        order === "asc" ? ["oldest"] : [next, first, "latest"],
      );
      expect((await pages.next())?.map((row) => row.id)).toEqual(
        order === "asc" ? ["latest", first, next] : ["oldest"],
      );
      expect(await pages.next()).toBeNull();
      pages.close();
      expect(
        queue.authorizeObservation.mock.calls.every(
          ([o]) => !o.subresources?.some((id) => id.includes("pending")),
        ),
      ).toBe(true);
      expect(
        await posts.read("listEntries", { options: { orderBy: "slug", order } }),
      ).toMatchObject([{ id: saved[0] }]);
    },
  );
  it.each(["NOT_FOUND", "COLLECTION_NOT_FOUND"])(
    "settles a queued publication after a confirmed missing entry lookup (%s)",
    async (code) => {
      const { session, get, send, tool, actions, queue } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      await posts.child("Entry", story.id).write("publish", { revision: "1" });
      const [key] = queue.submitAction.mock.calls[0];
      get.mockRejectedValueOnce(new ProviderError(503, code));
      expect((await actions.applyResult(key)).failed?.retryable).toBe(true);
      get.mockRejectedValueOnce(new ProviderError(404, code));
      const { failed } = await actions.applyResult(key);
      expect(get).toHaveBeenLastCalledWith("content/posts/en1");
      expect(failed?.retryable).toBe(false);
      expect(failed?.message).toContain("reopen the entry");
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(send).not.toHaveBeenCalled();
      expect(tool).not.toHaveBeenCalled();
    },
  );
  it("merges a pending publication in the site's order across the page boundary", async () => {
    const { session, get } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    await posts.child("Entry", story.id).write("publish", { revision: "1" });
    const fallback = get.getMockImplementation()!;
    get.mockImplementation(async (path, params) => {
      if (path !== "content/posts") return fallback(path, params);
      expect(params).toMatchObject({ order: "asc", orderBy: "createdAt", status: undefined });
      const published = (id: string) => ({ ...story, id, status: "published" });
      return params?.cursor
        ? { items: [story, published("last")] }
        : { items: [published("first"), { ...story, id: "private" }], nextCursor: "two" };
    });
    const pages = posts.pages("listEntries", { options: { order: "asc", status: "published" } });
    expect(await pages.next()).toMatchObject([{ id: "first" }]);
    expect(await pages.next()).toMatchObject([
      { id: story.id, status: "published" },
      { id: "last" },
    ]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it.each([true, false])(
    "resumes a published cursor after rejection with draft access %s",
    async (allowed) => {
      const { session, get, queue, actions } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      await posts.child("Entry", story.id).write("publish", { revision: "1" });
      const fallback = get.getMockImplementation()!;
      let rejected = false;
      get.mockImplementation(async (path, params) => {
        if (rejected && !allowed && path.endsWith("/trash"))
          throw new ProviderError(403, "FORBIDDEN");
        if (path !== "content/posts") return fallback(path, params);
        expect(params?.status).toBe(rejected ? "published" : undefined);
        if (rejected && !allowed) return { items: [{ ...story, id: "last", status: "published" }] };
        return params?.cursor
          ? {
              items: [
                story,
                { ...story, id: "hidden" },
                { ...story, id: "last", status: "published" },
              ],
            }
          : { items: [], nextCursor: "two" };
      });
      const pages = posts.pages("listEntries", { options: { order: "asc", status: "published" } });
      expect(await pages.next()).toEqual([]);
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      rejected = true;
      expect(await pages.next()).toMatchObject([{ id: "last" }]);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [
          ["list", "posts"],
          ["published", "posts", "last"],
        ]),
      );
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it("leaves query matching to EmDash even when provisional fields or slugs contain the term", async () => {
    const { session, get } = setup();
    const fallback = get.getMockImplementation()!;
    get.mockImplementation(async (path, params) =>
      path === "content/posts" && params?.q === "ssue"
        ? { items: [{ ...story, data: { title: "SSUE report" } }] }
        : fallback(path, params),
    );
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createDraft", {
      input: { slug: "spring-edition", fields: { title: "April issue" } },
    });
    const search = (query: string) =>
      posts.read("listEntries", { options: { status: "draft", query } });
    expect(await search(" ssue ")).toMatchObject([{ id: story.id }]);
    expect(await search("edition")).toEqual([]);
    for (const query of ["  ", ""]) {
      expect(await search(query)).toMatchObject([{ id }]);
      const request = get.mock.calls.findLast(([path]) => path === "content/posts")!;
      expect(request[1]).not.toHaveProperty("q");
    }
  });
  it("authorizes every page of an array read and rejects repeating cursors", async () => {
    const { session, get, queue } = setup();
    const schema = await session({ kind: "Schema" });
    get
      .mockResolvedValueOnce({ items: [model], nextCursor: "next" })
      .mockResolvedValueOnce({ items: [{ id: "c2", slug: "pages", label: "Pages" }] });
    expect(await schema.read("listCollections")).toHaveLength(2);
    expect(get).toHaveBeenLastCalledWith("schema/collections", { cursor: "next" });
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["catalog"]]),
    );
    get.mockResolvedValue({ items: [], nextCursor: "repeat" });
    await expect(schema.read("listBlockTypes")).rejects.toThrow("complete list");
  });
  it.each([
    ["Site", "listCollections", "catalog"],
    ["Schema", "listCollections", "catalog"],
    ["Schema", "listBlockTypes", "blocks"],
  ] as const)("keeps %s.%s visible after a listed row is removed", async (kind, method, need) => {
    const { session, get, queue, api } = setup();
    const root = await session({ kind });
    get.mockResolvedValueOnce({ items: [model] });
    expect(await root.read(method)).toEqual([{ slug: model.slug, label: model.label }]);
    const needs = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(needs).toEqual(requirements(origin, [[need]]));
    get.mockResolvedValueOnce({ items: [] });
    expect(await canRead(api, needs)).toEqual([true]);
    get.mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    expect(await canRead(api, needs)).toEqual([false]);
  });
  it.each(["listCollections", "listBlockTypes"])(
    "rechecks %s after OAuth narrows on the same connection",
    async (method) => {
      const { session, get, queue } = setup();
      const schema = await session({ kind: "Schema" });
      get
        .mockResolvedValueOnce({ items: [model] })
        .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
      expect(await schema.read(method)).toHaveLength(1);
      await expect(schema.read(method)).rejects.toThrow("INSUFFICIENT_SCOPE");
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledTimes(2);
    },
  );
  it("authorizes every catalog observation", async () => {
    const { session, get, queue } = setup();
    await (await session(grant.ref)).read("listCollections");
    queue.authorizeObservation.mockRejectedValueOnce(new Error("denied"));
    await expect((await session(grant.ref)).read("listCollections")).rejects.toThrow("denied");
    expect(get).toHaveBeenCalledTimes(2);
  });
  it("checks all 10,000 observer targets in bounded RPCs under one generation", async () => {
    const ids = Array.from({ length: 10_000 }, (_, i) => String(i));
    const check = vi.fn(async (batch: string[]) => ({
      generation: "first",
      allowed: batch.map((id) => id !== "9876"),
    }));
    expect(await checkObserverBatches(ids, check)).toEqual(ids.map((id) => id !== "9876"));
    expect(check.mock.calls.flatMap(([batch]) => batch)).toEqual(ids);
    expect(check.mock.calls.every(([batch]) => batch.length <= 32)).toBe(true);

    // A reconnect between batches is no verdict on the observer. Fail the check.
    check.mockResolvedValueOnce({ generation: "previous", allowed: Array<boolean>(32).fill(true) });
    await expect(checkObserverBatches(ids, check)).rejects.toThrow("reconnected during the access");
    check.mockResolvedValueOnce({ generation: "first", allowed: [true] });
    await expect(checkObserverBatches(ids, check)).rejects.toThrow("Incomplete");
  });
  it.each(["within", "between"])(
    "restarts every observer probe when OAuth narrows %s batches",
    async (when) => {
      const ids = Array.from({ length: 65 }, (_, i) => String(i));
      let calls = 0;
      const check = vi.fn(async (batch: string[]) => {
        calls++;
        if (calls === 2 && when === "within") return null;
        return {
          generation: "same-server",
          scope: calls === 1 ? "media:read content:read" : "media:read",
          allowed: batch.map((id) => calls === 1 || id !== "1"),
        };
      });
      expect(await checkObserverBatches(ids, check)).toEqual(ids.map((id) => id !== "1"));
      expect(check.mock.calls.map(([batch]) => batch[0])).toEqual(["0", "32", "0", "32", "64"]);
      const unstable = vi.fn(async () => null);
      await expect(checkObserverBatches(ids, unstable)).rejects.toThrow(
        "permissions changed during the access check",
      );
      expect(unstable).toHaveBeenCalledTimes(2);
    },
  );
  it("checks draft access without buffering a large unrelated Trash row", async () => {
    const { api, session, get } = setup();
    const cancel = vi.fn();
    vi.mocked(api.binary).mockImplementation(async (path, params) => {
      if (path === "content/posts/trash") expect(params).toEqual({ limit: 1 });
      else expect(path).toBe("content/posts/permission-check/revisions/editors");
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
          },
          cancel,
        }),
      );
    });
    const posts = await session({ kind: "Collection", id: "posts" });
    get.mockImplementation(async (path) => {
      if (path === "content/posts/trash") throw new ResponseTooLargeError();
      return { items: [] };
    });
    const needs = requirements(origin, [
      ["editorial", "posts"],
      ["trashed", "posts", "old"],
    ]);
    expect(await canRead(api, needs)).toEqual([true, true]);
    expect(await posts.read("listEntries", { options: { status: "draft" } })).toEqual([]);
    expect(cancel).toHaveBeenCalledTimes(3);
    await expect(posts.read("listTrash")).rejects.toThrow(ResponseTooLargeError);
    vi.mocked(api.binary).mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, needs)).toEqual([false, false]);
    await expect(posts.read("listEntries", { options: { status: "draft" } })).rejects.toThrow(
      "Draft access",
    );
  });
  it("fails observer checks split across two connections to the same site", async () => {
    const { api, get, epoch } = setup();
    const ids = requirements(origin, [["catalog"], ["library"]]);
    get.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      epoch.mockResolvedValue("new-connection");
      return {};
    });
    await expect(canRead(api, ids)).rejects.toThrow("reconnected during the access check");
    expect(get).toHaveBeenCalledTimes(2);
  });
  it("distinguishes published, draft, private, unknown and wrong-site reads", async () => {
    const { api, get } = setup();
    get.mockResolvedValue({ item: { ...story, status: "published" } });
    const ids = requirements(origin, [
      ["published", "posts", "en1"],
      ["draft", "posts", "en1"],
      ["restricted-Users"],
      ["other"],
    ]);
    expect(
      await canRead(api, [...ids, ...requirements("https://other.example.com", [["catalog"]])]),
    ).toEqual([true, false, false, false, false]);
    get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [ids[0]])).toEqual([false]);
    get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
    await expect(canRead(api, [ids[0]])).rejects.toThrow("503");
  });
  it("keeps historical publications visible to draft readers after unpublication", async () => {
    const { api, get } = setup();
    const ids = requirements(origin, [["published", "posts", story.id]]);
    expect(await canRead(api, ids)).toEqual([true]);
    for (const response of [
      { item: story },
      { item: { ...story, id: "another" }, _rev: "1" },
      { item: { ...story, type: "pages" }, _rev: "1" },
    ]) {
      get.mockResolvedValueOnce(response);
      expect(await canRead(api, ids)).toEqual([false]);
    }
    get
      .mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"))
      .mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, ids)).toEqual([false]);
    expect(get).toHaveBeenLastCalledWith("content/posts/permission-check/revisions/editors");
  });
  it("moves pending single and bulk decisions between private moderation inboxes", async () => {
    const { session, get, queue } = setup();
    const ref = { kind: "Moderation" } as const;
    const inbox = await session(ref, "moderating");
    const other = await session(ref, "reading");
    const comments = [
      { id: "one", body: "First", status: "pending", collection: "posts" },
      { id: "two", body: "Second", status: "pending", collection: "posts" },
      { id: "three", body: "Last", status: "spam", collection: "pages" },
      { id: "four", body: "Old", status: "approved", collection: "posts" },
    ];
    get.mockImplementation(async (path, params) => {
      if (path.endsWith("/counts")) return { pending: 2, spam: 1, approved: 1, trash: 0 };
      if (path !== "admin/comments") return comments.find((row) => path.endsWith("/" + row.id))!;
      return {
        items: comments.filter(
          (row) =>
            row.status === params?.status &&
            (!params?.collection || row.collection === params.collection) &&
            (!params?.search || row.body.includes(String(params.search))),
        ),
      };
    });
    await expect(
      inbox.write("bulk", { ids: Array(101).fill("one"), action: "spam" }),
    ).rejects.toThrow("100");
    await inbox.write("setStatus", { id: "one", status: "approved" });
    await inbox.write("bulk", { ids: ["two", "three"], action: "approve" });
    await inbox.write("bulk", { ids: ["four"], action: "spam" });
    expect(await inbox.read("list")).toEqual([]);
    expect(await inbox.read("list", { options: { status: "approved" } })).toMatchObject([
      { id: "one", status: "approved" },
      { id: "two", status: "approved" },
      { id: "three", status: "approved" },
    ]);
    expect(
      await inbox.read("list", {
        options: { status: "approved", collection: "posts", search: "Second" },
      }),
    ).toMatchObject([{ id: "two" }]);
    expect(await inbox.read("get", { id: "three" })).toMatchObject({ status: "approved" });
    expect(await inbox.read("get", { id: "four" })).toMatchObject({ status: "spam" });
    await inbox.write("setStatus", { id: "three", status: "trash" });
    expect(await inbox.read("counts")).toEqual({ pending: 0, approved: 2, trash: 1, spam: 1 });
    expect(await other.read("list")).toEqual(comments.slice(0, 2));
    for (const [observation] of queue.authorizeObservation.mock.calls)
      expect(observation).toMatchObject({
        containsRestrictedData: true,
        subresources: requirements(origin, [["restricted-Moderation"]]),
      });
  });
  it.each(["delete", "bulk"])(
    "shows the reply cascade before %s and withholds incomplete moderation data",
    async (method) => {
      const { session, get, queue, actions } = setup();
      const ref = { kind: "Moderation" } as const;
      const editor = await session(ref, "editor");
      const other = await session(ref, "other");
      await editor.write(
        method,
        method === "bulk" ? { ids: ["parent"], action: "delete" } : { id: "parent" },
      );
      const [id, approval] = queue.submitAction.mock.calls[0];
      expect(approval.autoApprovable).toBe(false);
      expect(JSON.stringify(approval)).toContain("all their replies");
      for (const read of ["list", "counts", "get"])
        await expect(editor.read(read, { id: "child" })).rejects.toThrow(
          "comment deletion decision",
        );
      expect(get).not.toHaveBeenCalled();
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
      get.mockResolvedValue({ items: [{ id: "child", status: "pending" }] });
      expect(await other.read("list")).toMatchObject([{ id: "child" }]);
      await actions.reject(id);
      expect(await editor.read("list")).toMatchObject([{ id: "child" }]);
    },
  );
  it("refuses empty IDs before any moderation action can poison later reads", async () => {
    const { session, queue, get } = setup();
    const inbox = await session({ kind: "Moderation" });
    for (const id of ["", "  ", "a/b"]) {
      await expect(inbox.write("setStatus", { id, status: "spam" })).rejects.toThrow();
      await expect(inbox.write("delete", { id })).rejects.toThrow();
      await expect(inbox.write("bulk", { ids: ["valid", id], action: "trash" })).rejects.toThrow();
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({ items: [] });
    expect(await inbox.read("list")).toEqual([]);
  });
  it("rescans earlier source pages for decisions queued between inbox pages", async () => {
    const { session, get } = setup();
    const inbox = await session({ kind: "Moderation" });
    get.mockImplementation(async (_path, params) => {
      if (params?.status === "approved")
        return params.cursor
          ? { items: [{ id: "last", status: "approved" }] }
          : { items: [], nextCursor: "second" };
      if (params?.status === "pending")
        return {
          items: [
            { id: "one", status: "pending" },
            { id: "two", status: "pending" },
          ],
        };
      return { items: [] };
    });
    await inbox.write("setStatus", { id: "one", status: "approved" });
    const pages = inbox.pages("list", { options: { status: "approved" } });
    expect(await pages.next()).toMatchObject([{ id: "one" }]);
    await inbox.write("bulk", { ids: ["two"], action: "approve" });
    expect(await pages.next()).toMatchObject([{ id: "last" }, { id: "two" }]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("does not inject a delivered main-page comment after a new moderation decision", async () => {
    const { session, get } = setup();
    const inbox = await session({ kind: "Moderation" });
    let moved = false;
    get.mockImplementation(async (_path, params) => {
      if (params?.status === "approved")
        return params.cursor
          ? { items: [{ id: "last", status: "approved" }] }
          : { items: [{ id: "first", status: "approved" }], nextCursor: "second" };
      return {
        items:
          moved && params?.status === "spam"
            ? [
                { id: "first", status: "spam" },
                { id: "new", status: "spam" },
              ]
            : [],
      };
    });
    const pages = inbox.pages("list", { options: { status: "approved" } });
    expect(await pages.next()).toMatchObject([{ id: "first" }]);
    moved = true;
    await inbox.write("bulk", { ids: ["first", "new"], action: "approve" });
    expect(await pages.next()).toMatchObject([{ id: "last" }, { id: "new" }]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("retains both inbox cursors while approved comments move in from later pages", async () => {
    const { session, get, queue, actions } = setup();
    const inbox = await session({ kind: "Moderation" });
    const moved = { id: "moved", status: "pending" };
    get.mockImplementation(async (_path, params) => {
      if (params?.status === "pending")
        return params.cursor ? { items: [moved] } : { items: [], nextCursor: "pending-next" };
      if (params?.status === "approved") {
        if (params.cursor === "last") return { items: [{ ...moved, status: "approved" }] };
        return params.cursor
          ? { items: [], nextCursor: "last" }
          : { items: [{ id: "other", status: "approved" }], nextCursor: "approved-next" };
      }
      return { items: [] };
    });
    await inbox.write("setStatus", { id: "moved", status: "approved" });
    const pages = inbox.pages("list", { options: { status: "approved", search: "match" } });
    expect(await pages.next()).toMatchObject([{ id: "other" }]);
    expect(await pages.next()).toMatchObject([{ id: "moved", status: "approved" }]);
    for (const status of ["pending", "approved"])
      expect(get).toHaveBeenCalledWith(
        "admin/comments",
        expect.objectContaining({ cursor: status + "-next", status, search: "match" }),
      );
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(await pages.next()).toEqual([]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("projects the ordered rows of the private missing-page summary", async () => {
    const { session, get, queue } = setup();
    const redirects = await session({ kind: "Redirects" });
    const items = [
      { path: "/removed", count: 8 },
      { path: "/old", count: 1 },
    ];
    get.mockResolvedValueOnce({ items: items.map((row) => ({ ...row, ignored: "metadata" })) });
    expect(await redirects.read("missingPageCounts", { limit: 2 })).toEqual(items);
    expect(get).toHaveBeenCalledWith("redirects/404s/summary", { limit: 2 });
    expect(queue.authorizeObservation.mock.calls[0][0]).toMatchObject({
      containsRestrictedData: true,
      subresources: requirements(origin, [["restricted-Redirects"]]),
    });
    get.mockResolvedValueOnce({ items: [] });
    expect(await redirects.read("missingPageCounts")).toEqual([]);
  });
  it("does not advance an export to read its status", async () => {
    const { api, get, send } = setup();
    get.mockResolvedValue({ operation: { id: "x", state: "running" } });
    const result = await lookup(api, grant, { kind: "Export", id: "x" }, "status");
    expect(result.value).toMatchObject({ state: "running" });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("queued changes", () => {
  it("simulates edits before applying, supplies the version, then prevents duplicate execution", async () => {
    const { session, actions, send, queue } = setup();
    const s = await session(collectionEntry);
    await s.write("update", { revision: "1", changes: { fields: { title: "A new story" } } });
    expect(send).not.toHaveBeenCalled();
    expect(await s.read("read")).toMatchObject({
      title: "A new story",
      fields: { title: "A new story" },
    });
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(description.autoApprovable).toBe(true);
    await actions.apply(id);
    await actions.apply(id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "content/posts/en1",
      expect.objectContaining({ data: { title: "A new story" }, _rev: "1" }),
      undefined,
    );
  });
  it("allows only one pending save per entry revision in the same branch", async () => {
    const { session, actions, queue, get } = setup();
    const entry = await session(collectionEntry, "editing");
    const reopened = await session({ ...collectionEntry, locale: undefined }, "editing");
    const other = await session(collectionEntry, "separate");
    const title = { revision: "1", changes: { fields: { title: "First" } } };
    const slug = { revision: "1", changes: { slug: "second" } };
    await entry.write("update", title);
    await expect(reopened.write("update", slug)).rejects.toThrow("Combine compatible changes");
    await expect(entry.write("publish", { revision: "1" })).rejects.toThrow("revision is pending");
    expect(await entry.read("read")).toMatchObject({ title: "First", slug: story.slug });
    get.mockImplementationOnce(async () => ({ item: { ...story, type: "pages" }, _rev: "1" }));
    get.mockImplementationOnce(async () => ({ item: { ...model, slug: "pages" } }));
    const page = await session({ ...collectionEntry, collection: "pages" }, "editing");
    await page.write("update", slug);
    await other.write("update", slug);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await reopened.write("update", slug);
    expect(queue.submitAction).toHaveBeenCalledTimes(4);
  });
  it("reserves a revision while Workshop is still acknowledging a submission", async () => {
    const { session, queue } = setup();
    const entry = await session(collectionEntry);
    const save = () => entry.write("update", { revision: "1", changes: { slug: "new" } });
    const results = await Promise.allSettled([save(), save()]);
    expect(results.map((r) => r.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it.each(["implicit", "configured", "unavailable"])(
    "matches pending draft locale spellings using %s site settings",
    async (mode) => {
      const { session, get, queue } = setup();
      const fallback = get.getMockImplementation()!;
      get.mockImplementation(async (path, params) => {
        if (path !== "manifest") return fallback(path, params);
        if (mode === "unavailable") throw new ProviderError(403, "FORBIDDEN");
        return {
          contentLocale: { defaultLocale: "en", implicit: mode === "implicit" },
          i18n: mode === "configured" ? { locales: ["en", "fr"] } : null,
        };
      });
      const posts = await session({ kind: "Collection", id: "posts" });
      const list = (locale: string) =>
        posts.read("listEntries", { options: { status: "draft", locale } });
      const locales = requirements(origin, [["content-locales"]])[0];
      const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
      for (const locale of ["fr", "en"]) {
        const id = await posts.write("createDraft", { input: { fields: story.data, locale } });
        expect(await list(locale)).toMatchObject([{ id, locale }]);
        expect(observed()).not.toContain(locales);
        expect(await list(locale.toUpperCase())).toMatchObject(
          mode === "configured" ? [{ id, locale }] : [],
        );
        expect(observed()?.includes(locales)).toBe(mode === "configured");
      }
    },
  );
  it.each(["en", "fr"])(
    "uses the %s site default and canonical locales for pending drafts",
    async (defaultLocale) => {
      const { session, get, queue, api } = setup();
      const fallback = get.getMockImplementation()!;
      get.mockImplementation(async (path, params) =>
        path === "manifest"
          ? {
              contentLocale: { defaultLocale },
              i18n: { locales: ["en", "fr"], localeAliases: { "fr-CA": "fr" } },
            }
          : fallback(path, params),
      );
      const posts = await session({ kind: "Collection", id: "posts" });
      const implicit = await posts.write("createDraft", { input: { fields: story.data } });
      const explicit = await posts.write("createDraft", {
        input: { fields: story.data, locale: "FR" },
      });
      const list = (locale: string) =>
        posts.read<Data[]>("listEntries", { options: { status: "draft", locale } });
      expect(await list("en")).toMatchObject(
        defaultLocale === "en" ? [{ id: implicit, locale: "en" }] : [],
      );
      for (const locale of ["fr", "FR", "fr-CA"]) {
        expect(await list(locale)).toMatchObject([
          { id: explicit, locale: "fr" },
          ...(defaultLocale === "fr" ? [{ id: implicit, locale: "fr" }] : []),
        ]);
      }
      const need = requirements(origin, [["content-locales"]]);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toContain(need[0]);
      expect(await canRead(api, need)).toEqual([true]);
      get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
      expect(await canRead(api, need)).toEqual([false]);
    },
  );
  it("retains the saved draft page, cursor and observations during a manifest outage", async () => {
    const { session, get, queue } = setup();
    const fallback = get.getMockImplementation()!;
    const first = { ...story, locale: "fr" };
    const last = { ...first, id: "last" };
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") throw new ProviderError(503, "HTTP_ERROR");
      if (path === "content/posts")
        return params?.cursor ? { items: [last] } : { items: [first], nextCursor: "next" };
      return fallback(path, params);
    });
    const posts = await session({ kind: "Collection", id: "posts" });
    const options = { status: "draft", locale: "fr" };
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    const baseline = await posts.read("listEntries", { options });
    const savedNeeds = observed();
    await posts.write("createDraft", { input: { fields: story.data } });
    await posts.write("createDraft", { input: { fields: story.data, locale: "fr-CA" } });
    const pages = posts.pages("listEntries", { options });
    expect(await pages.next()).toEqual(baseline);
    expect(observed()).toEqual(savedNeeds);
    expect(await pages.next()).toMatchObject([{ id: last.id }]);
    expect(get.mock.calls.filter(([path]) => path === "manifest")).toHaveLength(1);
  });
  it("uses filtered collection rows to confirm draft aliases missing from the site manifest", async () => {
    const { session, get, queue } = setup();
    const fallback = get.getMockImplementation()!;
    const french = { ...story, locale: "fr" };
    let proof: "saved" | "empty" | "unavailable" = "saved";
    get.mockImplementation(async (path, params) => {
      if (path === "manifest")
        return {
          contentLocale: { defaultLocale: "en", implicit: false },
          i18n: { defaultLocale: "en", locales: ["en", "fr"], prefixDefaultLocale: false },
        };
      if (path === "content/posts") {
        if (params?.status === "draft") return { items: params.locale === "fr-CA" ? [french] : [] };
        if (params?.locale === "fr-CA") {
          if (proof === "unavailable") throw new ProviderError(503, "HTTP_ERROR");
          return { items: proof === "saved" ? [{ ...french, status: "published" }] : [] };
        }
        return { items: [] };
      }
      return fallback(path, params);
    });
    const posts = await session({ kind: "Collection", id: "posts" });
    const create = (locale: string) =>
      posts.write("createDraft", { input: { fields: story.data, locale } });
    const first = await create("fr-CA");
    const second = await create("fr-CA");
    const native = await create("fr");
    const list = (locale: string) =>
      posts.read("listEntries", { options: { status: "draft", locale } });
    const localeNeed = requirements(origin, [["content-locales"]])[0];
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    expect(await list("fr")).toMatchObject([
      { id: native },
      { id: second, locale: "fr" },
      { id: first, locale: "fr" },
    ]);
    expect(observed()).toContain(localeNeed);
    const probes = () =>
      get.mock.calls.filter(
        ([path, params]) =>
          path === "content/posts" && params?.locale === "fr-CA" && !params.status,
      );
    expect(probes()).toHaveLength(1);
    proof = "unavailable";
    expect(await list("fr-CA")).toMatchObject([
      { id: native, locale: "fr" },
      { id: second },
      { id: first },
      { id: french.id },
    ]);
    expect(probes()).toHaveLength(1);
    expect(observed()).toContain(localeNeed);
    expect(await list("fr")).toMatchObject([{ id: native }]);
    expect(observed()).not.toContain(localeNeed);
    proof = "empty";
    expect(await list("fr")).toMatchObject([{ id: native }]);
    expect(observed()).not.toContain(localeNeed);
    await create("de-AT");
    expect(await list("de-AT")).toEqual([]);
  });
  it.each([true, false])(
    "keeps saved pages independent of unrelated draft locales (manifest access %s)",
    async (admin) => {
      const { session, get, queue } = setup();
      const fallback = get.getMockImplementation()!;
      get.mockImplementation(async (path, params) => {
        if (path === "manifest") {
          if (!admin) throw new ProviderError(403, "FORBIDDEN");
          return { contentLocale: { defaultLocale: "fr" } };
        }
        if (path === "content/posts")
          return { items: [{ ...story, status: params?.status ?? "draft" }] };
        return fallback(path, params);
      });
      const posts = await session({ kind: "Collection", id: "posts" });
      const id = await posts.write("createDraft", { input: { fields: story.data } });
      expect(
        await posts.read("listEntries", { options: { status: "published", locale: "en" } }),
      ).toMatchObject([{ id: story.id }]);
      expect(get.mock.calls.some(([path]) => path === "manifest")).toBe(false);
      expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
        requirements(origin, [
          ["list", "posts"],
          ["published", "posts", story.id],
        ]),
      );
      expect(
        await posts.read("listEntries", { options: { status: "draft", locale: "en" } }),
      ).toMatchObject([{ id: story.id }]);
      expect(queue.authorizeObservation.mock.calls[1][0].subresources).not.toContain(
        requirements(origin, [["content-locales"]])[0],
      );
      expect(await posts.read("listEntries")).toMatchObject([{ id }, { id: story.id }]);
    },
  );
  it("tracks a draft's first pending edit across resolution of its ID and revision", async () => {
    const { session, actions, queue, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createDraft", { input: { fields: story.data } });
    const pending = posts.child("Entry", id);
    const { revision } = await pending.read<Data>("read");
    const update = { revision, changes: { slug: "new" } };
    await pending.write("update", update);
    await expect(pending.write("update", update)).rejects.toThrow("revision is pending");
    send.mockResolvedValueOnce({ item: story, _rev: "1" });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    const saved = posts.child("Entry", story.id);
    await expect(saved.write("update", { ...update, revision: "1" })).rejects.toThrow(
      "revision is pending",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("recovers an accepted submission when only the reply was lost", async () => {
    const { session, actions, queue, send } = setup();
    queue.submitAction.mockRejectedValueOnce(new Error("lost reply"));
    queue.holdsAction.mockResolvedValueOnce(true);
    const editor = await session(collectionEntry);
    await editor.write("update", { revision: "1", changes: { fields: { title: "Recovered" } } });
    const [id] = queue.submitAction.mock.calls[0];
    expect(queue.holdsAction).toHaveBeenCalledWith(id);
    expect(await editor.read("read")).toMatchObject({ title: "Recovered" });
    await actions.apply(id);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])(
    "keeps import bytes until an interrupted submission settles (held = %s)",
    async (held) => {
      const { session, actions, queue, send, store } = setup();
      const transfers = await session({ kind: "Transfers" });
      const manifest = new Uint8Array([1, 2, 3]);
      queue.submitAction.mockRejectedValueOnce(new Error("lost reply"));
      queue.holdsAction.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(held);
      await expect(transfers.write("createImport", { manifest })).rejects.toThrow("lost reply");
      const [id] = queue.submitAction.mock.calls[0];
      expect(store.get("allocation:totalBytes")).toBe(manifest.length);
      transfers.close();
      (await session({ kind: "Transfers" })).close();
      expect(queue.holdsAction.mock.calls).toEqual([[id], [id]]);
      if (held) {
        send.mockResolvedValueOnce({ operation: { id: "import1" } });
        await actions.apply(id);
        expect(send).toHaveBeenCalledWith("POST", "admin/transfer/imports", manifest);
      } else {
        expect(await actions.apply(id)).toEqual([]);
        expect(send).not.toHaveBeenCalled();
      }
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it("keeps a draft and its dependent edits on their originating branch", async () => {
    const { session, queue } = setup();
    const ref: Ref = { kind: "Collection", id: "posts" };
    const posts = await session(ref, "drafting");
    const other = await session(ref, "reviewing");
    const id = await posts.write("createDraft", { input: { fields: { title: "Draft" } } });
    const entry = posts.child("Entry", id);
    const draft = await entry.read<{ title: string; revision: string }>("read");
    expect(draft.title).toBe("Draft");
    const unrelated = other.child("Entry", id);
    await expect(unrelated.read("read")).rejects.toThrow("no longer pending");
    await expect(unrelated.write("publish", { revision: draft.revision })).rejects.toThrow(
      "depends on",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    await entry.write("update", { revision: draft.revision, changes: { fields: { title: null } } });
    expect(await entry.read("read")).toMatchObject({ title: undefined, fields: { title: null } });
    expect(await posts.read("listEntries")).toMatchObject([{ id, title: undefined }]);
    expect(await other.read("listEntries")).toEqual([]);
  });
  it("rechecks the visitor grant after the last credential refresh and before dispatch", async () => {
    let write = true;
    const account = {
      epoch: async (_identity?: string, permission?: string) => {
        if (permission === "visitor" && !write) throw new Error("content:write required");
        return "first";
      },
      async getConnection() {
        write = false;
        return { authorization: "narrowed", generation: 1, sessionId: "current" };
      },
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    };
    const dispatched = vi.fn();
    const api = new EmDashApi(origin, account).forAction("first", dispatched);
    await api.epoch("visitor");
    await expect(api.send("POST", "comments/posts/en1", { body: "pending" })).rejects.toThrow(
      "content:write",
    );
    expect(dispatched).not.toHaveBeenCalled();
  });
  it("keeps public form refusals distinct and discards untrusted diagnostics", async () => {
    const api = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    try {
      for (const code of [
        "COMMENTS_DISABLED",
        "COMMENTS_CLOSED",
        "TURNSTILE_FAILED",
        "COMMENT_REJECTED",
        "VALIDATION_ERROR",
      ]) {
        const status = code === "VALIDATION_ERROR" ? 400 : 403;
        vi.stubGlobal("fetch", async () =>
          Response.json({ error: { code, message: "private" } }, { status }),
        );
        await expect(api.send("POST", "comments/posts/en1", {})).rejects.toMatchObject({
          status,
          code,
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("checks that a visitor comment still targets a public entry at submission and dispatch", async () => {
    const { session, get, actions, queue, send } = setup();
    const entry = await session(collectionEntry);
    const comment = {
      input: { authorName: "Reader", authorEmail: "reader@example.org", body: "Hello" },
    };
    const published = { ...story, status: "published" };
    for (const item of [
      story,
      { ...story, status: "scheduled" },
      { ...published, deletedAt: "yesterday" },
    ]) {
      get.mockResolvedValueOnce({ item, _rev: "1" });
      await expect(entry.write("postComment", comment)).rejects.toThrow("published entry");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue({ item: published, _rev: "1" });
    await entry.write("unpublish", { revision: "1" });
    await expect(entry.write("postComment", comment)).rejects.toThrow("pending unpublish");
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await entry.write("postComment", comment);
    get.mockResolvedValueOnce({ item: story, _rev: "2" });
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[1][0]);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(send).not.toHaveBeenCalled();
  });
  it("checks visitor comment limits and email syntax before asking for approval", async () => {
    const { session, queue, get } = setup();
    const editor = await session(article);
    get.mockResolvedValue({ item: { ...story, status: "published" } });
    const valid = {
      body: "a".repeat(5000),
      authorName: "n".repeat(100),
      authorEmail: "e".repeat(242) + "@example.org",
    };
    for (const [field, value, issue] of [
      ["body", "", "5,000"],
      ["body", valid.body + " ", "5,000"],
      ["authorName", "", "100 characters"],
      ["authorName", valid.authorName + " ", "100 characters"],
      ["authorEmail", "reader", "email address"],
      ["authorEmail", "x" + valid.authorEmail, "254 characters"],
    ] as const)
      await expect(
        editor.write("postComment", { input: { ...valid, [field]: value } }),
      ).rejects.toThrow(issue);
    expect(queue.submitAction).not.toHaveBeenCalled();
    await editor.write("postComment", { input: valid });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("requires review for visitor comments, even when the name and body look ordinary", async () => {
    const { session, queue, send, get } = setup();
    const editor = await session(article);
    get.mockResolvedValue({ item: { ...story, status: "published" } });
    await editor.write("postComment", {
      input: { authorName: "Reader", authorEmail: "reader@example.org", body: "Hello" },
    });
    const [, description] = queue.submitAction.mock.calls[0];
    expect(description.autoApprovable).toBe(false);
    expect(description.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: "Author name", value: "Reader" }),
        expect.objectContaining({ label: "Author email", value: "reader@example.org" }),
        expect.objectContaining({ label: "Public comment", value: "Hello" }),
      ]),
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    [404, "NOT_FOUND", "public entry"],
    [403, "COMMENTS_CLOSED", "closed on this entry"],
    [403, "COMMENTS_DISABLED", "disabled for this collection"],
    [403, "TURNSTILE_FAILED", "Use its comment form"],
    [403, "COMMENT_REJECTED", "moderation policy"],
    [400, "VALIDATION_ERROR", "choose a parent"],
    [503, "COMMENTS_CLOSED", "may or may not have taken effect"],
    [400, "TURNSTILE_FAILED", "may or may not have taken effect"],
    [404, "HTTP_ERROR", "may or may not have taken effect"],
    [503, "NOT_FOUND", "may or may not have taken effect"],
    [429, "RATE_LIMITED", "Wait before resubmitting"],
    [429, "HTTP_ERROR", "may or may not have taken effect"],
    [503, "RATE_LIMITED", "may or may not have taken effect"],
  ] as const)(
    "classifies a visitor comment refusal of HTTP %i %s without a retry",
    async (status, code, message) => {
      const { session, actions, queue, send, get } = setup();
      const editor = await session(article);
      get.mockResolvedValue({ item: { ...story, status: "published" } });
      await editor.write("postComment", {
        input: {
          authorName: "Reader",
          authorEmail: "reader@example.org",
          body: "Hello",
          parentId: "one",
        },
      });
      send.mockRejectedValueOnce(new ProviderError(status, code));
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(message);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["update", "delete"])("rechecks the reviewed rule before redirect %s", async (method) => {
    const { session, get, send, queue, actions } = setup();
    const routes = await session({ kind: "Redirects" });
    const rule = {
      id: "route",
      source: "/old",
      destination: "/approved",
      type: 301,
      enabled: false,
      groupName: null,
    };
    const args = method === "update" ? { id: rule.id, patch: { enabled: true } } : { id: rule.id };
    for (const patch of [
      { source: "/other" },
      { destination: "/changed" },
      { type: 307 },
      { enabled: true },
      { groupName: "other" },
    ]) {
      get.mockResolvedValueOnce(rule);
      await routes.write(method, args);
      const [id, approval] = queue.submitAction.mock.calls.at(-1)!;
      expect(approval.autoApprovable).toBe(false);
      expect(JSON.stringify(approval)).toContain("/approved");
      expect(queue.authorizeObservation.mock.calls.at(-1)?.[0]).toMatchObject({
        containsRestrictedData: true,
        subresources: requirements(origin, [["restricted-Redirects"]]),
      });
      const changed = { ...rule, ...patch };
      get.mockResolvedValue(changed);
      expect(await routes.read("get", { id: rule.id })).toMatchObject(changed);
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.message).toContain("redirect changed");
    }
    expect(send).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(rule);
    await routes.write(method, args);
    const id = queue.submitAction.mock.calls.at(-1)![0];
    get.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({ ...rule, hits: 99 });
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    await actions.apply(id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0].slice(0, 2)).toEqual([
      method === "update" ? "PUT" : "DELETE",
      "redirects/route",
    ]);
  });
  it.each(["create", "update"])(
    "distinguishes redirect %s refusals from ambiguous failures",
    async (method) => {
      const { session, queue, get, send, actions } = setup();
      const routes = await session({ kind: "Redirects" });
      const saved = { id: "route", source: "/old", destination: "/home", enabled: true };
      get.mockResolvedValue(saved);
      for (const [status, code, reason] of [
        [409, "CONFLICT", "Choose another source"],
        [400, "VALIDATION_ERROR", "redirect loops"],
        [404, "NOT_FOUND", method === "update" ? "no longer exists" : null],
        [500, "CONFLICT", null],
        [409, "OTHER", null],
      ] as const) {
        await routes.write(
          method,
          method === "update"
            ? { id: "route", patch: { source: "/new" } }
            : { rule: { source: "/new", destination: "/home" } },
        );
        send.mockRejectedValueOnce(new ProviderError(status, code));
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls.at(-1)![0]);
        expect(failed?.retryable).toBe(false);
        expect(!!failed?.outcomeUnknown).toBe(reason === null);
        if (reason) expect(failed?.message).toContain(reason);
      }
    },
  );
  it("keeps a chained redirect approval tied to the preceding patch", async () => {
    const { session, get, send, actions, queue } = setup();
    const routes = await session({ kind: "Redirects" });
    const saved = { id: "one", source: "/a", destination: "/b", enabled: false, type: 302 };
    get.mockResolvedValue(saved);
    await routes.write("update", { id: "one", patch: { destination: "/c" } });
    await routes.write("update", { id: "one", patch: { enabled: true } });
    const [[first], [second, approval]] = queue.submitAction.mock.calls;
    expect(JSON.stringify(approval)).toContain("/c");
    await actions.reject(first);
    await expect(actions.apply(second)).rejects.toThrow("redirect changed");
    expect(send).not.toHaveBeenCalled();
  });
  it("filters edited and created redirects on each page while retaining the provider cursor", async () => {
    const { session, get } = setup();
    const ref = { kind: "Redirects" } as const;
    const routes = await session(ref, "editor");
    const other = await session(ref, "other");
    const rule = { source: "/before", destination: "/landing", enabled: true, groupName: "old" };
    const saved = { ...rule, id: "saved", auto: false };
    const automatic = { ...rule, id: "automatic", auto: true };
    get.mockImplementation(async (path, params) => {
      if (path === "redirects/saved") return saved;
      if (path === "redirects/automatic") return automatic;
      expect(path).toBe("redirects");
      const items = params?.cursor ? [automatic] : [saved];
      return {
        items: items.filter(
          (row) =>
            (params?.auto === undefined || params.auto === row.auto) &&
            (params?.enabled === undefined || params.enabled === row.enabled),
        ),
        nextCursor: params?.cursor ? undefined : "second",
      };
    });
    const patch = { destination: "/New%_Page", enabled: false, groupName: "marketing" };
    const id = await routes.write("create", { rule: { ...rule, source: "/added" } });
    for (const target of [id, saved.id, automatic.id])
      await routes.write("update", { id: target, patch });
    const options = { group: "marketing", enabled: false, search: "New%_" };
    const pages = routes.pages("list", { options });
    expect(await pages.next()).toMatchObject([
      { id, ...patch },
      { id: saved.id, ...patch },
      { id: automatic.id, ...patch },
    ]);
    expect(await pages.next()).toEqual([]);
    expect(get).toHaveBeenLastCalledWith(
      "redirects",
      expect.objectContaining({ cursor: "second" }),
    );
    expect(await pages.next()).toBeNull();
    pages.close();
    for (const filter of [
      { enabled: true },
      { group: "old" },
      { search: "landing" },
      { search: "New%X" },
      { search: "new%_" },
      { search: "ADDED" },
    ])
      expect(await routes.read("list", { options: filter })).toEqual([]);
    expect(await routes.read("list", { options: { ...options, auto: true } })).toMatchObject([
      { id: automatic.id },
    ]);
    expect(
      await routes.read("list", { options: { ...options, auto: false, search: "added" } }),
    ).toMatchObject([{ id }]);
    expect(await other.read("list", { options: { enabled: false } })).toEqual([]);
    expect(get).toHaveBeenLastCalledWith("redirects", expect.objectContaining({ enabled: false }));
    await routes.write("update", { id, patch: { type: 410 } });
    expect(await routes.read("get", { id })).toMatchObject({ destination: "" });
    expect(await routes.read("list", { options })).toMatchObject([
      { id: saved.id },
      { id: automatic.id },
    ]);
  });
  it("deduplicates only redirects delivered on this cursor before the pending edits changed", async () => {
    const { session, get, actions, queue } = setup();
    const routes = await session({ kind: "Redirects" });
    const rule = { source: "/News", destination: "/original", enabled: true };
    const injected = { ...rule, id: "injected" };
    const hidden = { ...rule, id: "hidden" };
    const later = { ...rule, id: "later" };
    get.mockImplementation(async (path, query) => {
      if (path === "redirects/injected") return injected;
      if (path === "redirects/hidden") return hidden;
      if (path === "redirects/later") return later;
      return query?.cursor === "next"
        ? { items: [injected, later, hidden] }
        : { items: [], nextCursor: "next" };
    });
    await routes.write("update", { id: injected.id, patch: { destination: "/first" } });
    await routes.write("update", { id: hidden.id, patch: { source: "/hidden" } });
    const pages = routes.pages("list", { options: { search: "News" } });
    expect(await pages.next()).toMatchObject([{ id: injected.id, destination: "/first" }]);
    for (const [id] of queue.submitAction.mock.calls) await actions.reject(id);
    await routes.write("update", { id: later.id, patch: { destination: "/last" } });
    expect(await pages.next()).toMatchObject([{ id: later.id, destination: "/last" }, hidden]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("defers case-dependent redirect matches when only one path changes", async () => {
    const { session, get } = setup();
    const routes = await session({ kind: "Redirects" });
    const saved = { id: "route", source: "/summer", destination: "/Summer" };
    get.mockImplementation(async (path) => (path === "redirects" ? { items: [saved] } : saved));
    await routes.write("update", { id: saved.id, patch: { destination: "/winter" } });
    expect(await routes.read("list", { options: { search: "Summer" } })).toEqual([]);
    expect(await routes.read("list", { options: { search: "summer" } })).toMatchObject([
      { source: "/summer", destination: "/winter" },
    ]);
  });
  it("preserves the site's case-sensitive search on unchanged redirect paths", async () => {
    const { session, get } = setup();
    const routes = await session({ kind: "Redirects" });
    const paths = [
      { id: "lower", source: "/news", destination: "/home" },
      { id: "upper", source: "/News", destination: "/home" },
      { id: "edited", source: "/other", destination: "/home" },
    ];
    get.mockImplementation(async (path, query) => {
      if (path === "redirects/edited") return paths[2];
      if (path === "redirects/lower") return paths[0];
      return { items: paths.filter((row) => row.source.includes(String(query?.search ?? ""))) };
    });
    await routes.write("update", { id: "lower", patch: { enabled: false } });
    await routes.write("update", { id: "edited", patch: { destination: "/News" } });
    get.mockClear();
    expect(await routes.read("list", { options: { search: "News" } })).toMatchObject([
      { id: "upper" },
      { id: "edited", destination: "/News" },
    ]);
    expect(get).toHaveBeenCalledWith("redirects", expect.objectContaining({ search: "News" }));
    expect(get).not.toHaveBeenCalledWith("redirects/lower");
  });
  it.each([
    { options: { enabled: true, search: "News" }, patch: { enabled: true } },
    { options: { group: "show", search: "News" }, patch: { groupName: "show" } },
    { options: { enabled: true }, patch: { enabled: true } },
  ])(
    "recovers redirects before the cursor after changing $patch with $options",
    async ({ options, patch }) => {
      const { session, get } = setup();
      const routes = await session({ kind: "Redirects" });
      const row = {
        id: "seen",
        source: "/News",
        destination: "/home",
        groupName: "show",
        enabled: true,
      };
      const missed = { ...row, id: "missed", source: "/Néws", groupName: "hide", enabled: false };
      const excluded = { ...missed, id: "excluded", source: "/news" };
      const later = { ...row, id: "later" };
      get.mockImplementation(async (path, query) => {
        if (path === "redirects/missed") return missed;
        if (path === "redirects/excluded") return excluded;
        expect(path).toBe("redirects");
        expect(query?.search).toBe(options.search);
        if (query?.cursor === "two") return { items: [later], nextCursor: "three" };
        if (query?.cursor === "three") return { items: [missed, row] };
        if (query?.cursor === "scan") return { items: [missed] };
        if (!query?.enabled && !query?.group)
          return { items: options.search ? [row] : [row, excluded], nextCursor: "scan" };
        return { items: [row], nextCursor: "two" };
      });
      const pages = routes.pages<Data[]>("list", { options });
      expect(await pages.next()).toEqual([row]);
      for (const id of ["missed", "excluded"]) await routes.write("update", { id, patch });
      get.mockClear();
      const page = await pages.next();
      expect(page?.map((rule) => rule.id).toSorted()).toEqual(
        options.search ? ["later", "missed"] : ["excluded", "later", "missed"],
      );
      expect(page).toContainEqual({ ...missed, ...patch });
      expect(get).toHaveBeenCalledTimes(3);
      expect(await pages.next()).toEqual([]);
      expect(get).toHaveBeenCalledTimes(4);
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it("returns the main redirect page and resumes a bounded preview scan independently", async () => {
    const { session, get } = setup();
    const routes = await session({ kind: "Redirects" });
    const late = { id: "late", source: "/summer", destination: "/home", enabled: false };
    const outside = { ...late, id: "outside", source: "/winter" };
    const last = { ...late, id: "last", enabled: true };
    get.mockImplementation(async (path, query) => {
      if (path === "redirects/late") return late;
      if (path === "redirects/outside") return outside;
      if (query?.cursor === "last") return { items: [last] };
      if (query?.enabled === true) return { items: [], nextCursor: "last" };
      expect(query).toMatchObject({ search: "summer", auto: false, limit: 100 });
      if (!query?.cursor) return { items: [], nextCursor: "scan1" };
      if (query.cursor === "scan1") return { items: [], nextCursor: "scan2" };
      // A broken continuation must not make an unmatched rule loop forever.
      return { items: [late], nextCursor: "scan2" };
    });
    const pages = routes.pages("list", {
      options: { enabled: true, search: "summer", auto: false },
    });
    expect(await pages.next()).toEqual([]);
    for (const id of [late.id, outside.id])
      await routes.write("update", { id, patch: { enabled: true } });
    get.mockClear();
    expect(await pages.next()).toEqual([last]);
    expect(get).toHaveBeenCalledTimes(3);
    expect(await pages.next()).toEqual([{ ...late, enabled: true }]);
    expect(get).toHaveBeenCalledTimes(4);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it.each([true, false])(
    "shrinks supplemental searches at the same cursor (fits %s)",
    async (fits) => {
      const { session, get } = setup();
      const routes = await session({ kind: "Redirects" });
      const late = { id: "late", source: "/summer", destination: "/new", enabled: false };
      const last = { ...late, id: "last", enabled: true };
      const sizes: number[] = [];
      get.mockImplementation(async (path, query) => {
        if (path === "redirects/late") return late;
        if (query?.cursor === "last") return { items: [last] };
        if (query?.enabled === true) return { items: [], nextCursor: "last" };
        if (!query?.cursor) return { items: [], nextCursor: "scan" };
        expect(query.cursor).toBe("scan");
        sizes.push(Number(query.limit));
        if (!fits || Number(query.limit) > 25) throw new ResponseTooLargeError();
        return { items: [late] };
      });
      const pages = routes.pages("list", { options: { enabled: true, search: "summer" } });
      expect(await pages.next()).toEqual([]);
      await routes.write("update", { id: late.id, patch: { enabled: true } });
      expect(await pages.next()).toEqual(fits ? [last, { ...late, enabled: true }] : [last]);
      expect(sizes).toEqual(fits ? [100, 50, 25] : [100, 50, 25, 12, 6, 3, 1]);
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it.each(["approve", "reject"])(
    "rechecks saved search membership for deferred edits after %s",
    async (decision) => {
      const { session, get, actions, queue } = setup();
      const routes = await session({ kind: "Redirects" });
      const saved = Array.from({ length: 10 }, (_, i) => ({
        id: String(i),
        source: "/winter" + i,
        destination: "/home",
      }));
      get.mockImplementation(async (path, query) => {
        if (path !== "redirects") return saved[Number(path.split("/").at(-1))];
        expect(query?.search).toBe("summer");
        return { items: saved.filter((item) => item.destination === "/summer") };
      });
      for (const { id } of saved)
        await routes.write("update", { id, patch: { destination: "/summer" } });
      const pages = routes.pages("list", { options: { search: "summer" } });
      expect(await pages.next()).toHaveLength(8);
      for (const i of [8, 9]) {
        const [key] = queue.submitAction.mock.calls[i];
        if (decision === "approve") {
          await actions.apply(key);
          saved[i].destination = "/summer";
        } else await actions.reject(key);
      }
      get.mockClear();
      expect(await pages.next()).toEqual(decision === "approve" ? saved.slice(8) : []);
      expect(get).toHaveBeenCalledTimes(1);
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it("rescans an earlier search page when a deferred path and enabled flag save together", async () => {
    const { session, get, actions, queue } = setup();
    const routes = await session({ kind: "Redirects" });
    const saved = Array.from({ length: 9 }, (_, i) => ({
      id: String(i),
      source: "/winter" + i,
      destination: "/home",
      enabled: false,
    }));
    get.mockImplementation(async (path, query) => {
      if (path !== "redirects") return saved[Number(path.split("/").at(-1))];
      if (query?.enabled) return { items: [], nextCursor: "last" };
      if (query?.cursor === "last") return { items: [] };
      if (query?.cursor === "one") return { items: [], nextCursor: "two" };
      if (query?.cursor) return { items: [] };
      return { items: saved.filter((rule) => rule.destination === "/summer"), nextCursor: "one" };
    });
    const pages = routes.pages("list", { options: { search: "summer", enabled: true } });
    expect(await pages.next()).toEqual([]);
    const patch = { destination: "/summer", enabled: true };
    for (const { id } of saved) await routes.write("update", { id, patch });
    expect(await pages.next()).toHaveLength(8);
    await actions.apply(queue.submitAction.mock.calls[8][0]);
    Object.assign(saved[8], patch);
    expect(await pages.next()).toEqual([saved[8]]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("checks deferred search membership after the first of two path edits saves", async () => {
    const { session, get, queue, actions } = setup();
    const routes = await session({ kind: "Redirects" });
    const saved = Array.from({ length: 9 }, (_, i) => ({
      id: String(i),
      source: "/winter" + i,
      destination: "/home",
    }));
    get.mockImplementation(async (path, query) => {
      if (path !== "redirects") return saved[Number(path.split("/").at(-1))];
      expect(query?.search).toBe("summer");
      return { items: saved.filter((rule) => rule.destination === "/summer") };
    });
    const patch = { destination: "/summer" };
    for (const { id } of saved) await routes.write("update", { id, patch });
    await routes.write("update", { id: "8", patch: { ...patch, groupName: "events" } });
    const pages = routes.pages("list", { options: { search: "summer" } });
    expect(await pages.next()).toHaveLength(8);
    await actions.apply(queue.submitAction.mock.calls[8][0]);
    Object.assign(saved[8], patch);
    expect(await pages.next()).toEqual([{ ...saved[8], groupName: "events" }]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("bounds individual redirect lookups without dropping the tail after the last saved page", async () => {
    const { session, get } = setup();
    const routes = await session({ kind: "Redirects" });
    get.mockImplementation(async (path) =>
      path === "redirects"
        ? { items: [] }
        : { id: path.split("/").at(-1), source: "/winter", destination: "/home" },
    );
    for (let i = 0; i < 10; i++)
      await routes.write("update", { id: String(i), patch: { destination: "/summer" } });
    get.mockClear();
    const pages = routes.pages<Data[]>("list", { options: { search: "summer" } });
    expect(await pages.next()).toHaveLength(8);
    expect(get).toHaveBeenCalledTimes(9);
    expect(await pages.next()).toMatchObject([{ id: "8" }, { id: "9" }]);
    expect(get).toHaveBeenCalledTimes(11);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("supplements a redirect search after page one and advances only on delivery", async () => {
    const { session, get, queue } = setup();
    const routes = await session({ kind: "Redirects" });
    const old = { id: "old", source: "/old", destination: "/winter" };
    const hidden = { ...old, id: "hidden", source: "/fall" };
    const first = { ...old, id: "first", source: "/summer" };
    get.mockImplementation(async (path, query) => {
      if (path === "redirects/old") return old;
      if (path === "redirects/hidden") return hidden;
      if (path === "redirects/first") return first;
      if (query?.cursor === "two") return { items: [], nextCursor: "three" };
      if (query?.cursor === "three") return { items: [old, first], nextCursor: "four" };
      if (query?.cursor === "four") return { items: [] };
      return { items: [first], nextCursor: "two" };
    });
    const pages = routes.pages("list", { options: { search: "summer" } });
    expect(await pages.next()).toMatchObject([first]);
    await routes.write("update", { id: old.id, patch: { destination: "/summer" } });
    await routes.write("update", { id: first.id, patch: { destination: "/summer" } });
    await routes.write("update", { id: hidden.id, patch: { destination: "/spring" } });
    const id = await routes.write("create", { rule: { source: "/sun", destination: "/summer" } });
    queue.authorizeObservation.mockRejectedValueOnce(new Error("denied"));
    await expect(pages.next()).rejects.toThrow("denied");
    get.mockClear();
    expect(await pages.next()).toMatchObject([{ id }, { id: old.id, destination: "/summer" }]);
    expect(get).not.toHaveBeenCalledWith("redirects/first");
    expect(get).toHaveBeenCalledWith("redirects/old");
    get.mockClear();
    expect(await pages.next()).toEqual([]);
    expect(get).toHaveBeenCalledTimes(1);
    await routes.write("update", { id: hidden.id, patch: { source: "/summer/new" } });
    expect(await pages.next()).toMatchObject([{ id: hidden.id, destination: "/spring" }]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it.each(["path", "group", "enabled", "delete"])(
    "rechecks a consumed redirect when a %s edit is rejected",
    async (kind) => {
      const { session, get, actions, queue } = setup();
      const routes = await session({ kind: "Redirects" });
      const rule = {
        id: "r",
        source: "/old",
        destination: "/summer",
        enabled: true,
        groupName: "news",
      };
      const options =
        kind === "group"
          ? { group: "news" }
          : kind === "enabled"
            ? { enabled: true }
            : { search: "summer" };
      get.mockImplementation(async (path, query) => {
        if (path === "redirects/r") return rule;
        if (query?.cursor === "second") return { items: [], nextCursor: "third" };
        if (query?.cursor === "third") return { items: [], nextCursor: "last" };
        if (query?.cursor === "last") return { items: [rule] };
        return { items: [rule], nextCursor: "second" };
      });
      if (kind === "delete") await routes.write("delete", { id: rule.id });
      else
        await routes.write("update", {
          id: rule.id,
          patch:
            kind === "group"
              ? { groupName: "hide" }
              : kind === "enabled"
                ? { enabled: false }
                : { destination: "/winter" },
        });
      const pages = routes.pages("list", { options });
      expect(await pages.next()).toEqual([]);
      get.mockClear();
      expect(await pages.next()).toEqual([]);
      expect(get).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenLastCalledWith("redirects/r");
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      expect(await pages.next()).toEqual([rule]);
      expect(await pages.next()).toEqual([]);
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it.each(["type", "path", "hits"])(
    "rechecks a hidden redirect after its saved %s changes",
    async (field) => {
      const { session, get } = setup();
      const routes = await session({ kind: "Redirects" });
      const saved = { id: "rule", source: "/old", destination: "/summer", type: 301, hits: 0 };
      get.mockImplementation(async (path, query) => {
        if (path === "redirects/rule") return saved;
        expect(query?.search).toBe("summer");
        if (query?.cursor === "after") return { items: [] };
        return { items: saved.destination.includes("summer") ? [saved] : [], nextCursor: "after" };
      });
      await routes.write("update", { id: saved.id, patch: { destination: "/winter" } });
      const pages = routes.pages("list", { options: { search: "summer" } });
      expect(await pages.next()).toEqual([]);
      if (field === "type") saved.type = 302;
      else if (field === "path") saved.destination = "/Summer";
      else saved.hits++;
      get.mockClear();
      expect(await pages.next()).toEqual(field === "type" ? [saved] : []);
      expect(get).toHaveBeenCalledWith("redirects/rule");
      expect(get.mock.calls.some(([path, query]) => path === "redirects" && !query?.cursor)).toBe(
        field !== "hits",
      );
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it("drains hidden baseline checks without repeating them after the saved cursor ends", async () => {
    const { session, get } = setup();
    const routes = await session({ kind: "Redirects" });
    const saved = Array.from({ length: 10 }, (_, i) => ({
      id: String(i),
      source: "/old" + i,
      destination: "/summer",
      enabled: true,
    }));
    get.mockImplementation(async (path, query) => {
      if (path !== "redirects") return saved[Number(path.split("/").at(-1))];
      return query?.cursor ? { items: [] } : { items: saved, nextCursor: "after" };
    });
    for (const { id } of saved) await routes.write("delete", { id });
    const pages = routes.pages("list");
    expect(await pages.next()).toEqual([]);
    saved[9].enabled = false;
    get.mockClear();
    expect(await pages.next()).toEqual([]);
    expect(get).toHaveBeenCalledTimes(9);
    expect(await pages.next()).toEqual([saved[9]]);
    expect(get).toHaveBeenCalledTimes(11);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("keeps the provider's search decisions for stale and reverted redirect edits", async () => {
    const { session, get } = setup();
    const routes = await session({ kind: "Redirects" });
    const rule = { source: "/news", destination: "/home" };
    const missing = { ...rule, id: "missing" };
    const matched = { ...rule, id: "matched", source: "/Néws" };
    const reverted = { ...rule, id: "reverted" };
    get.mockImplementation(async (path) => {
      if (path === "redirects/missing") return missing;
      if (path === "redirects/matched") return matched;
      if (path === "redirects/reverted") return reverted;
      // The provider's collation ignores accents but respects case.
      return { items: [matched], nextCursor: "more" };
    });
    for (const { id } of [missing, matched, reverted])
      await routes.write("update", { id, patch: { destination: "/News" } });
    await routes.write("update", { id: reverted.id, patch: { destination: "/home" } });
    missing.destination = "/other";
    matched.destination = "/other";
    const pages = routes.pages("list", { options: { search: "News" } });
    expect(await pages.next()).toEqual([matched]);
    get.mockResolvedValueOnce({ items: [{ ...missing, source: "/News" }] });
    expect(await pages.next()).toMatchObject([{ id: missing.id, destination: "/other" }]);
    expect(get).toHaveBeenLastCalledWith("redirects", expect.objectContaining({ cursor: "more" }));
    pages.close();
  });
  it("opens a provisional redirect only in its branch and follows edits through approval", async () => {
    const { session, queue, get, send, actions } = setup();
    const ref = { kind: "Redirects" } as const;
    const routes = await session(ref, "editing");
    const other = await session(ref, "reviewing");
    const rule = { source: "/old", destination: "/new", enabled: false };
    const id = await routes.write("create", { rule });
    const pending = { ...rule, id, type: 301, hits: 0, groupName: null };
    expect(await routes.read("get", { id })).toEqual(pending);
    await routes.write("update", { id, patch: { destination: "/changed" } });
    const edited = { ...pending, destination: "/changed" };
    expect(await routes.read("get", { id })).toEqual(edited);
    await expect(other.read("get", { id })).rejects.toThrow("no longer pending");
    expect(get).not.toHaveBeenCalled();
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(2);
    for (const [observation] of queue.authorizeObservation.mock.calls)
      expect(observation).toMatchObject({ containsRestrictedData: false, subresources: [] });
    get.mockResolvedValueOnce({ items: [] });
    expect(await routes.read("list")).toEqual([edited]);
    const saved = { ...pending, id: "r1" };
    send.mockResolvedValueOnce(saved);
    await actions.apply(queue.submitAction.mock.calls[0][0], "editing");
    get.mockResolvedValueOnce(saved);
    expect(await routes.read("get", { id })).toEqual({ ...edited, id: saved.id });
    expect(get).toHaveBeenLastCalledWith("redirects/r1");
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0]).toMatchObject({
      containsRestrictedData: true,
      subresources: requirements(origin, [["restricted-Redirects"]]),
    });
  });
  it("does not query EmDash after a pending redirect is deleted or rejected", async () => {
    const { session, get, queue, actions } = setup();
    const routes = await session({ kind: "Redirects" });
    const id = await routes.write("create", { rule: { source: "/old", type: 410 } });
    await routes.write("delete", { id });
    await expect(routes.read("get", { id })).rejects.toThrow("deleted");
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await expect(routes.read("get", { id })).rejects.toThrow("no longer pending");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
  it("distinguishes an inactive new route from modifying a deployed route", () => {
    const routes: Ref = { kind: "Redirects" };
    expect(verdict(routes, "create", { rule: { enabled: false } }, false)).toBe(true);
    expect(verdict(routes, "create", { rule: { enabled: true } }, false)).toBe(false);
    expect(verdict(routes, "update", { patch: { enabled: false } }, false)).toBe(false);
    expect(verdict({ kind: "TrashedEntry" }, "restore", {}, false)).toBe(true);
  });
  it.each(["inventory", "authorization"])(
    "cancels deletion on a reconnect during %s",
    async (step) => {
      const { session, api, epoch, get, queue } = setup();
      const scoped = vi.spyOn(api, "forAction");
      get.mockImplementation(async (path) => {
        if (path === "relations") {
          if (step === "inventory") epoch.mockResolvedValue("second");
          return { relations: [] };
        }
        if (path.startsWith("content/")) return { items: [] };
        return { item: model };
      });
      queue.authorizeObservation.mockImplementation(async () => {
        if (step === "authorization") epoch.mockResolvedValue("second");
      });
      const schema = await session({ kind: "Schema" });
      await expect(schema.write("deleteCollection", { slug: "posts" })).rejects.toThrow(
        "reconnected",
      );
      expect(scoped).toHaveBeenCalledWith("first", expect.any(Function));
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(step === "inventory" ? 0 : 1);
      expect(queue.submitAction).not.toHaveBeenCalled();
    },
  );
  it("withholds deletion previews when relation access cannot be authorized", async () => {
    const { session, get, queue, api } = setup();
    const schema = await session({ kind: "Schema" });
    get.mockResolvedValueOnce({ item: model }).mockResolvedValueOnce({ relations: [] });
    queue.authorizeObservation.mockRejectedValueOnce(new Error("No access"));
    await expect(schema.write("deleteCollection", { slug: "posts" })).rejects.toThrow("No access");
    expect(queue.submitAction).not.toHaveBeenCalled();
    const ids = requirements(origin, [["relations", "posts"]]);
    get.mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    expect(await canRead(api, ids)).toEqual([false]);
    expect(get).toHaveBeenLastCalledWith("relations", { collection: "posts" });
    get.mockResolvedValueOnce({ relations: [] });
    expect(await canRead(api, ids)).toEqual([true]);
  });
  it("settles a missing collection but retries transport failures before deletion", async () => {
    const { get, queue, actions, send } = await pendingDeletion();
    const id = queue.submitAction.mock.calls[0][0];
    get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
    const transient = await actions.applyResult(id, "edit");
    expect(transient.failed?.retryable).toBe(true);
    get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
    const missing = await actions.applyResult(id, "edit");
    expect(missing.failed).toMatchObject({
      retryable: false,
      message: expect.stringContaining("collection is missing"),
    });
    expect(missing.failed?.outcomeUnknown).toBeFalsy();
    expect(send).not.toHaveBeenCalled();
  });
  it("previews a new model through its handle and slug only in the editing chat", async () => {
    const { session, get, queue, actions } = setup();
    const first = await session({ kind: "Schema" }, "author");
    const id = await first.write("createCollection", { slug: "news", options: { label: "News" } });
    const created = first.child("CollectionModel", id);
    const preview = await created.read("read");
    expect(preview).toMatchObject({
      slug: "news",
      label: "News",
      supports: ["drafts", "revisions"],
      supportsRevisions: true,
      hasSeo: false,
      routable: true,
      hidden: false,
      editLocking: true,
      commentsEnabled: false,
      fields: [],
    });
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["catalog"]]),
    );
    expect(await created.read("listFields")).toEqual([]);
    await expect(created.read("getField", { slug: "headline" })).rejects.toThrow(
      "No pending field",
    );
    expect(get).not.toHaveBeenCalled();
    const fallback = get.getMockImplementation()!;
    get.mockImplementation(async (path, options) => {
      if (path === "schema/collections/news") throw new ProviderError(404, "NOT_FOUND");
      return fallback(path, options);
    });
    const later = await session({ kind: "Schema" }, "author");
    const reopened = later.child("CollectionModel", "news");
    expect(await reopened.read("read")).toEqual(preview);
    const other = await session({ kind: "Schema" }, "other");
    await expect(other.child("CollectionModel", "news").read("read")).rejects.toThrow("NOT_FOUND");
    await expect(other.child("CollectionModel", id).read("read")).rejects.toThrow(
      "no longer pending",
    );
    get.mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    await expect(reopened.write("update", { settings: { label: "Hidden" } })).rejects.toThrow(
      "403",
    );
    await expect(
      reopened.write("addField", { field: { slug: "headline", type: "text", label: "Headline" } }),
    ).rejects.toThrow("reopen");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    expect(await later.read("listCollections")).toContainEqual({ slug: "news", label: "News" });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await expect(reopened.read("read")).rejects.toThrow("NOT_FOUND");
  });
  it("prefers the saved collection when a pending creation uses the same slug", async () => {
    const { session } = setup();
    const schema = await session({ kind: "Schema" });
    const id = await schema.write("createCollection", {
      slug: "posts",
      options: { label: "Pending", supports: [] },
    });
    expect(await schema.child("CollectionModel", id).read("read")).toMatchObject({
      label: "Pending",
      supports: [],
      supportsRevisions: false,
    });
    expect(await schema.child("CollectionModel", "posts").read("read")).toMatchObject({
      label: "Posts",
      supportsRevisions: true,
      fields: model.fields,
    });
  });
  it.each([
    { slugs: ["news", "missing"], expected: 8 },
    { slugs: ["news", "news"], expected: 8 },
    { slugs: ["news", "posts"], expected: 0 },
  ])(
    "validates a pending model's position against the catalog for $slugs",
    async ({ slugs, expected }) => {
      const { session } = setup();
      const schema = await session({ kind: "Schema" });
      await schema.write("reorderCollections", { slugs: ["posts"] });
      const id = await schema.write("createCollection", {
        slug: "news",
        options: { label: "News", sortOrder: 8 },
      });
      await schema.write("reorderCollections", { slugs });
      expect(await schema.child("CollectionModel", id).read("read")).toMatchObject({
        sortOrder: expected,
      });
    },
  );
  it("does not consult the catalog for a reorder that predates the new model", async () => {
    const { session, get } = setup();
    const schema = await session({ kind: "Schema" });
    await schema.write("reorderCollections", { slugs: ["posts"] });
    const id = await schema.write("createCollection", {
      slug: "news",
      options: { label: "News", sortOrder: 5 },
    });
    get.mockRejectedValue(new ProviderError(503, "UNAVAILABLE"));
    expect(await schema.child("CollectionModel", id).read("read")).toMatchObject({ sortOrder: 5 });
    expect(get).not.toHaveBeenCalled();
  });
  it("previews SEO on supports changes unless explicitly overridden", async () => {
    const { session } = setup();
    const posts = await session({ kind: "CollectionModel", id: "posts" });
    for (const [settings, expected] of [
      [{ supports: ["drafts", "revisions", "seo"] }, true],
      [{ supports: ["drafts"] }, false],
      [{ supports: ["seo"], hasSeo: false }, false],
      [{ supports: [], hasSeo: true }, true],
      [{ label: "Stories" }, true],
    ] as const) {
      await posts.write("update", { settings });
      expect(await posts.read("read")).toMatchObject({ hasSeo: expected });
    }
  });
  it.each(["createCollection", "registerOrphan"])(
    "requires reopening after %s even when the result includes a row ID",
    async (method) => {
      const { session, send, get, queue, actions, api } = setup();
      const schema = await session({ kind: "Schema" });
      const id = await schema.write(method, { slug: "news", options: { label: "News" } });
      const original = schema.child("CollectionModel", id);
      const args = { settings: { supports: ["seo"] } };
      await expect(original.write("update", args)).rejects.toThrow("reopen");
      get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
      await expect(schema.child("CollectionModel", "news").write("update", args)).rejects.toThrow(
        "reopen",
      );
      if (method === "registerOrphan")
        await expect(original.read("read")).rejects.toThrow("register the table");
      send.mockResolvedValueOnce({ item: { slug: "news", id: "replacement" } });
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      await expect(original.write("update", args)).rejects.toThrow("reopen");
      const legacy: Change = {
        ref: { kind: "CollectionModel", id },
        method: "update",
        args,
        key: "old",
        createdAt: "",
        epoch: "first",
        auto: false,
      };
      await expect(sendChange(api, grant, legacy)).rejects.toThrow("reopen");
      expect(send).toHaveBeenCalledTimes(1);
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      get.mockResolvedValue({ item: { slug: "news", id: "replacement" } });
      await schema.child("CollectionModel", "news").write("update", args);
      const [edit, approval] = queue.submitAction.mock.calls[1];
      expect(JSON.stringify(approval)).toContain("Collection slug");
      expect(JSON.stringify(approval)).toContain("news");
      expect(JSON.stringify(approval)).not.toContain(id);
      await actions.apply(edit);
      expect(send.mock.calls[1].slice(0, 3)).toEqual([
        "PUT",
        "schema/collections/news",
        args.settings,
      ]);
    },
  );
  it.each([
    { method: "update", args: { settings: { supports: ["seo"], label: "New" } } },
    { method: "addField", args: { field: { slug: "headline", label: "Headline", type: "text" } } },
    { method: "reorderFields", args: { slugs: ["slugShared"] } },
  ])(
    "checks the saved collection at submission and before dispatch for $method",
    async ({ method, args }) => {
      const { session, get, queue, actions, send } = setup();
      const schema = await session({ kind: "Schema" });
      const posts = schema.child("CollectionModel", "posts");
      get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
      await expect(posts.write(method, args)).rejects.toThrow("collection changed");
      expect(queue.submitAction).not.toHaveBeenCalled();
      await posts.write(method, args);
      const [action] = queue.submitAction.mock.calls[0];
      const replacement = { ...model, id: "replacement" };
      get.mockImplementation(async (path) =>
        path === "schema/collections" ? { items: [replacement] } : { item: replacement },
      );
      expect(await posts.read("read")).toMatchObject({ fields: model.fields, label: model.label });
      expect(await schema.read("listCollections")).toEqual([
        { slug: model.slug, label: model.label },
      ]);
      const { failed } = await actions.applyResult(action);
      expect(failed).toMatchObject({
        retryable: false,
        message: expect.stringContaining("replaced"),
      });
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("states the sidebar reset behavior for partial and empty collection orders", async () => {
    const { session, queue } = setup();
    const schema = await session({ kind: "Schema" });
    await schema.write("reorderCollections", { slugs: ["posts"] });
    await schema.write("reorderCollections", { slugs: [] });
    const [partial, empty] = queue.submitAction.mock.calls.map(([, approval]) =>
      JSON.stringify(approval),
    );
    expect(partial).toContain("Omitted collections lose their saved positions");
    expect(partial).toContain("alphabetical order");
    expect(empty).toContain("Reset the entire collection sidebar");
    expect(empty).toContain("every saved position");
  });
  it("keeps malformed schema orders out of the queue, legacy previews and delivery", async () => {
    const { session, queue, send, api } = setup();
    const fields = [
      { id: "a", slug: "title", sortOrder: 0 },
      { id: "b", slug: "body", sortOrder: 1 },
    ];
    const ref: Ref = { kind: "CollectionModel", id: "posts" };
    const posts = await session(ref);
    const schema = await session({ kind: "Schema" });
    const args = { slugs: ["body", "", "title"] };
    await expect(posts.write("reorderFields", args)).rejects.toThrow("nonempty slugs");
    await expect(schema.write("reorderCollections", { slugs: ["posts", ""] })).rejects.toThrow(
      "nonempty slugs",
    );
    const legacy: Change = {
      ref,
      method: "reorderFields",
      args,
      key: "legacy",
      createdAt: "",
      epoch: "first",
      auto: true,
    };
    const saved = { needs: [], value: { fields, slug: "posts", sortOrder: 4 } };
    const other: Change = {
      ...legacy,
      ref: { kind: "Schema" },
      method: "reorderCollections",
      args: { slugs: ["posts", ""] },
    };
    expect((await overlay(saved, ref, "read", {}, [legacy, other], true)).value).toEqual(
      saved.value,
    );
    await expect(sendChange(api, grant, legacy)).rejects.toThrow("nonempty slugs");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["reorderFields", "reorderCollections"])(
    "settles validation errors on %s and preserves ambiguous failures",
    async (method) => {
      const { session, queue, send, actions } = setup();
      const catalog = method === "reorderCollections";
      const resource = await session(
        catalog ? { kind: "Schema" } : { kind: "CollectionModel", id: "posts" },
      );
      for (const [status, code, uncertain] of [
        [400, "VALIDATION_ERROR", false],
        [404, "COLLECTION_NOT_FOUND", false],
        [403, "FORBIDDEN", false],
        [403, "INSUFFICIENT_SCOPE", false],
        [403, "UNEXPECTED", true],
        [500, "FORBIDDEN", true],
        [500, "VALIDATION_ERROR", true],
      ] as const) {
        await resource.write(method, { slugs: ["title"] });
        send.mockRejectedValueOnce(new ProviderError(status, code));
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls.at(-1)![0]);
        expect(failed?.retryable).toBe(false);
        expect(!!failed?.outcomeUnknown).toBe(uncertain);
        if (!uncertain)
          expect(failed?.message).toContain(
            status === 403 ? "schema:write" : catalog ? "listCollections()" : "listFields()",
          );
      }
    },
  );
  it.each([
    { error: new ProviderError(404, "COLLECTION_NOT_FOUND"), unknown: false },
    { error: new ProviderError(400, "DUPLICATE_SLUG"), unknown: false },
    { error: new ProviderError(500, "DUPLICATE_SLUG"), unknown: true },
    { error: new Error("lost response"), unknown: true },
  ])(
    "distinguishes a refused collection reorder from an uncertain outcome for $error",
    async ({ error, unknown }) => {
      const { session, send, queue, actions } = setup();
      const schema = await session({ kind: "Schema" });
      await schema.write("reorderCollections", { slugs: ["posts", "news"] });
      send.mockRejectedValueOnce(error);
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown) expect(failed?.message).toContain("listCollections()");
    },
  );
  it("reviews creation because a previous collection can be deleted even on failure", async () => {
    const { session, queue, send, actions } = setup();
    const schema = await session({ kind: "Schema" });
    expect(allowedKinds({ ...grant, ref: { kind: "Schema" } }).map((k) => k.tag)).not.toContain(
      "emdash-schema-createcollection",
    );
    await schema.write("createCollection", { slug: "news", options: { label: "News" } });
    const [id, approval] = queue.submitAction.mock.calls[0];
    expect(approval.autoApprovable).toBe(false);
    expect(JSON.stringify(approval)).toContain("news");
    expect(JSON.stringify(approval)).toContain("pending deletion at the same slug");
    expect(JSON.stringify(approval)).toContain("even if creation fails");
    expect(send).not.toHaveBeenCalled();
    send.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
    const { failed } = await actions.applyResult(id);
    expect(failed?.outcomeUnknown).toBe(true);
    expect(failed?.message).toContain("pending deletion");
    expect(send.mock.calls[0].slice(0, 3)).toEqual([
      "POST",
      "schema/collections",
      { slug: "news", label: "News" },
    ]);
  });
  it("keeps a replacement model visible during a stale collection deletion", async () => {
    const { session, get, queue, actions, send } = setup();
    const schema = await session({ kind: "Schema" });
    const posts = schema.child("CollectionModel", "posts");
    const saved = { ...model };
    get.mockImplementation(async (path) => {
      if (path === "relations") return { relations: [] };
      if (path === "schema/collections") return { items: [saved] };
      if (path.startsWith("content/")) return { items: [] };
      if (path.endsWith("/fields")) return { items: saved.fields };
      return { item: saved };
    });
    await schema.write("deleteCollection", { slug: "posts" });
    expect(await schema.read("listCollections")).toEqual([]);
    await expect(posts.read("read")).rejects.toThrow("deleted");
    await expect(posts.read("listFields")).rejects.toThrow("deleted");
    saved.id = "new-id";
    expect(await schema.read("listCollections")).toEqual([{ slug: "posts", label: "Posts" }]);
    expect(await posts.read("read")).toMatchObject({ slug: "posts", fields: saved.fields });
    expect(await posts.read("listFields")).toMatchObject(saved.fields);
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "linked fields changed",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "keeps block fields and fingerprints on the saved active version with breaking=%s",
    async (breaking) => {
      const { session, get, queue, actions } = setup();
      const savedFields = [{ slug: "body", type: "string", label: "Body" }];
      const nextFields = [{ slug: "body", type: "portableText", label: "Body" }];
      const active = { version: 1, fields: savedFields, fingerprint: "original" };
      const next = { version: 2, fields: nextFields, fingerprint: "next" };
      const saved = {
        id: "bt",
        slug: "card",
        label: "Card",
        currentVersion: 1,
        versions: [active],
      };
      get.mockResolvedValue({ item: saved });
      const block = await session({ kind: "BlockType", id: "card" });
      const patch = {
        label: "Story card",
        fields: breaking
          ? nextFields
          : [...savedFields, { slug: "subtitle", type: "string", label: "Subtitle" }],
        breaking,
      };
      await block.write("update", { expectedFingerprint: active.fingerprint, patch });
      const preview = await block.read("read");
      expect(preview).toMatchObject({
        label: patch.label,
        fields: savedFields,
        activeVersion: 1,
        fingerprint: "original",
        versions: [active],
      });
      expect(preview).not.toHaveProperty("breaking");
      await expect(
        block.write("update", { expectedFingerprint: "original", patch: { label: "Other" } }),
      ).rejects.toThrow("block schema change is pending");
      if (!breaking) return;
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      saved.versions.push(next);
      saved.label = patch.label;
      await block.write("activate", { version: 2, expectedFingerprint: "original" });
      expect(await block.read("read")).toMatchObject({
        activeVersion: 1,
        fields: savedFields,
        versions: [active, next],
      });
      await actions.apply(queue.submitAction.mock.calls[1][0]);
      saved.currentVersion = 2;
      expect(await block.read("read")).toMatchObject({
        activeVersion: 2,
        fields: nextFields,
        fingerprint: "next",
      });
    },
  );
  it("checks the reviewed target version even when the active block fingerprint is unchanged", async () => {
    const { session, get, send, actions, queue } = setup();
    const target = { version: 2, fields: [], fingerprint: "reviewed-target" };
    get.mockResolvedValue({
      item: {
        id: "bt",
        slug: "card",
        currentVersion: 1,
        versions: [{ version: 1, fields: [], fingerprint: "original" }, target],
      },
    });
    const block = await session({ kind: "BlockType", id: "card" }, "edit");
    const activate = { version: 2, expectedFingerprint: "original" };
    await expect(block.write("activate", { ...activate, version: 3 })).rejects.toThrow(
      "target version is missing",
    );
    await block.write("activate", activate);
    const [id, approval] = queue.submitAction.mock.calls[0];
    expect(approval.autoApprovable).toBe(false);
    expect(JSON.stringify(approval)).toContain("reviewed-target");
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["block", "card", "bt"]]),
    );
    const update = { expectedFingerprint: "original", patch: { label: "Other" } };
    await expect(block.write("activate", activate)).rejects.toThrow(
      "block schema change is pending",
    );
    await expect(block.write("update", update)).rejects.toThrow("block schema change is pending");
    const other = await session({ kind: "BlockType", id: "card" }, "other");
    await other.write("update", update);
    target.fingerprint = "changed-in-place";
    await expect(actions.apply(id, "edit")).rejects.toThrow("target block changed");
    expect(send).not.toHaveBeenCalled();
    await block.write("activate", activate);
    await actions.apply(queue.submitAction.mock.calls[2][0], "edit");
    expect(send).toHaveBeenCalledWith(
      "POST",
      "schema/block-types/card/versions/2/activate",
      { expectedFingerprint: "original" },
      undefined,
    );
  });
  it.each(["description", "icon", "category"])(
    "requires review to clear saved block %s at submission and apply",
    async (key) => {
      const { session, get, send, actions, queue } = setup();
      const saved: Data = {
        id: "bt",
        slug: "card",
        currentVersion: 1,
        versions: [{ version: 1, fields: [], fingerprint: "original" }],
      };
      get.mockResolvedValue({ item: saved });
      const block = await session({ kind: "BlockType", id: "card" });
      const update = { expectedFingerprint: "original", patch: { [key]: "" } };
      await block.write("update", update);
      const [id, approval] = queue.submitAction.mock.calls[0];
      expect(approval.autoApprovable).toBe(true);
      saved[key] = "Saved";
      await expect(actions.apply(id)).rejects.toThrow("requires manual review");
      expect(send).not.toHaveBeenCalled();
      await block.write("update", update);
      const [manual, review] = queue.submitAction.mock.calls[1];
      expect(review.autoApprovable).toBe(false);
      await actions.apply(manual);
      expect(send).toHaveBeenCalledWith(
        "PUT",
        "schema/block-types/card",
        { expectedFingerprint: "original", [key]: "" },
        undefined,
      );
    },
  );
  it.each([
    [409, "BLOCK_TYPE_BREAKING_CHANGE", false],
    [500, "BLOCK_TYPE_BREAKING_CHANGE", true],
    [409, "OTHER", true],
  ] as const)("reports the block update outcome for %i %s", async (status, code, unknown) => {
    const { session, get, send, actions, queue } = setup();
    get.mockResolvedValue({
      item: {
        id: "bt",
        slug: "card",
        currentVersion: 1,
        versions: [
          {
            version: 1,
            fields: [{ slug: "title", label: "Title", type: "string" }],
            fingerprint: "original",
          },
        ],
      },
    });
    const block = await session({ kind: "BlockType", id: "card" });
    await block.write("update", { expectedFingerprint: "original", patch: { fields: [] } });
    send.mockRejectedValueOnce(new ProviderError(status, code));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(!!failed?.outcomeUnknown).toBe(unknown);
    if (!unknown) expect(failed?.message).toContain("breaking: true");
  });
  it.each(["fingerprint", "id"])(
    "keeps stale block labels out of both reads after a change of %s",
    async (key) => {
      const { session, get } = setup();
      const active = { version: 1, fields: [], fingerprint: "original" };
      const saved = {
        id: "bt",
        slug: "card",
        label: "Saved",
        currentVersion: 1,
        versions: [active],
      };
      get.mockImplementation(async (path) =>
        path === "schema/block-types" ? { items: [saved] } : { item: saved },
      );
      const schema = await session({ kind: "Schema" });
      const block = schema.child("BlockType", "card");
      await block.write("update", { expectedFingerprint: "original", patch: { label: "Preview" } });
      expect(await block.read("read")).toMatchObject({ label: "Preview" });
      expect(await schema.read("listBlockTypes")).toEqual([{ slug: "card", label: "Preview" }]);
      if (key === "fingerprint") active.fingerprint = "different";
      else saved.id = "replacement";
      expect(await block.read("read")).toMatchObject({ label: "Saved" });
      expect(await schema.read("listBlockTypes")).toEqual([{ slug: "card", label: "Saved" }]);
    },
  );
  it("classifies block metadata removals against matching edits in this branch", async () => {
    const { session, get, queue, actions } = setup();
    const saved = {
      id: "bt",
      slug: "card",
      description: "",
      currentVersion: 1,
      versions: [{ version: 1, fields: [], fingerprint: "first" }],
    };
    get.mockResolvedValue({ item: saved });
    const ref = { kind: "BlockType" as const, id: "card" };
    const block = await session(ref, "edit");
    const other = await session(ref, "other");
    await block.write("update", { expectedFingerprint: "first", patch: { description: "Intro" } });
    const clear = { expectedFingerprint: "first", patch: { description: "" } };
    await other.write("update", clear);
    await block.write("update", clear);
    expect(queue.submitAction.mock.calls.map(([, review]) => review.autoApprovable)).toEqual([
      true,
      true,
      false,
    ]);
    await actions.apply(queue.submitAction.mock.calls[0][0], "edit");
    saved.description = "Intro";
    await actions.apply(queue.submitAction.mock.calls[2][0], "edit");
    saved.description = "";
    await block.write("update", {
      expectedFingerprint: "first",
      patch: { description: "Another" },
    });
    saved.id = "replacement";
    await block.write("update", clear);
    expect(queue.submitAction.mock.calls.at(-1)![1].autoApprovable).toBe(true);
  });
  it("serializes overlapping block schema submissions in the same branch", async () => {
    const { session, get, queue } = setup();
    get.mockResolvedValue({
      item: {
        id: "bt",
        slug: "card",
        currentVersion: 1,
        versions: [{ version: 1, fields: [], fingerprint: "original" }],
      },
    });
    const block = await session({ kind: "BlockType", id: "card" }, "edit");
    const write = () =>
      block.write("update", { expectedFingerprint: "original", patch: { fields: [] } });
    const results = await Promise.allSettled([write(), write()]);
    expect(results.map((result) => result.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("previews queued collection order with unspecified collections at the alphabetical tail", async () => {
    const { session, get } = setup();
    const schema = await session({ kind: "Schema" });
    const rows = ["posts", "events", "news"].map((slug) => ({ slug, label: slug, id: slug }));
    get.mockResolvedValue({ items: rows });
    await schema.write("reorderCollections", { slugs: ["news"] });
    await schema.write("reorderCollections", { slugs: ["posts", "missing"] });
    expect((await schema.read<Data[]>("listCollections")).map((x) => x.slug)).toEqual([
      "news",
      "events",
      "posts",
    ]);
  });
  it("uses the same validated positions for catalog and model reads in the editing chat", async () => {
    const { session, get, queue } = setup();
    const schema = await session({ kind: "Schema" }, "edit");
    const pages = schema.child("CollectionModel", "pages");
    const other = await session({ kind: "CollectionModel", id: "pages" }, "other");
    const saved = { ...model, id: "pg", slug: "pages", label: "Pages", sortOrder: 6 };
    get.mockImplementation(async (path) =>
      path === "schema/collections" ? { items: [saved, model] } : { item: saved },
    );
    await schema.write("reorderCollections", { slugs: ["posts", "pages"] });
    await schema.write("reorderCollections", { slugs: ["pages", "pages"] });
    await schema.write("reorderCollections", { slugs: ["pages", "missing"] });
    expect(await pages.read("read")).toMatchObject({ sortOrder: 1 });
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["model", "pages", saved.id], ["catalog"]]),
    );
    expect(await other.read("read")).toMatchObject({ sortOrder: 6 });
    await pages.write("update", { settings: { sortOrder: 2, label: "New" } });
    expect(await pages.read("read")).toMatchObject({ sortOrder: 2 });
    await schema.write("reorderCollections", { slugs: ["posts"] });
    expect(await pages.read("read")).not.toHaveProperty("sortOrder");
    expect(await schema.read("listCollections")).toEqual([
      { slug: "posts", label: "Posts" },
      { slug: "pages", label: "New" },
    ]);
  });
  it("opens a pending field only on a confirmed miss within its model and branch", async () => {
    const { session, get, queue } = setup();
    const ref: Ref = { kind: "CollectionModel", id: "posts" };
    const posts = await session(ref, "edit");
    const other = await session(ref, "other");
    const pages = await session({ kind: "CollectionModel", id: "pages" }, "edit");
    const field = { slug: "headline", type: "string", label: "Headline" };
    const fields = [{ ...model.fields[0], sortOrder: 4 }];
    let failure = new ProviderError(404, "NOT_FOUND");
    get.mockImplementation(async (path) => {
      if (path.endsWith("/fields")) return { items: fields };
      if (path.includes("/fields/")) throw failure;
      return { item: { ...model, fields } };
    });
    await posts.write("addField", { field });
    const detail = () => posts.read("getField", { slug: field.slug });
    const added = (await posts.read<Data[]>("listFields"))[1];
    expect(added).toMatchObject({ ...field, id: expect.stringMatching(/^pending:/), sortOrder: 5 });
    expect(await detail()).toEqual(added);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["model", "posts", model.id]]),
    );
    await posts.write("reorderFields", { slugs: [field.slug] });
    expect(await detail()).toEqual({ ...added, sortOrder: 0 });
    expect(await posts.read("read")).toMatchObject({
      fields: [{ ...added, sortOrder: 0 }, ...fields],
    });
    for (const view of [pages, other])
      await expect(view.read("getField", { slug: field.slug })).rejects.toThrow("NOT_FOUND");
    await expect(posts.read("getField", { slug: "missing" })).rejects.toThrow("NOT_FOUND");
    failure = new ProviderError(503, "UNAVAILABLE");
    await expect(detail()).rejects.toThrow("503");
    failure = new ProviderError(404, "FORBIDDEN");
    await expect(detail()).rejects.toThrow("FORBIDDEN");
  });
  it("shows field positions in the editing branch's list, model and field reads", async () => {
    const { session, get, queue, actions, send } = setup();
    const ref: Ref = { kind: "CollectionModel", id: "posts" };
    const schema = await session(ref, "edit");
    const other = await session(ref, "other");
    const headline = { id: "a", slug: "headline", sortOrder: 0 };
    const body = { id: "b", slug: "body", sortOrder: 1 };
    const fields = [
      { ...headline, createdAt: "2025-02-01" },
      { ...body, createdAt: "2025-01-01" },
    ];
    get.mockImplementation(async (path) => {
      if (path.endsWith("/fields")) return { items: fields };
      if (path.endsWith("/body")) return { item: fields[1] };
      return { item: { ...model, fields } };
    });
    const slugs = ["body", "headline"];
    await schema.write("reorderFields", { slugs });
    const expected = [
      { ...body, sortOrder: 0 },
      { ...headline, sortOrder: 1 },
    ];
    expect(await schema.read("listFields")).toMatchObject(expected);
    expect(await schema.read("read")).toMatchObject({ fields: expected });
    expect(await schema.read("getField", { slug: "body" })).toMatchObject(expected[0]);
    expect(await other.read("listFields")).toMatchObject([headline, body]);
    await actions.apply(queue.submitAction.mock.calls[0][0], "edit");
    expect(send).toHaveBeenCalledWith(
      "POST",
      "schema/collections/posts/fields/reorder",
      { fieldSlugs: slugs },
      undefined,
    );
    // Only named rows move. Creation time breaks sort order ties.
    await schema.write("reorderFields", { slugs: ["body"] });
    expect(await schema.read("listFields")).toMatchObject([{ ...body, sortOrder: 0 }, headline]);
  });
  it.each(["draft", "permission", "trashed entry"])(
    "keeps both sides of a relation when deletion is blocked by a new %s",
    async (reason) => {
      const { schema, queue, actions, send, access, pages } = await pendingDeletion();
      const posts = schema.child("CollectionModel", "posts");
      const surviving = schema.child("CollectionModel", "pages");
      const error =
        reason === "draft"
          ? "has content"
          : reason === "permission"
            ? "Draft access"
            : "recoverable entries";
      if (reason === "draft") access.entries = [{ ...story, locale: "fr" }];
      else if (reason === "trashed entry") access.trash = [{ ...story, deletedAt: "2026-01-01" }];
      else access.draftsDenied = true;
      expect(await schema.read("listCollections")).toHaveLength(2);
      expect(await posts.read("read")).toMatchObject({ slug: "posts" });
      expect(await surviving.read("listFields")).toMatchObject(pages.fields);
      await expect(schema.write("deleteCollection", { slug: "posts" })).rejects.toThrow(error);
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      await expect(actions.apply(queue.submitAction.mock.calls[0][0], "edit")).rejects.toThrow(
        error,
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(["content/posts", "content/posts/trash"])(
    "keeps the saved schema visible when %s exceeds the read limit",
    async (path) => {
      const { schema, pages, queue, actions, access, send } = await pendingDeletion();
      access.overflow = path;
      expect(await schema.read("listCollections")).toHaveLength(2);
      expect(await schema.child("CollectionModel", "pages").read("read")).toMatchObject({
        fields: pages.fields,
      });
      expect(await schema.child("CollectionModel", "posts").read("read")).toMatchObject({
        slug: "posts",
      });
      await expect(schema.write("deleteCollection", { slug: "posts" })).rejects.toThrow(
        "Inspect the collection and its Trash",
      );
      const result = await actions.applyResult(queue.submitAction.mock.calls[0][0], "edit");
      expect(result.failed?.message).toContain("Inspect the collection and its Trash");
      expect(result.failed?.outcomeUnknown).toBeFalsy();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("keeps deletion observations checkable after the content table is dropped", async () => {
    const { schema, queue, get, api, actions } = await pendingDeletion();
    const approval = queue.authorizeObservation.mock.calls[0][0].subresources!;
    await schema.read("listCollections");
    const catalog = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
    expect(catalog).toEqual(approval);
    await actions.apply(queue.submitAction.mock.calls[0][0], "edit");
    let allowed = true;
    get.mockImplementation(async (path) => {
      if (path === "schema/collections" || path === "relations") return {};
      if (path === "content/posts/permission-check/revisions/editors") {
        if (!allowed) throw new ProviderError(403, "FORBIDDEN");
        return { items: [] };
      }
      throw new ProviderError(500, "CONTENT_LIST_ERROR");
    });
    expect(await canRead(api, approval)).toEqual([true, true, true]);
    allowed = false;
    expect(await canRead(api, approval)).toEqual([true, true, false]);
  });
  it("keeps a possibly partial deletion uncertain even on a content refusal", async () => {
    const { actions, queue, send } = await pendingDeletion();
    send.mockRejectedValueOnce(new ProviderError(400, "COLLECTION_HAS_CONTENT"));
    const id = queue.submitAction.mock.calls[0][0];
    for (let i = 0; i < 2; i++) {
      const { failed } = await actions.applyResult(id, "edit");
      expect(failed).toMatchObject({
        outcomeUnknown: true,
        retryable: false,
        message: expect.stringContaining("Check the collection and its relations"),
      });
    }
    expect(send).toHaveBeenCalledOnce();
  });
  it("ignores a stale collection deletion across the catalog, reorders and both sides of a relation", async () => {
    const { schema, relations, pages } = await pendingDeletion();
    const surviving = schema.child("CollectionModel", "pages");
    const posts = schema.child("CollectionModel", "posts");
    await schema.write("reorderCollections", { slugs: ["pages", "posts"] });
    expect(await surviving.read("read")).not.toHaveProperty("sortOrder");
    await expect(posts.read("read")).rejects.toThrow("deleted");
    relations[0].linkCount = 3;
    expect(await schema.read("listCollections")).toEqual([
      { slug: "pages", label: "Pages" },
      { slug: "posts", label: "Posts" },
    ]);
    expect(await posts.read("read")).toMatchObject({ sortOrder: 1, fields: model.fields });
    expect(await posts.read("listFields")).toMatchObject(model.fields);
    expect(await surviving.read("read")).toMatchObject({ sortOrder: 0, fields: pages.fields });
    expect(await surviving.read("listFields")).toMatchObject(pages.fields);
  });
  it.each([403, 404])(
    "keeps saved models readable after a %s on the optional relation check",
    async (status) => {
      const { schema, queue, actions, send, access, pages } = await pendingDeletion();
      const surviving = schema.child("CollectionModel", "pages");
      const posts = schema.child("CollectionModel", "posts");
      access.error = new ProviderError(503, "UNAVAILABLE");
      await expect(surviving.read("read")).rejects.toThrow("503");
      access.error = new ProviderError(status, status === 403 ? "INSUFFICIENT_SCOPE" : "NOT_FOUND");
      expect(await surviving.read("read")).toMatchObject({ fields: pages.fields });
      expect(await surviving.read("getField", { slug: "featured" })).toMatchObject(pages.fields[0]);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["model", "pages", pages.id]]),
      );
      expect(await posts.read("listFields")).toMatchObject(model.fields);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["model", "posts", model.id]]),
      );
      expect(await schema.read("listCollections")).toHaveLength(2);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["catalog"]]),
      );
      await expect(actions.apply(queue.submitAction.mock.calls[0][0], "edit")).rejects.toThrow(
        "relations API",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("opens a replacement field queued under the same slug as a saved field", async () => {
    const { session, get } = setup();
    const ref: Ref = { kind: "CollectionModel", id: "posts" };
    const posts = await session(ref, "edit");
    const other = await session(ref, "other");
    const saved = { slug: "featured", id: "old", label: "Featured", type: "string", sortOrder: 4 };
    const replacement = { slug: "featured", label: "Highlight", type: "boolean" };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/fields/featured")) return { item: saved };
      if (path.endsWith("/fields")) return { items: [saved] };
      return { item: { ...model, fields: [saved] } };
    });
    const args = { slug: saved.slug };
    await posts.write("deleteField", args);
    await posts.write("addField", { field: replacement });
    const added = (await posts.read<Data[]>("listFields"))[0];
    expect(added).toMatchObject({
      ...replacement,
      id: expect.stringMatching(/^pending:/),
      sortOrder: 0,
    });
    expect(await posts.read("getField", args)).toEqual(added);
    expect(await posts.read("read")).toMatchObject({ fields: [added] });
    expect(await other.read("getField", args)).toMatchObject(saved);
    await expect(
      posts.write("updateField", { ...args, patch: { label: "Changed" } }),
    ).rejects.toThrow("save this field");
    await expect(posts.write("deleteField", args)).rejects.toThrow("save this field");
    await other.write("updateField", { ...args, patch: { label: "Changed" } });
    expect(await other.read("getField", args)).toMatchObject({ ...saved, label: "Changed" });
    saved.id = "someone-elses-replacement";
    expect(await posts.read("getField", args)).toMatchObject(saved);
    expect(await posts.read("listFields")).toMatchObject([saved]);
  });
  it("limits collection deletion to Schema and shows related fields from other collections", async () => {
    const { session, queue, actions, send, schema, pages, relations } = await pendingDeletion();
    const direct = sessionTypes(source, "CollectionModel");
    expect(direct).not.toContain("delete():");
    expect(direct).not.toContain("deleteCollection(");
    expect(sessionTypes(source, "Schema")).toContain("deleteCollection(");
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(queue.authorizeObservation).toHaveBeenCalledBefore(queue.submitAction);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["catalog"], ["relations", "posts"], ["draft-reader", "posts"]]),
    );
    expect(description.autoApprovable).toBe(false);
    expect(JSON.stringify(description.fields)).toContain("pages.featured");
    expect(await schema.read("listCollections")).toEqual([{ slug: "pages", label: "Pages" }]);
    expect(JSON.stringify(description.fields)).toContain("featured_posts");
    const surviving = schema.child("CollectionModel", "pages");
    const featured = () => surviving.read("getField", { slug: "featured" });
    expect(await surviving.read("read")).toMatchObject({ fields: [] });
    expect(await surviving.read("listFields")).toEqual([]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [
        ["model", "pages", pages.id],
        ["catalog"],
        ["relations", "posts"],
        ["draft-reader", "posts"],
      ]),
    );
    await expect(featured()).rejects.toThrow("pending deletion");
    const other = await session({ kind: "CollectionModel", id: "pages" }, "other");
    expect(await other.read("listFields")).toMatchObject(pages.fields);
    relations[0].linkCount = 3;
    expect(await featured()).toMatchObject(pages.fields[0]);
    relations[0].linkCount = 2;
    pages.fields[0].id = "field-replacement";
    expect(await surviving.read("read")).toMatchObject({ fields: pages.fields });
    expect(await surviving.read("listFields")).toMatchObject(pages.fields);
    expect(await featured()).toMatchObject(pages.fields[0]);
    await expect(actions.apply(id, "edit")).rejects.toThrow("linked fields changed");
    expect(send).not.toHaveBeenCalled();
    await schema.write("deleteCollection", { slug: "posts" });
    relations.push({
      id: "r2",
      slug: "unbound",
      parentCollection: "posts",
      childCollection: "pages",
      linkCount: 0,
      boundFields: [],
    });
    await expect(actions.apply(queue.submitAction.mock.calls[1][0], "edit")).rejects.toThrow(
      "relations",
    );
    expect(send).not.toHaveBeenCalled();
    await schema.write("deleteCollection", { slug: "posts" });
    const [final, review] = queue.submitAction.mock.calls[2];
    expect(JSON.stringify(review.fields)).toContain("unbound");
    await actions.apply(final, "edit");
    expect(send).toHaveBeenCalledWith("DELETE", "schema/collections/posts", undefined, undefined);
  });
  it("does not offer a deletion when the relation inventory is unavailable", async () => {
    const { session, get, queue } = setup();
    get
      .mockResolvedValueOnce({ item: model })
      .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    const schema = await session({ kind: "Schema" });
    await expect(schema.write("deleteCollection", { slug: "posts" })).rejects.toThrow(
      "relations API",
    );
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it.each(["deleteField", "updateField"])(
    "keeps %s tied to the selected field ID through preview and dispatch",
    async (method) => {
      const { session, get, queue, actions, send } = setup();
      const schema = await session({ kind: "CollectionModel", id: "posts" });
      const field = { id: "original", slug: "summary", label: "Summary", type: "string" };
      const path = "schema/collections/posts/fields/summary";
      const deleting = method === "deleteField";
      let missing = false;
      get.mockImplementation(async (p) => {
        if (p === path) {
          if (missing) throw new ProviderError(404, "NOT_FOUND");
          return { item: field };
        }
        if (p.endsWith("/fields")) return { items: [field] };
        return { item: { ...model, fields: [field] } };
      });
      const edit = () =>
        schema.write(method, {
          slug: field.slug,
          ...(!deleting && { patch: { label: "Edited" } }),
        });
      await edit();
      const preview = deleting ? [] : [{ ...field, label: "Edited" }];
      expect(await schema.read("listFields")).toMatchObject(preview);
      expect(await schema.read("read")).toMatchObject({ fields: preview });
      const detail = () => schema.read("getField", { slug: field.slug });
      if (deleting) await expect(detail()).rejects.toThrow("pending deletion");
      else expect(await detail()).toMatchObject(preview[0]);
      field.id = "replacement";
      expect(await schema.read("listFields")).toMatchObject([field]);
      expect(await schema.read("read")).toMatchObject({ fields: [field] });
      expect(await detail()).toMatchObject(field);
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "field changed",
      );
      await edit();
      missing = true;
      await expect(actions.apply(queue.submitAction.mock.calls[1][0])).rejects.toThrow(
        "field is missing",
      );
      await expect(edit()).rejects.toThrow("field is missing");
      expect(send).not.toHaveBeenCalled();
      missing = false;
      await edit();
      const id = queue.submitAction.mock.calls[2][0];
      get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
      await expect(actions.apply(id)).rejects.toThrow("503");
      expect(send).not.toHaveBeenCalled();
      await actions.apply(id);
      expect(send).toHaveBeenCalledWith(
        deleting ? "DELETE" : "PUT",
        path,
        deleting ? undefined : { label: "Edited" },
        undefined,
      );
    },
  );
  it.each([true, false])(
    "requires approval to bind a legacy reference with searchable=%s",
    async (searchable) => {
      const { session, get, actions, send, queue } = setup();
      const posts = await session({ kind: "CollectionModel", id: "posts" });
      const saved = { id: "rf", slug: "featured", type: "reference", searchable, indexed: true };
      get.mockImplementation(async (path) =>
        path.endsWith("/featured") ? { item: saved } : { item: model },
      );
      const patch = { validation: { targetCollection: "pages" } };
      const edit = (validation: Data | null) =>
        posts.write("updateField", { slug: saved.slug, patch: { validation } });
      await edit(patch.validation);
      const [id, review] = queue.submitAction.mock.calls[0];
      expect(review.autoApprovable).toBe(false);
      expect(JSON.stringify(review)).toContain("remove live links");
      expect(JSON.stringify(review)).toContain("removes the field from public search");
      for (const next of [{ targetCollection: "articles" }, null, { multiple: true }])
        await expect(edit(next)).rejects.toThrow("Wait for EmDash to bind");
      expect(queue.submitAction).toHaveBeenCalledOnce();
      const detail = await posts.read<Data>("getField", { slug: saved.slug });
      expect(detail).toMatchObject({
        indexed: false,
        searchable: false,
        validation: { targetCollection: "pages", relationSide: "parent" },
      });
      expect(detail.validation).not.toHaveProperty("relation");
      await actions.apply(id);
      expect(send).toHaveBeenCalledWith(
        "PUT",
        "schema/collections/posts/fields/featured",
        patch,
        undefined,
      );
    },
  );
  it.each([
    { relation: "legacy_links" },
    { relationSide: "parent" },
    { relation: "other", targetCollection: "pages" },
  ])(
    "refuses direct relation identity edits at submission and dispatch (%j)",
    async (validation) => {
      const { session, get, queue, send, api } = setup();
      const ref: Ref = { kind: "CollectionModel", id: "posts" };
      const posts = await session(ref);
      const field = { id: "legacy", slug: "featured", type: "reference", searchable: false };
      get.mockResolvedValue({ item: field });
      const args = { slug: field.slug, patch: { validation } };
      await expect(posts.write("updateField", args)).rejects.toThrow("relation identity");
      expect(queue.submitAction).not.toHaveBeenCalled();
      await expect(
        sendChange(api, grant, {
          ref,
          method: "updateField",
          args,
          targetId: field.id,
          createdAt: "",
          auto: true,
          epoch: "first",
          key: "old",
        }),
      ).rejects.toThrow("relation identity");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("rechecks an unexpected legacy bind at dispatch", async () => {
    const { session, get, queue, send, actions } = setup();
    const posts = await session({ kind: "CollectionModel", id: "posts" });
    const saved: Data = {
      id: "rf",
      slug: "featured",
      type: "reference",
      searchable: false,
      validation: { relation: "links", targetCollection: "pages" },
    };
    get.mockResolvedValue({ item: saved });
    await posts.write("updateField", {
      slug: saved.slug,
      patch: { validation: { targetCollection: "pages" } },
    });
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    delete saved.validation;
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "manual review",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each([{ multiple: true }, null])(
    "preserves the wired reference identity with a %j validation patch",
    async (validation) => {
      const { session, get, queue } = setup();
      const posts = await session({ kind: "CollectionModel", id: "posts" });
      const identity = {
        relation: "featured_pages",
        relationSide: "child",
        targetCollection: "pages",
      };
      const saved = {
        id: "rf",
        slug: "featured",
        type: "reference",
        validation: { ...identity, old: true },
      };
      get.mockImplementation(async (path) => {
        if (path.endsWith("/featured")) return { item: saved };
        if (path.endsWith("/fields")) return { items: [saved] };
        return { item: { ...model, fields: [saved] } };
      });
      const update = (value: unknown) =>
        posts.write("updateField", { slug: saved.slug, patch: { validation: value } });
      await update(validation);
      const expected = { ...saved, validation: { ...identity, ...validation } };
      expect(await posts.read("getField", { slug: saved.slug })).toMatchObject(expected);
      expect(await posts.read("listFields")).toMatchObject([expected]);
      expect(await posts.read("read")).toMatchObject({ fields: [expected] });
      await expect(update({ targetCollection: "articles" })).rejects.toThrow(
        "cannot change its target",
      );
      expect(queue.submitAction).toHaveBeenCalledOnce();
    },
  );
  it("keeps removal from public search manual and rechecks it before dispatch", async () => {
    const { session, queue, get, actions, send } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const field = { id: "title-id", slug: "headline", type: "string", searchable: false };
    get.mockResolvedValue({ item: field });
    const remove = () =>
      schema.write("updateField", { slug: field.slug, patch: { searchable: false } });
    await remove();
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    field.searchable = true;
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "manual review",
    );
    expect(send).not.toHaveBeenCalled();
    await remove();
    const [id, approval] = queue.submitAction.mock.calls[1];
    expect(approval.autoApprovable).toBe(false);
    expect(JSON.stringify(approval)).toContain("entire collection out of search results");
    await actions.apply(id);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "schema/collections/posts/fields/headline",
      { searchable: false },
      undefined,
    );
  });
  it("rejects migrations before staging and ignores later incompatible edits", async () => {
    const { session, queue, get, actions, send } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const field = {
      id: "a",
      slug: "headline",
      type: "string",
      required: false,
      unique: true,
      translatable: true,
    };
    get.mockResolvedValue({ item: field });
    const update = (patch: Data) => schema.write("updateField", { slug: field.slug, patch });
    for (const patch of [
      { required: true },
      { unique: false },
      { translatable: false },
      { type: "number" },
      { type: "reference" },
    ])
      await expect(update(patch)).rejects.toThrow("content migration");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await update({ required: false, unique: true, translatable: true, type: "text" });
    const detail = () => schema.read("getField", { slug: field.slug });
    expect(await detail()).toMatchObject({ type: "text" });
    field.required = true;
    expect(await detail()).toMatchObject(field);
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "content migration",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "classifies a clear only after a prior in-flight description settles (accepted=%s)",
    async (accepted) => {
      const { session, queue } = setup();
      const first = await session({ kind: "CollectionModel", id: "posts" }, "editing");
      const second = await session({ kind: "CollectionModel", id: "posts" }, "editing");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      queue.submitAction.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        if (!accepted) throw new Error("Declined");
      });
      const original = first.write("update", { settings: { description: "From this chat" } });
      await entered.promise;
      const clear = second.write("update", { settings: { description: "" } });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      release.resolve();
      if (accepted) await original;
      else await expect(original).rejects.toThrow("Declined");
      await clear;
      expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(!accepted);
    },
  );
  it("reviews collection removals against the same branch's pending metadata", async () => {
    const { session, actions, queue, send } = setup();
    const ref = { kind: "CollectionModel", id: "posts" } as const;
    const edit = await session(ref, "editing");
    const other = await session(ref, "other");
    await edit.write("update", { settings: { description: "New copy" } });
    await other.write("update", { settings: { description: "" } });
    await edit.write("update", { settings: { description: "" } });
    expect(queue.submitAction.mock.calls.map(([, review]) => review.autoApprovable)).toEqual([
      true,
      true,
      false,
    ]);
    expect(await edit.read("read")).toMatchObject({ description: "" });
    await actions.apply(queue.submitAction.mock.calls[2][0], "editing");
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "schema/collections/posts",
      { description: "" },
      undefined,
    );
  });
  it.each([
    ["titleField", "missing", "string, text or slug"],
    ["titleField", "event", "string, text or slug"],
    ["dateField", "headline", "datetime"],
    ["dateField", "missing", "datetime"],
    ["dateField", "", "datetime"],
  ])("rejects %s=%s against the effective field inventory", async (key, slug, message) => {
    const { session, queue, get } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const fields = [
      { id: "t", slug: "headline", type: "string" },
      { id: "d", slug: "event", type: "datetime" },
    ];
    get.mockResolvedValue({ item: { ...model, fields } });
    await expect(schema.write("update", { settings: { [key]: slug } })).rejects.toThrow(message);
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it.each(["publishedAt", "createdAt", "updatedAt"])(
    "accepts %s and text-like title fields",
    async (dateField) => {
      const { session, queue, get } = setup();
      const schema = await session({ kind: "CollectionModel", id: "posts" });
      const fields = ["string", "text", "slug"].map((type) => ({ id: type, slug: type, type }));
      get.mockResolvedValue({ item: { ...model, fields } });
      for (const field of fields)
        await schema.write("update", { settings: { titleField: field.slug, dateField } });
      expect(queue.submitAction).toHaveBeenCalledTimes(3);
    },
  );
  it("keeps field assignments consistent with additions, deletions, rejections and saved type changes", async () => {
    const { session, queue, get, actions, send } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const title = { id: "t", slug: "headline", type: "text" };
    const current = { ...model, fields: [title] };
    get.mockImplementation(async (path) =>
      path.endsWith("/headline") ? { item: title } : { item: current },
    );
    await schema.write("deleteField", { slug: title.slug });
    const assign = () =>
      schema.write("update", { settings: { titleField: title.slug, label: "Changed" } });
    await expect(assign()).rejects.toThrow("titleField");
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await assign();
    title.type = "datetime";
    expect(await schema.read("read")).toMatchObject({ label: model.label });
    await expect(actions.apply(queue.submitAction.mock.calls[1][0])).rejects.toThrow("titleField");
    expect(send).not.toHaveBeenCalled();
    await schema.write("addField", {
      field: { slug: "other", label: "New field", type: "datetime" },
    });
    await schema.write("update", { settings: { dateField: "other", description: "Pending" } });
    expect(await schema.read("read")).toMatchObject({ dateField: "other", description: "Pending" });
    await actions.reject(queue.submitAction.mock.calls[2][0]);
    expect(await schema.read("read")).not.toHaveProperty("description");
    await expect(actions.apply(queue.submitAction.mock.calls[3][0])).rejects.toThrow("datetime");
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["titleField", "dateField"])(
    "keeps a later %s assignment to a replacement field",
    async (key) => {
      const { session, get } = setup();
      const field = {
        id: "old",
        slug: "headline",
        type: key === "titleField" ? "text" : "datetime",
      };
      const item = { ...model, [key]: field.slug, fields: [field] };
      get.mockImplementation(async (path) =>
        path.endsWith("/headline") ? { item: field } : { item },
      );
      const schema = await session({ kind: "CollectionModel", id: "posts" });
      await schema.write("deleteField", { slug: field.slug });
      await schema.write("addField", {
        field: { slug: field.slug, label: "Replacement", type: field.type },
      });
      const before = await schema.read<Data>("read");
      expect(before).not.toHaveProperty(key);
      expect(before.fields).toMatchObject([{ label: "Replacement" }]);
      await schema.write("update", { settings: { [key]: field.slug } });
      expect(await schema.read("read")).toMatchObject({
        [key]: field.slug,
        fields: [{ label: "Replacement" }],
      });
    },
  );
  it("settles an assignment when even its individual field is too large to verify", async () => {
    const { session, queue, actions, send, get } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    let expanded = false;
    get.mockImplementation(async (path) => {
      if (path === "schema/collections/posts") return { item: { slug: "posts", id: model.id } };
      if (expanded) throw new ResponseTooLargeError();
      return { item: { id: "h", slug: "headline", type: "text" } };
    });
    await schema.write("update", { settings: { titleField: "headline" } });
    expanded = true;
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed).toMatchObject({ retryable: false, message: expect.stringContaining("2 MiB") });
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(send).not.toHaveBeenCalled();
  });
  it("checks only assigned custom fields at submission, in a pending branch and again before writing", async () => {
    const { session, actions, send, get, queue } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const path = "schema/collections/posts";
    get.mockImplementation(async (resource, params) => {
      if (params?.includeFields) throw new ResponseTooLargeError();
      if (resource === path)
        return { item: { id: model.id, slug: model.slug, label: model.label } };
      if (resource === path + "/fields/headline")
        return { item: { id: "title", slug: "headline", type: "text" } };
      if (resource === path + "/fields/event")
        return { item: { id: "date", slug: "event", type: "datetime" } };
      throw new ProviderError(404, "NOT_FOUND");
    });
    await schema.write("update", { settings: { dateField: "createdAt" } });
    expect(get.mock.calls).toEqual([[path]]);
    await schema.write("update", { settings: { titleField: "headline", dateField: "event" } });
    expect(get.mock.calls.slice(1)).toEqual([
      [path],
      [path + "/fields/headline"],
      [path + "/fields/event"],
    ]);
    get.mockClear();
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(get.mock.calls).toEqual([[path]]);
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(get.mock.calls.slice(1)).toEqual([
      [path],
      [path + "/fields/headline"],
      [path + "/fields/event"],
    ]);
    expect(send).toHaveBeenCalledTimes(2);
    await expect(schema.write("update", { settings: { titleField: "missing" } })).rejects.toThrow(
      "titleField",
    );
    expect(get).toHaveBeenLastCalledWith(path + "/fields/missing");
    await expect(schema.read("read")).rejects.toThrow(ResponseTooLargeError);
  });
  it("keeps catalog summaries and other previews available when an expanded model is too large", async () => {
    const { session, get, queue } = setup();
    const schema = await session({ kind: "Schema" });
    const posts = schema.child("CollectionModel", "posts");
    const pages = schema.child("CollectionModel", "pages");
    const title = { slug: "headline", id: "text", type: "string" };
    const summary = { slug: model.slug, id: model.id, label: model.label, sortOrder: 1 };
    const collection = { slug: "pages", id: "p", label: "Pages", sortOrder: 2 };
    const read = () => schema.read("listCollections");
    let oversized = false;
    get.mockImplementation(async (path) => {
      if (path === "schema/collections") return { items: [summary, collection] };
      if (oversized && path === "schema/collections/posts") throw new ResponseTooLargeError();
      return {
        item: { ...(path === "schema/collections/posts" ? summary : collection), fields: [title] },
      };
    });
    await posts.write("update", { settings: { titleField: title.slug } });
    oversized = true;
    get.mockClear();
    expect(await read()).toMatchObject([{ label: model.label }, { label: collection.label }]);
    expect(get).toHaveBeenCalledTimes(1);
    oversized = false;
    await posts.write("update", {
      settings: { titleField: title.slug, label: "Stale", sortOrder: 4 },
    });
    await pages.write("update", { settings: { titleField: title.slug, label: "Visible" } });
    oversized = true;
    expect(await read()).toMatchObject([{ label: model.label }, { label: "Visible" }]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["catalog"], ["model", "pages", collection.id]]),
    );
    await expect(posts.read("read")).rejects.toThrow(ResponseTooLargeError);
    oversized = false;
    expect(await read()).toMatchObject([{ label: "Visible" }, { label: "Stale" }]);
  });
  it.each([
    [403, "INSUFFICIENT_SCOPE", "schema:write"],
    [403, "FORBIDDEN", "administrator"],
    [403, "OTHER", null],
    [500, "FORBIDDEN", null],
    [400, "INVALID_TITLE_FIELD", "string, text or slug"],
    [400, "INVALID_DATE_FIELD", "datetime"],
    [404, "COLLECTION_NOT_FOUND", "collection"],
    [400, "VALIDATION_ERROR", "settings"],
    [503, "INVALID_TITLE_FIELD", null],
    [500, "INVALID_DATE_FIELD", null],
    [400, "UNEXPECTED", null],
  ] as const)("classifies collection update refusal %i %s", async (status, code, message) => {
    const { session, get, send, queue, actions } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    get.mockResolvedValue({
      item: {
        ...model,
        fields: [
          { id: "t", slug: "headline", type: "string" },
          { id: "d", slug: "event", type: "datetime" },
        ],
      },
    });
    await schema.write("update", { settings: { titleField: "headline", dateField: "event" } });
    send.mockRejectedValueOnce(new ProviderError(status, code));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(!!failed?.outcomeUnknown).toBe(!message);
    if (message) expect(failed?.message).toContain(message);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("previews a label and order in the catalog only while the associated field assignment is valid", async () => {
    const { session, get, queue } = setup();
    const schema = await session({ kind: "Schema" });
    const posts = schema.child("CollectionModel", "posts");
    const field = { id: "t", slug: "headline", type: "text" };
    const item = { ...model, fields: [field] };
    const pages = { slug: "pages", id: "p", label: "Pages", sortOrder: 2 };
    const summary = { slug: model.slug, id: model.id, label: model.label, sortOrder: 1 };
    get.mockImplementation(async (path) =>
      path === "schema/collections" ? { items: [summary, pages] } : { item },
    );
    const read = () => schema.read("listCollections");
    await posts.write("update", {
      settings: { label: "News", sortOrder: 3, titleField: field.slug },
    });
    expect(await read()).toMatchObject([{ slug: "pages" }, { slug: "posts", label: "News" }]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["catalog"], ["model", "posts", model.id]]),
    );
    item.fields = [];
    expect(await read()).toMatchObject([{ slug: "posts", label: "Posts" }, { slug: "pages" }]);
    expect(await posts.read("read")).toMatchObject({ label: "Posts" });
    await posts.write("addField", { field: { slug: "headline", type: "text", label: "Headline" } });
    await posts.write("update", { settings: { titleField: "headline", label: "Reassigned" } });
    expect(await read()).toMatchObject([{ slug: "posts", label: "Reassigned" }, { slug: "pages" }]);
  });
  it.each(["titleField", "dateField"])(
    "clears %s only for a matching pending deletion",
    async (key) => {
      const { session, get } = setup();
      const schema = await session({ kind: "CollectionModel", id: "posts" });
      const title = { id: "a", slug: "headline", type: "string" };
      const date = { id: "b", slug: "created", type: "datetime" };
      const fields = [title, date];
      const field = key === "titleField" ? title : date;
      const settings = { titleField: title.slug, dateField: date.slug };
      get.mockImplementation(async (path) =>
        path.endsWith("/" + field.slug)
          ? { item: field }
          : { item: { ...model, ...settings, fields } },
      );
      // An earlier settings action must not restore a reference to the deleted field.
      await schema.write("update", { settings });
      await schema.write("deleteField", { slug: field.slug });
      const preview = await schema.read<Data>("read");
      expect(preview[key]).toBeUndefined();
      expect(preview).toMatchObject(
        key === "titleField"
          ? { dateField: date.slug, fields: [date] }
          : { titleField: title.slug, fields: [title] },
      );
      field.id = "replacement";
      expect(await schema.read("read")).toMatchObject({ ...settings, fields });
    },
  );
  it.each(["description", "label", "labelSingular", "icon", "group", "dateField", "titleField"])(
    "checks a saved collection %s before clearing it at submission and apply",
    async (key) => {
      const { session, get, queue, actions, send } = setup();
      const schema = await session({ kind: "CollectionModel", id: "posts" });
      const value = ["titleField", "dateField", "group"].includes(key)
        ? null
        : key === "description"
          ? ""
          : " \t";
      const clear = () => schema.write("update", { settings: { [key]: value } });
      get.mockResolvedValue({ item: { ...model, [key]: "" } });
      await clear();
      expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
      get.mockResolvedValue({ item: { ...model, [key]: "Saved" } });
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "manual review",
      );
      expect(send).not.toHaveBeenCalled();
      await clear();
      expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(false);
      await actions.apply(queue.submitAction.mock.calls[1][0]);
      expect(send).toHaveBeenCalledWith(
        "PUT",
        "schema/collections/posts",
        { [key]: value },
        undefined,
      );
    },
  );
  it("refuses to resubmit legacy columns with Quick Create unless they are explicitly replaced", async () => {
    const { session, queue, get, actions, send } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const legacy = ["a", "b", "c", "d", "e"];
    const saved = { ...model, admin: { listColumns: legacy, quickCreate: true } };
    const toggle = () => schema.write("update", { settings: { admin: { quickCreate: false } } });
    get.mockResolvedValue({ item: saved });
    await expect(toggle()).rejects.toThrow("explicit replacement");
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue({ item: model });
    await toggle();
    get.mockResolvedValue({ item: saved });
    expect(await schema.read("read")).toMatchObject({ admin: saved.admin });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "explicit replacement",
    );
    expect(send).not.toHaveBeenCalled();
    const listColumns = legacy.slice(0, 4);
    await schema.write("update", { settings: { admin: { listColumns } } });
    expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(false);
    await toggle();
    expect(await schema.read("read")).toMatchObject({ admin: { listColumns, quickCreate: false } });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    get.mockResolvedValue({ item: { ...model, admin: { listColumns, quickCreate: true } } });
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(send).toHaveBeenLastCalledWith(
      "PUT",
      "schema/collections/posts",
      { admin: { listColumns, quickCreate: false } },
      undefined,
    );
  });
  it("merges partial editor settings in branch order and uses fresh values at dispatch", async () => {
    const { session, get, actions, queue, send } = setup();
    const ref = { kind: "CollectionModel", id: "posts" } as const;
    const schema = await session(ref, "editing");
    const other = await session(ref, "other");
    const initial = { listColumns: ["title"], quickCreate: true };
    get.mockResolvedValue({ item: { ...model, admin: initial } });
    await schema.write("update", {
      settings: { admin: { quickCreate: false, listColumns: undefined } },
    });
    expect(await schema.read("read")).toMatchObject({ admin: { ...initial, quickCreate: false } });
    expect(await other.read("read")).toMatchObject({ admin: initial });
    await schema.write("update", { settings: { admin: { listColumns: ["title", "date"] } } });
    expect(await schema.read("read")).toMatchObject({
      admin: { quickCreate: false, listColumns: ["title", "date"] },
    });
    const [[first, one], [second, two]] = queue.submitAction.mock.calls;
    expect([one.autoApprovable, two.autoApprovable]).toEqual([true, true]);
    const changed = { ...initial, listColumns: ["title", "author"] };
    get.mockResolvedValue({ item: { ...model, admin: changed } });
    await actions.apply(first, "editing");
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "schema/collections/posts",
      { admin: { ...changed, quickCreate: false } },
      undefined,
    );
    await expect(actions.apply(second, "editing")).rejects.toThrow("manual review");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("reviews explicit collection column removals while preserving the saved quick-create setting", async () => {
    const { session, get, actions, queue, send } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    get.mockResolvedValue({
      item: { ...model, admin: { listColumns: ["title", "date"], quickCreate: false } },
    });
    const update = (listColumns: string[]) =>
      schema.write("update", { settings: { admin: { listColumns } } });
    await expect(update(["a", "b", "c", "d", "e"])).rejects.toThrow("four");
    await expect(update(["bad slug"])).rejects.toThrow("valid field");
    await update(["date", "title"]);
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    await update(["date"]);
    expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(false);
    await update([]);
    expect(queue.submitAction.mock.calls[2][1].autoApprovable).toBe(false);
    expect(await schema.read("read")).toMatchObject({
      admin: { quickCreate: false, listColumns: [] },
    });
    expect(queue.submitAction.mock.calls[2][1].fields).toEqual(
      expect.arrayContaining([
        { label: "Current columns", kind: "json", value: JSON.stringify(["date"], null, 2) },
        { label: "Columns to remove", kind: "json", value: JSON.stringify(["date"], null, 2) },
      ]),
    );
    get.mockResolvedValue({
      item: { ...model, admin: { listColumns: ["date"], quickCreate: false } },
    });
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "schema/collections/posts",
      { admin: { quickCreate: false, listColumns: [] } },
      undefined,
    );
  });
  it.each([
    { columns: ["title", "date", "author"] },
    { columns: ["date", "title"] },
    { columns: ["title"] },
    { columns: undefined },
  ])("stops an approved column removal when the saved list changes (%#)", async ({ columns }) => {
    const { session, get, actions, queue, send } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const original = { ...model, admin: { listColumns: ["title", "date"] } };
    get.mockResolvedValue({ item: original });
    await schema.write("update", {
      settings: { label: "Changed", admin: { listColumns: ["title"] } },
    });
    const [key, review] = queue.submitAction.mock.calls[0];
    expect(review.autoApprovable).toBe(false);
    expect(JSON.stringify(review)).toContain("Columns to remove");
    expect(JSON.stringify(review)).toContain("date");
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["model", "posts", model.id]]),
    );
    const changed = { ...model, admin: { listColumns: columns } };
    get.mockImplementation(async (path) =>
      path === "schema/collections" ? { items: [changed] } : { item: changed },
    );
    expect(await schema.read("read")).toMatchObject({ label: model.label, admin: changed.admin });
    await expect(actions.apply(key)).rejects.toThrow("list columns changed");
    expect(send).not.toHaveBeenCalled();
  });
  it("distinguishes default and empty columns and requires authorization for the saved selection", async () => {
    const { session, get, actions, queue, send } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    const update = () =>
      schema.write("update", { settings: { admin: { listColumns: ["title"] } } });
    queue.authorizeObservation.mockRejectedValueOnce(new Error("Denied"));
    await expect(update()).rejects.toThrow("Denied");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await update();
    const [key, review] = queue.submitAction.mock.calls[0];
    expect(JSON.stringify(review)).toContain("EmDash defaults");
    get.mockResolvedValue({ item: { ...model, admin: { listColumns: [] } } });
    await expect(actions.apply(key)).rejects.toThrow("list columns changed");
    expect(send).not.toHaveBeenCalled();
  });
  it("allows editorial settings and refuses undeclared properties before submission", async () => {
    const { session, queue } = setup();
    const schema = await session({ kind: "CollectionModel", id: "posts" });
    await schema.write("update", { settings: { label: "News" } });
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    await schema.write("update", { settings: { routable: true } });
    expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(false);
    for (const settings of [{ extra: true }, { admin: { extra: true } }])
      await expect(schema.write("update", { settings })).rejects.toThrow("Unexpected property");
    const people = await session({ kind: "Users" });
    await expect(
      people.write("update", { id: "one", patch: { name: "New", extra: true } }),
    ).rejects.toThrow("Unexpected property");
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
  });
  it("retains a created ID without granting a later editor's revision to a queued publish", async () => {
    const { session, actions, queue, send, get } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const key = await posts.write("createDraft", { input: { fields: { title: "News" } } });
    const draft = posts.child("Entry", key);
    const { revision } = await draft.read<{ revision: string }>("read");
    await draft.write("publish", { revision });
    const [[create], [publish]] = queue.submitAction.mock.calls;
    send.mockResolvedValueOnce({ item: story });
    await actions.apply(create);
    get.mockResolvedValue({ item: story, _rev: "another-editor" });
    await expect(actions.apply(publish)).rejects.toThrow("read the entry again");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await draft.read("read")).toMatchObject({
      id: "en1",
      revision: "another-editor",
      status: "draft",
    });
  });
  it("never adopts the revision returned by an update for publishing or scheduling", async () => {
    const { session, queue, send, actions, store } = setup();
    const entry = await session(collectionEntry);
    const key = await entry.write("update", {
      revision: "1",
      changes: { fields: { title: "Our edit" } },
    });
    const { revision } = await entry.read<{ revision: string }>("read");
    expect(revision).toMatch(/^preview:/);
    await expect(entry.write("publish", { revision })).rejects.toThrow("read the entry again");
    await expect(entry.write("schedule", { revision, at: "2030-01-01T00:00:00Z" })).rejects.toThrow(
      "read the entry again",
    );
    send.mockResolvedValueOnce({
      item: { ...story, data: { title: "Their edit" } },
      _rev: "another-editor",
    });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(store.has("answer:" + key)).toBe(false);
    await expect(entry.write("publish", { revision })).rejects.toThrow("read the entry again");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it.each(["superseded", "replaced"] as const)(
    "reports a %s MCP credential without replaying the requested tool",
    async (change) => {
      let epoch = "first";
      const api = new EmDashApi(origin, {
        epoch: async () => epoch,
        getConnection: async () => ({
          authorization: "test",
          sessionId: "current",
          generation: 1,
          credentialRevision: 4,
        }),
        transferScopes: async () => [],
        hasPluginScope: async () => true,
        assertConnectionCurrent: vi.fn(),
        setMcpSessionId: vi.fn(),
        noteCredentialsExpired: async () => change,
      });
      const send = vi.fn(async () => {
        if (change === "replaced") epoch = "second";
        return new Response(null, { status: 401 });
      });
      const dispatched = vi.fn();
      vi.stubGlobal("fetch", send);
      try {
        await expect(
          api.forAction("first", dispatched).tool("content_create", {}, true),
        ).rejects.toThrow(
          change === "replaced" ? "Reopen the resource" : "Retry with the current connection",
        );
        expect(send).toHaveBeenCalledTimes(1);
        expect(dispatched).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("introduces site sessions by the deployment's client name, in an action too", async () => {
    const account = {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: null, generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(async () => true),
      noteCredentialsExpired: vi.fn(),
    };
    const names: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body));
      if (request.method === "initialize") names.push(request.params.clientInfo.name);
      return new Response(null, { status: 503 });
    });
    try {
      const env = { MCP_CLIENT_NAME: "Acme Workshop" };
      const named = new EmDashApi(origin, account, undefined, undefined, env);
      await expect(named.tool("content_get", {})).rejects.toThrow();
      await expect(named.forAction("first", vi.fn()).tool("content_get", {})).rejects.toThrow();
      await expect(new EmDashApi(origin, account).tool("content_get", {})).rejects.toThrow();
      expect(names).toEqual(["Acme Workshop", "Acme Workshop", "Gadgets"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("keeps a queued draft retryable when MCP refuses it before dispatch", async () => {
    const { api, session, queue, actions, send } = setup();
    const account = {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn().mockRejectedValueOnce(new Error("generation changed")),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    };
    const real = new EmDashApi(origin, account);
    api.forAction = (epoch, notify) => {
      const scoped = real.forAction(epoch, notify);
      return {
        ...api,
        tools: async () => [{ name: "content_create" }],
        tool: scoped.tool.bind(scoped),
      };
    };
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const request = (await new Request(url, init).json()) as { id: number };
      return Response.json({
        jsonrpc: "2.0",
        id: request.id,
        result: { content: [{ type: "text", text: JSON.stringify({ item: story, _rev: "1" }) }] },
      });
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const collection = await session({ kind: "Collection", id: "posts" });
      await collection.write("createDraft", { input: { fields: { title: "Editorial" } } });
      const [id] = queue.submitAction.mock.calls[0];
      await expect(actions.apply(id)).rejects.toThrow("The EmDash MCP request could not be sent.");
      expect(fetcher).not.toHaveBeenCalled();
      await actions.apply(id);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([
    ["publish", "published"],
    ["schedule", "scheduled"],
  ])("lists an existing draft entering a filter through %s", async (method, status) => {
    const { session, queue, get } = setup();
    const ref = { kind: "Collection", id: "posts" } as const;
    const posts = await session(ref, "drafts");
    const other = await session(ref, "elsewhere");
    const entry = posts.child("Entry", story.id);
    get.mockImplementation(async (path, options) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") {
        if (options?.locale !== "en" || options.q !== "News" || options.authorId !== "me")
          return { items: [] };
        if (options.status === status) {
          if (!options.cursor) return { items: [], nextCursor: "filtered" };
          expect(options.cursor).toBe("filtered");
          return { items: [{ ...story, id: "matching", status }] };
        }
        if (!options.cursor) return { items: [{ ...story, id: "unrelated" }], nextCursor: "two" };
        expect(options.cursor).toBe("two");
        return { items: [story, { ...story, id: "another-draft" }], nextCursor: "unused" };
      }
      return { item: story, _rev: "1" };
    });
    const options = { status, locale: "en", query: "News", authorId: "me" };
    await entry.write(
      method,
      method === "schedule" ? { revision: "1", at: "2030-01-01T00:00:00Z" } : { revision: "1" },
    );
    const pager = posts.pages("listEntries", { options });
    expect(await pager.next()).toEqual([]);
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toEqual(
      requirements(origin, [[status === "published" ? "list" : "editorial", "posts"]]),
    );
    expect(await pager.next()).toMatchObject([
      { id: "matching", status },
      { id: story.id, status },
    ]);
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toEqual(
      requirements(origin, [
        [status === "published" ? "list" : "editorial", "posts"],
        [status === "published" ? "published" : "draft", "posts", "matching"],
        ["draft", "posts", story.id],
      ]),
    );
    expect(await pager.next()).toBeNull();
    expect(await other.read("listEntries", { options })).toEqual([]);
    expect(get).toHaveBeenLastCalledWith("content/posts", expect.objectContaining({ status }));
  });
  it("does not retain draft requirements for a pending create filtered from the page", async () => {
    const { session, queue, get } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createDraft", { input: { fields: { title: "Pending" } } });
    const options = { status: "published" };
    expect(await posts.read("listEntries", { options })).toEqual([]);
    get.mockResolvedValueOnce({ items: [{ ...story, status: "published" }] });
    expect(await posts.read("listEntries", { options })).toMatchObject([{ id: story.id }]);
    const [empty, full] = queue.authorizeObservation.mock.calls.map(([o]) => o.subresources);
    expect(empty).toEqual(requirements(origin, [["list", "posts"]]));
    expect(full).toEqual(
      requirements(origin, [
        ["list", "posts"],
        ["published", "posts", story.id],
      ]),
    );
    expect(await posts.read("listEntries")).toMatchObject([{ id }]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["editorial", "posts"]]),
    );
  });
  it("keeps published list access only on EmDash's authorized missing-collection response", async () => {
    const { session, api, queue, get } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const options = { status: "published" };
    expect(await posts.read("listEntries", { options })).toEqual([]);
    const list = queue.authorizeObservation.mock.calls[0][0].subresources!;
    get.mockRejectedValue(new ProviderError(404, "COLLECTION_NOT_FOUND"));
    expect(
      await canRead(api, [...list, ...requirements(origin, [["published", "posts", story.id]])]),
    ).toEqual([true, false]);
    await expect(posts.read("listEntries", { options })).rejects.toThrow("COLLECTION_NOT_FOUND");
    get.mockRejectedValue(new ProviderError(404, "NOT_FOUND"));
    expect(await canRead(api, list)).toEqual([false]);
    get.mockRejectedValue(new ProviderError(403, "COLLECTION_NOT_FOUND"));
    expect(await canRead(api, list)).toEqual([false]);
  });
  it("keeps empty and populated published pages readable by subscribers", async () => {
    const { session, api, queue, get } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const saved = { ...story, status: "published" };
    get
      .mockResolvedValueOnce({ items: [], nextCursor: "after" })
      .mockResolvedValueOnce({ items: [saved] });
    const pages = posts.pages("listEntries", { options: { status: "published" } });
    expect(await pages.next()).toEqual([]);
    expect(await pages.next()).toMatchObject([{ id: saved.id }]);
    const [empty, populated] = queue.authorizeObservation.mock.calls.map(([o]) => o.subresources!);
    expect(empty).toEqual(requirements(origin, [["list", "posts"]]));
    expect(populated).toEqual(
      requirements(origin, [
        ["list", "posts"],
        ["published", "posts", story.id],
      ]),
    );
    get.mockImplementation(async (path) => {
      if (path.endsWith("/trash")) throw new ProviderError(403, "FORBIDDEN");
      return path === "content/posts" ? { items: [saved] } : { item: saved };
    });
    expect(
      await canRead(api, [...populated, ...requirements(origin, [["draft", "posts", story.id]])]),
    ).toEqual([true, true, false]);
    pages.close();
  });
  it("shrinks full entry pages without losing filters or skipping a cursor", async () => {
    const { get, session, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    get.mockImplementation(async (path, params) => {
      expect(path).toBe("content/posts");
      expect(params).toMatchObject({ status: "published", q: "story", locale: "en" });
      if (params?.cursor === "second" && Number(params.limit) > 10)
        throw new ResponseTooLargeError();
      return {
        items: [{ ...story, status: "published", id: params?.cursor ?? "first" }],
        nextCursor: params?.cursor === "last" ? undefined : params?.cursor ? "last" : "second",
      };
    });
    const pager = posts.pages("listEntries", {
      options: { status: "published", query: "story", locale: "en" },
    });
    for (const id of ["first", "second", "last"])
      expect(await pager.next()).toMatchObject([{ id }]);
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(3);
    expect(await pager.next()).toBeNull();
    expect(get.mock.calls.map(([, p]) => [p?.cursor, p?.limit])).toEqual([
      [undefined, 40],
      ["second", 40],
      ["second", 20],
      ["second", 10],
      ["last", 40],
    ]);
    pager.close();
  });
  it.each(["restore", "deletePermanently"])(
    "filters a pending %s only from this chat's Trash and keeps the cursor",
    async (method) => {
      const { session, queue, get, actions } = setup();
      const ref = { kind: "Collection", id: "posts" } as const;
      const editing = await session(ref, "editing");
      const other = await session(ref, "other");
      const pages = await session({ ...ref, id: "pages" }, "editing");
      get.mockImplementation(async (_path, params) =>
        params?.cursor
          ? { items: [{ id: "remaining" }] }
          : { items: [{ id: story.id, deletedAt }], nextCursor: "more" },
      );
      const entry = editing.child("TrashedEntry", story.id);
      await entry.write(method, trashArgs(method));
      const trash = editing.pages("listTrash");
      expect(await trash.next()).toEqual([]);
      expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toEqual(
        requirements(origin, [["editorial", "posts"]]),
      );
      expect(await trash.next()).toMatchObject([{ id: "remaining" }]);
      expect(await trash.next()).toBeNull();
      trash.close();
      await expect(entry.write("restore")).rejects.toThrow("pending Trash decision");
      expect(await other.read("listTrash")).toMatchObject([{ id: story.id }]);
      expect(await pages.read("listTrash")).toMatchObject([{ id: story.id }]);
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      expect(await editing.read("listTrash")).toMatchObject([{ id: story.id }]);
    },
  );
  it.each([
    [403, "FORBIDDEN", false],
    [403, "INSUFFICIENT_SCOPE", false],
    [403, "HTTP_ERROR", true],
    [503, "FORBIDDEN", true],
    [500, "CONTENT_DELETE_ERROR", true],
  ] as const)(
    "distinguishes denied permanent deletion from an interrupted purge for %i %s",
    async (status, code, unknown) => {
      const { session, get, queue, actions, send } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      get.mockResolvedValue({ items: [{ ...story, deletedAt }] });
      await posts
        .child("TrashedEntry", story.id)
        .write("deletePermanently", { expectedDeletedAt: deletedAt });
      send.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown) expect(failed?.message).toContain("administrator");
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it.each([
    [new ProviderError(409, "CONFLICT"), false],
    [new ProviderError(409, "HTTP_ERROR"), true],
    [new ProviderError(503, "CONFLICT"), true],
    [new Error("lost response"), true],
  ] as const)(
    "distinguishes a translation conflict from an interrupted restore for %s",
    async (error, unknown) => {
      const { session, get, queue, actions, send } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      get.mockResolvedValue({ items: [{ ...story, deletedAt }] });
      await posts.child("TrashedEntry", story.id).write("restore");
      send.mockRejectedValueOnce(error);
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown)
        expect(failed?.message).toContain("Reread Trash and check for an active translation");
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["deletePermanently", "restore"])(
    "settles a confirmed Trash read refusal before %s but retries transient failures",
    async (method) => {
      for (const code of ["FORBIDDEN", "INSUFFICIENT_SCOPE"]) {
        const { session, queue, send, actions, get } = setup();
        const posts = await session({ kind: "Collection", id: "posts" });
        get.mockResolvedValue({ items: [{ ...story, deletedAt }] });
        await posts.child("TrashedEntry", story.id).write(method, trashArgs(method));
        const [id] = queue.submitAction.mock.calls[0];
        for (const cause of [
          new Error("timeout"),
          new ProviderError(403, "HTTP_ERROR"),
          new ProviderError(503, code),
        ]) {
          get.mockRejectedValueOnce(cause);
          expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
        }
        get.mockRejectedValueOnce(new ProviderError(403, code));
        const { failed } = await actions.applyResult(id);
        expect(failed?.message).toContain("Trash lookup");
        expect(failed?.message).toContain("draft access");
        expect(failed?.retryable).toBe(false);
        expect(failed?.outcomeUnknown).toBeFalsy();
        expect(send).not.toHaveBeenCalled();
      }
    },
  );
  it("binds permanent deletion and its preview to one trip through Trash", async () => {
    const { session, get, queue, actions, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const entry = posts.child("TrashedEntry", story.id);
    const row = { ...story, deletedAt };
    get.mockResolvedValue({ items: [row] });
    const [selected] = await posts.read<Data[]>("listTrash");
    const remove = () =>
      entry.write("deletePermanently", { expectedDeletedAt: selected.deletedAt });
    await expect(entry.write("deletePermanently")).rejects.toThrow("deletedAt");
    row.deletedAt = "2026-06-02T08:00:00Z";
    await expect(remove()).rejects.toThrow("deletedAt");
    expect(queue.submitAction).not.toHaveBeenCalled();
    row.deletedAt = deletedAt;
    await remove();
    const [id, approval] = queue.submitAction.mock.calls[0];
    expect(approval.autoApprovable).toBe(false);
    for (const effect of [
      deletedAt,
      "visitor comments",
      "editorial threads",
      "last translation",
      "reference links",
      "term assignments",
    ])
      expect(JSON.stringify(approval)).toContain(effect);
    expect(await posts.read("listTrash")).toEqual([]);
    row.deletedAt = "2026-06-03T08:00:00Z";
    expect(await posts.read("listTrash")).toMatchObject([
      { id: story.id, deletedAt: row.deletedAt },
    ]);
    const { failed } = await actions.applyResult(id);
    expect(failed?.message).toContain("Review listTrash()");
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(send).not.toHaveBeenCalled();
  });
  it("verifies past author names without opening a deleted collection", async () => {
    const { get, session, queue, api } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const author = { id: "u", name: "Sam" };
    get
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [{ ...author, email: "private@example.org" }] });
    expect(await posts.read("listAuthors")).toEqual([]);
    expect(await posts.read("listAuthors")).toEqual([author]);
    const ids = queue.authorizeObservation.mock.calls.flatMap(([o]) => o.subresources!);
    expect(ids).toEqual([
      ...requirements(origin, [["authors", "posts"]]),
      ...requirements(origin, [["authors", "posts"]]),
    ]);
    get.mockImplementation(async (path) => {
      if (path === "content/posts/permission-check/revisions/editors") return { items: [] };
      throw new ProviderError(404, "COLLECTION_NOT_FOUND");
    });
    expect(await canRead(api, ids)).toEqual([true, true]);
    await expect(posts.read("listAuthors")).rejects.toThrow("COLLECTION_NOT_FOUND");
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, ids)).toEqual([false, false]);
  });
  it("keeps historical Trash lists readable after the collection table is dropped", async () => {
    const { get, session, queue, api } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    expect(await posts.read("listTrash")).toEqual([]);
    const ids = [
      ...queue.authorizeObservation.mock.calls[0][0].subresources!,
      ...requirements(origin, [
        ["trashed", "posts", "old"],
        ["draft-reader", "posts"],
      ]),
    ];
    get.mockImplementation(async (path) => {
      if (path === "content/posts/permission-check/revisions/editors") return { items: [] };
      throw new ProviderError(500, "CONTENT_LIST_ERROR");
    });
    expect(await canRead(api, ids)).toEqual([true, true, true]);
    await expect(posts.read("listTrash")).rejects.toThrow();
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, ids)).toEqual([false, false, false]);
  });
  it("preserves Trash observations after a restore while still requiring draft access", async () => {
    const { get, session, queue, api } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    get.mockResolvedValueOnce({ items: [{ ...story, deletedAt: "2026-01-01" }] });
    expect(await posts.read("listTrash")).toMatchObject([{ id: story.id }]);
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(observed).toEqual(requirements(origin, [["editorial", "posts"]]));
    const legacy = requirements(origin, [["trashed", "posts", story.id]]);
    get.mockResolvedValue({ items: [] });
    expect(await canRead(api, [...observed, ...legacy])).toEqual([true, true]);
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [...observed, ...legacy])).toEqual([false, false]);
  });
  it("restarts from the head as soon as the hinted Trash page misses a re-trashed entry", async () => {
    const { session, get, send, queue, actions } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    get
      .mockResolvedValueOnce({ items: [], nextCursor: "hint" })
      .mockResolvedValueOnce({ items: [{ id: "gone" }] });
    const pages = posts.pages("listTrash");
    await pages.next();
    await pages.next();
    pages.close();
    await posts.child("TrashedEntry", "gone").write("restore");
    get
      .mockClear()
      .mockImplementation(async (_path, params) =>
        params?.cursor
          ? { items: [{ id: "other", slug: "gone" }], nextCursor: "older-" + params.cursor }
          : { items: [{ id: "gone" }], nextCursor: "older" },
      );
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(get.mock.calls.map(([, params]) => params?.cursor)).toEqual(["hint", undefined]);
    expect(send.mock.calls[0][1]).toBe("content/posts/gone/restore");
  });
  it.each(["restore", "deletePermanently"])(
    "verifies and applies %s from beyond the 100th Trash page",
    async (method) => {
      const { session, api, get, send, queue, actions } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      get.mockImplementation(async (path, params) => {
        if (path === "content/posts/permission-check/revisions/editors") return { items: [] };
        expect(path).toBe("content/posts/trash");
        expect(params?.locale).toBe("fr");
        const n = Number(params?.cursor ?? 0);
        return { items: [{ id: "row-" + n, deletedAt }], nextCursor: String(n + 1) };
      });
      const pages = posts.pages("listTrash", { options: { locale: "fr" } });
      for (let i = 0; i <= 105; i++) expect(await pages.next()).toMatchObject([{ id: "row-" + i }]);
      pages.close();
      posts.close();
      const observed = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
      expect(observed).toEqual(requirements(origin, [["editorial", "posts"]]));
      get.mockClear();
      expect(await canRead(api, observed)).toEqual([true]);
      expect(get).toHaveBeenCalledTimes(1);
      const reopened = await session({ kind: "Collection", id: "posts" });
      await reopened.child("TrashedEntry", "row-105").write(method, trashArgs(method));
      get.mockClear();
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(get.mock.calls).toEqual([
        ["content/posts/trash", { limit: 40, locale: "fr", cursor: "105" }],
      ]);
      expect(send.mock.calls[0][1]).toContain("content/posts/row-105/");
    },
  );
  it.each(["changed", "repeated", "invalid"])("does not trust a %s trash cursor", async (mode) => {
    const { session, get, send, queue, actions } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    get
      .mockResolvedValueOnce({ items: [], nextCursor: "hint" })
      .mockResolvedValueOnce({ items: [{ id: "gone" }] });
    const pages = posts.pages("listTrash");
    await pages.next();
    await pages.next();
    pages.close();
    await posts.child("TrashedEntry", "gone").write("restore");
    get.mockClear().mockImplementation(async (_path, params) => {
      if (mode === "invalid" && params?.cursor) throw new ProviderError(400, "INVALID_CURSOR");
      return {
        items: [{ id: "other", slug: "gone" }],
        nextCursor: mode === "repeated" ? "hint" : undefined,
      };
    });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(mode === "repeated" ? 1 : 2);
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["restore", "deletePermanently"])("shrinks trash pages before %s", async (method) => {
    const { session, actions, get, send, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    get.mockImplementation(async (path, params) => {
      expect(path).toBe("content/posts/trash");
      if (!params?.cursor) return { items: [], nextCursor: "later" };
      if (Number(params.limit) > 50) throw new ResponseTooLargeError();
      return { items: [{ id: "gone", deletedAt }] };
    });
    await posts.child("TrashedEntry", "gone").write(method, trashArgs(method));
    get.mockClear();
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(get.mock.calls.map(([, p]) => [p?.cursor, p?.limit])).toEqual([
      [undefined, 100],
      ["later", 100],
      ["later", 50],
    ]);
    expect(send.mock.calls[0].slice(0, 2)).toEqual(
      method === "restore"
        ? ["POST", "content/posts/gone/restore"]
        : ["DELETE", "content/posts/gone/permanent"],
    );
  });
  it.each([true, false])(
    "unpublishes the live snapshot while retaining an existing draft=%s",
    async (hasDraft) => {
      const { session, get } = setup();
      const saved = { title: "Live" };
      const draft = hasDraft ? { title: "Later edit" } : null;
      get.mockImplementation(async (path) =>
        path.endsWith("/compare")
          ? { live: saved, draft, hasChanges: hasDraft }
          : { item: { ...story, data: draft ?? saved, status: "published" }, _rev: "1" },
      );
      const entry = await session(collectionEntry, "editing");
      const other = await session(collectionEntry, "other");
      await entry.write("unpublish", { revision: "1" });
      const row = await entry.read<Data>("read");
      expect(row).toMatchObject({ status: "draft", revision: expect.stringMatching(/^preview:/) });
      expect(await entry.read("compare")).toEqual({
        published: null,
        draft: draft ?? saved,
        hasChanges: true,
        revision: row.revision,
      });
      expect(await other.read("compare")).toMatchObject({ published: saved, draft, revision: "1" });
    },
  );
  it("stops shrinking at one entry and propagates other errors without retrying", async () => {
    const { get, session, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    get.mockRejectedValue(new ResponseTooLargeError());
    await expect(posts.read("listTrash")).rejects.toThrow(ResponseTooLargeError);
    expect(get.mock.calls.map(([, p]) => p?.limit)).toEqual([40, 20, 10, 5, 2, 1]);
    get.mockClear().mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    await expect(posts.read("listTrash")).rejects.toThrow(ProviderError);
    expect(get).toHaveBeenCalledTimes(1);
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "deduplicates a supplemental publication after approval with a continuing scan=%s",
    async (continuing) => {
      const { get, session, actions, queue } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      const fallback = get.getMockImplementation()!;
      const published = (id: string) => ({ ...story, id, status: "published" });
      get.mockImplementation(async (path, params) => {
        if (path === "content/posts/other") return { item: { ...story, id: "other" }, _rev: "1" };
        if (path !== "content/posts") return fallback(path, params);
        if (!params?.status)
          return params?.cursor ? { items: [] } : { items: [story], nextCursor: "scan" };
        if (params.cursor === "last") return { items: [published(story.id), published("last")] };
        if (params.cursor === "next") return { items: [published("next")], nextCursor: "last" };
        if (Number(params.limit) > 2) throw new ResponseTooLargeError();
        return { items: [published("first"), published("second")], nextCursor: "next" };
      });
      await posts.child("Entry", story.id).write("publish", { revision: "1" });
      if (continuing) await posts.child("Entry", "other").write("publish", { revision: "1" });
      const pages = posts.pages("listEntries", { options: { status: "published" } });
      expect(await pages.next()).toMatchObject([
        { id: "first" },
        { id: "second" },
        { id: story.id, status: "published" },
      ]);
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(await pages.next()).toMatchObject([{ id: "next" }]);
      expect(await pages.next()).toMatchObject([{ id: "last" }]);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [
          ["list", "posts"],
          ["published", "posts", "last"],
        ]),
      );
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it("retains filtered pages and their cursor if a supplemental scan is too large", async () => {
    const { get, session } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    await posts.child("Entry", story.id).write("publish", { revision: "1" });
    get.mockClear().mockImplementation(async (path, options) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "schema/collections/posts") return { item: model };
      if (!options?.status) throw new Error("Response exceeds limit");
      return {
        items: [{ ...story, id: options.cursor ?? "first", status: "published" }],
        nextCursor: options.cursor ? undefined : "second",
      };
    });
    const pager = posts.pages("listEntries", { options: { status: "published" } });
    expect(await pager.next()).toMatchObject([{ id: "first" }]);
    expect(await pager.next()).toMatchObject([{ id: "second" }]);
    expect(await pager.next()).toBeNull();
    expect(get).toHaveBeenCalledWith(
      "content/posts",
      expect.objectContaining({ status: undefined, limit: 8 }),
    );
    pager.close();
  });
  it("continues a pending transition scan without restarting an exhausted filtered page", async () => {
    const { get, queue, session } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    await posts.child("Entry", story.id).write("publish", { revision: "1" });
    get.mockClear().mockImplementation(async (path, options) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts/en1") return { item: story, _rev: "1" };
      if (options?.status === "published")
        return { items: [{ ...story, id: "already-live", status: "published" }] };
      if (!options?.cursor) return { items: [{ ...story, id: "private" }], nextCursor: "more" };
      return { items: [story] };
    });
    const pager = posts.pages("listEntries", { options: { status: "published" } });
    expect(await pager.next()).toMatchObject([{ id: "already-live" }]);
    expect(await pager.next()).toMatchObject([{ id: story.id, status: "published" }]);
    expect(await pager.next()).toBeNull();
    expect(get.mock.calls.filter(([, params]) => params?.status === "published")).toHaveLength(1);
    for (const [observation] of queue.authorizeObservation.mock.calls)
      expect(observation.subresources).not.toContain(
        requirements(origin, [["draft", "posts", "private"]])[0],
      );
    pager.close();
  });
  it("preserves live status in the entry and filtered listing when a draft is scheduled or unscheduled", async () => {
    const { get, session, actions, queue } = setup();
    const item: Data = { ...story, status: "published" };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") return { items: [item] };
      return { item, _rev: "1" };
    });
    const posts = await session({ kind: "Collection", id: "posts" });
    const entry = posts.child("Entry", story.id);
    const at = "2030-01-01T00:00:00Z";
    for (const method of ["schedule", "unschedule"]) {
      if (method === "unschedule") item.scheduledAt = at;
      await entry.write(method, method === "schedule" ? { revision: "1", at } : {});
      expect(await entry.read("read")).toMatchObject({
        status: "published",
        scheduledAt: method === "schedule" ? at : undefined,
      });
      expect(await posts.read("listEntries", { options: { status: "published" } })).toMatchObject([
        { id: story.id, status: "published" },
      ]);
      await actions.reject(queue.submitAction.mock.calls.at(-1)![0]);
    }
  });
  it("waits for a cancellation before queuing a revision-bound edit from compare", async () => {
    const { session, queue, get, actions } = setup();
    const item = { ...story, status: "scheduled", scheduledAt: "2030-01-01T12:00:00Z" };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/compare")) return { live: null, draft: item.data, hasChanges: true };
      if (path.startsWith("schema/")) return { item: model };
      return { item, _rev: "1" };
    });
    const entry = await session(collectionEntry, "editor");
    await entry.write("unschedule");
    const { revision } = await entry.read<Data>("compare");
    const args = { revision, changes: { fields: { title: "Revised" }, allowLiveChanges: true } };
    await expect(entry.write("update", args)).rejects.toThrow("read the entry again");
    await expect(entry.write("discardDraft", { revision })).rejects.toThrow("read the entry again");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    const separate = await session(collectionEntry, "other");
    await separate.write("update", args);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await entry.write("update", args);
    expect(queue.submitAction).toHaveBeenCalledTimes(3);
  });
  it("refuses to cancel a different scheduled publication and previews the newer time", async () => {
    const { session, queue, get, actions, send } = setup();
    const entry = await session(collectionEntry);
    await expect(entry.write("unschedule")).rejects.toThrow("scheduled publication");
    const item = { ...story, status: "scheduled", scheduledAt: "2030-01-01T12:00:00Z" };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") return { items: [item] };
      if (path.startsWith("schema/")) return { item: model };
      return { item, _rev: "1" };
    });
    await entry.write("unschedule");
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(description.autoApprovable).toBe(false);
    expect(JSON.stringify(description)).toContain(item.scheduledAt);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["draft", "posts", story.id]]),
    );
    expect(await entry.read("read")).toMatchObject({ status: "draft", scheduledAt: undefined });
    await expect(entry.write("unschedule")).rejects.toThrow("pending publication");
    item.scheduledAt = "2030-01-05T12:00:00Z";
    expect(await entry.read("read")).toMatchObject({
      status: "scheduled",
      scheduledAt: item.scheduledAt,
    });
    const posts = await session({ kind: "Collection", id: "posts" });
    expect(await posts.read("listEntries", { options: { status: "scheduled" } })).toMatchObject([
      { status: "scheduled" },
    ]);
    await expect(actions.apply(id)).rejects.toThrow("schedule changed");
    expect(send).not.toHaveBeenCalled();
    await entry.write("unschedule");
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenCalledWith("DELETE", "content/posts/en1/schedule", undefined, undefined);
  });
  it.each(["REST", "MCP"])(
    "reports the effective import limits over %s before staging files",
    async (transport) => {
      const { session, queue, get, tool, api } = setup();
      if (transport === "MCP") api.tools = async () => [{ name: "site_transfer_capabilities" }];
      const transfers = await session({ kind: "Transfers" });
      const mib = 1024 * 1024;
      for (const size of [5, 50]) {
        const capabilities = {
          features: [],
          formatVersions: ["1"],
          limits: {
            maxBlobBytes: size * mib,
            chunkBytes: size * mib,
            manifestBytes: size * mib,
            totalFiles: 200,
          },
          portableDomain: { empty: true, blockers: [] },
        };
        if (transport === "MCP") tool.mockResolvedValueOnce(capabilities);
        else get.mockResolvedValueOnce(capabilities);
        expect(await transfers.read("capabilities")).toMatchObject({
          limits: {
            maxBlobBytes: Math.min(size, 16) * mib,
            chunkBytes: Math.min(size, 16) * mib,
            manifestBytes: Math.min(size, 8) * mib,
            totalFiles: 200,
          },
        });
      }
      expect(queue.submitAction).not.toHaveBeenCalled();
    },
  );
  it("keeps file bytes available for a retry when a preflight read fails", async () => {
    const { session, actions, queue, store, get, send } = setup();
    const imp = await session({ kind: "Import", id: "im1" });
    const bytes = new Uint8Array([1, 2, 3]);
    await imp.write("uploadFile", { path: "records/entry/000000.ndjson", bytes });
    const [id] = queue.submitAction.mock.calls[0];
    get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
    await expect(actions.apply(id)).rejects.toThrow("503");
    expect(store.get("allocation:totalBytes")).toBe(3);
    expect(send).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({
      items: [
        {
          path: "records/entry/000000.ndjson",
          bytes: 3,
          sha256: "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81",
        },
      ],
    });
    get.mockResolvedValueOnce({ operation: { id: "im1", state: "uploading" } });
    await actions.apply(id);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "admin/transfer/imports/im1/files/records/entry/000000.ndjson",
      bytes,
    );
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it.each(["duplicate", "createTranslation"])(
    "settles %s when the copy source disappears",
    async (method) => {
      const { session, actions, queue, send, tool, get } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      await posts.write(
        method,
        method === "duplicate"
          ? { entryId: story.id }
          : { entryId: story.id, input: { locale: "fr", fields: {} } },
      );
      const [key] = queue.submitAction.mock.calls[0];
      get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
      expect((await actions.applyResult(key)).failed?.retryable).toBe(true);
      get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
      const { failed } = await actions.applyResult(key);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(failed?.message).toContain("reopen the entry");
      expect(get).toHaveBeenLastCalledWith("content/posts/en1");
      expect(send).not.toHaveBeenCalled();
      expect(tool).not.toHaveBeenCalled();
    },
  );
  it("waits for EmDash to copy the stored row and generate the duplicate's title and slug", async () => {
    const { session, tool, get, queue, actions, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const key = await posts.write("duplicate", { entryId: "en1" });
    const copy = posts.child("Entry", key);
    for (const method of ["read", "compare", "revisions", "terms", "references", "lockStatus"])
      await expect(copy.read(method)).rejects.toThrow("duplicate");
    expect(tool).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    const saved = { ...story, id: "copy", slug: "stored-copy", data: { title: "Stored (Copy)" } };
    copy.close();
    posts.close();
    send.mockResolvedValueOnce({ item: saved });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    const reopened = await session({ kind: "Collection", id: "posts" });
    get.mockResolvedValueOnce({ item: saved, _rev: "1" });
    expect(await reopened.child("Entry", key).read("read")).toMatchObject({
      id: "copy",
      title: "Stored (Copy)",
      slug: "stored-copy",
    });
  });
  it("only queues a full menu replacement with MCP and rechecks availability at apply", async () => {
    const { api, session, queue, get, tool, actions } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const args = { items: [{ type: "custom", label: "Home", url: "/" }] };
    get.mockResolvedValue({ name: "main", locale: "en", id: "m1", items: [] });
    await expect(menu.write("replaceItems", args)).rejects.toThrow("MCP menu_set_items");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(await menu.read("read")).toMatchObject({ items: [] });

    const discover = vi
      .fn<Source["tools"]>()
      .mockResolvedValueOnce([{ name: "menu_set_items" }])
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue([]);
    api.tools = discover;
    await menu.write("replaceItems", {
      ...args,
      expectedItemsVersion: (await menu.read<Data>("read")).itemsVersion,
    });
    const [id] = queue.submitAction.mock.calls[0];
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    const { failed } = await actions.applyResult(id);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(failed?.message).toContain("MCP menu_set_items");
    expect(discover).toHaveBeenLastCalledWith("menu_set_items");
    expect(tool).not.toHaveBeenCalled();
    expect(await menu.read("read")).toMatchObject({ items: [] });
  });
  it("preserves saved menu summaries when the deletion preflight grows too large", async () => {
    const { session, get, queue, actions, send, tool } = setup();
    const layout = await session({ kind: "Layout" });
    const menu = layout.child("Menu", "main", "en");
    const row = { id: "nav", name: "main", locale: "en" };
    const summaries = [row, { id: "footer", name: "footer", locale: "en" }];
    get.mockResolvedValue({ ...row, items: [] });
    await menu.write("delete", {
      expectedItemsVersion: (await menu.read<Data>("read")).itemsVersion,
    });
    get.mockImplementation(async (path) => {
      if (path === "menus") return { items: summaries };
      throw new ResponseTooLargeError();
    });
    tool.mockResolvedValue({ translations: summaries });
    expect(await layout.read("listMenus", { locale: "en" })).toEqual(summaries);
    expect(await layout.read("menuTranslations", { id: row.id })).toEqual(summaries);
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed).toMatchObject({
      retryable: false,
      message: expect.stringContaining("too large"),
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("matches pending menu deletions by row ID for renames and translations", async () => {
    const { session, get, queue } = setup();
    const layout = await session({ kind: "Layout" }, "edit");
    const other = await session({ kind: "Layout" }, "other");
    const menu = layout.child("Menu", "main", "en");
    let row = { id: "original", name: "main", locale: "en", items: [] };
    get.mockImplementation(async (path) => (path === "menus" ? { items: [row] } : row));
    const { itemsVersion } = await menu.read<Data>("read");
    const input = { name: "main", locale: "fr", label: "Accueil", translationOf: row.id };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    queue.submitAction.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const deletion = menu.write("delete", { expectedItemsVersion: itemsVersion });
    await entered.promise;
    try {
      await expect(layout.write("createMenu", { input })).rejects.toThrow("pending menu deletion");
    } finally {
      release.resolve();
      await deletion;
    }
    await expect(layout.write("createMenu", { input })).rejects.toThrow("pending menu deletion");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    await other.write("createMenu", { input });
    row = { ...row, id: "replacement" };
    await menu.write("rename", { label: "New navigation" });
    await layout.write("createMenu", { input: { ...input, translationOf: row.id } });
    expect(queue.submitAction).toHaveBeenCalledTimes(4);
  });
  it("rejects blank labels before queuing menu and link edits", async () => {
    const { session, queue } = setup();
    const layout = await session({ kind: "Layout" });
    const menu = layout.child("Menu", "main", "en");
    for (const label of ["", "  \t "]) {
      await expect(
        layout.write("createMenu", { input: { name: "main", locale: "en", label } }),
      ).rejects.toThrow("menu label");
      await expect(menu.write("rename", { label })).rejects.toThrow("menu label");
      await expect(menu.write("updateItem", { id: "home", patch: { label } })).rejects.toThrow(
        "menu label",
      );
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("previews pending menu labels in both inventories on the edited branch and saved row", async () => {
    const { session, get, tool, queue, actions } = setup();
    const layout = await session({ kind: "Layout" }, "edit");
    const other = await session({ kind: "Layout" }, "other");
    const menu = layout.child("Menu", "main", "en");
    const saved = { id: "nav", name: "main", locale: "en", label: "Main" };
    let row = saved;
    get.mockImplementation(async (path) =>
      path === "menus" ? { items: [row] } : { ...row, items: [] },
    );
    tool.mockImplementation(async () => ({ translations: [row] }));
    await menu.write("rename", { label: "News" });
    await menu.write("rename", { label: "Latest" });
    const lists = async (view: Session, label: string) => {
      expect(await view.read("listMenus", { locale: "en" })).toEqual([{ ...row, label }]);
      expect(await view.read("menuTranslations", { id: row.id })).toEqual([{ ...row, label }]);
    };
    await lists(layout, "Latest");
    await lists(other, "Main");
    await actions.reject(queue.submitAction.mock.calls[1][0]);
    await lists(layout, "News");
    row = { ...saved, id: "replacement" };
    await lists(layout, "Main");
  });
  it("allows a rename before menu deletion and refuses another while deletion is pending", async () => {
    const { session, get, queue } = setup();
    const ref = { kind: "Menu", id: "main", locale: "en" } as const;
    const menu = await session(ref, "edit");
    const other = await session(ref, "other");
    get.mockResolvedValue({ id: "nav", name: "main", locale: "en", items: [] });
    await menu.write("rename", { label: "First" });
    const { itemsVersion } = await menu.read<Data>("read");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    queue.submitAction.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const deletion = menu.write("delete", { expectedItemsVersion: itemsVersion });
    await entered.promise;
    try {
      await expect(menu.write("rename", { label: "Overlapping" })).rejects.toThrow(
        "pending menu deletion",
      );
    } finally {
      release.resolve();
      await deletion;
    }
    await expect(menu.write("rename", { label: "After" })).rejects.toThrow("pending menu deletion");
    await other.write("rename", { label: "Another chat" });
    expect(queue.submitAction).toHaveBeenCalledTimes(3);
  });
  it("pins deletion of a whole menu to the links read and shows a stale deletion again", async () => {
    const { session, get, send, queue, actions } = setup();
    const layout = await session({ kind: "Layout" });
    const menu = layout.child("Menu", "main", "en");
    const saved = { name: "main", id: "nav", locale: "en", items: [] };
    const changed = { ...saved, items: [{ id: "new", type: "custom", customUrl: "/new" }] };
    get.mockResolvedValue(saved);
    const args = { expectedItemsVersion: (await menu.read<Data>("read")).itemsVersion };
    await expect(menu.write("delete")).rejects.toThrow("itemsVersion");
    get.mockResolvedValue(changed);
    await expect(menu.write("delete", args)).rejects.toThrow("itemsVersion");
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue(saved);
    await menu.write("delete", args);
    await expect(menu.read("read")).rejects.toThrow("deleted");
    get.mockImplementation(async (path) => (path === "menus/main" ? changed : { items: [saved] }));
    expect(await menu.read("read")).toMatchObject({ items: [{ id: "new" }] });
    expect(await layout.read("listMenus", { locale: "en" })).toMatchObject([{ id: "nav" }]);
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed).toMatchObject({
      retryable: false,
      message: expect.stringContaining("menu items changed"),
    });
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps valid menu branches usable alongside a legacy cycle", async () => {
    const { session, get } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    get.mockResolvedValue({
      id: "nav",
      locale: "en",
      items: [
        { id: "p", parentId: null },
        { id: "q", parentId: "p" },
        { id: "loop", parentId: "loop" },
      ],
    });
    const { items } = await menu.read<{ items: Data[] }>("read");
    expect(items).toHaveLength(3);
    expect(items[2].subtreeVersion).toBeUndefined();
    await expect(deleteMenuItem(menu, "loop")).rejects.toThrow("cycle");
    await deleteMenuItem(menu, "p");
    expect(await menu.read("read")).toMatchObject({ items: [{ id: "loop" }] });
  });
  it("normalizes custom URLs in pending menu updates before reviewing deletion", async () => {
    const { session, get, send, queue, actions } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const saved = { id: "nav", locale: "en", items: [{ id: "p", type: "custom", customUrl: "/" }] };
    get.mockResolvedValue(saved);
    await menu.write("updateItem", {
      id: "p",
      patch: { link: { type: "custom", url: " /updated " } },
    });
    expect(await menu.read("read")).toMatchObject({ items: [{ url: "/updated" }] });
    await deleteMenuItem(menu, "p");
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send.mock.calls[0][2]).toMatchObject({ customUrl: "/updated" });
    get.mockResolvedValue({ ...saved, items: [{ ...saved.items[0], customUrl: "/updated" }] });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send.mock.calls[1][0]).toBe("DELETE");
  });
  it("pins a menu deletion to the link and descendants visible to its caller", async () => {
    const { session, queue, get } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const root = { id: "root", parentId: null, label: "Home", type: "custom", customUrl: "/" };
    const child = { ...root, id: "child", parentId: "root" };
    const sibling = { ...root, id: "other" };
    const saved = { id: "nav", locale: "en", items: [root, child, sibling] };
    get.mockResolvedValue(saved);
    const { items } = await menu.read<{ items: Data[] }>("read");
    const expectedSubtreeVersion = items[0].subtreeVersion;
    expect(expectedSubtreeVersion).toMatch(/^[a-f0-9]{64}$/);
    const args = { id: "root", expectedSubtreeVersion };
    await expect(menu.write("deleteItem", { id: "root" })).rejects.toThrow("subtreeVersion");
    await expect(menu.write("deleteItem", { ...args, id: "child" })).rejects.toThrow(
      "subtreeVersion",
    );
    for (const current of [
      { ...saved, id: "other" },
      { ...saved, items: [...saved.items, { ...child, id: "grandchild", parentId: "child" }] },
      { ...saved, items: [root, { ...child, label: "Changed" }, sibling] },
    ]) {
      get.mockResolvedValue(current);
      await expect(menu.write("deleteItem", args)).rejects.toThrow("subtreeVersion");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue({ ...saved, items: [root, child, { ...sibling, label: "Unrelated" }] });
    await menu.write("deleteItem", args);
    expect(JSON.stringify(queue.submitAction.mock.calls[0])).toContain("every link nested");
    expect(JSON.stringify(queue.submitAction.mock.calls[0])).not.toContain("2 links");
    expect(JSON.stringify(queue.submitAction.mock.calls[0])).not.toContain(expectedSubtreeVersion);
  });
  it("refuses a stale menu subtree deletion and shows the changed links", async () => {
    const { session, get, queue, send, actions } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const root = {
      id: "p",
      label: "Root",
      parentId: null,
      sortOrder: 0,
      type: "custom",
      customUrl: "/",
    };
    const child = { ...root, id: "c", parentId: "p", label: "Child" };
    const sibling = { ...root, id: "other", sortOrder: 2 };
    const saved = { id: "nav", name: "main", locale: "en", items: [root, child, sibling] };
    for (const items of [
      [...saved.items, { ...child, id: "new", parentId: "c" }],
      [root, child, { ...sibling, parentId: "c" }],
      [root, { ...child, customUrl: "/edited" }, sibling],
      [root, sibling],
    ]) {
      get.mockResolvedValue(saved);
      await deleteMenuItem(menu, "p");
      expect(await menu.read("read")).toMatchObject({ items: [{ id: "other" }] });
      get.mockResolvedValue({ ...saved, items });
      expect((await menu.read<Data>("read")).items).toHaveLength(items.length);
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls.at(-1)![0]);
      expect(failed).toMatchObject({
        retryable: false,
        message: expect.stringContaining("subtree"),
      });
    }
    expect(send).not.toHaveBeenCalled();
    get.mockResolvedValue(saved);
    await deleteMenuItem(menu, "p");
    get.mockResolvedValue({ ...saved, items: [root, child, { ...sibling, label: "Updated" }] });
    await actions.apply(queue.submitAction.mock.calls.at(-1)![0]);
    expect(send.mock.calls[0].slice(0, 2)).toEqual(["DELETE", "menus/main/items/p"]);
  });
  it("resolves provisional children before dispatching a subtree deletion", async () => {
    const { session, get, queue, send, actions } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const root = { id: "p", label: "Root", type: "custom", customUrl: "/" };
    const saved = { id: "nav", name: "main", locale: "en", items: [root] };
    get.mockResolvedValue(saved);
    await menu.write("addItem", {
      parentId: "p",
      item: { type: "custom", label: "Child", url: " /child " },
    });
    expect(await menu.read("read")).toMatchObject({ items: [{ id: "p" }, { url: "/child" }] });
    await deleteMenuItem(menu, "p");
    send.mockResolvedValueOnce({ item: { id: "saved-child" } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue({
      ...saved,
      items: [
        root,
        {
          id: "saved-child",
          parentId: "p",
          sortOrder: 0,
          type: "custom",
          label: "Child",
          customUrl: "/child",
        },
      ],
    });
    expect(await menu.read("read")).toMatchObject({ items: [] });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send.mock.calls[1].slice(0, 2)).toEqual(["DELETE", "menus/main/items/p"]);
  });
  it("retries menu reads but settles updates if their item no longer exists", async () => {
    const { session, get, queue, actions, send } = setupMenu();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const saved = { id: "nav", name: "main", locale: "en", items: [{ id: "a", label: "A" }] };
    get.mockResolvedValue(saved);
    await menu.write("updateItem", { id: "a", patch: { label: "Edited" } });
    const id = queue.submitAction.mock.calls[0][0];
    get.mockRejectedValueOnce(new Error("timeout"));
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    get.mockResolvedValue({ ...saved, items: [] });
    const { failed } = await actions.applyResult(id);
    expect(failed?.retryable).toBe(false);
    expect(send).not.toHaveBeenCalled();
    const { itemsVersion } = await menu.read<Data>("read");
    expect(itemsVersion).toEqual(expect.any(String));
    await menu.write("replaceItems", {
      items: [{ type: "custom", label: "B", url: "/b" }],
      expectedItemsVersion: itemsVersion,
    });
  });
  it("holds a full replacement while link edits are submitting or pending on the branch", async () => {
    const { session, get, queue, actions } = setupMenu();
    const ref = { kind: "Menu", id: "main", locale: "en" } as const;
    const menu = await session(ref, "editing");
    const other = await session(ref, "other");
    const saved = { id: "nav", name: "main", label: "Menu", locale: "en", items: [] };
    get.mockResolvedValue(saved);
    const { itemsVersion } = await menu.read<Data>("read");
    const item = { type: "custom", label: "New", url: "/new" };
    const args = { items: [item], expectedItemsVersion: itemsVersion };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    queue.submitAction.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const adding = menu.write("addItem", { item });
    await entered.promise;
    try {
      await expect(menu.write("replaceItems", args)).rejects.toThrow("pending menu item");
    } finally {
      release.resolve();
      await adding;
    }
    expect((await menu.read<Data>("read")).itemsVersion).toBeUndefined();
    await expect(menu.write("replaceItems", args)).rejects.toThrow("pending menu item");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    await other.write("replaceItems", args);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await menu.write("rename", { label: "Navigation" });
    await menu.write("replaceItems", args);
    await expect(
      menu.write("reorder", { items: [{ id: "home", parentId: null, sortOrder: 0 }] }),
    ).rejects.toThrow("replacement menu item IDs");
    expect(queue.submitAction).toHaveBeenCalledTimes(4);
  });
  it("requires the saved destination version even for an empty menu", async () => {
    const { session, queue, get } = setupMenu();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const saved = { name: "main", locale: "en", id: "m1", items: [] };
    const items = [{ type: "custom", label: "Home", url: "/" }];
    get.mockResolvedValue(saved);
    const { itemsVersion } = await menu.read<Data>("read");
    expect(itemsVersion).toMatch(/^[a-f0-9]{64}$/);
    await expect(menu.write("replaceItems", { items })).rejects.toThrow("itemsVersion");
    for (const current of [
      { ...saved, id: "new-menu" },
      { ...saved, items: [{ id: "i", type: "custom", label: "New", customUrl: "/new" }] },
    ]) {
      get.mockResolvedValue(current);
      await expect(
        menu.write("replaceItems", { items, expectedItemsVersion: itemsVersion }),
      ).rejects.toThrow("itemsVersion");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("refuses to replace a destination menu whose links changed during review", async () => {
    const { session, queue, get, tool, actions } = setupMenu();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const row = {
      id: "a",
      parentId: null,
      sortOrder: 0,
      label: "A",
      type: "custom",
      customUrl: "/a",
    };
    const other = { ...row, id: "b", label: "B", sortOrder: 1 };
    const saved = { name: "main", locale: "en", id: "m1", items: [row, other] };
    for (const items of [
      [row],
      [row, other, { ...row, id: "c" }],
      [{ ...row, customUrl: "/edited" }, other],
      [row, { ...other, parentId: row.id }],
      [row, { ...other, sortOrder: 3 }],
    ]) {
      get.mockResolvedValue(saved);
      const { itemsVersion } = await menu.read<Data>("read");
      await menu.write("replaceItems", {
        items: [{ type: "custom", label: "Home", url: "/" }],
        expectedItemsVersion: itemsVersion,
      });
      get.mockResolvedValue({ ...saved, items });
      const fresh = await menu.read<Data>("read");
      expect(fresh.itemsVersion).not.toEqual(itemsVersion);
      expect(fresh.items).toHaveLength(items.length);
      const [id] = queue.submitAction.mock.calls.at(-1)!;
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.message).toContain("destination menu items changed");
    }
    expect(tool).not.toHaveBeenCalled();
  });
  it("can populate a new empty menu once the saved menu ID is known", async () => {
    const { session, queue, get, send, tool, actions } = setupMenu();
    const layout = await session({ kind: "Layout" });
    const input = { name: "main", label: "Menu", locale: "en" };
    const id = await layout.write("createMenu", { input });
    const menu = layout.child("Menu", id, "en");
    await menu.write("replaceItems", { items: [{ type: "custom", label: "Home", url: "/" }] });
    const created = { ...input, id: "m1" };
    send.mockResolvedValueOnce(created);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue({ ...created, items: [] });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(tool).toHaveBeenCalledWith(
      "menu_set_items",
      expect.objectContaining({ name: "main" }),
      true,
    );
  });
  it("waits for assigned item IDs after a whole-menu replacement", async () => {
    const { session, queue, get } = setupMenu();
    get.mockResolvedValue({ name: "main", label: "Menu", locale: "en", id: "m1", items: [] });
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    await menu.write("replaceItems", {
      items: [{ type: "custom", label: "Home", url: "/" }],
      expectedItemsVersion: (await menu.read<Data>("read")).itemsVersion,
    });
    expect(queue.submitAction.mock.calls[0][1].awaitDecision).toBe(true);
    await expect(menu.read("read")).rejects.toThrow("replacement menu item IDs");
  });
  it("suspends the agent for a transfer step and caps revision history", async () => {
    const { session, queue, tool } = setup();
    await (await session({ kind: "Export", id: "ex1" })).write("advance");
    expect(queue.submitAction.mock.calls[0][1].awaitDecision).toBe(true);
    await expect((await session(article)).read("revisions", { limit: 51 })).rejects.toThrow("50");
    expect(tool).not.toHaveBeenCalled();
  });
  it("does not mask current fields or reference targets behind a stale edit", async () => {
    const { session, queue, get } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const entry = posts.child("Entry", story.id);
    let revision = "1";
    get.mockImplementation(async (path) => {
      if (path.startsWith("schema/")) return { item: model };
      const changed = revision === "2";
      const data = { title: changed ? "Newer" : "News" };
      if (path.endsWith("/compare")) return { live: null, draft: data, hasChanges: true };
      if (path.endsWith("/trash")) return { items: [] };
      const children = changed ? [{ collection: "posts", id: "fresh" }] : [];
      const item = { ...story, data, references: { related: { children } } };
      if (path === "content/posts") return { items: [item] };
      return { item, _rev: revision };
    });
    await entry.write("update", {
      revision,
      changes: {
        fields: { title: "Proposed" },
        references: { related: { expected: [], replacement: ["old"] } },
      },
    });
    expect(await entry.read("references")).toMatchObject({ related: { ids: ["old"] } });
    revision = "2";
    expect(await entry.read("read")).toMatchObject({ title: "Newer", revision });
    expect(await entry.read("compare")).toMatchObject({ draft: { title: "Newer" }, revision });
    expect(await posts.read("listEntries")).toMatchObject([{ title: "Newer" }]);
    expect(await entry.read("references", { field: "related" })).toMatchObject({
      related: { ids: ["fresh"] },
    });
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toContain(
      requirements(origin, [["reference-target", "posts", "fresh"]])[0],
    );
  });
  it("rejects a stale edit at decision time", async () => {
    const { session, actions, queue, get, send } = setup();
    await (
      await session(collectionEntry)
    ).write("update", { revision: "1", changes: { slug: "new" } });
    get.mockResolvedValueOnce({ item: story, _rev: "2" });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow("changed");
    expect(send).not.toHaveBeenCalled();
  });
  it("discards rejected drafts and prevents unresolved dependent writes", async () => {
    const { session, actions, queue, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createDraft", { input: { fields: { title: "Draft" } } });
    const e = posts.child("Entry", id);
    const { revision } = await e.read<{ revision: string }>("read");
    await e.write("publish", { revision });
    const [creation, publish] = queue.submitAction.mock.calls.map(([actionId]) => actionId);
    expect((await actions.reject(creation)).rejected).toEqual([publish]);
    expect(await actions.apply(publish)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });
  it("checks every revision against the bound entry and collection", async () => {
    const { session, tool, queue } = setupRevisions();
    const entry = await session(article);
    const fields = { ...story.data, body: [{ _type: "block", _key: "one" }] };
    const good = {
      id: "r1",
      entryId: story.id,
      collection: story.type,
      data: {
        ...fields,
        _references: { linked: ["hidden"] },
        _referencesBaseline: { linked: [] },
        _slug: "old",
      },
    };
    for (const mismatch of [{ entryId: "other" }, { collection: "pages" }]) {
      tool.mockResolvedValueOnce({ items: [good, { ...good, ...mismatch }] });
      await expect(entry.read("revisions")).rejects.toThrow("different entry");
    }
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    tool.mockResolvedValueOnce({ items: [good] });
    const history = await entry.read<Data[]>("revisions");
    expect(history[0].fields).toEqual(fields);
    await (
      await session(collectionEntry)
    ).write("update", { revision: "1", changes: { fields: history[0].fields } });
  });
  it("keeps read and compare in sync when a new draft is edited before approval", async () => {
    const { session } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createDraft", {
      input: { fields: { title: "Before", text: "Retained" } },
    });
    const entry = posts.child("Entry", id);
    const { revision } = await entry.read<Data>("read");
    await entry.write("update", { revision, changes: { fields: { title: "After" } } });
    const edited = await entry.read<Data>("read");
    expect(edited.fields).toEqual({ title: "After", text: "Retained" });
    expect(await entry.read("compare")).toMatchObject({
      draft: edited.fields,
      hasChanges: true,
      published: null,
    });
  });
  it("defers a translation until EmDash has copied the stored fields and credits", async () => {
    const { session, actions, queue, get, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createTranslation", {
      entryId: story.id,
      input: { locale: "fr", fields: { title: "Nouvelle", slugShared: "ignored" } },
    });
    const translation = posts.child("Entry", id);
    for (const method of ["read", "compare", "references"])
      await expect(translation.read(method)).rejects.toThrow("save the translation");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    expect(await posts.read("listEntries")).toEqual([]);
    const saved = {
      ...story,
      id: "fr1",
      locale: "fr",
      data: { title: "Nouvelle", slugShared: "stored" },
    };
    send.mockResolvedValueOnce({ item: saved, _rev: "2" });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValueOnce({ item: saved, _rev: "2" });
    expect(await translation.read("read")).toMatchObject({ id: saved.id, fields: saved.data });
  });
  it.each(["publish", "restoreRevision"])(
    "withholds only references promoted by a pending %s",
    async (method) => {
      const { session, get, queue, actions } = setup();
      const snapshot = {
        id: "d1",
        entryId: "fr1",
        collection: "posts",
        data: { _references: { related: [] } },
      };
      get.mockImplementation(async (path) => {
        if (path === "revisions/d1") return { item: snapshot };
        if (path.endsWith("/compare")) return { live: { _references: { related: [] } } };
        if (path === "schema/collections/posts") return { item: { ...model, supports: [] } };
        const id = path.split("/")[2];
        return {
          item: {
            ...story,
            id,
            draftRevisionId: id === "fr1" ? "d1" : null,
            translationGroup: id === "en2" ? "g2" : "g1",
            references: { related: { children: [] }, untouched: { children: [] } },
          },
          _rev: "1",
        };
      });
      const posts = await session({ kind: "Collection", id: "posts" }, "editing");
      const french = posts.child("Entry", "fr1");
      const sibling = posts.child("Entry", story.id);
      const args = method === "publish" ? { revision: "1" } : { revisionId: "d1" };
      snapshot.entryId = "unrelated";
      await expect(french.write(method, args)).rejects.toThrow("revision");
      expect(queue.submitAction).not.toHaveBeenCalled();
      snapshot.entryId = "fr1";
      await french.write(method, args);
      for (const entry of [french, sibling]) {
        await expect(entry.read("references", { field: "related" })).rejects.toThrow(
          "read references() again",
        );
        await expect(entry.read("references")).rejects.toThrow("read references() again");
        expect(await entry.read("references", { field: "untouched" })).toHaveProperty("untouched");
      }
      for (const entry of [posts.child("Entry", "en2"), await session(collectionEntry, "other")])
        expect(await entry.read("references")).toHaveProperty("related");
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      expect(await sibling.read("references")).toHaveProperty("related");
    },
  );
  it("keeps a comparison readable after a purge while still requiring draft access", async () => {
    const { session, api, get, queue } = setup();
    const entry = await session(collectionEntry);
    get.mockImplementation(async (path) =>
      path.endsWith("/compare")
        ? { live: null, draft: story.data, hasChanges: true }
        : { item: story, _rev: "1" },
    );
    await entry.read("compare");
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(observed).toEqual(requirements(origin, [["comparison", "posts", story.id]]));
    get.mockImplementation(async (path) => {
      if (path.endsWith("/revisions/editors")) return { items: [] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    expect(await canRead(api, observed)).toEqual([true]);
    await expect(entry.read("compare")).rejects.toThrow();
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, observed)).toEqual([false]);
  });
  it("reads history in Trash by verified snapshot IDs without paging unrelated entries", async () => {
    const { session, get, queue } = setup();
    const entry = await session(collectionEntry);
    const snapshot = { id: "old", entryId: story.id, collection: "posts", data: story.data };
    let snapshots = [snapshot];
    get.mockImplementation(async (path) => {
      if (path.endsWith("/revisions")) return { items: snapshots };
      throw new ResponseTooLargeError();
    });
    expect(await entry.read("revisions", { limit: 1 })).toMatchObject([{ id: "old" }]);
    expect(get.mock.calls).toEqual([["content/posts/en1/revisions", { limit: 1 }]]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["history", "posts", story.id]]),
    );
    for (const mismatch of [{ entryId: "wrong" }, { collection: "other" }]) {
      snapshots = [snapshot, { ...snapshot, ...mismatch }];
      await expect(entry.read("revisions")).rejects.toThrow("different entry");
    }
    get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    await expect(entry.read("revisions")).rejects.toThrow();
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
  });
  it("checks draft permission for history in Trash and after permanent deletion", async () => {
    const { session, api, get, queue } = setup();
    const entry = await session(collectionEntry);
    get.mockImplementation(async (path) => {
      if (path.endsWith("/revisions"))
        return { items: [{ id: "old", entryId: story.id, collection: "posts", data: {} }] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    await entry.read("revisions");
    expect(get).not.toHaveBeenCalledWith("content/posts/en1");
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(observed).toEqual(requirements(origin, [["history", "posts", story.id]]));
    get.mockImplementation(async (path) => {
      if (path.endsWith("/revisions/editors")) return { items: [] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    expect(await canRead(api, observed)).toEqual([true]);
    expect(get).toHaveBeenLastCalledWith("content/posts/permission-check/revisions/editors");
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, observed)).toEqual([false]);
  });
  it("lists, verifies and restores revisions without MCP on a REST-only site", async () => {
    const { session, api, get, send, tool, actions, queue } = setup();
    const entry = await session(collectionEntry);
    const snapshot = {
      id: "old",
      entryId: story.id,
      collection: "posts",
      data: { title: "Previous" },
    };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/revisions")) return { items: [snapshot] };
      if (path === "revisions/old") return { item: snapshot };
      if (path === "schema/collections/posts") return { item: model };
      return { item: story, _rev: "1" };
    });
    expect(await entry.read("revisions", { limit: 1 })).toMatchObject([
      { id: "old", fields: { title: "Previous" } },
    ]);
    expect(get).toHaveBeenCalledWith("content/posts/en1/revisions", { limit: 1 });
    expect(await canRead(api, requirements(origin, [["history", "posts", story.id]]))).toEqual([
      true,
    ]);
    await entry.write("restoreRevision", { revisionId: "old" });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(tool).not.toHaveBeenCalled();
    expect(get.mock.calls.filter(([path]) => path === "revisions/old")).toHaveLength(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0].slice(0, 3)).toEqual(["POST", "revisions/old/restore", {}]);
  });
  it("fetches a selected snapshot directly without listing a full history", async () => {
    const { session, get, tool, queue, actions } = setupRevisions();
    const entry = await session(collectionEntry);
    const revision = { id: "old", entryId: story.id, collection: "posts", data: { title: "Old" } };
    tool.mockImplementation(async (name, args) => {
      if (name === "revision_list" && args.limit !== 1) throw new ResponseTooLargeError();
      return { items: [revision] };
    });
    await entry.read("revisions", { limit: 1 });
    for (const mismatch of [{ id: "wrong" }, { entryId: "wrong" }, { collection: "other" }]) {
      get
        .mockResolvedValueOnce({ item: story, _rev: "1" })
        .mockResolvedValueOnce({ item: { ...revision, ...mismatch } });
      await expect(entry.write("restoreRevision", { revisionId: "old" })).rejects.toThrow(
        "this entry",
      );
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockClear();
    await entry.write("restoreRevision", { revisionId: "old" });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(get.mock.calls.filter(([path]) => path === "revisions/old")).toHaveLength(2);
    expect(tool.mock.calls.map(([name]) => name)).toEqual(["revision_list", "revision_restore"]);
  });
  it("refuses missing or changed live link selections even when the restore revision still matches", async () => {
    const { session, get, tool, actions, queue } = setupRevisions();
    const entry = await session(collectionEntry);
    let live: Data | null = null;
    get.mockImplementation(async (path) => {
      if (path === "revisions/old") return { item: old };
      if (path.endsWith("/compare")) return { live };
      if (path.startsWith("schema/")) return { item: { ...model, supports: [] } };
      return { item: story, _rev: "1" };
    });
    const old = {
      id: "old",
      entryId: story.id,
      collection: "posts",
      data: { _references: { related: ["older"] } },
    };
    const restore = () => entry.write("restoreRevision", { revisionId: old.id });
    await expect(restore()).rejects.toThrow("all live links");
    live = { _references: { other: [] } };
    await expect(restore()).rejects.toThrow("all live links");
    expect(queue.submitAction).not.toHaveBeenCalled();
    live = { _references: { related: ["current"], other: [] } };
    await restore();
    live = { _references: { related: ["current", "added-by-sibling"] } };
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "live reference selection changed",
    );
    expect(tool).not.toHaveBeenCalled();
    await restore();
    live = { _references: { related: ["current", "added-by-sibling"], other: ["another"] } };
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(tool.mock.calls.at(-1)?.[0]).toBe("revision_restore");
  });
  it.each([false, true])(
    "requires a new decision if a link-free restore changes mode from revisions=%s",
    async (revisions) => {
      const { session, tool, queue, actions, get } = setupRevisions();
      const entry = await session(collectionEntry);
      let usesDrafts = revisions;
      get.mockImplementation(async (path) => {
        if (path === "revisions/old")
          return { item: { id: "old", entryId: story.id, collection: "posts", data: {} } };
        return path.startsWith("schema/")
          ? { item: { ...model, supports: usesDrafts ? ["revisions"] : [] } }
          : { item: story, _rev: "1" };
      });
      await entry.write("restoreRevision", { revisionId: "old" });
      const [id, description] = queue.submitAction.mock.calls[0];
      expect(JSON.stringify(description)).toContain(revisions ? "working draft" : "live entry");
      usesDrafts = !usesDrafts;
      await expect(actions.apply(id)).rejects.toThrow("restore mode changed");
      expect(tool).not.toHaveBeenCalled();
    },
  );
  it("shows the existing publication time and rechecks it before restoring a draft", async () => {
    const { session, tool, actions, queue, get } = setupRevisions();
    const entry = await session(collectionEntry);
    let scheduledAt = "2031-10-02T14:00:00Z";
    get.mockImplementation(async (path) => {
      if (path === "revisions/old")
        return { item: { id: "old", entryId: story.id, collection: "posts", data: {} } };
      return path.startsWith("schema/")
        ? { item: model }
        : { item: { ...story, status: "scheduled", scheduledAt }, _rev: "1" };
    });
    await entry.write("restoreRevision", { revisionId: "old" });
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(JSON.stringify(description)).toContain("without another approval");
    expect(JSON.stringify(description)).toContain(scheduledAt);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["draft", "posts", story.id]]),
    );
    scheduledAt = "2031-10-01T14:00:00Z";
    await expect(actions.apply(id)).rejects.toThrow("schedule changed");
    expect(tool).not.toHaveBeenCalled();
  });
  it("reports a restore conflict at the provider as a definite rejection", async () => {
    const { session, tool, actions, queue } = setupRevisions();
    const entry = await session(collectionEntry);
    const old = { id: "old", collection: "posts", entryId: story.id, data: {} };
    tool.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
    await entry.write("restoreRevision", { revisionId: old.id });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "Read the entry again",
    );
    expect(tool.mock.calls.at(-1)?.[0]).toBe("revision_restore");
  });
  it("rechecks the entry after looking up the restore target before dispatch", async () => {
    const { session, get, tool, actions, queue } = setupRevisions();
    const entry = await session(collectionEntry);
    let revision = "1";
    let visits = 0;
    get.mockImplementation(async (path) => {
      if (path === "revisions/old") {
        if (++visits === 2) revision = "2";
        return { item: { id: "old", entryId: story.id, collection: "posts", data: {} } };
      }
      return path.startsWith("schema/") ? { item: model } : { item: story, _rev: revision };
    });
    await entry.write("restoreRevision", { revisionId: "old" });
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(JSON.stringify(description)).toContain("simultaneous edit");
    await expect(actions.apply(id)).rejects.toThrow("entry changed before the restore");
    expect(tool).not.toHaveBeenCalled();
  });
  it("requires Collection for a restore and withholds the old revision in the editing branch", async () => {
    const { session, queue, actions, tool, get, send } = setupRevisions();
    const direct = await session(article);
    const args = { revisionId: "old" };
    expect(sessionTypes(source, "Entry")).not.toContain("restoreRevision(");
    expect(sessionTypes(source, "Collection")).toContain("restoreRevision(");
    await expect(direct.write("restoreRevision", args)).rejects.toThrow("through its collection");
    expect(get).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
    const entry = await session(collectionEntry, "editing");
    const other = await session(collectionEntry, "other");
    const { revision } = await entry.read<Data>("read");
    await entry.write("restoreRevision", args);
    for (const method of ["read", "compare"])
      await expect(entry.read(method)).rejects.toThrow("Wait for the revision restore");
    await expect(entry.write("publish", { revision })).rejects.toThrow(
      "Wait for the revision restore",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(await other.read("read")).toMatchObject({ title: "News", revision });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await entry.read("read")).toMatchObject({ title: "News", revision });
  });
  it("withholds discarded and restored reference fields only on the entry whose draft changes", async () => {
    const { session, get, queue, actions } = setup();
    const old = {
      collection: "posts",
      entryId: story.id,
      id: "old",
      data: { _references: { restored: [] } },
    };
    const draft = { ...old, id: "current", data: { _references: { discarded: [] } } };
    get.mockImplementation(async (path) => {
      if (path === "revisions/old") return { item: old };
      if (path === "revisions/current") return { item: draft };
      if (path === "schema/collections/posts") return { item: model };
      const id = path.split("/")[2];
      const empty = { children: [] };
      return {
        item: {
          ...story,
          id,
          draftRevisionId: id === story.id ? "current" : null,
          references: { discarded: empty, restored: empty, untouched: empty },
        },
        _rev: "1",
      };
    });
    const posts = await session({ kind: "Collection", id: "posts" }, "editing");
    const entry = posts.child("Entry", story.id);
    await entry.write("restoreRevision", { revisionId: old.id });
    for (const field of ["discarded", "restored"])
      await expect(entry.read("references", { field })).rejects.toThrow("read references() again");
    expect(await entry.read("references", { field: "untouched" })).toHaveProperty("untouched");
    expect(await posts.child("Entry", "fr1").read("references")).toHaveProperty("discarded");
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await entry.read("references")).toHaveProperty("discarded");
  });
  it.each([
    { taxonomies: { topics: [] } },
    { taxonomies: { category: ["news"] } },
    { references: { related: [] } },
    { references: { related: ["other"] } },
  ])("rejects shared selections on new and previously queued translations %j", async (lists) => {
    const { api, session, queue, send, tool } = setup();
    const ref: Ref = { kind: "Collection", id: "posts" };
    const posts = await session(ref);
    const args = { entryId: story.id, input: { fields: {}, locale: "de", ...lists } };
    await expect(posts.write("createTranslation", args)).rejects.toThrow("setTerms() or update()");
    await expect(
      sendChange(api, grant, {
        ref,
        method: "createTranslation",
        args,
        key: "old",
        auto: false,
        createdAt: "",
        epoch: "first",
      }),
    ).rejects.toThrow("setTerms() or update()");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
  });
  it("keeps existing terms and links readable while a translation is pending", async () => {
    const { session, get, queue } = setup();
    get.mockImplementation(async (path) => {
      if (path.endsWith("/translations"))
        return { translationGroup: "g1", translations: [story, { id: "fr1", status: "draft" }] };
      if (path.includes("/terms/")) return { terms: [{ id: "old" }], unresolved: [] };
      return {
        item: { ...story, id: path.split("/")[2], references: { related: { children: [] } } },
        _rev: "1",
      };
    });
    const posts = await session({ kind: "Collection", id: "posts" });
    await posts.write("createTranslation", {
      entryId: story.id,
      input: { locale: "de", fields: {} },
    });
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    for (const id of [story.id, "fr1"]) {
      const entry = posts.child("Entry", id);
      expect(await entry.read("terms", { taxonomy: "topics" })).toMatchObject({
        expectedTermIds: ["old"],
      });
      expect(await entry.read("references")).toHaveProperty("related");
    }
  });
  it.each([false, true])(
    "checks sibling references during edits with revisions=%s",
    async (revisions) => {
      const { session, get } = setup();
      get.mockImplementation(async (path) => {
        if (path.startsWith("schema/"))
          return { item: { ...model, supports: revisions ? ["revisions"] : [] } };
        if (path.endsWith("/translations")) return { translations: [story] };
        return {
          item: { ...story, id: path.split("/")[2], references: { related: { children: [] } } },
          _rev: "1",
        };
      });
      const posts = await session({ kind: "Collection", id: "posts" }, "editing");
      const sourceEntry = posts.child("Entry", story.id);
      await sourceEntry.write("update", {
        revision: "1",
        changes: { references: { related: { expected: [], replacement: ["new"] } } },
      });
      expect(await sourceEntry.read("references")).toMatchObject({ related: { ids: ["new"] } });
      const sibling = posts.child("Entry", "fr1");
      const selection = sibling.read("references", { field: "related" });
      if (revisions) expect(await selection).toMatchObject({ related: { ids: [] } });
      else await expect(selection).rejects.toThrow("read references() again");
    },
  );
  it("allows initial assignments on a new group without carrying them into a translation", async () => {
    const { session, actions, send, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const selections = { taxonomies: { topics: ["news"] }, references: { related: ["other"] } };
    const entryId = await posts.write("createDraft", { input: { fields: {}, ...selections } });
    await posts.write("createTranslation", { entryId, input: { fields: {}, locale: "fr" } });
    for (const [id] of queue.submitAction.mock.calls) await actions.apply(id);
    expect(send.mock.calls[0][2]).toMatchObject(selections);
    expect(send.mock.calls[1][2]).toEqual({
      locale: "fr",
      data: {},
      status: "draft",
      translationOf: story.id,
    });
  });
  it("previews fields but no SEO-only draft when schema access is denied", async () => {
    const { session, get, actions, queue } = setup();
    const entry = await session(collectionEntry);
    get.mockImplementation(async (path) => {
      if (path.startsWith("schema/")) throw new ProviderError(403, "INSUFFICIENT_SCOPE");
      if (path.endsWith("/compare")) return { live: null, draft: null, hasChanges: false };
      return { item: { ...story, translationGroup: null }, _rev: "1" };
    });
    await entry.write("update", { revision: "1", changes: { seo: { title: "Search" } } });
    expect(await entry.read("compare")).toMatchObject({ draft: null, hasChanges: false });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await entry.write("update", { revision: "1", changes: { fields: { title: "After" } } });
    expect(await entry.read("compare")).toMatchObject({
      draft: { title: "After" },
      hasChanges: true,
    });
  });
  it("resolves reference positions and refuses a provisional ID inside content", async () => {
    const { session, queue, actions, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const first = await posts.write("createDraft", { input: { fields: { title: "Draft" } } });
    const literal = "pending:" + crypto.randomUUID();
    // Text that only mentions a provisional ID is content like any other, as is a credit's label.
    const fields = { title: "See " + first, note: "revision: " + first };
    const input = {
      fields,
      references: { related: [first] },
      bylines: [{ bylineId: "author", roleLabel: first }],
    };
    const next = await posts.write("createDraft", { input });
    const [create, follow] = queue.submitAction.mock.calls;
    await actions.apply(create[0]);
    const preview = posts.child("Entry", next);
    expect(await preview.read("read")).toMatchObject({ fields });
    expect(await preview.read("references")).toMatchObject({ related: { ids: [story.id] } });
    await actions.apply(follow[0]);
    expect(send.mock.calls.at(-1)?.[2]).toMatchObject({
      data: fields,
      references: { related: [story.id] },
      bylines: input.bylines,
    });
    // Content is never rewritten, so a value that is exactly a provisional ID would be
    // saved as written and name something that does not exist.
    for (const content of [
      { fields: { hero: first } },
      { fields: { nested: { id: first, list: [{ referenceId: literal }] } } },
      { fields: { plain: ["revision:" + first] } },
      { fields: { title: "Next" }, seo: { image: first } },
    ])
      await expect(posts.write("createDraft", { input: content })).rejects.toThrow("saved ID");
    const saved = posts.child("Entry", story.id);
    await expect(
      saved.write("update", { revision: "1", changes: { fields: { hero: { id: literal } } } }),
    ).rejects.toThrow("saved ID");
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
    await expect(
      posts.write("createDraft", {
        input: { fields: { title: "Next" }, references: { related: [literal] } },
      }),
    ).rejects.toThrow("depends on");
  });
  it("refuses a queued change whose content holds a provisional ID when it is sent", async () => {
    const { api, send, tool } = setup();
    const id = "pending:" + crypto.randomUUID();
    // A change queued before content was checked at submission.
    const queued = (ref: Ref, method: string, args: Data): Change => ({
      ref,
      method,
      args,
      key: "old",
      createdAt: "",
      epoch: "first",
      auto: false,
    });
    for (const change of [
      queued({ kind: "Collection", id: "posts" }, "createDraft", {
        input: { fields: { hero: { id } } },
      }),
      queued(collectionEntry, "update", { revision: "1", changes: { fields: { hero: id } } }),
      queued({ kind: "Layout" }, "createSection", {
        input: { slug: "promo", title: "Promo", content: [{ image: id }] },
      }),
      queued({ kind: "Section", id: "promo" }, "update", { patch: { content: [{ image: id }] } }),
      queued({ kind: "WidgetArea", id: "sidebar" }, "addWidget", {
        widget: { type: "content", content: [{ image: id }] },
      }),
    ])
      await expect(sendChange(api, grant, change)).rejects.toThrow("saved ID");
    expect(send).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
  });
  it("resolves pending IDs and revisions in order", async () => {
    const { session, actions, queue, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createDraft", { input: { fields: { title: "Draft" } } });
    const e = posts.child("Entry", id);
    const { revision } = await e.read<{ revision: string }>("read");
    await e.write("publish", { revision });
    send.mockResolvedValueOnce({ item: story, _rev: "1" });
    for (const [actionId] of queue.submitAction.mock.calls) await actions.apply(actionId);
    expect(send.mock.calls.at(-1)?.slice(0, 3)).toEqual([
      "POST",
      "content/posts/en1/publish",
      expect.objectContaining({ _rev: "1" }),
    ]);
  });
  it("requires review for live reference restores and whole-list replacements", () => {
    const collection: Ref = { kind: "Collection", id: "posts" };
    const input = { locale: "de" };
    expect(verdict(collection, "createTranslation", { input }, false)).toBe(true);
    expect(verdict(article, "restoreRevision", {}, false)).toBe(false);
    expect(allowedKinds({ ...grant, ref: article }).map((k) => k.tag)).not.toContain(
      "emdash-entry-restorerevision",
    );
    const section: Ref = { kind: "Section", id: "about" };
    expect(verdict(section, "update", { patch: { label: "About" } }, false)).toBe(true);
    expect(verdict(section, "update", { patch: { content: [] } }, false)).toBe(false);
  });
  it("refuses old pinned entry actions at dispatch even when the revision matches", async () => {
    const { api, send, tool } = setup();
    for (const method of ["publish", "unpublish", "schedule", "discardDraft", "update"]) {
      const action = {
        ref: article,
        method,
        args: { revision: "1", changes: { slug: "old" } },
        key: "old",
        epoch: "first",
        auto: false,
        createdAt: "",
      };
      await expect(sendChange(api, { ...grant, ref: article }, action)).rejects.toThrow(
        "through its collection",
      );
    }
    expect(send).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
  });
  it("rechecks grant and publication effects", async () => {
    const { api, get } = setup();
    await expect(
      checkEdit(api, article, "update", { changes: { fields: { slugShared: "x" } } }),
    ).rejects.toThrow("through its collection");
    get.mockResolvedValueOnce({ item: { ...story, status: "scheduled" }, _rev: "1" });
    await expect(
      checkEdit(api, collectionEntry, "update", { changes: { fields: { title: "live" } } }),
    ).rejects.toThrow("allowLiveChanges");
    expect(verdict(article, "publish", {}, false)).toBe(false);
    expect(verdict({ kind: "PluginTools" }, "call", {}, false)).toBe(false);
    expect(verdict({ kind: "Users" }, "update", { patch: { role: "admin" } }, false)).toBe(false);
  });
  it("does not reuse a queued write after reconnect", async () => {
    const { session, actions, epoch, queue, send } = setup();
    await (await session({ ...article, single: false })).write("trash");
    epoch.mockResolvedValue("second");
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow("replaced");
    expect(send).not.toHaveBeenCalled();
  });
  it("does not issue calls to an unselected tool", async () => {
    const { api, tool } = setup();
    const change: Change = {
      ref: { kind: "PluginTools" },
      method: "call",
      args: { name: "other__call", input: {} },
      key: "pending:a",
      epoch: "first",
      auto: false,
      createdAt: "",
    };
    await expect(
      sendChange(api, { ...grant, tools: { news__update: "abc" } }, change),
    ).rejects.toThrow("not selected");
    expect(tool).not.toHaveBeenCalled();
  });
});

const scopes = (name: string) =>
  requestedScopes([resources.find((x) => x.kind === name)!.resource.id]);
describe("MCP and REST adapters", () => {
  it("requests only the OAuth permissions for the selected resource", () => {
    expect(scopes("MediaFolder")).toEqual(["media:read", "media:write"]);
    expect(scopes("Menu")).toEqual(["content:read"]);
    expect(scopes("Site")).toEqual(expect.arrayContaining(["menus:manage", "taxonomies:manage"]));
    expect(scopes("Layout")).toEqual(["content:read", "content:write", "menus:manage"]);
    expect(scopes("Entry")).not.toContain("admin");
    expect(requestedScopes([])).toEqual([]);
  });
  it.each([
    ["retryCollectionDeletion", 409, "WORK_LEASE_ACTIVE", false],
    ["retryCollectionDeletion", 409, "WORK_CHANGED", false],
    ["retryCollectionDeletion", 404, "NOT_FOUND", false],
    ["retryCollectionDeletion", 500, "WORK_LEASE_ACTIVE", true],
    ["retryCollectionDeletion", 409, "OTHER", true],
    ["retryMediaWork", 409, "WORK_LEASE_ACTIVE", true],
  ] as const)(
    "classifies %s refusal %i %s only for definite deletion failures",
    async (method, status, code, unknown) => {
      const { session, queue, send, actions } = setup();
      const maintenance = await session({ kind: "Maintenance" });
      await maintenance.write(
        method,
        method === "retryMediaWork"
          ? { collectionId: "col", contentId: "item" }
          : { collectionId: "col" },
      );
      send.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown) expect(failed?.message).toContain("Read the job state again");
    },
  );
  it("requires a decision before dropping the live search index", async () => {
    const { session, queue, send, actions } = setup();
    for (const kind of ["Maintenance", "Administration"] as const)
      expect(allowedKinds({ ...grant, ref: { kind } }).map((k) => k.tag)).not.toContain(
        "emdash-maintenance-rebuildsearch",
      );
    const maintenance = await session({ kind: "Maintenance" });
    for (const collection of ["", "  "])
      await expect(maintenance.write("rebuildSearch", { collection })).rejects.toThrow(
        "collection slug",
      );
    expect(queue.submitAction).not.toHaveBeenCalled();
    await maintenance.write("rebuildSearch", { collection: "posts" });
    const [id, approval] = queue.submitAction.mock.calls[0];
    expect(approval.autoApprovable).toBe(false);
    expect(JSON.stringify(approval)).toContain("drops the live search index");
    expect(JSON.stringify(approval)).toContain("public search");
    expect(send).not.toHaveBeenCalled();
    await actions.apply(id);
    expect(send.mock.calls[0].slice(0, 3)).toEqual([
      "POST",
      "search/rebuild",
      { collection: "posts" },
    ]);
  });
  it.each([
    [400, "SEARCH_NOT_ENABLED", "search configuration"],
    [400, "NO_SEARCHABLE_FIELDS", "search configuration"],
    [503, "SEARCH_UNAVAILABLE", "unavailable"],
    [500, "SEARCH_NOT_ENABLED", null],
    [500, "REBUILD_ERROR", null],
    [400, "VALIDATION_ERROR", "collection slug"],
    [500, "VALIDATION_ERROR", null],
  ] as const)(
    "distinguishes search preflight refusals from rebuild failures (%i %s)",
    async (status, code, reason) => {
      const { session, queue, send, actions } = setup();
      const maintenance = await session({ kind: "Maintenance" });
      await maintenance.write("rebuildSearch", { collection: "posts" });
      send.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed).toBeDefined();
      expect(!!failed?.outcomeUnknown).toBe(reason === null);
      if (reason) expect(failed?.message).toContain(reason);
    },
  );
  it("always reviews the collection deletion risk of media maintenance", async () => {
    const { session, queue, send, actions } = setup();
    const maintenance = await session({ kind: "Maintenance" });
    for (const kind of ["Maintenance", "Administration"] as const)
      expect(allowedKinds({ ...grant, ref: { kind } }).map((k) => k.tag)).not.toContain(
        "emdash-maintenance-advancemediaindex",
      );
    await maintenance.write("advanceMediaIndex");
    const [id, approval] = queue.submitAction.mock.calls[0];
    expect(approval.autoApprovable).toBe(false);
    expect(approval.awaitDecision).toBe(true);
    expect(JSON.stringify(approval)).toContain("pending collection deletions");
    expect(JSON.stringify(approval)).toContain("permanently drop");
    expect(send).not.toHaveBeenCalled();
    await actions.apply(id);
    expect(send.mock.calls[0].slice(0, 2)).toEqual(["POST", "admin/media-usage/progress"]);
  });
  it("keeps site-wide asset usage behind Maintenance's admin scope", async () => {
    const { session, get, queue, api } = setup();
    for (const kind of ["MediaLibrary", "Site"] as const) {
      expect(scopes(kind)).not.toContain("admin");
      expect(sessionTypes(source, kind)).not.toContain("usage(id:");
    }
    expect(scopes("Maintenance")).toEqual(["admin"]);
    expect(sessionTypes(source, "Maintenance")).toContain("usage(id:");
    get.mockResolvedValueOnce({
      coverage: { status: "complete" },
      siteSettings: [{ setting: "logo" }],
      items: [{ contentId: story.id, collection: story.type, locale: "en", sources: [] }],
    });
    const maintenance = await session({ kind: "Maintenance" });
    expect(await maintenance.read("usage", { id: "a1" })).toMatchObject({
      coverage: "complete",
      settings: ["logo"],
      entries: [{ id: story.id }],
    });
    expect(get).toHaveBeenCalledWith("media/a1/usage", { cursor: undefined, limit: 40 });
    const restricted = requirements(origin, [["restricted-Maintenance"]]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      expect.arrayContaining(restricted),
    );
    expect(await canRead(api, restricted)).toEqual([false]);
  });
  it.each(["updateDomain", "deleteDomain"])(
    "records no private observation when %s has no saved rule",
    async (method) => {
      const { session, get, queue } = setup();
      get.mockResolvedValue({ domains: [] });
      const users = await session({ kind: "Users" });
      await expect(
        users.write(method, {
          domain: "typo.example.org",
          ...(method === "updateDomain" && { patch: { enabled: false } }),
        }),
      ).rejects.toThrow("Select a saved signup rule");
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
      expect(queue.submitAction).not.toHaveBeenCalled();
    },
  );
  it("does not submit a private signup snapshot without consent", async () => {
    const { session, get, queue } = setup();
    get.mockResolvedValue({
      domains: [{ domain: "example.org", createdAt: "2026-02-01", enabled: true, defaultRole: 40 }],
    });
    queue.authorizeObservation.mockRejectedValueOnce(new Error("review denied"));
    const users = await session({ kind: "Users" });
    await expect(users.write("deleteDomain", { domain: "example.org" })).rejects.toThrow(
      "review denied",
    );
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("settles a signup policy change when administrator access is lost before dispatch", async () => {
    const { session, actions, queue, send, get } = setup();
    get
      .mockResolvedValueOnce({
        domains: [
          { domain: "example.org", createdAt: "2026-01-01", enabled: true, defaultRole: 40 },
        ],
      })
      .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    const users = await session({ kind: "Users" });
    await users.write("deleteDomain", { domain: "example.org" });
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(failed?.message).toContain("administrator access");
    expect(send).not.toHaveBeenCalled();
  });
  it("patches allowed signup domains after approval", async () => {
    const { session, actions, queue, send, get } = setup();
    get.mockResolvedValue({
      domains: [
        { domain: "news.example.com", createdAt: "2026-02-01", enabled: true, defaultRole: 40 },
      ],
    });
    await (
      await session({ kind: "Users" })
    ).write("updateDomain", {
      domain: "news.example.com",
      patch: { enabled: false, defaultRole: "author" },
    });
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(description.autoApprovable).toBe(false);
    await actions.apply(id);
    expect(send).toHaveBeenCalledWith("PATCH", "admin/allowed-domains/news.example.com", {
      enabled: false,
      defaultRole: 30,
    });
  });
  it.each(["Export", "Import"] as const)(
    "reports a local %s receipt without observing private data",
    async (kind) => {
      const { session, actions, queue, tool, send, get } = setup();
      const transfers = await session({ kind: "Transfers" });
      const id =
        kind === "Export"
          ? await transfers.write("startExport", {})
          : await transfers.write("createImport", { manifest: new Uint8Array([1]) });
      const transfer = transfers.child(kind, id);
      expect(await transfer.read("status")).toEqual({
        id,
        state: "pending",
        stage: null,
        progress: null,
      });
      expect(queue.authorizeObservation).toHaveBeenCalledWith(
        expect.objectContaining({
          subresources: [],
          containsRestrictedData: false,
        }),
      );
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      await expect(transfer.read("status")).rejects.toThrow("no longer pending");
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
      expect(tool).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each([
    [503, "STORAGE_NOT_CONFIGURED", "destination storage"],
    [500, "STORAGE_NOT_CONFIGURED", null],
    [503, "TRANSFER_STORAGE_ERROR", null],
    [409, "TRANSFER_TARGET_NOT_EMPTY", "empty destination"],
    [400, "TRANSFER_MANIFEST_INVALID", "manifest.json"],
    [422, "TRANSFER_MANIFEST_INVALID", "manifest.json"],
    [422, "TRANSFER_UNSUPPORTED_FORMAT", "format"],
    [422, "TRANSFER_UNSUPPORTED_FEATURE", "features"],
    [413, "TRANSFER_LIMIT_EXCEEDED", "size limit"],
    [403, "INSUFFICIENT_SCOPE", "transfer:analyze"],
    [500, "TRANSFER_TARGET_NOT_EMPTY", null],
    [409, "CONFLICT", null],
    [500, "TRANSFER_STORAGE_ERROR", null],
    [0, "interrupted", null],
  ] as const)(
    "classifies import creation %i %s without replaying the manifest",
    async (http, code, reason) => {
      const { session, actions, queue, send, store } = setup();
      const transfers = await session({ kind: "Transfers" });
      const bytes = new Uint8Array([1]);
      const id = await transfers.write("createImport", { manifest: bytes });
      send.mockRejectedValueOnce(http ? new ProviderError(http, code) : new Error(code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed).toBeDefined();
      expect(!!failed?.outcomeUnknown).toBe(reason === null);
      expect(failed?.retryable).toBe(false);
      if (reason) expect(failed?.message).toContain(reason);
      expect(send).toHaveBeenCalledExactlyOnceWith("POST", "admin/transfer/imports", bytes);
      expect(store.get("allocation:totalBytes")).toBe(0);
      await expect(transfers.child("Import", id).read("status")).rejects.toThrow(
        "no longer pending",
      );
    },
  );
  it.each([
    ["advance", 500, "INSUFFICIENT_SCOPE", true],
    ["advance", 403, "OTHER", true],
    ["execute", 503, "STORAGE_NOT_CONFIGURED", false],
    ["advance", 503, "STORAGE_NOT_CONFIGURED", false],
    ["advance", 503, "TRANSFER_STORAGE_ERROR", true],
    ["advance", 500, "STORAGE_NOT_CONFIGURED", true],
    ["execute", 409, "TRANSFER_PACKAGE_DIGEST_MISMATCH", false],
    ["execute", 409, "TRANSFER_PLAN_DIGEST_MISMATCH", false],
    ["execute", 500, "TRANSFER_PLAN_DIGEST_MISMATCH", true],
    ["execute", 409, "CONFLICT", true],
    ["execute", 409, "TRANSFER_PLAN_BLOCKED", false],
    ["execute", 409, "TRANSFER_INVALID_STATE", false],
    ["execute", 404, "TRANSFER_OPERATION_NOT_FOUND", false],
    ["execute", 500, "TRANSFER_INVALID_STATE", true],
    ["execute", 409, "TRANSFER_OPERATION_NOT_FOUND", true],
    ["advance", 409, "TRANSFER_PLAN_DIGEST_MISMATCH", true],
  ] as const)(
    "reports import %s %i %s according to its dispatch outcome",
    async (method, status, code, unknown) => {
      const { session, actions, queue, send, get } = setup();
      const job = await session({ kind: "Import", id: "staged" });
      const digests = stagedDigests;
      if (method === "advance")
        get.mockResolvedValue({ operation: { id: "staged", state: "running", ...digests } });
      await job.write(method, digests);
      send.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown)
        expect(failed?.message).toContain(
          code === "STORAGE_NOT_CONFIGURED" ? "destination storage" : "plan()",
        );
    },
  );
  it.each([
    ["Import", "advance", "site_import_resume", "transfer:execute"],
    ["Import", "analyze", "site_import_analyze", "transfer:analyze"],
    ["Import", "execute", "site_import_start", "transfer:execute"],
    ["Export", "advance", "site_export_status", "transfer:export"],
    ["Transfers", "startExport", "site_export_start", "transfer:export"],
  ] as const)(
    "explains refused %s.%s access on REST and MCP",
    async (kind, method, name, scope) => {
      for (const mcp of [false, true]) {
        const { session, actions, queue, send, get, api, tool } = setup();
        const job = await session(kind === "Transfers" ? { kind } : { kind, id: "staged" });
        if (mcp) api.tools = async () => [{ name }];
        if (method === "advance" || method === "analyze")
          get.mockResolvedValue({
            operation: {
              id: "staged",
              state: method === "analyze" ? "uploading" : "running",
              ...stagedDigests,
            },
          });
        const dispatch = mcp ? tool : send;
        dispatch.mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
        await job.write(method, kind === "Import" && method !== "analyze" ? stagedDigests : {});
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
        expect(failed?.message).toContain(scope);
        if (method === "advance") expect(failed?.message).toContain("connection that started");
        expect(failed?.outcomeUnknown).toBeFalsy();
        expect(failed?.retryable).toBe(false);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(mcp ? send : tool).not.toHaveBeenCalled();
      }
    },
  );
  it("settles a role refusal on the status read before import advancement", async () => {
    const { session, actions, queue, api, tool, send } = setup();
    api.tools = async () => [{ name: "site_import_status" }, { name: "site_import_resume" }];
    const job = await session({ kind: "Import", id: "staged" });
    tool.mockResolvedValue({ operation: { id: "staged", state: "running", ...stagedDigests } });
    await job.write("advance", stagedDigests);
    const id = queue.submitAction.mock.calls[0][0];
    tool
      .mockRejectedValueOnce(new ProviderError(503, "INSUFFICIENT_PERMISSIONS"))
      .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_PERMISSIONS"));
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    const { failed } = await actions.applyResult(id);
    expect(failed?.message).toContain("administrator");
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(tool.mock.calls.every(([name]) => name === "site_import_status")).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects invalid upload paths before capture and settles malformed legacy uploads", async () => {
    const { session, actions, queue, get, send, store } = setup();
    const job = await session({ kind: "Import", id: "staged" });
    const valid = "index/000000.ndjson";
    const bytes = new Uint8Array([1, 2]);
    for (const path of [
      valid + "/",
      "",
      "/" + valid,
      "index/../a",
      "media/abc",
      valid + "?",
      "records//000000.ndjson",
    ]) {
      await expect(job.write("uploadFile", { path, bytes })).rejects.toThrow(
        "Invalid import file path",
      );
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(store.has("allocation:totalBytes")).toBe(false);
    await job.write("uploadFile", { path: valid, bytes });
    for (const [key, value] of store) {
      const text = JSON.stringify(value);
      if (text.includes(valid)) store.set(key, JSON.parse(text.replaceAll(valid, valid + "/")));
    }
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(failed?.message).toContain("Invalid import file path");
    expect(store.get("allocation:totalBytes")).toBe(0);
    expect(get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    ["media/" + "a".repeat(64), 413, "TRANSFER_LIMIT_EXCEEDED", false],
    ["media/" + "b".repeat(64), 500, "TRANSFER_LIMIT_EXCEEDED", true],
    ["media/" + "c".repeat(64), 413, "HTTP_ERROR", true],
    ["index/000000.ndjson", 413, "TRANSFER_LIMIT_EXCEEDED", true],
  ] as const)(
    "settles only a confirmed destination limit for %s %s %s",
    async (path, status, code, unknown) => {
      const { session, actions, queue, get, send, store } = setup();
      const job = await session({ kind: "Import", id: "staged" });
      await job.write("uploadFile", { path, bytes: new Uint8Array([1, 2]) });
      get
        .mockResolvedValueOnce({ items: [] })
        .mockResolvedValueOnce({ operation: { id: "staged", state: "uploading" } });
      send.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown) expect(failed?.message).toContain("stage a smaller package");
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it("keeps the file when status is unavailable and refuses it once analysis has started", async () => {
    const { session, actions, queue, get, send, store } = setup();
    const job = await session({ kind: "Import", id: "staged" });
    await job.write("uploadFile", { path: "index/000000.ndjson", bytes: new Uint8Array([1]) });
    const id = queue.submitAction.mock.calls[0][0];
    for (const operation of [{ id: "staged" }, { id: "other", state: "planned" }]) {
      get.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ operation });
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      expect(store.get("allocation:totalBytes")).toBe(1);
    }
    get.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({
      operation: { id: "staged", state: "analyzing" },
    });
    const { failed } = await actions.applyResult(id);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(failed?.message).toContain("no longer uploading");
    expect(send).not.toHaveBeenCalled();
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it("releases queued bytes only on a confirmed missing import before upload", async () => {
    const { session, actions, queue, get, send, store } = setup();
    const job = await session({ kind: "Import", id: "gone" });
    await job.write("uploadFile", {
      path: "records/entry/000000.ndjson",
      bytes: new Uint8Array([1, 2]),
    });
    const id = queue.submitAction.mock.calls[0][0];
    for (const [status, code] of [
      [404, "HTTP_ERROR"],
      [500, "TRANSFER_OPERATION_NOT_FOUND"],
    ] as const) {
      get.mockRejectedValueOnce(new ProviderError(status, code));
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      expect(store.get("allocation:totalBytes")).toBe(2);
    }
    get.mockRejectedValueOnce(new ProviderError(404, "TRANSFER_OPERATION_NOT_FOUND"));
    const { failed } = await actions.applyResult(id);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(failed?.message).toContain("Select an existing import");
    expect(store.get("allocation:totalBytes")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    [404, "TRANSFER_OPERATION_NOT_FOUND"],
    [409, "TRANSFER_INVALID_STATE"],
  ] as const)("does not infer an upload refusal from a late %s %s", async (status, code) => {
    const { session, actions, queue, get, send, store } = setup();
    const job = await session({ kind: "Import", id: "gone" });
    await job.write("uploadFile", {
      path: "records/entry/000000.ndjson",
      bytes: new Uint8Array([1]),
    });
    get
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ operation: { id: "gone", state: "uploading" } });
    send.mockRejectedValueOnce(new ProviderError(status, code));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it("retains import bytes across an outage and releases them on a preflight refusal", async () => {
    const { session, actions, queue, get, send, store } = setup();
    const job = await session({ kind: "Import", id: "staged" });
    await job.write("uploadFile", {
      path: "records/entry/000000.ndjson",
      bytes: new Uint8Array([1, 2]),
    });
    const id = queue.submitAction.mock.calls[0][0];
    get
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    expect(store.get("allocation:totalBytes")).toBe(2);
    expect((await actions.applyResult(id)).failed?.retryable).toBe(false);
    expect(store.get("allocation:totalBytes")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
  it("settles an upload after a confirmed scope loss, retaining the bytes on RPC failure", async () => {
    const { session, actions, queue, api, send, get, store } = setup();
    const job = await session({ kind: "Import", id: "job" });
    await job.write("uploadFile", {
      path: "records/entry/000000.ndjson",
      bytes: new Uint8Array([1, 2]),
    });
    const id = queue.submitAction.mock.calls[0][0];
    const account = {
      epoch: vi
        .fn()
        // The identity check succeeds on both attempts. Only the scoped
        // permission check inside the journal handler fails.
        .mockResolvedValueOnce("first")
        .mockRejectedValueOnce(new Error("temporary credential failure"))
        .mockResolvedValueOnce("first")
        .mockResolvedValue({
          denied: "Reconnect with transfer:analyze to submit changes to this resource.",
        }),
      getConnection: vi.fn(),
      transferScopes: async () => [],
      hasPluginScope: async () => false,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    };
    const real = new EmDashApi(origin, account, "user:one");
    api.epoch = real.epoch.bind(real);
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    expect(store.get("allocation:totalBytes")).toBe(2);
    const { failed } = await actions.applyResult(id);
    expect(account.epoch).toHaveBeenCalledWith("user:one", "transfer:analyze");
    expect(failed?.retryable).toBe(false);
    expect(failed?.message).toContain("transfer:analyze");
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(store.get("allocation:totalBytes")).toBe(0);
    expect(get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it.each([
    ["Export", "advance", "transfer:export", "exports/job/advance"],
    ["Import", "advance", "transfer:execute", "imports/job/advance"],
    ["Import", "analyze", "transfer:analyze", "imports/job/analyze"],
    ["Import", "execute", "transfer:execute", "imports/job/execute"],
    ["Transfers", "startExport", "transfer:export", "exports"],
  ] as const)(
    "routes a scoped %s.%s around an oversized tool catalog",
    async (kind, method, scope, path) => {
      const { session, actions, queue, api, get, send, tool } = setup();
      api.transferScopes = async () => [scope];
      api.tools = vi.fn().mockRejectedValue(new Error("catalog exceeds 2 MiB"));
      const job = await session(kind === "Transfers" ? { kind } : { kind, id: "job" });
      const operation = {
        id: "job",
        state: method === "analyze" ? "uploading" : "running",
        ...stagedDigests,
      };
      get.mockImplementation(async (url) =>
        url.endsWith("/plan") ? stagedResponse : { operation },
      );
      send.mockResolvedValue({ operation });
      await job.write(method, kind === "Import" && method !== "analyze" ? stagedDigests : {});
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0].slice(0, 2)).toEqual(["POST", "admin/transfer/" + path]);
      expect(api.tools).not.toHaveBeenCalled();
      expect(tool).not.toHaveBeenCalled();
    },
  );
  it("keeps a one-time execution grant on MCP when only analysis is scoped", async () => {
    const { session, actions, queue, api, get, send, tool } = setup();
    api.transferScopes = async () => ["transfer:analyze"];
    const operation = { id: "job", state: "running", ...stagedDigests };
    get.mockResolvedValue({ operation });
    const job = await session({ kind: "Import", id: "job" });
    await job.write("advance", stagedDigests);
    const id = queue.submitAction.mock.calls[0][0];
    api.tools = vi
      .fn<Source["tools"]>()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue([{ name: "site_import_resume" }]);
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    expect(tool).not.toHaveBeenCalled();
    tool.mockResolvedValue({ operation });
    await actions.apply(id);
    expect(get).toHaveBeenCalledWith("admin/transfer/imports/job");
    expect(tool).toHaveBeenCalledExactlyOnceWith(
      "site_import_resume",
      { operationId: "job" },
      true,
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("retries transfer discovery without sending an approved export step over REST", async () => {
    const { session, actions, queue, api, send, tool } = setup();
    const job = await session({ kind: "Export", id: "job" });
    await job.write("advance");
    const id = queue.submitAction.mock.calls[0][0];
    api.tools = vi
      .fn<Source["tools"]>()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue([{ name: "site_export_status" }]);
    const { failed } = await actions.applyResult(id);
    expect(failed?.retryable).toBe(true);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(tool).not.toHaveBeenCalled();
    tool.mockResolvedValue({ operation: { id: "job", state: "running" } });
    await actions.apply(id);
    expect(tool).toHaveBeenCalledExactlyOnceWith(
      "site_export_status",
      { operationId: "job", advance: true },
      true,
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["FORBIDDEN", "INSUFFICIENT_PERMISSIONS"])(
    "reports a transfer role refusal (%s) independently of the token scopes",
    async (code) => {
      const { session, actions, queue, send } = setup();
      const job = await session({ kind: "Import", id: "staged" });
      await job.write("cancel");
      send.mockRejectedValueOnce(new ProviderError(403, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.message).toContain("administrator");
      expect(failed?.outcomeUnknown).toBeFalsy();
    },
  );
  it.each([
    { planDigest: "new-plan" },
    { packageDigest: "new-package" },
    { state: "running" },
    { state: "cancelled" },
    { stage: "reserve" },
  ])("shows the live import when an approval no longer matches %o", async (patch) => {
    const { api, session, actions, queue, tool } = setup();
    api.tools = async () => [{ name: "site_import_start" }, { name: "site_import_status" }];
    const job = await session({ kind: "Import", id: "staged" });
    const digests = stagedDigests;
    const saved = { id: "staged", state: "planned", ...digests };
    tool
      .mockRejectedValueOnce(
        new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
          approvalId: "one",
          expiresAt: "2099-12-25T00:00:00Z",
        }),
      )
      .mockRejectedValueOnce(new ProviderError(503, "OTHER"))
      .mockResolvedValueOnce({ operation: saved })
      .mockResolvedValue({ operation: { ...saved, ...patch } });
    await job.write("execute", digests);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    await expect(job.read("status")).rejects.toThrow();
    expect(await job.read("status")).toMatchObject({ state: "awaitingReview", id: "staged" });
    expect(await job.read("status")).toMatchObject({ ...saved, ...patch });
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].containsRestrictedData).toBe(true);
    await expect(job.write("resumeAfterReview")).rejects.toThrow("No review");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    expect(tool.mock.calls.map(([name]) => name)).toEqual([
      "site_import_start",
      "site_import_status",
      "site_import_status",
      "site_import_status",
    ]);
  });
  it.each(["matching", "scopeless", "changed", "unavailable"] as const)(
    "fences the %s import status read against a reconnect",
    async (scenario) => {
      const { api, session, actions, queue, tool, epoch, store } = setup();
      api.tools = async () => [{ name: "site_import_start" }, { name: "site_import_status" }];
      const job = await session({ kind: "Import", id: "staged" });
      const digests = stagedDigests;
      const expiresAt = "2001-01-01T00:00:00Z";
      const approval = { approvalId: "one", expiresAt };
      tool.mockRejectedValueOnce(new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", approval));
      await job.write("execute", digests);
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      let reconnect = true;
      tool.mockImplementation(async (name) => {
        if (name === "site_import_start") return { operation: { id: "staged", state: "running" } };
        if (reconnect) epoch.mockResolvedValue("second");
        if (scenario === "scopeless") throw new ProviderError(403, "INSUFFICIENT_SCOPE");
        if (scenario === "unavailable") throw new ProviderError(403, "FORBIDDEN");
        return {
          operation: {
            id: "staged",
            state: scenario === "changed" ? "running" : "planned",
            ...digests,
          },
        };
      });
      const error = scenario === "unavailable" ? "FORBIDDEN" : "account changed";
      await expect(job.read("status")).rejects.toThrow(error);
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
      expect(store.has("review:Import:staged")).toBe(true);
      epoch.mockResolvedValue("first");
      await expect(job.write("resumeAfterReview")).rejects.toThrow(error);
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      expect(store.has("review:Import:staged")).toBe(true);
      if (scenario === "unavailable" || scenario === "changed") return;
      reconnect = false;
      epoch.mockResolvedValue("first");
      expect(await job.read("status")).toMatchObject({ state: "awaitingReview", expiresAt });
      await job.write("resumeAfterReview");
      await actions.apply(queue.submitAction.mock.calls[1][0]);
      expect(tool).toHaveBeenLastCalledWith(
        "site_import_start",
        { ...digests, operationId: "staged", approvalId: "one" },
        true,
      );
      expect(store.has("review:Import:staged")).toBe(false);
    },
  );
  it("refuses to stage an import resume after reanalysis without a status read", async () => {
    const { api, session, actions, queue, tool, get } = setup();
    api.tools = async () => [{ name: "site_import_start" }];
    const job = await session({ kind: "Import", id: "staged" });
    tool.mockRejectedValueOnce(
      new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
        approvalId: "one",
        expiresAt: "2099-12-25T00:00:00Z",
      }),
    );
    await job.write("execute", stagedDigests);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue({
      operation: { id: "staged", state: "planned", packageDigest: "package", planDigest: "new" },
    });
    await expect(job.write("resumeAfterReview")).rejects.toThrow("plan()");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it.each([
    [403, "TRANSFER_APPROVAL_INVALID", false],
    [500, "TRANSFER_APPROVAL_INVALID", true],
    [403, "OTHER", true],
  ] as const)(
    "classifies import approval errors %i %s without discarding the request",
    async (status, code, unknown) => {
      const { api, session, actions, queue, tool, get } = setup();
      const digests = stagedDigests;
      get.mockImplementation(async (path) =>
        path.endsWith("/plan")
          ? stagedResponse
          : { operation: { id: "staged", state: "planned", ...digests } },
      );
      api.tools = async () => [{ name: "site_import_start" }];
      const job = await session({ kind: "Import", id: "staged" });
      tool
        .mockRejectedValueOnce(
          new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
            approvalId: "decision",
            expiresAt: "tomorrow",
          }),
        )
        .mockRejectedValueOnce(new ProviderError(status, code))
        .mockResolvedValue({ operation: { id: "staged", state: "running" } });
      await job.write("execute", digests);
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      await job.write("resumeAfterReview");
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[1][0]);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (unknown) return;
      expect(failed?.message).toContain("Check the decision in EmDash");
      expect(await job.read("status")).toMatchObject({ state: "awaitingReview" });
      await job.write("resumeAfterReview");
      await actions.apply(queue.submitAction.mock.calls[2][0]);
      expect(tool).toHaveBeenLastCalledWith(
        "site_import_start",
        { ...digests, operationId: "staged", approvalId: "decision" },
        true,
      );
    },
  );
  it("retires a stale EmDash import review on a confirmed digest refusal", async () => {
    const { api, session, actions, queue, tool, get } = setup();
    get.mockImplementation(async (path) =>
      path.endsWith("/plan")
        ? stagedResponse
        : {
            operation: { id: "staged", state: "planned", ...stagedDigests },
          },
    );
    api.tools = async () => [{ name: "site_import_start" }];
    const job = await session({ kind: "Import", id: "staged" });
    tool.mockRejectedValueOnce(
      new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
        approvalId: "old",
        expiresAt: "tomorrow",
      }),
    );
    await job.write("execute", stagedDigests);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    await job.write("resumeAfterReview");
    tool.mockRejectedValueOnce(new ProviderError(409, "TRANSFER_PLAN_DIGEST_MISMATCH"));
    await expect(actions.apply(queue.submitAction.mock.calls[1][0])).rejects.toThrow("plan()");
    await expect(job.write("resumeAfterReview")).rejects.toThrow("No review");
  });
  it("does not overwrite author choices changed during approval", async () => {
    const { session, actions, queue, get, send } = setup();
    const job = await session({ kind: "Import", id: "staged" });
    const operation = { id: "staged", state: "planned", planDigest: "original-plan" };
    get.mockResolvedValue({ operation });
    const choices = { principalMappings: { author: "user" } };
    await expect(job.write("analyze", { choices })).rejects.toThrow("digest");
    await expect(job.write("analyze", { planDigest: "earlier", choices })).rejects.toThrow(
      "reconcile",
    );
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    await job.write("analyze", { planDigest: "original-plan", choices });
    expect(JSON.stringify(queue.submitAction.mock.calls[0][1])).toContain("original-plan");
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(false);
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    operation.planDigest = "revised-plan";
    const result = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(result.failed?.message).toContain("reconcile");
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["packageDigest", "planDigest"])(
    "pins the reviewed %s, even when execute reserved a different plan",
    async (key) => {
      const { session, actions, queue, get, send, epoch } = setup();
      const digests = stagedDigests;
      const reserved = { ...digests, [key]: "new-digest" };
      const ref = { kind: "Import" as const, id: "staged" };
      const operation = { id: ref.id, state: "planned", stage: "reserve", ...reserved };
      send.mockResolvedValue({ operation });
      get.mockImplementation(async (path) =>
        path.endsWith("/plan") ? stagedResponse : { operation },
      );
      const job = await session(ref);
      await job.write("execute", digests);
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      job.close();
      const resumed = await session(ref);
      await expect(resumed.write("advance")).rejects.toThrow("fresh approval");
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      await resumed.write("advance", reserved);
      const [id, proposal] = queue.submitAction.mock.calls[1];
      expect(JSON.stringify(proposal)).toContain("new-digest");
      expect(proposal.autoApprovable).toBe(false);
      await actions.apply(id);
      expect(send).toHaveBeenLastCalledWith(
        "POST",
        "admin/transfer/imports/staged/advance",
        {},
        undefined,
      );
      await resumed.write("advance");
      get.mockResolvedValueOnce({ operation: { ...operation, planDigest: "changed-again" } });
      const refused = await actions.applyResult(queue.submitAction.mock.calls[2][0]);
      expect(refused.failed?.message).toContain("fresh approval");
      expect(send).toHaveBeenCalledTimes(2);
      epoch.mockResolvedValue("replacement");
      await expect(resumed.write("advance")).rejects.toThrow("No reviewed plan");
      resumed.close();
    },
  );
  it("keeps the approved import digests after one-time MCP consent", async () => {
    const { session, actions, queue, api, tool } = setup();
    const digests = stagedDigests;
    const operation = { id: "staged", state: "planned", stage: "plan", ...digests };
    api.tools = async () =>
      ["site_import_status", "site_import_start", "site_import_resume"].map((name) => ({ name }));
    tool
      .mockRejectedValueOnce(
        new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
          approvalId: "one",
          expiresAt: "tomorrow",
        }),
      )
      .mockResolvedValue({ operation });
    const job = await session({ kind: "Import", id: "staged" });
    await job.write("execute", digests);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    await job.write("resumeAfterReview");
    expect(JSON.stringify(queue.submitAction.mock.calls[1][1])).toContain(stagedDigests.planDigest);
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    await expect(job.write("advance")).rejects.toThrow("not active");
    operation.stage = "reserve";
    await job.write("advance");
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(tool).toHaveBeenLastCalledWith("site_import_resume", { operationId: "staged" }, true);
    await expect(job.write("resumeAfterReview")).rejects.toThrow("No review");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
  });
  it("checks the full plan using EmDash v1 ordering before revealing any fields", async () => {
    const { session, queue, get } = setup();
    const job = await session({ kind: "Import", id: "staged" });
    // Expected hashes here and in the Worker fixture use EmDash 1.7.1's canonical JSON.
    const planDigest = "sha256:34ec2eee1ccbe86df83f0e3d2768f1090324c4c1c729b18afc2d700a2a81f0ef";
    const plan = {
      principals: [{ id: "2" }, { id: "10" }],
      target: { siteId: "example" },
      decisions: { principalMappings: { "2": null, "10": "user" } },
      transformations: [{ code: "é", count: 2, ok: true }],
    };
    for (const patch of [
      { target: { siteId: "other" } },
      { decisions: { principalMappings: { "2": "user", "10": null } } },
      { principals: plan.principals.toReversed() },
    ]) {
      get.mockResolvedValueOnce({ planDigest, plan: { ...plan, ...patch } });
      await expect(job.read("plan")).rejects.toThrow("Reread plan()");
      get.mockResolvedValueOnce({ planDigest, plan: { ...plan, ...patch } });
      await expect(job.read("canonicalPlan")).rejects.toThrow("Reread plan()");
    }
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({ planDigest, plan });
    expect(await job.read("plan")).toMatchObject({ planDigest, choices: plan.decisions });
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
  });
  it.each(["execute", "resumeAfterReview"] as const)(
    "checks an oversized plan even when %s is submitted without plan()",
    async (method) => {
      const { api, session, get, send, tool, store, queue, actions } = setup();
      const job = await session({ kind: "Import", id: "staged" });
      const plan = { packageDigest: "package", padding: "x".repeat(8 * 1024 * 1024) };
      const planDigest = "sha256:" + (await sha256Hex(JSON.stringify(plan)));
      const params = { planDigest, packageDigest: plan.packageDigest };
      get.mockImplementation(async (path) =>
        path.endsWith("/plan")
          ? { plan, planDigest }
          : { operation: { id: "staged", state: "planned", ...params } },
      );
      if (method === "resumeAfterReview") {
        api.tools = async () => [{ name: "site_import_start" }];
        store.set("review:Import:staged", {
          epoch: "first",
          state: "awaitingReview",
          params: { ...params, approvalId: "old", operationId: "staged" },
        });
      }
      await job.write(method, method === "execute" ? params : {});
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.message).toContain("8 MiB");
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(send).not.toHaveBeenCalled();
      expect(tool).not.toHaveBeenCalled();
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
    },
  );
  it.each([
    [409, "TRANSFER_INVALID_STATE"],
    [404, "TRANSFER_OPERATION_NOT_FOUND"],
  ] as const)(
    "settles an unavailable execution plan (%i %s) after retryable reads",
    async (http, code) => {
      const { session, actions, get, queue, send } = setup();
      const job = await session({ kind: "Import", id: "staged" });
      await job.write("execute", stagedDigests);
      const id = queue.submitAction.mock.calls[0][0];
      get
        .mockRejectedValueOnce(new Error("network"))
        .mockRejectedValueOnce(new ProviderError(503, code))
        .mockRejectedValueOnce(new ProviderError(http, code));
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.message).toContain("Check status()");
      expect(failed?.message).toContain("fresh decision");
      expect(send).not.toHaveBeenCalled();
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
    },
  );
  it.each([
    [409, "TRANSFER_INVALID_STATE", "retire"],
    [404, "TRANSFER_OPERATION_NOT_FOUND", "retire"],
    [409, "TRANSFER_INVALID_STATE", "replaced"],
    [409, "TRANSFER_LEASE_ACTIVE", "keep"],
    [403, "INSUFFICIENT_SCOPE", "keep"],
    [500, "TRANSFER_INVALID_STATE", "unknown"],
    [409, "TRANSFER_OPERATION_NOT_FOUND", "unknown"],
  ] as const)(
    "handles start refusal %i %s after verifying the plan (%s)",
    async (http, code, decision) => {
      const { api, session, get, queue, actions, tool, store } = setup();
      api.tools = async () => [{ name: "site_import_start" }];
      const job = await session({ kind: "Import", id: "staged" });
      const review = {
        epoch: "first",
        state: "awaitingReview",
        params: {
          operationId: "staged",
          approvalId: "original",
          ...stagedDigests,
        },
      };
      const key = "review:Import:staged";
      store.set(key, review);
      get.mockResolvedValueOnce({
        operation: { id: "staged", state: "planned", ...stagedDigests },
      });
      await job.write("resumeAfterReview");
      const replacement = { ...review, params: { ...review.params, approvalId: "newer" } };
      tool.mockImplementationOnce(async () => {
        if (decision === "replaced") store.set(key, replacement);
        throw new ProviderError(http, code);
      });
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(get).toHaveBeenLastCalledWith("admin/transfer/imports/staged/plan");
      expect(tool).toHaveBeenCalledExactlyOnceWith("site_import_start", review.params, true);
      expect(failed).toBeDefined();
      expect(!!failed?.outcomeUnknown).toBe(decision === "unknown");
      if (decision === "retire") {
        expect(failed?.retryable).toBe(false);
        expect(failed?.message).toContain("Check status()");
        expect(store.has(key)).toBe(false);
      } else expect(store.get(key)).toEqual(decision === "replaced" ? replacement : review);
    },
  );
  it("retires an expired one-time request when the plan disappears before resume", async () => {
    const { api, session, get, queue, actions, tool, store } = setup();
    api.tools = async () => [{ name: "site_import_start" }];
    const job = await session({ kind: "Import", id: "staged" });
    tool.mockRejectedValueOnce(
      new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
        approvalId: "one",
        expiresAt: "tomorrow",
      }),
    );
    await job.write("execute", stagedDigests);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValueOnce({ operation: { id: "staged", state: "planned", ...stagedDigests } });
    await job.write("resumeAfterReview");
    get.mockRejectedValueOnce(new ProviderError(409, "TRANSFER_INVALID_STATE"));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[1][0]);
    expect(failed?.retryable).toBe(false);
    expect(tool).toHaveBeenCalledTimes(1);
    expect(store.has("review:Import:staged")).toBe(false);
  });
  it("checks a caller-supplied plan locally for a one-time grant without plan read access", async () => {
    const { api, session, get, queue, actions, tool } = setup();
    const job = await session({ kind: "Import", id: "staged" });
    get.mockRejectedValue(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    api.tools = async () => [{ name: "site_import_start" }];
    tool
      .mockRejectedValueOnce(
        new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
          approvalId: "one",
          expiresAt: "tomorrow",
        }),
      )
      .mockResolvedValue({ operation: { id: "staged", state: "planned", stage: "reserve" } });
    await job.write("execute", stagedDigests);
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "canonical plan bytes",
    );
    expect(tool).not.toHaveBeenCalled();
    await expect(
      job.write("execute", { ...stagedDigests, canonicalPlan: new Uint8Array([1]) }),
    ).rejects.toThrow("do not match");
    await expect(
      job.write("execute", {
        ...stagedDigests,
        canonicalPlan: new Uint8Array(8 * 1024 * 1024 + 1),
      }),
    ).rejects.toThrow("8 MiB");
    const reader = setup();
    const sourceJob = await reader.session({ kind: "Import", id: "staged" });
    const canonicalPlan = await sourceJob.read<Uint8Array>("canonicalPlan");
    expect(new TextDecoder().decode(canonicalPlan)).toBe(JSON.stringify(stagedPlan));
    expect(reader.queue.authorizeObservation.mock.calls[0][0]).toMatchObject({
      containsRestrictedData: true,
      subresources: requirements(origin, [["restricted-Import", "staged"]]),
    });
    await job.write("execute", { ...stagedDigests, canonicalPlan });
    expect(JSON.stringify(queue.submitAction.mock.calls[1][1])).not.toContain("canonicalPlan");
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    await job.write("resumeAfterReview");
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(tool.mock.calls).toEqual([
      ["site_import_start", { operationId: "staged", ...stagedDigests }, true],
      ["site_import_start", { operationId: "staged", ...stagedDigests, approvalId: "one" }, true],
    ]);
    await expect(job.read("canonicalPlan")).rejects.toThrow("INSUFFICIENT_SCOPE");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    sourceJob.close();
  });
  it("keeps bounded package and target settings in the private import plan", async () => {
    const { session, queue, get } = setup();
    const job = await session({ kind: "Import", id: "staged" });
    const settings = {
      title: { package: "Incoming title", target: "Current title", unrelated: 123 },
      tagline: { package: "", target: "a".repeat(4097) },
      unrelated: true,
    };
    get.mockResolvedValue({
      planDigest: "sha256:cc9deecaab563e81678cb898b93eee34985a119c296567a9256d4cfec88b86f9",
      plan: { settings, decisions: { siteTitle: "package" } },
    });
    const plan = await job.read<Data>("plan");
    expect(plan.settings).toEqual({
      title: { package: "Incoming title", target: "Current title" },
      tagline: { package: "", target: "a".repeat(4096) },
    });
    expect(queue.authorizeObservation.mock.calls[0][0]).toMatchObject({
      containsRestrictedData: true,
      subresources: requirements(origin, [["restricted-Import", "staged"]]),
    });
  });
  it("allows import choices only after a saved plan and before execution", async () => {
    const { session, queue, get, send, actions } = setup();
    const choices = { principalMappings: { author: "destination" }, siteTitle: "package" };
    const transfers = await session({ kind: "Transfers" });
    const key = await transfers.write("createImport", { manifest: new Uint8Array([1]) });
    const pending = transfers.child("Import", key);
    await expect(pending.write("analyze", { choices, planDigest: "before" })).rejects.toThrow(
      "without choices",
    );
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    const job = await session({ kind: "Import", id: "job" });
    const operation = { id: "job", state: "uploading", stage: "upload", planDigest: "before" };
    get.mockImplementation(async () => ({ operation }));
    for (const state of ["uploading", "analyzing", "running", "complete"]) {
      operation.state = state;
      await expect(job.write("analyze", { choices, planDigest: "before" })).rejects.toThrow(
        "without choices",
      );
    }
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    operation.state = "planned";
    operation.stage = "plan";
    await job.write("analyze", { choices, planDigest: "before" });
    operation.stage = "reserve";
    const refused = await actions.applyResult(queue.submitAction.mock.calls[1][0]);
    expect(refused.failed?.message).toContain("before execution");
    expect(send).not.toHaveBeenCalled();
    await expect(job.write("analyze", { choices, planDigest: "before" })).rejects.toThrow(
      "before execution",
    );
    operation.stage = "plan";
    await job.write("analyze", { choices, planDigest: "before" });
    send.mockResolvedValueOnce({ operation, planDigest: "updated" });
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(send).toHaveBeenCalledWith(
      "POST",
      "admin/transfer/imports/job/analyze",
      {
        decisions: choices,
      },
      undefined,
    );
    const planDigest = "sha256:430fbbc0d5e046631011754ce1b3d59de9a802acad16af6f2a623a0abc21a9da";
    get.mockResolvedValueOnce({ plan: { decisions: choices }, planDigest });
    expect(await job.read("plan")).toMatchObject({ choices, planDigest });
  });
  it.each([
    [409, "TRANSFER_LEASE_ACTIVE", false],
    [409, "TRANSFER_INVALID_STATE", false],
    [503, "STORAGE_NOT_CONFIGURED", false],
    [503, "TRANSFER_STORAGE_ERROR", true],
    [422, "TRANSFER_DECISIONS_INVALID", false],
    [500, "TRANSFER_DECISIONS_INVALID", true],
  ] as const)("classifies a refused analysis %i %s", async (http, code, unknown) => {
    const { session, queue, api, tool, actions } = setup();
    api.tools = async () => [{ name: "site_import_status" }, { name: "site_import_analyze" }];
    const job = await session({ kind: "Import", id: "staged" });
    tool.mockImplementation(async (name) => {
      if (name === "site_import_status")
        return { operation: { id: "staged", state: "planned", planDigest: "current" } };
      throw new ProviderError(http, code);
    });
    await job.write("analyze", { planDigest: "current", choices: { siteTitle: "target" } });
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed).toBeDefined();
    expect(!!failed?.outcomeUnknown).toBe(unknown);
  });
  it.each([
    ["Export", "advance", "running", "site_export_status"],
    ["Import", "analyze", "uploading", "site_import_analyze"],
    ["Import", "advance", "planned", "site_import_resume"],
    ["Import", "advance", "verifying", "site_import_resume"],
    ["Import", "analyze", "analyzing", "site_import_analyze"],
  ] as const)(
    "remembers the %s %s retry deadline in state %s across turns",
    async (kind, method, state, stepTool) => {
      const { session, actions, queue, epoch, api, tool } = setup();
      const statusTool = kind === "Export" ? "site_export_status" : "site_import_status";
      api.tools = async () => [...new Set([stepTool, statusTool])].map((name) => ({ name }));
      const ref = { kind, id: "job" };
      const digests = { packageDigest: "package", planDigest: "plan" };
      const operation = {
        id: ref.id,
        state,
        ...digests,
        ...(state === "planned" && { stage: "reserve" }),
      };
      const response = { operation, ...(kind === "Export" && { nextRequestInMs: 0 }) };
      tool.mockImplementation(async (_name, _args, write) =>
        write ? { operation, nextRequestInMs: 5000 } : response,
      );
      using now = vi.spyOn(Date, "now").mockReturnValue(100000);
      const first = await session(ref);
      await first.write(method, kind === "Import" && method === "advance" ? digests : {});
      first.close();
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      now.mockReturnValue(101000);
      const next = await session(ref);
      expect(await next.read("status")).toMatchObject({ nextRequestInMs: 4000 });
      tool.mockResolvedValueOnce({ ...response, nextRequestInMs: 7000 });
      expect(await next.read("status")).toMatchObject({ nextRequestInMs: 7000 });
      epoch.mockResolvedValue("second");
      expect(await next.read("status")).toMatchObject({
        nextRequestInMs: kind === "Export" ? 0 : null,
      });
      epoch.mockResolvedValue("first");
      now.mockReturnValue(105001);
      expect(await next.read("status")).toMatchObject({
        nextRequestInMs: kind === "Export" ? 0 : null,
      });
      next.close();
    },
  );
  it("drops a REST retry delay after progress or completion", async () => {
    const { session, actions, queue, send, get } = setup();
    const exp = await session({ kind: "Export", id: "job" });
    const operation = { id: "job", state: "running" };
    get.mockResolvedValue({ operation });
    for (const nextRequestInMs of [5000, 0, 5000]) {
      send.mockResolvedValueOnce({ operation, nextRequestInMs });
      await exp.write("advance");
      await actions.apply(queue.submitAction.mock.calls.at(-1)![0]);
      const result = await exp.read<Data>("status");
      if (nextRequestInMs) expect(result.nextRequestInMs).toBeGreaterThan(0);
      else expect(result.nextRequestInMs).toBeNull();
    }
    get.mockResolvedValueOnce({ operation: { ...operation, state: "complete" } });
    expect(await exp.read("status")).toMatchObject({ state: "complete", nextRequestInMs: null });
    exp.close();
  });
  it("keeps a transfer tied to the original approval and reads status without advancing", async () => {
    const { api, session, actions, queue, tool, send } = setup();
    api.tools = async () => [{ name: "site_export_start" }, { name: "site_export_status" }];
    tool
      .mockRejectedValueOnce(
        new ProviderError(403, "TRANSFER_APPROVAL_REQUIRED", {
          approvalId: "review1",
          expiresAt: "tomorrow",
        }),
      )
      .mockResolvedValue({ operation: { id: "xp1", state: "running" } });
    const t = await session({ kind: "Transfers" });
    const id = await t.write("startExport", { options: { comments: false } });
    const exp = t.child("Export", id);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(await exp.read("status")).toEqual({
      id,
      state: "awaitingReview",
      adminUrl: base + "/settings/transfer",
      expiresAt: "tomorrow",
    });
    expect(queue.authorizeObservation.mock.calls[0][0]).toMatchObject({
      containsRestrictedData: true,
      subresources: requirements(origin, [["restricted-Export"]]),
    });
    await exp.write("resumeAfterReview");
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(tool).toHaveBeenNthCalledWith(
      2,
      "site_export_start",
      { approvalId: "review1", comments: false },
      true,
    );
    expect(await exp.read("status")).toMatchObject({ id: "xp1", state: "running" });
    expect(queue.authorizeObservation.mock.calls[1][0]).toMatchObject({
      containsRestrictedData: true,
      subresources: requirements(origin, [["restricted-Export", "xp1"]]),
    });
    expect(tool).toHaveBeenLastCalledWith(
      "site_export_status",
      { operationId: "xp1", advance: false },
      false,
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("does not replay an ambiguous MCP write over REST", async () => {
    const { api, session, actions, queue, tool, send } = setup();
    api.tools = async () => [{ name: "content_update" }];
    tool.mockRejectedValueOnce(new Error("connection interrupted"));
    await (
      await session(collectionEntry)
    ).write("update", {
      revision: "1",
      changes: { fields: { title: "pending: rewrites" } },
    });
    const id = queue.submitAction.mock.calls[0][0];
    await expect(actions.apply(id)).rejects.toThrow("interrupted");
    await expect(actions.apply(id)).rejects.toThrow("interrupted");
    expect(tool).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
  it("requires a collection for term reads and checks the entry ID before reading", async () => {
    const { api, get } = setup();
    await expect(lookup(api, grant, article, "terms", { taxonomy: "topic" })).rejects.toThrow(
      "Collection binding",
    );
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({
      translationGroup: "g1",
      translations: [{ ...story, id: "other", slug: story.id }],
    });
    await expect(
      lookup(api, grant, { ...article, single: false }, "terms", { taxonomy: "topic" }),
    ).rejects.toThrow("different resource");
    expect(get).toHaveBeenCalledTimes(1);
  });
  it.each([
    [10, { alt: "" }],
    [10, { caption: "New caption" }],
    [10, { ensureUniqueFilename: true }],
    [300 * 1024, { alt: "Portrait" }],
    [1024 * 1024 + 1, { caption: "Updated" }],
  ] as const)("stores a fresh asset for %i bytes with %j", async (size, options) => {
    const { session, actions, api, queue, tool, send } = setup();
    api.tools = async () => [{ name: "media_upload" }];
    const library = await session({ kind: "MediaLibrary" });
    const file = {
      filename: "a.jpg",
      contentType: "image/jpeg",
      size,
      bytes: new Uint8Array(size),
    };
    await library.write("upload", { file, options });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(tool).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith("POST", "media", expect.any(FormData));
    const data = send.mock.calls[0][2] as FormData;
    expect(data.get("deduplicate")).toBe("false");
    for (const [key, value] of Object.entries(options)) expect(data.get(key)).toBe(String(value));
  });
  it.each(["success", "denied", "ambiguous"])(
    "uses a single multipart request for a small upload when MCP is advertised (%s)",
    async (outcome) => {
      const { session, actions, api, queue, tool, send, store } = setup();
      api.tools = async () => [{ name: "media_upload" }];
      const library = await session({ kind: "MediaLibrary" });
      const file = {
        filename: "a.jpg",
        contentType: "image/jpeg",
        size: 1,
        bytes: new Uint8Array(1),
      };
      await library.write("upload", { file });
      if (outcome === "success")
        send.mockResolvedValueOnce({ item: { id: "photo" }, deduplicated: true });
      if (outcome === "denied")
        send.mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
      if (outcome === "ambiguous")
        send.mockRejectedValueOnce(new ProviderError(503, "UPLOAD_ERROR"));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      if (outcome === "success") expect(failed).toBeUndefined();
      else {
        expect(failed?.retryable).toBe(false);
        expect(!!failed?.outcomeUnknown).toBe(outcome === "ambiguous");
        if (outcome === "denied") expect(failed?.message).toContain("media:write");
      }
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith("POST", "media", expect.any(FormData));
      const body = send.mock.calls[0][2] as FormData;
      expect(body.get("deduplicate")).toBeNull();
      expect(body.get("file")).toMatchObject({
        name: file.filename,
        size: file.size,
        type: file.contentType,
      });
      expect(tool).not.toHaveBeenCalled();
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it.each(["MediaLibrary", "MediaFolder"] as const)(
    "sends a large %s upload to its folder in one multipart write",
    async (kind) => {
      const { session, actions, api, queue, send } = setup();
      const ref: Ref = kind === "MediaFolder" ? { kind, id: "f1" } : { kind };
      const target = await session(ref);
      const size = 1024 * 1024 + 1;
      const file = {
        filename: "photo.jpg",
        contentType: "image/jpeg",
        size,
        bytes: new Uint8Array(size),
      };
      send.mockResolvedValueOnce({ item: { id: "a1", folderId: "f1", size } });
      await target.write("upload", {
        file,
        options: { folderId: kind === "MediaFolder" ? "other" : "f1" },
      });
      expect(send).not.toHaveBeenCalled();
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith("POST", "media", expect.any(FormData));
      const form = send.mock.calls[0][2] as FormData;
      expect(form.get("folderId")).toBe("f1");
      expect(form.get("deduplicate")).toBe("false");
      expect(form.get("file")).toMatchObject({ name: file.filename, size });
      expect(api.uploadTarget).not.toHaveBeenCalled();
    },
  );
  it.each([
    [403, "INSUFFICIENT_SCOPE", "media:write"],
    [403, "FORBIDDEN", "media:write"],
    [400, "INVALID_TYPE", "allowed upload types"],
    [400, "VALIDATION_ERROR", "may or may not have taken effect"],
    [503, "INVALID_TYPE", "may or may not have taken effect"],
    [400, "OTHER", "may or may not have taken effect"],
    [413, "PAYLOAD_TOO_LARGE", "Use a smaller file"],
    [413, "HTTP_ERROR", "may or may not have taken effect"],
    [503, "PAYLOAD_TOO_LARGE", "may or may not have taken effect"],
  ] as const)(
    "classifies multipart HTTP %i %s without replaying the file",
    async (status, code, message) => {
      const { session, queue, send, actions, store, api } = setup();
      const folder = await session({ kind: "MediaFolder", id: "f1" });
      const size = 1024 * 1024 + 1;
      await folder.write("upload", {
        file: {
          filename: "photo.jpg",
          contentType: "image/jpeg",
          bytes: new Uint8Array(size),
          size,
        },
      });
      send.mockRejectedValueOnce(new ProviderError(status, code));
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(message);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith("POST", "media", expect.any(FormData));
      expect(api.uploadTarget).not.toHaveBeenCalled();
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it.each([
    ["request", 403, "INSUFFICIENT_SCOPE", "media:write"],
    ["request", 403, "FORBIDDEN", "media:write"],
    ["request", 403, "OTHER", null],
    ["request", 503, "INSUFFICIENT_SCOPE", null],
    ["storage", 403, "INSUFFICIENT_SCOPE", null],
    ["confirm", 403, "INSUFFICIENT_SCOPE", null],
    ["request", 400, "VALIDATION_ERROR", "site's upload limit"],
    ["request", 400, "INVALID_TYPE", "allowed upload types"],
    ["request", 503, "VALIDATION_ERROR", null],
    ["request", 400, "OTHER", null],
    ["storage", 400, "VALIDATION_ERROR", null],
    ["confirm", 400, "VALIDATION_ERROR", null],
  ] as const)(
    "classifies signed upload %s %i %s only before allocation",
    async (phase, status, code, message) => {
      const { session, actions, queue, api, send, store } = setup();
      const bytes = new Uint8Array(1024 * 1024 + 1);
      await (
        await session({ kind: "MediaLibrary" })
      ).write("upload", {
        file: { filename: "a.jpg", contentType: "image/jpeg", bytes, size: bytes.length },
      });
      const error = new ProviderError(status, code);
      if (phase === "request") send.mockRejectedValueOnce(error);
      else {
        send.mockResolvedValueOnce({
          mediaId: "a1",
          uploadUrl: "https://storage.example.com/pending",
        });
        if (phase === "storage") vi.mocked(api.uploadTarget).mockRejectedValueOnce(error);
        else send.mockRejectedValueOnce(error);
      }
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(!!failed?.outcomeUnknown).toBe(!message);
      if (message) expect(failed?.message).toContain(message);
      expect(send).toHaveBeenCalledTimes(phase === "confirm" ? 2 : 1);
      expect(api.uploadTarget).toHaveBeenCalledTimes(phase === "request" ? 0 : 1);
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it.each([
    ["image/jpeg", 8 * 1024 * 1024 + 1],
    ["image/png", 10 * 1024 * 1024],
    ["image/webp", 16 * 1024 * 1024],
  ] as const)(
    "keeps a saved hash for %s beyond EmDash's 8 MiB streamed hash limit",
    async (contentType, size) => {
      const { session, queue, actions, send, api, get } = setup();
      const library = await session({ kind: "MediaLibrary" });
      const filename = "cover." + contentType.split("/")[1];
      const id = await library.write("upload", {
        file: { filename, contentType, bytes: new Uint8Array(size), size },
      });
      const item = {
        id: "saved",
        filename,
        size,
        mimeType: contentType,
        status: "ready",
        contentHash: "sha1:large",
        storageKey: "image",
      };
      send.mockResolvedValueOnce({ item });
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith("POST", "media", expect.any(FormData));
      const form = send.mock.calls[0][2] as FormData;
      expect(form.get("file")).toMatchObject({ name: filename, type: contentType, size });
      expect(form.get("deduplicate")).toBe("false");
      expect(api.uploadTarget).not.toHaveBeenCalled();
      get.mockResolvedValue({ item });
      expect(await library.child("Asset", id).read("read")).toMatchObject({
        replacementVersion: expect.any(String),
      });
    },
  );
  it.each([
    ["image/jpeg", 8 * 1024 * 1024],
    ["application/pdf", 8 * 1024 * 1024 + 1],
  ] as const)("keeps signed uploads for %s at %i bytes", async (contentType, size) => {
    const { session, actions, queue, send } = setup();
    const library = await session({ kind: "MediaLibrary" });
    await library.write("upload", {
      file: { filename: "photo", contentType, size, bytes: new Uint8Array(size) },
    });
    send
      .mockResolvedValueOnce({ mediaId: "saved", uploadUrl: "https://storage.example.com/pending" })
      .mockResolvedValueOnce({ item: { id: "saved", size } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenNthCalledWith(
      1,
      "POST",
      "media/upload-url",
      expect.objectContaining({ size, contentType }),
    );
  });
  it("confirms a large staged upload only after approval and releases the file", async () => {
    const { api, session, actions, queue, send, store } = setup();
    const bytes = new Uint8Array(1024 * 1024 + 1);
    const target = { mediaId: "a1", uploadUrl: "https://storage.example.com/pending" };
    send
      .mockResolvedValueOnce(target)
      .mockResolvedValueOnce({ item: { id: "a1", size: bytes.length } });
    await (
      await session({ kind: "MediaLibrary" })
    ).write("upload", {
      file: { filename: "a.jpg", contentType: "image/jpeg", bytes, size: bytes.length },
    });
    expect(api.uploadTarget).not.toHaveBeenCalled();
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenNthCalledWith(
      1,
      "POST",
      "media/upload-url",
      expect.objectContaining({ size: bytes.length, deduplicate: false }),
    );
    expect(api.uploadTarget).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith("POST", "media/a1/confirm", { size: bytes.length });
    expect(
      [...store.keys()].filter((k) => k.startsWith("blob:") || k.startsWith("allocation:")),
    ).toEqual(["allocation:totalBytes"]);
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it("sends no site credential to a signed upload target and refuses redirects", async () => {
    const account = {
      epoch: async () => "one",
      getConnection: vi.fn(),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    };
    const api = new EmDashApi(origin, account);
    const request = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 307,
          headers: { Location: "https://elsewhere.example.com/upload" },
        }),
    );
    vi.stubGlobal("fetch", request);
    try {
      await expect(
        api.uploadTarget(
          {
            method: "PUT",
            mediaId: "a",
            uploadUrl: "https://files.example.com/obj?sig=example",
            headers: {
              "Content-Type": "image/png",
              Authorization: "do not forward",
              Cookie: "do not forward",
            },
          },
          new Uint8Array(),
        ),
      ).rejects.toThrow("UPLOAD_FAILED");
      expect(account.getConnection).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(1);
      const options = request.mock.calls[0][1]!;
      expect(options.redirect).toBe("manual");
      expect([...new Headers(options.headers)]).toEqual([["content-type", "image/png"]]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("reports missing destination storage before a file upload without replaying bytes", async () => {
    const { session, actions, queue, get, send, store } = setup();
    get.mockResolvedValueOnce({ items: [] });
    get.mockResolvedValueOnce({ operation: { id: "im1", state: "uploading" } });
    const imp = await session({ kind: "Import", id: "im1" });
    await imp.write("uploadFile", {
      path: "records/entry/000000.ndjson",
      bytes: new Uint8Array([1]),
    });
    send.mockRejectedValueOnce(new ProviderError(503, "STORAGE_NOT_CONFIGURED"));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.message).toContain("Restore destination storage");
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it.each([true, false])(
    "lets the exact upload confirm a file after one missing page (verified=%s)",
    async (verified) => {
      const { session, actions, queue, get, send, store } = setup();
      get.mockResolvedValueOnce({
        items: [{ path: "records/entry/000001.ndjson" }],
        nextCursor: "later",
      });
      get.mockResolvedValueOnce({ operation: { id: "im1", state: "uploading" } });
      const imp = await session({ kind: "Import", id: "im1" });
      const bytes = new Uint8Array([1, 2, 3]);
      await imp.write("uploadFile", { path: "records/entry/000000.ndjson", bytes });
      if (verified)
        send.mockResolvedValueOnce({
          path: "records/entry/000000.ndjson",
          bytes: 3,
          alreadyVerified: true,
        });
      else send.mockRejectedValueOnce(new ProviderError(400, "TRANSFER_FILE_NOT_DECLARED"));
      const id = queue.submitAction.mock.calls[0][0];
      if (verified) await actions.apply(id);
      else await expect(actions.apply(id)).rejects.toThrow("refused this import file");
      expect(get.mock.calls).toEqual([
        ["admin/transfer/imports/im1/missing", { limit: 100 }],
        ["admin/transfer/imports/im1"],
      ]);
      expect(send).toHaveBeenCalledExactlyOnceWith(
        "PUT",
        "admin/transfer/imports/im1/files/records/entry/000000.ndjson",
        bytes,
      );
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it.each(["TRANSFER_FILE_SIZE_MISMATCH", "TRANSFER_FILE_DIGEST_MISMATCH"])(
    "warns about changed staged bytes after a late %s",
    async (code) => {
      const { session, actions, queue, get, send, store } = setup();
      get.mockResolvedValueOnce({
        items: [{ path: "records/entry/000001.ndjson" }],
        nextCursor: "later",
      });
      get.mockResolvedValueOnce({ operation: { id: "im1", state: "uploading" } });
      const imp = await session({ kind: "Import", id: "im1" });
      await imp.write("uploadFile", {
        path: "records/entry/000000.ndjson",
        bytes: new Uint8Array([1, 2, 3]),
      });
      send.mockRejectedValueOnce(new ProviderError(422, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBe(true);
      expect(failed?.message).toContain("The staged file may have changed");
      expect(failed?.message).toContain("reject the failed Workshop action, then resubmit");
      expect(failed?.message).toContain(
        "resubmit them for the same path even if missingFiles() omits it",
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it("checks each missing file and matches its digest before sending any bytes", async () => {
    const { session, actions, queue, get, send, store } = setup();
    get.mockResolvedValue({
      items: [{ path: "records/entry/000000.ndjson", bytes: 3, sha256: "incorrect" }],
    });
    const imp = await session({ kind: "Import", id: "im1" });
    await imp.write("uploadFile", {
      path: "records/entry/000000.ndjson",
      bytes: new Uint8Array([1, 2, 3]),
    });
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(failed?.message).toContain("SHA-256");
    expect(store.get("allocation:totalBytes")).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("domain behavior and observer coverage", () => {
  it("sanitizes invalid provider JSON before logging", () => {
    expect(() => parseJson("private response")).toThrow(/^EmDash returned invalid JSON\.$/);
  });
  it("rejects reserved entry fields before submission and dispatch while allowing nested block metadata", async () => {
    const { session, api, queue, send, tool } = setup();
    const forbidden = { fields: { _private: [] } };
    const collection: Ref = { kind: "Collection", id: "posts" };
    for (const [ref, method, args] of [
      [collectionEntry, "update", { revision: "1", changes: forbidden }],
      [collection, "createDraft", { input: forbidden }],
      [collection, "createTranslation", { entryId: "en1", input: forbidden }],
    ] as const) {
      await expect((await session(ref)).write(method, args)).rejects.toThrow("Reserved");
      await expect(
        sendChange(api, grant, {
          ref,
          method,
          args,
          key: "key",
          epoch: "first",
          auto: false,
          createdAt: "",
        }),
      ).rejects.toThrow("Reserved");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
    await (
      await session(collection)
    ).write("createDraft", { input: { fields: { body: [{ _key: "k", _type: "block" }] } } });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("reviews public term slug changes and rechecks a no-op just before applying it", async () => {
    const { session, get, queue, actions, send } = hierarchicalTerms();
    const term = { id: "term1", slug: "archive", locale: "en" };
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    const rename = (slug: string) => taxonomy.write("updateTerm", { id: term.id, patch: { slug } });
    get.mockImplementation(async (path) =>
      path.endsWith("/" + term.slug) ? { term } : { terms: [term] },
    );
    await rename("archive");
    const [id, same] = queue.submitAction.mock.calls[0];
    expect(same.autoApprovable).toBe(true);
    term.slug = "revised";
    await expect(actions.apply(id)).rejects.toThrow("manual review");
    expect(send).not.toHaveBeenCalled();
    await rename("archive");
    const [approved, change] = queue.submitAction.mock.calls[1];
    expect(change.autoApprovable).toBe(false);
    expect(JSON.stringify(change)).toContain("break links");
    await actions.apply(approved);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "taxonomies/topics/terms/revised",
      { slug: "archive" },
      { locale: "en" },
    );
    const pending = await taxonomy.write("createTerm", { input: { label: "Pending" } });
    await expect(
      taxonomy.write("updateTerm", { id: pending, patch: { slug: "new" } }),
    ).rejects.toThrow("Wait for the term to be saved");
  });
  it.each(["slug", "locale"])(
    "requires fresh approval if the term's %s changes before dispatch",
    async (key) => {
      const { session, actions, queue, get, send } = setup();
      const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
      const term = { id: "one", slug: "news", locale: "en" };
      get.mockImplementation(async (path) =>
        path.endsWith("/" + term.slug) ? { term } : { terms: [term] },
      );
      await taxonomy.write("updateTerm", { id: term.id, patch: { slug: "updates" } });
      expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
        requirements(origin, [["term-list", "topics"]]),
      );
      const [id, approval] = queue.submitAction.mock.calls[0];
      expect(approval.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: "Previous slug", value: "news" }),
          expect.objectContaining({ label: "Term locale", value: "en" }),
        ]),
      );
      // The change arrives between apply-time policy evaluation and dispatch.
      get.mockResolvedValueOnce({ terms: [term] }).mockResolvedValueOnce({
        terms: [{ ...term, [key]: key === "slug" ? "announcements" : "fr" }],
      });
      await expect(actions.apply(id)).rejects.toThrow("saved term URL changed");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("checks for saved term copy before approving or applying a description clear", async () => {
    const { session, get, queue, actions, send } = setup();
    const term = { id: "term1", slug: "tag", locale: "en", description: "" };
    get.mockImplementation(async (path) =>
      path.endsWith("/" + term.slug) ? { term } : { terms: [term] },
    );
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    await taxonomy.write("updateTerm", { id: term.id, patch: { description: "" } });
    const [id, before] = queue.submitAction.mock.calls[0];
    expect(before.autoApprovable).toBe(true);
    term.description = "New copy";
    await expect(actions.apply(id)).rejects.toThrow("manual review");
    expect(send).not.toHaveBeenCalled();
    await taxonomy.write("updateTerm", { id: term.id, patch: { description: "  " } });
    const [reviewId, after] = queue.submitAction.mock.calls[1];
    expect(after.autoApprovable).toBe(false);
    await actions.apply(reviewId);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["deleteTerm", "updateTerm"])(
    "refuses %s if the exact route resolves a canonical sibling instead",
    async (method) => {
      const { session, actions, get, send, queue } = setup();
      const legacy = { id: "old", slug: "news", locale: "fr-FR" };
      const canonical = { id: "current", slug: "news", locale: "fr" };
      let target = legacy;
      get.mockImplementation(async (path) =>
        path.endsWith("/news") ? { term: target } : { terms: [legacy, canonical] },
      );
      const family = await session({ kind: "Taxonomy", id: "topics" });
      const edit = () =>
        family.write(method, {
          id: "old",
          ...(method === "updateTerm" && { patch: { label: "New" } }),
        });
      await edit();
      target = canonical;
      await expect(edit()).rejects.toThrow("requested term");
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "requested term",
      );
      expect(get).toHaveBeenLastCalledWith("taxonomies/topics/terms/news", { locale: "fr-FR" });
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("reads a legacy term's translations from the same inventory despite a shadowed slug", async () => {
    const { session, api, get, tool, queue } = setup();
    const term = {
      id: "one",
      slug: "actualité",
      locale: "fr",
      label: "Actualité",
      translationGroup: "a",
    };
    const other = { id: "two", slug: "news", locale: "en", label: "News", translationGroup: "a" };
    const canonical = { ...term, id: "three", locale: "fr-FR", translationGroup: "b" };
    get.mockResolvedValueOnce({ terms: [canonical, { ...term, children: [other] }] });
    api.tools = vi.fn().mockRejectedValue(new McpResponseLimitError("tools/list", "large"));
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    expect(await taxonomy.read("termTranslations", { id: "one" })).toEqual([
      { id: "two", slug: "news", locale: "en", label: "News" },
      { id: "one", slug: "actualité", locale: "fr", label: "Actualité" },
    ]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["term-list", "topics"]]),
    );
    expect(get).toHaveBeenCalledExactlyOnceWith("taxonomies/topics/terms");
    expect(api.tools).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
  });
  it.each(["listTerms", "getTerm", "termTranslations"])(
    "checks the taxonomy pin inside %s after the final term read",
    async (method) => {
      const { api, get } = setup();
      const ref: Ref = { kind: "Taxonomy", id: "topics", pin: "family" };
      const term = { id: "one", slug: "news", locale: "en", label: "Other" };
      get
        .mockResolvedValueOnce({ taxonomy: { translationGroup: "family" } })
        .mockResolvedValueOnce(method === "getTerm" ? { term } : { terms: [term] })
        .mockResolvedValueOnce({ taxonomy: { translationGroup: "replacement" } });
      await expect(
        lookup(api, { ...grant, ref }, ref, method, { id: "one", slug: "news" }),
      ).rejects.toThrow("taxonomy changed");
      expect(get).toHaveBeenCalledTimes(3);
      expect(get.mock.calls[2][0]).toBe("taxonomies/topics");
    },
  );
  it("keeps term identity across renames and fallback locales and checks a taxonomy only once", async () => {
    const { session, api, get, tool, queue, actions, send } = setup();
    const parent = { id: "one", slug: "parent", locale: "en" };
    const child = { id: "two", slug: "before", locale: "fr" };
    const terms = [{ ...parent, children: [child] }];
    get.mockImplementation(async (path) => {
      if (path === "taxonomies/topics/terms/after") return { term: child };
      if (path !== "taxonomies/topics/terms") throw new Error("unexpected taxonomy request");
      return { terms };
    });
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    await taxonomy.read("listTerms");
    const ids = requirements(origin, [
      ["term", "topics", "one"],
      ["term", "topics", "two"],
    ]);
    const inventory = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(inventory).toEqual(requirements(origin, [["term-list", "topics"]]));
    child.slug = "after";
    get.mockClear();
    const old = requirements(origin, [["term", "topics", "before", "two", "fr"]]);
    vi.mocked(api.binary).mockImplementation(async () => Response.json({ taxonomies: [] }));
    expect(await canRead(api, [...ids, ...old])).toEqual([true, true, true]);
    expect(api.binary).toHaveBeenCalledTimes(1);
    expect(api.binary).toHaveBeenCalledWith("taxonomies");
    expect(await taxonomy.read("getTerm", { slug: "after" })).toEqual(child);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(inventory);
    expect(await taxonomy.read("termTranslations", { id: child.id })).toMatchObject([
      { id: child.id },
    ]);
    await taxonomy.write("updateTerm", { id: child.id, patch: { label: "Modifié" } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "taxonomies/topics/terms/after",
      { label: "Modifié" },
      { locale: "fr" },
    );
    terms[0].children = [];
    await expect(taxonomy.read("termTranslations", { id: child.id })).rejects.toThrow("outside");
    expect(tool).not.toHaveBeenCalled();
    const history = [...inventory, ...old, ...ids];
    expect(await canRead(api, history)).toEqual(history.map(() => true));
    vi.mocked(api.binary).mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, history)).toEqual(history.map(() => false));
  });
  it("requires review for removed repeater rows and rechecks the list on apply", async () => {
    const { alternativeEdit, get, queue, actions, send } = setup();
    const row = { question: "Where?" };
    const current = { ...story, data: { faq: [row, row] } };
    const fields = [{ type: "repeater", slug: "faq", translatable: true }];
    get.mockImplementation(async (path) =>
      path.startsWith("schema/") ? { item: { ...model, fields } } : { item: current, _rev: "1" },
    );
    for (const faq of [[], [row], [row, row, { question: "When?" }]])
      await alternativeEdit({ fields: { faq } });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      false,
      true,
    ]);
    current.data.faq.push({ question: "How?" });
    await expect(actions.apply(queue.submitAction.mock.calls[2][0], "variant-2")).rejects.toThrow(
      "manual review",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("moves the whole term group before filtering and keeps translated text local", async () => {
    const { session, queue, get, actions } = hierarchicalTerms();
    const terms = ["fr", "en"].flatMap((locale) => [
      { id: "old-" + locale, locale, translationGroup: "old", label: "Old" },
      { id: "new-" + locale, locale, translationGroup: "new", label: "New" },
      {
        id: "child-" + locale,
        slug: "child",
        locale,
        translationGroup: "child",
        parentId: "old",
        label: "Before",
        description: "Existing",
      },
    ]);
    get.mockImplementation(termRoutes(terms));
    const ref: Ref = { kind: "Taxonomy", id: "topics" };
    const taxonomy = await session(ref, "editing");
    const other = await session(ref, "reading");
    await taxonomy.write("updateTerm", {
      id: "child-fr",
      patch: { parentId: "new-fr", label: "Après", description: "Après" },
    });
    for (const locale of ["fr", "en"]) {
      const options = { locale, parentId: "old-" + locale };
      expect(await taxonomy.read("listTerms", { options })).toEqual([]);
      expect(await other.read("listTerms", { options })).toMatchObject([
        { id: "child-" + locale, label: "Before" },
      ]);
      const visible = await taxonomy.read<Data[]>("listTerms", {
        options: {
          locale,
          parentId: "new-" + locale,
          search: locale === "fr" ? "Après" : "Before",
        },
      });
      expect(visible).toMatchObject([
        {
          id: "child-" + locale,
          parentId: "new",
          label: locale === "fr" ? "Après" : "Before",
          description: locale === "fr" ? "Après" : "Existing",
        },
      ]);
      expect(visible[0]).not.toHaveProperty("translationGroup");
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toContain(
        requirements(origin, [["term-list", "topics", locale]])[0],
      );
    }
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(
      await taxonomy.read("listTerms", { options: { locale: "en", parentId: "old-en" } }),
    ).toMatchObject([{ id: "child-en" }]);
  });
  it.each([{ slug: "announcements" }, { locale: "fr" }])(
    "drops the entire pending rename after a saved URL change %o",
    async (changed) => {
      const { session, get } = hierarchicalTerms();
      const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
      const term = { id: "one", slug: "news", label: "News", locale: "en", parentId: null };
      const parent = { id: "parent", slug: "world", label: "World", locale: "en" };
      get.mockImplementation(async (path) => {
        if (path.endsWith("/" + term.slug)) return { term };
        if (path.endsWith("/updates")) throw new Error("No term");
        return { terms: [term, parent] };
      });
      const patch = { slug: "updates", label: "Updated", parentId: parent.id };
      await taxonomy.write("updateTerm", { id: term.id, patch });
      expect(await taxonomy.read("getTerm", { slug: "updates" })).toMatchObject(patch);
      Object.assign(term, changed);
      expect(await taxonomy.read("listTerms")).toMatchObject([term, parent]);
      expect(await taxonomy.read("getTerm", { slug: term.slug })).toMatchObject(term);
      await expect(taxonomy.read("getTerm", { slug: "updates" })).rejects.toThrow("No term");
    },
  );
  it("preserves the provider's choice of locale for unchanged and affected slugs", async () => {
    const { session, get } = setup();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const rows = [
      { id: "legacy", slug: "news", locale: "fr-CA" },
      { id: "canonical", slug: "news", locale: "fr" },
      { id: "other", slug: "other", locale: "en" },
      { id: "removed", slug: "news", locale: "en" },
    ];
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") return { i18n: { defaultLocale: "en", locales: ["en", "fr"] } };
      if (path.endsWith("/news")) return { term: params?.locale === "en" ? rows[3] : rows[1] };
      if (path.endsWith("/other")) return { term: rows[2] };
      if (params?.locale === "fr") return { terms: rows.slice(0, 2) };
      if (params?.locale === "en") return { terms: rows.slice(2) };
      return { terms: rows };
    });
    const news = () => family.read("getTerm", { slug: "news", locale: "fr" });
    expect(await news()).toEqual(rows[1]);
    await family.write("updateTerm", { id: "other", patch: { slug: "renamed" } });
    expect(await news()).toEqual(rows[1]);
    expect(get).toHaveBeenLastCalledWith("taxonomies/topics/terms/news", { locale: "fr" });
    await family.write("deleteTerm", { id: "removed" });
    expect(await news()).toEqual(rows[1]);
    await family.write("deleteTerm", { id: "canonical" });
    expect(await news()).toEqual(rows[0]);
  });
  it("resolves edited term slugs only in the chat and locale that renamed them", async () => {
    const { session, get, queue, actions } = setup();
    const ref: Ref = { kind: "Taxonomy", id: "topics" };
    const editing = await session(ref, "editing");
    const reading = await session(ref, "reading");
    const terms = ["en", "fr"].map((locale) => ({
      id: "row-" + locale,
      locale,
      slug: "old",
      label: "Original",
    }));
    get.mockImplementation(async (path, params) => {
      const localized = params?.locale
        ? terms.filter((term) => term.locale === params.locale)
        : terms;
      if (path === "manifest") throw new ProviderError(403, "FORBIDDEN");
      if (path.endsWith("/old")) return { term: localized[0] };
      if (path !== "taxonomies/topics/terms") throw new Error("unknown term");
      return { terms: localized };
    });
    const locale = "fr";
    await editing.write("updateTerm", { id: "row-fr", patch: { slug: "new" } });
    expect(await editing.read("getTerm", { slug: "new", locale })).toMatchObject({
      id: "row-fr",
      slug: "new",
    });
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toContain(
      requirements(origin, [["term-list", "topics", locale]])[0],
    );
    await expect(editing.read("getTerm", { slug: "old", locale })).rejects.toThrow("No term");
    expect(await editing.read("getTerm", { slug: "old", locale: "en" })).toEqual(terms[0]);
    expect(await reading.read("getTerm", { slug: "old", locale })).toEqual(terms[1]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await editing.read("getTerm", { slug: "old", locale })).toEqual(terms[1]);
  });
  it("inserts a translation in its existing slot and keeps unlisted siblings in place", async () => {
    const { session, get } = hierarchicalTerms();
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    const terms = [
      { id: "en", locale: "en", slug: "first", translationGroup: "first" },
      { id: "middle", locale: "fr", slug: "middle" },
      { id: "last", locale: "fr", slug: "last" },
    ];
    get.mockImplementation(termRoutes(terms));
    const locale = "fr";
    const id = await taxonomy.write("createTerm", {
      input: { translationOf: "en", locale, label: "Premier", slug: "premier" },
    });
    const ids = async () =>
      (await taxonomy.read<Data[]>("listTerms", { options: { locale } })).map((term) => term.id);
    expect(await ids()).toEqual([id, "middle", "last"]);
    expect(await taxonomy.read("getTerm", { slug: "premier", locale })).toMatchObject({ id });
    await taxonomy.write("reorderTerms", { locale, parentId: null, termIds: ["last", id] });
    expect(await ids()).toEqual(["last", "middle", id]);
    await taxonomy.write("deleteTerm", { id: "middle" });
    expect(await ids()).toEqual(["last", id]);
    await expect(taxonomy.read("getTerm", { slug: "middle", locale })).rejects.toThrow("No term");
  });
  it("rejects deleted reorder members while preserving the remaining translation group's slot", async () => {
    const { session, get } = setup();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    get.mockImplementation(
      termRoutes([
        { id: "one", locale: "en" },
        { id: "fr", translationGroup: "middle", locale: "fr", slug: "middle" },
        { id: "en", translationGroup: "middle", locale: "en", slug: "middle" },
        { id: "three", locale: "en" },
      ]),
    );
    const ids = async () => (await family.read<Data[]>("listTerms")).map((row) => row.id);
    const order = (member: string) =>
      family.write("reorderTerms", {
        parentId: null,
        locale: "en",
        termIds: ["three", member, "one"],
      });
    await family.write("deleteTerm", { id: "fr" });
    await order("fr");
    expect(await ids()).toEqual(["one", "en", "three"]);
    await order("middle");
    expect(await ids()).toEqual(["three", "en", "one"]);
    await family.write("deleteTerm", { id: "en" });
    await family.write("reorderTerms", {
      parentId: null,
      locale: "en",
      termIds: ["one", "middle", "three"],
    });
    expect(await ids()).toEqual(["three", "one"]);
  });
  it("skips the whole reorder after a move out of the sibling group", async () => {
    const { session, get } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const locale = "en";
    const terms = [
      { id: "parent", translationGroup: "p", locale },
      { id: "other", translationGroup: "q", locale },
      ...["one", "two", "three"].map((id) => ({ id, slug: id, parentId: "p", locale })),
    ];
    get.mockImplementation(termRoutes(terms));
    const children = async () =>
      (await family.read<Data[]>("listTerms", { options: { locale, parentId: "parent" } })).map(
        (term) => term.id,
      );
    const order = { locale, parentId: "parent", termIds: ["three", "two", "one"] };
    await family.write("reorderTerms", order);
    expect(await children()).toEqual(["three", "two", "one"]);
    Object.assign(terms[3], { parentId: "q" });
    expect(await children()).toEqual(["one", "three"]);
    await family.write("updateTerm", { id: "two", patch: { parentId: "parent" } });
    await family.write("reorderTerms", order);
    expect(await children()).toEqual(order.termIds);
  });
  it("keeps a parent visible when another term takes a child's requested slug", async () => {
    const { session, get, queue, actions, send } = setup();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const terms = [
      { id: "parent", slug: "parent", locale: "en" },
      { id: "child", slug: "child", locale: "en", parentId: "parent", label: "Child" },
      { id: "other", slug: "news", locale: "fr" },
    ];
    get.mockImplementation(async (path, params) =>
      path === "manifest"
        ? { i18n: { defaultLocale: "en", locales: ["en", "fr"] } }
        : termRoutes(terms)(path, params),
    );
    await family.write("updateTerm", {
      id: "child",
      patch: { slug: "news", label: "New", parentId: null },
    });
    await family.write("deleteTerm", { id: "parent" });
    const list = () => family.read<Data[]>("listTerms");
    expect(await list()).toMatchObject([
      { id: "other" },
      { id: "child", slug: "news", parentId: null },
    ]);
    terms[2].locale = "en";
    expect(await list()).toMatchObject(terms);
    await expect(family.write("deleteTerm", { id: "parent" })).rejects.toThrow("child terms");
    await expect(actions.apply(queue.submitAction.mock.calls[1][0])).rejects.toThrow("child terms");
    expect(send).not.toHaveBeenCalled();
    send.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "conflicting term",
    );
  });
  it.each(["saved", "pending", "implicit"] as const)(
    "keeps the old parent when a translation would duplicate a %s locale",
    async (mode) => {
      const { session, get, queue } = hierarchicalTerms();
      const family = await session({ kind: "Taxonomy", id: "topics" });
      const terms = [
        { id: "old", locale: "en", slug: "old" },
        { id: "new", locale: "en", slug: "new" },
        { id: "original", translationGroup: "child", parentId: "old", locale: "en", slug: "news" },
      ];
      if (mode !== "pending")
        terms.push({
          id: "saved",
          translationGroup: "child",
          parentId: "old",
          locale: "fr",
          slug: "actu",
        });
      get.mockImplementation(async (path, params) => {
        if (path === "manifest")
          return {
            contentLocale: { defaultLocale: "fr", implicit: false },
            i18n: { defaultLocale: "fr", locales: ["en", "fr"], prefixDefaultLocale: false },
          };
        const locale = params?.locale === "fr-CA" ? "fr" : params?.locale;
        return { terms: terms.filter((t) => !locale || t.locale === locale) };
      });
      const input = { translationOf: "original", locale: "fr", slug: "actu", label: "Actualités" };
      if (mode === "pending") await family.write("createTerm", { input });
      await family.write("createTerm", {
        input: {
          ...input,
          locale: mode === "implicit" ? undefined : "fr-CA",
          slug: "autre",
          parentId: "new",
        },
      });
      const visible = await family.read<Data[]>("listTerms");
      expect(visible.filter((x) => x.locale === "fr")).toMatchObject([
        { slug: "actu", parentId: "old" },
      ]);
      expect(visible.find((x) => x.id === "original")!.parentId).toBe("old");
      if (mode !== "implicit")
        expect(get).toHaveBeenCalledWith("taxonomies/topics/terms", { locale: "fr-CA" });
      if (mode === "saved")
        expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
          requirements(origin, [["term-list", "topics"]]),
        );
      await expect(family.write("deleteTerm", { id: "old" })).rejects.toThrow("child terms");
    },
  );
  it("uses the locale filter to reject a duplicate case variant before moving a child without manifest access", async () => {
    const { session, get, queue } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const terms = [
      { id: "old", locale: "fr", slug: "old" },
      { id: "new", locale: "fr", slug: "new" },
      { id: "child", locale: "fr", slug: "news", parentId: "old" },
    ];
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") throw new ProviderError(403, "FORBIDDEN");
      return termRoutes(terms)(path, params);
    });
    await family.write("createTerm", {
      input: {
        translationOf: "child",
        locale: "FR",
        slug: "autre",
        label: "Autre",
        parentId: "new",
      },
    });
    expect(await family.read("listTerms")).toMatchObject(terms);
    expect(get).toHaveBeenCalledWith("taxonomies/topics/terms", { locale: "FR" });
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["term-list", "topics"]]),
    );
    await expect(family.write("deleteTerm", { id: "old" })).rejects.toThrow("child terms");
  });
  it("compares the filtered term rows after manifest-dependent taxonomy replay", async () => {
    const { session, get, queue } = setup();
    const root = await session({ kind: "Taxonomies" });
    const saved = {
      name: "topics",
      id: "definition",
      locale: "en",
      hierarchical: true,
      collections: [],
      translationGroup: "family",
    };
    const term = { id: "saved", locale: "en", slug: "saved", label: "Saved" };
    get.mockImplementation(async (path, params) => {
      if (path === "manifest")
        return { i18n: { defaultLocale: "en", locales: ["en", "fr", "de"] } };
      if (path === "taxonomies") return taxonomyInventory([saved], params);
      if (path === "taxonomies/topics") return { taxonomy: saved };
      return termRoutes([term])(path, params);
    });
    const add = (locale: string) =>
      root.write("create", {
        input: { name: saved.name, locale, translationOf: saved.id, label: "Topics" },
      });
    await add("fr");
    const handle = root.child("Taxonomy", await add("de"));
    const id = await handle.write("createTerm", {
      input: { slug: "neu", label: "Neu", locale: "de" },
    });
    const locales = requirements(origin, [["content-locales"]])[0];
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    for (const target of [root.child("Taxonomy", saved.name), handle]) {
      for (const options of [{ search: "Saved" }, { locale: "en" }, { parentId: "unknown" }]) {
        expect(await target.read("listTerms", { options })).toEqual(
          "parentId" in options ? [] : [term],
        );
        expect(observed()).not.toContain(locales);
      }
      expect(await target.read("getTerm", { slug: "saved", locale: "en" })).toEqual(term);
      expect(observed()).not.toContain(locales);
      expect(await target.read("listTerms")).toMatchObject([term, { id }]);
      expect(observed()).toContain(locales);
      expect(await target.read("getTerm", { slug: "neu", locale: "de" })).toMatchObject({ id });
      expect(observed()).toContain(locales);
    }
  });
  it("checks implicit slugs and records the default locale only when it changes the visible result", async () => {
    const { session, get, queue } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const saved = { id: "saved", locale: "en", slug: "news", label: "Saved label" };
    const manifest = { contentLocale: { defaultLocale: "en", implicit: true } };
    get.mockImplementation(async (path) => (path === "manifest" ? manifest : { terms: [saved] }));
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    const list = requirements(origin, [["term-list", "topics"]]);
    const locales = requirements(origin, [["content-locales"]])[0];
    await family.write("createTerm", { input: { slug: "news", label: "Queued label" } });
    expect(await family.read("listTerms")).toEqual([saved]);
    expect(observed()).toEqual(list);
    await family.write("createTerm", { input: { slug: "other", label: "Queued label" } });
    expect(await family.read("listTerms", { options: { search: "Saved label" } })).toEqual([saved]);
    expect(observed()).toEqual(list);
    expect(await family.read("listTerms")).toMatchObject([saved, { slug: "other", locale: "en" }]);
    expect(observed()).toContain(locales);
  });
  it("tracks a default-locale move even when the translation itself is filtered out", async () => {
    const { session, queue, get } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const terms = [
      { id: "parent", locale: "en", slug: "parent", label: "World" },
      { id: "child", locale: "en", slug: "child", label: "Child" },
    ];
    get.mockImplementation(async (path) =>
      path === "manifest"
        ? {
            contentLocale: { defaultLocale: "fr", implicit: false },
            i18n: { defaultLocale: "fr", locales: ["fr", "en"] },
          }
        : { terms },
    );
    await family.write("createTerm", {
      input: { translationOf: "child", parentId: "parent", slug: "enfant", label: "Enfant" },
    });
    expect(await family.read("listTerms", { options: { search: "Child" } })).toMatchObject([
      { id: "child", parentId: "parent" },
    ]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toContain(
      requirements(origin, [["content-locales"]])[0],
    );
  });
  it("defers a second translation when empty locale filters could refer to the same language", async () => {
    const { session, get } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const terms = [
      { id: "old", locale: "en", slug: "old" },
      { id: "other", locale: "en", slug: "other" },
      { id: "source", locale: "en", slug: "name", parentId: "old" },
    ];
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") throw new ProviderError(403, "FORBIDDEN");
      return { terms: terms.filter((row) => !params?.locale || row.locale === params.locale) };
    });
    const input = { translationOf: "source", label: "Nom", slug: "nom", locale: "fr" };
    await family.write("createTerm", { input });
    await family.write("createTerm", {
      input: { ...input, slug: "autre", locale: "fr-CA", parentId: "other" },
    });
    const visible = await family.read<Data[]>("listTerms");
    expect(visible.find((t) => t.id === "source")?.parentId).toBe("old");
    expect(visible.some((t) => t.slug === "autre")).toBe(false);
    await expect(family.write("deleteTerm", { id: "old" })).rejects.toThrow("child terms");
  });
  it("uses configured locale paths for new terms when only a legacy alias is stored", async () => {
    const { session, get } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const original = { id: "source", slug: "source", locale: "en" };
    const legacy = { id: "legacy", slug: "ancien", locale: "fr-FR" };
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") return { i18n: { defaultLocale: "en", locales: ["en", "fr"] } };
      if (!params?.locale) return { terms: [original, legacy] };
      return { terms: params.locale === "en" ? [original] : [legacy] };
    });
    const id = await family.write("createTerm", {
      input: { translationOf: "source", label: "Nom", slug: "nom", locale: "fr-CA" },
    });
    for (const locale of [undefined, "fr", "fr-CA", "fr-FR"]) {
      const list = await family.read<Data[]>("listTerms", { options: { locale } });
      expect(list.find((row) => row.id === id)).toMatchObject({ slug: "nom", locale: "fr" });
      expect(list.find((row) => row.id === "legacy")).toMatchObject({ locale: "fr-FR" });
    }
  });
  it("checks translation membership in each observer view for a provisional term without a slug", async () => {
    const { session, get, queue } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const visible = { id: "one", locale: "en", label: "News", slug: "news", parentId: null };
    const saved = { ...visible, translationGroup: "group" };
    let admin = true;
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") {
        if (!admin) throw new ProviderError(403, "FORBIDDEN");
        return { i18n: { defaultLocale: "fr", locales: ["fr", "en"] } };
      }
      return termRoutes([saved])(path, params);
    });
    const id = await family.write("createTerm", {
      input: { translationOf: saved.id, label: "Actualités" },
    });
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    const locales = requirements(origin, [["content-locales"]])[0];
    expect(await family.read("termTranslations", { id: saved.id })).toEqual([visible]);
    expect(observed()).not.toContain(locales);
    expect(await family.read("termTranslations", { id })).toEqual([visible]);
    expect(observed()).toContain(locales);
    admin = false;
    await expect(family.read("termTranslations", { id })).rejects.toThrow("Wait for EmDash");
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(2);
  });
  it("defers an unavailable primary locale overlay only for reads with a saved answer", async () => {
    const { session, get, queue } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const saved = { id: "one", locale: "en", slug: "news", label: "News" };
    let available = false;
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") throw new ProviderError(403, "FORBIDDEN");
      if (!available && params?.locale === "fr") throw new ProviderError(503, "HTTP_ERROR");
      return termRoutes([saved])(path, params);
    });
    const id = await family.write("createTerm", {
      input: { slug: "autre", locale: "fr", label: "Autre", translationOf: saved.id },
    });
    expect(await family.read("getTerm", { slug: "news", locale: "en" })).toEqual(saved);
    expect(await family.read("listTerms", { options: { locale: "en" } })).toEqual([saved]);
    expect(await family.read("termTranslations", { id: saved.id })).toEqual([saved]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["term-list", "topics"]]),
    );
    await expect(family.read("termTranslations", { id })).rejects.toThrow("503");
    await expect(family.read("listTerms", { options: { locale: "fr" } })).rejects.toThrow("503");
    await expect(family.write("deleteTerm", { id: saved.id })).rejects.toThrow("503");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    available = true;
    expect(await family.read("termTranslations", { id })).toMatchObject([saved, { id }]);
  });
  it("retains saved term reads when a filtered probe fails only in the observer comparison", async () => {
    const { session, get, queue } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const saved = { id: "one", locale: "en", label: "Saved", slug: "saved" };
    let available = false;
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") return { i18n: { defaultLocale: "en", locales: ["fr", "en"] } };
      if (!available && params?.locale === "fr") throw new ProviderError(503, "HTTP_ERROR");
      return termRoutes([saved])(path, params);
    });
    const id = await family.write("createTerm", {
      input: { locale: "fr", slug: "nouvelles", label: "Nouvelles" },
    });
    expect(await family.read("getTerm", { slug: "saved", locale: "en" })).toEqual(saved);
    expect(await family.read("listTerms", { options: { locale: "en" } })).toEqual([saved]);
    expect(get).toHaveBeenCalledWith("taxonomies/topics/terms", { locale: "fr" });
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    expect(observed()).toEqual(requirements(origin, [["term-list", "topics", "en"]]));
    expect(await family.read("termTranslations", { id })).toMatchObject([{ id }]);
    expect(observed()).toContain(requirements(origin, [["content-locales"]])[0]);
    available = true;
    expect(await family.read("listTerms")).toMatchObject([saved, { id }]);
    expect(observed()).toEqual(requirements(origin, [["term-list", "topics"]]));
  });
  it("compares term locale mappings independently of the admin manifest", async () => {
    const { session, get, queue } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const saved = { id: "saved", label: "Saved", locale: "fr", slug: "ancien" };
    let admin = true;
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") {
        if (!admin) throw new ProviderError(403, "FORBIDDEN");
        return { i18n: { defaultLocale: "en", locales: ["en", "fr"] } };
      }
      return { terms: params?.locale === "en" ? [] : [saved] };
    });
    const key = await family.write("createTerm", {
      input: { locale: "fr-CA", slug: "nom", label: "Nom" },
    });
    const locales = requirements(origin, [["content-locales"]])[0];
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    expect(await family.read("listTerms")).toMatchObject([saved, { id: key, locale: "fr" }]);
    expect(observed()).toContain(locales);
    expect(await family.read("getTerm", { slug: "nom", locale: "fr" })).toMatchObject({
      id: key,
      locale: "fr",
    });
    expect(observed()).toContain(locales);
    expect(await family.read("listTerms", { options: { search: "Saved" } })).toEqual([saved]);
    expect(observed()).not.toContain(locales);
    admin = false;
    expect(await family.read("listTerms")).toEqual([saved]);
    expect(observed()).not.toContain(locales);
  });
  it("falls back to saved slug and filtered term reads when a pending edit's inventory is too large", async () => {
    const { session, get, queue } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const saved = { id: "saved", label: "Saved", locale: "en", slug: "news" };
    const path = "taxonomies/topics/terms";
    let overflow = true;
    get.mockImplementation(async (requested, params) => {
      if (requested === path && !params?.locale) {
        if (overflow) throw new ResponseTooLargeError();
        throw new ProviderError(503, "HTTP_ERROR");
      }
      return termRoutes([saved])(requested, params);
    });
    await family.write("createTerm", { input: { locale: "en", slug: "more", label: "More" } });
    expect(await family.read("getTerm", { locale: "en", slug: "news" })).toEqual(saved);
    expect(get).toHaveBeenLastCalledWith(path + "/news", { locale: "en" });
    expect(await family.read("listTerms", { options: { locale: "en", search: "Sav" } })).toEqual([
      saved,
    ]);
    expect(get).toHaveBeenLastCalledWith(path, { locale: "en" });
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["term-list", "topics", "en"]]),
    );
    await expect(family.read("listTerms")).rejects.toThrow(ResponseTooLargeError);
    await expect(family.read("termTranslations", { id: saved.id })).rejects.toThrow(
      ResponseTooLargeError,
    );
    await expect(family.write("deleteTerm", { id: saved.id })).rejects.toThrow(
      ResponseTooLargeError,
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    overflow = false;
    await expect(family.read("getTerm", { locale: "en", slug: "news" })).rejects.toThrow("503");
  });
  it("rejects unaddressable slugs before staging term creation or rename", async () => {
    const { session, queue, get } = setup();
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    for (const slug of [
      "spring/summer",
      ".",
      "..",
      "a?b",
      "a#b",
      "a%2Fb",
      "a\\b",
      "a\nb",
      "x".repeat(513),
    ]) {
      await expect(
        taxonomy.write("createTerm", { input: { label: "Spring", slug } }),
      ).rejects.toThrow("path component");
      await expect(
        taxonomy.write("updateTerm", { id: "current", patch: { slug } }),
      ).rejects.toThrow("path component");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
  it("refuses invalid term locales and ignores old invalid actions without probing them", async () => {
    const { session, get, api, queue } = setup();
    const ref: Ref = { kind: "Taxonomy", id: "topics" };
    const family = await session(ref);
    const input = { locale: "not a locale", label: "Nom", slug: "nom" };
    await expect(family.write("createTerm", { input })).rejects.toThrow("valid locale");
    expect(queue.submitAction).not.toHaveBeenCalled();
    const row = { id: "saved", locale: "en", slug: "news" };
    get.mockResolvedValue({ terms: [row] });
    const stale: Change = {
      ref,
      method: "createTerm",
      args: { input },
      key: "old",
      epoch: "first",
      auto: true,
      createdAt: "",
    };
    expect(
      (await lookup(api, grant, ref, "listTerms", {}, undefined, undefined, [stale])).value,
    ).toEqual([row]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("taxonomies/topics/terms", { locale: undefined });
  });
  it("does not detach a child for an empty parent ID, including older pending updates", async () => {
    const { session, api, get, queue, actions, send } = setup();
    const ref: Ref = { kind: "Taxonomy", id: "topics" };
    const family = await session(ref);
    const terms = [
      { id: "root", slug: "root", locale: "en" },
      { id: "child", slug: "child", locale: "en", parentId: "root" },
    ];
    get.mockImplementation(async (path) =>
      path.endsWith("/child") ? { term: terms[1] } : { terms },
    );
    const args = { id: "child", patch: { label: "Edited", parentId: "" } };
    const legacy: Change = {
      ref,
      method: "updateTerm",
      args,
      key: "old",
      epoch: "first",
      auto: true,
      createdAt: "",
    };
    const expected = [terms[0], { ...terms[1], label: "Edited" }];
    expect(
      (await lookup(api, grant, ref, "listTerms", {}, undefined, undefined, [legacy])).value,
    ).toMatchObject(expected);
    await family.write("updateTerm", args);
    expect(await family.read("listTerms")).toMatchObject(expected);
    await expect(family.write("deleteTerm", { id: "root" })).rejects.toThrow("child terms");
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenLastCalledWith(
      "PUT",
      "taxonomies/topics/terms/child",
      { label: "Edited" },
      { locale: "en" },
    );
    await family.write("updateTerm", { id: "child", patch: { parentId: null } });
    expect(await family.read("listTerms")).toMatchObject([
      terms[0],
      { id: "child", parentId: null },
    ]);
  });
  it.each(["saved", "provisional"])(
    "pins a root term creation to its %s taxonomy family",
    async (mode) => {
      const { session, queue, actions, get, send } = setup();
      const directory = await session({ kind: "Taxonomies" });
      const input = { name: "topics", label: "Topics", locale: "en" };
      const row = { ...input, id: "en", translationGroup: "first" };
      get.mockImplementation(async (path) => {
        if (path === "taxonomies") return { taxonomies: [] };
        if (path === "taxonomies/topics") return { taxonomy: row };
        if (path === "manifest") return { contentLocale: { defaultLocale: "en", implicit: true } };
        return { terms: [] };
      });
      const key = mode === "saved" ? "topics" : await directory.write("create", { input });
      const family = directory.child("Taxonomy", key);
      const id = await family.write("createTerm", {
        input: { label: "News", slug: "news", locale: "en" },
      });
      if (mode === "provisional") {
        send.mockResolvedValueOnce({ taxonomy: row });
        await actions.apply(queue.submitAction.mock.calls[0][0]);
        send.mockClear();
      }
      row.id = "fr";
      expect(await family.read("listTerms")).toMatchObject([{ id }]);
      row.translationGroup = "second";
      expect(await family.read("listTerms")).toEqual([]);
      await expect(actions.apply(queue.submitAction.mock.calls.at(-1)![0])).rejects.toThrow(
        "taxonomy family changed",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("keeps a parent when a locale alias shadows a queued child move", async () => {
    const { session, queue, get } = setup();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const parent = { id: "parent", slug: "root", locale: "fr" };
    const legacy = { id: "child", slug: "news", locale: "fr-FR", parentId: parent.id };
    const other = { id: "canonical", slug: "news", locale: "fr" };
    let target = legacy.id;
    get.mockImplementation(async (path, query) => {
      if (path.endsWith("/news")) {
        expect(query?.locale).toBe("fr-FR");
        return { term: target === legacy.id ? legacy : other };
      }
      return termRoutes([parent, legacy, other])(path, query);
    });
    const move = () => family.write("updateTerm", { id: legacy.id, patch: { parentId: null } });
    await move();
    await family.write("deleteTerm", { id: parent.id });
    expect(await family.read("listTerms")).not.toContainEqual(parent);
    target = other.id;
    await expect(move()).rejects.toThrow("requested term");
    expect(await family.read("listTerms")).toEqual([parent, legacy, other]);
    await expect(family.write("deleteTerm", { id: parent.id })).rejects.toThrow("child terms");
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
  });
  it.each(["Layout", "Taxonomies"] as const)(
    "resolves %s translation sources to row IDs while keeping handles named",
    async (kind) => {
      const { session, queue, send, actions, get, tool } = setup();
      const root = await session({ kind });
      const menu = kind === "Layout";
      const method = menu ? "createMenu" : "create";
      const input = { name: "main", label: "Main", locale: "en" };
      const saved = { ...input, id: "row-en", translationGroup: "family" };
      const key = await root.write(method, { input });
      const handle = root.child(menu ? "Menu" : "Taxonomy", key, menu ? input.locale : undefined);
      const original = await handle.read<{ id: string }>("read");
      expect(original.id).toBe(key);
      const translation = {
        name: input.name,
        label: "Principal",
        locale: "fr",
        translationOf: original.id,
      };
      const renamed = { ...translation, name: "principal" };
      await expect(root.write(method, { input: renamed })).rejects.toThrow("same name");
      await root.write(method, { input: translation });
      if (menu)
        await expect(root.read("menuTranslations", { id: original.id })).rejects.toThrow(
          "save the menu",
        );
      send.mockResolvedValueOnce(menu ? saved : { taxonomy: saved });
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      if (menu) {
        tool.mockResolvedValueOnce({ translations: [saved] });
        expect(await root.read("menuTranslations", { id: original.id })).toMatchObject([
          { id: saved.id },
        ]);
        expect(tool).toHaveBeenCalledWith("menu_translations", { id: saved.id });
      }
      get.mockImplementation(async (path, params) =>
        menu
          ? { ...saved, items: [] }
          : path === "taxonomies"
            ? taxonomyInventory([saved], params)
            : { taxonomy: saved },
      );
      expect(await handle.read("read")).toMatchObject({ id: saved.id, name: saved.name });
      expect(
        get.mock.calls.some(([path]) => path === (menu ? "menus/main" : "taxonomies/main")),
      ).toBe(true);
      if (menu) get.mockResolvedValue({ items: [saved] });
      await expect(
        root.write(method, { input: { ...renamed, translationOf: saved.id } }),
      ).rejects.toThrow("same name");
      expect(queue.submitAction).toHaveBeenCalledTimes(2);
      const translated = { ...translation, id: "row-fr" };
      send.mockResolvedValueOnce(menu ? translated : { taxonomy: translated });
      await actions.apply(queue.submitAction.mock.calls[1][0]);
      expect(send).toHaveBeenLastCalledWith(
        "POST",
        menu ? "menus" : "taxonomies",
        { ...translation, translationOf: saved.id },
        undefined,
      );
    },
  );
  it.each(["same", "fallback", "replaced", "sibling"])(
    "resolves a pending taxonomy edit against the saved variant after locale normalization (%s)",
    async (target) => {
      const { session, queue, actions, send, get } = setup();
      const directory = await session({ kind: "Taxonomies" });
      const input = { name: "topics", label: "Sujets", locale: "FR" };
      const key = await directory.write("create", { input });
      const family = directory.child("Taxonomy", key);
      const provisional = await family.read<Data>("read");
      expect(provisional.locale).toBe("FR");
      const locale = target === "sibling" ? "en" : provisional.locale;
      if (target === "sibling")
        get.mockResolvedValueOnce({
          taxonomies: [
            { name: "topics", id: "definition-en", locale: "en", translationGroup: "group" },
          ],
        });
      await family.write("update", { patch: { locale, label: "News" } });
      const taxonomy = { ...input, id: "definition-fr", locale: "fr", translationGroup: "group" };
      send.mockResolvedValueOnce({ taxonomy });
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      const selected = target === "sibling" ? "en" : "fr";
      const row =
        target === "fallback" || target === "sibling"
          ? { ...taxonomy, locale: "en", id: "definition-en", label: "Topics" }
          : target === "replaced"
            ? { ...taxonomy, id: "replacement" }
            : taxonomy;
      get.mockImplementation(async (path, params) =>
        path === "taxonomies" ? taxonomyInventory([row], params) : { taxonomy: row },
      );
      const [id] = queue.submitAction.mock.calls[1];
      if (target === "fallback" || target === "replaced") {
        expect(await family.read("read", { locale: selected })).toMatchObject({ label: row.label });
        await expect(actions.apply(id)).rejects.toThrow("taxonomy definition changed");
        expect(send).toHaveBeenCalledTimes(1);
      } else {
        expect(await family.read("read", { locale: selected })).toMatchObject({
          locale: selected,
          label: "News",
        });
        await actions.apply(id);
        expect(send).toHaveBeenLastCalledWith(
          "PUT",
          "taxonomies/topics",
          { label: "News" },
          { locale: selected },
        );
      }
      expect(get).toHaveBeenCalledWith("taxonomies/topics", { locale: selected });
    },
  );
  it("reads the requested sibling of a pending taxonomy and never presents a fallback as that locale", async () => {
    const { session, get, queue } = setup();
    const root = await session({ kind: "Taxonomies" });
    const saved = {
      id: "en-id",
      name: "topics",
      label: "Topics",
      locale: "en",
      translationGroup: "group",
      hierarchical: true,
      collections: ["posts"],
    };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies"
        ? {
            taxonomies:
              params?.locale === "de"
                ? [{ ...saved, id: "different" }]
                : params?.locale === "fr"
                  ? []
                  : [saved],
          }
        : { taxonomy: saved },
    );
    const key = await root.write("create", {
      input: { name: "topics", label: "Sujets", locale: "fr", translationOf: saved.id },
    });
    const family = root.child("Taxonomy", key);
    expect(await family.read("read", { locale: "fr" })).toMatchObject({
      id: key,
      locale: "fr",
      label: "Sujets",
    });
    expect(await family.read("read", { locale: "en" })).toMatchObject({
      id: saved.id,
      locale: "en",
      label: "Topics",
    });
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["taxonomies", "en"]]),
    );
    for (const locale of ["EN", "en-US"]) {
      expect(await family.read("read", { locale })).toMatchObject({ id: saved.id, locale: "en" });
      expect(get).toHaveBeenLastCalledWith("taxonomies", { locale });
    }
    await expect(family.read("read", { locale: "de" })).rejects.toThrow("Wait for EmDash");
    get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
    await expect(family.read("read", { locale: "de" })).rejects.toThrow("Wait for EmDash");
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(4);
    const defaultKey = await root.write("create", { input: { name: "news", label: "News" } });
    await expect(root.child("Taxonomy", defaultKey).read("read")).rejects.toThrow(
      "default taxonomy locale",
    );
  });
  it.each(["explicit", "implicit", "pending"])(
    "shares hierarchy and collections with a translation of an %s source",
    async (mode) => {
      const { session, get, queue } = setup();
      const root = await session({ kind: "Taxonomies" }, "editing");
      const input = {
        name: "topics",
        label: "Topics",
        locale: "en",
        hierarchical: true,
        collections: ["posts"],
      };
      const sourceRow = { ...input, id: "en", translationGroup: "family" };
      if (mode !== "pending")
        get.mockImplementation(async (path, params) =>
          path === "taxonomies" ? taxonomyInventory([sourceRow], params) : { taxonomy: sourceRow },
        );
      const translationOf =
        mode === "pending"
          ? await root.write("create", { input })
          : mode === "explicit"
            ? sourceRow.id
            : undefined;
      const original = root.child(
        "Taxonomy",
        mode === "pending" ? String(translationOf) : input.name,
      );
      const key = await root.write("create", {
        input: { name: input.name, locale: "fr", label: "Sujets", translationOf },
      });
      const family = root.child("Taxonomy", key);
      expect(await family.read("read")).toMatchObject({
        id: key,
        locale: "fr",
        label: "Sujets",
        hierarchical: true,
        collections: ["posts"],
      });
      const child = { input: { label: "News", parentId: "root" } };
      await family.write("createTerm", child);
      await original.write("update", {
        patch: { locale: "en", hierarchical: false, collections: ["pages"] },
      });
      expect(await family.read("read")).toMatchObject({
        hierarchical: false,
        collections: ["pages"],
      });
      const count = queue.submitAction.mock.calls.length;
      await expect(family.write("createTerm", child)).rejects.toThrow("flat");
      expect(queue.submitAction.mock.calls.length).toBe(count);
    },
  );
  it.each([true, false])(
    "requires explicitly supplied shared settings to match at creation, preview and apply (translationOf %s)",
    async (explicit) => {
      const { session, get, actions, queue, send } = setup();
      const root = await session({ kind: "Taxonomies" });
      const saved = {
        name: "topics",
        id: "en",
        locale: "en",
        translationGroup: "family",
        hierarchical: true,
        collections: ["posts", "pages"],
      };
      get.mockImplementation(async (path, params) =>
        path === "taxonomies" ? taxonomyInventory([saved], params) : { taxonomy: saved },
      );
      const input = {
        name: "topics",
        locale: "fr",
        label: "Sujets",
        translationOf: explicit ? saved.id : undefined,
      };
      for (const conflict of [
        { hierarchical: false },
        { collections: ["posts"] },
        { collections: ["posts", "pages", "other"] },
      ])
        await expect(root.write("create", { input: { ...input, ...conflict } })).rejects.toThrow(
          "inherit",
        );
      expect(queue.submitAction).not.toHaveBeenCalled();
      const key = await root.write("create", {
        input: { ...input, hierarchical: true, collections: ["pages", "posts", "pages"] },
      });
      const family = root.child("Taxonomy", key);
      expect(await family.read("read")).toMatchObject({
        hierarchical: true,
        collections: saved.collections,
      });
      saved.hierarchical = false;
      await expect(family.read("read")).rejects.toThrow("inherit");
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow("inherit");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("uses earlier changes for explicit taxonomy structure checks and keeps later edits separate", async () => {
    const { session, get } = setup();
    const saved = {
      name: "topics",
      id: "en",
      locale: "en",
      translationGroup: "family",
      hierarchical: false,
      collections: [],
    };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies" ? taxonomyInventory([saved], params) : { taxonomy: saved },
    );
    const root = await session({ kind: "Taxonomies" }, "here");
    const original = root.child("Taxonomy", "topics");
    const options = { hierarchical: true, collections: ["posts"] };
    await original.write("update", { patch: { locale: "en", ...options } });
    const input = {
      name: "topics",
      locale: "fr",
      label: "Sujets",
      translationOf: saved.id,
      ...options,
    };
    const other = await session({ kind: "Taxonomies" }, "other");
    await expect(other.write("create", { input })).rejects.toThrow("inherit");
    const key = await root.write("create", { input });
    const family = root.child("Taxonomy", key);
    expect(await family.read("read")).toMatchObject(options);
    await original.write("update", { patch: { locale: "en", hierarchical: false } });
    expect(await family.read("read")).toMatchObject({
      hierarchical: false,
      collections: ["posts"],
    });
  });
  it.each([true, false])(
    "keeps pending children linked after hierarchy is switched off (initial hierarchy %s)",
    async (hierarchical) => {
      const { session, get, queue } = setup();
      get.mockImplementation(async (path) => {
        if (path === "manifest") return { contentLocale: { defaultLocale: "en", implicit: true } };
        if (path === "taxonomies") return { taxonomies: [] };
        throw new ProviderError(404, "NOT_FOUND");
      });
      const root = await session({ kind: "Taxonomies" });
      const input = { name: "topics", locale: "en", label: "Topics", hierarchical };
      const key = await root.write("create", { input });
      const family = root.child("Taxonomy", key);
      const parentId = await family.write("createTerm", {
        input: { label: "Parent", locale: "en" },
      });
      if (!hierarchical)
        await family.write("update", { patch: { locale: "en", hierarchical: true } });
      const childId = await family.write("createTerm", {
        input: { label: "Child", locale: "en", parentId },
      });
      await family.write("update", { patch: { locale: "en", hierarchical: false } });
      const before = queue.submitAction.mock.calls.length;
      await expect(family.write("deleteTerm", { id: parentId })).rejects.toThrow("child terms");
      expect(queue.submitAction.mock.calls.length).toBe(before);
      await family.write("deleteTerm", { id: childId });
      await family.write("deleteTerm", { id: parentId });
    },
  );
  it("previews the flat default structure of a new family", async () => {
    const { session } = setup();
    const root = await session({ kind: "Taxonomies" });
    const id = await root.write("create", {
      input: { name: "topics", label: "Topics", locale: "en" },
    });
    expect(await root.child("Taxonomy", id).read("read")).toMatchObject({
      hierarchical: false,
      collections: [],
    });
  });
  it("blocks a translation behind deletion of any variant in its family only in the deleting chat", async () => {
    const { session, get, queue, actions } = setup();
    const row = {
      name: "topics",
      label: "News",
      locale: "en",
      id: "en1",
      translationGroup: "group",
    };
    const german = { ...row, locale: "de", id: "de1" };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies" ? taxonomyInventory([german], params) : { taxonomy: row },
    );
    const root = await session({ kind: "Taxonomies" }, "here");
    const other = await session({ kind: "Taxonomies" }, "other");
    const input = { name: "topics", locale: "fr", label: "Sujets", translationOf: german.id };
    const family = root.child("Taxonomy", "topics");
    const deleting = family.write("delete");
    const translating = root.write("create", { input });
    await deleting;
    await expect(translating).rejects.toThrow("pending taxonomy deletion");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    await other.write("create", { input });
    german.translationGroup = "new-family";
    await root.write("create", { input });
    await actions.reject(queue.submitAction.mock.calls.at(-1)![0]);
    german.translationGroup = "group";
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await root.write("create", { input });
  });
  it("checks a pending deletion even when the translation source has no saved ID", async () => {
    const { session, queue } = setup();
    const root = await session({ kind: "Taxonomies" });
    const input = { name: "topics", label: "Topics", locale: "en" };
    const key = await root.write("create", { input });
    await root.child("Taxonomy", key).write("delete");
    await expect(
      root.write("create", { input: { ...input, locale: "fr", translationOf: key } }),
    ).rejects.toThrow("pending taxonomy deletion");
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
  });
  it("refuses invalid taxonomy definitions before queuing or previewing any changes", async () => {
    const { session, queue, get } = setup();
    const root = await session({ kind: "Taxonomies" });
    const family = root.child("Taxonomy", "topics");
    const input = { name: "topics", label: "Topics", locale: "en" };
    for (const field of ["label", "labelSingular"])
      for (const value of ["", "   ", "x".repeat(201)]) {
        await expect(root.write("create", { input: { ...input, [field]: value } })).rejects.toThrow(
          "1 to 200",
        );
        await expect(
          family.write("update", { patch: { locale: "en", hierarchical: true, [field]: value } }),
        ).rejects.toThrow("1 to 200");
      }
    await expect(root.write("create", { input: { ...input, name: "Bad Name" } })).rejects.toThrow(
      "taxonomy name",
    );
    await expect(family.write("update", { patch: { locale: "bad locale" } })).rejects.toThrow(
      "taxonomy locale",
    );
    for (const collections of [["bad name"], Array(101).fill("posts")])
      await expect(
        family.write("update", { patch: { locale: "en", collections } }),
      ).rejects.toThrow("collection slugs");
    expect(get).not.toHaveBeenCalled();
    expect(queue.submitAction).not.toHaveBeenCalled();
    await root.write("create", { input: { ...input, label: "x".repeat(200) } });
  });
  it("creates a taxonomy through REST and resolves follow-up edits to the saved name", async () => {
    const { session, queue, actions, send, tool, get } = setup();
    get.mockImplementation(async (path) => {
      if (path === "taxonomies") return { taxonomies: [] };
      if (path === "content/posts") return { items: [] };
      if (!send.mock.calls.length) throw new ProviderError(404, "NOT_FOUND");
      return { taxonomy: { id: "definition-id" } };
    });
    const directory = await session({ kind: "Taxonomies" });
    const input = {
      name: "topics",
      label: "Topics",
      locale: "en",
      hierarchical: true,
      collections: ["posts"],
    };
    tool.mockRejectedValue(new Error("MCP disabled"));
    const key = await directory.write("create", { input });
    const family = directory.child("Taxonomy", key);
    await family.write("createTerm", { input: { label: "News" } });
    send
      .mockResolvedValueOnce({ taxonomy: { ...input, id: "definition-id" } })
      .mockResolvedValueOnce({ term: { id: "term-id" } });
    for (const [id] of queue.submitAction.mock.calls) await actions.apply(id);
    expect(send.mock.calls).toEqual([
      ["POST", "taxonomies", input, undefined],
      ["POST", "taxonomies/topics/terms", { label: "News" }, undefined],
    ]);
    expect(tool).not.toHaveBeenCalled();
  });
  it("rechecks hierarchy before applying and previewing moves, while allowing an explicit detach", async () => {
    const { session, get, send, queue, actions } = setup();
    const ref: Ref = { kind: "Taxonomy", id: "topics" };
    const family = await session(ref);
    const definition = { id: "family", hierarchical: false };
    const terms = [
      { id: "old", locale: "en", slug: "old" },
      { id: "new", locale: "en", slug: "new" },
      { id: "child", locale: "en", slug: "child", label: "Saved", parentId: "old" },
    ];
    get.mockImplementation(async (path) =>
      path === "taxonomies/topics"
        ? { taxonomy: definition }
        : path.endsWith("/child")
          ? { term: terms[2] }
          : { terms },
    );
    const move = () =>
      family.write("updateTerm", { id: "child", patch: { label: "Moved", parentId: "new" } });
    await expect(move()).rejects.toThrow("flat");
    await expect(
      family.write("createTerm", { input: { label: "New", parentId: "old" } }),
    ).rejects.toThrow("flat");
    expect(queue.submitAction).not.toHaveBeenCalled();
    definition.hierarchical = true;
    await move();
    expect(await family.read("listTerms")).toMatchObject([
      terms[0],
      terms[1],
      { id: "child", parentId: "new" },
    ]);
    definition.hierarchical = false;
    expect(await family.read("listTerms")).toMatchObject(terms);
    await expect(family.write("deleteTerm", { id: "old" })).rejects.toThrow("child terms");
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow("flat");
    expect(send).not.toHaveBeenCalled();
    await family.write("updateTerm", { id: "child", patch: { parentId: null } });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenLastCalledWith(
      "PUT",
      "taxonomies/topics/terms/child",
      { parentId: null },
      { locale: "en" },
    );
  });
  it("checks parent deletion across locales and the editing chat's earlier moves", async () => {
    const { session, get, queue, actions, send } = setup();
    const taxonomy: Ref = { kind: "Taxonomy", id: "topics" };
    const editing = await session(taxonomy, "editing");
    const other = await session(taxonomy, "other");
    const parent = { id: "en", translationGroup: "root", locale: "en", slug: "parent" };
    const child = {
      id: "fr",
      translationGroup: "child",
      parentId: "root",
      locale: "fr",
      slug: "enfant",
    };
    const terms = [parent, child];
    get.mockImplementation(termRoutes(terms));
    const remove = () => editing.write("deleteTerm", { id: "en" });
    await expect(remove()).rejects.toThrow("Move or remove child terms");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    await editing.write("updateTerm", { id: "fr", patch: { parentId: null } });
    await expect(other.write("deleteTerm", { id: "en" })).rejects.toThrow("every locale");
    await remove();
    const list = () => editing.read("listTerms", { options: { locale: "en" } });
    expect(await list()).toEqual([]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await list()).toMatchObject([{ id: "en" }]);
    await expect(actions.apply(queue.submitAction.mock.calls[1][0], "editing")).rejects.toThrow(
      "every locale",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("checks remaining child translations and provisional rows even before they have slugs", async () => {
    const { session, get, queue, actions, send } = hierarchicalTerms();
    const family = await session({ kind: "Taxonomy", id: "topics" });
    const parent = { id: "parent", locale: "en", slug: "parent" };
    const children = ["en", "fr"].map((locale) => ({
      id: locale,
      slug: "child",
      translationGroup: "child",
      locale,
      parentId: "parent",
    }));
    get.mockImplementation(termRoutes([parent, ...children]));
    const remove = (id: string) => family.write("deleteTerm", { id });
    await remove("en");
    await expect(remove("parent")).rejects.toThrow("child terms");
    await remove("fr");
    const provisional = await family.write("createTerm", {
      input: { label: "New", parentId: "parent" },
    });
    await expect(remove("parent")).rejects.toThrow("child terms");
    await remove(provisional);
    await remove("parent");
    expect(await family.read("listTerms")).toEqual([]);
    const deletion = queue.submitAction.mock.calls.at(-1)![0];
    get.mockImplementation(async (path) =>
      path.endsWith("/parent") ? { term: parent } : { terms: [parent] },
    );
    await actions.apply(deletion);
    expect(send).toHaveBeenCalledWith("DELETE", "taxonomies/topics/terms/parent", undefined, {
      locale: "en",
    });
  });
  it("explains the site-wide effect of deleting the final localized term", async () => {
    const { session, queue, get } = setup();
    get.mockImplementation(termRoutes([{ id: "term", slug: "term", locale: "en" }]));
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    await taxonomy.write("deleteTerm", { id: "term" });
    const description = queue.submitAction.mock.calls[0][1];
    expect(description.autoApprovable).toBe(false);
    expect(JSON.stringify(description)).toContain("last locale variant");
    expect(JSON.stringify(description)).toContain("including on published entries");
  });
  it("moves every variant when adding a translation under a different parent", async () => {
    const { session, get, tool, queue, actions } = hierarchicalTerms();
    const ref: Ref = { kind: "Taxonomy", id: "topics" };
    const editing = await session(ref, "editing");
    const other = await session(ref, "reading");
    const en = {
      id: "child-en",
      translationGroup: "child",
      parentId: "old",
      label: "News",
      locale: "en",
    };
    const siblings = [
      { id: "first", parentId: "new", label: "Z", locale: "en" },
      { id: "second", parentId: "new", label: "A", locale: "en" },
    ];
    const terms = [
      en,
      ...siblings,
      { id: "new-en", translationGroup: "new", label: "World", locale: "en" },
      { id: "new-fr", translationGroup: "new", label: "Monde", locale: "fr" },
    ];
    get.mockImplementation(async (_, params) => ({
      terms: terms.filter((term) => !params?.locale || term.locale === params.locale),
    }));
    const id = await editing.write("createTerm", {
      input: {
        translationOf: en.id,
        slug: "actu",
        label: "Actu",
        locale: "fr",
        parentId: "new-fr",
      },
    });
    const options = { locale: "en", parentId: "new-en" };
    expect(await editing.read("listTerms", { options })).toMatchObject([
      ...siblings,
      { id: en.id, parentId: "new" },
    ]);
    expect(await other.read("listTerms", { options })).toEqual(siblings);
    expect(
      await editing.read("listTerms", {
        options: { locale: "fr", parentId: "new", search: "Actu" },
      }),
    ).toMatchObject([{ id, parentId: "new" }]);
    const saved = await editing.read("termTranslations", { id: en.id });
    expect(saved).toMatchObject([
      { id: en.id, parentId: "new" },
      { id, parentId: "new" },
    ]);
    expect(await editing.read("termTranslations", { id })).toEqual(saved);
    expect(tool).not.toHaveBeenCalled();
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toContain(
      requirements(origin, [["term-list", "topics"]])[0],
    );
    expect(JSON.stringify(queue.authorizeObservation.mock.calls)).not.toContain(id);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await editing.read("listTerms", { options })).toEqual(siblings);
    await expect(editing.read("termTranslations", { id })).rejects.toThrow("Wait for EmDash");
  });
  it("keeps a provisional translation group local until a saved variant exists", async () => {
    const { session, get, tool, queue } = hierarchicalTerms();
    get.mockResolvedValue({ terms: [] });
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    const sourceId = await taxonomy.write("createTerm", {
      input: { locale: "en", label: "News", slug: "news" },
    });
    const translatedId = await taxonomy.write("createTerm", {
      input: { locale: "fr", label: "Actu", slug: "actu", translationOf: sourceId },
    });
    for (const id of [sourceId, translatedId])
      expect(await taxonomy.read("termTranslations", { id })).toMatchObject([
        { id: sourceId },
        { id: translatedId },
      ]);
    expect(tool).not.toHaveBeenCalled();
    expect(JSON.stringify(queue.authorizeObservation.mock.calls)).not.toContain("pending:");
  });
  it("keeps provider locale aliases and pending term parents through previews", async () => {
    const { session, get } = hierarchicalTerms();
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    const child = { id: "child", slug: "enfant", label: "Enfant", locale: "fr", parentId: null };
    const sibling = { ...child, id: "other", slug: "other", label: "Other", locale: "en" };
    get.mockImplementation(async (path, params) => {
      if (path.endsWith("/enfant")) return { term: child };
      if (path.endsWith("/other")) return { term: sibling };
      if (path === "manifest") throw new ProviderError(403, "FORBIDDEN");
      return {
        terms: [child, sibling].filter(
          (row) => !params?.locale || row.locale === String(params.locale).toLowerCase(),
        ),
      };
    });
    const options = { locale: "FR" };
    expect(await taxonomy.read("listTerms", { options })).toEqual([child]);
    const parent = await taxonomy.write("createTerm", {
      input: { label: "Parent", slug: "parent", locale: "fr" },
    });
    await taxonomy.write("updateTerm", {
      id: "child",
      patch: { label: "Après", parentId: parent },
    });
    expect(await taxonomy.read("listTerms", { options: { ...options, parentId: parent } })).toEqual(
      [{ ...child, label: "Après", parentId: parent }],
    );
    expect(await taxonomy.read("getTerm", { slug: "other", locale: "en" })).toEqual(sibling);
    expect(await taxonomy.read("termTranslations", { id: "other" })).toEqual([sibling]);
  });
  it("matches a child term using either the parent row or its translation group", async () => {
    const { session, get } = setup();
    const taxonomy = await session({ kind: "Taxonomy", id: "topics" });
    const child = { id: "child-fr", slug: "child", locale: "fr", parentId: "group-1" };
    get.mockResolvedValue({
      terms: [{ id: "parent-fr", translationGroup: "group-1", children: [child] }],
    });
    for (const parentId of ["parent-fr", "group-1"])
      expect(await taxonomy.read("listTerms", { options: { locale: "fr", parentId } })).toEqual([
        child,
      ]);
  });
  it.each(["createDraft", "update"] as const)(
    "uses the built-in Markdown tool once when plugin schemas overflow discovery for %s",
    async (method) => {
      const { session, api, get, tool, send, queue, actions } = setup();
      const fields = [{ type: "portableText", slug: "body", translatable: true }];
      get.mockImplementation(async (path) =>
        path.startsWith("schema/") ? { item: { ...model, fields } } : { item: story, _rev: "1" },
      );
      api.tools = vi.fn().mockRejectedValue(new McpResponseLimitError("tools/list", "limit"));
      const posts = await session({ kind: "Collection", id: "posts" });
      const input = { fields: { body: "**Markdown**" } };
      if (method === "createDraft") await posts.write(method, { input });
      else await posts.child("Entry", story.id).write(method, { revision: "1", changes: input });
      tool.mockRejectedValueOnce(new Error("lost reply"));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.outcomeUnknown).toBe(true);
      expect(tool).toHaveBeenCalledExactlyOnceWith(
        method === "createDraft" ? "content_create" : "content_update",
        expect.objectContaining({ data: input.fields }),
        true,
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(["createDraft", "update"] as const)(
    "keeps approved Markdown %s pending across a discovery outage",
    async (method) => {
      const { session, api, get, tool, send, queue, actions } = setup();
      const fields = [{ type: "portableText", slug: "body", translatable: true }];
      get.mockImplementation(async (path) =>
        path.startsWith("schema/") ? { item: { ...model, fields } } : { item: story, _rev: "1" },
      );
      const name = method === "createDraft" ? "content_create" : "content_update";
      const list = vi.fn<Source["tools"]>().mockResolvedValue([{ name }]);
      api.tools = list;
      const posts = await session({ kind: "Collection", id: "posts" });
      const input = { fields: { body: "**Markdown**" } };
      if (method === "createDraft") await posts.write(method, { input });
      else await posts.child("Entry", story.id).write(method, { revision: "1", changes: input });
      const id = queue.submitAction.mock.calls[0][0];
      list.mockRejectedValueOnce(new Error("temporary discovery failure"));
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      expect(tool).not.toHaveBeenCalled();
      tool.mockResolvedValue({ item: { ...story, data: input.fields }, _rev: "2" });
      await actions.apply(id);
      expect(tool).toHaveBeenCalledExactlyOnceWith(
        name,
        expect.objectContaining({ data: input.fields }),
        true,
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("uses REST for ordinary fields when discovery is temporarily unavailable", async () => {
    const { session, api, send, tool, queue, actions } = setup();
    api.tools = vi.fn().mockRejectedValue(new Error("outage"));
    const posts = await session({ kind: "Collection", id: "posts" });
    await posts.write("createDraft", { input: { fields: { title: "News" } } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(tool).not.toHaveBeenCalled();
  });
  it("rejects Markdown before queuing REST-only creates and updates with known Portable Text fields", async () => {
    const { session, api, get, queue } = setup();
    const fields = [{ type: "portableText", slug: "body", translatable: true }];
    get.mockImplementation(async (path) =>
      path.startsWith("schema/") ? { item: { ...model, fields } } : { item: story, _rev: "1" },
    );
    const posts = await session({ kind: "Collection", id: "posts" });
    const input = { fields: { body: "Markdown" } };
    await expect(posts.write("createDraft", { input })).rejects.toThrow("Portable Text array");
    api.tools = async () => [{ name: "content_create" }, { name: "content_update" }];
    await expect(
      posts.write("createDraft", { input: { ...input, createdAt: "2026-01-01T00:00:00Z" } }),
    ).rejects.toThrow("Portable Text array");
    await expect(
      posts.write("createDraft", { input: { ...input, references: { links: [] } } }),
    ).rejects.toThrow("Portable Text array");
    await expect(
      posts
        .child("Entry", story.id)
        .write("update", { revision: "1", changes: { ...input, slug: null } }),
    ).rejects.toThrow("Portable Text array");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await posts.write("createDraft", { input });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("uses MCP for nested Markdown in current and retained block types, including the single-type shorthand", async () => {
    const { api, session, queue, actions, get, send, tool } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const entry = posts.child("Entry", story.id);
    const blocks = {
      type: "blocks",
      slug: "sections",
      validation: { allowedTypes: ["banner"] },
      blockTypes: [
        {
          slug: "banner",
          currentVersion: 2,
          versions: [
            { version: 1, fields: [{ slug: "old", type: "portableText" }] },
            {
              version: 2,
              fields: [
                { slug: "body", type: "portableText" },
                { slug: "label", type: "text" },
              ],
            },
          ],
        },
      ],
    };
    get.mockImplementation(async (path) =>
      path.startsWith("schema/")
        ? { item: { ...model, fields: [blocks] } }
        : { item: story, _rev: "1" },
    );
    const fields = {
      sections: [
        { _key: "x", body: "**New**" },
        { _type: "banner", _key: "y", _version: 1, old: "**Old**" },
      ],
    };
    const change = { revision: "1", changes: { fields } };
    await expect(entry.write("update", change)).rejects.toThrow("Portable Text array");
    await expect(posts.write("createDraft", { input: { fields } })).rejects.toThrow(
      "Portable Text array",
    );
    api.tools = async () => [{ name: "content_create" }, { name: "content_update" }];
    await expect(
      entry.write("update", { revision: "1", changes: { fields, slug: null } }),
    ).rejects.toThrow("Portable Text array");
    expect(queue.submitAction).not.toHaveBeenCalled();
    tool.mockResolvedValue({ item: story, _rev: "1" });
    await entry.write("update", change);
    await expect(entry.read("compare")).rejects.toThrow(
      "Portable Text is unavailable for pending fields sections",
    );
    expect(await entry.read("read", { options: { richText: "markdown" } })).toMatchObject({
      fields,
    });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(tool).toHaveBeenCalledWith(
      "content_update",
      expect.objectContaining({ data: fields }),
      true,
    );
    const id = await posts.write("createDraft", { input: { fields } });
    const pending = posts.child("Entry", id);
    await expect(pending.read("compare")).rejects.toThrow("pending fields sections");
    const { revision } = await pending.read<{ revision: string }>("read", {
      options: { richText: "markdown" },
    });
    await expect(
      pending.write("update", { revision, changes: { fields, slug: null } }),
    ).rejects.toThrow("Portable Text array");
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(tool).toHaveBeenCalledWith(
      "content_create",
      expect.objectContaining({ data: fields }),
      true,
    );
    expect(send).not.toHaveBeenCalled();
    const native = { sections: [{ _type: "banner", label: "title", body: [] }] };
    await entry.write("update", { revision: "1", changes: { fields: native } });
    await expect(entry.read("read", { options: { richText: "markdown" } })).rejects.toThrow(
      "Markdown is unavailable",
    );
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "content/posts/en1",
      expect.objectContaining({ data: native }),
      undefined,
    );
  });
  it("reviews cleared or partially removed Portable Text and allows a keyed edit", async () => {
    const { alternativeEdit, queue, get, api } = setup();
    api.tools = async () => [{ name: "content_update" }];
    const block = { _type: "block", _key: "saved" };
    const embed = { _type: "image", _key: "picture" };
    const current = { ...story, data: { body: [block, embed] } };
    const fields = [{ type: "portableText", slug: "body", translatable: true }];
    get.mockImplementation(async (path) =>
      path.startsWith("schema/") ? { item: { ...model, fields } } : { item: current, _rev: "1" },
    );
    for (const body of [[], "  ", "Updated body", [block], [block, embed]])
      await alternativeEdit({ fields: { body } });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
  });
  it("checks historical translation summaries against the menu inventory even after a variant is gone", async () => {
    const { session, api, get, tool, queue } = setup();
    const layout = await session({ kind: "Layout" });
    const saved = { name: "main", id: "en", label: "Menu", locale: "en" };
    tool.mockResolvedValue({ translations: [saved, { ...saved, id: "fr", locale: "fr" }] });
    expect(await layout.read("menuTranslations", { id: "en" })).toHaveLength(2);
    const observed = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
    expect(observed).toEqual(requirements(origin, [["menus"]]));
    get.mockResolvedValue({ items: [saved] });
    expect(await canRead(api, observed)).toEqual([true]);
    get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, observed)).toEqual([false]);
  });
  it("uses the saved menu locale for provisional handles and their queued edits only", async () => {
    const { session, queue, get, send, actions } = setup();
    const layout = await session({ kind: "Layout" });
    const input = { name: "main", label: "Accueil", locale: "FR" };
    const created = { ...input, id: "menu-fr", locale: "fr" };
    const id = await layout.write("createMenu", { input });
    const handle = layout.child("Menu", id, input.locale);
    await handle.write("rename", { label: "Navigation" });
    send.mockResolvedValueOnce(created);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue({ ...created, items: [] });
    expect(await handle.read("read")).toMatchObject({ locale: "fr", label: "Navigation" });
    expect(get).toHaveBeenCalledWith("menus/main", { locale: "fr" });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenLastCalledWith(
      "PUT",
      "menus/main",
      { label: "Navigation" },
      { locale: "fr" },
    );
    const pinned = await session({ kind: "Menu", id: "main", locale: "FR", pin: created.id });
    await expect(pinned.read("read")).rejects.toThrow("locale changed");
    expect(get).toHaveBeenLastCalledWith("menus/main", { locale: "FR" });
  });
  it("reviews creation of localized navigation that may displace a fallback menu", async () => {
    const { session, queue } = setup();
    const layout = await session({ kind: "Layout" });
    await layout.write("createMenu", {
      input: { name: "primary", locale: "fr", label: "Principal" },
    });
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(false);
    expect(JSON.stringify(queue.submitAction.mock.calls[0][1])).toContain("fallback navigation");
    expect(verdict({ kind: "Layout" }, "createMenu", {}, false)).toBe(false);
  });
  it("classifies a keyed block by its saved version and sends that version to the MCP converter", async () => {
    const { api, session, queue, actions, get, tool, send } = setup();
    const entry = await session(collectionEntry);
    api.tools = async () => [{ name: "content_update" }];
    const versions = [
      {
        version: 1,
        fields: [
          { slug: "body", type: "text" },
          { slug: "copy", type: "portableText" },
        ],
      },
      {
        version: 2,
        fields: [
          { slug: "body", type: "portableText" },
          { slug: "copy", type: "text" },
        ],
      },
    ];
    const fields = [
      {
        slug: "sections",
        type: "blocks",
        validation: { allowedTypes: ["box"] },
        blockTypes: [{ slug: "box", currentVersion: 2, versions }],
      },
    ];
    const saved = {
      ...story,
      data: { sections: [{ _type: "box", _key: "box1", _version: 1, body: "Plain" }] },
    };
    get.mockImplementation(async (path) =>
      path.startsWith("schema/") ? { item: { ...model, fields } } : { item: saved, _rev: "1" },
    );
    const patch = { _key: "box1", body: "**Still plain**" };
    const update = (block: Data) =>
      entry.write("update", { revision: "1", changes: { fields: { sections: [block] } } });
    await update(patch);
    expect(await entry.read("read")).toMatchObject({ fields: { sections: [patch] } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledOnce();
    expect(tool).not.toHaveBeenCalled();
    const rich = { ...patch, copy: "**Formatted**" };
    await update(rich);
    await expect(entry.read("compare")).rejects.toThrow("pending fields sections");
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(tool).toHaveBeenCalledWith(
      "content_update",
      expect.objectContaining({ data: { sections: [{ ...rich, _version: 1 }] } }),
      true,
    );
  });
  it("rechecks retained blocks for nested removals during approval and apply", async () => {
    const { alternativeEdit, queue, actions, get, send } = setup();
    const span = { _key: "text", _type: "span", text: "Keep me" };
    const paragraph = { _key: "p", _type: "block", children: [span] };
    const image = { _key: "asset", _type: "image", src: "photo" };
    const body: Data[] = [paragraph, image];
    const block = { _key: "card", _type: "card", _version: 1, body };
    const current = { ...story, data: { cards: [block] } };
    const fields = [
      {
        slug: "cards",
        type: "blocks",
        blockTypes: [
          {
            slug: "card",
            currentVersion: 1,
            versions: [{ version: 1, fields: [{ slug: "body", type: "portableText" }] }],
          },
        ],
      },
    ];
    get.mockImplementation(async (path) =>
      path.startsWith("schema/") ? { item: { ...model, fields } } : { item: current, _rev: "1" },
    );
    for (const replacement of [
      undefined,
      [],
      [paragraph],
      [{ ...paragraph, children: [] }, image],
      [image, { ...paragraph, children: [{ ...span, text: "Edited" }] }],
    ]) {
      const next = {
        _key: "card",
        _type: "card",
        ...(replacement !== undefined && { body: replacement }),
      };
      await alternativeEdit({ fields: { cards: [next] } });
    }
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    body.push({ _key: "extra", _type: "image" });
    await expect(actions.apply(queue.submitAction.mock.calls[4][0], "variant-4")).rejects.toThrow(
      "now requires manual review",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["image", "file"])(
    "requires review when a retained block drops a saved %s",
    async (type) => {
      const { alternativeEdit, queue, get, send, actions } = setup();
      const media: Data = { id: "asset", filename: "asset.bin" };
      if (type === "image") media.darkVariant = { id: "dark" };
      const card = { _key: "one", _type: "card", _version: 1 };
      let block: Data = { ...card, asset: media };
      const definition = {
        slug: "cards",
        type: "blocks",
        blockTypes: [
          {
            slug: "card",
            currentVersion: 1,
            versions: [{ version: 1, fields: [{ slug: "asset", type }] }],
          },
        ],
      };
      get.mockImplementation(async (path) =>
        path.startsWith("schema/")
          ? { item: { ...model, fields: [definition] } }
          : { item: { ...story, data: { cards: [block] } }, _rev: "1" },
      );
      const keep = { ...card, asset: { ...media }, title: "New" };
      const write = (next: Data) => alternativeEdit({ fields: { cards: [next] } });
      for (const next of [
        card,
        { ...card, asset: null },
        { ...card, asset: { ...media, id: "another" } },
        keep,
      ])
        await write(next);
      expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      if (type === "image") {
        await write({ ...card, asset: { id: "asset", filename: "asset.bin" } });
        expect(queue.submitAction.mock.calls.at(-1)?.[1].autoApprovable).toBe(false);
      }
      block = { ...card, asset: { ...media, id: "replaced" } };
      await expect(actions.apply(queue.submitAction.mock.calls[3][0], "variant-3")).rejects.toThrow(
        "manual review",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("requires review to remove saved blocks while allowing edits that preserve keys", async () => {
    const { alternativeEdit, queue, get } = setup();
    const first = { _key: "first", _type: "intro" };
    const second = { _key: "second", _type: "copy" };
    const current = { ...story, data: { blocks: [first, second] } };
    const fields = [{ type: "blocks", slug: "blocks", translatable: true }];
    get.mockImplementation(async (path) =>
      path.startsWith("schema/") ? { item: { ...model, fields } } : { item: current, _rev: "1" },
    );
    for (const blocks of [[], [second], [second, { ...first, title: "Edited" }]])
      await alternativeEdit({ fields: { blocks } });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      false,
      true,
    ]);
  });
  it.each([
    ["Menu", "menus", "createMenu", { name: "tools", label: "Tools", locale: "en" }],
    ["Section", "sections", "createSection", { slug: "intro", title: "Intro", content: [] }],
    ["WidgetArea", "widget-areas", "createWidgetArea", { name: "footer", label: "Footer" }],
  ] as const)(
    "observes only the directory for a provisional %s",
    async (kind, folder, method, input) => {
      const { session, queue } = setup();
      const layout = await session({ kind: "Layout" });
      const id = await layout.write(method, { input });
      const local = layout.child(kind, id, kind === "Menu" ? "en" : undefined);
      expect(await local.read("read")).toMatchObject({ ...input, id });
      const desc = queue.authorizeObservation.mock.calls.at(-1)![0];
      expect(desc.subresources).toEqual(
        requirements(origin, [kind === "Menu" ? [folder, "en"] : [folder]]),
      );
      expect(desc.containsRestrictedData).toBe(false);
    },
  );
  it.each([
    ["listMenus", "menus", { id: "m", name: "main", label: "Main", locale: "en" }],
    ["listWidgetAreas", "widget-areas", { name: "footer", label: "Footer" }],
  ] as const)(
    "authorizes %s summaries through the inventory even after deletion",
    async (method, path, summary) => {
      const { session, api, queue, get } = setup();
      const layout = await session({ kind: "Layout" });
      const menu = method === "listMenus";
      get.mockResolvedValueOnce({
        items: [{ id: "area", ...summary, itemCount: 5, widgets: [{}] }],
      });
      expect(await layout.read(method, menu ? { locale: "en" } : {})).toEqual([summary]);
      const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
      expect(observed).toEqual(requirements(origin, [menu ? [path, "en"] : [path]]));
      if (menu) get.mockResolvedValueOnce({ items: [] });
      else vi.mocked(api.binary).mockResolvedValueOnce(new Response());
      expect(await canRead(api, observed)).toEqual([true]);
      if (menu) expect(get).toHaveBeenLastCalledWith(path, { locale: "en" });
      else expect(api.binary).toHaveBeenCalledWith(path);
      (menu ? get : vi.mocked(api.binary)).mockRejectedValueOnce(
        new ProviderError(403, "FORBIDDEN"),
      );
      expect(await canRead(api, observed)).toEqual([false]);
    },
  );
  it("copies a nested menu in parent-first order while preserving sibling order", async () => {
    const { session, get, tool, queue, actions } = setupMenu();
    const sourceMenu = await session({ kind: "Menu", id: "source", locale: "en" });
    const destination = await session({ kind: "Menu", id: "main", locale: "en" });
    const items = [
      { id: "a", parentId: "b" },
      { id: "other", parentId: null },
      { id: "b", parentId: "root" },
      { id: "sibling", parentId: "root" },
      { id: "root", parentId: null },
    ].map((item, sortOrder) => ({
      ...item,
      sortOrder,
      label: item.id,
      type: "custom",
      customUrl: "/" + item.id,
    }));
    get.mockImplementation(async (path) =>
      path === "menus/source"
        ? { id: "from", name: "source", locale: "en", items }
        : { id: "nav", name: "main", locale: "en", items: [] },
    );
    const saved = await sourceMenu.read<{ items: Data[] }>("read");
    await destination.write("replaceItems", {
      items: saved.items,
      expectedItemsVersion: (await destination.read<Data>("read")).itemsVersion,
    });
    const [id, review] = queue.submitAction.mock.calls[0];
    expect(JSON.stringify(review)).toContain("parentIndex");
    await actions.apply(id);
    expect(tool.mock.calls[0][1].items).toEqual([
      { label: "other", type: "custom", customUrl: "/other" },
      { label: "root", type: "custom", customUrl: "/root" },
      { label: "b", type: "custom", customUrl: "/b", parentIndex: 1 },
      { label: "sibling", type: "custom", customUrl: "/sibling", parentIndex: 1 },
      { label: "a", type: "custom", customUrl: "/a", parentIndex: 2 },
    ]);
  });
  it("requires a complete destination for every replacement, addition and link change", async () => {
    const { session, queue, get, actions, tool } = setupMenu();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    get.mockResolvedValue({ id: "nav", name: "main", locale: "en", items: [] });
    const { itemsVersion } = await menu.read<Data>("read");
    const archive = { label: "News", type: "collection", referenceCollection: "posts" };
    for (const link of [
      { type: "collection" },
      { type: "collection", referenceId: "a" },
      { type: "collection", referenceCollection: " " },
      { type: "collection", referenceCollection: "posts", referenceId: " " },
      { type: "page", referenceId: "" },
      { type: "post" },
      { type: "taxonomy" },
      { type: "custom" },
      { type: "custom", url: " " },
      { type: "custom", url: "//example.net" },
    ]) {
      const item = { label: "Link", ...link };
      await expect(
        menu.write("replaceItems", { items: [archive, item], expectedItemsVersion: itemsVersion }),
      ).rejects.toThrow("menu destination");
      await expect(menu.write("addItem", { item })).rejects.toThrow("menu destination");
      await expect(menu.write("updateItem", { id: "link", patch: { link } })).rejects.toThrow(
        "menu destination",
      );
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    const items = [
      archive,
      { ...archive, referenceId: "article" },
      { label: "Tip", type: "custom", url: "#tip" },
    ];
    await menu.write("replaceItems", { items, expectedItemsVersion: itemsVersion });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(tool.mock.calls[0][1].items).toEqual([
      archive,
      items[1],
      { label: "Tip", type: "custom", customUrl: "#tip" },
    ]);
  });
  it("retains saved custom headings without accepting an incomplete new link", async () => {
    const { session, get, actions, tool, queue, send } = setupMenu();
    const heading = {
      id: "heading",
      label: "Topics",
      parentId: null,
      type: "custom",
      customUrl: null,
    };
    const child = { ...heading, id: "a", label: "A", parentId: "heading", customUrl: "/a" };
    get.mockImplementation(async (path) =>
      path === "menus/main"
        ? { id: "nav", name: "main", locale: "en", items: [heading, child] }
        : { id: "copy", name: "copy", locale: "en", items: [] },
    );
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const copy = await session({ kind: "Menu", id: "copy", locale: "en" });
    const { items } = await menu.read<{ items: Data[] }>("read");
    expect(items[0]).toMatchObject({ url: "#" });
    await copy.write("replaceItems", {
      items,
      expectedItemsVersion: (await copy.read<Data>("read")).itemsVersion,
    });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(tool.mock.calls[0][1].items).toEqual([
      { label: "Topics", type: "custom", customUrl: "#" },
      { label: "A", type: "custom", customUrl: "/a", parentIndex: 0 },
    ]);
    await deleteMenuItem(menu, "heading");
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send.mock.calls[0][0]).toBe("DELETE");
  });
  it("checks menu item edits against this chat's pending subtree deletion", async () => {
    const { session, get, queue } = setup();
    const ref = { kind: "Menu", id: "main", locale: "en" } as const;
    const menu = await session(ref, "edit");
    const other = await session(ref, "other");
    const root = { id: "root", parentId: null, type: "custom", label: "Home", customUrl: "/" };
    const child = { ...root, id: "child", parentId: "root" };
    get.mockResolvedValue({ id: "nav", name: "main", locale: "en", items: [root, child] });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    queue.submitAction.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const deletion = deleteMenuItem(menu, "root");
    const args = { id: "child", patch: { label: "Changed" } };
    await entered.promise;
    try {
      await expect(menu.write("updateItem", args)).rejects.toThrow(/menu item/);
    } finally {
      release.resolve();
      await deletion;
    }
    await expect(menu.write("updateItem", args)).rejects.toThrow("missing");
    await expect(menu.write("updateItem", { ...args, id: "root" })).rejects.toThrow("missing");
    await other.write("updateItem", args);
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
  });
  it("refuses incomplete, ambiguous and cyclic menu trees before approval", async () => {
    const { session, queue, get } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const root = { id: "root", label: "Root", type: "custom", url: "/" };
    const child = { ...root, id: "child", parentId: "root" };
    for (const items of [
      [child],
      [root, root],
      [{ ...root, parentId: "child" }, child],
      [root, { ...child, parentIndex: 1 }],
      [{ ...root, parentIndex: 0 }],
    ]) {
      await expect(menu.write("replaceItems", { items })).rejects.toThrow(/menu/i);
    }
    expect(get).not.toHaveBeenCalled();
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("copies a nullable saved menu link through both item creation and MCP replacement", async () => {
    const { session, get, send, tool, queue, actions } = setupMenu();
    const sourceMenu = await session({ kind: "Menu", id: "source", locale: "en" });
    const destination = await session({ kind: "Menu", id: "main", locale: "en" });
    const row = {
      id: "original",
      parentId: null,
      sortOrder: 0,
      label: "News",
      type: "custom",
      customUrl: "/news",
      referenceId: null,
      referenceCollection: null,
      target: null,
      titleAttr: null,
      cssClasses: null,
    };
    get.mockImplementation(async (path) =>
      path === "menus/source"
        ? { id: "from", name: "source", locale: "en", items: [row] }
        : { id: "nav", name: "main", locale: "en", items: [] },
    );
    const { items } = await sourceMenu.read<{ items: Data[] }>("read");
    expect(items).toStrictEqual([
      {
        id: "original",
        parentId: null,
        sortOrder: 0,
        label: "News",
        type: "custom",
        url: "/news",
        subtreeVersion: expect.any(String),
      },
    ]);
    await destination.write("addItem", { item: items[0] });
    send.mockResolvedValueOnce({ item: { id: "added" } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    const expected = { label: "News", type: "custom", customUrl: "/news" };
    expect(send.mock.calls[0][2]).toEqual(expected);
    await destination.write("replaceItems", {
      items,
      expectedItemsVersion: (await destination.read<Data>("read")).itemsVersion,
    });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(tool).toHaveBeenCalledWith(
      "menu_set_items",
      { name: "main", locale: "en", items: [expected] },
      true,
    );
  });
  it("previews a child with the saved parent ID after approving just the parent", async () => {
    const { session, get, send, queue, actions } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const info = { id: "nav", name: "main", locale: "en" };
    const item = { type: "custom", label: "Products", url: "/products" };
    get.mockResolvedValue({ ...info, items: [] });
    const parent = await menu.write("addItem", { item });
    const child = await menu.write("addItem", {
      item: { ...item, label: "Child" },
      parentId: parent,
    });
    send.mockResolvedValueOnce({ item: { id: "saved" } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue({
      ...info,
      items: [{ ...item, id: "saved", parentId: null, sortOrder: 0 }],
    });
    expect(await menu.read("read")).toMatchObject({
      items: [{ id: "saved" }, { id: child, parentId: "saved" }],
    });
  });
  it.each(["item", "parent", "pending deletion"])(
    "skips an entire stale menu reorder after a missing %s",
    async (missing) => {
      const { session, get, queue, send, actions } = setup();
      const menu = await session({ kind: "Menu", id: "main", locale: "en" });
      const parent = { id: "p", type: "custom", parentId: null, sortOrder: 0 };
      const child = { ...parent, id: "child", parentId: "p" };
      const other = { ...parent, id: "other", sortOrder: 1 };
      const row = { id: "nav", name: "main", locale: "en", items: [parent, child, other] };
      get.mockResolvedValue(row);
      if (missing === "pending deletion") await deleteMenuItem(menu, "other");
      const sibling =
        missing === "parent"
          ? { id: "p", parentId: "other", sortOrder: 1 }
          : { id: "other", parentId: null, sortOrder: 0 };
      const request = menu.write("reorder", {
        items: [{ id: "child", parentId: null, sortOrder: 3 }, sibling],
      });
      if (missing === "pending deletion") await expect(request).rejects.toThrow("missing");
      else await request;
      const reorder = queue.submitAction.mock.calls.at(-1)![0];
      if (missing !== "pending deletion") get.mockResolvedValue({ ...row, items: [parent, child] });
      expect(await menu.read("read")).toMatchObject({ items: [parent, child] });
      await deleteMenuItem(menu, "p");
      expect(await menu.read("read")).toMatchObject({ items: [] });
      if (missing !== "pending deletion") {
        const { failed } = await actions.applyResult(reorder);
        expect(failed).toMatchObject({
          retryable: false,
          message: expect.stringContaining("missing"),
        });
        expect(send).not.toHaveBeenCalled();
      }
    },
  );
  it.each(["self", "ancestor", "rotation"])(
    "checks the final menu parent graph for %s moves",
    async (kind) => {
      const { session, get, queue, send, actions } = setup();
      const menu = await session({ kind: "Menu", id: "main", locale: "en" });
      const root = { id: "root", type: "custom", parentId: null, sortOrder: 0 };
      const middle = { ...root, id: "middle", parentId: root.id };
      const leaf = { ...root, id: "leaf", parentId: middle.id };
      const other = { ...root, id: "other", sortOrder: 1 };
      const saved = [root, middle, leaf, other];
      get.mockResolvedValue({ id: "nav", name: "main", locale: "en", items: saved });
      const items = [
        { id: "other", parentId: null, sortOrder: 3 },
        { id: root.id, parentId: kind === "self" ? root.id : leaf.id, sortOrder: 2 },
      ];
      if (kind === "rotation")
        await menu.write("reorder", {
          items: [...items, { id: leaf.id, parentId: null, sortOrder: 1 }],
        });
      else await expect(menu.write("reorder", { items })).rejects.toThrow("cycle");
      const result = await menu.read<{ items: Data[] }>("read");
      if (kind === "rotation") {
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
        expect(result.items).toMatchObject([
          middle,
          { ...leaf, parentId: null, sortOrder: 1 },
          items[1],
          items[0],
        ]);
        expect(failed).toBeUndefined();
        expect(send).toHaveBeenCalledTimes(1);
      } else {
        expect(result.items).toMatchObject(saved);
        expect(queue.submitAction).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
      }
    },
  );
  it("checks a menu move against pending links and rechecks newly introduced cycles at dispatch", async () => {
    const { session, get, actions, send, queue } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const root = { id: "root", parentId: null, sortOrder: 0 };
    const child = { id: "child", parentId: null, sortOrder: 1 };
    const saved = { id: "nav", name: "main", locale: "en", items: [root, child] };
    get.mockResolvedValue(saved);
    await expect(
      menu.write("reorder", { items: [{ ...child, parentId: "unknown" }] }),
    ).rejects.toThrow("missing");
    await menu.write("reorder", { items: [{ ...child, parentId: "root" }] });
    await expect(
      menu.write("reorder", { items: [{ ...root, parentId: "child" }] }),
    ).rejects.toThrow("cycle");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    get.mockResolvedValue({ ...saved, items: [{ ...root, parentId: "child" }, child] });
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed).toMatchObject({ retryable: false, message: expect.stringContaining("cycle") });
    expect(send).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    "checks concurrent moves in branch order when the first is accepted = %s",
    async (accepted) => {
      const { session, get, queue } = setup();
      const ref = { kind: "Menu", id: "main", locale: "en" } as const;
      const first = await session(ref, "edit");
      const second = await session(ref, "edit");
      const row = {
        id: "nav",
        name: "main",
        locale: "en",
        items: [
          { id: "a", parentId: null },
          { id: "b", parentId: null },
        ],
      };
      get.mockResolvedValue(row);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      queue.submitAction.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        if (!accepted) throw new Error("Declined");
      });
      const moving = first.write("reorder", { items: [{ id: "a", parentId: "b", sortOrder: 0 }] });
      await entered.promise;
      const reverse = second.write("reorder", {
        items: [{ id: "b", parentId: "a", sortOrder: 0 }],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(get).toHaveBeenCalledTimes(1);
      release.resolve();
      if (accepted) {
        await moving;
        await expect(reverse).rejects.toThrow("cycle");
        expect(queue.submitAction).toHaveBeenCalledTimes(1);
      } else {
        await expect(moving).rejects.toThrow("Declined");
        await reverse;
        expect(queue.submitAction).toHaveBeenCalledTimes(2);
      }
    },
  );
  it("blocks invalid menu positions before submission and ignores old invalid batches", async () => {
    const { session, api, get, queue, send } = setup();
    const ref: Ref = { kind: "Menu", id: "main", locale: "en" };
    const menu = await session(ref);
    const items = [
      { id: "a", parentId: null, sortOrder: 0 },
      { id: "b", parentId: null, sortOrder: 1 },
    ];
    get.mockResolvedValue({ id: "nav", name: "main", locale: "en", items });
    const saved = await lookup(api, grant, ref, "read");
    for (const sortOrder of [
      -1,
      0.5,
      Number.NaN,
      Infinity,
      2_147_483_648,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      const args = {
        items: [
          { ...items[0], sortOrder: 2 },
          { ...items[1], sortOrder },
        ],
      };
      await expect(menu.write("reorder", args)).rejects.toThrow("nonnegative integer");
      const change: Change = {
        ref,
        args,
        method: "reorder",
        targetId: "nav",
        key: "legacy",
        createdAt: "",
        epoch: "first",
        auto: false,
      };
      expect((await overlay(saved, ref, "read", {}, [change], true)).value).toMatchObject({
        items,
      });
      await expect(sendChange(api, grant, change)).rejects.toThrow("position");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("allows the greatest portable menu position but never appends beyond it", async () => {
    const { session, actions, queue, get, send } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const row = { id: "a", parentId: null, sortOrder: 0 };
    const saved = { id: "nav", name: "main", locale: "en", items: [row] };
    get.mockResolvedValue(saved);
    const last = { ...row, sortOrder: 2_147_483_647 };
    await menu.write("reorder", { items: [last] });
    expect(await menu.read("read")).toMatchObject({ items: [last] });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue({ ...saved, items: [last] });
    const item = { label: "Next", type: "custom", url: "/" };
    await expect(menu.write("addItem", { item })).rejects.toThrow("leave room");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    get.mockResolvedValueOnce(saved);
    await menu.write("addItem", { item });
    expect(await menu.read("read")).toMatchObject({ items: [last] });
    await expect(actions.apply(queue.submitAction.mock.calls[1][0])).rejects.toThrow("leave room");
    expect(send).toHaveBeenCalledTimes(1);
    await menu.write("addItem", { item, parentId: "a" });
    expect(await menu.read("read")).toMatchObject({
      items: [{ parentId: "a", sortOrder: 0 }, last],
    });
  });
  it("requires a complete menu link, clears the old destination and sends its type", async () => {
    const { session, get, send, queue, actions } = setup();
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    const id = "products";
    get.mockResolvedValue({
      id: "nav",
      locale: "en",
      items: [{ id, label: "Products", type: "custom", customUrl: "/old" }],
    });
    await expect(
      menu.write("updateItem", { id, patch: { referenceId: "post" } }),
    ).rejects.toThrow();
    await expect(
      menu.write("updateItem", { id, patch: { link: { type: "post" } } }),
    ).rejects.toThrow();
    expect(queue.submitAction).not.toHaveBeenCalled();
    const link = { type: "collection", referenceCollection: "books", referenceId: "new" };
    await menu.write("updateItem", { id, patch: { link } });
    const result = await menu.read<{ items: Data[] }>("read");
    expect(result.items[0]).toMatchObject(link);
    expect(result.items[0]).not.toHaveProperty("url");
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "menus/main/items/products",
      expect.objectContaining(link),
      { locale: "en" },
    );
  });
  it("previews partial menu moves with saved positions, parents and descendants", async () => {
    const { session, get, queue } = setup();
    const items = ["home", "moved", "other", "products"].map((id, index) => ({
      id,
      type: "custom",
      label: id,
      parentId: null,
      sortOrder: index * 10,
    }));
    get.mockResolvedValue({ id: "nav", name: "main", locale: "en", items });
    const menu = await session({ kind: "Menu", id: "main", locale: "en" });
    await menu.write("reorder", {
      items: [
        { id: "moved", parentId: "products", sortOrder: 25 },
        { id: "products", parentId: null, sortOrder: 5 },
      ],
    });
    const child = await menu.write("addItem", {
      parentId: "moved",
      item: { type: "custom", label: "Child", url: "/" },
    });
    expect(await menu.read("read")).toMatchObject({
      items: [
        { id: "home", parentId: null, sortOrder: 0 },
        { id: child, parentId: "moved", sortOrder: 0 },
        { id: "products", parentId: null, sortOrder: 5 },
        { id: "other", parentId: null, sortOrder: 20 },
        { id: "moved", parentId: "products", sortOrder: 25 },
      ],
    });
    await deleteMenuItem(menu, "products");
    expect(await menu.read("read")).toMatchObject({ items: [{ id: "home" }, { id: "other" }] });
    expect(JSON.stringify(queue.submitAction.mock.calls.at(-1))).toContain("every link nested");
  });
  it("proves published menu targets by ID without scanning old pages", async () => {
    const { api, get } = setup();
    get
      .mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"))
      .mockImplementation(async (path) => {
        if (!path.startsWith("content/posts/")) throw Error("unexpected collection scan");
        return { item: { id: path.split("/").at(-1), type: "posts", status: "published" } };
      });
    const ids = requirements(origin, [
      ["menu-target", "posts", "old"],
      ["menu-target", "posts", "older"],
    ]);
    expect(await canRead(api, ids)).toEqual([true, true]);
    expect(get).toHaveBeenCalledTimes(3);
  });
  it.each([false, true])(
    "records only saved links and original ancestors still disclosed (move child %s)",
    async (move) => {
      const { get, session, queue } = setup();
      const menu = await session({ kind: "Menu", id: "main", locale: "en" });
      const parent = { id: "p", type: "post", referenceId: "draft" };
      const nested = { id: "n", parentId: "p", type: "custom", customUrl: "/nested" };
      const child = { id: "c", parentId: "n", type: "custom", customUrl: "/details" };
      const other = { id: "o", type: "post", referenceId: "public" };
      get.mockResolvedValue({
        id: "nav",
        name: "main",
        locale: "en",
        items: [
          parent,
          nested,
          child,
          other,
          { id: "x", parentId: "p", type: "post", referenceId: "removed" },
        ],
      });
      if (move) await menu.write("reorder", { items: [{ id: "c", parentId: null, sortOrder: 1 }] });
      await deleteMenuItem(menu, "p");
      const preview = await menu.read<{ items: Data[] }>("read");
      expect(preview.items.map((item) => item.id).toSorted()).toEqual(move ? ["c", "o"] : ["o"]);
      const ids = queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
      expect(ids).toEqual(
        requirements(
          origin,
          move
            ? [
                ["menus", "en"],
                ["menu-target", "posts", "draft"],
                ["menu-target", "posts", "public"],
              ]
            : [
                ["menus", "en"],
                ["menu-target", "posts", "public"],
              ],
        ),
      );
    },
  );
  it("keeps access after menu moves and retargets when the original targets are still public", async () => {
    const { api, get, session, queue } = setup();
    const menu = { id: "nav", name: "main", locale: "en" };
    const parent = { id: "p", type: "post", referenceId: "group" };
    const child = {
      id: "c",
      type: "content",
      referenceCollection: "posts",
      referenceId: "other",
      parentId: "p",
    };
    get.mockResolvedValueOnce({ ...menu, items: [parent, child, { id: "home", type: "custom" }] });
    await (await session({ kind: "Menu", id: "main", locale: "en" })).read("read");
    const ids = queue.authorizeObservation.mock.calls[0][0].subresources!;
    get
      .mockResolvedValueOnce({
        ...menu,
        items: [
          { ...parent, referenceId: "new" },
          { ...child, parentId: null },
        ],
      })
      .mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"))
      .mockResolvedValueOnce({ item: { id: "slug-match", type: "posts", status: "published" } })
      .mockResolvedValueOnce({ items: [{ id: "other", status: "published" }], nextCursor: "more" })
      .mockResolvedValueOnce({
        items: [{ id: "translation", translationGroup: "group", status: "published" }],
      });
    expect(await canRead(api, ids)).toEqual([true, true, true]);
    expect(get).toHaveBeenCalledTimes(6);
    expect(get).toHaveBeenLastCalledWith("content/posts", {
      cursor: "more",
      status: "published",
      limit: 20,
    });
    get.mockResolvedValueOnce({ items: [] });
    expect(await canRead(api, ids)).toEqual([true, true, true]);
    get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, ids)).toEqual([false, true, true]);
  });
  it("keeps historical menu permissions after deletion and enforces a live menu pin", async () => {
    const { session, api, get, queue } = setup();
    const saved = { name: "main", id: "original", locale: "en", items: [] };
    const pinned = await session({
      kind: "Menu",
      id: saved.name,
      locale: saved.locale,
      pin: saved.id,
    });
    get.mockResolvedValueOnce(saved);
    await pinned.read("read");
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(observed).toEqual(requirements(origin, [["menus", "en"]]));
    const legacy = requirements(origin, [["menu", "main", "original", "en"]]);
    get.mockImplementation(async (path) => {
      if (path === "menus") return { items: [] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    expect(await canRead(api, [...observed, ...legacy])).toEqual([true, true]);
    get.mockResolvedValueOnce({ ...saved, id: "replacement" });
    await expect(pinned.read("read")).rejects.toThrow("different resource");
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [...observed, ...legacy])).toEqual([false, false]);
  });
  it("still checks a draft ancestor after a public link replaces it and the child moves", async () => {
    const { api, get, session, queue } = setup();
    const menu = { id: "nav", name: "main", locale: "en" };
    const parent = { id: "parent", type: "post", referenceId: "draft" };
    const child = { id: "child", type: "custom", parentId: "parent" };
    get.mockResolvedValueOnce({ ...menu, items: [parent, child] });
    await (await session({ kind: "Menu", id: "main", locale: "en" })).read("read");
    const ids = queue.authorizeObservation.mock.calls[0][0].subresources!;
    const changed = {
      ...menu,
      items: [
        { ...parent, referenceId: "public" },
        { ...child, parentId: null },
      ],
    };
    get
      .mockResolvedValueOnce(changed)
      .mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"))
      .mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"))
      .mockResolvedValueOnce({ items: [{ id: "public", status: "published" }] });
    expect(await canRead(api, ids)).toEqual([true, false]);
    get.mockResolvedValueOnce(changed);
    expect(await canRead(api, ids)).toEqual([true, true]);
    expect(get).toHaveBeenLastCalledWith("content/posts/draft/revisions/editors");
  });
  it("rechecks each published search hit without depending on the current search engine", async () => {
    const { session, get, api, queue } = setup();
    get.mockResolvedValueOnce({ items: [{ id: "one", collection: "posts", title: "News" }] });
    const collection = await session({ kind: "Collection", id: "posts" });
    await collection.read("search", { query: "news" });
    const needs = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(needs).toEqual(
      requirements(origin, [
        ["search", "posts"],
        ["published", "posts", "one"],
      ]),
    );
    get.mockClear();
    get
      .mockRejectedValue(new ProviderError(503, "SEARCH_UNAVAILABLE"))
      .mockResolvedValueOnce({ item: { type: "posts", id: "one", status: "published" } })
      .mockResolvedValueOnce({ item: { type: "posts", id: "one", status: "draft" } });
    expect(await canRead(api, needs)).toEqual([true, true]);
    expect(await canRead(api, needs)).toEqual([true, false]);
    expect(
      await canRead(api, requirements(origin, [["search"], ["search", "posts", "other"]])),
    ).toEqual([true, false]);
    expect(get.mock.calls).toEqual([["content/posts/one"], ["content/posts/one"]]);
  });
  it.each(["search", "suggest"])(
    "resolves site routes for %s without fabricating public links",
    async (method) => {
      const { session, get } = setup();
      get.mockResolvedValue({
        items: [
          "/fr/posts/nouvelles",
          undefined,
          "",
          "//other.example/private",
          "javascript:void(0)",
          "https://bad@news.example.com/private",
        ].map((url, i) => ({ id: String(i), collection: "posts", title: "News", url })),
      });
      const readers = [await session({ kind: "Site" })];
      if (method === "search") readers.push(await session({ kind: "Collection", id: "posts" }));
      for (const reader of readers) {
        const [first, ...rest] = await reader.read<Data[]>(method, { query: "news" });
        expect(first.url).toBe(origin + "/fr/posts/nouvelles");
        for (const item of rest) expect(item).not.toHaveProperty("url");
      }
    },
  );
  it("does not silently return published search hits for a draft query", async () => {
    const { session, get } = setup();
    for (const ref of [grant.ref, { kind: "Collection", id: "posts" } as const]) {
      const reader = await session(ref);
      await expect(
        reader.read("search", { query: "news", options: { status: "draft" } }),
      ).rejects.toThrow("listEntries");
    }
    expect(get).not.toHaveBeenCalled();
  });
  it.each([7, 11])(
    "rejects %i oversized reference fields without leaving a partial observation",
    async (count) => {
      const { session, queue, get } = setup();
      const references = Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          "f" + i,
          {
            children: Array.from({ length: 1000 }, (_target, j) => ({
              collection: "pages",
              id: i + "-" + j + "x".repeat(30),
            })),
          },
        ]),
      );
      get.mockResolvedValue({ item: { ...story, references }, _rev: "1" });
      const entry = await session(collectionEntry);
      const one = await entry.read<Data>("references", { field: "f2" });
      expect(Object.keys(one)).toEqual(["f2"]);
      expect(obj(one.f2).ids).toHaveLength(1000);
      expect(queue.authorizeObservation.mock.calls[0][0].subresources).toHaveLength(1001);
      queue.authorizeObservation.mockClear();
      await expect(entry.read("references")).rejects.toThrow("references(field)");
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
      const next = await entry.read<Data>("references", { field: "f4" });
      expect(Object.keys(next)).toEqual(["f4"]);
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
    },
  );
  it("returns stored bylines and ordered reference IDs without the expanded target data", async () => {
    const { session, get } = setup();
    const saved = {
      item: {
        ...story,
        bylines: [
          { byline: { id: "b", bio: "private" }, roleLabel: "Editor", source: "explicit" },
          { byline: { id: "guest" }, source: "inferred" },
        ],
        references: {
          related: {
            children: [
              { id: "b", collection: "pages", title: "Other title" },
              { id: "a", collection: "posts" },
            ],
            nextCursor: "more",
          },
        },
      },
      _rev: "v3",
    };
    get.mockImplementation(async (path) => (path.startsWith("schema/") ? { item: model } : saved));
    const e = await session(collectionEntry);
    expect(await e.read("read")).toMatchObject({
      bylines: [{ bylineId: "b", roleLabel: "Editor" }],
      revision: "v3",
    });
    expect(await e.read("references")).toEqual({ related: { ids: ["b", "a"], complete: false } });
    await expect(
      e.write("update", {
        revision: "v3",
        changes: { references: { related: { expected: ["b", "a"], replacement: [] } } },
      }),
    ).rejects.toThrow("incomplete");
  });
  it.each(["children", "parents"])(
    "pages reference %s before reading and validating a replacement",
    async (side) => {
      const { session, queue, actions, get, send } = setup();
      const field = {
        slug: "related",
        type: "reference",
        validation: { relation: "topics", relationSide: side === "parents" ? "child" : "parent" },
      };
      const targets = Array.from({ length: 51 }, (_, i) => ({
        id: "page-" + i,
        collection: "pages",
      }));
      const item = {
        ...story,
        references: { related: { children: targets.slice(0, 50), nextCursor: "more" } },
      };
      const edge = "content/posts/en1/references/topics/" + side;
      let repeated = false;
      get.mockImplementation(async (path, params) => {
        if (path.startsWith("schema/")) return { item: { ...model, fields: [field] } };
        if (path === edge) {
          expect(params).toEqual({ cursor: "more", limit: 100 });
          return { [side]: targets.slice(50), nextCursor: repeated ? "more" : undefined };
        }
        return { item, _rev: "1" };
      });
      const entry = await session({ ...article, single: false });
      const expected = targets.map((x) => x.id);
      expect(await entry.read("references")).toEqual({
        related: { ids: expected, complete: true },
      });
      const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
      expect(observed).toHaveLength(52);
      expect(observed).toContain(
        requirements(origin, [["reference-target", "pages", "page-50"]])[0],
      );
      const edit = (before: string[]) =>
        entry.write("update", {
          revision: "1",
          changes: { references: { related: { expected: before, replacement: ["page-0"] } } },
        });
      await expect(edit(expected.slice(0, 50))).rejects.toThrow("reference selection changed");
      await edit(expected);
      get.mockClear();
      expect(await entry.read("references")).toEqual({
        related: { ids: ["page-0"], complete: true },
      });
      expect(get).toHaveBeenCalledWith(edge, { cursor: "more", limit: 100 });
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["draft", "posts", story.id]]),
      );
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledWith(
        "PUT",
        "content/posts/en1",
        expect.objectContaining({
          references: { related: ["page-0"] },
          expected: expect.objectContaining({ references: { related: expected } }),
        }),
        undefined,
      );
      repeated = true;
      await expect(entry.read("references")).rejects.toThrow("complete reference selection");
    },
  );
  it("keeps the first reference page incomplete without access to relation metadata", async () => {
    const { session, get } = setup();
    get
      .mockResolvedValueOnce({
        item: { ...story, references: { related: { children: [], nextCursor: "more" } } },
        _rev: "1",
      })
      .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    expect(await (await session(article)).read("references")).toEqual({
      related: { ids: [], complete: false },
    });
  });
  it("keeps a pending Portable Text array out of the Markdown rendition until saved", async () => {
    const { session, get, tool, actions, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const entry = posts.child("Entry", story.id);
    const fields = [
      { slug: "body", type: "portableText" },
      { slug: "tags", type: "json" },
    ];
    let revision = "1";
    get.mockImplementation(async (path) =>
      path.startsWith("schema/") ? { item: { ...model, fields } } : { item: story, _rev: revision },
    );
    tool.mockImplementation(async () => ({
      item: { ...story, data: { body: "Saved", other: "**rendered**" } },
      _rev: revision,
    }));
    const args = { options: { richText: "markdown" } };
    const body = [{ _type: "block", _key: "test" }];
    await entry.write("update", { revision, changes: { fields: { tags: ["one"] } } });
    expect(await entry.read("read", args)).toMatchObject({
      fields: { tags: ["one"], body: "Saved" },
    });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await entry.write("update", { revision, changes: { fields: { body } } });
    await expect(entry.read("read", args)).rejects.toThrow(
      "Markdown is unavailable for pending fields body",
    );
    expect(await entry.read("read")).toMatchObject({ fields: { body } });
    revision = "2";
    expect(await entry.read("read", args)).toMatchObject({
      fields: { body: "Saved", other: "**rendered**" },
    });
    const created = await posts.write("createDraft", { input: { fields: { body } } });
    await expect(posts.child("Entry", created).read("read", args)).rejects.toThrow(
      "Markdown is unavailable",
    );
  });
  it("offers a pending Markdown change only in its supplied rendition", async () => {
    const { api, session, get, tool } = setup();
    const entry = await session(collectionEntry);
    api.tools = async () => [{ name: "content_update" }];
    get.mockImplementation(async (path) =>
      path.startsWith("schema/")
        ? { item: { ...model, fields: [{ slug: "body", type: "portableText" }] } }
        : { item: story, _rev: "1" },
    );
    tool.mockResolvedValue({ item: story, _rev: "1" });
    await entry.write("update", { revision: "1", changes: { fields: { body: "**Updated**" } } });
    await expect(entry.read("compare")).rejects.toThrow(
      "Portable Text is unavailable for pending fields body",
    );
    await expect(entry.read("read")).rejects.toThrow(
      "Portable Text is unavailable for pending fields body",
    );
    expect(await entry.read("read", { options: { richText: "markdown" } })).toMatchObject({
      fields: { body: "**Updated**" },
    });
  });
  it("checks REST link selections at the Markdown revision before overlaying an edit", async () => {
    const { session, get, tool } = setup();
    const entry = await session(collectionEntry);
    let revision = "1";
    let id = "old";
    get.mockImplementation(async (path) =>
      path.startsWith("schema/")
        ? { item: model }
        : {
            item: {
              ...story,
              references: { related: { children: [{ id, collection: "posts" }] } },
            },
            _rev: revision,
          },
    );
    tool.mockResolvedValue({
      item: { ...story, data: { ...story.data, body: "**rendered**" } },
      _rev: "1",
    });
    await entry.write("update", {
      revision: "1",
      changes: {
        fields: { title: "Proposed" },
        references: { related: { expected: ["old"], replacement: ["new"] } },
      },
    });
    const read = () => entry.read("read", { options: { richText: "markdown" } });
    expect(await read()).toMatchObject({ title: "Proposed", fields: { body: "**rendered**" } });
    expect(tool).toHaveBeenCalledWith("content_get", {
      collection: "posts",
      id: story.id,
      markdown: true,
    });
    id = "changed";
    expect(await read()).toMatchObject({
      title: "News",
      fields: { body: "**rendered**" },
      revision: "1",
    });
    revision = "2";
    await expect(read()).rejects.toThrow("changed while reading Markdown");
  });
  it("drops the entire link and credit preview if a credited byline disappears", async () => {
    const { session, queue, actions, get, send } = setup();
    const entry = await session(collectionEntry);
    let removed = false;
    get.mockImplementation(async (path) => {
      if (path.startsWith("schema/")) return { item: { ...model, supports: [] } };
      return {
        item: {
          ...story,
          translationGroup: null,
          bylines: [
            { byline: { id: "guest" }, source: "inferred" },
            ...(removed ? [] : [{ byline: { id: "author" }, roleLabel: null }]),
          ],
          references: { related: { children: [{ id: "old", collection: "posts" }] } },
        },
        _rev: "1",
      };
    });
    const changes = {
      bylines: { expected: [{ bylineId: "author" }], replacement: [{ bylineId: "editor" }] },
      references: { related: { expected: ["old"], replacement: ["new"] } },
    };
    await entry.write("update", { revision: "1", changes });
    expect(await entry.read("read")).toMatchObject({ bylines: [{ bylineId: "editor" }] });
    expect(await entry.read("references")).toMatchObject({ related: { ids: ["new"] } });
    const oldTarget = requirements(origin, [["reference-target", "posts", "old"]])[0];
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).not.toContain(oldTarget);
    removed = true;
    expect(await entry.read("read")).toMatchObject({ bylines: [], revision: "1" });
    expect(await entry.read("references")).toMatchObject({ related: { ids: ["old"] } });
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toContain(oldTarget);
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "bylines changed",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("drops a queued replacement when the other endpoint changes without an entry edit", async () => {
    const { session, queue, get, actions, send } = setup();
    const entry = await session(collectionEntry);
    let id = "old";
    get.mockImplementation(async (path) => {
      if (path.startsWith("schema/")) return { item: model };
      if (path.endsWith("/compare")) return { draft: story.data, live: null, hasChanges: true };
      return {
        item: { ...story, references: { related: { children: [{ id, collection: "posts" }] } } },
        _rev: "1",
      };
    });
    await entry.write("update", {
      revision: "1",
      changes: {
        fields: { title: "Proposed" },
        references: { related: { expected: ["old"], replacement: ["new"] } },
      },
    });
    expect(await entry.read("references")).toMatchObject({ related: { ids: ["new"] } });
    id = "changed";
    expect(await entry.read("references")).toMatchObject({
      related: { ids: [id], complete: true },
    });
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toContain(
      requirements(origin, [["reference-target", "posts", id]])[0],
    );
    expect(await entry.read("read")).toMatchObject({ title: "News", revision: "1" });
    expect(await entry.read("compare")).toMatchObject({ draft: story.data, revision: "1" });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "reference selection changed",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("records the source and only untouched targets while previewing replaced links", async () => {
    const { session, queue, get } = setup();
    const entry = await session(collectionEntry, "editing");
    const other = await session(collectionEntry, "other");
    const current = {
      ...story,
      translationGroup: null,
      references: {
        related: { children: [{ collection: "pages", id: "old" }] },
        more: { children: [{ collection: "pages", id: "kept" }] },
      },
    };
    get.mockImplementation(async (path) =>
      path.startsWith("schema/")
        ? {
            item: {
              ...model,
              fields: [{ slug: "related", type: "reference", translatable: true }],
            },
          }
        : { item: current, _rev: "1" },
    );
    await entry.write("update", {
      revision: "1",
      changes: { references: { related: { expected: ["old"], replacement: ["new"] } } },
    });
    expect(await entry.read("references")).toMatchObject({
      related: { ids: ["new"] },
      more: { ids: ["kept"] },
    });
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [
        ["draft", "posts", story.id],
        ["reference-target", "pages", "kept"],
      ]),
    );
    expect(await other.read("references", { field: "related" })).toMatchObject({
      related: { ids: ["old"] },
    });
    expect(queue.authorizeObservation.mock.calls[1][0].subresources).toContain(
      requirements(origin, [["reference-target", "pages", "old"]])[0],
    );
  });
  it("reviews an additive reference edit that might drop a hidden trashed target", async () => {
    const { session, get, queue } = setup();
    const entry = await session(collectionEntry);
    const current = { ...story, translationGroup: null, references: { related: { children: [] } } };
    get.mockImplementation(async (path) =>
      path.startsWith("schema/")
        ? {
            item: {
              ...model,
              supports: [],
              fields: [{ slug: "related", type: "reference", translatable: true }],
            },
          }
        : { item: current, _rev: "1" },
    );
    await entry.write("update", {
      revision: "1",
      changes: { references: { related: { expected: [], replacement: ["new"] } } },
    });
    const description = queue.submitAction.mock.calls[0][1];
    expect(description.autoApprovable).toBe(false);
    expect(JSON.stringify(description)).toContain("links to trashed entries");
  });
  it("reviews adding visible bylines because untranslated credits could be removed", async () => {
    const { session, queue } = setup();
    const entry = await session(collectionEntry);
    await entry.write("update", {
      revision: "1",
      changes: { bylines: { expected: [], replacement: [{ bylineId: "visible" }] } },
    });
    const action = queue.submitAction.mock.calls[0][1];
    expect(action.autoApprovable).toBe(false);
    expect(JSON.stringify(action)).toContain("no variant in this entry");
  });
  it("keeps site-wide mention searches out of single-entry discussions", async () => {
    const { session, get, queue } = setup();
    const direct = (await session(article)).child("Discussion");
    expect(sessionTypes(source, "Entry")).not.toContain("findPeople(");
    expect(sessionTypes(source, "Collection")).toContain("findPeople(");
    await expect(direct.read("findPeople", { query: "Sam" })).rejects.toThrow("Collection binding");
    expect(get).not.toHaveBeenCalled();
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    const discussion = (await session(collectionEntry)).child("Discussion");
    const person = { name: "Sam", id: "writer" };
    get
      .mockResolvedValueOnce({ item: story, _rev: "1" })
      .mockResolvedValueOnce({ items: [person] });
    expect(await discussion.read("findPeople", { query: "Sam" })).toEqual([person]);
    expect(get).toHaveBeenLastCalledWith("content/posts/en1/threads/mentionable", { q: "Sam" });
    expect(queue.authorizeObservation.mock.calls[0][0].containsRestrictedData).toBe(false);
  });
  it("keeps lock status and mention lookups private without restricting the chat", async () => {
    const { api, session, get, queue } = setup();
    const entry = await session(collectionEntry);
    get.mockImplementation(async (path) => {
      if (path.endsWith("/lock")) return { enabled: true, heldByCaller: false, holder: null };
      if (path.endsWith("/mentionable")) return { items: [{ name: "Sam", id: "writer" }] };
      return { item: story, _rev: "1" };
    });
    await entry.read("lockStatus");
    await entry.child("Discussion").read("findPeople", { query: "Sam" });
    const observations = queue.authorizeObservation.mock.calls.map(([description]) => description);
    expect(observations).toHaveLength(2);
    for (const [index, kind] of ["private-Entry", "private-Discussion"].entries()) {
      // One such read must not suspend auto-approval and web fetches for the whole chat.
      expect(observations[index].containsRestrictedData).toBe(false);
      const owner = requirements(origin, [[kind, "posts", story.id]]);
      expect(observations[index].subresources).toEqual(expect.arrayContaining(owner));
      // No oracle exists for either answer, so no collaborator passes.
      expect(await canRead(api, owner)).toEqual([false]);
    }
  });
  it("checks all returned thread parents and requires the collection to create one", async () => {
    const { session, queue, get } = setup();
    const direct = (await session(article)).child("Discussion");
    expect(sessionTypes(source, "Entry")).not.toContain("start(");
    expect(sessionTypes(source, "Entry")).not.toContain("getThread(");
    expect(sessionTypes(source, "Entry")).not.toContain("reply(");
    expect(sessionTypes(source, "Collection")).toContain("getThread(");
    expect(allowedKinds({ ...grant, ref: article })).toEqual([]);
    expect(() => direct.child("Thread", "other")).toThrow("through its collection");
    expect(sessionTypes(source, "Collection")).toContain("interface EmDashCollectionDiscussion ");
    await expect(direct.write("start", { body: "Draft note" })).rejects.toThrow(
      "through its collection",
    );
    expect(queue.submitAction).not.toHaveBeenCalled();
    const thread = {
      id: "x",
      entryId: story.id,
      collection: "posts",
      status: "open",
      mentions: [],
      comments: [],
    };
    for (const invalid of [{ entryId: "replacement" }, { collection: "other" }]) {
      get.mockResolvedValueOnce({ items: [thread, { ...thread, ...invalid }] });
      await expect(direct.read("list")).rejects.toThrow("outside the selected entry");
    }
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    get.mockResolvedValueOnce({ items: [thread] });
    expect(await direct.read("list")).toMatchObject([{ id: "x" }]);
    const posts = await session({ kind: "Collection", id: "posts" });
    await posts.child("Entry", story.id).child("Discussion").write("start", { body: "Draft note" });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it.each(["reply", "editComment", "deleteComment", "setStatus", "delete"])(
    "requires collection access to %s on a thread even with an older handle or queued action",
    async (method) => {
      const binding: Grant = { ...grant, ref: article };
      const { api, get, session, queue, send } = setup(binding);
      const ref: Ref = {
        kind: "Thread",
        single: true,
        collection: "posts",
        entry: story.id,
        id: "thread",
      };
      const thread = await session(ref);
      const args = { id: "comment", body: "Message", status: "resolved" };
      await expect(thread.write(method, args)).rejects.toThrow("through its collection");
      await expect(checkEdit(api, ref, method, args)).rejects.toThrow("through its collection");
      await expect(
        sendChange(api, binding, {
          ref,
          method,
          args,
          createdAt: "",
          key: "key",
          epoch: "first",
          auto: false,
        }),
      ).rejects.toThrow("through its collection");
      expect(queue.submitAction).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(["start", "reply", "editComment"])(
    "checks and trims %s text before queueing",
    async (method) => {
      const { session, queue } = setup();
      const notes = (await session(collectionEntry)).child("Discussion");
      const target = method === "start" ? notes : notes.child("Thread", "thread");
      const write = (body: string) =>
        target.write(method, method === "editComment" ? { id: "comment", body } : { body });
      for (const invalid of ["", " \n\t ", "a".repeat(10_001)])
        await expect(write(invalid)).rejects.toThrow("1 to 10,000");
      expect(queue.submitAction).not.toHaveBeenCalled();
      await write("  " + "x".repeat(10_000) + "  ");
      const description = queue.submitAction.mock.calls[0][1];
      expect(JSON.stringify(description)).toContain("x".repeat(10_000));
      expect(JSON.stringify(description)).not.toContain("  x");
    },
  );
  it("checks an optional thread revision before preview and on dispatch", async () => {
    const { session, queue, send, actions, get } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const start = (revision?: string) =>
      notes.write("start", { body: "Note", options: { revision } });
    await expect(start("preview:123")).rejects.toThrow("read the entry again");
    expect(get).not.toHaveBeenCalled();
    await expect(start("old")).rejects.toThrow("entry changed");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await start("1");
    get.mockResolvedValueOnce({ item: story, _rev: "2" });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "entry changed",
    );
    expect(send).not.toHaveBeenCalled();
    await start("1");
    send.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
    await expect(actions.apply(queue.submitAction.mock.calls[1][0])).rejects.toThrow(
      "Read the entry again",
    );
    expect(send.mock.calls[0][2]).toMatchObject({ _rev: "1", body: "Note" });
    await start();
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(send.mock.calls[1][2]).toMatchObject({ body: "Note", _rev: undefined });
  });
  it("uses consistent resolution permissions when the selected thread is on a later page", async () => {
    const { session, get } = setup();
    const saved = {
      id: "later",
      collection: "posts",
      entryId: story.id,
      status: "open",
      can: { resolve: false },
      comments: [],
      mentions: [],
    };
    get.mockImplementation(async (path, params) => {
      if (!path.endsWith("/threads")) return { item: story, _rev: "1" };
      if (params?.cursor) return { items: [saved] };
      return { items: [{ ...saved, id: "first" }], nextCursor: "next" };
    });
    const notes = (await session(collectionEntry)).child("Discussion");
    await notes.child("Thread", "later").write("setStatus", { status: "resolved" });
    const pages = notes.pages("list", { status: "open" });
    expect(await pages.next()).toMatchObject([{ id: "first" }]);
    expect(await pages.next()).toMatchObject([{ id: "later", status: "open" }]);
    expect(await pages.next()).toBeNull();
  });
  it("requires a fresh open-thread cursor after rejecting an earlier resolution", async () => {
    const { session, get, queue, actions } = setup();
    const first = {
      id: "early",
      entryId: story.id,
      collection: "posts",
      status: "open",
      can: { resolve: true },
      mentions: [],
      comments: [],
    };
    get.mockImplementation(async (path, args) =>
      path.endsWith("/threads")
        ? { items: args?.cursor ? [] : [first], nextCursor: args?.cursor ? undefined : "more" }
        : { item: story, _rev: "1" },
    );
    const notes = (await session(collectionEntry, "editing")).child("Discussion");
    await notes.child("Thread", "early").write("setStatus", { status: "resolved" });
    const pages = notes.pages("list", { status: "open" });
    const all = notes.pages("list", { status: "all" });
    expect(await pages.next()).toEqual([]);
    expect(await all.next()).toMatchObject([{ id: "early", status: "resolved" }]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await expect(pages.next()).rejects.toThrow("new discussion list");
    expect(await all.next()).toEqual([]);
    expect(await notes.pages("list", { status: "open" }).next()).toMatchObject([
      { id: "early", status: "open" },
    ]);
  });
  it("skips a saved thread only when the cursor already delivered its provisional ID", async () => {
    const { session, actions, queue, get, send } = setup();
    const notes = (await session(collectionEntry, "editing")).child("Discussion");
    const row = { entryId: story.id, collection: "posts", mentions: [], comments: [] };
    const thread = (id: string, status = "open") => ({ ...row, id, status });
    get.mockImplementation(async (path, params) => {
      if (!path.endsWith("/threads")) return { item: story, _rev: "1" };
      if (!params?.cursor)
        return { items: [thread("first", String(params?.status))], nextCursor: "middle" };
      if (params.cursor === "middle")
        return { items: [thread("middle", String(params?.status))], nextCursor: "last" };
      return {
        items: [thread("new", String(params?.status)), thread("last", String(params?.status))],
      };
    });
    const id = await notes.write("start", { body: "Pending" });
    const visible = notes.pages("list", { status: "open" });
    const filtered = notes.pages("list", { status: "resolved" });
    expect(await visible.next()).toMatchObject([{ id: "first" }, { id }]);
    expect(await filtered.next()).toMatchObject([{ id: "first" }]);
    expect(await visible.next()).toMatchObject([{ id: "middle" }]);
    send.mockResolvedValueOnce({ item: thread("new") });
    await actions.apply(queue.submitAction.mock.calls[0][0], "editing");
    expect(await visible.next()).toMatchObject([{ id: "last" }]);
    expect(await visible.next()).toBeNull();
    expect(await filtered.next()).toMatchObject([{ id: "middle" }]);
    expect(await filtered.next()).toMatchObject([{ id: "new" }, { id: "last" }]);
  });
  it("retains discussion access in Trash without disclosing mismatched threads", async () => {
    const { api, session, queue, get } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const thread = {
      id: "thread",
      entryId: story.id,
      collection: "posts",
      comments: [],
      mentions: [],
    };
    for (const mismatch of [{ entryId: "other" }, { collection: "pages" }]) {
      get.mockResolvedValueOnce({ items: [thread, { ...thread, ...mismatch }] });
      await expect(notes.read("list")).rejects.toThrow("outside");
    }
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    get.mockClear().mockImplementation(async (path) => {
      if (path.endsWith("/threads")) return { items: [thread] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    expect(await notes.read("list")).toMatchObject([{ id: "thread" }]);
    expect(get.mock.calls.map(([path]) => path)).toEqual(["content/posts/en1/threads"]);
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(observed).toEqual(requirements(origin, [["discussion", "posts", story.id]]));
    expect(await canRead(api, observed)).toEqual([true]);
    for (const [status, code, allowed] of [
      [404, "NOT_FOUND", true],
      [404, "COLLECTION_NOT_FOUND", true],
      [404, undefined, false],
      [404, "FORBIDDEN", false],
      [403, "NOT_FOUND", false],
      [403, "FORBIDDEN", false],
    ] as const) {
      get.mockRejectedValueOnce(new ProviderError(status, code));
      expect(await canRead(api, observed)).toEqual([allowed]);
      expect(get).toHaveBeenLastCalledWith("content/posts/en1/threads", { limit: 1 });
    }
  });
  it("previews editorial threads and replies only in the current branch and entry", async () => {
    const { session, get, queue, actions } = setup();
    const saved = {
      id: "saved",
      collection: "posts",
      entryId: story.id,
      status: "open",
      mentions: [],
      comments: [{ id: "old", body: "Existing", author: { id: "a", name: "Editor" } }],
    };
    get.mockImplementation(async (path, params) => {
      if (path.endsWith("/threads"))
        return {
          items: params?.cursor || params?.status === "resolved" ? [] : [saved],
          nextCursor: params?.cursor ? undefined : "later",
        };
      if (path.endsWith("/fields/title")) return titleField;
      return { item: { ...story, id: path.split("/")[2], type: path.split("/")[1] }, _rev: "1" };
    });
    const posts = await session({ kind: "Collection", id: "posts" }, "editing");
    const notes = posts.child("Entry", story.id).child("Discussion");
    const other = (await session(collectionEntry, "other")).child("Discussion");
    const anchor = { type: "field", field: "title" };
    const id = await notes.write("start", { body: "  Check this  ", options: { anchor } });
    await notes.child("Thread", id).write("reply", { body: "Second note" });
    await notes.child("Thread", "saved").write("reply", { body: "Acknowledged" });
    await posts
      .child("Entry", "other")
      .child("Discussion")
      .child("Thread", "saved")
      .write("reply", { body: "elsewhere" });
    const pages = notes.pages<{ comments: { id: string }[] }[]>("list", { status: "open" });
    const preview = (await pages.next())!;
    expect(preview).toMatchObject([
      {
        id: "saved",
        comments: [
          { id: "old", body: "Existing" },
          { id: expect.stringMatching(/^preview:/), body: "Acknowledged", author: null },
        ],
      },
      {
        id,
        status: "open",
        anchor,
        anchorState: "attached",
        mentions: [],
        comments: [
          { id: expect.stringMatching(/^preview:/), body: "Check this" },
          { body: "Second note" },
        ],
      },
    ]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["discussion", "posts", story.id]]),
    );
    expect(await pages.next()).toEqual([]);
    pages.close();
    expect(await notes.read("list", { status: "resolved" })).toEqual([]);
    expect(await other.read("list")).toMatchObject([{ id: "saved", comments: [{ id: "old" }] }]);
    const provisional = preview[1].comments[0].id;
    await expect(
      notes.child("Thread", id).write("editComment", { id: provisional, body: "change" }),
    ).rejects.toThrow("comment to be saved");
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await notes.read("list", { status: "all" })).toMatchObject([
      { id: "saved", comments: [{ id: "old" }, { body: "Acknowledged" }] },
    ]);
  });
  it("reopens a resolved thread only for the chat previewing a reply", async () => {
    const { session, get, actions, queue } = setup();
    const saved = {
      id: "closed",
      entryId: story.id,
      collection: "posts",
      status: "resolved",
      comments: [],
      mentions: [],
    };
    get.mockImplementation(async (path, params) =>
      path.endsWith("/threads")
        ? { items: ["resolved", "all"].includes(String(params?.status)) ? [saved] : [] }
        : { item: story, _rev: "1" },
    );
    const notes = (await session(collectionEntry, "editing")).child("Discussion");
    const other = (await session(collectionEntry, "other")).child("Discussion");
    await notes.child("Thread", "closed").write("reply", { body: "Question" });
    expect(await notes.read("list", { status: "open" })).toMatchObject([
      { id: "closed", status: "open", comments: [{ body: "Question" }] },
    ]);
    expect(await notes.read("list", { status: "resolved" })).toEqual([]);
    expect(await other.read("list", { status: "open" })).toEqual([]);
    expect(await other.read("list", { status: "resolved" })).toMatchObject([
      { id: "closed", comments: [] },
    ]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await notes.read("list")).toEqual([]);
  });
  it("previews a new draft's discussion using only the collection requirement", async () => {
    const { session, get, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" }, "editing");
    const id = await posts.write("createDraft", { input: { fields: {} } });
    const notes = posts.child("Entry", id).child("Discussion");
    const threadId = await notes.write("start", { body: "Please review" });
    await notes.child("Thread", threadId).write("reply", { body: "Done" });
    const pages = notes.pages("list");
    expect(await pages.next()).toMatchObject([
      { id: threadId, status: "open", comments: [{ body: "Please review" }, { body: "Done" }] },
    ]);
    pages.close();
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["editorial", "posts"]]),
    );
    expect(await notes.read("list", { status: "resolved" })).toEqual([]);
    expect(get).not.toHaveBeenCalled();
    const other = await session({ kind: "Collection", id: "posts" }, "elsewhere");
    await expect(other.child("Entry", id).child("Discussion").read("list")).rejects.toThrow(
      "no longer pending",
    );
  });
  it("drops stale discussion anchors and starts while retaining replies and unbound starts", async () => {
    const { session, get } = setup();
    const saved = {
      id: "t",
      entryId: story.id,
      collection: "posts",
      status: "open",
      anchor: { type: "entry" },
      mentions: [],
      comments: [],
    };
    let revision = "1";
    get.mockImplementation(async (path) =>
      path.endsWith("/threads")
        ? { items: [saved] }
        : path.endsWith("/fields/title")
          ? titleField
          : { item: story, _rev: revision },
    );
    const notes = (await session(collectionEntry)).child("Discussion");
    const anchor = { type: "field", field: "title" };
    const bound = await notes.write("start", {
      body: "Review title",
      options: { revision, anchor },
    });
    const free = await notes.write("start", { body: "General note" });
    await notes.write("updateAnchors", {
      revision,
      changes: [{ threadId: "t", anchor, state: "attached" }],
    });
    await notes.child("Thread", "t").write("reply", { body: "Still here" });
    expect(await notes.read("list")).toMatchObject([
      { id: "t", anchor },
      { id: bound },
      { id: free },
    ]);
    revision = "2";
    const visible = [
      { id: "t", anchor: { type: "entry" }, comments: [{ body: "Still here" }] },
      { id: free },
    ];
    expect(await notes.read("list")).toMatchObject(visible);
    for (const error of [new ProviderError(404, "NOT_FOUND"), new ResponseTooLargeError()]) {
      get.mockImplementation(async (path) => {
        if (path.endsWith("/threads")) return { items: [saved] };
        throw error;
      });
      expect(await notes.read("list")).toMatchObject([
        { id: "t", anchor: { type: "entry" }, comments: [] },
      ]);
    }
    get.mockImplementation(async (path) =>
      path.endsWith("/threads")
        ? { items: [saved] }
        : { item: { ...story, id: "wrong" }, _rev: "1" },
    );
    expect(await notes.read("list")).toMatchObject([
      { id: "t", anchor: { type: "entry" }, comments: [] },
    ]);
  });
  it("keeps threads readable while refusing new discussion changes after Trash in this branch", async () => {
    const { session, get, queue, actions } = setup();
    const entry = await session(collectionEntry, "edit");
    const notes = entry.child("Discussion");
    const other = (await session(collectionEntry, "other")).child("Discussion");
    const thread = {
      id: "t",
      entryId: story.id,
      collection: "posts",
      status: "resolved",
      mentions: [],
      comments: [],
    };
    get.mockImplementation(async (path) =>
      path.endsWith("/threads") ? { items: [thread] } : { item: story, _rev: "1" },
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    queue.submitAction.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const trash = entry.write("trash");
    await entered.promise;
    const reply = (discussion: Session) =>
      discussion.child("Thread", thread.id).write("reply", { body: "Reply" });
    try {
      await expect(reply(notes)).rejects.toThrow("pending Trash");
    } finally {
      release.resolve();
      await trash;
    }
    await expect(reply(notes)).rejects.toThrow("pending Trash");
    await expect(notes.write("start", { body: "Note" })).rejects.toThrow("pending Trash");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    expect(await notes.read("list", { status: "open" })).toEqual([]);
    expect(await notes.read("list", { status: "resolved" })).toMatchObject([
      { id: "t", comments: [] },
    ]);
    await reply(other);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await reply(notes);
    expect(await notes.read("list", { status: "open" })).toMatchObject([
      { id: "t", comments: [{ body: "Reply" }] },
    ]);
  });
  it.each(["reply", "editComment", "setStatus", "delete", "deleteComment"])(
    "classifies exact Trash conflicts for %s without guessing after a lost reply",
    async (method) => {
      for (const error of [
        new ProviderError(409, "CONFLICT"),
        new ProviderError(409, "UNKNOWN"),
        new Error("lost response"),
      ]) {
        const { session, queue, send, actions, get } = setup();
        if (method === "delete" || method === "deleteComment")
          get.mockResolvedValue({
            items: [
              {
                id: "t",
                collection: "posts",
                entryId: story.id,
                can: { delete: true },
                comments: [{ id: "comment", can: { delete: true } }],
              },
            ],
          });
        const thread = (await session(collectionEntry)).child("Discussion").child("Thread", "t");
        await thread.write(method, { body: "Text", id: "comment", status: "resolved" });
        send.mockRejectedValueOnce(error);
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
        const definite =
          error instanceof ProviderError &&
          error.code === "CONFLICT" &&
          ["reply", "editComment", "setStatus"].includes(method);
        expect(failed?.retryable).toBe(false);
        expect(!!failed?.outcomeUnknown).toBe(!definite);
        if (definite) expect(failed?.message).toContain("trash status");
      }
    },
  );
  it.each(["start", "reply"])(
    "settles a missing entry before %s but retries failed reads",
    async (method) => {
      const { session, get, queue, actions, send } = setup();
      const notes = (await session(collectionEntry)).child("Discussion");
      const target = method === "start" ? notes : notes.child("Thread", "t");
      await target.write(method, { body: "Note" });
      const [id] = queue.submitAction.mock.calls[0];
      for (const e of [
        new Error("timeout"),
        new ProviderError(404, "HTTP_ERROR"),
        new ProviderError(503, "NOT_FOUND"),
      ]) {
        get.mockRejectedValueOnce(e);
        expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      }
      get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(failed?.message).toContain("trashed or removed");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each([
    { type: "block", field: "body", blockKey: "b" },
    {
      type: "text",
      field: "body",
      blockKey: "b",
      start: 0,
      end: 4,
      quote: "News",
      prefix: "",
      suffix: "",
    },
  ])("requires and dispatches the source revision for $type anchors", async (anchor) => {
    const { session, queue, actions, send, get } = setup();
    get.mockImplementation(async (path) =>
      path.endsWith("/fields/body") ? bodyField : withBlock("News"),
    );
    const notes = (await session(collectionEntry)).child("Discussion");
    const start = (revision?: string) =>
      notes.write("start", { body: "Review", options: { anchor, revision } });
    for (const revision of [undefined, "", "  "])
      await expect(start(revision)).rejects.toThrow("source revision");
    await expect(start("stale")).rejects.toThrow("entry changed");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await start("1");
    await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(send.mock.calls[0][2]).toMatchObject({ anchor, _rev: "1" });
  });
  it("checks passage offsets and limits before staging starts or anchor edits", async () => {
    const { session, queue, get } = setup();
    get.mockImplementation(async (path) =>
      path.endsWith("/fields/body") ? bodyField : withBlock("🌿"),
    );
    const notes = (await session(collectionEntry)).child("Discussion");
    const anchor = {
      type: "text",
      field: "body",
      blockKey: "b",
      start: 0,
      end: 2,
      quote: "🌿",
      prefix: "",
      suffix: "",
    };
    const start = (patch: Data) =>
      notes.write("start", {
        body: "Review",
        options: { anchor: { ...anchor, ...patch }, revision: "1" },
      });
    const update = (amount: number, patch: Data = {}) =>
      notes.write("updateAnchors", {
        revision: "1",
        changes: Array.from({ length: amount }, (_, i) => ({
          threadId: String(i),
          state: "attached",
          anchor: { ...anchor, ...patch },
        })),
      });
    await expect(start({ end: 1 })).rejects.toThrow("UTF-16");
    await expect(start({ blockKey: "" })).rejects.toThrow("block key");
    await expect(start({ field: "Bad" })).rejects.toThrow("field slug");
    await expect(update(1, { start: -1 })).rejects.toThrow("UTF-16");
    await expect(update(1, { prefix: "a".repeat(65) })).rejects.toThrow("context");
    await expect(update(0)).rejects.toThrow("1 to 100");
    await expect(update(101)).rejects.toThrow("1 to 100");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await start({});
    await update(100);
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
  });
  it.each(["start", "updateAnchors"])(
    "checks the saved type of the selected field before staging and sending %s",
    async (method) => {
      const { session, queue, actions, get, send } = setup();
      const notes = (await session(collectionEntry)).child("Discussion");
      const anchor = { type: "block", field: "body", blockKey: "b" };
      const submit = () =>
        notes.write(
          method,
          method === "start"
            ? { body: "Review", options: { anchor, revision: "1" } }
            : {
                revision: "1",
                changes: [
                  { threadId: "one", anchor, state: "attached" },
                  { threadId: "two", anchor: { type: "field", field: "body" }, state: "attached" },
                ],
              },
        );
      let type = "blocks";
      const lookupBodyField = vi.fn(async () => ({ item: { ...bodyField.item, type } }));
      get.mockImplementation(async (path) =>
        path === "schema/collections/posts/fields/body" ? lookupBodyField() : withBlock("News"),
      );
      await expect(submit()).rejects.toThrow("Portable Text");
      lookupBodyField.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
      await expect(submit()).rejects.toThrow("field is missing");
      expect(queue.submitAction).not.toHaveBeenCalled();
      type = "portableText";
      await submit();
      type = "blocks";
      const [id] = queue.submitAction.mock.calls[0];
      lookupBodyField.mockRejectedValueOnce(new Error("timeout"));
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.message).toContain("Portable Text");
      expect(send).not.toHaveBeenCalled();
      expect(lookupBodyField).toHaveBeenCalledTimes(5);
    },
  );
  it("checks mixed anchor fields together and matches orphans to their original field", async () => {
    const { session, queue, get } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    get.mockImplementation(async (path) =>
      path === "content/posts/en1"
        ? withBlock("News")
        : path.endsWith("/threads")
          ? {
              items: [
                {
                  id: "three",
                  collection: "posts",
                  entryId: story.id,
                  anchor: { type: "field", field: "old" },
                  comments: [],
                },
              ],
            }
          : { item: { ...model, fields: [bodyField.item, titleField.item] } },
    );
    await notes.write("updateAnchors", {
      revision: "1",
      changes: [
        { threadId: "one", state: "attached", anchor: { type: "field", field: "title" } },
        {
          threadId: "two",
          state: "attached",
          anchor: { type: "block", field: "body", blockKey: "b" },
        },
        {
          threadId: "three",
          state: "orphaned",
          anchor: { type: "block", field: "old", blockKey: "gone" },
        },
      ],
    });
    expect(get.mock.calls.filter(([path]) => path.startsWith("schema/"))).toEqual([
      ["schema/collections/posts", { includeFields: true }],
    ]);
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("lets EmDash enforce anchor field types for a connection without schema access", async () => {
    const { session, queue, actions, get, send } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    get.mockImplementation(async (path) => {
      if (path.endsWith("/fields/body")) throw new ProviderError(403, "INSUFFICIENT_SCOPE");
      return withBlock("News");
    });
    const anchor = { type: "block", field: "body", blockKey: "b" };
    await notes.write("start", { body: "Note", options: { anchor, revision: "1" } });
    send.mockRejectedValueOnce(new ProviderError(400, "VALIDATION_ERROR"));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.message).toContain("anchor");
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("checks saved anchor targets before approval and dispatch but permits orphaning a lost quote", async () => {
    const { session, queue, get, send, actions } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const anchor = {
      type: "text",
      field: "body",
      blockKey: "b",
      start: 1,
      end: 5,
      quote: "News",
      prefix: "[",
      suffix: "]",
    };
    const start = (patch: Data) =>
      notes.write("start", {
        body: "Review",
        options: { revision: "1", anchor: { ...anchor, ...patch } },
      });
    const update = (state: string) =>
      notes.write("updateAnchors", {
        revision: "1",
        changes: [{ anchor, state, threadId: "one" }],
      });
    await expect(start({})).rejects.toThrow("anchored block");
    await expect(update("attached")).rejects.toThrow("anchored block");
    get.mockImplementation(async (path) =>
      path.endsWith("/fields/body") ? bodyField : withBlock("[News]"),
    );
    await expect(start({ quote: "Text" })).rejects.toThrow("quoted passage");
    await expect(start({ prefix: "!" })).rejects.toThrow("quoted passage");
    await expect(start({ start: 0, end: 4 })).rejects.toThrow("quoted passage");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await start({});
    await update("attached");
    get.mockResolvedValue(withBlock("[Gone]"));
    for (const [id] of queue.submitAction.mock.calls)
      expect((await actions.applyResult(id)).failed?.message).toContain("quoted passage");
    expect(send).not.toHaveBeenCalled();
    get.mockImplementation(async (path) =>
      path.endsWith("/fields/body") ? bodyField : { item: story, _rev: "1" },
    );
    await update("orphaned");
    send.mockResolvedValueOnce({ updated: 1 });
    expect((await actions.applyResult(queue.submitAction.mock.calls[2][0])).failed).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    [0, "updated no", false],
    [1, "1 of 2", true],
    [2, "", false],
    [3, "did not confirm", true],
    [undefined, "did not confirm", true],
  ] as const)("checks EmDash's anchor update count of %s", async (updated, message, unknown) => {
    const { session, queue, send, actions } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const edit = (ids: string[]) =>
      notes.write("updateAnchors", {
        revision: "1",
        changes: ids.map((threadId) => ({
          threadId,
          state: "attached",
          anchor: { type: "entry" },
        })),
      });
    await expect(edit(["one", "one"])).rejects.toThrow("just once");
    await edit(["one", "two"]);
    send.mockResolvedValueOnce({ updated });
    const [id] = queue.submitAction.mock.calls[0];
    const { failed } = await actions.applyResult(id);
    if (!message) expect(failed).toBeUndefined();
    else {
      expect(failed?.message).toContain(message);
      expect(failed?.message).toContain("Reread the discussion");
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      expect(failed?.retryable).toBe(false);
    }
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("previews general discussion on a new draft but waits for its saved blocks", async () => {
    const { session, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const id = await posts.write("createDraft", { input: { fields: { title: "Draft" } } });
    const entry = posts.child("Entry", id);
    const { revision } = await entry.read<Data>("read");
    const notes = entry.child("Discussion");
    const threadId = await notes.write("start", { body: "General" });
    const block = { type: "block", field: "body", blockKey: "b" };
    const text = {
      ...block,
      type: "text",
      quote: "Test",
      prefix: "",
      suffix: "",
      start: 0,
      end: 4,
    };
    for (const anchor of [block, text]) {
      await expect(
        notes.write("start", { body: "Here", options: { revision, anchor } }),
      ).rejects.toThrow("save the entry");
      await expect(
        notes.write("updateAnchors", {
          revision,
          changes: [{ threadId, anchor, state: "attached" }],
        }),
      ).rejects.toThrow("save the entry");
    }
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
    expect(await notes.read("list")).toMatchObject([{ id: threadId, anchor: { type: "entry" } }]);
  });
  it.each(["start", "reply", "editComment"])(
    "counts distinct mentions before queuing %s",
    async (method) => {
      const { session, queue } = setup();
      const notes = (await session(collectionEntry)).child("Discussion");
      const target = method === "start" ? notes : notes.child("Thread", "t");
      const body = Array.from({ length: 50 }, (_, i) => "<@" + i + ">").join(" ");
      await expect(target.write(method, { body: body + " <@50>", id: "c" })).rejects.toThrow(
        "50 different people",
      );
      await target.write(method, { body: body + " <@0>", id: "c" });
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["start", "reply", "editComment", "updateAnchors"])(
    "settles known editorial refusals for %s and keeps ambiguous responses unknown",
    async (method) => {
      for (const [status, code, issue] of [
        [400, "VALIDATION_ERROR", method === "updateAnchors" ? "anchors" : "mentions"],
        [403, "FORBIDDEN", "editorial permissions"],
        [403, "INSUFFICIENT_SCOPE", "content:write"],
        [503, "INSUFFICIENT_SCOPE", undefined],
        [500, "VALIDATION_ERROR", undefined],
        [400, "HTTP_ERROR", undefined],
        [404, "NOT_FOUND", undefined],
      ] as const) {
        const { session, queue, send, actions } = setup();
        const notes = (await session(collectionEntry)).child("Discussion");
        const target =
          method === "reply" || method === "editComment" ? notes.child("Thread", "t") : notes;
        const args =
          method === "updateAnchors"
            ? {
                revision: "1",
                changes: [{ threadId: "t", state: "attached", anchor: { type: "entry" } }],
              }
            : { body: "Review <@user>", id: "c" };
        await target.write(method, args);
        send.mockRejectedValueOnce(new ProviderError(status, code));
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
        expect(failed?.retryable).toBe(false);
        expect(!!failed?.outcomeUnknown).toBe(!issue);
        if (issue) expect(failed?.message).toContain(issue);
        if (method === "start" && issue === "mentions") expect(failed?.message).toContain("anchor");
      }
    },
  );
  it("waits for an entry save before binding a discussion edit to its revision", async () => {
    const { session, queue, actions, get } = setup();
    const original = get.getMockImplementation()!;
    get.mockImplementation(async (path, options) =>
      path === "content/posts/en1"
        ? withBlock("News")
        : path.endsWith("/fields/body")
          ? bodyField
          : original(path, options),
    );
    const entry = await session(collectionEntry, "editing");
    const notes = entry.child("Discussion");
    await entry.write("update", { revision: "1", changes: { fields: { title: "New" } } });
    const start = {
      body: "Anchored",
      options: { revision: "1", anchor: { type: "block", field: "body", blockKey: "b" } },
    };
    await expect(notes.write("start", start)).rejects.toThrow("change to this revision is pending");
    await expect(
      notes.write("updateAnchors", {
        revision: "1",
        changes: [{ threadId: "t", anchor: { type: "entry" }, state: "attached" }],
      }),
    ).rejects.toThrow("change to this revision is pending");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    await notes.write("start", { body: "General" });
    await notes.child("Thread", "t").write("reply", { body: "Reply" });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await notes.write("start", start);
    expect(queue.submitAction).toHaveBeenCalledTimes(4);
  });
  it("rechecks attachments while previewing saved discussions without a revision change", async () => {
    const { session, get } = setup();
    const saved = {
      id: "t",
      collection: "posts",
      entryId: story.id,
      status: "open",
      anchor: { type: "entry" },
      comments: [],
      mentions: [],
    };
    let missing = false;
    let type = "portableText";
    const lookupField = vi.fn(async () => {
      if (missing) throw new ProviderError(404, "NOT_FOUND");
      return { item: { ...bodyField.item, type } };
    });
    get.mockImplementation(async (path) => {
      if (path.endsWith("/threads"))
        return {
          items: [saved, { ...saved, id: "orphan", anchor: { type: "field", field: "body" } }],
        };
      if (path.endsWith("/fields/body")) return lookupField();
      return withBlock("News");
    });
    const notes = (await session(collectionEntry)).child("Discussion");
    const anchor = { type: "field", field: "body" };
    const block = { type: "block", field: "body", blockKey: "b" };
    const start = () => notes.write("start", { body: "Note", options: { anchor } });
    const first = await start();
    const second = await start();
    await notes.write("updateAnchors", {
      revision: "1",
      changes: [{ threadId: "t", anchor: block, state: "attached" }],
    });
    await notes.write("updateAnchors", {
      revision: "1",
      changes: [{ threadId: "orphan", anchor: block, state: "orphaned" }],
    });
    const orphan = { id: "orphan", anchor: block, anchorState: "orphaned" };
    lookupField.mockClear();
    expect(await notes.read("list")).toMatchObject([
      { id: "t", anchor: block },
      orphan,
      { id: first },
      { id: second },
    ]);
    expect(lookupField).toHaveBeenCalledTimes(1);
    type = "blocks";
    expect(await notes.read("list")).toMatchObject([
      { id: "t", anchor: saved.anchor },
      orphan,
      { id: first },
      { id: second },
    ]);
    missing = true;
    expect(await notes.read("list")).toMatchObject([{ id: "t", anchor: saved.anchor }, orphan]);
    missing = false;
    type = "portableText";
    expect(await notes.read("list")).toMatchObject([
      { id: "t", anchor: block },
      orphan,
      { id: first },
      { id: second },
    ]);
  });
  it.each(["delete", "deleteComment"])(
    "allows %s on an exact entry in Trash and checks it again before dispatch",
    async (method) => {
      const { session, queue, get, actions, send } = setup();
      const saved = {
        id: "t",
        collection: "posts",
        entryId: story.id,
        status: "open",
        comments: [{ id: "c", body: "Note", can: { delete: true } }],
        can: { delete: true },
        mentions: [],
      };
      let present = true;
      get.mockImplementation(async (path, params) => {
        if (path === "content/posts/en1/threads") {
          if (params?.status === "all" && !params.cursor) return { items: [], nextCursor: "more" };
          return { items: present ? [saved] : [] };
        }
        if (path.endsWith("/trash")) throw new ResponseTooLargeError();
        throw new ProviderError(404, "NOT_FOUND");
      });
      const notes = (await session(collectionEntry)).child("Discussion");
      const thread = notes.child("Thread", "t");
      const remove = () => thread.write(method, method === "deleteComment" ? { id: "c" } : {});
      for (const edit of ["reply", "editComment", "setStatus"])
        await expect(
          thread.write(edit, { id: "c", body: "No", status: "resolved" }),
        ).rejects.toThrow();
      expect(queue.submitAction).not.toHaveBeenCalled();
      await remove();
      expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(false);
      expect(await notes.read("list")).toEqual([]);
      present = false;
      expect(await notes.read("list")).toEqual([]);
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(send).not.toHaveBeenCalled();
      await expect(remove()).rejects.toThrow();
      get.mockResolvedValueOnce({ items: [{ ...saved, entryId: "other" }] });
      await expect(remove()).rejects.toThrow("not found on this entry");
      get.mockResolvedValueOnce({ items: [{ ...saved, collection: "other" }] });
      await expect(remove()).rejects.toThrow("not found on this entry");
      expect(get.mock.calls.some(([path]) => path.endsWith("/trash"))).toBe(false);
      present = true;
      await remove();
      await actions.apply(queue.submitAction.mock.calls[1][0]);
      expect(send).toHaveBeenCalledExactlyOnceWith(
        "DELETE",
        "content/posts/en1/threads/t" + (method === "delete" ? "" : "/comments/c"),
        undefined,
        undefined,
      );
    },
  );
  it.each(["delete", "deleteComment"])(
    "uses the selected discussion page before scanning oversized threads for %s",
    async (method) => {
      const { session, get, queue, send, actions } = setup();
      const notes = (await session(collectionEntry)).child("Discussion");
      const saved = {
        id: "short",
        collection: "posts",
        entryId: story.id,
        status: "open",
        can: { delete: true },
        comments: [{ id: "c", can: { delete: true } }],
        mentions: [],
      };
      let overflow = false;
      get.mockImplementation(async (path, params) => {
        if (!path.endsWith("/threads") || params?.status !== "open")
          throw new ResponseTooLargeError();
        if (params?.cursor === "after") return { items: [saved] };
        if (overflow) throw new ResponseTooLargeError();
        return { items: [{ ...saved, id: "early" }], nextCursor: "after" };
      });
      const pages = notes.pages("list", { status: "open" });
      await pages.next();
      expect(await pages.next()).toMatchObject([{ id: "short" }]);
      overflow = true;
      const thread = notes.child("Thread", "short");
      await thread.write(method, method === "delete" ? {} : { id: "c" });
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(get.mock.calls.slice(2)).toEqual(
        Array.from({ length: 2 }, () => [
          "content/posts/en1/threads",
          { status: "open", cursor: "after", limit: 40 },
        ]),
      );
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it("falls back from an expired thread page and checks the permission again", async () => {
    const { session, get, queue, actions, send } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const saved = {
      id: "t",
      collection: "posts",
      entryId: story.id,
      status: "open",
      can: { delete: true },
      comments: [],
      mentions: [],
    };
    get.mockResolvedValue({ items: [saved] });
    await notes.read("list", { status: "open" });
    await notes.child("Thread", "t").write("delete");
    get.mockRejectedValueOnce(new ProviderError(400, "INVALID_CURSOR"));
    saved.can.delete = false;
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(get).toHaveBeenLastCalledWith(
      "content/posts/en1/threads",
      expect.objectContaining({ status: "all" }),
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps another editor's reply visible when it prevents a pending thread deletion", async () => {
    const { session, get, queue, actions, send } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const saved = {
      id: "t",
      collection: "posts",
      entryId: story.id,
      status: "open",
      can: { delete: true },
      comments: [{ id: "a", body: "First" }],
      mentions: [],
    };
    get.mockImplementation(async () => ({ items: [saved] }));
    const thread = notes.child("Thread", "t");
    await thread.write("delete");
    expect(await notes.read("list")).toEqual([]);
    saved.can.delete = false;
    saved.comments.push({ id: "b", body: "Keep this" });
    expect(await notes.read("list")).toMatchObject([{ id: "t", comments: saved.comments }]);
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(failed?.message).toContain("permission");
    expect(send).not.toHaveBeenCalled();
    await expect(thread.write("delete")).rejects.toThrow("permission");
  });
  it("serializes overlapping anchor moves per thread in the same branch", async () => {
    const { session, get, queue, actions } = setup();
    const notes = (await session(collectionEntry, "edit")).child("Discussion");
    const other = (await session(collectionEntry, "other")).child("Discussion");
    get.mockImplementation(async (path) => {
      if (path.endsWith("/threads"))
        return {
          items: [
            {
              id: "t",
              collection: "posts",
              entryId: story.id,
              anchor: { type: "field", field: "gone" },
              comments: [],
            },
          ],
        };
      if (path.endsWith("/fields/gone")) throw new ProviderError(404, "NOT_FOUND");
      if (path.endsWith("/fields/title")) return titleField;
      return { item: story, _rev: "1" };
    });
    const move = (threadId: string) =>
      notes.write("updateAnchors", {
        revision: "1",
        changes: [{ threadId, state: "attached", anchor: { type: "field", field: "title" } }],
      });
    const orphan = (discussion: Session = notes) =>
      discussion.write("updateAnchors", {
        revision: "1",
        changes: [{ threadId: "t", state: "orphaned", anchor: { type: "field", field: "gone" } }],
      });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    queue.submitAction.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const first = move("t");
    await entered.promise;
    try {
      await expect(orphan(notes)).rejects.toThrow("anchor update is pending");
    } finally {
      release.resolve();
      await first;
    }
    await expect(orphan(notes)).rejects.toThrow("anchor update is pending");
    await orphan(other);
    await move("different");
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await orphan(notes);
    expect(queue.submitAction).toHaveBeenCalledTimes(4);
  });
  it("suppresses a whole anchor batch if orphaning would switch to a missing field", async () => {
    const { session, get, queue, actions, send } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const saved = {
      id: "t",
      collection: "posts",
      entryId: story.id,
      status: "open",
      anchor: { type: "entry" },
      comments: [],
      mentions: [],
    };
    let missing = false;
    get.mockImplementation(async (path) => {
      if (path.endsWith("/threads")) return { items: [saved, { ...saved, id: "other" }] };
      if (path.endsWith("/fields/body")) {
        if (missing) throw new ProviderError(404, "NOT_FOUND");
        return bodyField;
      }
      return { item: story, _rev: "1" };
    });
    const update = () =>
      notes.write("updateAnchors", {
        revision: "1",
        changes: [
          { threadId: "t", anchor: { type: "field", field: "body" }, state: "orphaned" },
          { threadId: "other", anchor: { type: "entry" }, state: "attached" },
        ],
      });
    await update();
    expect(await notes.read("list")).toMatchObject([
      { anchorState: "orphaned" },
      { anchorState: "attached" },
    ]);
    missing = true;
    const list = await notes.read<Data[]>("list");
    expect(list[0].anchor).toEqual({ type: "entry" });
    expect(list[1].anchorState).toBeUndefined();
    await expect(update()).rejects.toThrow("original field");
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.message).toContain("original field");
    expect(send).not.toHaveBeenCalled();
  });
  it("shows only saved threads once Trash blocks unbound discussion writes", async () => {
    const { session, get } = setup();
    const notes = (await session(collectionEntry)).child("Discussion");
    const thread = {
      id: "t",
      entryId: story.id,
      collection: "posts",
      status: "open",
      mentions: [],
      comments: [],
    };
    let trashed = false;
    get.mockImplementation(async (path, params) => {
      if (path.endsWith("/threads"))
        return {
          items: params?.cursor ? [] : [thread],
          nextCursor: params?.cursor ? undefined : "more",
        };
      if (trashed) throw new ProviderError(404, "NOT_FOUND");
      return { item: story, _rev: "1" };
    });
    const id = await notes.write("start", { body: "New note" });
    await notes.child("Thread", "t").write("reply", { body: "Reply" });
    const cursor = notes.pages("list", { status: "open" });
    expect(await cursor.next()).toMatchObject([{ id: "t", comments: [{ body: "Reply" }] }, { id }]);
    trashed = true;
    await expect(cursor.next()).rejects.toThrow("new discussion list");
    expect(await notes.read("list", { status: "open" })).toMatchObject([{ id: "t", comments: [] }]);
    expect(get).toHaveBeenLastCalledWith(
      "content/posts/en1/threads",
      expect.objectContaining({ status: "open" }),
    );
    trashed = false;
    expect(await notes.read("list")).toMatchObject([
      { id: "t", comments: [{ body: "Reply" }] },
      { id },
    ]);
  });
  it("previews status changes, edits, anchors and deleted editorial comments", async () => {
    const { session, get } = setup();
    const saved = {
      id: "t",
      entryId: story.id,
      collection: "posts",
      status: "open",
      mentions: [],
      can: { resolve: true },
      comments: [
        { id: "a", body: "First", can: { delete: true, edit: true } },
        { id: "b", body: "Second", can: { delete: true } },
      ],
    };
    get.mockImplementation(async (path, params) =>
      path.endsWith("/threads")
        ? { items: params?.status === "resolved" ? [] : [saved] }
        : { item: story, _rev: "1" },
    );
    const notes = (await session(collectionEntry)).child("Discussion");
    const thread = notes.child("Thread", "t");
    await thread.write("setStatus", { status: "resolved" });
    await thread.write("editComment", { id: "a", body: "Updated" });
    await thread.write("deleteComment", { id: "b" });
    await notes.write("updateAnchors", {
      revision: "1",
      changes: [{ threadId: "t", anchor: { type: "entry" }, state: "orphaned" }],
    });
    expect(await notes.read("list")).toEqual([]);
    expect(await notes.read("list", { status: "resolved" })).toMatchObject([
      {
        status: "resolved",
        anchor: { type: "entry" },
        anchorState: "orphaned",
        comments: [
          { body: "Updated", editedAt: expect.any(String) },
          { body: "", deletedAt: expect.any(String) },
        ],
      },
    ]);
    await thread.write("deleteComment", { id: "a" });
    expect(await notes.read("list", { status: "all" })).toEqual([]);
  });
  it("rechecks a linked entry that was unpublished after reading the source", async () => {
    const { session, get, queue, api } = setup();
    const sourceItem = {
      ...story,
      status: "published",
      references: { related: { children: [{ id: "other", collection: "pages" }] } },
    };
    get.mockResolvedValueOnce({ item: sourceItem });
    const entry = await session(article);
    await entry.read("references");
    const ids = queue.authorizeObservation.mock.calls[0][0].subresources!;
    const target = { id: "other", type: "pages", status: "draft" };
    get.mockResolvedValueOnce({ item: sourceItem }).mockResolvedValueOnce({ item: target });
    expect(await canRead(api, ids)).toEqual([true, false]);
    expect(get.mock.calls.at(-1)?.[0]).toBe("content/pages/other");
    get
      .mockResolvedValueOnce({ item: sourceItem })
      .mockResolvedValueOnce({ item: target, _rev: "1" });
    expect(await canRead(api, ids)).toEqual([true, true]);
  });
  it("keeps relation selections on the collection even for translatable reference fields", async () => {
    const { api, get } = setup();
    const relation = {
      slug: "related",
      type: "reference",
      translatable: true,
      validation: { relation: "topics" },
    };
    get.mockImplementation(async (path) =>
      path.startsWith("schema/")
        ? { item: { ...model, fields: [relation] } }
        : { item: { ...story, references: { related: { children: [] } } }, _rev: "1" },
    );
    const edit = { changes: { references: { related: { expected: [], replacement: ["other"] } } } };
    for (const method of ["update", "publish", "schedule", "restoreRevision"]) {
      const args = method === "update" ? edit : {};
      await expect(checkEdit(api, article, method, args)).rejects.toThrow("through its collection");
      await expect(checkEdit(api, { ...article, single: false }, method, args)).resolves.toBe(
        false,
      );
    }
    await expect(
      checkEdit(api, collectionEntry, "update", { changes: { fields: { title: "Local" } } }),
    ).resolves.toBe(false);
  });
  it.each([
    ["Section", "listSections"],
    ["WidgetArea", "listWidgetAreas"],
    ["Menu", "listMenus"],
  ] as const)(
    "leaves a replacement %s visible and refuses the old deletion",
    async (kind, method) => {
      const { session, get, queue, actions, send } = setup();
      const layout = await session({ kind: "Layout" });
      const locale = kind === "Menu" ? "en" : undefined;
      const resource = layout.child(kind, "hero", locale);
      const row = {
        id: "saved",
        name: "hero",
        slug: "hero",
        label: "Hero",
        locale,
        source: "user",
        items: [],
        widgets: [],
      };
      get.mockImplementation(async (path) => (path.endsWith("/hero") ? row : { items: [row] }));
      const args =
        kind === "Menu"
          ? { expectedItemsVersion: (await resource.read<Data>("read")).itemsVersion }
          : kind === "WidgetArea"
            ? { expectedWidgetsVersion: (await resource.read<Data>("read")).widgetsVersion }
            : {};
      queue.authorizeObservation.mockClear();
      await resource.write("delete", args);
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
      expect(await layout.read(method, { locale })).toEqual([]);
      await expect(resource.read("read")).rejects.toThrow("deleted");
      row.id = "replacement";
      expect(await layout.read(method, { locale })).toHaveLength(1);
      await expect(resource.read("read")).resolves.toBeDefined();
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "layout resource changed",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("settles a confirmed missing layout row but leaves a failed read retryable", async () => {
    const { session, get, queue, actions, send } = setup();
    const hero = (await session({ kind: "Layout" })).child("Section", "hero");
    get.mockResolvedValue({ id: "saved", slug: "hero", source: "user" });
    await hero.write("delete");
    const first = queue.submitAction.mock.calls[0][0];
    get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
    await expect(actions.apply(first)).rejects.toThrow();
    await expect(hero.read("read")).rejects.toThrow("deleted");
    get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
    await expect(actions.apply(first)).rejects.toThrow("layout resource changed");
    await expect(hero.read("read")).resolves.toMatchObject({ id: "saved" });
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps theme sections visible and rechecks the saved source before deletion", async () => {
    const { session, get, queue, actions, send } = setup();
    const layout = await session({ kind: "Layout" });
    const section = layout.child("Section", "hero");
    const hero = { id: "one", slug: "hero", source: "theme" };
    get.mockImplementation(async (path) => (path === "sections" ? { items: [hero] } : hero));
    await expect(section.write("delete")).rejects.toThrow("user copy");
    expect(queue.submitAction).not.toHaveBeenCalled();
    hero.source = "user";
    await section.write("delete");
    hero.source = "theme";
    expect(await layout.read("listSections")).toEqual([hero]);
    expect(await section.read("read")).toEqual(hero);
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow("user copy");
    expect(send).not.toHaveBeenCalled();
    hero.source = "import";
    await section.write("delete");
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenCalledWith("DELETE", "sections/hero", undefined, undefined);
  });
  it("keeps widget-area history readable after deletion while rechecking the live pin", async () => {
    const { api, session, get, queue } = setup();
    const area = await session({ kind: "WidgetArea", id: "footer", pin: "one" });
    get.mockResolvedValueOnce({ name: "footer", id: "one", widgets: [{ id: "widget" }] });
    await area.read("read");
    const [inventory, legacy] = requirements(origin, [["widget-areas"], ["area", "footer", "one"]]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual([inventory]);
    get.mockResolvedValueOnce({ name: "footer", id: "two", widgets: [] });
    await expect(area.read("read")).rejects.toThrow("different resource");
    const cancel = vi.fn();
    get.mockRejectedValue(new ResponseTooLargeError());
    vi.mocked(api.binary).mockImplementation(async (path) => {
      expect(path).toBe("widget-areas");
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
          },
          cancel,
        }),
      );
    });
    expect(await canRead(api, [inventory, legacy])).toEqual([true, true]);
    expect(cancel).toHaveBeenCalledTimes(1);
    vi.mocked(api.binary).mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [inventory, legacy])).toEqual([false, false]);
  });
  it("requires a complete widget order and discards a stale preview before applying", async () => {
    const { session, get, queue, actions, send } = setup();
    const area = (await session({ kind: "Layout" })).child("WidgetArea", "footer");
    const widgets = ["a", "b", "c", "d"].map((id) => ({ id }));
    get.mockResolvedValue({ id: "area", name: "footer", widgets });
    for (const ids of [["d"], ["a", "b", "c", "c"], ["a", "b", "c", "other"], []])
      await expect(area.write("reorder", { ids })).rejects.toThrow("exactly once");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    await area.write("reorder", { ids: ["d", "c", "b", "a"] });
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    expect(await area.read("read")).toMatchObject({ widgets: widgets.toReversed() });
    widgets[2] = { id: "new" };
    expect(await area.read("read")).toMatchObject({ widgets });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "exactly once",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["add", "remove", "reorder", "edit"])(
    "invalidates widget area deletion after a widget %s",
    async (method) => {
      const { session, get, actions, queue, send } = setup();
      const layout = await session({ kind: "Layout" });
      const area = layout.child("WidgetArea", "footer");
      const row = { id: "area", name: "footer", label: "Footer" };
      const widgets = [
        { id: "a", content: "First" },
        { id: "b", content: "Second" },
      ];
      get.mockImplementation(async (path) =>
        path === "widget-areas" ? { items: [row] } : { ...row, widgets },
      );
      const current = await area.read<Data>("read");
      const remove = () => area.write("delete", { expectedWidgetsVersion: current.widgetsVersion });
      await expect(area.write("delete")).rejects.toThrow("widgetsVersion");
      await remove();
      const [id, approval] = queue.submitAction.mock.calls[0];
      expect(approval.autoApprovable).toBe(false);
      expect(JSON.stringify(approval)).toContain("every widget");
      expect(await layout.read("listWidgetAreas")).toEqual([]);
      await expect(area.read("read")).rejects.toThrow("deleted");
      if (method === "add") widgets.push({ id: "c", content: "Third" });
      if (method === "remove") widgets.pop();
      if (method === "reorder") widgets.reverse();
      if (method === "edit") widgets[0].content = "Updated";
      expect(await layout.read("listWidgetAreas")).toMatchObject([{ name: "footer" }]);
      expect((await area.read<Data>("read")).widgetsVersion).not.toBe(current.widgetsVersion);
      const { failed } = await actions.applyResult(id);
      expect(failed?.message).toContain("widgets changed");
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      await expect(remove()).rejects.toThrow("widgets changed");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("waits for pending widget changes before deleting the area", async () => {
    const { session, get } = setup();
    const area = (await session({ kind: "Layout" })).child("WidgetArea", "footer");
    get.mockResolvedValue({ id: "area", name: "footer", widgets: [] });
    const { widgetsVersion } = await area.read<Data>("read");
    await area.write("addWidget", { widget: { type: "content" } });
    expect((await area.read<Data>("read")).widgetsVersion).toBeUndefined();
    await expect(area.write("delete", { expectedWidgetsVersion: widgetsVersion })).rejects.toThrow(
      "pending widget area decision",
    );
  });
  it.each(["addWidget", "deleteWidget"])(
    "waits for an in-flight %s before checking the complete widget order",
    async (method) => {
      const { session, queue, get } = setup();
      const area = (await session({ kind: "Layout" }, "editing")).child("WidgetArea", "footer");
      get.mockResolvedValue({ id: "area", name: "footer", widgets: [{ id: "a" }, { id: "b" }] });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      queue.submitAction.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
      });
      const change = area.write(
        method,
        method === "addWidget" ? { widget: { type: "content" } } : { id: "a" },
      );
      await entered.promise;
      get.mockClear();
      const order = expect(area.write("reorder", { ids: ["b", "a"] })).rejects.toThrow(
        "exactly once",
      );
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(get).not.toHaveBeenCalled();
      } finally {
        release.resolve();
      }
      const provisional = await change;
      await order;
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      await area.write("reorder", {
        ids: method === "addWidget" ? [provisional, "b", "a"] : ["b"],
      });
      expect(queue.submitAction).toHaveBeenCalledTimes(2);
    },
  );
  it("orders provisional widgets against the editing branch and dispatches their saved IDs", async () => {
    const { session, get, send, queue, actions } = setup();
    const area = (await session({ kind: "Layout" }, "editing")).child("WidgetArea", "footer");
    const other = (await session({ kind: "Layout" }, "other")).child("WidgetArea", "footer");
    const widgets = [{ id: "a" }, { id: "b" }];
    get.mockResolvedValue({ id: "area", name: "footer", widgets });
    await area.write("deleteWidget", { id: "a" });
    const next = await area.write("addWidget", { widget: { type: "content" } });
    const ids = [next, "b"];
    await expect(other.write("reorder", { ids })).rejects.toThrow("exactly once");
    await area.write("reorder", { ids });
    expect(await area.read("read")).toMatchObject({ widgets: ids.map((id) => ({ id })) });
    const [remove, add, order] = queue.submitAction.mock.calls.map(([id]) => id);
    await actions.apply(remove, "editing");
    widgets.shift();
    send.mockResolvedValueOnce({ id: "saved" });
    await actions.apply(add, "editing");
    widgets.push({ id: "saved" });
    expect(await area.read("read")).toMatchObject({ widgets: widgets.toReversed() });
    await actions.apply(order, "editing");
    expect(send).toHaveBeenLastCalledWith(
      "POST",
      "widget-areas/footer/reorder",
      { widgetIds: ["saved", "b"] },
      undefined,
    );
  });
  it("omits deleted sections only on the editing branch and keeps the provider cursor", async () => {
    const { session, queue, actions, get } = setup();
    const layout = await session({ kind: "Layout" }, "editing");
    const other = await session({ kind: "Layout" }, "other");
    const removed = { id: "one", slug: "hero", source: "user", content: [{ text: "Old" }] };
    const kept = { id: "two", slug: "footer" };
    get.mockImplementation(async (path, query) => {
      if (path === "sections/hero") return removed;
      if (path !== "sections") throw Error(path);
      return query?.cursor === "next"
        ? { items: [kept] }
        : { items: [removed], nextCursor: "next" };
    });
    await layout.child("Section", "hero").write("delete");
    const pages = layout.pages("listSections");
    expect(await pages.next()).toEqual([]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["sections"]]),
    );
    expect(await pages.next()).toEqual([kept]);
    expect(await pages.next()).toBeNull();
    pages.close();
    expect(await other.read("listSections")).toEqual([removed]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await layout.read("listSections")).toEqual([removed]);
  });
  it.each([true, false])(
    "deduplicates sections after a title change queued before page one=%s",
    async (early) => {
      const { session, get, queue, actions } = setup();
      const layout = await session({ kind: "Layout" });
      const row = { id: "one", title: "Alpha", slug: "hero", content: [] };
      const second = { id: "two", title: "Bravo", slug: "middle", content: [] };
      const last = { id: "three", title: "Charlie", slug: "footer", content: [] };
      get.mockImplementation(async (path, query) => {
        if (path === "sections/hero") return { item: row };
        if (query?.cursor === "bravo") return { items: [last, row] };
        if (query?.cursor === "alpha") return { items: [second], nextCursor: "bravo" };
        return { items: [row], nextCursor: "alpha" };
      });
      const edit = () =>
        layout.child("Section", "hero").write("update", { patch: { title: "Zulu" } });
      const pages = layout.pages("listSections");
      if (early) await edit();
      expect(await pages.next()).toEqual([{ ...row, title: early ? "Zulu" : "Alpha" }]);
      if (!early) await edit();
      expect(await pages.next()).toEqual([second]);
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      row.title = "Zulu";
      expect(await pages.next()).toEqual([last]);
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it("shares queued section edits across detail, paged inventory and review in just the editing chat", async () => {
    const { session, get, queue, actions, send } = setup();
    const layout = await session({ kind: "Layout" }, "edit");
    const other = await session({ kind: "Layout" }, "other");
    const section = layout.child("Section", "hero");
    const hero: Data = {
      id: "one",
      slug: "hero",
      title: "Title",
      source: "user",
      content: [{ text: "Old" }],
    };
    const first = { id: "two", slug: "footer" };
    get.mockImplementation(async (path, query) => {
      if (path === "sections/hero") return { item: hero };
      return query?.cursor ? { items: [hero] } : { items: [first], nextCursor: "next" };
    });
    const patch = { content: [], description: "Intro", previewMediaId: "saved" };
    await replaceBlocks(section, patch);
    const pages = layout.pages("listSections");
    expect(await pages.next()).toEqual([first]);
    const expected = { ...hero, ...patch };
    expect(await pages.next()).toEqual([expected]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["sections"]]),
    );
    expect(await pages.next()).toBeNull();
    pages.close();
    expect(await section.read("read")).toEqual({
      ...expected,
      contentFingerprint: expect.any(String),
    });
    const clear = { description: "", previewMediaId: null };
    await section.write("update", { patch: clear });
    expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(false);
    const independent = other.child("Section", "hero");
    expect(await independent.read("read")).toEqual({
      ...hero,
      contentFingerprint: expect.any(String),
    });
    await independent.write("update", { patch: clear });
    expect(queue.submitAction.mock.calls[2][1].autoApprovable).toBe(true);
    await actions.apply(queue.submitAction.mock.calls[0][0], "edit");
    Object.assign(hero, {
      content: [],
      description: patch.description,
      previewUrl: "/_emdash/media/saved.png",
    });
    await actions.apply(queue.submitAction.mock.calls[1][0], "edit");
    expect(send).toHaveBeenLastCalledWith("PUT", "sections/hero", clear, undefined);
    await expect(actions.apply(queue.submitAction.mock.calls[2][0], "other")).rejects.toThrow(
      "manual review",
    );
  });
  it("leaves replacement sections alone when a queued edit used the previous ID", async () => {
    const { session, get, queue } = setup();
    const layout = await session({ kind: "Layout" });
    const row = { id: "old", slug: "hero", content: [] };
    get.mockImplementation(async (path) =>
      path === "sections" ? { items: [row] } : { item: row },
    );
    const hero = layout.child("Section", "hero");
    await hero.write("update", { patch: { description: "Intro" } });
    row.id = "new";
    expect(await layout.read("listSections")).toEqual([row]);
    await hero.write("update", { patch: { description: "" } });
    expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(true);
  });
  it("keeps section history readable after deletion and still checks the pin on live reads", async () => {
    const { api, session, get, queue } = setup();
    const section = { id: "original", slug: "hero", title: "Welcome" };
    const selected = await session({ kind: "Section", id: "hero", pin: section.id });
    get.mockResolvedValueOnce(section).mockResolvedValueOnce({ items: [section] });
    await selected.read("read");
    await (await session({ kind: "Layout" })).read("listSections");
    const [hinted, stable, list] = requirements(origin, [
      ["section", section.slug, section.id],
      ["section", section.id],
      ["sections"],
    ]);
    for (const [d] of queue.authorizeObservation.mock.calls) expect(d.subresources).toEqual([list]);
    get.mockResolvedValueOnce({ ...section, id: "replacement" });
    await expect(selected.read("read")).rejects.toThrow("different resource");
    get.mockClear().mockRejectedValue(new ProviderError(404, "NOT_FOUND"));
    vi.mocked(api.binary).mockImplementation(async (path) => {
      expect(path).toBe("sections");
      return Response.json({ items: [] });
    });
    expect(await canRead(api, [hinted, stable, list])).toEqual([true, true, true]);
    expect(get).not.toHaveBeenCalled();
    vi.mocked(api.binary).mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [hinted, stable, list])).toEqual([false, false, false]);
  });
  it.each(["Menu", "Section", "WidgetArea"] as const)(
    "checks the returned %s ID and only writes through Layout",
    async (kind) => {
      const { session, queue, actions, send, get } = setup();
      const ref: Ref = {
        kind,
        id: "hero",
        pin: "stable",
        locale: kind === "Menu" ? "en" : undefined,
      };
      const direct = await session(ref);
      expect(allowedKinds({ ...grant, ref })).toEqual([]);
      expect(scopes(kind)).toEqual(["content:read"]);
      expect(sessionTypes(source, kind)).not.toContain("delete(");
      expect(sessionTypes(source, "Layout")).toContain("interface EmDashLayout" + kind + " ");
      const item = {
        id: "stable",
        name: "hero",
        slug: "hero",
        source: "user",
        locale: "en",
        items: [],
        widgets: [],
      };
      get.mockResolvedValueOnce({ ...item, id: "replacement" }).mockResolvedValueOnce(item);
      await expect(direct.read("read")).rejects.toThrow("different resource");
      expect(get).toHaveBeenCalledTimes(1);
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
      await direct.read("read");
      expect(get).toHaveBeenCalledTimes(2);
      await expect(direct.write("delete")).rejects.toThrow("Layout");
      expect(queue.submitAction).not.toHaveBeenCalled();
      const layout = await session({ kind: "Layout" });
      get.mockResolvedValue(item);
      const resource = layout.child(kind, "hero", ref.locale);
      await resource.write(
        "delete",
        kind === "Menu"
          ? { expectedItemsVersion: (await resource.read<Data>("read")).itemsVersion }
          : kind === "WidgetArea"
            ? { expectedWidgetsVersion: (await resource.read<Data>("read")).widgetsVersion }
            : {},
      );
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      const path = { Menu: "menus", Section: "sections", WidgetArea: "widget-areas" }[kind];
      expect(send.mock.calls[0].slice(0, 2)).toEqual(["DELETE", path + "/hero"]);
    },
  );
  it.each([{ slug: "landing" }, { content: [{ text: "Replacement" }] }])(
    "keeps section edits tied to the reviewed row %o",
    async (patch) => {
      const { session, queue, actions, get, send } = setup();
      const section = (await session({ kind: "Layout" })).child("Section", "hero");
      const row = { id: "original", slug: "hero", source: "user", content: [] };
      get.mockResolvedValue(row);
      if ("content" in patch) await replaceBlocks(section, patch);
      else await section.write("update", { patch });
      expect(await section.read("read")).toMatchObject(patch);
      row.id = "replacement";
      expect(await section.read("read")).toEqual({
        ...row,
        contentFingerprint: expect.any(String),
      });
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "layout resource changed",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each([
    { description: "" },
    { description: "   " },
    { previewMediaId: null },
    { previewMediaId: "unverified-id" },
    { keywords: ["kept"] },
  ])("checks section removals at submission and dispatch for %j", async (patch) => {
    const { session, queue, get, send, actions } = setup();
    const hero = (await session({ kind: "Layout" })).child("Section", "hero");
    const row: Data = { id: "hero1", slug: "hero", title: "Hero", source: "user", content: [] };
    get.mockResolvedValue({ item: row });
    await hero.write("update", { patch });
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    Object.assign(row, {
      description: "Saved copy",
      previewUrl: "/_emdash/media/original.png",
      keywords: ["kept", "extra"],
    });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "manual review",
    );
    expect(send).not.toHaveBeenCalled();
    await hero.write("update", { patch });
    const [id, review] = queue.submitAction.mock.calls[1];
    expect(review.autoApprovable).toBe(false);
    expect(JSON.stringify(review)).toContain("Remove saved section content");
    await actions.apply(id);
    expect(send).toHaveBeenCalledWith("PUT", "sections/hero", patch, undefined);
  });
  it.each([null, "new-media"])(
    "hides the saved preview URL when the pending image is %j",
    async (previewMediaId) => {
      const { session, get, queue } = setup();
      const layout = await session({ kind: "Layout" });
      const saved = {
        id: "one",
        slug: "hero",
        source: "user",
        title: "Hero",
        content: [],
        previewUrl: "/_emdash/media/uploads/hero #1.png",
      };
      get.mockImplementation(async (path) =>
        path === "sections" ? { items: [saved] } : { item: saved },
      );
      const hero = layout.child("Section", saved.slug);
      const visible = { ...saved, previewUrl: "/_emdash/api/media/file/uploads/hero%20%231.png" };
      expect(await hero.read("read")).toEqual({
        ...visible,
        contentFingerprint: expect.any(String),
      });
      expect(await layout.read("listSections")).toEqual([visible]);
      saved.previewUrl = visible.previewUrl;
      expect(await hero.read("read")).toEqual({
        ...visible,
        contentFingerprint: expect.any(String),
      });
      expect(await layout.read("listSections")).toEqual([visible]);
      await hero.write("update", { patch: { previewMediaId } });
      const { previewUrl: _old, ...rest } = saved;
      expect(await hero.read("read")).toEqual({
        ...rest,
        previewMediaId,
        contentFingerprint: expect.any(String),
      });
      expect(await layout.read("listSections")).toEqual([{ ...rest, previewMediaId }]);
      const review = queue.submitAction.mock.calls[0][1];
      expect(review.autoApprovable).toBe(false);
      if (previewMediaId)
        expect(JSON.stringify(review)).toContain("replacement media is unavailable");
    },
  );
  it("keeps section search on saved matches and the listed slug usable before a rename", async () => {
    const { session, get } = setup();
    const layout = await session({ kind: "Layout" });
    const row = {
      id: "one",
      slug: "hero",
      title: "Hero",
      source: "user",
      keywords: ["banner"],
      description: "Front",
      content: [],
    };
    get.mockImplementation(async (path, query) => {
      if (path === "sections/hero") return { item: row };
      if (path !== "sections") throw new ProviderError(404, "NOT_FOUND");
      if (query?.cursor) return { items: [] };
      return { items: query?.search === "Welcome" ? [] : [row], nextCursor: "end" };
    });
    const patch = { title: "Welcome", description: "New", keywords: ["hello"], slug: "welcome" };
    await layout.child("Section", "hero").write("update", { patch });
    const [listed] = await layout.read<{ slug: string }[]>("listSections", {
      options: { source: "user" },
    });
    expect(listed).toEqual({ ...row, ...patch, slug: row.slug });
    expect(await layout.child("Section", listed.slug).read("read")).toMatchObject(patch);
    for (const search of ["Hero", "banner", "Front", "Welcome"]) {
      const pages = layout.pages("listSections", { options: { search } });
      expect(await pages.next()).toEqual(search === "Welcome" ? [] : [row]);
      expect(await pages.next()).toEqual([]);
      expect(await pages.next()).toBeNull();
      pages.close();
    }
  });
  it("requires the same section ID even when a new row at the slug has identical content", async () => {
    const { session, get, queue } = setup();
    const section = (await session({ kind: "Layout" })).child("Section", "hero");
    const saved = { id: "one", slug: "hero", content: [] };
    get.mockResolvedValue({ item: saved });
    const before = await section.read<Data>("read");
    saved.id = "two";
    await expect(
      section.write("update", {
        patch: {
          content: [{ text: "New" }],
          expectedSectionId: before.id,
          expectedContentFingerprint: before.contentFingerprint,
        },
      }),
    ).rejects.toThrow("expectedSectionId");
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("resolves the section ID from a read made before the creation saved", async () => {
    const { session, get, queue, actions, send } = setup();
    const layout = await session({ kind: "Layout" });
    const input = { slug: "hero", title: "Title", content: [] };
    const key = await layout.write("createSection", { input });
    const section = layout.child("Section", key);
    const before = await section.read<Data>("read");
    expect(before.id).toBe(key);
    const saved = { ...input, id: "stored", source: "user" };
    send.mockResolvedValueOnce(saved);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue(saved);
    const content = [{ text: "New" }];
    await section.write("update", {
      patch: {
        content,
        expectedSectionId: before.id,
        expectedContentFingerprint: before.contentFingerprint,
      },
    });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenLastCalledWith("PUT", "sections/hero", { content }, undefined);
  });
  it("requires the block fingerprint from the caller's read before staging a replacement", async () => {
    const { session, get, queue, actions, send } = setup();
    const saved = { id: "one", slug: "hero", content: [{ text: "Original" }] };
    get.mockResolvedValue({ item: saved });
    const section = (await session({ kind: "Layout" })).child("Section", "hero");
    const { contentFingerprint } = await section.read<Data>("read");
    expect(contentFingerprint).toMatch(/^[a-f0-9]{64}$/);
    saved.content.push({ text: "Added before submission" });
    const patch = { content: [{ text: "New" }] };
    for (const expectedContentFingerprint of [undefined, contentFingerprint])
      await expect(
        section.write("update", {
          patch: { ...patch, expectedContentFingerprint, expectedSectionId: saved.id },
        }),
      ).rejects.toThrow("expectedContentFingerprint");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await replaceBlocks(section, patch);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledWith("PUT", "sections/hero", patch, undefined);
  });
  it("refuses a section replacement after an editor adds a block to the same row", async () => {
    const { session, queue, get, send, actions } = setup();
    const saved = {
      id: "section",
      slug: "hero",
      title: "Original",
      source: "user",
      content: [{ text: "A" }],
    };
    get.mockImplementation(async (path) =>
      path === "sections" ? { items: [saved] } : { item: saved },
    );
    const layout = await session({ kind: "Layout" });
    const hero = layout.child("Section", "hero");
    const patch = { title: "Edited", content: [{ text: "B" }] };
    await replaceBlocks(hero, patch);
    await replaceBlocks(hero, { content: [{ text: "C" }] });
    expect(await hero.read("read")).toMatchObject({ title: "Edited", content: [{ text: "C" }] });
    saved.content.push({ text: "Added elsewhere" });
    expect(await hero.read("read")).toEqual({ ...saved, contentFingerprint: expect.any(String) });
    expect(await layout.read("listSections")).toEqual([saved]);
    for (const [id] of queue.submitAction.mock.calls)
      expect((await actions.applyResult(id)).failed).toMatchObject({
        retryable: false,
        message: expect.stringContaining("section blocks changed"),
      });
    expect(send).not.toHaveBeenCalled();
  });
  it("accepts successive section replacements after the first saves with reordered object keys", async () => {
    const { session, queue, get, send, actions } = setup();
    const saved: Data = { id: "section", slug: "hero", source: "user", content: [] };
    get.mockResolvedValue({ item: saved });
    const hero = (await session({ kind: "Layout" })).child("Section", "hero");
    await replaceBlocks(hero, { content: [{ text: "A", type: "block" }] });
    await replaceBlocks(hero, { content: [] });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    saved.content = [{ type: "block", text: "A" }];
    expect(await hero.read("read")).toMatchObject({ content: [] });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenLastCalledWith("PUT", "sections/hero", { content: [] }, undefined);
  });
  it("reviews removal of a pending section's description and image", async () => {
    const { session, queue } = setup();
    const layout = await session({ kind: "Layout" });
    const input = {
      slug: "hero",
      title: "Hero",
      content: [],
      description: "Intro",
      previewMediaId: "image1",
    };
    const key = await layout.write("createSection", { input });
    await layout
      .child("Section", key)
      .write("update", { patch: { description: "", previewMediaId: null } });
    const review = queue.submitAction.mock.calls[1][1];
    expect(review.autoApprovable).toBe(false);
    expect(JSON.stringify(review)).toContain("description, preview image");
  });
  it("pins an edit to the section returned by a pending creation", async () => {
    const { session, queue, actions, get, send } = setup();
    const layout = await session({ kind: "Layout" });
    const input = { slug: "hero", title: "Original", content: [] };
    const key = await layout.write("createSection", { input });
    const section = layout.child("Section", key);
    await section.write("update", { patch: { title: "New" } });
    const saved = { ...input, id: "one", source: "user" };
    send.mockResolvedValueOnce(saved);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValueOnce(saved).mockResolvedValue({ ...saved, id: "two" });
    expect(await section.read("read")).toMatchObject({ title: "New" });
    expect(await section.read("read")).toMatchObject({ title: "Original" });
    await expect(actions.apply(queue.submitAction.mock.calls[1][0])).rejects.toThrow(
      "layout resource changed",
    );
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("omits a null preview when creating a section but sends it when clearing an image", async () => {
    const { session, queue, actions, get, send } = setup();
    const layout = await session({ kind: "Layout" });
    const input = { slug: "hero", title: "Hero", content: [] };
    const key = await layout.write("createSection", { input: { ...input, previewMediaId: null } });
    const section = layout.child("Section", key);
    expect(await section.read("read")).not.toHaveProperty("previewMediaId");
    const saved = { ...input, id: "hero-row", source: "user" };
    send.mockResolvedValueOnce(saved);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledWith("POST", "sections", input, undefined);
    get.mockResolvedValue({ ...saved, previewUrl: "/_emdash/media/cover.png" });
    const patch = { previewMediaId: null };
    await section.write("update", { patch });
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenLastCalledWith("PUT", "sections/hero", patch, undefined);
  });
  it("blocks writes behind a rename only for the affected section and branch", async () => {
    const { session, queue, get, actions } = setup();
    const saved = { id: "hero-1", slug: "hero", title: "Hero", source: "user", content: [] };
    get.mockImplementation(async (path) => (path === "sections" ? { items: [saved] } : saved));
    const layout = await session({ kind: "Layout" }, "edit");
    const hero = layout.child("Section", "hero");
    await hero.write("update", { patch: { slug: "intro", title: "New" } });
    const [row] = await layout.read<{ slug: string }[]>("listSections");
    const reopened = layout.child("Section", row.slug);
    const edit = { patch: { description: "Intro" } };
    await expect(reopened.write("update", edit)).rejects.toThrow("rename is pending");
    await expect(reopened.write("delete")).rejects.toThrow("rename is pending");
    expect(queue.submitAction).toHaveBeenCalledOnce();
    const other = await session({ kind: "Layout" }, "other");
    await other.child("Section", "hero").write("update", edit);
    saved.id = "replacement";
    await reopened.write("update", edit);
    saved.id = "hero-1";
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await hero.write("update", edit);
    expect(queue.submitAction).toHaveBeenCalledTimes(4);
  });
  it("guards follow-up edits after renaming a newly created section", async () => {
    const { session } = setup();
    const layout = await session({ kind: "Layout" });
    const input = { slug: "hero", title: "Hero", content: [] };
    const key = await layout.write("createSection", { input });
    const hero = layout.child("Section", key);
    await hero.write("update", { patch: { slug: "hero" } });
    await hero.write("update", { patch: { slug: "intro" } });
    await expect(hero.write("update", { patch: { title: "Title" } })).rejects.toThrow(
      "rename is pending",
    );
  });
  it.each(["create", "rename", "metadata"])("classifies a section conflict on %s", async (kind) => {
    const { session, get, queue, actions, send } = setup();
    const layout = await session({ kind: "Layout" });
    get.mockResolvedValue({ id: "hero-row", slug: "hero", source: "user" });
    if (kind === "create")
      await layout.write("createSection", { input: { slug: "intro", title: "New", content: [] } });
    else
      await layout.child("Section", "hero").write("update", {
        patch: kind === "rename" ? { slug: "intro" } : { title: "New" },
      });
    send.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    if (kind === "metadata") expect(failed?.outcomeUnknown).toBe(true);
    else {
      expect(failed?.message).toContain("Choose another slug");
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(failed?.retryable).toBe(false);
    }
  });
  it("renames sections through Layout", async () => {
    const { session, queue, actions, send, get } = setup();
    get.mockResolvedValue({ id: "hero-row", slug: "hero", source: "user" });
    const change = { patch: { slug: "intro" } };
    const layout = await session({ kind: "Layout" });
    await layout.child("Section", "hero").write("update", change);
    const review = queue.submitAction.mock.calls[0][1];
    expect(review.autoApprovable).toBe(false);
    expect(JSON.stringify(review)).toContain("Live pages that still use the old slug");
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send.mock.calls[0].slice(0, 3)).toEqual(["PUT", "sections/hero", change.patch]);
  });
  it("limits all ID-or-slug writes to entries opened through the collection", async () => {
    const { session, queue, actions, send } = setup();
    const direct = await session(article);
    const entryTypes = sessionTypes(source, "Entry");
    const collectionTypes = sessionTypes(source, "Collection");
    expect(allowedKinds({ ...grant, ref: article }).map((action) => action.tag)).not.toContain(
      "emdash-entry-update",
    );
    for (const method of [
      "trash",
      "unschedule",
      "acquireLock",
      "releaseLock",
      "publish",
      "unpublish",
      "schedule",
      "discardDraft",
      "update",
    ]) {
      expect(entryTypes).not.toContain(method + "(revision:");
      expect(entryTypes).not.toContain(method + "(): Promise");
      expect(collectionTypes).toContain(method + "(");
      await expect(
        direct.write(method, { revision: "1", changes: { slug: "new" } }),
      ).rejects.toThrow("through its collection");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    const posts = await session({ kind: "Collection", id: "posts" });
    await posts.child("Entry", story.id).write("trash");
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(false);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send.mock.calls[0].slice(0, 2)).toEqual(["DELETE", "content/posts/en1"]);
  });
  it("reviews replies that can email earlier participants without a mention", async () => {
    const { session, queue } = setup();
    const ref: Ref = { kind: "Thread", id: "thread", collection: "posts", entry: story.id };
    const thread = await session(ref);
    await thread.write("reply", { body: "The draft looks good." });
    const description = queue.submitAction.mock.calls[0][1];
    expect(description.autoApprovable).toBe(false);
    expect(JSON.stringify(description)).toContain("may email");
    expect(allowedKinds({ ...grant, ref: article }).map((x) => x.tag)).not.toContain(
      "emdash-thread-reply",
    );
  });
  it("reconciles a successful oversized REST analysis with the saved plan without replay", async () => {
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => ["transfer:analyze"],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const { session, actions, queue, api, get } = setup();
    api.forAction = real.forAction.bind(real);
    const job = await session({ kind: "Import", id: "job" });
    const operation = { id: "job", state: "planned", ...stagedDigests };
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const req = new Request(url, init);
      calls.push(req.method + " " + new URL(req.url).pathname);
      const plan =
        req.method === "POST" || req.url.endsWith("/plan")
          ? { data: "x".repeat(8 * 1024 * 1024 + 65536) }
          : undefined;
      return Response.json({ success: true, data: { operation, plan } });
    });
    try {
      await job.write("analyze");
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(calls).toEqual([
        "POST /_emdash/api/admin/transfer/imports/job/analyze",
        "GET /_emdash/api/admin/transfer/imports/job",
        "GET /_emdash/api/admin/transfer/imports/job/plan",
      ]);
      get.mockResolvedValueOnce({ operation });
      expect(await job.read("status")).toMatchObject({
        state: "planned",
        planResponseTooLarge: true,
      });
      get.mockResolvedValueOnce({ operation: { ...operation, planDigest: "different" } });
      expect(await job.read("status")).not.toHaveProperty("planResponseTooLarge");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each(["replaced", "unavailable"])(
    "does not mark the plan oversized when the follow-up plan is %s",
    async (state) => {
      const { session, actions, queue, get, send } = setup();
      const job = await session({ kind: "Import", id: "staged" });
      await job.write("analyze");
      send.mockRejectedValueOnce(new ResponseTooLargeError());
      const operation = { id: "staged", state: "planned", ...stagedDigests };
      get.mockResolvedValueOnce({ operation });
      if (state === "replaced") get.mockResolvedValueOnce(stagedResponse);
      else get.mockRejectedValueOnce(new Error("timeout"));
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenLastCalledWith("admin/transfer/imports/staged/plan");
      get.mockResolvedValueOnce({ operation });
      expect(await job.read("status")).not.toHaveProperty("planResponseTooLarge");
      expect(await job.read("plan")).toMatchObject(stagedDigests);
    },
  );
  it.each(["denied", "different", "incomplete"])(
    "leaves an oversized analysis uncertain if the saved operation is %s",
    async (result) => {
      const { session, actions, queue, get, send } = setup();
      const job = await session({ kind: "Import", id: "job" });
      await job.write("analyze");
      send.mockRejectedValueOnce(new ResponseTooLargeError());
      if (result === "denied") get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
      else
        get.mockResolvedValueOnce({
          operation: {
            id: result === "different" ? "another" : "job",
            state: result === "incomplete" ? "analyzing" : "planned",
            ...stagedDigests,
          },
        });
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.outcomeUnknown).toBe(true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(get).toHaveBeenCalledExactlyOnceWith("admin/transfer/imports/job");
    },
  );
  it("accepts an 8 MiB plan in both REST responses without widening other routes", async () => {
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const { session, actions, queue, send, get } = setup();
    send.mockImplementation(real.send.bind(real));
    get.mockImplementation(real.get.bind(real));
    const job = await session({ kind: "Import", id: "job" });
    const plan = { packageDigest: "package", target: { siteId: "" } };
    plan.target.siteId = "x".repeat(8 * 1024 * 1024 - JSON.stringify(plan).length);
    const planDigest = "sha256:" + (await sha256Hex(JSON.stringify(plan)));
    const operation = { id: "job", state: "planned", planDigest };
    const response = () => Response.json({ success: true, data: { operation, plan, planDigest } });
    const fetcher = vi.fn<typeof fetch>(async () => response());
    vi.stubGlobal("fetch", fetcher);
    try {
      await job.write("analyze");
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(send.mock.calls[0].slice(0, 2)).toEqual([
        "POST",
        "admin/transfer/imports/job/analyze",
      ]);
      expect(await job.read("plan")).toMatchObject({
        planDigest,
        packageDigest: "package",
        blockers: [],
      });
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
      plan.target.siteId = plan.target.siteId.slice(1);
      await expect(job.read("plan")).rejects.toThrow("Reread plan()");
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
      await expect(real.get("admin/transfer/imports/job")).rejects.toThrow(ResponseTooLargeError);
      await expect(real.get("admin/transfer/imports/job/analyze")).rejects.toThrow(
        ResponseTooLargeError,
      );
      plan.target.siteId += "x".repeat(64 * 1024);
      await expect(job.read("plan")).rejects.toThrow(ResponseTooLargeError);
      await expect(real.send("POST", "admin/transfer/imports/job/analyze", {})).rejects.toThrow(
        ResponseTooLargeError,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("reports an execution blocker when a verified plan uses one byte of the envelope allowance", async () => {
    const { session, get } = setup();
    const job = await session({ kind: "Import", id: "job" });
    const existing = { code: "unique_violation", message: "Duplicate" };
    const plan = { blockers: [existing], target: { siteId: "" } };
    // Exactly 8 MiB in UTF-16 code units, one byte more in UTF-8.
    plan.target.siteId = "é" + "x".repeat(8 * 1024 * 1024 - JSON.stringify(plan).length - 1);
    const planDigest = "sha256:" + (await sha256Hex(JSON.stringify(plan)));
    get.mockResolvedValue({ plan, planDigest });
    const result = await job.read<Data>("plan");
    await expect(job.read("canonicalPlan")).rejects.toThrow("8 MiB");
    expect(result.blockers).toEqual([
      existing,
      { code: "plan_too_large", message: expect.stringContaining("8 MiB") },
    ]);
  });
  it("preserves a full 8 MiB export manifest and cancels overflow before authorizing reads", async () => {
    const { api, session, queue } = setup();
    const job = await session({ kind: "Export", id: "job" });
    const limit = 8 * 1024 * 1024;
    const bytes = new Uint8Array(limit).fill(0xab);
    bytes[0] = 0;
    bytes[limit - 1] = 0xff;
    const cancel = vi.fn();
    const oversized = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.enqueue(new Uint8Array([1]));
      },
      cancel,
    });
    vi.mocked(api.binary)
      .mockResolvedValueOnce(new Response(bytes))
      .mockResolvedValueOnce(new Response(oversized));
    const saved = await job.read<Uint8Array>("manifest");
    expect(saved.byteLength).toBe(limit);
    expect(saved.every((value, i) => value === bytes[i])).toBe(true);
    await expect(job.read("manifest")).rejects.toThrow(ResponseTooLargeError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
    const transfers = await session({ kind: "Transfers" });
    await expect(
      transfers.write("createImport", { manifest: new Uint8Array(limit + 1) }),
    ).rejects.toThrow("8 MiB");
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it.each([undefined, false, true])(
    "requires review for an edit lock with takeover %s",
    async (takeover) => {
      const { session, queue } = setup();
      const entry = await session(collectionEntry);
      await entry.write("acquireLock", takeover === undefined ? {} : { options: { takeover } });
      const [, approval] = queue.submitAction.mock.calls[0];
      expect(approval.autoApprovable).toBe(false);
      expect(JSON.stringify(approval)).toContain(
        takeover ? "different account" : "same EmDash account",
      );
      expect(allowedKinds(grant).map((kind) => kind.tag)).not.toContain("emdash-entry-acquirelock");
    },
  );
  it("keeps edit leases stable across turns and separate across branches", async () => {
    const { session, queue, actions, send, get } = setup();
    const ref = { ...article, single: false };
    let lease: unknown;
    send.mockImplementation(async (method, _path, data, params) => {
      if (method === "POST") {
        lease = obj(data).token;
        return { heldByCaller: true };
      }
      return { released: params?.token === lease };
    });
    const edit = async (method: string, branch: string) => {
      const turn = await session(ref, branch);
      await turn.write(method);
      turn.close();
      await actions.apply(queue.submitAction.mock.calls.at(-1)![0], branch);
    };
    await edit("acquireLock", "chat:1");
    get
      .mockResolvedValueOnce({ item: story, _rev: "1" })
      .mockResolvedValueOnce({ heldByCaller: true, enabled: true, room: false });
    const status = await (await session(ref, "chat:2")).read("lockStatus");
    expect(status).toMatchObject({ heldByAccount: true });
    expect(status).not.toHaveProperty("heldByCaller");
    await expect(edit("releaseLock", "chat:2")).rejects.toThrow("not released");
    await edit("releaseLock", "chat:1");
    const [acquire, other, release] = send.mock.calls;
    expect(obj(acquire[2]).token).toEqual(expect.any(String));
    expect(other[3]?.token).not.toBe(obj(acquire[2]).token);
    expect(release[3]?.token).toBe(obj(acquire[2]).token);
  });
  it("records refusal when EmDash responded but did not grant the edit lock", async () => {
    const { session, queue, actions, send } = setup();
    const entry = await session({ ...article, single: false });
    await entry.write("acquireLock");
    send.mockResolvedValueOnce({ heldByCaller: false, enabled: true });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "not acquired",
    );
    await entry.write("acquireLock");
    send.mockResolvedValueOnce({ heldByCaller: true, enabled: true });
    const id = queue.submitAction.mock.calls[1][0];
    expect(await actions.apply(id)).toEqual([id]);
  });
  it("preserves comment parent IDs across pages", async () => {
    const { session, get } = setup();
    get
      .mockResolvedValueOnce({ items: [{ id: "root", parentId: null }], nextCursor: "more" })
      .mockResolvedValueOnce({ items: [{ id: "reply", parentId: "root" }] });
    const page = (await session(article)).pages("comments", {});
    expect(await page.next()).toMatchObject([{ id: "root", parentId: null }]);
    expect(await page.next()).toMatchObject([{ id: "reply", parentId: "root" }]);
  });
  it("requires the byline directory and explains removal of credits on published entries", async () => {
    const { session, queue, tool, actions } = setup();
    expect(sessionTypes(source, "Byline")).not.toContain("delete(");
    expect(sessionTypes(source, "Bylines")).toContain("delete(id:");
    const directory = await session({ kind: "Bylines" });
    await directory.write("delete", { id: "person" });
    const [id, review] = queue.submitAction.mock.calls[0];
    expect(review.autoApprovable).toBe(false);
    expect(JSON.stringify(review)).toContain("including published entries");
    expect(tool).not.toHaveBeenCalled();
    await actions.apply(id);
    expect(tool).toHaveBeenCalledWith("byline_delete", { id: "person" }, true);
  });
  it("keeps menus addressable by name and locale, including translations", async () => {
    const { session, get, tool, queue } = setup();
    const layout = await session({ kind: "Layout" });
    const valid = { name: "main", locale: "en", label: "Main", id: "one" };
    const invalid = [
      { name: "footer/legal", locale: "en" },
      { name: "pending:" + crypto.randomUUID(), locale: "en" },
      { name: "revision:pending:" + crypto.randomUUID(), locale: "en" },
      { name: "main", locale: "en/us" },
      { name: "main", locale: "en" + "-us".repeat(171) },
    ];
    for (const input of invalid)
      await expect(
        layout.write("createMenu", { input: { ...input, label: "Main" } }),
      ).rejects.toThrow("Choose");
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue({ items: [...invalid, valid] });
    tool.mockResolvedValue({ translations: [...invalid, valid] });
    expect(await layout.read("listMenus")).toEqual([valid]);
    expect(await layout.read("menuTranslations", { id: valid.id })).toEqual([valid]);
  });
  it("keeps section slugs addressable across creation, rename and listing", async () => {
    const { session, get, queue } = setup();
    const layout = await session({ kind: "Layout" });
    const slug = "a".repeat(513);
    const input = { title: "Intro", content: [], slug };
    await expect(layout.write("createSection", { input })).rejects.toThrow("section slug");
    await expect(
      layout.child("Section", "intro").write("update", { patch: { slug } }),
    ).rejects.toThrow("section slug");
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue({ items: [input, { ...input, slug: "intro" }] });
    expect(await layout.read("listSections")).toMatchObject([{ slug: "intro" }]);
  });
  it("only creates and lists widget areas that can be reopened by name", async () => {
    const { session, get, queue } = setup();
    const layout = await session({ kind: "Layout" });
    const invalid = [
      "sidebar/promo",
      "..",
      "bad%name",
      "a".repeat(513),
      "pending:" + crypto.randomUUID(),
      "revision:pending:" + crypto.randomUUID(),
    ];
    for (const name of invalid)
      await expect(
        layout.write("createWidgetArea", { input: { name, label: "Area" } }),
      ).rejects.toThrow("URL path segment");
    expect(queue.submitAction).not.toHaveBeenCalled();
    const valid = { name: "front page", label: "Front" };
    get.mockResolvedValue({ items: [...invalid.map((name) => ({ name })), valid] });
    expect(await layout.read("listWidgetAreas")).toEqual([valid]);
  });
  it("requires a valid slug to create a byline and accepts an update without it", async () => {
    const { session, queue, actions, tool } = setup();
    const directory = await session({ kind: "Bylines" });
    for (const slug of [undefined, "", "Sam", "1sam", "sam!"])
      await expect(
        directory.write("create", { input: { slug, displayName: "Sam" } }),
      ).rejects.toThrow("byline slug");
    const input = { slug: "sam-2", displayName: "Sam" };
    for (const displayName of ["", "   ", "\n\t "]) {
      await expect(directory.write("create", { input: { ...input, displayName } })).rejects.toThrow(
        "display name",
      );
      await expect(
        directory.child("Byline", "person").write("update", { patch: { displayName } }),
      ).rejects.toThrow("display name");
    }
    await expect(
      directory.write("create", { input: { ...input, translationOf: "author" } }),
    ).rejects.toThrow("locale");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await directory.write("create", { input });
    tool.mockResolvedValueOnce({ id: "new", ...input });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(tool).toHaveBeenCalledWith("byline_create", input, true);
    await directory.child("Byline", "new").write("update", { patch: { displayName: "Samuel" } });
    expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(true);
  });
  it("keeps filtered byline fields on the same saved values used to select the page", async () => {
    const { session, tool } = setup();
    const directory = await session({ kind: "Bylines" });
    const author = directory.child("Byline", "one");
    const row = { id: "one", displayName: "Alice", slug: "alice", userId: "u1", isGuest: false };
    const patch = {
      displayName: "Barbara",
      slug: "barbara",
      userId: "u2",
      isGuest: true,
      bio: "Revised",
    };
    tool.mockImplementation(async (name, args) => {
      if (name !== "byline_list") return row;
      if (args.search === "Barbara" || args.userId === "u2" || args.isGuest === true)
        return { items: [] };
      return { items: [row] };
    });
    await author.write("update", { patch });
    expect(await author.read("read")).toEqual({ ...row, ...patch });
    expect(await directory.read("list")).toEqual([{ ...row, ...patch }]);
    expect(
      await directory.read("list", { options: { search: "Alice", userId: "u1", isGuest: false } }),
    ).toEqual([{ ...row, bio: "Revised" }]);
    for (const options of [{ search: "Barbara" }, { userId: "u2" }, { isGuest: true }])
      expect(await directory.read("list", { options })).toEqual([]);
    await directory.write("create", { input: { displayName: "New", slug: "new-author" } });
    tool.mockResolvedValue({ items: [] });
    expect(
      await directory.read("list", { options: { search: "AUTHOR", isGuest: false } }),
    ).toMatchObject([{ displayName: "New", isGuest: false }]);
  });
  it("checks pending renames against the working slug before restoring saved search fields", async () => {
    const { session, tool } = setup();
    const directory = await session({ kind: "Bylines" });
    const author = directory.child("Byline", "one");
    const row = { id: "one", displayName: "Alice", slug: "alice" };
    tool.mockImplementation(async (name) => (name === "byline_list" ? { items: [row] } : row));
    await author.write("update", { patch: { slug: "first", bio: "First" } });
    await author.write("update", { patch: { slug: "second", bio: "Second" } });
    expect(await author.read("read")).toMatchObject({ slug: "first", bio: "First" });
    expect(await directory.read("list")).toMatchObject([{ slug: "first", bio: "First" }]);
    expect(await directory.read("list", { options: { search: "alice" } })).toEqual([
      { ...row, bio: "First" },
    ]);
  });
  it("preserves byline spellings when the site has an implicit default", async () => {
    const { session, tool, get } = setup();
    const directory = await session({ kind: "Bylines" });
    get.mockResolvedValue({ contentLocale: { defaultLocale: "en", implicit: true } });
    tool.mockResolvedValue({ items: [] });
    const list = (locale: string) => directory.read("list", { options: { locale } });
    for (const locale of ["en", "fr"]) {
      const id = await directory.write("create", {
        input: { displayName: "Author", slug: "writer-" + locale, locale },
      });
      expect(await list(locale)).toMatchObject([{ id, locale }]);
      expect(await list(locale.toUpperCase())).toEqual([]);
    }
  });
  it("uses the default locale, locale aliases and inherited user when filtering new bylines", async () => {
    const { session, tool, get, queue } = setup();
    const directory = await session({ kind: "Bylines" });
    const originalByline = {
      id: "one",
      displayName: "Alice",
      slug: "alice",
      locale: "en",
      userId: "original",
    };
    tool.mockImplementation(async (name, args) => {
      if (name !== "byline_list") return originalByline;
      if (args.locale === "fr-CA" && args.userId === undefined)
        return { items: [{ id: "proof", locale: "fr" }] };
      return { items: [] };
    });
    get.mockResolvedValue({
      contentLocale: { defaultLocale: "en" },
      i18n: { defaultLocale: "en", locales: ["en", "fr", "de"], prefixDefaultLocale: false },
    });
    await directory.write("create", { input: { slug: "new", displayName: "New" } });
    const english = await directory.read("list", { options: { locale: "en" } });
    expect(english).toMatchObject([{ slug: "new", locale: "en" }]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["bylines"], ["content-locales"]]),
    );
    const author = directory.child("Byline", originalByline.id);
    await author.write("update", { patch: { userId: "new-link" } });
    const input = {
      slug: "alice",
      displayName: "Alice FR",
      locale: "fr-CA",
      translationOf: originalByline.id,
    };
    await directory.write("create", { input });
    await directory.write("create", {
      input: { ...input, slug: "unlinked", locale: "de", userId: null },
    });
    const list = (locale: string, userId: string) =>
      directory.read("list", { options: { locale, userId } });
    expect(await list("fr", "new-link")).toMatchObject([
      { slug: "alice", locale: "fr", userId: "new-link" },
    ]);
    expect(await list("fr-CA", "new-link")).toMatchObject([
      { slug: "alice", locale: "fr", userId: "new-link" },
    ]);
    expect(await list("fr", "original")).toEqual([]);
    expect(await list("de", "new-link")).toEqual([]);
    const pending = await directory.write("create", {
      input: { slug: "other", displayName: "Other", userId: "pending-link" },
    });
    await directory.write("create", { input: { ...input, slug: "autre", translationOf: pending } });
    expect(await list("fr", "pending-link")).toMatchObject([
      { slug: "autre", userId: "pending-link" },
    ]);
    expect(
      tool.mock.calls
        .filter(([name]) => name === "byline_get")
        .every(([, args]) => args.id === originalByline.id),
    ).toBe(true);
    get.mockRejectedValue(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    expect(await directory.read("list", { options: { locale: "en" } })).toEqual([]);
    expect(await directory.read("list")).toContainEqual(expect.objectContaining({ slug: "new" }));
  });
  it("only requires locale access for credits that survive the inherited user filter", async () => {
    const { session, tool, get, queue, api } = setup();
    const directory = await session({ kind: "Bylines" });
    get.mockResolvedValue({
      i18n: { defaultLocale: "en", locales: ["en", "fr"], prefixDefaultLocale: false },
    });
    tool.mockImplementation(async (name, args) => {
      if (name === "byline_get") return { id: "original", userId: "other" };
      return { items: args.locale === "fr-CA" ? [{ id: "proof", locale: "fr" }] : [] };
    });
    const list = (userId: string) => directory.read("list", { options: { locale: "fr", userId } });
    await directory.write("create", {
      input: { displayName: "First", slug: "one", locale: "fr", userId: "u" },
    });
    const before = await list("u");
    expect(before).toMatchObject([{ slug: "one" }]);
    await directory.write("create", {
      input: { displayName: "Other", slug: "two", locale: "fr-CA", translationOf: "original" },
    });
    expect(await list("u")).toEqual(before);
    const needs = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
    expect(needs).toEqual(requirements(origin, [["bylines"]]));
    expect(await list("other")).toMatchObject([{ slug: "two", locale: "fr" }]);
    const localized = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
    expect(localized).toEqual(requirements(origin, [["bylines"], ["content-locales"]]));
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, needs)).toEqual([true]);
    expect(await canRead(api, localized)).toContain(false);
  });
  it.each([true, false])(
    "respects whether a byline deletion precedes translation (%s)",
    async (removeFirst) => {
      const { session, tool, get } = setup();
      const directory = await session({ kind: "Bylines" });
      get.mockResolvedValue({
        i18n: { defaultLocale: "en", locales: ["en", "fr"], prefixDefaultLocale: false },
      });
      tool.mockImplementation(async (name) =>
        name === "byline_list" ? { items: [] } : { id: "one", userId: "u" },
      );
      const remove = () => directory.write("delete", { id: "one" });
      const create = () =>
        directory.write("create", {
          input: { slug: "alice", displayName: "Alice", locale: "fr", translationOf: "one" },
        });
      if (removeFirst) {
        await remove();
        await expect(create()).rejects.toThrow("pending deletion");
        expect(await directory.read("list")).toEqual([]);
        expect(tool.mock.calls.some(([name]) => name === "byline_get")).toBe(false);
        const other = await session({ kind: "Bylines" }, "other");
        // The default branch is shared with every chat.
        await expect(
          other.write("create", {
            input: { slug: "alice", displayName: "Alice", locale: "fr", translationOf: "one" },
          }),
        ).rejects.toThrow("pending deletion");
      } else {
        const translated = await create();
        await remove();
        const result = await directory.read("list", { options: { locale: "fr", userId: "u" } });
        expect(result).toMatchObject([{ id: translated, userId: "u" }]);
        expect(await directory.child("Byline", translated).read("read")).toMatchObject({
          id: translated,
        });
      }
    },
  );
  it("rejects empty byline IDs and ignores malformed deletions in older queues", async () => {
    const { session, tool, store, queue } = setup();
    const directory = await session({ kind: "Bylines" });
    for (const id of ["", "   "]) {
      await expect(directory.write("delete", { id })).rejects.toThrow("nonempty byline ID");
      await expect(
        directory.write("create", {
          input: { slug: "alice", displayName: "Alice", locale: "fr", translationOf: id },
        }),
      ).rejects.toThrow("nonempty byline ID");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    await directory.write("delete", { id: "older-delete" });
    let legacy = false;
    for (const [key, value] of store) {
      const text = JSON.stringify(value);
      if (!text.includes("older-delete")) continue;
      store.set(key, JSON.parse(text.replaceAll("older-delete", "")));
      legacy = true;
    }
    expect(legacy).toBe(true);
    const row = { id: "valid", slug: "alice", displayName: "Alice" };
    tool.mockImplementation(async (name) => (name === "byline_list" ? { items: [row] } : row));
    expect(await directory.child("Byline", "valid").read("read")).toEqual(row);
    expect(await directory.read("list")).toEqual([row]);
  });
  it("keeps pending translation previews tied to their exact source after a separate deletion saves", async () => {
    const { session, tool, actions, queue } = setup();
    const directory = await session({ kind: "Bylines" }, "translate");
    const other = await session({ kind: "Bylines" }, "delete");
    let removed = false;
    tool.mockImplementation(async (name) => {
      if (name === "byline_list") return { items: [] };
      if (name === "byline_delete") {
        removed = true;
        return {};
      }
      if (removed) throw new ProviderError(404, "NOT_FOUND");
      return { id: "one", userId: "u" };
    });
    await other.write("delete", { id: "one" });
    const id = await directory.write("create", {
      input: {
        displayName: "Alice",
        slug: "alice",
        locale: "fr",
        translationOf: "one",
        userId: null,
      },
    });
    const credit = directory.child("Byline", id);
    expect(await credit.read("read")).toMatchObject({ userId: null });
    expect(await directory.read("list")).toMatchObject([{ id, userId: null }]);
    await actions.apply(queue.submitAction.mock.calls[0][0], "delete");
    expect(await directory.read("list")).toEqual([]);
    await expect(credit.read("read")).rejects.toThrow("translation source was deleted");
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[1][0], "translate");
    expect(failed?.message).toContain("translation source no longer exists");
    expect(failed?.outcomeUnknown).toBeFalsy();
  });
  it("defers an unknown byline alias and avoids inherited user lookups for unrelated rows", async () => {
    const { session, tool, get } = setup();
    const directory = await session({ kind: "Bylines" });
    const row = {
      id: "bruce",
      displayName: "Bruce",
      slug: "bruce",
      isGuest: false,
      userId: "u",
      locale: "fr",
    };
    get.mockResolvedValue({
      contentLocale: { defaultLocale: "en", implicit: false },
      i18n: { defaultLocale: "en", locales: ["en", "fr"], prefixDefaultLocale: false },
    });
    tool.mockImplementation(async (name, args) => {
      if (name === "byline_get") throw new Error("source unavailable");
      return { items: args.locale === "fr-CA" || args.isGuest === true ? [] : [row] };
    });
    const input = { slug: "alice", displayName: "Alice", translationOf: "source", locale: "fr-CA" };
    await directory.write("create", { input });
    const list = (options: Data) => directory.read("list", { options });
    expect(await list({ locale: "fr-CA" })).toEqual([]);
    expect(await list({ locale: "fr" })).toEqual([row]);
    expect(await list({ search: "Bruce", userId: "u" })).toEqual([row]);
    expect(await list({ isGuest: true, userId: "u" })).toEqual([]);
    get.mockRejectedValueOnce(new ProviderError(503, "OTHER"));
    expect(await list({ locale: "fr", userId: "u" })).toEqual([row]);
    expect(tool.mock.calls.some(([name]) => name === "byline_get")).toBe(false);
    expect(await list({ userId: "u" })).toEqual([row]);
    expect(tool.mock.calls.filter(([name]) => name === "byline_get")).toHaveLength(1);
    expect(await list({})).toContainEqual(expect.objectContaining({ slug: "alice" }));
  });
  it.each([
    [409, "CONFLICT", false],
    [500, "CONFLICT", true],
    [409, "OTHER", true],
  ] as const)(
    "classifies byline creation %i %s without guessing an ambiguous outcome",
    async (status, code, unknown) => {
      const { session, tool, queue, actions } = setup();
      const directory = await session({ kind: "Bylines" });
      await directory.write("create", { input: { displayName: "Alice", slug: "alice" } });
      tool.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown) expect(failed?.message).toContain("slug, locale and linked user");
    },
  );
  it("reviews byline slug changes and stops previewing the whole edit after a concurrent rename", async () => {
    const { session, queue, tool, actions } = setup();
    const directory = await session({ kind: "Bylines" });
    const byline = directory.child("Byline", "author");
    const row = { id: "author", slug: "author", displayName: "Author" };
    tool.mockImplementation(async (name) => (name === "byline_list" ? { items: [row] } : row));
    const rename = (slug: string) =>
      byline.write("update", { patch: { slug, displayName: "Revised" } });
    await rename("author");
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    row.slug = "editor";
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "manual review",
    );
    await rename("contributor");
    const [id, approval] = queue.submitAction.mock.calls[1];
    expect(approval.autoApprovable).toBe(false);
    expect(JSON.stringify(approval)).toContain("public author profile");
    expect(approval.fields).toContainEqual(
      expect.objectContaining({ label: "Previous slug", value: "editor" }),
    );
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["bylines"]]),
    );
    expect(await byline.read("read")).toMatchObject({ slug: "contributor" });
    row.slug = "latest";
    expect(await byline.read("read")).toEqual(row);
    expect(await directory.read("list")).toEqual([row]);
    await expect(actions.apply(id)).rejects.toThrow("byline URL changed");
    expect(tool.mock.calls.some(([name]) => name === "byline_update")).toBe(false);
    await rename("contributor");
    await actions.apply(queue.submitAction.mock.calls[2][0]);
    expect(tool).toHaveBeenLastCalledWith(
      "byline_update",
      { id: "author", slug: "contributor", displayName: "Revised" },
      true,
    );
    const newId = await directory.write("create", { input: { displayName: "New", slug: "new" } });
    await expect(
      directory.child("Byline", newId).write("update", { patch: { slug: "draft" } }),
    ).rejects.toThrow("Wait for the byline");
  });
  it("resolves saved and pending byline families without sending provisional IDs", async () => {
    const { session, tool, queue, get } = setup();
    get.mockResolvedValue({
      i18n: { defaultLocale: "en", locales: ["en", "de", "fr", "es", "it"] },
    });
    const directory = await session({ kind: "Bylines" }, "editing");
    const other = await session({ kind: "Bylines" }, "other");
    const en = { id: "one", locale: "en", slug: "one", userId: "linked" };
    const de = { id: "second", locale: "de", slug: "zwei", userId: "linked" };
    const family = [de, en];
    tool.mockImplementation(async (name, args) => {
      expect(name).toBe("byline_translations");
      expect(args.id).toBe(en.id);
      return { items: family };
    });
    const create = (locale: string, translationOf?: string) =>
      directory.write("create", {
        input: { displayName: "Author", slug: "credit-" + locale, locale, translationOf },
      });
    const fr = await create("fr", en.id);
    const itId = await create("it", fr);
    const es = await create("es", de.id);
    const unrelated = await create("fr", "unrelated");
    const translations = (id: string) => directory.read("translations", { id });
    const expected = [
      de,
      en,
      { id: es, userId: "linked" },
      { id: fr, userId: "linked" },
      { id: itId, userId: "linked" },
    ];
    for (const id of [en.id, fr, itId]) expect(await translations(id)).toMatchObject(expected);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["bylines"]]),
    );
    expect(await other.read("translations", { id: en.id })).toEqual(family);
    await expect(other.read("translations", { id: fr })).rejects.toThrow("this chat");
    family.shift();
    expect(await translations(en.id)).toMatchObject([en, { id: fr }, { id: itId }]);
    const local = await create("de");
    const variant = await create("fr", local);
    const before = tool.mock.calls.length;
    expect(await translations(variant)).toMatchObject([{ id: local }, { id: variant }]);
    expect(await translations(local)).toMatchObject([{ id: local }, { id: variant }]);
    expect(tool.mock.calls).toHaveLength(before);
    expect(unrelated).not.toEqual(variant);
  });
  it("claims one locale per family in queue order and excludes children of a conflicting variant", async () => {
    const { session, get, tool } = setup();
    const directory = await session({ kind: "Bylines" });
    const en = { id: "one", locale: "en", slug: "one" };
    const fr = { id: "two", locale: "fr", slug: "two" };
    get.mockResolvedValue({ i18n: { defaultLocale: "en", locales: ["en", "fr", "it"] } });
    tool.mockImplementation(async (name, args) => {
      if (name === "byline_list") return { items: args.locale === "fr-CA" ? [fr] : [] };
      return { items: [en, fr] };
    });
    const create = (locale: string, translationOf: string) =>
      directory.write("create", {
        input: { locale, translationOf, displayName: "Credit", slug: "other" },
      });
    const translations = (id: string) => directory.read("translations", { id });
    const duplicate = await create("fr-CA", "one");
    const child = await create("it", duplicate);
    await create("xx", "one");
    expect(await translations("one")).toEqual([en, fr]);
    await expect(translations(child)).rejects.toThrow("unavailable");
    await directory.write("delete", { id: "two" });
    expect(await translations("one")).toEqual([en]);
    const replacement = await create("fr", "one");
    await create("FR", "one");
    expect(await translations(replacement)).toMatchObject([en, { id: replacement, locale: "fr" }]);
  });
  it("previews shared and local byline fields per key and defers when the schema is unavailable", async () => {
    const { session, get, tool, queue, api } = setup();
    const directory = await session({ kind: "Bylines" });
    const en = {
      id: "one",
      locale: "en",
      slug: "one",
      customFields: { region: "Old", homepage: "en", temporary: "yes" },
    };
    const fr = {
      id: "two",
      locale: "fr",
      slug: "two",
      customFields: { region: "Old", homepage: "fr", temporary: "yes" },
    };
    const saved = [en, fr];
    tool.mockImplementation(async (name, args) =>
      name === "byline_get" ? saved.find((row) => row.id === args.id)! : { items: saved },
    );
    get.mockImplementation(async (path) => {
      expect(path).toBe("admin/byline-fields");
      return {
        items: [
          { slug: "region", type: "string", translatable: false },
          { slug: "temporary", type: "string", translatable: false },
          { slug: "homepage", type: "string", translatable: true },
        ],
      };
    });
    await directory.child("Byline", "one").write("update", {
      patch: { bio: "New", customFields: { region: "West", temporary: null } },
    });
    await directory
      .child("Byline", "two")
      .write("update", { patch: { customFields: { homepage: "nouveau" } } });
    const expected = [
      { ...en, bio: "New", customFields: { region: "West", homepage: "en" } },
      { ...fr, customFields: { region: "West", homepage: "nouveau" } },
    ];
    const translations = () => directory.read("translations", { id: "one" });
    expect(await translations()).toEqual(expected);
    const needs = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
    expect(needs).toEqual(requirements(origin, [["bylines"], ["byline-fields"]]));
    expect(await directory.read("list")).toEqual(expected);
    expect(await directory.child("Byline", "two").read("read")).toEqual(expected[1]);
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await translations()).toEqual([{ ...en, bio: "New" }, fr]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["bylines"]]),
    );
    expect(await canRead(api, needs)).toContain(false);
  });
  it("inherits only shared fields without a patch, and scopes locale requirements to changed values", async () => {
    const { session, get, tool, queue } = setup();
    const en = {
      id: "one",
      slug: "one",
      locale: "en",
      customFields: { region: "Old", homepage: "en" },
    };
    get.mockImplementation(async (path) =>
      path === "manifest"
        ? { i18n: { defaultLocale: "en", locales: ["en", "fr"] } }
        : {
            items: [
              { slug: "region", type: "string", translatable: false },
              { slug: "homepage", type: "string", translatable: true },
            ],
          },
    );
    tool.mockImplementation(async (name, args) => {
      if (name === "byline_get") return en;
      if (args.locale === "fr-CA") return { items: [{ id: "proof", locale: "fr" }] };
      return { items: [en] };
    });
    const directory = await session({ kind: "Bylines" });
    const other = await session({ kind: "Bylines" }, "reader");
    const author = directory.child("Byline", en.id);
    const fields = requirements(origin, [["bylines"], ["byline-fields"]]);
    const needs = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    const fr = await directory.write("create", {
      input: { displayName: "Une", slug: "une", locale: "fr-CA", translationOf: en.id },
    });
    const expected = { id: fr, customFields: { region: "Old" } };
    const family = await directory.read<Data[]>("translations", { id: en.id });
    expect(family[1].customFields).toEqual(expected.customFields);
    expect(await directory.child("Byline", fr).read("read")).toMatchObject(expected);
    expect(needs()).toEqual(fields);
    await author.write("update", { patch: { customFields: { region: "West" } } });
    expect(await author.read("read")).toMatchObject({
      customFields: { region: "West", homepage: "en" },
    });
    expect(needs()).toEqual(fields);
    await other
      .child("Byline", fr)
      .write("update", { patch: { customFields: { region: "East" } } });
    expect(await other.child("Byline", en.id).read("read")).toMatchObject({
      customFields: { region: "East" },
    });
    expect(needs()).toContain(requirements(origin, [["content-locales"]])[0]);
  });
  it("retains shared edits on surviving siblings when the edited byline is deleted", async () => {
    const { session, get, tool } = setup();
    const en = { id: "one", locale: "en", slug: "one", customFields: { region: "Old" } };
    const fr = { id: "two", locale: "fr", slug: "une", customFields: { region: "Old" } };
    get.mockResolvedValue({ items: [{ slug: "region", type: "string", translatable: false }] });
    tool.mockImplementation(async (name, args) =>
      name === "byline_get" ? (args.id === en.id ? en : fr) : { items: [en, fr] },
    );
    const directory = await session({ kind: "Bylines" });
    await directory
      .child("Byline", en.id)
      .write("update", { patch: { customFields: { region: "New" } } });
    await directory.write("delete", { id: en.id });
    const expected = { ...fr, customFields: { region: "New" } };
    expect(await directory.read("translations", { id: fr.id })).toEqual([expected]);
    await expect(directory.read("translations", { id: en.id })).rejects.toThrow("unavailable");
    expect(await directory.read("list")).toEqual([expected]);
    expect(await directory.child("Byline", fr.id).read("read")).toEqual(expected);
  });
  it("shrinks oversized MCP byline pages on the same cursor and preserves all filters", async () => {
    const api = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const requests: Data[] = [];
    const options = { locale: "fr", search: "alice", isGuest: false, userId: "u" };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const { id, params } = (await new Request(url, init).json()) as Data;
      const args = obj(obj(params).arguments);
      requests.push(args);
      const items = Array.from({ length: Number(args.limit) }, (_, i) => ({
        id: "author-" + i,
        bio: "x".repeat(55000),
      }));
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ items, nextCursor: "more" }) }],
        },
      });
    });
    try {
      const page = await lookup(api, grant, { kind: "Bylines" }, "list", { options }, "start");
      expect(requests).toEqual([40, 20].map((limit) => ({ ...options, cursor: "start", limit })));
      expect(page.value).toHaveLength(20);
      expect(page.cursor).toBe("more");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("preserves byline inventory and approval history when the author is later removed", async () => {
    const { api, session, queue, actions, tool } = setup();
    const directory = await session({ kind: "Bylines" });
    const author = directory.child("Byline", "writer");
    const row = { id: "writer", slug: "writer" };
    tool.mockImplementation(async (name) => (name === "byline_list" ? { items: [row] } : row));
    await author.write("update", { patch: { slug: "revised" } });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await directory.read("list");
    const translated = { id: "french", slug: "auteur" };
    tool.mockResolvedValueOnce({ items: [row, translated] });
    expect(await directory.read("translations", { id: row.id })).toEqual([row, translated]);
    await author.read("read");
    const observed = queue.authorizeObservation.mock.calls.map(([desc]) => desc.subresources!);
    const [inventory, member] = requirements(origin, [["bylines"], ["byline", "writer"]]);
    expect(observed).toEqual([[inventory], [inventory], [inventory], [inventory]]);
    tool.mockImplementation(async (name) => {
      if (name === "byline_list") return { items: [] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    const old = requirements(origin, [["byline", translated.id]]);
    await expect(author.read("read")).rejects.toThrow("NOT_FOUND");
    expect(await canRead(api, [inventory, member, ...old])).toEqual([true, true, true]);
    tool.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [inventory, member, ...old])).toEqual([false, false, false]);
  });
  it("reviews changes to an existing linked user and rechecks additions at apply", async () => {
    const { session, queue, actions, tool } = setup();
    const byline = await session({ kind: "Byline", id: "author" });
    tool.mockResolvedValue({ id: "author", userId: "original" });
    for (const userId of ["new", null, "original"])
      await byline.write("update", { patch: { userId } });
    tool.mockResolvedValueOnce({ id: "author", userId: null });
    await byline.write("update", { patch: { userId: "new" } });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(JSON.stringify(queue.submitAction.mock.calls[0][1])).toContain("inferred credits");
    await expect(actions.apply(queue.submitAction.mock.calls[3][0])).rejects.toThrow(
      "manual review",
    );
    expect(tool.mock.calls.every(([name]) => name === "byline_get")).toBe(true);
  });
  it("reviews removed byline details and rechecks again before applying an empty patch", async () => {
    const { session, queue, tool, actions } = setup();
    const byline = await session({ kind: "Byline", id: "author" });
    const current = { id: "author", bio: "Profile", avatarMediaId: "portrait" };
    tool.mockResolvedValue({ item: current });
    await byline.write("update", { patch: { bio: null } });
    await byline.write("update", { patch: { avatarMediaId: null } });
    tool.mockResolvedValueOnce({ item: { id: "author", bio: null } });
    await byline.write("update", { patch: { bio: "" } });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      false,
      true,
    ]);
    await expect(actions.apply(queue.submitAction.mock.calls[2][0])).rejects.toThrow(
      "manual review",
    );
    expect(tool.mock.calls.every(([name]) => name === "byline_get")).toBe(true);
  });
  it("keeps draft fields separate from live list edits with revision support", async () => {
    const { session, get, queue } = setup();
    const current = { ...story, references: { related: { children: [] } } };
    get.mockImplementation(async (path) =>
      path.startsWith("schema/")
        ? { item: { ...model, supports: ["revisions"] } }
        : { item: current, _rev: "1" },
    );
    const entry = await session({ ...article, single: false });
    const list = { expected: [], replacement: [] };
    for (const changes of [
      { bylines: list, slug: "a" },
      { references: { related: list }, seo: { title: "News" } },
    ])
      await expect(entry.write("update", { revision: "1", changes })).rejects.toThrow(
        "Save bylines and SEO separately",
      );
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("encodes literal media key punctuation once for list, detail, download and observer reads", async () => {
    const { session, api, get } = setup();
    const file = { id: "a", storageKey: "bilder/cover 1.png#final?x%20" };
    const raw = "/_emdash/api/media/file/" + file.storageKey;
    const url = origin + "/_emdash/api/media/file/bilder/cover%201.png%23final%3Fx%2520";
    get.mockImplementation(async (path) =>
      path === "media" ? { items: [{ ...file, url: raw }] } : { item: file },
    );
    const library = await session({ kind: "MediaLibrary" });
    const asset = library.child("Asset", file.id);
    expect(await library.read("list")).toMatchObject([{ url }]);
    expect(await asset.read("read")).toMatchObject({ url });
    vi.mocked(api.binary).mockImplementation(async () => new Response("image"));
    await asset.read("download");
    expect(api.binary).toHaveBeenCalledWith(url);
    expect(await canRead(api, requirements(origin, [["file", file.id]]))).toEqual([true]);
    expect(api.binary).toHaveBeenLastCalledWith(url);
    const cdn = "https://static.example.org/asset.png";
    get.mockResolvedValueOnce({ item: { ...file, url: cdn } });
    expect(await asset.read("read")).toMatchObject({ url: cdn });
    get.mockResolvedValueOnce({ item: { ...file, url: cdn + "?sig=private" } });
    expect(await asset.read("read")).toMatchObject({ url: null });
    for (const key of ["../admin", "x/../secret", "x/./test"]) {
      get.mockResolvedValueOnce({ item: { id: file.id, storageKey: key } });
      await expect(asset.read("download")).rejects.toThrow("media key");
    }
  });
  it("builds metadata URLs from stored keys, resolves list URLs and withholds signed links", async () => {
    const { session, get } = setup();
    const file = { id: "a", storageKey: "images/photo 1.jpg" };
    const path = "/_emdash/api/media/file/images/photo%201.jpg";
    get
      .mockResolvedValueOnce({ item: file })
      .mockResolvedValueOnce({ items: [{ id: "a", url: path }] });
    const library = await session({ kind: "MediaLibrary" });
    const asset = library.child("Asset", "a");
    const metadata = await asset.read("read");
    expect(metadata).toMatchObject({ url: origin + path });
    expect(metadata).not.toHaveProperty("storageKey");
    expect(await library.read("list")).toMatchObject([{ url: origin + path }]);
    for (const url of [
      path + "?signature=private",
      "http://example.com/pic",
      "https://user:pass@example.com/pic",
    ]) {
      get.mockResolvedValueOnce({ item: { ...file, url } });
      expect(await asset.read("read")).toMatchObject({ url: null });
    }
  });
  it.each([true, false])("reviews cleared SEO fields with schema access = %s", async (schema) => {
    const { alternativeEdit, queue, actions, send, get } = setup();
    const saved: Data = {
      title: "Headline",
      description: "Summary",
      image: "photo",
      canonical: "https://news.example.com",
    };
    get.mockImplementation(async (path) => {
      if (path.startsWith("schema/")) {
        if (!schema) throw new ProviderError(403, "INSUFFICIENT_SCOPE");
        return { item: model };
      }
      return { item: { ...story, seo: saved }, _rev: "1" };
    });
    const edit = (seo: Data) => alternativeEdit({ seo });
    for (const key of Object.keys(saved)) await edit({ [key]: null });
    await edit({ description: "  " });
    await edit({ description: "Replacement" });
    saved.canonical = null;
    await edit({ canonical: null });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
    saved.canonical = "https://news.example.com/story";
    await expect(
      actions.apply(queue.submitAction.mock.calls.at(-1)![0], "variant-6"),
    ).rejects.toThrow("manual review");
    expect(send).not.toHaveBeenCalled();
    await actions.apply(queue.submitAction.mock.calls[0][0], "variant-0");
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "content/posts/en1",
      expect.objectContaining({ seo: { title: null } }),
      undefined,
    );
  });
  it.each(["publish", "schedule"])(
    "keeps a draft on the correct pages after %s goes stale",
    async (method) => {
      const { session, get, queue, actions, send } = setup();
      let revision = "1";
      get.mockImplementation(async (path, params) => {
        if (path.endsWith("/trash")) return { items: [] };
        if (path === "content/posts")
          return { items: params?.status && params.status !== "draft" ? [] : [story] };
        return { item: story, _rev: revision };
      });
      const posts = await session({ kind: "Collection", id: "posts" });
      const entry = posts.child("Entry", story.id);
      await entry.write(
        method,
        method === "publish" ? { revision } : { revision, at: "2030-01-01T00:00:00Z" },
      );
      const status = method === "publish" ? "published" : "scheduled";
      revision = "2";
      expect(await posts.read("listEntries", { options: { status } })).toEqual([]);
      expect(await posts.read("listEntries", { options: { status: "draft" } })).toMatchObject([
        { id: story.id, status: "draft" },
      ]);
      expect(await entry.read("read")).toMatchObject({ status: "draft", revision });
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "entry changed",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each(["NOT_FOUND", "COLLECTION_NOT_FOUND", "oversized"])(
    "rechecks historical draft access after %s without disclosing a current entry",
    async (code) => {
      const { session, api, get, queue } = setup();
      const entry = await session(article);
      await entry.read("read");
      const ids = [
        ...queue.authorizeObservation.mock.calls.at(-1)![0].subresources!,
        ...requirements(origin, [["snapshot", "posts", story.id, "old"]]),
      ];
      expect(ids).toEqual(
        requirements(origin, [
          ["draft", "posts", story.id],
          ["snapshot", "posts", story.id, "old"],
        ]),
      );
      let allowed = true;
      get.mockImplementation(async (path) => {
        if (path === "content/posts/permission-check/revisions/editors") {
          if (!allowed) throw new ProviderError(403, "FORBIDDEN");
          return { items: [] };
        }
        if (code === "oversized") throw new ResponseTooLargeError();
        throw new ProviderError(404, code);
      });
      expect(await canRead(api, ids)).toEqual([true, true]);
      await expect(entry.read("read")).rejects.toThrow(
        code === "oversized" ? ResponseTooLargeError : "404",
      );
      allowed = false;
      expect(await canRead(api, ids)).toEqual([false, false]);
    },
  );
  it.each(["published", "reference-target"])(
    "checks the exact %s variant when the working copy exceeds the response cap",
    async (kind) => {
      const { api, get } = setup();
      const ids = requirements(origin, [[kind, "posts", story.id]]);
      let translations = [{ id: story.id, status: "published", slug: "one" }];
      let editor = false;
      get.mockImplementation(async (path) => {
        if (path === "content/posts/en1") throw new ResponseTooLargeError();
        if (path === "content/posts/en1/translations") return { translations };
        if (editor && path === "content/posts/permission-check/revisions/editors")
          return { items: [] };
        throw new ProviderError(403, "FORBIDDEN");
      });
      expect(await canRead(api, ids)).toEqual([true]);
      translations[0].status = "draft";
      expect(await canRead(api, ids)).toEqual([false]);
      editor = true;
      expect(await canRead(api, ids)).toEqual([true]);
      translations = [{ id: "different", status: "published", slug: story.id }];
      expect(await canRead(api, ids)).toEqual([false]);
      translations = [];
      expect(await canRead(api, ids)).toEqual([false]);
    },
  );
  it("does not substitute the draft probe for other visibility gates or a mismatched live row", async () => {
    const { api, get } = setup();
    const draft = requirements(origin, [["draft", "posts", story.id]]);
    get
      .mockRejectedValueOnce(new ProviderError(403, "NOT_FOUND"))
      .mockRejectedValueOnce(new ProviderError(404, "HTTP_ERROR"))
      .mockResolvedValueOnce({ item: { ...story, id: "other" }, _rev: "1" });
    for (let i = 0; i < 3; i++) expect(await canRead(api, draft)).toEqual([false]);
    for (const value of [
      new ProviderError(403, "NOT_FOUND"),
      new ProviderError(404, "HTTP_ERROR"),
      { item: { ...story, id: "other", status: "published" }, _rev: "1" },
    ]) {
      if (value instanceof Error) get.mockRejectedValueOnce(value);
      else get.mockResolvedValueOnce(value);
      expect(await canRead(api, requirements(origin, [["published", "posts", story.id]]))).toEqual([
        false,
      ]);
    }
    expect(get.mock.calls.every(([path]) => path === "content/posts/en1")).toBe(true);
  });
  it.each(["NOT_FOUND", "COLLECTION_NOT_FOUND"])(
    "checks historical publication access without scanning unrelated Trash pages (%s)",
    async (code) => {
      const { api, get, session } = setup();
      const entry = await session({ kind: "Entry", collection: "posts", id: story.id });
      const ids = requirements(origin, [
        ["published", "posts", story.id],
        ["reference-target", "posts", story.id],
      ]);
      let allowed = true;
      get.mockImplementation(async (path) => {
        if (path === "content/posts/permission-check/revisions/editors") {
          if (!allowed) throw new ProviderError(403, "FORBIDDEN");
          return { items: [] };
        }
        if (path === "content/posts/trash") throw new ResponseTooLargeError();
        throw new ProviderError(404, code);
      });
      expect(await canRead(api, ids)).toEqual([true, true]);
      await expect(entry.read("read")).rejects.toThrow("404");
      allowed = false;
      expect(await canRead(api, ids)).toEqual([false, false]);
      expect(get.mock.calls.some(([path]) => path.endsWith("/trash"))).toBe(false);
    },
  );
  it("uses the entry's draft permission after a publication snapshot is pruned", async () => {
    const { api, get } = setup();
    const ids = requirements(origin, [
      ["draft", "posts", story.id],
      ["snapshot", "posts", story.id, "pruned"],
    ]);
    expect(await canRead(api, ids)).toEqual([true, true]);
    get.mockResolvedValue({ item: { ...story, status: "published" } });
    expect(await canRead(api, ids)).toEqual([false, false]);
    expect(get.mock.calls.every(([path]) => path === "content/posts/en1")).toBe(true);
  });
  it("keeps saved summaries and other edits when a working copy exceeds the response limit", async () => {
    const { session, get, queue } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const live = { ...story, status: "published", data: { title: "Live" } };
    const other = { ...story, id: "en2", data: { title: "Other" } };
    let oversized = false;
    get.mockImplementation(async (path) => {
      if (path === "schema/collections/posts") return { item: model };
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") return { items: [live, other] };
      if (path.endsWith("/en2")) return { item: other, _rev: "2" };
      if (oversized) throw new ResponseTooLargeError();
      return { item: live, _rev: "1" };
    });
    await posts.child("Entry", live.id).write("unpublish", { revision: "1" });
    await posts
      .child("Entry", other.id)
      .write("update", { revision: "2", changes: { fields: { title: "Edited" } } });
    oversized = true;
    expect(await posts.read("listEntries")).toMatchObject([
      { id: live.id, status: "published", title: "Live" },
      { id: other.id, status: "draft", title: "Edited" },
    ]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toContain(
      requirements(origin, [["draft", "posts", other.id]])[0],
    );
    await expect(posts.child("Entry", live.id).read("read")).rejects.toThrow(ResponseTooLargeError);
    oversized = false;
    expect(await posts.read("listEntries")).toMatchObject([
      { id: live.id, status: "draft" },
      { id: other.id, title: "Edited" },
    ]);
  });
  it("uses custom title fields for saved, edited and newly created entries", async () => {
    const { session, get } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const entry = posts.child("Entry", story.id);
    let allowed = true;
    const current = {
      ...story,
      data: { title: "Other title", headline: "Headline", name: "Name" },
    };
    get.mockImplementation(async (path) => {
      if (path === "schema/collections/posts") {
        if (!allowed) throw new ProviderError(403, "FORBIDDEN");
        return { item: { ...model, titleField: "headline" } };
      }
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") return { items: [current] };
      return { item: current, _rev: "1" };
    });
    expect(await entry.read("read")).toMatchObject({ title: "Headline" });
    expect(await posts.read("listEntries")).toEqual([
      { id: story.id, locale: "en", slug: story.slug, status: "draft", title: "Headline" },
    ]);
    await entry.write("update", { revision: "1", changes: { fields: { headline: "Edited" } } });
    expect(await entry.read("read")).toMatchObject({ title: "Edited" });
    expect(await posts.read("listEntries")).toMatchObject([{ title: "Edited" }]);
    const id = await posts.write("createDraft", {
      input: { fields: { headline: "Pending", name: "Fallback" } },
    });
    const created = posts.child("Entry", id);
    const preview = await created.read<{ revision: string }>("read");
    expect(preview).toMatchObject({ title: "Pending" });
    expect(await posts.read("listEntries")).toMatchObject([
      { title: "Pending" },
      { title: "Edited" },
    ]);
    await created.write("update", {
      revision: preview.revision,
      changes: { fields: { headline: "" } },
    });
    expect(await posts.read("listEntries")).toMatchObject([
      { title: "Fallback" },
      { title: "Edited" },
    ]);
    allowed = false;
    expect(await entry.read("read")).toMatchObject({ title: "Other title" });
    expect(await posts.read("listEntries")).toMatchObject([
      { title: "Fallback" },
      { title: "Other title" },
    ]);
  });
  it("previews the working title and keeps the saved slug when taking an entry offline", async () => {
    const { session, get, queue } = setup();
    const live = { ...story, status: "published" };
    const working = { ...live, data: { headline: "Edited" }, draftRevisionId: "d1" };
    let revision = "1";
    get.mockImplementation(async (path, query) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") return { items: query?.status === "draft" ? [] : [live] };
      if (path === "content/posts/en1") return { item: working, _rev: revision };
      if (path === "schema/collections/posts")
        return { item: { ...model, titleField: "headline" } };
      throw new Error("Unexpected read " + path);
    });
    const ref = { kind: "Collection", id: "posts" } as const;
    const posts = await session(ref, "editing");
    const other = await session(ref, "reading");
    const draft = { options: { status: "draft" } };
    await posts.child("Entry", story.id).write("unpublish", { revision });
    expect(await posts.read("listEntries", draft)).toMatchObject([
      { id: story.id, title: "Edited", slug: live.slug, status: "draft" },
    ]);
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toEqual(
      requirements(origin, [
        ["editorial", "posts"],
        ["draft", "posts", story.id],
      ]),
    );
    expect(await other.read("listEntries", draft)).toEqual([]);
    revision = "2";
    expect(await posts.read("listEntries", draft)).toEqual([]);
    expect(await posts.read("listEntries")).toMatchObject([{ title: "News", status: "published" }]);
  });
  it.each([true, false])(
    "lists live fields while an edit is pending with revisions = %s",
    async (revisions) => {
      const { session, get, queue } = setup();
      const live = { ...story, status: "published" };
      const fields = { title: "New headline" };
      get.mockImplementation(async (path) => {
        if (path.endsWith("/trash")) return { items: [] };
        if (path === "content/posts") return { items: [live] };
        if (path.endsWith("/compare")) return { live: live.data, draft: null, hasChanges: false };
        if (path.startsWith("schema/"))
          return { item: { ...model, supports: revisions ? ["revisions"] : [] } };
        return { item: live, _rev: "1" };
      });
      const posts = await session({ kind: "Collection", id: "posts" });
      const entry = posts.child("Entry", story.id);
      await entry.write("update", {
        revision: "1",
        changes: { fields, slug: "new", allowLiveChanges: !revisions },
      });
      const expected = revisions
        ? { title: story.data.title, slug: story.slug }
        : { title: fields.title, slug: "new" };
      expect(await posts.read("listEntries")).toMatchObject([expected]);
      expect(await posts.read("listEntries", { options: { status: "published" } })).toMatchObject([
        expected,
      ]);
      expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toEqual(
        requirements(origin, [
          ["list", "posts"],
          ["published", "posts", story.id],
        ]),
      );
      expect(await entry.read("read")).toMatchObject({ fields, slug: "new" });
      if (revisions)
        expect(await entry.read("compare")).toMatchObject({
          published: live.data,
          draft: fields,
          hasChanges: true,
        });
    },
  );
  it.each([true, false])(
    "lists an unpublished entry's saved slug with revisions = %s",
    async (revisions) => {
      const { session, get } = setup();
      get.mockImplementation(async (path) => {
        if (path.endsWith("/trash")) return { items: [] };
        if (path.startsWith("schema/"))
          return { item: { ...model, supports: revisions ? ["revisions"] : [] } };
        if (path === "content/posts") return { items: [story] };
        return { item: story, _rev: "1" };
      });
      const posts = await session({ kind: "Collection", id: "posts" });
      const entry = posts.child("Entry", story.id);
      await entry.write("update", {
        revision: "1",
        changes: { slug: "proposed", fields: { title: "Working title" } },
      });
      expect(await entry.read("read")).toMatchObject({ title: "Working title", slug: "proposed" });
      expect(await posts.read("listEntries", { options: { status: "draft" } })).toMatchObject([
        { title: "Working title", slug: revisions ? story.slug : "proposed" },
      ]);
    },
  );
  it("previews the matching working title and slug only in a republishing branch", async () => {
    const { session, get, queue, actions } = setup();
    const live = { ...story, status: "published" };
    const working = { ...live, draftRevisionId: "d1", data: { title: "New title" } };
    const snapshot = {
      id: "d1",
      collection: "posts",
      entryId: story.id,
      data: { _slug: "new" as string | null },
    };
    let revision = "1";
    get.mockImplementation(async (path) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts")
        return { items: [live, { ...live, id: "other", slug: "middle" }] };
      if (path === "revisions/d1") return { item: snapshot };
      if (path === "content/posts/en1") return { item: working, _rev: revision };
      if (path === "schema/collections/posts") return { item: model };
      throw new Error("Unexpected read " + path);
    });
    const ref = { kind: "Collection", id: "posts" } as const;
    const posts = await session(ref, "editing");
    const other = await session(ref, "reading");
    await posts.child("Entry", story.id).write("publish", { revision });
    const sorted = { options: { status: "published", orderBy: "slug", order: "asc" } };
    expect(await posts.read("listEntries", sorted)).toMatchObject([
      { id: story.id, title: "News", slug: "city" },
      { id: "other", slug: "middle" },
    ]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [
        ["list", "posts"],
        ["published", "posts", story.id],
        ["published", "posts", "other"],
      ]),
    );
    const list = { options: { status: "published" } };
    expect(await posts.read("listEntries", list)).toMatchObject([
      { id: story.id, title: "New title", slug: "new" },
      { id: "other", title: "News" },
    ]);
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toEqual(
      requirements(origin, [
        ["list", "posts"],
        ["draft", "posts", story.id],
        ["published", "posts", "other"],
      ]),
    );
    expect(await other.read("listEntries", list)).toMatchObject([
      { title: "News", slug: "city" },
      { title: "News" },
    ]);
    const entry = posts.child("Entry", story.id);
    expect(await entry.read("read")).toMatchObject({ slug: "new" });
    snapshot.data._slug = null;
    expect(await entry.read("read")).toMatchObject({ slug: null });
    revision = "2";
    const pages = posts.pages("listEntries", list);
    expect(await pages.next()).toMatchObject([{ title: "News", slug: "city" }, { title: "News" }]);
    expect(await pages.next()).toBeNull();
    pages.close();
    expect(queue.authorizeObservation.mock.calls.at(-1)?.[0].subresources).toEqual(
      requirements(origin, [
        ["list", "posts"],
        ["published", "posts", story.id],
        ["published", "posts", "other"],
      ]),
    );
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await posts.read("listEntries", list)).toMatchObject([
      { title: "News" },
      { title: "News" },
    ]);
  });
  it("hides the saved draft title only in the listing with a pending discard", async () => {
    const { session, get, queue, actions } = setup();
    const renamed = { ...story, data: { title: "Title from draft revision" } };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") return { items: [renamed, { ...story, id: "other" }] };
      return { item: renamed, _rev: "1" };
    });
    const posts = await session({ kind: "Collection", id: "posts" }, "editing");
    const other = await session({ kind: "Collection", id: "posts" }, "reading");
    await posts.child("Entry", story.id).write("discardDraft", { revision: "1" });
    expect(await posts.read("listEntries")).toMatchObject([
      { id: story.id, title: undefined, slug: story.slug },
      { id: "other", title: story.data.title },
    ]);
    expect(await other.read("listEntries")).toMatchObject([
      { title: renamed.data.title },
      { id: "other" },
    ]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await posts.read("listEntries")).toMatchObject([
      { title: renamed.data.title },
      { id: "other" },
    ]);
  });
  it.each([false, true])(
    "keeps comparison snapshots for live metadata with existing draft = %s",
    async (hasChanges) => {
      const { session, get } = setup();
      const entry = await session(collectionEntry);
      const live = { title: "Published" };
      const draft = hasChanges ? { title: "Draft" } : null;
      get.mockImplementation(async (path) =>
        path.endsWith("/compare")
          ? { live, draft, hasChanges }
          : path.startsWith("schema/")
            ? { item: model }
            : { item: { ...story, status: "published" }, _rev: "1" },
      );
      await entry.write("update", {
        revision: "1",
        changes: {
          seo: { title: "Search title" },
          bylines: { expected: [], replacement: [{ bylineId: "writer" }] },
          allowLiveChanges: true,
        },
      });
      expect(await entry.read("compare")).toMatchObject({ published: live, draft, hasChanges });
      expect(await entry.read("read")).toMatchObject({
        seo: { title: "Search title" },
        bylines: [{ bylineId: "writer" }],
      });
    },
  );
  it("shows the newer draft and references when a discard can no longer apply", async () => {
    const { session, get, queue, actions, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const entry = posts.child("Entry", story.id);
    await entry.write("discardDraft", { revision: "1" });
    const draft = { title: "New edit" };
    const item = { ...story, data: draft, references: { related: { children: [] } } };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/compare")) return { live: null, draft, hasChanges: true };
      if (path.endsWith("/trash")) return { items: [] };
      if (path === "content/posts") return { items: [item] };
      return { item, _rev: "2" };
    });
    expect(await entry.read("read")).toMatchObject({ fields: draft, revision: "2" });
    expect(await entry.read("compare")).toMatchObject({ draft, hasChanges: true, revision: "2" });
    expect(await entry.read("references")).toHaveProperty("related");
    expect(await posts.read("listEntries")).toMatchObject([{ title: draft.title }]);
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "entry changed",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("does not present discarded draft fields or references as a live preview", async () => {
    const { session, get, queue, actions } = setup();
    const live = { title: "Live title" },
      draft = { title: "Unpublished title" };
    get.mockImplementation(async (path) =>
      path.endsWith("/compare")
        ? { live, draft, hasChanges: true }
        : { item: { ...story, status: "published", data: draft }, _rev: "1" },
    );
    const entry = await session(collectionEntry, "discard");
    await entry.write("discardDraft", { revision: "1" });
    await expect(entry.read("read")).rejects.toThrow("draft discard");
    await expect(entry.read("references")).rejects.toThrow("draft discard");
    expect(await entry.read("compare")).toEqual({
      hasChanges: false,
      draft: null,
      published: live,
      revision: expect.stringMatching(/^preview:/),
    });
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toContain(
      requirements(origin, [["comparison", "posts", "en1"]])[0],
    );
    const other = await session(collectionEntry, "other");
    expect(await other.read("read")).toMatchObject({ fields: draft });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await entry.read("read")).toMatchObject({ fields: draft });
  });
  it("rejects invalid media edits before either a saved or provisional asset can preview them", async () => {
    const { session, queue, get } = setup();
    const asset = await session({ kind: "Asset", id: "a" });
    for (const changes of [
      { focalX: null },
      { focalY: 0 },
      { focalX: null, focalY: 1 },
      { focalX: 0.1, focalY: null },
      { focalX: -0.1, focalY: 0 },
      { focalX: 0, focalY: 1.1 },
      { focalX: Number.NaN, focalY: 1 },
      { focalX: 0, focalY: Infinity },
    ])
      await expect(
        asset.write("update", { changes: { caption: "New", ...changes } }),
      ).rejects.toThrow("focalX and focalY");
    for (const changes of [{ width: -1 }, { height: 0.1 }, { width: 2_147_483_648 }])
      await expect(asset.write("update", { changes })).rejects.toThrow("positive integers");
    expect(get).not.toHaveBeenCalled();
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue({ item: { id: "a" } });
    await asset.write("update", { changes: { caption: "New", focalX: 0, focalY: 1 } });
    expect(await asset.read("read")).toMatchObject({ caption: "New", focalX: 0, focalY: 1 });
    const library = await session({ kind: "MediaLibrary" });
    const id = await library.write("upload", {
      file: {
        filename: "photo.jpg",
        contentType: "image/jpeg",
        size: 1,
        bytes: new Uint8Array([1]),
      },
    });
    const provisional = library.child("Asset", id);
    await expect(provisional.write("update", { changes: { focalY: 1 } })).rejects.toThrow(
      "focalX and focalY",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
  });
  it("rejects shared or unverifiable storage both at submission and just before replacement", async () => {
    const { session, get, actions, queue, send, inventory, store, api } = setupMediaEditor();
    vi.mocked(api.binary).mockImplementation(async () => new Response(pixel.png));
    const asset = (await session({ kind: "MediaLibrary" })).child("Asset", "a");
    const saved = {
      id: "a",
      status: "ready",
      storageKey: "images/cover.png",
      contentHash: pixelHash,
      mimeType: "image/png",
    };
    const alias = { ...saved, id: "b" };
    get.mockResolvedValue({ item: saved });
    const replace = () =>
      replaceImage(asset, {
        file: {
          filename: "photo.png",
          contentType: "image/png",
          bytes: pixel.png,
          size: pixel.png.length,
        },
        dimensions: { width: 1, height: 1 },
      });
    for (const page of [
      { items: [saved, alias], totalCount: 2 },
      { items: [saved], totalCount: 2 },
      { items: [alias], totalCount: 1 },
      { items: [saved], nextCursor: "more", totalCount: 1 },
    ]) {
      inventory.mockResolvedValueOnce(page);
      await expect(replace()).rejects.toThrow("Upload a new file");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    inventory.mockResolvedValueOnce({
      items: [saved, { ...alias, storageKey: "other/cover.png" }],
      totalCount: 2,
    });
    await replace();
    expect(inventory).toHaveBeenLastCalledWith({ q: "cover.png", page: 1, limit: 100 });
    inventory.mockResolvedValueOnce({ items: [alias, saved], totalCount: 2 });
    expect((await actions.applyResult(queue.submitAction.mock.calls[0][0])).failed).toMatchObject({
      retryable: false,
      message: expect.stringContaining("shared"),
    });
    expect(send).not.toHaveBeenCalled();
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it("requires media:edit_any at submission and immediately before replacement", async () => {
    const { session, queue, send, settings, get, actions, store } = setupMediaEditor();
    const asset = (await session({ kind: "MediaLibrary" })).child("Asset", "photo");
    get.mockResolvedValue({
      item: {
        id: "photo",
        mimeType: "image/png",
        contentHash: fixtureHash,
        storageKey: "fixture/image",
      },
    });
    const replace = () =>
      replaceImage(asset, {
        file: {
          filename: "image.png",
          contentType: "image/png",
          size: pixel.png.length,
          bytes: pixel.png,
        },
        dimensions: { width: 1, height: 1 },
      });
    settings
      .mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"))
      .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"));
    for (let i = 0; i < 2; i++) await expect(replace()).rejects.toThrow("settings:read");
    expect(queue.submitAction).not.toHaveBeenCalled();
    // The editor has settings:read but cannot call auth/me.
    await replace();
    const [id] = queue.submitAction.mock.calls[0];
    settings.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    settings.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect((await actions.applyResult(id)).failed).toMatchObject({
      retryable: false,
      message: expect.stringContaining("editor or administrator"),
    });
    expect(send).not.toHaveBeenCalled();
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it("refuses new and previously queued replacements through a single asset grant", async () => {
    const ref = { kind: "Asset", id: "a" } as const;
    const direct = { ...grant, ref };
    const { session, api, get, send, queue } = setup(direct);
    const asset = await session(ref);
    await expect(asset.write("replaceImage", {})).rejects.toThrow("media library");
    await expect(
      sendChange(api, direct, {
        ref,
        method: "replaceImage",
        args: {},
        key: "legacy",
        createdAt: "",
        epoch: "first",
        auto: false,
      }),
    ).rejects.toThrow("media library");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("waits for the saved asset before any mutation of a deduplicated upload", async () => {
    const { session, queue, get, send, actions } = setupMediaEditor();
    const library = await session({ kind: "MediaLibrary" });
    const file = {
      filename: "image.jpg",
      contentType: "image/jpeg",
      bytes: pixel.jpeg,
      size: pixel.jpeg.length,
    };
    const id = await library.write("upload", { file, options: { alt: "upload" } });
    const asset = library.child("Asset", id);
    const args = { file, dimensions: { width: 1, height: 1 } };
    await expect(asset.write("replaceImage", args)).rejects.toThrow("Wait for the upload");
    await expect(asset.write("delete")).rejects.toThrow("Wait for the upload");
    const update = { changes: { alt: "Edit" } };
    const move = { id, folderId: null };
    await expect(asset.write("update", update)).rejects.toThrow("Wait for the upload");
    await expect(library.write("move", move)).rejects.toThrow("Wait for the upload");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    const saved = {
      id: "existing",
      status: "ready",
      contentHash: fixtureHash,
      storageKey: "fixture/image",
      size: 5000,
      mimeType: file.contentType,
    };
    send.mockResolvedValueOnce({ item: saved });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    get.mockResolvedValue({ item: saved });
    await replaceImage(asset, args);
    expect(get).toHaveBeenCalledWith("media/existing");
    await asset.write("update", update);
    await library.write("move", move);
    expect(queue.submitAction).toHaveBeenCalledTimes(4);
    for (const [, review] of queue.submitAction.mock.calls.slice(1)) {
      expect(JSON.stringify(review)).toContain("existing");
      expect(JSON.stringify(review)).not.toContain(id);
    }
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["png", "jpeg", "webp"] as const)(
    "checks captured %s bytes before submission and sends the same bytes",
    async (format) => {
      const { session, queue, store, get, send, actions } = setupMediaEditor();
      const asset = await session({ kind: "Asset", id: "a" });
      const contentType = "image/" + format;
      const original = pixel[format];
      get.mockResolvedValue({
        item: {
          id: "a",
          mimeType: contentType,
          status: "ready",
          contentHash: fixtureHash,
          storageKey: "fixture/image",
          size: 5000,
        },
      });
      const replace = (bytes: Uint8Array, width = 1) =>
        replaceImage(asset, {
          file: { filename: "photo." + format, contentType, size: bytes.length, bytes },
          dimensions: { width, height: 1 },
        });
      for (const bad of [
        Uint8Array.of(1),
        original.slice(0, -1),
        format === "png" ? pixel.jpeg : pixel.png,
      ])
        await expect(replace(bad)).rejects.toThrow("image");
      await expect(replace(original, 2)).rejects.toThrow("dimensions");
      expect(queue.submitAction).not.toHaveBeenCalled();
      expect(store.get("allocation:totalBytes")).toBe(0);
      await replace(original);
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledTimes(1);
      const form = send.mock.calls[0][2] as FormData;
      const sent = form.get("file");
      if (!sent || typeof sent === "string") throw new Error("Missing replacement.");
      expect(new Uint8Array(await sent.arrayBuffer())).toEqual(original);
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it("records EXIF display dimensions without rotating or re-encoding the uploaded bytes", async () => {
    const { session, queue, get, send, actions } = setupMediaEditor();
    const asset = (await session({ kind: "MediaLibrary" })).child("Asset", "photo");
    get.mockResolvedValue({
      item: {
        id: "photo",
        mimeType: "image/jpeg",
        contentHash: fixtureHash,
        storageKey: "fixture/image",
      },
    });
    const file = {
      filename: "rotated.jpg",
      contentType: "image/jpeg",
      bytes: rotatedJpeg,
      size: rotatedJpeg.length,
    };
    await expect(
      replaceImage(asset, { file, dimensions: { width: 2, height: 1 } }),
    ).rejects.toThrow("dimensions");
    await replaceImage(asset, { file, dimensions: { width: 1, height: 2 } });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    const form = send.mock.calls[0][2] as FormData;
    expect(form.get("width")).toBe("1");
    expect(form.get("height")).toBe("2");
    const received = form.get("file");
    if (!received || typeof received === "string") throw new Error("Missing JPEG");
    expect(new Uint8Array(await received.arrayBuffer())).toEqual(rotatedJpeg);
  });
  it("binds a replacement to the exact library asset and file the caller read", async () => {
    const { session, queue, get, api, store, send } = setupMediaEditor();
    const library = await session({ kind: "MediaLibrary" });
    const asset = library.child("Asset", "a");
    const saved = {
      id: "a",
      mimeType: "image/png",
      contentHash: fixtureHash,
      storageKey: "fixture/image",
      size: 5000,
      width: 1,
      height: 1,
      focalX: 0,
      focalY: 0,
    };
    get.mockResolvedValue({ item: saved });
    const info = await asset.read<Data>("read");
    const { replacementVersion } = info;
    expect(replacementVersion).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(info)).not.toContain(fixtureHash);
    expect(api.binary).not.toHaveBeenCalled();
    const replace = (expectedVersion?: unknown) =>
      asset.write("replaceImage", {
        expectedVersion,
        file: {
          filename: "new.png",
          contentType: "image/png",
          size: pixel.png.length,
          bytes: pixel.png,
        },
        dimensions: { width: 1, height: 1 },
      });
    await expect(replace()).rejects.toThrow("replacementVersion");
    for (const changed of [
      { contentHash: pixelHash },
      { storageKey: "other" },
      { focalY: 0.25 },
      { width: 2 },
    ]) {
      get.mockResolvedValueOnce({ item: { ...saved, ...changed } });
      await expect(replace(replacementVersion)).rejects.toThrow("replacementVersion");
    }
    get.mockResolvedValueOnce({ item: { ...saved, id: "b" } });
    const other = await library.child("Asset", "b").read<Data>("read");
    await expect(replace(other.replacementVersion)).rejects.toThrow("replacementVersion");
    expect(api.binary).not.toHaveBeenCalled();
    const changed = new Uint8Array(5000);
    changed[0] = 1;
    vi.mocked(api.binary).mockResolvedValueOnce(new Response(changed));
    await expect(replace(replacementVersion)).rejects.toThrow("stored image bytes changed");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(store.get("allocation:totalBytes") ?? 0).toBe(0);
    expect(send).not.toHaveBeenCalled();
    await replace(replacementVersion);
    expect(JSON.stringify(queue.submitAction.mock.calls[0][1])).not.toContain(replacementVersion);
  });
  it("compares stored bytes before replacing even when the media row is unchanged", async () => {
    const { session, queue, store, get, send, actions, api } = setupMediaEditor();
    const asset = await session({ kind: "Asset", id: "a" });
    const original = { width: 500, height: 280, focalX: 0.3, focalY: 0.2 };
    const saved = {
      ...original,
      id: "a",
      status: "ready",
      contentHash: pixelHash,
      mimeType: "image/png",
      size: pixel.png.length,
      storageKey: "images/my image.png",
      url: "https://cdn.example.org/thumbnail",
    };
    get.mockResolvedValue({ item: saved });
    const replace = () =>
      replaceImage(asset, {
        file: {
          filename: "new.png",
          contentType: "image/png",
          bytes: pixel.png,
          size: pixel.png.length,
        },
        dimensions: { width: 1, height: 1 },
      });
    const binary = vi.mocked(api.binary);
    binary.mockResolvedValueOnce(
      new Response(pixel.png, { headers: { "Content-Length": String(16 * 1024 * 1024 + 1) } }),
    );
    await expect(replace()).rejects.toThrow("16 MiB");
    expect(queue.submitAction).not.toHaveBeenCalled();
    binary.mockResolvedValueOnce(new Response(pixel.png));
    await replace();
    const [id, review] = queue.submitAction.mock.calls[0];
    expect(JSON.stringify(review)).not.toContain("Stored file SHA-256");
    binary.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    expect(store.get("allocation:totalBytes")).toBe(pixel.png.length);
    const changed = pixel.png.slice();
    changed[44] ^= 1;
    get
      .mockResolvedValueOnce({ item: saved })
      .mockResolvedValueOnce({ items: [saved] })
      .mockResolvedValueOnce({ item: saved });
    expect(await asset.read("read")).toMatchObject({ ...original, url: saved.url });
    expect(await (await session({ kind: "MediaLibrary" })).read("list")).toMatchObject([original]);
    expect(binary).toHaveBeenCalledTimes(3);
    binary.mockResolvedValueOnce(new Response(changed));
    const stream = await asset.read("download");
    expect(await new Response(stream as ReadableStream).bytes()).toEqual(changed);
    expect(binary).toHaveBeenLastCalledWith(saved.url);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["library"], ["file", "a"]]),
    );
    binary.mockResolvedValueOnce(new Response(changed));
    expect((await actions.applyResult(id)).failed).toMatchObject({
      retryable: false,
      message: expect.stringContaining("stored image bytes changed"),
    });
    const checks = binary.mock.calls.filter(([path]) => path !== saved.url);
    for (const [path] of checks) expect(path).toBe("media/file/images/my%20image.png");
    expect(new Set(checks.map(([, params]) => params?.verify)).size).toBe(4);
    expect(send).not.toHaveBeenCalled();
    expect(store.get("allocation:totalBytes")).toBe(0);
  });
  it.each(["crop", "dimensions", "replaceImage", "delete"])(
    "waits for the earlier %s in this branch before replacing a file",
    async (change) => {
      const { session, queue, get, actions } = setupMediaEditor();
      const ref = { kind: "Asset", id: "a" } as const;
      const asset = await session(ref, "edit");
      const other = await session(ref, "other");
      get.mockResolvedValue({
        item: {
          id: "a",
          status: "ready",
          mimeType: "image/png",
          contentHash: fixtureHash,
          storageKey: "fixture/image",
          size: 5000,
        },
      });
      const input = {
        expectedVersion: (await asset.read<Data>("read")).replacementVersion,
        file: {
          filename: "new.png",
          contentType: "image/png",
          bytes: pixel.png,
          size: pixel.png.length,
        },
        dimensions: { width: 1, height: 1 },
      };
      if (change === "crop")
        await asset.write("update", { changes: { focalX: null, focalY: null } });
      if (change === "dimensions") await asset.write("update", { changes: { width: 123 } });
      if (change === "replaceImage") await asset.write("replaceImage", input);
      if (change === "delete") await asset.write("delete");
      await expect(asset.write("replaceImage", input)).rejects.toThrow("read the asset again");
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      await other.write("replaceImage", input);
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      await asset.write("update", { changes: { caption: "OK" } });
      await asset.write("replaceImage", input);
      expect(queue.submitAction).toHaveBeenCalledTimes(4);
    },
  );
  it.each(["contentHash", "focalX", "width"] as const)(
    "keeps saved file metadata until the replacement succeeds and drops a stale %s",
    async (field) => {
      const { session, queue, store, get, send, actions, api } = setupMediaEditor();
      const library = await session({ kind: "MediaLibrary" }, "editing");
      const asset = library.child("Asset", "a");
      const other = await session({ kind: "Asset", id: "a" }, "other");
      const saved: Data = {
        id: "a",
        status: "ready",
        filename: "original.png",
        mimeType: "image/png",
        width: 800,
        height: 600,
        size: 5000,
        contentHash: fixtureHash,
        storageKey: "fixture/image",
        focalX: 0,
        focalY: 0.7,
        url: "/original.png",
        folderId: "f",
      };
      const replace = () =>
        replaceImage(asset, {
          file: {
            filename: "new.png",
            contentType: "image/png",
            bytes: pixel.png,
            size: pixel.png.length,
          },
          dimensions: { width: 1, height: 1 },
        });
      get.mockResolvedValue({ item: { ...saved, contentHash: null } });
      await expect(replace()).rejects.toThrow("content hash");
      expect(queue.submitAction).not.toHaveBeenCalled();
      get.mockImplementation(async (path) =>
        path === "media" ? { items: [saved] } : { item: saved },
      );
      await replace();
      const [id, review] = queue.submitAction.mock.calls[0];
      expect(JSON.stringify(review)).toContain("resets the crop");
      expect(JSON.stringify(review)).not.toContain(fixtureHash);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["library"]]),
      );
      const current = { width: 800, height: 600, focalX: 0, focalY: 0.7, size: 5000 };
      expect(await asset.read("read")).toMatchObject(current);
      expect(await library.read("list")).toMatchObject([current]);
      expect(await library.child("MediaFolder", "f").read("list")).toMatchObject([current]);
      expect(await other.read("read")).toMatchObject(current);
      expect(api.binary).toHaveBeenCalledTimes(1);
      saved[field] = field === "contentHash" ? "sha1:changed" : field === "width" ? 820 : 0.25;
      expect(await asset.read("read")).toMatchObject({ height: 600, size: 5000 });
      expect(await library.read("list")).toMatchObject([{ height: 600, size: 5000 }]);
      vi.mocked(api.binary).mockResolvedValueOnce(new Response(pixel.png));
      const download = await asset.read("download");
      expect(await new Response(download as ReadableStream).bytes()).toEqual(pixel.png);
      const { failed } = await actions.applyResult(id, "editing");
      expect(failed).toMatchObject({
        retryable: false,
        message: expect.stringContaining("crop changed"),
      });
      expect(send).not.toHaveBeenCalled();
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it("keeps a rejected replacement review readable after the asset is deleted", async () => {
    const { session, queue, get, api, actions } = setupMediaEditor();
    const asset = await session({ kind: "Asset", id: "a" });
    get.mockResolvedValue({
      item: {
        id: "a",
        mimeType: "image/png",
        contentHash: fixtureHash,
        storageKey: "fixture/image",
        size: 5000,
      },
    });
    await replaceImage(asset, {
      file: {
        filename: "new.png",
        contentType: "image/png",
        bytes: pixel.png,
        size: pixel.png.length,
      },
      dimensions: { width: 1, height: 1 },
    });
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    const review = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
    expect(review).toEqual(requirements(origin, [["library"]]));
    get.mockRejectedValue(new ProviderError(404, "NOT_FOUND"));
    vi.mocked(api.binary).mockResolvedValueOnce(new Response());
    expect(await canRead(api, review)).toEqual([true]);
    expect(api.binary).toHaveBeenLastCalledWith("media", { limit: 1 });
    expect(await canRead(api, requirements(origin, [["file", "a"]]))).toEqual([false]);
  });
  it.each(["preflight", "dispatch"])(
    "settles only a confirmed missing replacement asset at %s",
    async (step) => {
      const { session, queue, get, actions, store, send } = setupMediaEditor();
      const asset = await session({ kind: "Asset", id: "a" });
      get.mockResolvedValue({
        item: {
          id: "a",
          mimeType: "image/png",
          status: "ready",
          contentHash: fixtureHash,
          storageKey: "fixture/image",
          size: 5000,
        },
      });
      await replaceImage(asset, {
        file: {
          filename: "a.png",
          contentType: "image/png",
          bytes: pixel.png,
          size: pixel.png.length,
        },
        dimensions: { width: 1, height: 1 },
      });
      const [key] = queue.submitAction.mock.calls[0];
      get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
      expect((await actions.applyResult(key)).failed?.retryable).toBe(true);
      expect(store.get("allocation:totalBytes")).toBe(pixel.png.length);
      if (step === "dispatch") send.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
      else get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
      const { failed } = await actions.applyResult(key);
      expect(failed).toMatchObject({
        retryable: false,
        message: expect.stringContaining("no longer exists"),
      });
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(store.get("allocation:totalBytes")).toBe(0);
      expect(send).toHaveBeenCalledTimes(step === "dispatch" ? 1 : 0);
    },
  );
  it.each(["png", "webp"] as const)(
    "rejects animated %s before accepting even the first frame",
    async (format) => {
      const { session, queue, get, store } = setupMediaEditor();
      const asset = await session({ kind: "Asset", id: "a" });
      const contentType = "image/" + format;
      get.mockResolvedValue({
        item: {
          id: "a",
          mimeType: contentType,
          status: "ready",
          contentHash: fixtureHash,
          storageKey: "fixture/image",
          size: 5000,
        },
      });
      const replace = (bytes: Uint8Array) =>
        replaceImage(asset, {
          file: { filename: "photo." + format, contentType, bytes, size: bytes.length },
          dimensions: { width: 1, height: 1 },
        });
      await expect(replace(animated[format])).rejects.toThrow("still image");
      if (format === "webp") {
        const corrupt = animated.webp.slice();
        corrupt[20] = 0; // ANIM and ANMF are still present despite a missing flag.
        corrupt[corrupt.length - 5] ^= 0xff;
        await expect(replace(corrupt)).rejects.toThrow("still image");
      }
      expect(queue.submitAction).not.toHaveBeenCalled();
      expect(store.get("allocation:totalBytes")).toBe(0);
    },
  );
  it("rejects corrupt PNG data and oversized pixel buffers before approval", async () => {
    const { session, queue, get, store } = setupMediaEditor();
    const asset = await session({ kind: "Asset", id: "a" });
    get.mockResolvedValue({
      item: {
        id: "a",
        mimeType: "image/png",
        status: "ready",
        contentHash: fixtureHash,
        storageKey: "fixture/image",
        size: 5000,
      },
    });
    const replace = (bytes: Uint8Array, width: number) =>
      replaceImage(asset, {
        file: { filename: "a.png", contentType: "image/png", bytes, size: bytes.length },
        dimensions: { width, height: 1 },
      });
    const giant = pixel.png.slice();
    new DataView(giant.buffer).setUint32(16, 4_194_305);
    await expect(replace(giant, 4_194_305)).rejects.toThrow("pixels");
    const damaged = pixel.png.slice();
    damaged[41] ^= 0xff;
    await expect(replace(damaged, 1)).rejects.toThrow("decodable");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(store.get("allocation:totalBytes")).toBe(0);
    await replace(pixel.png, 1);
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("checks the saved and replacement MIME types before staging or sending bytes", async () => {
    const { session, queue, get, actions, send } = setupMediaEditor();
    const asset = await session({ kind: "Asset", id: "a" });
    const png = {
      id: "a",
      mimeType: "image/PNG; name=test",
      status: "ready",
      contentHash: fixtureHash,
      storageKey: "fixture/image",
      size: 5000,
    };
    const file = {
      filename: "photo.png",
      contentType: "IMAGE/PNG; name=test",
      bytes: pixel.png,
      size: pixel.png.length,
    };
    const dimensions = { width: 1, height: 1 };
    get.mockResolvedValue({ item: png });
    const { replacementVersion: expectedVersion } = await asset.read<Data>("read");
    const replace = (contentType: string) =>
      asset.write("replaceImage", { file: { ...file, contentType }, dimensions, expectedVersion });
    await expect(replace("image/webp")).rejects.toThrow("same MIME");
    get.mockResolvedValueOnce({ item: { ...png, mimeType: "image/gif" } });
    await expect(replace("image/gif")).rejects.toThrow("same MIME");
    get.mockResolvedValueOnce({ item: { ...png, status: "pending" } });
    await expect(replace("image/png")).rejects.toThrow("ready");
    for (const width of [0, 1.2, 2_147_483_648])
      await expect(replaceImage(asset, { file, dimensions: { width, height: 1 } })).rejects.toThrow(
        "dimensions",
      );
    await expect(
      replaceImage(asset, {
        file: { ...file, size: 0, bytes: new Uint8Array() },
        dimensions,
      }),
    ).rejects.toThrow("nonempty");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await replace(file.contentType);
    const [id, approval] = queue.submitAction.mock.calls[0];
    expect(approval.autoApprovable).toBe(false);
    get.mockResolvedValueOnce({ item: { ...png, mimeType: "image/jpeg" } });
    expect((await actions.applyResult(id)).failed).toMatchObject({
      retryable: false,
      message: expect.stringContaining("same MIME"),
    });
    expect(send).not.toHaveBeenCalled();
    await replace(file.contentType);
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenCalledWith("PUT", "media/a/replace", expect.any(FormData));
    const form = send.mock.calls[0][2] as FormData;
    expect(form.get("file")).toMatchObject({ type: "image/png", size: pixel.png.length });
    expect(form.get("height")).toBe("1");
  });
  it.each([
    [400, "INVALID_TYPE", false],
    [400, "INVALID_STATE", false],
    [400, "VALIDATION_ERROR", false],
    [413, "PAYLOAD_TOO_LARGE", false],
    [403, "FORBIDDEN", false],
    [403, "MEDIA_REPLACE_METADATA_ERROR", true],
    [500, "FORBIDDEN", true],
    [500, "INVALID_TYPE", true],
    [500, "MEDIA_REPLACE_METADATA_ERROR", true],
  ] as const)("classifies image replacement refusal %s %s", async (status, code, unknown) => {
    const { session, queue, get, send, actions } = setupMediaEditor();
    const asset = await session({ kind: "Asset", id: "a" });
    get.mockResolvedValue({
      item: {
        id: "a",
        mimeType: "image/webp",
        status: "ready",
        contentHash: fixtureHash,
        storageKey: "fixture/image",
        size: 5000,
      },
    });
    await replaceImage(asset, {
      file: {
        filename: "a.webp",
        contentType: "image/webp",
        bytes: pixel.webp,
        size: pixel.webp.length,
      },
      dimensions: { width: 1, height: 1 },
    });
    send.mockRejectedValueOnce(new ProviderError(status, code));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(!!failed?.outcomeUnknown).toBe(unknown);
    if (status === 403 && code === "FORBIDDEN") expect(failed?.message).toContain("ownership");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ caption: "Credit" }, { caption: "" }],
    [{ alt: "Editorial photo" }, { alt: "  " }],
    [
      { focalX: 0, focalY: 1 },
      { focalX: null, focalY: null },
    ],
  ])("reviews removal of pending media metadata %j", async (added, cleared) => {
    const { session, queue, get, actions } = setup();
    get.mockResolvedValue({ item: { id: "photo" } });
    const photo = await session({ kind: "Asset", id: "photo" }, "editor");
    const other = await session({ kind: "Asset", id: "photo" }, "other");
    await Promise.all([
      photo.write("update", { changes: added }),
      photo.write("update", { changes: cleared }),
    ]);
    await other.write("update", { changes: cleared });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      true,
      false,
      true,
    ]);
    await actions.reject(queue.submitAction.mock.calls[1][0]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await photo.write("update", { changes: cleared });
    expect(queue.submitAction.mock.calls.at(-1)![1].autoApprovable).toBe(true);
  });
  it("omits undefined asset fields while preserving explicit crop resets", async () => {
    const { session, queue, get, actions, send } = setup();
    const photo = await session({ kind: "Asset", id: "photo" });
    const saved = { id: "photo", filename: "photo.jpg" };
    get.mockResolvedValue({ item: saved });
    const crop = { focalX: 0, focalY: 1, alt: "Portrait" };
    await photo.write("update", { changes: crop });
    await photo.write("update", {
      changes: {
        caption: "Credit",
        alt: undefined,
        focalX: undefined,
        focalY: undefined,
        width: undefined,
      },
    });
    expect(await photo.read("read")).toMatchObject({ ...crop, caption: "Credit" });
    const reset = { focalX: null, focalY: null };
    await photo.write("update", { changes: reset });
    await photo.write("update", { changes: { alt: "", caption: undefined } });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(await photo.read("read")).toMatchObject({ ...reset, caption: "Credit", alt: "" });
    const ids = queue.submitAction.mock.calls.map(([id]) => id);
    await actions.applyList(ids);
    expect(send.mock.calls.map((call) => call[2])).toStrictEqual([
      crop,
      { caption: "Credit" },
      reset,
      { alt: "" },
    ]);
  });
  it("requires review to remove a saved focal point, including zero coordinates", async () => {
    const { session, queue, get, actions, send } = setup();
    const asset = await session({ kind: "Asset", id: "a" }, "editor");
    const saved = { id: "a", focalX: 0, focalY: 0 };
    const changes = { focalX: null, focalY: null };
    get.mockResolvedValue({ item: saved });
    expect(await asset.read("read")).toMatchObject(saved);
    await asset.write("update", { changes });
    await asset.write("update", { changes: { focalX: 0.5, focalY: 0.5 } });
    get.mockResolvedValueOnce({ item: { id: "a", ...changes } });
    await asset.write("update", { changes });
    const separate = await session({ kind: "Asset", id: "a" }, "other");
    get.mockResolvedValueOnce({ item: { id: "a", ...changes } });
    await separate.write("update", { changes });
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      false,
      true,
      false,
      true,
    ]);
    await expect(actions.apply(queue.submitAction.mock.calls[3][0], "other")).rejects.toThrow(
      "manual review",
    );
    expect(send).not.toHaveBeenCalled();
    await actions.apply(queue.submitAction.mock.calls[0][0], "editor");
    expect(send).toHaveBeenCalledWith("PUT", "media/a", changes, undefined);
  });
  it.each(["alt", "caption"])(
    "reviews removal of saved %s at submission and apply",
    async (key) => {
      const { session, queue, get, actions, send } = setup();
      const asset = await session({ kind: "Asset", id: "a" }, "editor");
      get.mockResolvedValue({ item: { id: "a", [key]: "Credit" } });
      for (const value of ["", "  ", "Updated"])
        await asset.write("update", { changes: { [key]: value } });
      get.mockResolvedValueOnce({ item: { id: "a", [key]: null } });
      await asset.write("update", { changes: { [key]: "" } });
      const separate = await session({ kind: "Asset", id: "a" }, "other");
      get.mockResolvedValueOnce({ item: { id: "a", [key]: null } });
      await separate.write("update", { changes: { [key]: "" } });
      expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
        false,
        false,
        true,
        false,
        true,
      ]);
      await expect(actions.apply(queue.submitAction.mock.calls[4][0], "other")).rejects.toThrow(
        "manual review",
      );
      expect(send).not.toHaveBeenCalled();
      await actions.apply(queue.submitAction.mock.calls[0][0], "editor");
      expect(send).toHaveBeenCalledWith("PUT", "media/a", { [key]: "" }, undefined);
    },
  );
  it("discards a capture when a declared attachment size differs from the bytes", async () => {
    const { session, queue, store } = setup();
    const library = await session({ kind: "MediaLibrary" });
    await expect(
      library.write("upload", {
        file: { filename: "a", contentType: "image/jpeg", size: 2, bytes: new Uint8Array([1]) },
      }),
    ).rejects.toThrow("declared size");
    expect(store.get("allocation:totalBytes")).toBe(0);
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it.each([
    ["create", 400, "VALIDATION_ERROR", false],
    ["update", 400, "VALIDATION_ERROR", false],
    ["update", 500, "VALIDATION_ERROR", true],
    ["create", 400, "OTHER", true],
  ] as const)(
    "classifies byline %s refusal %i %s without access to field definitions",
    async (method, status, code, unknown) => {
      const { session, get, queue, tool, actions } = setup();
      const directory = await session({ kind: "Bylines" });
      get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
      const customFields = { position: "Editor" };
      if (method === "create")
        await directory.write("create", {
          input: { displayName: "Alice", slug: "alice", customFields },
        });
      else await directory.child("Byline", "one").write("update", { patch: { customFields } });
      tool.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(tool).toHaveBeenCalledWith(
        "byline_" + method,
        expect.objectContaining({ customFields }),
        true,
      );
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown) expect(failed?.message).toContain("field definitions");
    },
  );
  it("checks an entire custom byline edit against the current field definitions", async () => {
    const { session, get, queue, tool, actions } = setup();
    const directory = await session({ kind: "Bylines" });
    const author = directory.child("Byline", "one");
    const row = {
      id: "one",
      slug: "author",
      locale: "en",
      bio: "Old",
      customFields: { region: "Old" },
    };
    const sibling = { id: "two", slug: "auteur", locale: "fr", customFields: { region: "Old" } };
    tool.mockImplementation(async (name) =>
      name === "byline_get" ? row : { items: [row, sibling] },
    );
    const defs = [
      { slug: "region", type: "string", translatable: false },
      { slug: "site", type: "url", translatable: false },
      { slug: "member", type: "boolean", translatable: true },
      { slug: "position", type: "select", validation: { options: ["Editor"] }, translatable: true },
    ];
    get.mockResolvedValue({ items: defs });
    const update = (values: Data) =>
      author.write("update", {
        patch: { bio: "Changed", customFields: { region: "New", ...values } },
      });
    for (const invalid of [
      { unknown: null },
      { site: "relative" },
      { member: "false" },
      { position: "Other" },
    ])
      await expect(update(invalid)).rejects.toThrow("current definitions");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await update({ position: "Editor", member: false, site: "https://example.com" });
    defs.pop();
    expect(await directory.read("translations", { id: "two" })).toEqual([row, sibling]);
    expect(await directory.read("list")).toEqual([row, sibling]);
    expect(await author.read("read")).toEqual(row);
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "current definitions",
    );
    expect(tool.mock.calls.some(([name]) => name === "byline_update")).toBe(false);
  });
  it("requires Bylines to edit potentially shared custom fields", async () => {
    const { session, queue, actions, tool } = setup();
    const direct = await session(parseGrant(base + "/bylines/person", origin).ref);
    const change = { patch: { customFields: { region: null } } };
    await expect(direct.write("update", change)).rejects.toThrow("Bylines");
    expect(queue.submitAction).not.toHaveBeenCalled();
    const directory = await session({ kind: "Bylines" });
    await directory.child("Byline", "person").write("update", change);
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(description.autoApprovable).toBe(false);
    await actions.apply(id);
    expect(tool).toHaveBeenCalledWith("byline_update", { id: "person", ...change.patch }, true);
    await direct.write("update", { patch: { displayName: "Local" } });
    expect(queue.submitAction.mock.calls[1][1].autoApprovable).toBe(true);
  });
  it("checks live siblings when saving a shared field directly and rechecks at apply", async () => {
    const { session, get, queue, actions, send } = setup();
    let status = "published";
    get.mockImplementation(async (path) => {
      if (path.endsWith("/translations")) return { translations: [story, { id: "de1", status }] };
      if (path.startsWith("schema/")) return { item: { ...model, supports: [] } };
      return { item: story, _rev: "1" };
    });
    const entry = await session({ ...article, single: false });
    const edit = (allowLiveChanges: boolean) =>
      entry.write("update", {
        revision: "1",
        changes: { fields: { slugShared: "new" }, allowLiveChanges },
      });
    await expect(edit(false)).rejects.toThrow("allowLiveChanges");
    await edit(true);
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(false);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    status = "draft";
    await edit(false);
    const [id, description] = queue.submitAction.mock.calls[1];
    expect(description.autoApprovable).toBe(true);
    status = "scheduled";
    await expect(actions.apply(id)).rejects.toThrow("allowLiveChanges");
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["draft", "published"])(
    "requires draft access for assignments after a %s translation lookup, including after republication or removal",
    async (status) => {
      const { session, get, queue, api } = setup();
      const entry = await session({ ...article, single: false });
      get.mockImplementation(async (path) => {
        if (path === "content/posts/en1/translations")
          return { translationGroup: "g1", translations: [{ id: story.id, status, locale: "en" }] };
        if (path === "content/posts/en1/terms/topics")
          return { terms: [{ id: "local" }], unresolved: [] };
        throw new Error("Do not load the large entry body");
      });
      await entry.read("terms", { taxonomy: "topics" });
      const current = queue.authorizeObservation.mock.calls.at(-1)![0].subresources!;
      expect(current).toEqual(requirements(origin, [["draft", "posts", story.id]]));
      const legacy = requirements(origin, [["terms", "posts", story.id, "topics"]]);
      get.mockImplementation(async (path) => {
        if (path.endsWith("/revisions/editors")) throw new ProviderError(403, "FORBIDDEN");
        if (path.endsWith("/terms/topics")) return { terms: [], unresolved: [] };
        return { item: { ...story, status: "published" } };
      });
      expect(await canRead(api, [...current, ...legacy])).toEqual([false, false]);
      let allowed = true;
      get.mockImplementation(async (path) => {
        if (path === "content/posts/permission-check/revisions/editors") {
          if (!allowed) throw new ProviderError(403, "FORBIDDEN");
          return { items: [] };
        }
        throw new ProviderError(404, "NOT_FOUND");
      });
      expect(await canRead(api, [...current, ...legacy])).toEqual([true, true]);
      allowed = false;
      expect(await canRead(api, [...current, ...legacy])).toEqual([false, false]);
      allowed = true;
      get.mockRejectedValueOnce(new ProviderError(404, "HTTP_ERROR"));
      expect(await canRead(api, legacy)).toEqual([false]);
      get.mockRejectedValueOnce(new ProviderError(403, "NOT_FOUND"));
      expect(await canRead(api, legacy)).toEqual([false]);
      expect(await canRead(api, requirements(origin, [["terms", "posts", story.id]]))).toEqual([
        false,
      ]);
    },
  );
  it("returns the term IDs required for unresolved assignments, including the first available translation", async () => {
    const { session, get, queue } = setup();
    get
      .mockResolvedValueOnce({
        translationGroup: "g1",
        translations: [{ ...story, status: "published" }],
      })
      .mockResolvedValueOnce({
        terms: [{ id: "local" }],
        unresolved: [
          {
            translationGroup: "translation",
            availableLocales: ["fr", "de"],
            translations: [{ id: "fr1" }, { id: "de1" }],
          },
        ],
      });
    const entry = await session({ ...article, single: false });
    expect(await entry.read("terms", { taxonomy: "topics" })).toMatchObject({
      expectedTermIds: ["local", "fr1"],
      unresolved: [{ translationGroup: "translation", availableLocales: ["fr", "de"] }],
    });
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["draft", "posts", story.id]]),
    );
  });
  it("never treats an unchanged revision as proof that fields are confined to one entry", async () => {
    const { session, get, queue } = setup();
    const entry = await session(article);
    await expect(
      entry.write("update", { revision: "1", changes: { fields: { title: "New draft" } } }),
    ).rejects.toThrow("through its collection");
    expect(get).not.toHaveBeenCalled();
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("ties a direct schema read to its entry even if the collection slug is reused", async () => {
    const { session, queue, get } = setup();
    const direct = await session(article);
    expect(await direct.read("getSchema")).toMatchObject({ label: "Posts" });
    queue.authorizeObservation.mockClear();
    const other = { item: { ...story, id: "replacement" }, _rev: "1" };
    const replacement = { item: { ...model, id: "c2", label: "Replacement" } };
    get
      .mockResolvedValueOnce({ item: story, _rev: "1" })
      .mockResolvedValueOnce(replacement)
      .mockResolvedValueOnce(other);
    await expect(direct.read("getSchema")).rejects.toThrow("different resource");
    get.mockClear().mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
    await expect(direct.read("getSchema")).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("content/posts/en1");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(replacement);
    expect(await (await session(collectionEntry)).read("getSchema")).toMatchObject({
      label: "Replacement",
    });
  });
  it("checks historical models and blocks with schema access after deletion", async () => {
    const { session, queue, get, api } = setup();
    const pinned = await session({ kind: "Collection", id: "posts", collectionId: model.id });
    await pinned.read("getSchema");
    const schema = queue.authorizeObservation.mock.calls[0][0].subresources!;
    const ids = [
      ...schema,
      ...requirements(origin, [
        ["model", "other", "deleted"],
        ["catalog"],
        ["block", "hero", "deleted"],
        ["blocks"],
        ["model", "missing-id"],
        ["block"],
      ]),
    ];
    get.mockClear().mockImplementation(async (path) => {
      if (path === "schema/collections" || path === "schema/block-types") return { items: [] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    expect(await canRead(api, ids)).toEqual([true, true, true, true, true, false, false]);
    expect(get.mock.calls).toEqual([["schema/collections"], ["schema/block-types"]]);
    await expect(pinned.read("getSchema")).rejects.toThrow("NOT_FOUND");
    get.mockResolvedValue({ item: { ...model, id: "new" } });
    await expect(pinned.read("getSchema")).rejects.toThrow("different resource");
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, ids)).toEqual(ids.map(() => false));
  });
  it("pins the owner's collection but requires schema access only for a disclosed schema", async () => {
    const { session, queue, api, get } = setup();
    const entry = await session({ ...article, single: false, collectionId: model.id });
    await entry.read("read");
    await entry.read("getSchema");
    expect(get).toHaveBeenNthCalledWith(1, "schema/collections/posts");
    const [content, schema] = queue.authorizeObservation.mock.calls.map(([o]) => o.subresources!);
    expect(content).toEqual(requirements(origin, [["draft", "posts", story.id]]));
    expect(schema).toEqual(requirements(origin, [["model", "posts", model.id]]));
    get.mockImplementation(async (path) => {
      if (path.startsWith("schema/")) throw new ProviderError(403, "INSUFFICIENT_SCOPE");
      return { item: story, _rev: "1" };
    });
    expect(await canRead(api, [...content, ...schema])).toEqual([true, false]);
  });
  it("rechecks the entire translation group before applying an edit without schema access", async () => {
    const { session, get, queue, actions, send } = setup();
    const check = () =>
      get
        .mockResolvedValueOnce({ item: story, _rev: "1" })
        .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"))
        .mockResolvedValueOnce({ translationGroup: "g1", translations: [story] });
    check().mockResolvedValueOnce({ items: [] });
    const entry = await session({ ...article, single: false });
    await entry.write("update", { revision: "1", changes: { fields: { title: "New draft" } } });
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(false);
    check()
      .mockResolvedValueOnce({ items: [], nextCursor: "more" })
      .mockResolvedValueOnce({ items: [{ id: "other", translationGroup: "g1" }] });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "isolated draft",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects unknown shared fields on a translated draft without schema access", async () => {
    const { session, get, queue } = setup();
    get
      .mockResolvedValueOnce({ item: story, _rev: "1" })
      .mockRejectedValueOnce(new ProviderError(403, "INSUFFICIENT_SCOPE"))
      .mockResolvedValueOnce({ translationGroup: "g1", translations: [story, { id: "other" }] });
    const entry = await session({ ...article, single: false });
    await expect(
      entry.write("update", { revision: "1", changes: { fields: { title: "New draft" } } }),
    ).rejects.toThrow("isolated draft");
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("can still check a menu target after the collection table has been removed", async () => {
    const { get, api } = setup();
    get.mockImplementation(async (path) => {
      if (path === "content/removed/id/revisions/editors") return { items: [null] };
      throw new ProviderError(500, "CONTENT_LIST_ERROR");
    });
    const ids = requirements(origin, [["menu-target", "removed", "id"]]);
    expect(await canRead(api, ids)).toEqual([true]);
    expect(get).toHaveBeenCalledTimes(1);
  });
  it("offers setTerms only through a collection and never infers sole ownership from visible translations", async () => {
    for (const ref of [article, grant.ref, { kind: "Collection", id: "posts" } as const]) {
      const allowed = ref.kind !== "Entry";
      expect(sessionTypes(source, ref.kind).includes("terms(")).toBe(allowed);
      expect(sessionTypes(source, ref.kind).includes("setTerms(")).toBe(allowed);
      expect(allowedKinds({ ...grant, ref }).some((k) => k.tag === "emdash-entry-setterms")).toBe(
        false,
      );
    }
    const { session, queue, get } = setup();
    const entry = await session(article);
    await expect(
      entry.write("setTerms", { taxonomy: "topics", termIds: [], expectedTermIds: [] }),
    ).rejects.toThrow("collection");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
  it("reports an expected byline or reference conflict as a definite refusal", async () => {
    const { session, queue, actions, send } = setup();
    const entry = await session(collectionEntry);
    await entry.write("update", {
      revision: "1",
      changes: { bylines: { expected: [], replacement: [{ bylineId: "writer" }] } },
    });
    send.mockRejectedValueOnce(new ProviderError(409, "LIST_CONFLICT"));
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "reconcile the current selections",
    );
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "content/posts/en1",
      expect.objectContaining({ expected: expect.objectContaining({ bylines: [] }) }),
      undefined,
    );
  });
  it.each(["REST", "MCP"])(
    "reports a late %s revision conflict as a definite refusal",
    async (transport) => {
      const { session, api, queue, send, actions, tool } = setup();
      if (transport === "MCP") api.tools = async () => [{ name: "content_update" }];
      const entry = await session(collectionEntry);
      await entry.write("update", { revision: "1", changes: { fields: { title: "Update" } } });
      const revision = (await entry.read<{ revision: string }>("read")).revision;
      await expect(entry.write("publish", { revision })).rejects.toThrow("read the entry again");
      const conflict = new ProviderError(409, "CONFLICT");
      if (transport === "MCP") tool.mockRejectedValueOnce(conflict);
      else send.mockRejectedValueOnce(conflict);
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "Read the entry again",
      );
      expect(queue.submitAction).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledTimes(transport === "REST" ? 1 : 0);
      expect(tool).toHaveBeenCalledTimes(transport === "MCP" ? 1 : 0);
    },
  );
  it.each(["REST", "MCP"])(
    "warns about partial publication over %s only with staged references",
    async (transport) => {
      for (const staged of [true, false]) {
        const { session, api, get, queue, send, tool, actions } = setup();
        if (transport === "MCP") api.tools = async () => [{ name: "content_publish" }];
        get.mockImplementation(async (path) =>
          path === "revisions/current"
            ? {
                item: {
                  id: "current",
                  collection: "posts",
                  entryId: story.id,
                  data: { _references: staged ? { related: [] } : {} },
                },
              }
            : { item: { ...story, draftRevisionId: "current" }, _rev: "1" },
        );
        const entry = await session(collectionEntry);
        await entry.write("publish", { revision: "1" });
        const id = queue.submitAction.mock.calls[0][0];
        const dispatch = transport === "MCP" ? tool : send;
        dispatch.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
        const { failed } = await actions.applyResult(id);
        expect(failed?.retryable).toBe(false);
        expect(!!failed?.outcomeUnknown).toBe(staged);
        expect(failed?.message).toContain(
          staged ? "Check the live reference selection" : "Read the entry again",
        );
        await expect(actions.apply(id)).rejects.toThrow(failed!.message);
        expect(dispatch).toHaveBeenCalledTimes(1);
      }
    },
  );
  it("hides an expired provisional schedule and waits for rejection before approving a replacement in order", async () => {
    const { session, queue, actions, send } = setup();
    const posts = await session({ kind: "Collection", id: "posts" });
    const at = "2030-01-01T12:00:00Z";
    const deadline = Date.parse(at);
    using now = vi.spyOn(Date, "now").mockReturnValue(deadline - 60000);
    const id = await posts.write("createDraft", { input: { fields: { title: "Pending" } } });
    const draft = posts.child("Entry", id);
    const { revision } = await draft.read<{ revision: string }>("read");
    const list = (status: string) => posts.read("listEntries", { options: { status } });
    await draft.write("schedule", { revision, at });
    expect(await draft.read("read")).toMatchObject({ status: "scheduled", scheduledAt: at });
    expect(await list("scheduled")).toMatchObject([{ id, status: "scheduled" }]);
    expect(await list("draft")).toEqual([]);
    now.mockReturnValue(deadline);
    expect(await draft.read("read")).toMatchObject({ status: "draft", revision });
    expect(await list("scheduled")).toEqual([]);
    expect(await list("draft")).toMatchObject([{ id, status: "draft" }]);
    const later = "2030-01-01T13:00:00Z";
    await expect(draft.write("schedule", { revision, at: later })).rejects.toThrow(
      "Reject the expired schedule",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
    const [[create], [expired]] = queue.submitAction.mock.calls;
    await actions.reject(expired);
    await draft.write("schedule", { revision, at: later });
    expect(await draft.read("read")).toMatchObject({ scheduledAt: later });
    const [replacement] = queue.submitAction.mock.calls[2];
    send.mockResolvedValueOnce({ item: story, _rev: "1" });
    expect(await actions.applyList([create, replacement])).toEqual({
      applied: [create, replacement],
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      "POST",
      "content/posts/en1/schedule",
      { _rev: "1", scheduledAt: later },
      undefined,
    );
  });
  it("keeps a failed schedule out of previews but requires rejection in its own approval branch", async () => {
    const { session, queue, actions, send } = setup();
    const editing = await session(collectionEntry, "editing");
    const other = await session(collectionEntry, "other");
    const at = "2030-01-01T12:00:00Z";
    const deadline = Date.parse(at);
    using now = vi.spyOn(Date, "now").mockReturnValue(deadline - 60000);
    await editing.write("schedule", { revision: "1", at });
    const [expired] = queue.submitAction.mock.calls[0];
    now.mockReturnValue(deadline);
    expect(await actions.applyList([expired], "editing")).toMatchObject({
      applied: [],
      failed: { action: expired, retryable: false },
    });
    expect(await editing.read("read")).toMatchObject({ status: "draft", revision: "1" });
    const later = { revision: "1", at: "2030-01-02T12:00:00Z" };
    await expect(editing.write("schedule", later)).rejects.toThrow("Reject the expired schedule");
    await other.write("schedule", later);
    await actions.reject(expired);
    await editing.write("schedule", later);
    const [replacement] = queue.submitAction.mock.calls[2];
    expect(await actions.applyList([replacement], "editing")).toEqual({ applied: [replacement] });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["pending", "failed", "staged", "staged-failed"])(
    "identifies an expired %s schedule ahead of another entry on the approval list",
    async (state) => {
      const { session, get, send, actions, queue } = setup();
      const at = "2030-01-01T12:00:00Z";
      const deadline = Date.parse(at);
      using now = vi.spyOn(Date, "now").mockReturnValue(deadline - 60000);
      get.mockImplementation(async (path) => ({
        item: { ...story, id: path.split("/")[2] },
        _rev: "1",
      }));
      const first = await session(collectionEntry, "editing");
      const destination = state.startsWith("staged") ? "second" : "editing";
      const later = await session({ ...collectionEntry, id: "en2" }, destination);
      const independent = await session({ ...collectionEntry, id: "en2" }, "other");
      await first.write("schedule", { revision: "1", at });
      const [expired] = queue.submitAction.mock.calls[0];
      now.mockReturnValue(deadline);
      const input = { revision: "1", at: "2030-01-02T12:00:00Z" };
      await independent.write("schedule", input);
      if (state.startsWith("staged")) await actions.stageList([expired], "editing");
      if (state.endsWith("failed"))
        expect((await actions.applyList([expired], destination)).failed?.retryable).toBe(false);
      await expect(later.write("schedule", input)).rejects.toThrow("posts/en1 (" + at + ")");
      await expect(later.write("publish", { revision: "1" })).rejects.toThrow(
        "Reject the expired schedule",
      );
      expect(queue.submitAction).toHaveBeenCalledTimes(2);
      expect(await later.read("read")).toMatchObject({ status: "draft" });
      await actions.reject(expired);
      await later.write("schedule", input);
      const [replacement] = queue.submitAction.mock.calls[2];
      expect(await actions.applyList([replacement], destination)).toEqual({
        applied: [replacement],
      });
      expect(send).toHaveBeenCalledExactlyOnceWith(
        "POST",
        "content/posts/en2/schedule",
        { _rev: "1", scheduledAt: input.at },
        undefined,
      );
    },
  );
  it("requires a future, unambiguous publication instant before queueing a schedule", async () => {
    const { session, queue } = setup();
    const entry = await session(collectionEntry);
    using now = vi.spyOn(Date, "now");
    now.mockReturnValue(Date.parse("2030-01-01T12:00:00Z"));
    for (const at of [
      "2030-01-01T11:59:59Z",
      "2030-01-01T13:00:00+01:00",
      "2030-01-02T12:00:00",
      "2030-02-30T14:00:00Z",
      "invalid",
    ]) {
      await expect(entry.write("schedule", { revision: "1", at })).rejects.toThrow("future");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    await entry.write("schedule", { revision: "1", at: "2030-01-01T07:01:00-05:00" });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it.each(["approval", "REST discovery", "MCP discovery"])(
    "settles a publication time passed during %s before dispatch",
    async (step) => {
      const { session, api, queue, actions, send, tool } = setup();
      const at = "2030-01-01T12:00:00Z";
      const deadline = Date.parse(at);
      using now = vi.spyOn(Date, "now").mockReturnValue(deadline - 60000);
      const entry = await session(collectionEntry);
      await entry.write("schedule", { revision: "1", at });
      expect(await entry.read("read")).toMatchObject({ status: "scheduled", scheduledAt: at });
      if (step === "approval") {
        now.mockReturnValue(deadline);
        expect(await entry.read("read")).toMatchObject({ status: "draft", revision: "1" });
      } else {
        api.tools = async () => {
          now.mockReturnValue(deadline);
          return step === "MCP discovery" ? [{ name: "content_schedule" }] : [];
        };
      }
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(failed?.message).toContain("Choose a new time");
      expect(send).not.toHaveBeenCalled();
      expect(tool).not.toHaveBeenCalled();
    },
  );
  it.each(["publish", "unpublish", "schedule", "discardDraft"])(
    "reports a late %s conflict as a definite refusal over REST and MCP",
    async (method) => {
      for (const transport of ["REST", "MCP"]) {
        const { session, api, queue, send, actions, tool } = setup();
        const name = method === "discardDraft" ? "content_discard_draft" : "content_" + method;
        if (transport === "MCP") api.tools = async () => [{ name }];
        const entry = await session(collectionEntry);
        await entry.write(
          method,
          method === "schedule" ? { revision: "1", at: "2030-01-01T00:00:00Z" } : { revision: "1" },
        );
        const [id, description] = queue.submitAction.mock.calls[0];
        if (method === "schedule") {
          expect(description.autoApprovable).toBe(false);
          expect(JSON.stringify(description)).toContain("Later edits can go live");
        }
        const dispatch = transport === "MCP" ? tool : send;
        dispatch.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
        await expect(actions.apply(id)).rejects.toThrow("Read the entry again");
        expect(dispatch).toHaveBeenCalledTimes(1);
      }
    },
  );
  it.each([
    "update",
    "publish",
    "unpublish",
    "schedule",
    "unschedule",
    "discardDraft",
    "trash",
    "restoreRevision",
  ])("reports a lock during %s as a definite refusal", async (method) => {
    const { session, api, queue, send, tool, actions, get } = setup();
    if (method === "unschedule")
      get.mockResolvedValue({ item: { ...story, scheduledAt: "2030-01-01T00:00:00Z" }, _rev: "1" });
    const entry = await session(collectionEntry);
    const inputs: Record<string, Data> = {
      update: { revision: "1", changes: { fields: { title: "Update" } } },
      schedule: { revision: "1", at: "2030-01-01T00:00:00Z" },
      unschedule: {},
      trash: {},
      restoreRevision: { revisionId: "saved" },
    };
    if (method === "schedule") api.tools = async () => [{ name: "content_schedule" }];
    if (method === "restoreRevision") api.tools = async () => [{ name: "revision_restore" }];
    await entry.write(method, inputs[method] ?? { revision: "1" });
    const dispatch = method === "restoreRevision" || method === "schedule" ? tool : send;
    dispatch.mockRejectedValueOnce(new ProviderError(409, "ENTRY_LOCKED"));
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "lockStatus()",
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    "withholds assignments only for a pending family deletion in this branch (provisional handle %s)",
    async (provisional) => {
      const { session, get, queue, actions } = setup();
      const row = {
        name: "topics",
        label: "Topics",
        locale: "en",
        id: "en1",
        translationGroup: "family",
      };
      get.mockImplementation(async (path, params) => {
        if (path.endsWith("/translations"))
          return { translationGroup: "g1", translations: [story] };
        if (path.includes("/terms/")) return { terms: [{ id: "saved" }], unresolved: [] };
        if (path === "taxonomies") return taxonomyInventory([row], params);
        if (path === "manifest") return { i18n: { defaultLocale: "en", locales: ["en", "fr"] } };
        return { taxonomy: row };
      });
      const root = await session({ kind: "Taxonomies" }, "editing");
      const key = provisional
        ? await root.write("create", {
            input: { name: row.name, label: "Sujets", locale: "fr", translationOf: row.id },
          })
        : row.name;
      await root.child("Taxonomy", key).write("delete");
      const entry = await session(collectionEntry, "editing");
      const other = await session(collectionEntry, "other");
      const selection = { taxonomy: row.name };
      await expect(entry.read("terms", selection)).rejects.toThrow("read terms() again");
      const saved = { expectedTermIds: ["saved"] };
      expect(await entry.read("terms", { taxonomy: "tags" })).toMatchObject(saved);
      expect(await other.read("terms", selection)).toMatchObject(saved);
      await actions.reject(queue.submitAction.mock.calls.at(-1)![0]);
      expect(await entry.read("terms", selection)).toMatchObject(saved);
    },
  );
  it.each(["local", "first", "second"])(
    "waits for a pending %s term deletion only for affected assignments",
    async (id) => {
      const { session, get, actions, queue } = hierarchicalTerms();
      const routes = termRoutes([{ id, slug: id, locale: "en" }]);
      const saved = {
        terms: [{ id: "local" }],
        unresolved: [
          {
            translationGroup: "group",
            availableLocales: ["fr", "de"],
            translations: [{ id: "first" }, { id: "second" }],
          },
        ],
      };
      get.mockImplementation(async (path, params) => {
        if (path.endsWith("/translations")) {
          const entryId = path.split("/")[2];
          return {
            translationGroup: entryId,
            translations: [{ id: entryId, status: "published", locale: "en" }],
          };
        }
        if (path.startsWith("content/"))
          return path.includes("/en2/") ? { terms: [{ id: "unrelated" }], unresolved: [] } : saved;
        return routes(path, params);
      });
      const family = await session({ kind: "Taxonomy", id: "topics" }, "editing");
      await family.write("deleteTerm", { id });
      const entry = await session(collectionEntry, "editing");
      const other = await session(collectionEntry, "other");
      const unrelated = await session({ ...collectionEntry, id: "en2" }, "editing");
      const selection = { taxonomy: "topics" };
      await expect(entry.read("terms", selection)).rejects.toThrow("read terms() again");
      expect(queue.authorizeObservation).not.toHaveBeenCalled();
      const expected = { expectedTermIds: ["local", "first"] };
      expect(await other.read("terms", selection)).toMatchObject(expected);
      expect(await entry.read("terms", { taxonomy: "tags" })).toMatchObject(expected);
      expect(await unrelated.read("terms", selection)).toMatchObject({
        expectedTermIds: ["unrelated"],
      });
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      expect(await entry.read("terms", selection)).toMatchObject(expected);
    },
  );
  it.each(["fallback", "sibling", "unresolved"])(
    "withholds only assignments affected by a pending translation (%s)",
    async (variant) => {
      const { session, get, actions, queue } = hierarchicalTerms();
      const term = { id: "english", locale: "en", translationGroup: "family" };
      const sibling = { ...term, id: "german", locale: "de" };
      const assigned =
        variant === "unresolved"
          ? {
              terms: [],
              unresolved: [
                { translationGroup: "family", availableLocales: ["de"], translations: [sibling] },
              ],
            }
          : { terms: [term], unresolved: [] };
      get.mockImplementation(async (path) => {
        if (path.endsWith("/translations")) {
          const id = path.split("/")[2];
          return {
            translationGroup: id,
            translations: [{ id, locale: "fr", status: "published" }],
          };
        }
        if (path === "taxonomies/topics/terms") return { terms: [term, sibling] };
        if (path === "manifest")
          return { i18n: { defaultLocale: "en", locales: ["en", "de", "fr"] } };
        if (path.startsWith("content/"))
          return {
            entryLocale: "fr",
            defaultLocale: "en",
            implicitDefaultLocale: false,
            ...(path.includes("/fr2/") ? { terms: [{ id: "other" }], unresolved: [] } : assigned),
          };
        throw new Error("Unexpected " + path);
      });
      const taxonomy = await session({ kind: "Taxonomy", id: "topics" }, "editing");
      await taxonomy.write("createTerm", {
        input: {
          label: "Nouvelles",
          locale: "fr",
          translationOf: variant === "fallback" ? term.id : sibling.id,
        },
      });
      const ref = { ...collectionEntry, id: "fr1", locale: "fr" };
      const entry = await session(ref, "editing");
      const unrelated = await session({ ...ref, id: "fr2" }, "editing");
      const other = await session(ref, "other");
      const selection = { taxonomy: "topics" };
      const saved = { expectedTermIds: [variant === "unresolved" ? sibling.id : term.id] };
      await expect(entry.read("terms", selection)).rejects.toThrow("read terms() again");
      expect(await unrelated.read("terms", selection)).toMatchObject({
        expectedTermIds: ["other"],
      });
      expect(await other.read("terms", selection)).toMatchObject(saved);
      expect(await entry.read("terms", { taxonomy: "tags" })).toMatchObject(saved);
      await actions.reject(queue.submitAction.mock.calls[0][0]);
      expect(await entry.read("terms", selection)).toMatchObject(saved);
      if (variant === "fallback") {
        await taxonomy.write("createTerm", {
          input: { label: "Nachrichten", locale: "de", translationOf: term.id },
        });
        expect(await entry.read("terms", selection)).toMatchObject(saved);
        expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
          requirements(origin, [["draft", "posts", ref.id]]),
        );
      }
    },
  );
  it("withholds stale assignment baselines only in the editing branch and taxonomy", async () => {
    const { session, get, actions, queue } = setup();
    get.mockImplementation(async (path) => {
      if (path.endsWith("/translations"))
        return { translationGroup: story.id, translations: [story] };
      if (path.includes("/terms/")) return { terms: [{ id: "old" }], unresolved: [] };
      return { item: { ...story, translationGroup: null }, _rev: "1" };
    });
    const entry = await session(collectionEntry, "editing");
    const other = await session(collectionEntry, "other");
    const taxonomy = "topics";
    await entry.write("setTerms", { taxonomy, termIds: ["new"], expectedTermIds: ["old"] });
    await expect(entry.read("terms", { taxonomy })).rejects.toThrow("read terms() again");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    const saved = { expectedTermIds: ["old"] };
    expect(await other.read("terms", { taxonomy })).toMatchObject(saved);
    expect(await entry.read("terms", { taxonomy: "tags" })).toMatchObject(saved);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await entry.read("terms", { taxonomy })).toMatchObject(saved);
  });
  it("withholds pending assignments across translations in the same collection and branch", async () => {
    const { session, get, actions, queue } = setup();
    const french = { ...story, id: "fr1", locale: "fr" };
    get.mockImplementation(async (path) => {
      if (path.endsWith("/en2/translations"))
        return {
          translationGroup: "g2",
          translations: [{ id: "en2", locale: "en", status: "draft" }],
        };
      if (path.endsWith("/translations"))
        return {
          translationGroup: "g1",
          translations: [{ id: story.id, locale: "en", status: "draft" }, french],
        };
      if (path.includes("/terms/")) return { terms: [{ id: "old" }], unresolved: [] };
      if (path.endsWith("/fr1")) return { item: french, _rev: "1" };
      if (path.endsWith("/en2"))
        return { item: { ...story, id: "en2", translationGroup: "g2" }, _rev: "1" };
      return { item: { ...story, type: path.split("/")[1] }, _rev: "1" };
    });
    const fr = await session({ ...collectionEntry, id: french.id, locale: "fr" }, "editing");
    const en = await session(collectionEntry, "editing");
    const taxonomy = "topics";
    await fr.write("setTerms", { taxonomy, termIds: ["new-fr"], expectedTermIds: ["old-fr"] });
    await expect(en.read("terms", { taxonomy })).rejects.toThrow("read terms() again");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
    const saved = { expectedTermIds: ["old"] };
    for (const other of [
      await session(collectionEntry, "other"),
      await session({ ...collectionEntry, collection: "pages" }, "editing"),
      await session({ ...collectionEntry, id: "en2" }, "editing"),
    ])
      expect(await other.read("terms", { taxonomy })).toMatchObject(saved);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await en.read("terms", { taxonomy })).toMatchObject(saved);
  });
  it("waits for a translation to have a saved assignment group before setTerms", async () => {
    const { session, queue } = setup();
    const id = "pending:" + crypto.randomUUID();
    const pending = await session({ ...collectionEntry, id });
    await expect(
      pending.write("setTerms", { taxonomy: "topics", termIds: ["new"], expectedTermIds: [] }),
    ).rejects.toThrow("read terms()");
    expect(queue.submitAction).not.toHaveBeenCalled();
  });
  it("requires approval even to add terms and checks the exact entry and translation group again before dispatch", async () => {
    const { session, queue, actions, get, send } = setup();
    const entry = await session(collectionEntry);
    const add = () =>
      entry.write("setTerms", { taxonomy: "topics", termIds: ["new"], expectedTermIds: [] });
    get.mockResolvedValueOnce({
      translationGroup: "g1",
      translations: [{ ...story, id: "other", slug: story.id }],
    });
    await expect(add()).rejects.toThrow("different resource");
    get.mockResolvedValueOnce({ translationGroup: "g1", translations: [story] });
    await add();
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(description.autoApprovable).toBe(false);
    get.mockResolvedValueOnce({ translationGroup: "g2", translations: [story] });
    await expect(actions.apply(id)).rejects.toThrow("translation group changed");
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["missing", "collection", "moved", "slug", "outage", "unknown"])(
    "classifies a %s entry preflight before sending a term replacement",
    async (reason) => {
      const { session, queue, actions, get, send } = setup();
      const entry = await session({ ...collectionEntry, locale: "en" });
      const current = { translationGroup: "g1", translations: [story] };
      get.mockResolvedValueOnce(current);
      await entry.write("setTerms", { taxonomy: "topics", termIds: ["2"], expectedTermIds: ["1"] });
      const [id] = queue.submitAction.mock.calls[0];
      if (reason === "slug" || reason === "moved")
        get.mockResolvedValueOnce({
          ...current,
          translations: [
            reason === "slug"
              ? { ...story, id: "other", slug: story.id }
              : { ...story, locale: "fr" },
          ],
        });
      else if (reason === "outage") get.mockRejectedValueOnce(new Error("Network unavailable"));
      else
        get.mockRejectedValueOnce(
          new ProviderError(
            404,
            reason === "unknown"
              ? "HTTP_ERROR"
              : reason === "collection"
                ? "COLLECTION_NOT_FOUND"
                : "NOT_FOUND",
          ),
        );
      const { failed } = await actions.applyResult(id);
      const retryable = reason === "outage" || reason === "unknown";
      expect(failed?.retryable).toBe(retryable);
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(send).not.toHaveBeenCalled();
      get.mockResolvedValueOnce(current).mockResolvedValueOnce({ terms: [], unresolved: [] });
      const read = entry.read("terms", { taxonomy: "topics" });
      if (retryable) await expect(read).rejects.toThrow("read terms() again");
      else expect(await read).toMatchObject({ expectedTermIds: [] });
    },
  );
  it.each([
    [409, "LIST_CONFLICT", "reconcile"],
    [404, "NOT_FOUND", "Reread the available terms"],
    [404, "COLLECTION_NOT_FOUND", "Reread the available terms"],
    [400, "VALIDATION_ERROR", "belongs to this taxonomy"],
    [403, "FORBIDDEN", "permission to edit"],
    [403, "INSUFFICIENT_SCOPE", "content:write"],
    [401, "INVALID_TOKEN", "Reconnect"],
    [404, "HTTP_ERROR", null],
    [500, "NOT_FOUND", null],
    [500, "TERMS_SET_ERROR", null],
    [409, "CONFLICT", null],
  ] as const)(
    "distinguishes a term refusal from an uncertain assignment POST (%s %s)",
    async (status, code, message) => {
      const { session, get, queue, send, actions } = setup();
      get.mockResolvedValue({ translationGroup: story.id, translations: [story] });
      const entry = await session(collectionEntry);
      await entry.write("setTerms", {
        taxonomy: "topics",
        termIds: ["1", "2"],
        expectedTermIds: ["1"],
      });
      send.mockRejectedValueOnce(new ProviderError(status, code));
      const id = queue.submitAction.mock.calls[0][0];
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(!!failed?.outcomeUnknown).toBe(message === null);
      expect(failed?.message).toContain(message ?? "may or may not have taken effect");
      await expect(actions.apply(id)).rejects.toThrow(failed!.message);
      expect(send).toHaveBeenCalledTimes(1);
    },
  );
  it("preserves the original term selection when replacing assignments", async () => {
    const { session, send, queue, actions, get } = setup();
    get.mockImplementation(async (path) => {
      if (path === "content/posts/en1/translations")
        return { translationGroup: story.id, translations: [story] };
      throw new Error("Do not load the large entry body");
    });
    await (
      await session({ ...article, single: false })
    ).write("setTerms", {
      taxonomy: "topics",
      termIds: ["2"],
      expectedTermIds: ["1", "2"],
    });
    const [id, description] = queue.submitAction.mock.calls[0];
    expect(description.autoApprovable).toBe(false);
    await actions.apply(id);
    expect(send).toHaveBeenCalledWith(
      "POST",
      "content/posts/en1/terms/topics",
      { termIds: ["2"], expected: ["1", "2"] },
      undefined,
    );
  });
  it("rejects a menu item from another menu and a widget from another area", async () => {
    const { api, get, send } = setup();
    const change = {
      method: "updateItem",
      targetId: "layout",
      args: { id: "foreign", patch: { label: "oops" } },
      key: "key",
      createdAt: "",
      epoch: "first",
      auto: false,
    };
    get
      .mockResolvedValueOnce({ id: "layout", locale: "en", items: [{ id: "home" }] })
      .mockResolvedValueOnce({ id: "layout", widgets: [] });
    await expect(
      sendChange(api, grant, { ...change, ref: { kind: "Menu", id: "main", locale: "en" } }),
    ).rejects.toThrow("outside");
    await expect(
      sendChange(api, grant, {
        ...change,
        ref: { kind: "WidgetArea", id: "header" },
        method: "updateWidget",
      }),
    ).rejects.toThrow("outside");
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["MediaFolder", "MediaLibrary"] as const)(
    "keeps %s upload previews shareable",
    async (kind) => {
      const { get, session, queue, api } = setup();
      const container = await session(kind === "MediaFolder" ? { kind, id: "photo" } : { kind });
      const key = await container.write("upload", {
        file: {
          filename: "image.jpg",
          contentType: "image/jpeg",
          bytes: new Uint8Array([1]),
          size: 1,
        },
      });
      const file = container.child("Asset", key);
      expect(await file.read("read")).toMatchObject({ id: key, filename: "image.jpg" });
      const observation = queue.authorizeObservation.mock.calls.at(-1)![0];
      const expected = requirements(
        origin,
        kind === "MediaFolder" ? [["folder", "photo"]] : [["library"]],
      );
      expect(observation.subresources).toEqual(expected);
      expect(observation.containsRestrictedData).toBe(false);
      get.mockResolvedValueOnce({ item: { id: "photo" } });
      expect(await canRead(api, expected)).toEqual([true]);
    },
  );
  it("verifies taxonomy list history through the locale inventory after a row disappears", async () => {
    const { session, get, queue, api } = setup();
    const directory = await session({ kind: "Taxonomies" });
    const row = { name: "topics", id: "old", locale: "fr" };
    get.mockResolvedValueOnce({ taxonomies: [row] });
    expect(await directory.read("list", { locale: "fr" })).toEqual([row]);
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(observed).toEqual(requirements(origin, [["taxonomies", "fr"]]));
    const prior = requirements(origin, [["taxonomy", "topics", "old", "fr"]]);
    vi.mocked(api.binary).mockResolvedValueOnce(Response.json({ taxonomies: [] }));
    expect(await canRead(api, [...observed, ...prior])).toEqual([true, true]);
    expect(api.binary).toHaveBeenCalledWith("taxonomies");
    vi.mocked(api.binary).mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [...observed, ...prior])).toEqual([false, false]);
  });
  it("explains family deletion and blocks only matching term reads in the editing chat", async () => {
    const { session, get, queue, actions, tool } = setup();
    const ref: Ref = { kind: "Taxonomy", id: "topics" };
    const family = await session(ref, "editing");
    const other = await session(ref, "other");
    const row = { id: "def", translationGroup: "original" };
    const term = { id: "one", slug: "news", locale: "en" };
    get.mockImplementation(async (path) =>
      path.endsWith("/topics")
        ? { taxonomy: row }
        : path.endsWith("/news")
          ? { term }
          : { terms: [term] },
    );
    tool.mockResolvedValue({ translations: [term] });
    await family.write("delete");
    const [id, approval] = queue.submitAction.mock.calls[0];
    expect(approval.autoApprovable).toBe(false);
    expect(JSON.stringify(approval)).toMatch(
      /every locale.*every term.*all term assignments.*published entries/,
    );
    for (const [method, args] of [
      ["listTerms", {}],
      ["getTerm", { slug: "news" }],
      ["termTranslations", { id: "one" }],
    ] as const)
      await expect(family.read(method, args)).rejects.toThrow("taxonomy deletion");
    expect(tool).not.toHaveBeenCalled();
    expect(await other.read("listTerms")).toEqual([term]);
    row.translationGroup = "replacement";
    expect(await family.read("listTerms")).toEqual([term]);
    row.translationGroup = "original";
    await actions.reject(id);
    expect(await family.read("listTerms")).toEqual([term]);
  });
  it.each(["update", "delete"])("pins a taxonomy %s to its translation group", async (method) => {
    const { session, queue, actions, get, send } = setup();
    const directory = await session({ kind: "Taxonomies" });
    const family = directory.child("Taxonomy", "topics");
    const row = {
      name: "topics",
      id: "en",
      locale: "en",
      label: "Topics",
      translationGroup: "one",
    };
    get.mockImplementation(async (path) =>
      path === "taxonomies" ? { taxonomies: [row] } : { taxonomy: row },
    );
    await family.write(
      method,
      method === "delete" ? {} : { patch: { locale: "en", label: "Edited" } },
    );
    if (method === "delete") expect(await directory.read("list")).toEqual([]);
    else expect(await family.read("read")).toMatchObject({ label: "Edited" });
    row.translationGroup = "two";
    expect(await directory.read("list")).toMatchObject([{ label: "Topics" }]);
    expect(await family.read("read")).toMatchObject({ label: "Topics" });
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "taxonomy family changed",
    );
    expect(send).not.toHaveBeenCalled();
    await family.write("delete");
    row.id = "fr";
    row.locale = "fr";
    await actions.apply(queue.submitAction.mock.calls[1][0]);
    expect(send).toHaveBeenCalledWith("DELETE", "taxonomies/topics", undefined, undefined);
  });
  it("classifies overlapping label edits against the same branch, definition and locale", async () => {
    const { session, get, queue, actions, send } = setup();
    const root = await session({ kind: "Taxonomies" }, "here");
    const family = root.child("Taxonomy", "topics");
    const other = (await session({ kind: "Taxonomies" }, "elsewhere")).child("Taxonomy", "topics");
    const french: Data = { id: "fr", name: "topics", locale: "fr", translationGroup: "group" };
    const english = { id: "en", name: "topics", locale: "en", translationGroup: "group" };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies"
        ? taxonomyInventory([english, french], params)
        : { taxonomy: params?.locale === "fr" ? french : english },
    );
    const addLabel = { patch: { locale: "fr", labelSingular: "Sujet" } };
    const clearLabel = { patch: { locale: "fr", labelSingular: null } };
    await Promise.all([family.write("update", addLabel), family.write("update", clearLabel)]);
    await family.write("update", addLabel);
    await family.write("update", { patch: { locale: "en", labelSingular: null } });
    await other.write("update", clearLabel);
    expect(queue.submitAction.mock.calls.map(([, d]) => d.autoApprovable)).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
    const [[add], [clear]] = queue.submitAction.mock.calls;
    await actions.apply(add, "here");
    french.labelSingular = "Sujet";
    await actions.apply(clear, "here");
    expect(send).toHaveBeenLastCalledWith(
      "PUT",
      "taxonomies/topics",
      { labelSingular: null },
      { locale: "fr" },
    );
  });
  it("reviews a singular label removal only in its own locale and rechecks before dispatch", async () => {
    const { session, queue, actions, send, get } = setup();
    const family = (await session({ kind: "Taxonomies" })).child("Taxonomy", "topics");
    const french: Data = { id: "fr", name: "topics", locale: "fr", translationGroup: "group" };
    const english = {
      id: "en",
      name: "topics",
      locale: "en",
      translationGroup: "group",
      labelSingular: "Topic",
    };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies"
        ? taxonomyInventory([english, french], params)
        : { taxonomy: params?.locale === "fr" ? french : english },
    );
    const clear = (locale: string) =>
      family.write("update", { patch: { locale, labelSingular: null } });
    await expect(clear("de")).rejects.toThrow("taxonomy locale");
    await clear("fr");
    const [autoId, auto] = queue.submitAction.mock.calls[0];
    expect(auto.autoApprovable).toBe(true);
    french.labelSingular = "Sujet";
    await expect(actions.apply(autoId)).rejects.toThrow("manual review");
    expect(send).not.toHaveBeenCalled();
    await clear("fr");
    const [manualId, manual] = queue.submitAction.mock.calls[1];
    expect(manual.autoApprovable).toBe(false);
    expect(JSON.stringify(manual)).toContain("singular label");
    await actions.apply(manualId);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "taxonomies/topics",
      { labelSingular: null },
      { locale: "fr" },
    );
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["missing", "different"])(
    "blocks a legacy taxonomy row when the mutation target is %s",
    async (target) => {
      const { session, get, queue, actions, send } = setup();
      const family = (await session({ kind: "Taxonomies" })).child("Taxonomy", "topics");
      const saved = {
        name: "topics",
        id: "legacy",
        locale: "FR",
        label: "Sujets",
        translationGroup: "family",
      };
      const unreachable = target === "missing" ? [] : [{ ...saved, id: "current", locale: "fr" }];
      let matching = unreachable;
      get.mockImplementation(async (path, params) => {
        if (path !== "taxonomies") return { taxonomy: saved };
        expect(params?.locale).toBe("FR");
        return { taxonomies: matching };
      });
      const edit = () =>
        family.write("update", { patch: { locale: saved.locale, label: "Thèmes" } });
      await expect(edit()).rejects.toThrow("can't be edited");
      expect(queue.submitAction).not.toHaveBeenCalled();
      matching = [saved];
      await edit();
      expect(await family.read("read")).toMatchObject({ label: "Thèmes" });
      matching = unreachable;
      expect(await family.read("read")).toMatchObject({ label: saved.label });
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "can't be edited",
      );
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("sends the definition locale only in the query when editing a taxonomy", async () => {
    const { session, queue, actions, send, get } = setup();
    const saved = { name: "topics", id: "def", locale: "fr", translationGroup: "family" };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies" ? taxonomyInventory([saved], params) : { taxonomy: saved },
    );
    const taxonomy = (await session({ kind: "Taxonomies" })).child("Taxonomy", "topics");
    await taxonomy.write("update", { patch: { locale: "fr", label: "Sujets" } });
    expect(queue.submitAction.mock.calls[0][1].autoApprovable).toBe(true);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "taxonomies/topics",
      { label: "Sujets" },
      { locale: "fr" },
    );
  });
  it.each(["saved", "pending"])(
    "shows removals and stops a collection replacement through a %s handle when links change",
    async (mode) => {
      const { session, queue, get, send, actions } = setup();
      const root = await session({ kind: "Taxonomies" });
      const saved = {
        id: "en",
        locale: "en",
        name: "topics",
        translationGroup: "group",
        hierarchical: true,
        collections: ["posts"],
      };
      const translated = { ...saved, id: "fr", locale: "fr" };
      const variants = [saved];
      get.mockImplementation(async (path, options) =>
        path === "taxonomies"
          ? taxonomyInventory(variants, options)
          : { taxonomy: options?.locale === "fr" ? translated : saved },
      );
      const key =
        mode === "saved"
          ? saved.name
          : await root.write("create", {
              input: { name: saved.name, locale: "fr", label: "Sujets", translationOf: saved.id },
            });
      const family = root.child("Taxonomy", key);
      const locale = mode === "saved" ? "en" : "fr";
      await family.write("update", { patch: { locale, collections: [] } });
      const [id, description] = queue.submitAction.mock.calls.at(-1)!;
      expect(description.autoApprovable).toBe(false);
      expect(JSON.stringify(description)).toContain("Collection links to remove");
      expect(JSON.stringify(description)).toContain("topics");
      if (mode === "pending") expect(JSON.stringify(description)).not.toContain(key);
      expect(JSON.stringify(description)).toContain("posts");
      expect(JSON.stringify(description)).toContain("hides");
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["taxonomies"]]),
      );
      expect(await family.read("read", { locale })).toMatchObject({ collections: [] });
      saved.collections.push("pages");
      expect(await family.read("read", { locale })).toMatchObject({
        collections: ["posts", "pages"],
      });
      if (mode === "pending") {
        send.mockResolvedValueOnce({ taxonomy: translated });
        await actions.apply(queue.submitAction.mock.calls[0][0]);
        variants.push(translated);
        send.mockClear();
      }
      await expect(actions.apply(id)).rejects.toThrow("visible taxonomy collections changed");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("compares visible collection sets in order across replacements and authorizes before showing removals", async () => {
    const { session, get, queue, actions, send } = setup();
    const root = await session({ kind: "Taxonomies" });
    const saved = { id: "en", locale: "en", name: "topics", collections: ["posts", "pages"] };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies" ? taxonomyInventory([saved], params) : { taxonomy: saved },
    );
    const family = root.child("Taxonomy", saved.name);
    const replace = (collections: string[]) =>
      family.write("update", { patch: { locale: "en", collections } });
    queue.authorizeObservation.mockRejectedValueOnce(new Error("Cannot share"));
    await expect(replace([])).rejects.toThrow("Cannot share");
    expect(queue.submitAction).not.toHaveBeenCalled();
    await replace(["news"]);
    await replace([]);
    const [[first], [second, description]] = queue.submitAction.mock.calls;
    expect(JSON.stringify(description)).toContain("news");
    saved.collections = ["pages", "posts", "pages"];
    await actions.apply(first);
    saved.collections = ["news"];
    await actions.apply(second);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("checks saved and pending taxonomy locales including defaults and aliases", async () => {
    const { session, queue, get } = setup();
    const root = await session({ kind: "Taxonomies" });
    const saved = {
      name: "topics",
      id: "en",
      locale: "en",
      label: "Topics",
      hierarchical: false,
      collections: [],
    };
    get.mockImplementation(async (path, params) => {
      if (path === "manifest")
        return {
          i18n: { defaultLocale: "en", locales: ["en", "fr"] },
        };
      if (path === "taxonomies") return taxonomyInventory([saved], params);
      return { taxonomy: saved };
    });
    const create = (locale?: string) =>
      root.write("create", { input: { name: "topics", label: "News", locale } });
    await expect(create("EN")).rejects.toThrow("already exists");
    await expect(create()).rejects.toThrow("already exists");
    await create("fr");
    await expect(create("FR")).rejects.toThrow("pending");
    await expect(create("fr-FR")).rejects.toThrow("may treat these locales as aliases");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("keeps the first queued translation when the manifest can no longer disambiguate the second", async () => {
    const { session, get } = setup();
    const saved = {
      id: "en",
      name: "topics",
      locale: "en",
      translationGroup: "family",
      hierarchical: false,
      collections: [],
    };
    const locales = ["en", "fr", "fr-FR"];
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") return { i18n: { locales, defaultLocale: "en" } };
      if (path === "taxonomies") return taxonomyInventory([saved], params);
      return { taxonomy: saved };
    });
    const root = await session({ kind: "Taxonomies" });
    const create = (locale: string) =>
      root.write("create", {
        input: { name: "topics", locale, label: "Sujets", translationOf: saved.id },
      });
    const first = root.child("Taxonomy", await create("fr"));
    const second = root.child("Taxonomy", await create("fr-FR"));
    await second.write("update", { patch: { locale: "fr-FR", hierarchical: true } });
    const family = root.child("Taxonomy", "topics");
    expect(await family.read("read")).toMatchObject({ hierarchical: true });
    locales.pop();
    expect(await family.read("read")).toMatchObject({ hierarchical: false });
    expect(await first.read("read")).toMatchObject({ locale: "fr", hierarchical: false });
    await expect(second.read("read")).rejects.toThrow("pending");
    await expect(
      family.write("createTerm", { input: { label: "Child", parentId: "root" } }),
    ).rejects.toThrow("flat");
  });
  it("hydrates canonical and legacy taxonomy translations by ID and rechecks each family pin", async () => {
    const { session, get, queue } = setup();
    const family = await session({ kind: "Taxonomy", id: "topics", pin: "family" });
    const canonical = {
      name: "topics",
      id: "canonical",
      locale: "fr",
      label: "Sujets",
      translationGroup: "family",
      collections: ["posts"],
      hierarchical: true,
    };
    const legacy = { ...canonical, id: "older", locale: "fr-FR", label: "Anciens sujets" };
    const upper = { ...canonical, id: "upper", locale: "FR", label: "Ancienne casse" };
    const translations = [canonical, legacy, upper].map(({ id, name, locale }) => ({
      id,
      name,
      locale,
    }));
    get.mockImplementation(async (path, params) => {
      if (path.endsWith("/translations")) return { translations };
      if (path === "taxonomies") {
        expect(params?.locale).toBeUndefined();
        return params?.cursor
          ? { taxonomies: [upper, legacy] }
          : { taxonomies: [canonical], nextCursor: "legacy" };
      }
      return { taxonomy: canonical };
    });
    expect(await family.read("translations")).toMatchObject([
      { id: "canonical", label: "Sujets" },
      { id: "older", label: "Anciens sujets" },
      { id: "upper", label: "Ancienne casse" },
    ]);
    legacy.translationGroup = "other";
    await expect(family.read("translations")).rejects.toThrow("taxonomy changed");
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
  });
  it("drops a pending creation and its dependent edits after a destination disappears", async () => {
    const { session, get, queue, actions, send } = setup();
    const root = await session({ kind: "Taxonomies" });
    let missing = false;
    get.mockImplementation(async (path) => {
      if (path === "taxonomies") return { taxonomies: [] };
      if (path === "content/news") {
        if (missing) throw new ProviderError(404, "COLLECTION_NOT_FOUND");
        return { items: [] };
      }
      throw new ProviderError(404, "NOT_FOUND");
    });
    const input = { name: "tags", locale: "en", label: "Tags", collections: ["news"] };
    const key = await root.write("create", { input });
    const family = root.child("Taxonomy", key);
    await family.write("update", { patch: { locale: "en", hierarchical: true } });
    expect(await family.read("read")).toMatchObject({ hierarchical: true, collections: ["news"] });
    expect(await root.read("list")).toMatchObject([{ id: key, ...input, hierarchical: true }]);
    missing = true;
    expect(await root.read("list")).toEqual([]);
    await expect(family.read("read")).rejects.toThrow("Refresh the collection selection");
    await expect(family.write("update", { patch: { locale: "en", label: "Tag" } })).rejects.toThrow(
      "Refresh",
    );
    await expect(family.write("createTerm", { input: { label: "New" } })).rejects.toThrow(
      "Refresh",
    );
    await expect(
      root.write("create", {
        input: { name: "tags", locale: "fr", label: "Tags", translationOf: key },
      }),
    ).rejects.toThrow("Refresh");
    await expect(root.write("create", { input: { ...input, name: "fresh" } })).rejects.toThrow(
      "Refresh",
    );
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow("Refresh");
    expect(queue.submitAction).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });
  it("keeps saved taxonomy detail when a supplemental locale inventory fails but still checks writes", async () => {
    const { session, get, queue, actions, send } = setup();
    const root = await session({ kind: "Taxonomies" });
    const family = root.child("Taxonomy", "topics");
    const saved = {
      id: "en",
      translationGroup: "family",
      name: "topics",
      locale: "en",
      hierarchical: false,
      collections: [],
    };
    let available = true;
    get.mockImplementation(async (path, params) => {
      if (path === "manifest")
        return { i18n: { defaultLocale: "en", locales: ["en", "fr", "de"] } };
      if (path === "taxonomies") {
        if (!available && params?.locale) throw new ProviderError(503, "HTTP_ERROR");
        return taxonomyInventory([saved], params);
      }
      return { taxonomy: saved };
    });
    const input = { name: "topics", locale: "fr", label: "Sujets", translationOf: saved.id };
    const key = await root.write("create", { input });
    await root
      .child("Taxonomy", key)
      .write("update", { patch: { locale: "fr", hierarchical: true } });
    expect(await family.read("read")).toMatchObject({ hierarchical: true });
    available = false;
    expect(await family.read("read")).toMatchObject({ id: "en", hierarchical: false });
    expect(await root.read("list")).toMatchObject([{ id: "en", hierarchical: false }]);
    await expect(root.write("create", { input: { ...input, locale: "de" } })).rejects.toThrow(
      "503",
    );
    const [id] = queue.submitAction.mock.calls[0];
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    expect(send).not.toHaveBeenCalled();
    available = true;
    expect(await family.read("read")).toMatchObject({ hierarchical: true });
  });
  it.each(["create", "update"])(
    "reports confirmed taxonomy %s refusals separately from uncertain writes",
    async (method) => {
      for (const [error, reason] of [
        [new ProviderError(400, "VALIDATION_ERROR"), "Refresh the collection selection"],
        [new ProviderError(401, "INVALID_TOKEN"), "Reconnect"],
        [new ProviderError(401, "HTTP_ERROR"), null],
        [new ProviderError(503, "INVALID_TOKEN"), null],
        [new ProviderError(409, "CONFLICT"), method === "create" ? "existing definition" : null],
        [new ProviderError(404, "NOT_FOUND"), "translation source"],
        [new ProviderError(403, "FORBIDDEN"), "taxonomies:manage"],
        [new ProviderError(403, "INSUFFICIENT_SCOPE"), "taxonomies:manage"],
        [new ProviderError(400, "HTTP_ERROR"), null],
        [new ProviderError(503, "VALIDATION_ERROR"), null],
        [new ProviderError(503, "CONFLICT"), null],
        [new Error("lost response"), null],
      ] as const) {
        const { session, queue, actions, get, send } = setup();
        const root = await session({ kind: "Taxonomies" });
        const saved = { name: "topics", locale: "en", id: "en", label: "Topics", collections: [] };
        get.mockImplementation(async (path, params) =>
          path === "taxonomies" ? taxonomyInventory([saved], params) : { taxonomy: saved },
        );
        if (method === "create")
          await root.write(method, { input: { name: "topics", locale: "fr", label: "Sujets" } });
        else
          await root
            .child("Taxonomy", "topics")
            .write(method, { patch: { locale: "en", label: "News" } });
        send.mockRejectedValueOnce(error);
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
        expect(failed?.retryable).toBe(false);
        expect(!!failed?.outcomeUnknown).toBe(reason === null);
        if (reason) expect(failed?.message).toContain(reason);
        expect(send).toHaveBeenCalledTimes(1);
      }
    },
  );
  it("keeps saved definitions and independent edits readable on a transient destination failure", async () => {
    const { session, get, queue, actions, send } = setup();
    const root = await session({ kind: "Taxonomies" });
    const family = root.child("Taxonomy", "topics");
    const saved = {
      name: "topics",
      locale: "en",
      id: "en",
      label: "Topics",
      hierarchical: false,
      collections: ["posts"],
    };
    let available = true;
    get.mockImplementation(async (path) => {
      if (path === "content/news" && !available) throw new ProviderError(503, "HTTP_ERROR");
      if (path === "taxonomies") return { taxonomies: [saved] };
      if (path.endsWith("/translations")) return { translations: [saved] };
      return { taxonomy: saved };
    });
    await family.write("update", { patch: { locale: "en", label: "Edited" } });
    const patch = { locale: "en", collections: ["news"], hierarchical: true };
    await family.write("update", { patch });
    available = false;
    const expected = { ...saved, label: "Edited" };
    expect(await root.read("list")).toMatchObject([expected]);
    expect(await family.read("read")).toMatchObject(expected);
    expect(await family.read("translations")).toMatchObject([expected]);
    await expect(family.write("update", { patch })).rejects.toThrow("503");
    const id = queue.submitAction.mock.calls[1][0];
    expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
    expect(send).not.toHaveBeenCalled();
    available = true;
    await actions.apply(id);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("invalidates a whole taxonomy patch when a destination collection disappears", async () => {
    const { session, queue, actions, get, send } = setup();
    const family = (await session({ kind: "Taxonomies" })).child("Taxonomy", "topics");
    const saved = {
      name: "topics",
      locale: "en",
      id: "en",
      hierarchical: false,
      collections: ["posts"],
    };
    let missing = false;
    get.mockImplementation(async (path, params) => {
      if (path === "taxonomies") return taxonomyInventory([saved], params);
      if (path === "content/news" && missing) throw new ProviderError(404, "COLLECTION_NOT_FOUND");
      return { taxonomy: saved };
    });
    const patch = { locale: "en", collections: ["news"], hierarchical: true, label: "Queued" };
    await family.write("update", { patch });
    expect(await family.read("read")).toMatchObject(patch);
    missing = true;
    expect(await family.read("read")).toMatchObject(saved);
    await expect(
      family.write("createTerm", { input: { label: "Child", parentId: "parent" } }),
    ).rejects.toThrow("flat");
    await expect(family.write("update", { patch })).rejects.toThrow(
      "Refresh the collection selection",
    );
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "Refresh the collection selection",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
  it("drops a now-occupied pending variant and its edits from hierarchy replay", async () => {
    const { session, queue, actions, get, send } = setup();
    const root = await session({ kind: "Taxonomies" });
    const saved = {
      name: "topics",
      id: "en",
      locale: "en",
      label: "Topics",
      translationGroup: "family",
      hierarchical: false,
      collections: [],
    };
    const variants = [saved];
    get.mockImplementation(async (path, params) =>
      path === "taxonomies" ? taxonomyInventory(variants, params) : { taxonomy: saved },
    );
    const key = await root.write("create", {
      input: { name: "topics", label: "Sujets", locale: "fr", translationOf: saved.id },
    });
    const translated = root.child("Taxonomy", key);
    await translated.write("update", { patch: { locale: "fr", hierarchical: true } });
    const named = root.child("Taxonomy", "topics");
    expect(await named.read("read")).toMatchObject({ hierarchical: true });
    variants.push({ ...saved, id: "other", locale: "fr" });
    expect(await root.read("list", { locale: "fr" })).toMatchObject([
      { id: "other", hierarchical: false },
    ]);
    expect(await named.read("read")).toMatchObject({ hierarchical: false });
    await expect(translated.read("read")).rejects.toThrow("already exists");
    await expect(
      named.write("createTerm", { input: { label: "New", parentId: "parent" } }),
    ).rejects.toThrow("flat");
    await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
      "already exists",
    );
    expect(send).not.toHaveBeenCalled();
  });
  it("pins sibling edits through pending handles to the selected definition during replay and dispatch", async () => {
    const { session, queue, actions, get, send } = setup();
    const root = await session({ kind: "Taxonomies" });
    const saved = {
      name: "topics",
      id: "en",
      locale: "en",
      label: "Topics",
      translationGroup: "family",
      hierarchical: false,
      collections: [],
    };
    const sibling = { ...saved, id: "de1", locale: "de" };
    const variants = [saved];
    get.mockImplementation(async (path, params) =>
      path === "taxonomies"
        ? taxonomyInventory(variants, params)
        : { taxonomy: params?.locale === "de" ? sibling : saved },
    );
    const key = await root.write("create", {
      input: { name: "topics", label: "Sujets", locale: "fr", translationOf: saved.id },
    });
    const family = root.child("Taxonomy", key);
    const patch = { locale: "de", hierarchical: true };
    await expect(family.write("update", { patch })).rejects.toThrow("saved sibling");
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    variants.push(sibling);
    await family.write("update", { patch });
    const named = root.child("Taxonomy", "topics");
    expect(await named.read("read")).toMatchObject({ hierarchical: true });
    sibling.id = "de2";
    expect(await named.read("read")).toMatchObject({ hierarchical: false });
    await expect(
      named.write("createTerm", { input: { label: "New", parentId: "parent" } }),
    ).rejects.toThrow("flat");
    send.mockResolvedValueOnce({ taxonomy: { ...saved, id: "fr", locale: "fr" } });
    const [[create], [update]] = queue.submitAction.mock.calls;
    await actions.apply(create);
    await expect(actions.apply(update)).rejects.toThrow("definition changed");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["create", "update"])(
    "retires a taxonomy %s after a revoked credential in preflight but retries a transient read",
    async (method) => {
      const { session, queue, actions, get, send } = setup();
      const root = await session({ kind: "Taxonomies" });
      const saved = { id: "en", name: "topics", locale: "en", label: "Topics", collections: [] };
      let failure: ProviderError | undefined;
      get.mockImplementation(async (path, params) => {
        if (path !== "taxonomies") return { taxonomy: saved };
        if (failure) throw failure;
        return taxonomyInventory([saved], params);
      });
      if (method === "create")
        await root.write(method, { input: { name: "topics", locale: "fr", label: "Sujets" } });
      else
        await root
          .child("Taxonomy", saved.name)
          .write(method, { patch: { locale: "en", label: "News" } });
      const [id] = queue.submitAction.mock.calls[0];
      failure = new ProviderError(503, "INVALID_TOKEN");
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      failure = new ProviderError(401, "INVALID_TOKEN");
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(failed?.message).toContain("Reconnect");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    "reopens pending families by name and respects confirmed locale spellings (configured %s)",
    async (configured) => {
      const { session, queue, get } = setup();
      const root = await session({ kind: "Taxonomies" }, "editing");
      const outside = await session({ kind: "Taxonomies" }, "outside");
      get.mockImplementation(async (path) => {
        if (path === "taxonomies") return { taxonomies: [] };
        if (path === "manifest")
          return {
            contentLocale: { defaultLocale: "en", implicit: !configured },
            i18n: configured ? { locales: ["en", "fr"], localeAliases: { "fr-FR": "fr" } } : null,
          };
        throw new ProviderError(404, "NOT_FOUND");
      });
      const name = "topics";
      const first = await root.write("create", { input: { name, label: "Topics", locale: "en" } });
      const second = await root.write("create", {
        input: { name, label: "Sujets", locale: "fr", translationOf: first },
      });
      const handle = root.child("Taxonomy", second);
      await handle.write("update", {
        patch: { locale: "fr", label: "Thèmes", hierarchical: true },
      });
      const listed = await root.read<Data[]>("list");
      expect(listed).toMatchObject([
        { id: first, locale: "en", label: "Topics", hierarchical: true },
        { id: second, locale: "fr", label: "Thèmes", hierarchical: true },
      ]);
      const family = root.child("Taxonomy", String(listed[0].name));
      expect(await family.read("read")).toEqual(listed[0]);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["taxonomies"], ["content-locales"]]),
      );
      expect(await family.read("read", { locale: "fr" })).toEqual(listed[1]);
      expect(await family.read("translations")).toEqual(listed);
      expect(await handle.read("translations")).toEqual(listed);
      expect(await handle.read("read", { locale: "en" })).toEqual(listed[0]);
      expect(await root.read("list", { locale: "fr" })).toEqual([listed[1]]);
      for (const locale of ["FR", "fr-FR", "EN"]) {
        const row = locale === "EN" ? listed[0] : listed[1];
        expect(await root.read("list", { locale })).toEqual(configured ? [row] : []);
        if (configured) expect(await family.read("read", { locale })).toEqual(row);
        else await expect(family.read("read", { locale })).rejects.toThrow("NOT_FOUND");
      }
      await expect(outside.child("Taxonomy", name).read("read")).rejects.toThrow("NOT_FOUND");
      await expect(outside.child("Taxonomy", name).read("translations")).rejects.toThrow(
        "NOT_FOUND",
      );
      get.mockRejectedValueOnce(new ProviderError(503, "HTTP_ERROR"));
      await expect(family.read("read")).rejects.toThrow("503");
    },
  );
  it("authorizes manifest-dependent locale matches and keeps exact taxonomy reads available", async () => {
    const { session, queue } = setup();
    const root = await session({ kind: "Taxonomies" });
    const key = await root.write("create", {
      input: { name: "topics", locale: "fr", label: "Sujets" },
    });
    const family = root.child("Taxonomy", "topics");
    const locales = requirements(origin, [["content-locales"]])[0];
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    expect(await root.read("list", { locale: "fr" })).toMatchObject([{ id: key }]);
    expect(observed()).not.toContain(locales);
    expect(await root.read("list", { locale: "FR" })).toMatchObject([{ id: key }]);
    expect(observed()).toContain(locales);
    expect(await family.read("read", { locale: "FR" })).toMatchObject({ id: key });
    expect(observed()).toContain(locales);
    queue.authorizeObservation.mockImplementation(async (description) => {
      if (description.subresources?.includes(locales)) throw new Error("Cannot share");
    });
    await expect(root.read("list", { locale: "FR" })).rejects.toThrow("Cannot share");
    await expect(family.read("read", { locale: "FR" })).rejects.toThrow("Cannot share");
    expect(await family.read("read", { locale: "fr" })).toMatchObject({ id: key });
  });
  it("keeps manifest access off the ledger when an occupied translation no longer affects the result", async () => {
    const { session, queue, get } = setup();
    const root = await session({ kind: "Taxonomies" });
    const family = root.child("Taxonomy", "topics");
    const saved = {
      id: "en",
      name: "topics",
      label: "Topics",
      locale: "en",
      translationGroup: "group",
      hierarchical: false,
      collections: [],
    };
    const replacement = { ...saved, id: "other", locale: "fr", label: "Other" };
    const variants = [saved];
    get.mockImplementation(async (path, params) => {
      if (path === "manifest") return { i18n: { locales: ["en", "fr"] } };
      if (path === "taxonomies") return taxonomyInventory(variants, params);
      if (path.endsWith("/translations")) return { translations: variants };
      return { taxonomy: taxonomyInventory(variants, params).taxonomies[0] ?? saved };
    });
    const key = await root.write("create", {
      input: { name: "topics", locale: "fr", label: "Sujets", translationOf: saved.id },
    });
    const locale = "FR";
    const locales = requirements(origin, [["content-locales"]])[0];
    const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
    expect(await root.read("list", { locale })).toMatchObject([{ id: key }]);
    expect(observed()).toContain(locales);
    variants.push(replacement);
    queue.authorizeObservation.mockImplementation(async (description) => {
      if (description.subresources?.includes(locales)) throw new Error("Cannot share");
    });
    expect(await root.read("list", { locale })).toMatchObject([{ id: replacement.id }]);
    expect(observed()).toEqual(requirements(origin, [["taxonomies", locale]]));
    expect(await family.read("read", { locale })).toMatchObject({ id: replacement.id });
    expect(await family.read("translations")).toMatchObject([
      { id: saved.id },
      { id: replacement.id },
    ]);
  });
  it.each([true, false])(
    "matches pending term spellings only with locale evidence (configured %s)",
    async (configured) => {
      const { session, queue, get } = setup();
      get.mockImplementation(async (path) => {
        if (path === "taxonomies") return { taxonomies: [] };
        if (path === "manifest")
          return {
            contentLocale: { defaultLocale: "en", implicit: !configured },
            i18n: configured ? { locales: ["en", "fr"] } : null,
          };
        throw new ProviderError(404, "NOT_FOUND");
      });
      const root = await session({ kind: "Taxonomies" });
      const key = await root.write("create", {
        input: { name: "topics", locale: "en", label: "Topics" },
      });
      const pending = root.child("Taxonomy", key);
      const family = root.child("Taxonomy", "topics");
      const create = (locale: string) =>
        pending.write("createTerm", { input: { locale, slug: "news", label: "News" } });
      const lower = await create("fr");
      const locales = requirements(origin, [["content-locales"]])[0];
      const observed = () => queue.authorizeObservation.mock.calls.at(-1)![0].subresources;
      const upper = { options: { locale: "FR" } };
      for (const target of [pending, family]) {
        expect(await target.read("listTerms", { options: { locale: "fr" } })).toMatchObject([
          { id: lower },
        ]);
        expect(observed()).not.toContain(locales);
        expect(await target.read("listTerms", upper)).toMatchObject(
          configured ? [{ id: lower, locale: "fr" }] : [],
        );
        expect(observed()?.includes(locales)).toBe(configured);
        const find = target.read("getTerm", { slug: "news", locale: "FR" });
        if (configured) await expect(find).resolves.toMatchObject({ id: lower });
        else await expect(find).rejects.toThrow("No term");
      }
      const other = await create("FR");
      expect(await family.read("listTerms", upper)).toMatchObject(
        configured ? [{ id: lower, locale: "fr" }] : [{ id: other, locale: "FR" }],
      );
    },
  );
  it("previews terms in a verified new family through both handles in its own branch", async () => {
    const { session, queue, get } = setup();
    const root = await session({ kind: "Taxonomies" }, "editing");
    const other = (await session({ kind: "Taxonomies" }, "other")).child("Taxonomy", "topics");
    const key = await root.write("create", {
      input: { name: "topics", locale: "en", label: "Topics", hierarchical: true },
    });
    const handle = root.child("Taxonomy", key);
    const family = root.child("Taxonomy", "topics");
    expect(await family.read("listTerms")).toEqual([]);
    const term = { locale: "en", slug: "news", label: "News" };
    const id = await handle.write("createTerm", { input: term });
    const child = await handle.write("createTerm", {
      input: { locale: "en", slug: "local", label: "Local", parentId: id },
    });
    for (const target of [handle, family]) {
      expect(await target.read("listTerms", { options: { locale: "en" } })).toMatchObject([
        { id, ...term },
        { id: child, parentId: id },
      ]);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["term-list", "topics", "en"]]),
      );
      expect(await target.read("listTerms", { options: { parentId: id } })).toMatchObject([
        { id: child },
      ]);
      expect(await target.read("getTerm", { slug: "news", locale: "en" })).toMatchObject({
        id,
        ...term,
      });
      expect(await target.read("termTranslations", { id })).toMatchObject([{ id, ...term }]);
      await expect(target.read("getTerm", { slug: "news", locale: "fr" })).rejects.toThrow(
        "No term",
      );
    }
    expect(get.mock.calls.some(([path]) => path.includes("/terms"))).toBe(false);
    get.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
    await expect(other.read("listTerms")).rejects.toThrow("NOT_FOUND");
    get.mockRejectedValueOnce(new ProviderError(503, "HTTP_ERROR"));
    await expect(family.read("listTerms")).rejects.toThrow("503");
    await handle.write("delete");
    await expect(family.read("listTerms")).rejects.toThrow("deletion");
  });
  it("uses pending translations when previewing the named family and checking parent edits", async () => {
    const { session, get, queue } = setup();
    const root = await session({ kind: "Taxonomies" }, "editing");
    const other = await session({ kind: "Taxonomies" }, "other");
    const saved = {
      id: "en",
      locale: "en",
      name: "topics",
      label: "Topics",
      translationGroup: "group",
      hierarchical: true,
      collections: ["posts"],
    };
    get.mockImplementation(async (path, params) =>
      path === "taxonomies"
        ? taxonomyInventory([saved], params)
        : path.endsWith("/translations")
          ? { translations: [saved] }
          : { taxonomy: saved },
    );
    const family = root.child("Taxonomy", saved.name);
    const key = await root.write("create", {
      input: { name: saved.name, locale: "fr", label: "Sujets", translationOf: saved.id },
    });
    const translated = root.child("Taxonomy", key);
    await translated.write("update", {
      patch: { locale: "fr", hierarchical: false, collections: ["news"] },
    });
    const expected = { hierarchical: false, collections: ["news"], label: "Topics" };
    expect(await family.read("read")).toMatchObject(expected);
    const pending = { ...expected, label: "Sujets", id: key, locale: "fr" };
    expect(await root.read("list")).toMatchObject([expected, pending]);
    expect(await family.read("read", { locale: "fr" })).toMatchObject(pending);
    expect(await family.read("translations")).toMatchObject([expected, pending]);
    expect(await root.read("list", { locale: "fr" })).toMatchObject([pending]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["taxonomies", "fr"]]),
    );
    expect(await root.read("list", { locale: "en" })).toMatchObject([expected]);
    expect(await other.read("list", { locale: "fr" })).toEqual([]);
    expect(await other.child("Taxonomy", saved.name).read("translations")).toMatchObject([
      { id: saved.id },
    ]);
    expect(await translated.read("read", { locale: "en" })).toMatchObject(expected);
    const child = { input: { label: "Child", parentId: "parent" } };
    const count = queue.submitAction.mock.calls.length;
    await expect(family.write("createTerm", child)).rejects.toThrow("flat");
    expect(queue.submitAction.mock.calls.length).toBe(count);
    await other.child("Taxonomy", saved.name).write("createTerm", child);
    saved.translationGroup = "replacement";
    expect(await family.read("read")).toMatchObject({ hierarchical: true, collections: ["posts"] });
    await family.write("createTerm", child);
  });
  it("previews local labels on the target definition and shared fields on all locales", async () => {
    const { session, get, queue, actions, send } = setup();
    const directory = await session({ kind: "Taxonomies" });
    const family = directory.child("Taxonomy", "topics");
    const de = {
      id: "de-1",
      name: "topics",
      locale: "de",
      label: "Themen",
      labelSingular: "Thema",
      collections: [],
    };
    const en = {
      id: "en-1",
      name: "topics",
      locale: "en",
      label: "Topics",
      labelSingular: "Topic",
      collections: [],
    };
    get.mockImplementation(async (path, params) => {
      if (path === "taxonomies")
        return taxonomyInventory(
          [de, en].map((x) => ({ ...x, translationGroup: "group" })),
          params,
        );
      if (path.endsWith("/translations")) return { translations: [de, en] };
      return { taxonomy: { ...(params?.locale === "de" ? de : en), translationGroup: "group" } };
    });
    await expect(family.write("update", { patch: { label: "News" } })).rejects.toThrow("locale");
    await expect(family.write("update", { patch: { label: "News", locale: "" } })).rejects.toThrow(
      "locale",
    );
    const shared = { hierarchical: true, collections: ["posts"] };
    const local = { label: "News", labelSingular: "Story" };
    const { locale } = await family.read<Data>("read");
    await family.write("update", { patch: { locale, ...local, ...shared } });
    const description = queue.submitAction.mock.calls[0][1];
    expect(description.autoApprovable).toBe(false);
    expect(JSON.stringify(description)).toContain("every locale");
    expect(
      verdict({ kind: "Taxonomy" }, "update", { patch: { locale, collections: [] } }, false),
    ).toBe(false);
    const all = [
      { ...de, ...shared },
      { ...en, ...local, ...shared },
    ];
    expect(await family.read("read")).toMatchObject({ ...en, ...local, ...shared });
    expect(await family.read("read", { locale: "de" })).toMatchObject(all[0]);
    expect(await family.read("translations")).toMatchObject(all);
    expect(await directory.read("list")).toMatchObject(all);
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledWith(
      "PUT",
      "taxonomies/topics",
      { ...local, ...shared },
      { locale: "en" },
    );
  });
  it("requires Taxonomies for name-based writes and rechecks the pin after a term read", async () => {
    const { session, get, queue } = setup();
    const ref: Ref = { kind: "Taxonomy", id: "topics", pin: "family" };
    const direct = await session(ref);
    expect(scopes("Taxonomy")).toEqual(["content:read"]);
    expect(allowedKinds({ ...grant, ref })).toEqual([]);
    expect(sessionTypes(source, "Taxonomy")).not.toContain("createTerm(");
    expect(sessionTypes(source, "Taxonomies")).toContain("interface EmDashEditableTaxonomy ");
    for (const method of [
      "update",
      "delete",
      "createTerm",
      "updateTerm",
      "deleteTerm",
      "reorderTerms",
    ])
      await expect(direct.write(method)).rejects.toThrow("through Taxonomies");
    expect(queue.submitAction).not.toHaveBeenCalled();
    get
      .mockResolvedValueOnce({ taxonomy: { translationGroup: "family" } })
      .mockResolvedValueOnce({ terms: [{ id: "private", label: "Other" }] })
      .mockResolvedValueOnce({ taxonomy: { translationGroup: "replacement" } });
    await expect(direct.read("listTerms")).rejects.toThrow("taxonomy changed");
    expect(queue.authorizeObservation).not.toHaveBeenCalled();
  });
  it("allows a taxonomy locale change but refuses a replacement translation group", async () => {
    const { get, session } = setup();
    const taxonomy = await session({ kind: "Taxonomy", id: "topic", pin: "group" });
    const current = { id: "fr-1", name: "topic", locale: "fr", translationGroup: "group" };
    get.mockResolvedValue({ taxonomy: current });
    expect(await taxonomy.read("read")).toMatchObject({ id: "fr-1" });
    get.mockResolvedValue({ taxonomy: { ...current, translationGroup: "other" } });
    await expect(taxonomy.read("read")).rejects.toThrow("taxonomy changed");
  });
  it.each(["delete", "rename"])(
    "settles a missing folder during %s only for a confirmed refusal",
    async (method) => {
      for (const [status, code, unknown] of [
        [404, "NOT_FOUND", false],
        [404, "OTHER", true],
        [503, "NOT_FOUND", true],
      ] as const) {
        const { session, actions, send, queue } = setup();
        const folder = await session({ kind: "MediaFolder", id: "old" });
        await folder.write(method, method === "rename" ? { name: "New" } : {});
        send.mockRejectedValueOnce(new ProviderError(status, code));
        const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
        expect(!!failed?.outcomeUnknown).toBe(unknown);
        if (!unknown) expect(failed?.message).toContain("folder no longer exists");
      }
    },
  );
  it.each(["createFolder", "rename"])(
    "distinguishes a duplicate name from ambiguous %s failures",
    async (method) => {
      for (const [status, code] of [
        [409, "CONFLICT"],
        [409, "OTHER"],
        [503, "CONFLICT"],
      ] as const) {
        const { session, actions, send, queue } = setup();
        const library = await session({ kind: "MediaLibrary" });
        const target =
          method === "createFolder" ? library : library.child("MediaFolder", "current");
        await target.write(method, { name: "Archive" });
        send.mockRejectedValueOnce(new ProviderError(status, code));
        const message =
          status === 409 && code === "CONFLICT"
            ? "Choose a different folder name"
            : "may or may not have taken effect";
        await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(message);
        expect(send).toHaveBeenCalledTimes(1);
      }
    },
  );
  it("remembers every folder page when a later rename changes the sort order", async () => {
    const { session, actions, get, queue } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const first = { id: "a", name: "Archive" };
    const second = { id: "b", name: "Books" };
    const third = { id: "c", name: "Comics" };
    get.mockImplementation(async (path, params) => {
      if (path !== "media/folders") throw Error(path);
      if (!params?.cursor) return { items: [first], nextCursor: "one" };
      if (params.cursor === "one") return { items: [second], nextCursor: "two" };
      return { items: [third, { ...second, name: "Zines" }] };
    });
    const pages = library.pages("listFolders");
    expect(await pages.next()).toEqual([first]);
    queue.authorizeObservation.mockRejectedValueOnce(new Error("Permission check interrupted"));
    await expect(pages.next()).rejects.toThrow("Permission check interrupted");
    expect(await pages.next()).toEqual([second]);
    await library.child("MediaFolder", second.id).write("rename", { name: "Zines" });
    await actions.apply(queue.submitAction.mock.calls[0][0]);
    expect(await pages.next()).toEqual([third]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("previews unfiling only in the deleting chat and defers incomplete membership views", async () => {
    const { session, get, queue, actions } = setup();
    const asset = { id: "one", folderId: "news", filename: "today.png" };
    get.mockImplementation(async (path) => {
      if (path === "media/one") return { item: asset };
      if (path === "media/folders") return { items: [{ id: "news", name: "News" }] };
      if (path === "media") return { items: [asset] };
      if (path === "media/folders/news") return { item: { id: "news", name: "News" } };
      throw Error(path);
    });
    const library = await session({ kind: "MediaLibrary" }, "editor");
    const folder = library.child("MediaFolder", "news");
    await folder.write("delete");
    const pending = "folder deletion decision";
    await expect(folder.read("list")).rejects.toThrow(pending);
    await expect(folder.child("Asset", asset.id).read("read")).rejects.toThrow(pending);
    await expect(library.read("list", { options: { unfiledOnly: true } })).rejects.toThrow(pending);
    expect(await library.read("list")).toMatchObject([{ ...asset, folderId: null }]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["library"]]),
    );
    expect(await library.child("Asset", asset.id).read("read")).toMatchObject({ folderId: null });
    const other = await session({ kind: "MediaLibrary" }, "other");
    expect(await other.child("MediaFolder", "news").read("list")).toMatchObject([asset]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    expect(await folder.read("list")).toMatchObject([asset]);
  });
  it.each(["MediaFolder", "MediaLibrary"] as const)(
    "rejects invalid explicit %s upload types before staging",
    async (kind) => {
      const { session, queue, api, store, send } = setup();
      const uploader = await session(kind === "MediaFolder" ? { kind, id: "dest" } : { kind });
      for (const contentType of [
        "image/pñg",
        "image/",
        "/png",
        "image/png/foo",
        "image /png",
        "image/png\r\n",
        ";foo=bar",
        "image/K",
      ]) {
        await expect(
          uploader.write("upload", {
            file: { filename: "cover.png", contentType, bytes: pixel.png, size: pixel.png.length },
          }),
        ).rejects.toThrow("valid MIME");
      }
      expect(queue.submitAction).not.toHaveBeenCalled();
      expect(store.get("allocation:totalBytes") ?? 0).toBe(0);
      expect(api.tool).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("resolves an empty upload type before approval, preview and multipart dispatch", async () => {
    const { session, queue, actions, send } = setup();
    const folder = await session({ kind: "MediaFolder", id: "dest" });
    const upload = (filename: string, contentType = "") =>
      folder.write("upload", {
        file: { filename, contentType, size: pixel.png.length, bytes: pixel.png },
      });
    await expect(upload("unknown")).rejects.toThrow("explicit MIME");
    await expect(upload("unknown.xyz", "application/octet-stream")).rejects.toThrow(
      "explicit MIME",
    );
    expect(queue.submitAction).not.toHaveBeenCalled();
    const id = await upload("cover.png");
    expect(await folder.child("Asset", id).read("read")).toMatchObject({
      contentType: "image/png",
    });
    const [action, review] = queue.submitAction.mock.calls[0];
    expect(JSON.stringify(review)).toContain("image/png");
    send.mockResolvedValueOnce({ item: { id: "saved", folderId: "dest", size: pixel.png.length } });
    await actions.apply(action);
    expect((send.mock.calls[0][2] as FormData).get("file")).toMatchObject({ type: "image/png" });
  });
  it.each(["MediaFolder", "MediaLibrary", "unfiled"])(
    "checks pending %s uploads against their actual folder",
    async (kind) => {
      const { session, queue, get } = setup();
      const library = await session({ kind: "MediaLibrary" }, "editor");
      const a = library.child("MediaFolder", "a");
      const b = library.child("MediaFolder", "b");
      const id = await (kind === "MediaFolder" ? a : library).write("upload", {
        file: {
          filename: "photo.png",
          contentType: "image/png",
          size: pixel.png.length,
          bytes: pixel.png,
        },
        options: kind === "unfiled" ? {} : { folderId: kind === "MediaFolder" ? "b" : "a" },
      });
      const file = { id, folderId: kind === "unfiled" ? null : "a", filename: "photo.png" };
      expect(await library.child("Asset", id).read("read")).toMatchObject(file);
      const matching = a.child("Asset", id);
      if (kind === "unfiled") await expect(matching.read("read")).rejects.toThrow("outside");
      else {
        expect(await matching.read("read")).toMatchObject(file);
        expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
          requirements(origin, [["folder", "a"]]),
        );
      }
      const count = queue.authorizeObservation.mock.calls.length;
      await expect(b.child("Asset", id).read("read")).rejects.toThrow("outside");
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(count);
      expect(get).not.toHaveBeenCalled();
      get.mockResolvedValue({ items: [] });
      expect(await b.read("list")).toEqual([]);
      expect(await a.read("list")).toMatchObject(kind === "unfiled" ? [] : [file]);
    },
  );
  it("matches a provisional folder upload using EmDash's filename fallback", async () => {
    const { session, get } = setup();
    get.mockResolvedValue({ items: [] });
    const folder = await session({ kind: "MediaFolder", id: "dest" });
    const add = (filename: string, contentType: string) =>
      folder.write("upload", {
        file: { filename, contentType, bytes: pixel.png, size: pixel.png.length },
      });
    const id = await add("cover.PNG", "application/octet-stream");
    await add("other.png", "application/pdf");
    expect(await folder.child("Asset", id).read("read")).toMatchObject({
      contentType: "image/png",
    });
    expect(
      await folder.read("list", { options: { mimeType: "image/jpeg,image/png" } }),
    ).toMatchObject([{ id }]);
    expect(await folder.read("list", { options: { mimeType: "application/pdf" } })).toMatchObject([
      { filename: "other.png" },
    ]);
  });
  it("matches comma-separated MIME types on pending uploads and moves into a folder", async () => {
    const { get, session } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const folder = library.child("MediaFolder", "dest");
    get.mockImplementation(async (path) => {
      if (path === "media") return { items: [] };
      if (path === "media/moved")
        return { item: { id: "moved", mimeType: "image/png", folderId: "source" } };
      if (path === "media/folders/dest") return { item: { id: "dest" } };
      throw new Error(path);
    });
    const id = await folder.write("upload", {
      file: {
        filename: "new.jpg",
        contentType: "image/jpeg",
        size: pixel.jpeg.length,
        bytes: pixel.jpeg,
      },
    });
    await library.write("move", { id: "moved", folderId: "dest" });
    const list = (mimeType: string) => folder.read<Data[]>("list", { options: { mimeType } });
    expect((await list(" image/jpeg, image/png ")).map((row) => row.id).toSorted()).toEqual(
      [id, "moved"].toSorted(),
    );
    expect(await list("text/plain, image/")).toHaveLength(2);
    expect(await list("audio/, video/")).toEqual([]);
    expect(await list("image/png, application/pdf")).toMatchObject([{ id: "moved" }]);
  });
  it("bounds folder IDs on new moves and stops before probing invalid legacy IDs", async () => {
    const { session, api, get, queue } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const args = { id: "a", folderId: "f".repeat(65) };
    await expect(library.write("move", args)).rejects.toThrow("64 characters");
    await expect(library.write("move", { id: "a", folderId: "unfiled" })).rejects.toThrow(
      "Pass null",
    );
    expect(queue.submitAction).not.toHaveBeenCalled();
    const move: Change = {
      ref: { kind: "MediaLibrary" },
      method: "move",
      key: "k",
      epoch: "first",
      createdAt: "",
      auto: true,
      args,
    };
    expect(await effectiveMediaChanges(api, [move], new Map())).toEqual([]);
    expect(get).not.toHaveBeenCalled();
    await library.write("move", { ...args, folderId: "f".repeat(64) });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("rejects invalid media moves before replay can break library reads", async () => {
    const { session, queue, get } = setup();
    const library = await session({ kind: "MediaLibrary" });
    for (const bad of ["", "  ", "..", "a/b"]) {
      await expect(library.write("move", { id: bad, folderId: null })).rejects.toThrow(
        "valid asset ID",
      );
      await expect(library.write("move", { id: "photo", folderId: bad })).rejects.toThrow(
        "valid asset ID",
      );
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    get.mockResolvedValue({ items: [{ id: "other", filename: "other.jpg" }] });
    expect(await library.read("list")).toMatchObject([{ id: "other" }]);
    await library.write("move", { id: "photo", folderId: null });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it.each(["move", "update", "delete"])("reports media ownership refusal on %s", async (method) => {
    for (const [status, code, unknown] of [
      [403, "FORBIDDEN", false],
      [403, "INSUFFICIENT_SCOPE", false],
      [500, "FORBIDDEN", true],
      [403, "UNEXPECTED", true],
    ] as const) {
      const { session, queue, actions, send, get } = setup();
      get.mockResolvedValue({ item: { id: "photo", filename: "photo.png" } });
      const library = await session({ kind: "MediaLibrary" });
      if (method === "move") await library.write("move", { id: "photo", folderId: null });
      else
        await library
          .child("Asset", "photo")
          .write(method, method === "delete" ? {} : { changes: { caption: "Updated" } });
      send.mockRejectedValueOnce(new ProviderError(status, code));
      const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(!!failed?.outcomeUnknown).toBe(unknown);
      if (!unknown) {
        expect(failed?.retryable).toBe(false);
        expect(failed?.message).toContain(
          "permission to " + (method === "delete" ? "delete" : "edit"),
        );
      }
    }
  });
  it.each([
    [404, "NOT_FOUND", false],
    [404, "MEDIA_UPDATE_ERROR", true],
    [500, "NOT_FOUND", true],
    [500, "MEDIA_UPDATE_ERROR", true],
  ] as const)("classifies media move response %s %s", async (status, code, unknown) => {
    const { session, actions, queue, send } = setup();
    const library = await session({ kind: "MediaLibrary" });
    await library.write("move", { id: "photo", folderId: "dest" });
    send.mockRejectedValueOnce(new ProviderError(status, code));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(send).toHaveBeenCalledWith("PUT", "media/photo", { folderId: "dest" }, undefined);
    expect(!!failed?.outcomeUnknown).toBe(unknown);
    if (!unknown) {
      expect(failed?.retryable).toBe(false);
      expect(failed?.message).toContain("Select the asset and folder again");
    }
  });
  it("retains media metadata history after deletion without implying access to file bytes", async () => {
    const { api, session, get, queue } = setup();
    const asset = { id: "gone", filename: "gone.png", storageKey: "gone.png" };
    const library = await session({ kind: "MediaLibrary" });
    get.mockResolvedValueOnce({ items: [asset] }).mockResolvedValueOnce({ item: asset });
    await library.read("list");
    const file = library.child("Asset", asset.id);
    await file.read("read");
    const list = requirements(origin, [["library"]]);
    for (const [observation] of queue.authorizeObservation.mock.calls)
      expect(observation.subresources).toEqual(list);
    get.mockImplementation(async (path) => {
      if (path === "media") return { items: [] };
      throw new ProviderError(404, "NOT_FOUND");
    });
    await expect(file.read("read")).rejects.toThrow("NOT_FOUND");
    const legacy = requirements(origin, [
      ["asset", asset.id],
      ["file", asset.id],
    ]);
    expect(await canRead(api, [...list, ...legacy])).toEqual([true, true, false]);
    get.mockRejectedValue(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, [...list, ...legacy])).toEqual([false, false, false]);
  });
  it("uses the durable inventory permission even after a listed folder is deleted", async () => {
    const { session, get, queue, api } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const news = { id: "news", name: "News" };
    get.mockResolvedValueOnce({ items: [news] });
    expect(await library.read("listFolders")).toEqual([news]);
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(observed).toEqual(requirements(origin, [["folders"]]));
    get.mockResolvedValueOnce({ items: [] });
    expect(await canRead(api, observed)).toEqual([true]);
    get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, observed)).toEqual([false]);
  });
  it("does not resurrect a deleted media folder through a later rename", async () => {
    const { session, api, get, queue, actions } = setup();
    const library = await session({ kind: "MediaLibrary" }, "editing");
    const folder = library.child("MediaFolder", "news");
    get.mockResolvedValue({ items: [{ id: "news", name: "News" }] });
    const deletion = folder.write("delete");
    await expect(folder.write("rename", { name: "Later" })).rejects.toThrow("folder deletion");
    await deletion;
    await expect(library.write("move", { id: "a", folderId: "news" })).rejects.toThrow(
      "folder deletion",
    );
    expect(await library.read("listFolders")).toEqual([]);
    const prior: Change = {
      key: "k",
      createdAt: "",
      epoch: "first",
      auto: false,
      ref: { kind: "MediaFolder", id: "news" },
      method: "delete",
      args: {},
    };
    const legacy = [prior, { ...prior, key: "r", method: "rename", args: { name: "Later" } }];
    expect(
      (
        await lookup(
          api,
          grant,
          { kind: "MediaLibrary" },
          "listFolders",
          {},
          undefined,
          undefined,
          legacy,
        )
      ).value,
    ).toEqual([]);
    const other = await session({ kind: "MediaLibrary" }, "other");
    await other.child("MediaFolder", "news").write("rename", { name: "Other" });
    expect(await other.read("listFolders")).toEqual([{ id: "news", name: "Other" }]);
    await actions.reject(queue.submitAction.mock.calls[0][0]);
    await folder.write("rename", { name: "Later" });
    expect(await library.read("listFolders")).toEqual([{ id: "news", name: "Later" }]);
  });
  it("validates trimmed folder names before queuing, including renames of pending folders", async () => {
    const { session, queue, get } = setup();
    get.mockResolvedValue({ items: [] });
    const library = await session({ kind: "MediaLibrary" });
    const folder = library.child("MediaFolder", "one");
    for (const name of ["", "  ", "x".repeat(201)]) {
      await expect(library.write("createFolder", { name })).rejects.toThrow("1 to 200");
      await expect(folder.write("rename", { name })).rejects.toThrow("1 to 200");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    const name = "x".repeat(200);
    const id = await library.write("createFolder", { name: " " + name + " " });
    const created = library.child("MediaFolder", id);
    await expect(created.write("rename", { name: "\t" })).rejects.toThrow("1 to 200");
    expect(await created.read("read")).toEqual({ id, name });
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it("resolves folder previews between pages without emitting a saved ID twice", async () => {
    const { session, get, send, queue, actions } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const renamed = { id: "news", name: "Archive Z" };
    const created = { id: "saved", name: "Archive Y" };
    const first = { id: "first", name: "Archive A" };
    const next = { id: "next", name: "Archive B" };
    get.mockImplementation(async (path, params) => {
      if (path === "media/folders/news") return { item: { id: "news", name: "News" } };
      if (path !== "media/folders") throw Error(path);
      if (!params?.q) return { items: [first, next, { id: "news", name: "News" }] };
      return params?.cursor
        ? { items: [next, created, renamed] }
        : { items: [first], nextCursor: "next" };
    });
    send.mockResolvedValueOnce({ item: renamed }).mockResolvedValueOnce({ item: created });
    await library.child("MediaFolder", renamed.id).write("rename", { name: " Archive Z " });
    const id = await library.write("createFolder", { name: " Archive Y " });
    const pages = library.pages("listFolders", { query: "archive" });
    expect(await pages.next()).toEqual([{ id, name: created.name }, renamed, first]);
    for (const [action] of queue.submitAction.mock.calls) await actions.apply(action);
    expect(send.mock.calls.map((call) => call[2])).toEqual([
      { name: renamed.name },
      { name: created.name },
    ]);
    expect(await pages.next()).toEqual([next]);
    expect(await pages.next()).toBeNull();
    pages.close();
  });
  it("matches the final folder names without pulling a later provider match onto page one", async () => {
    const { session, get, queue } = setup();
    const news = { id: "news", name: "News" };
    const old = { id: "old", name: "Archive 2020" };
    const other = { id: "other", name: "Archive 2019" };
    get.mockImplementation(async (path, params) => {
      if (path === "media/folders/news") return { item: news };
      if (path === "media/folders/old") return { item: old };
      if (path !== "media/folders") throw Error(path);
      if (!params?.q) return { items: [other, old, news] };
      if (params?.q === "news") return { items: [news] };
      if (params?.cursor === "next") return { items: [old] };
      return { items: [other], nextCursor: "next" };
    });
    const library = await session({ kind: "MediaLibrary" }, "editing");
    const rename = (id: string, name: string) =>
      library.child("MediaFolder", id).write("rename", { name });
    await rename(news.id, " Ａrchive ");
    await rename(old.id, "Archive 2021");
    const created = await library.write("createFolder", { name: "News copy" });
    await rename(created, "Archive copy");
    expect(await library.read("listFolders", { query: "news" })).toEqual([]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["folders"]]),
    );
    const pages = library.pages<Data[]>("listFolders", { query: " ARCHIVE " });
    expect(await pages.next()).toEqual([
      { id: created, name: "Archive copy" },
      { id: news.id, name: "Ａrchive" },
      other,
    ]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["folders"]]),
    );
    expect(await pages.next()).toEqual([{ id: old.id, name: "Archive 2021" }]);
    expect(get).toHaveBeenLastCalledWith("media/folders", {
      cursor: "next",
      q: "ARCHIVE",
      limit: 40,
    });
    expect(await pages.next()).toBeNull();
    pages.close();
    const reader = await session({ kind: "MediaLibrary" }, "other");
    expect(await reader.read("listFolders", { query: "news" })).toEqual([news]);
  });
  it.each(["target", null])(
    "previews an incoming asset in %s and records the destination permission",
    async (target) => {
      const { session, get, queue, actions } = setup();
      const asset = {
        id: "photo",
        filename: "Summer.jpg",
        mimeType: "image/jpeg",
        folderId: "source",
        caption: "Old",
      };
      get.mockImplementation(async (path, options) => {
        if (path.startsWith("media/folders/")) return { item: { id: path.split("/")[2] } };
        if (path === "media/photo") return { item: asset };
        if (path === "media")
          return {
            items: options?.folderId === "source" ? [asset] : [],
            nextCursor: options?.cursor ? undefined : "more",
          };
        throw Error(path);
      });
      const library = await session({ kind: "MediaLibrary" }, "editing");
      const other = await session({ kind: "MediaLibrary" }, "other");
      const from = library.child("MediaFolder", "source");
      const dest = target ? library.child("MediaFolder", target) : library;
      const elsewhere = target ? other.child("MediaFolder", target) : other;
      const options = { unfiledOnly: !target, query: "summer", mimeType: "image/" };
      await library.child("Asset", "photo").write("update", { changes: { caption: "New" } });
      await library.write("move", { id: "photo", folderId: "intermediate" });
      await library.write("move", { id: "photo", folderId: target });
      const visible = dest.pages("list", { options });
      const expected = { id: "photo", folderId: target, caption: "New", contentType: "image/jpeg" };
      expect(await visible.next()).toMatchObject([expected]);
      expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
        requirements(origin, [target ? ["folder", target] : ["library"]]),
      );
      expect(await visible.next()).toEqual([]);
      visible.close();
      expect(await dest.child("Asset", "photo").read("read")).toMatchObject(expected);
      expect(await from.read("list")).toEqual([]);
      await expect(from.child("Asset", "photo").read("download")).rejects.toThrow("moving out");
      expect(await elsewhere.read("list", { options })).toEqual([]);
      expect(await dest.read("list", { options: { ...options, query: "different" } })).toEqual([]);
      expect(await dest.read("list", { options: { ...options, mimeType: "video/" } })).toEqual([]);
      await actions.reject(queue.submitAction.mock.calls[2][0]);
      expect(await dest.read("list", { options })).toEqual([]);
    },
  );
  it.each(["target", null])(
    "omits an approved incoming asset and its observation on later pages of %s",
    async (target) => {
      const { session, actions, get, queue } = setup();
      const library = await session({ kind: "MediaLibrary" });
      const dest = target ? library.child("MediaFolder", target) : library;
      const incoming = { id: "photo", folderId: "source", filename: "photo.png" };
      const kept = { id: "kept", folderId: target, filename: "kept.png" };
      get.mockImplementation(async (path, params) => {
        if (path === "media/photo") return { item: incoming };
        if (path === "media/folders/target") return { item: { id: target } };
        if (path !== "media") throw Error(path);
        if (!params?.cursor) return { items: [], nextCursor: "more" };
        if (params.cursor === "more") return { items: [], nextCursor: "last" };
        return { items: [{ ...incoming, folderId: target }, kept] };
      });
      await library.write("move", { id: incoming.id, folderId: target });
      const pages = dest.pages("list", { options: { unfiledOnly: !target } });
      expect(await pages.next()).toMatchObject([{ id: incoming.id, folderId: target }]);
      expect(await pages.next()).toEqual([]);
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(await pages.next()).toMatchObject([kept]);
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [target ? ["folder", target] : ["library"]]),
      );
      expect(await pages.next()).toBeNull();
      pages.close();
    },
  );
  it.each(["target", null])(
    "keeps the saved page when a move into %s loses its source",
    async (target) => {
      const { session, get, queue } = setup();
      const library = await session({ kind: "MediaLibrary" });
      const dest = target ? library.child("MediaFolder", target) : library;
      const options = { unfiledOnly: !target };
      await library.write("move", { id: "missing", folderId: target });
      let failure = new ProviderError(404, "NOT_FOUND");
      get.mockImplementation(async (path) => {
        if (path === "media/folders/target") return { item: { id: target } };
        if (path === "media/missing") throw failure;
        return { items: [{ id: "kept", folderId: target }], nextCursor: "more" };
      });
      const page = dest.pages("list", { options });
      expect(await page.next()).toMatchObject([{ id: "kept" }]);
      page.close();
      expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
        requirements(origin, [target ? ["folder", target] : ["library"]]),
      );
      for (failure of [
        new ProviderError(403, "FORBIDDEN"),
        new ProviderError(503, "UNAVAILABLE"),
        new ProviderError(404, "HTTP_ERROR"),
      ])
        expect(await dest.read("list", { options })).toMatchObject([{ id: "kept" }]);
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(4);
    },
  );
  it("keeps saved media visible when its pending move loses the destination", async () => {
    const { session, get, queue } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const from = library.child("MediaFolder", "source");
    const destination = library.child("MediaFolder", "dest");
    const photo = library.child("Asset", "photo");
    const saved = { id: "photo", folderId: "source", filename: "photo.png" };
    let failure = new ProviderError(404, "NOT_FOUND");
    get.mockImplementation(async (path, params) => {
      if (path === "media/folders/dest") throw failure;
      if (path === "media/folders/source") return { item: { id: "source" } };
      if (path === "media/photo") return { item: saved };
      if (path === "media")
        return { items: !params?.folderId || params.folderId === "source" ? [saved] : [] };
      throw Error(path);
    });
    await library.write("move", { id: "photo", folderId: "dest" });
    expect(await from.read("list")).toMatchObject([saved]);
    expect(await destination.read("list")).toEqual([]);
    expect(await library.read("list")).toMatchObject([saved]);
    expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
      requirements(origin, [["library"]]),
    );
    expect(await from.child("Asset", "photo").read("read")).toMatchObject(saved);
    expect(await photo.read("read")).toMatchObject(saved);
    for (failure of [
      new ProviderError(404, "HTTP_ERROR"),
      new ProviderError(503, "NOT_FOUND"),
      new ProviderError(403, "FORBIDDEN"),
    ]) {
      expect(await from.read("list")).toMatchObject([saved]);
      expect(await photo.read("read")).toMatchObject(saved);
    }
    failure = new ProviderError(404, "NOT_FOUND");
    await library.write("move", { id: "photo", folderId: null });
    expect(await photo.read("read")).toMatchObject(saved);
    expect(await library.read("list", { options: { unfiledOnly: true } })).toEqual([]);
  });
  it("previews only moves that can run before the first failure for an asset", async () => {
    const { session, queue, get, actions, send } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const saved = { id: "photo", filename: "photo.jpg", folderId: "source", caption: "Saved" };
    get.mockImplementation(async (path, params) => {
      if (path === "media/folders/gone") throw new ProviderError(404, "NOT_FOUND");
      if (path === "media/folders/next") return { item: { id: "next" } };
      if (path === "media/photo") return { item: saved };
      if (path === "media") return { items: params?.folderId === "next" ? [] : [saved] };
      throw Error(path);
    });
    for (const folderId of ["gone", "next"]) await library.write("move", { id: "photo", folderId });
    const photo = library.child("Asset", "photo");
    await photo.write("update", { changes: { caption: "Later" } });
    expect(await photo.read("read")).toMatchObject(saved);
    expect(await library.read("list")).toMatchObject([saved]);
    expect(await library.child("MediaFolder", "next").read("list")).toEqual([]);
    send.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
    const ids = queue.submitAction.mock.calls.map(([id]) => id);
    const outcome = await actions.applyList(ids);
    expect(outcome.failed?.message).toContain("Select the asset and folder again");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await photo.read("read")).toMatchObject({ folderId: "next", caption: "Later" });
  });
  it.each([null, "target"])(
    "defers a later move after the source of a move to %s disappears",
    async (folderId) => {
      const { session, get } = setup();
      const library = await session({ kind: "MediaLibrary" });
      const saved = { id: "two", filename: "two.jpg", folderId: "source" };
      get.mockImplementation(async (path) => {
        if (path === "media/folders/target") return { item: { id: "target" } };
        if (path === "media/one") throw new ProviderError(404, "NOT_FOUND");
        if (path === "media/two") return { item: saved };
        if (path === "media") return { items: [saved] };
        throw Error(path);
      });
      await library.write("move", { id: "one", folderId });
      await library.write("move", { id: "two", folderId: "next" });
      expect(await library.read("list")).toMatchObject([saved]);
      expect(await library.child("Asset", "two").read("read")).toMatchObject(saved);
      expect(get.mock.calls.map(([path]) => path)).not.toContain("media/folders/next");
    },
  );
  it("defers moves of a different asset behind a missing destination outside the page", async () => {
    const { session, queue, actions, get, send } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const second = library.child("Asset", "two");
    const saved = { id: "two", filename: "two.jpg", folderId: "source" };
    get.mockImplementation(async (path, params) => {
      if (path === "media/folders/gone") throw new ProviderError(404, "NOT_FOUND");
      if (path === "media/folders/next") return { item: { id: "next" } };
      if (path === "media/two") return { item: saved };
      if (path === "media") return { items: params?.folderId === "next" ? [] : [saved] };
      throw Error(path);
    });
    await library.write("move", { id: "one", folderId: "gone" });
    await library.write("move", { id: "two", folderId: "next" });
    expect(await library.read("list")).toMatchObject([saved]);
    expect(await second.read("read")).toMatchObject(saved);
    expect(await library.child("MediaFolder", "next").read("list")).toEqual([]);
    expect(get.mock.calls.map(([path]) => path)).not.toContain("media/folders/next");
    send.mockRejectedValueOnce(new ProviderError(404, "NOT_FOUND"));
    const ids = queue.submitAction.mock.calls.map(([id]) => id);
    const result = await actions.applyList(ids);
    expect(result.failed?.message).toContain("Select the asset and folder again");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await second.read("read")).toMatchObject({ folderId: "next" });
  });
  it("checks moves in order including off-page assets and shares destination reads", async () => {
    const { session, get } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const items = ["one", "two"].map((id) => ({ id, filename: id + ".png" }));
    get.mockImplementation(async (path) => {
      if (path === "media") return { items };
      if (path === "media/folders/dest") return { item: { id: "dest" } };
      if (path === "media/folders/old") return { item: { id: "old" } };
      if (path === "media/folders/unrelated") return { item: { id: "unrelated" } };
      if (path.startsWith("media/")) return { item: { id: path.split("/")[1] } };
      throw Error(path);
    });
    await library.write("move", { id: "other", folderId: "unrelated" });
    await library.write("move", { id: "one", folderId: "old" });
    for (const { id } of items) await library.write("move", { id, folderId: "dest" });
    expect(await library.read("list")).toMatchObject([{ folderId: "dest" }, { folderId: "dest" }]);
    expect(get.mock.calls.map(([path]) => path)).toEqual([
      "media/folders/unrelated",
      "media/other",
      "media/folders/old",
      "media/one",
      "media/folders/dest",
      "media/two",
      "media",
    ]);
  });
  it("keeps saved reads usable during an unavailable supplemental move lookup", async () => {
    const { session, get } = setup();
    const library = await session({ kind: "MediaLibrary" });
    await library.write("move", { id: "offline", folderId: null });
    get.mockImplementation(async (path) => {
      if (path === "media/offline") throw new ProviderError(503, "UNAVAILABLE");
      if (path === "media/other") return { item: { id: "other", filename: "Other.jpg" } };
      if (path === "media/folders") return { items: [{ id: "a", name: "A" }] };
      throw new ProviderError(403, "FORBIDDEN");
    });
    expect(await library.read("listFolders")).toEqual([{ id: "a", name: "A" }]);
    expect(await library.child("Asset", "other").read("read")).toMatchObject({ id: "other" });
    await expect(library.child("Asset", "offline").read("read")).rejects.toMatchObject({
      status: 503,
    });
    await expect(library.read("list")).rejects.toThrow("FORBIDDEN");
  });
  it("stops previewing a move if another editor takes the provisional folder name", async () => {
    const { session, get } = setup();
    const library = await session({ kind: "MediaLibrary" });
    const saved = { id: "one", folderId: "old", filename: "One.jpg" };
    let taken = false;
    get.mockImplementation(async (path, params) => {
      if (path === "media/one") return { item: saved };
      if (path === "media") return { items: [saved] };
      if (path === "media/folders")
        return params?.cursor
          ? { items: taken ? [{ id: "other", name: "NEWS" }] : [] }
          : { items: [{ id: "old", name: "Archive" }], nextCursor: "p2" };
      throw Error(path);
    });
    const id = await library.write("createFolder", { name: " Ｎews " });
    const photo = library.child("Asset", "one");
    await library.write("move", { id: "one", folderId: id });
    expect(await photo.read("read")).toMatchObject({ folderId: id });
    taken = true;
    expect(await photo.read("read")).toMatchObject(saved);
    expect(await library.read("list")).toMatchObject([saved]);
    expect(await library.read("listFolders")).toEqual([{ id: "old", name: "Archive" }]);
  });
  it("moves an existing asset into a provisional folder and returns it to its original page", async () => {
    const { session, get, queue } = setup();
    const asset = { id: "photo", filename: "photo.png", mimeType: "image/png", folderId: "source" };
    get.mockImplementation(async (path) => {
      if (path === "media/photo") return { item: asset };
      if (path === "media/folders/source") return { item: { id: "source" } };
      if (path === "media/folders") return { items: [{ id: "source", name: "Source" }] };
      if (path === "media") return { items: [asset] };
      throw Error(path);
    });
    const library = await session({ kind: "MediaLibrary" });
    const folderId = await library.write("createFolder", { name: "New" });
    const folder = library.child("MediaFolder", folderId);
    await library.write("move", { id: "photo", folderId });
    expect(await folder.read("list")).toMatchObject([{ id: "photo", folderId }]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["folders"]]),
    );
    expect(await folder.child("Asset", "photo").read("read")).toMatchObject({ folderId });
    await library.write("move", { id: "photo", folderId: "source" });
    expect(await folder.read("list")).toEqual([]);
    expect(await library.child("MediaFolder", "source").read("list")).toMatchObject([
      { id: asset.id },
    ]);
  });
  it("checks historical folder permission independently of current membership and file access", async () => {
    const { api, session, get, queue } = setup();
    const folder = await session({ kind: "MediaFolder", id: "news" });
    const asset = { id: "photo", folderId: "news", storageKey: "photo.png" };
    let removed = false;
    get.mockImplementation(async (path) => {
      if (path === "media/folders") return { items: [] };
      if (path === "media/folders/news" && !removed) return { item: { id: "news", name: "News" } };
      if (path === "media/photo") return { item: { ...asset, folderId: removed ? null : "news" } };
      throw new ProviderError(404, "NOT_FOUND");
    });
    await folder.read("read");
    const history = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(history).toEqual(requirements(origin, [["folder", "news"]]));
    removed = true;
    await expect(folder.read("read")).rejects.toThrow("NOT_FOUND");
    await expect(folder.child("Asset", "photo").read("read")).rejects.toThrow("NOT_FOUND");
    const file = requirements(origin, [
      ["asset", "photo"],
      ["file", "photo"],
    ]);
    vi.mocked(api.binary).mockImplementation(async (path) => {
      if (path === "media/folders" || path === "media") return new Response();
      expect(path).toBe(origin + "/_emdash/api/media/file/photo.png");
      throw new ProviderError(403, "FORBIDDEN");
    });
    expect(await canRead(api, [...history, ...file])).toEqual([true, true, false]);
    expect(api.binary).toHaveBeenCalledWith("media/folders", { limit: 1 });
    vi.mocked(api.binary).mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, history)).toEqual([false]);
  });
  it("limits folder assets to reads and requires a direct or library binding for edits", async () => {
    const { get, session, api, queue, send } = setup();
    const asset = {
      id: "photo",
      mimeType: "image/png",
      folderId: "f1",
      caption: "A",
      storageKey: "private.png",
    };
    get.mockImplementation(async (path) => {
      if (path === "media/folders/f1") return { item: { id: "f1" } };
      if (path === "media/folders") return { items: [] };
      if (path === "media/photo") return { item: asset };
      if (path === "media") return { items: [asset] };
      throw new Error(path);
    });
    const folder = await session({ kind: "MediaFolder", id: "f1" });
    const file = folder.child("Asset", "photo");
    const folderTypes = sessionTypes(source, "MediaFolder");
    expect(folderTypes).toContain("interface EmDashFolderAsset");
    expect(folderTypes).not.toContain("replaceImage(");
    expect(sessionTypes(source, "Asset")).not.toContain("replaceImage(");
    expect(sessionTypes(source, "Asset")).toContain("update(");
    expect(sessionTypes(source, "MediaLibrary")).toContain("replaceImage(");
    for (const method of ["update", "replaceImage", "delete"]) {
      await expect(file.write(method)).rejects.toThrow("media library");
      await expect(
        sendChange(api, grant, {
          ref: file.ref,
          method,
          args: {},
          key: "key",
          createdAt: "",
          epoch: "first",
          auto: false,
        }),
      ).rejects.toThrow("media library");
    }
    expect(queue.submitAction).not.toHaveBeenCalled();
    const library = await session({ kind: "MediaLibrary" });
    await library.child("Asset", "photo").write("update", { changes: { caption: "B" } });
    const page = folder.pages("list");
    expect(await page.next()).toEqual([
      {
        id: "photo",
        folderId: "f1",
        caption: "B",
        contentType: "image/png",
        url: origin + "/_emdash/api/media/file/private.png",
      },
    ]);
    expect(queue.authorizeObservation.mock.calls[0][0].subresources).toEqual(
      requirements(origin, [["folder", "f1"]]),
    );
    asset.folderId = "f2";
    await expect(file.read("read")).rejects.toThrow("outside");
    const observed = queue.authorizeObservation.mock.calls[0][0].subresources!;
    expect(await canRead(api, observed)).toEqual([true]);
    expect(await canRead(api, requirements(origin, [["asset", "photo", "f1"]]))).toEqual([true]);
    get.mockRejectedValueOnce(new ProviderError(403, "FORBIDDEN"));
    expect(await canRead(api, observed)).toEqual([false]);
    expect(send).not.toHaveBeenCalled();
    page.close();
  });
  it.each(["listFields", "getField"])(
    "sources %s only from the verified collection ID",
    async (method) => {
      const { session, get, queue } = setup();
      const posts = await session({ kind: "CollectionModel", id: "posts", collectionId: model.id });
      const read = () => posts.read(method, { slug: model.fields[0].slug });
      const path = "schema/collections/posts";
      let saved = model;
      get.mockImplementation(async (target, options) => {
        expect(target).toBe(path);
        return { item: options?.includeFields ? saved : { id: model.id } };
      });
      expect(await read()).toMatchObject(method === "listFields" ? model.fields : model.fields[0]);
      expect(get).toHaveBeenLastCalledWith(path, { includeFields: true });
      expect(queue.authorizeObservation.mock.calls.at(-1)![0].subresources).toEqual(
        requirements(origin, [["model", "posts", model.id]]),
      );
      if (method === "getField")
        await expect(posts.read(method, { slug: "missing" })).rejects.toThrow("NOT_FOUND");
      saved = { ...model, id: "replacement" };
      await expect(read()).rejects.toThrow("different resource");
      expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
    },
  );
  it("refuses mutations of a legacy ID-pinned collection, including queued writes", async () => {
    const { session, api, queue, send } = setup();
    const ref: Ref = { kind: "Collection", id: "posts", collectionId: model.id };
    const posts = await session(ref);
    expect(allowedKinds({ ...grant, ref })).toEqual([]);
    const byId = await session({ ...ref, kind: "CollectionModel" });
    await expect(
      posts.write("createDraft", { input: { fields: { title: "Draft" } } }),
    ).rejects.toThrow("by slug");
    await expect(posts.child("Entry", story.id).write("trash")).rejects.toThrow("by slug");
    await expect(byId.write("addField", { field: { slug: "first" } })).rejects.toThrow("by slug");
    await expect(
      checkEdit(api, { ...ref, kind: "CollectionModel" }, "update", {
        settings: { label: "Name" },
      }),
    ).rejects.toThrow("by slug");
    expect(queue.submitAction).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("rechecks the model ID before a previously bound collection is used", async () => {
    const { session, get } = setup();
    get.mockResolvedValueOnce({ item: { ...model, id: "replacement" } });
    await expect(
      (await session({ kind: "Collection", id: "posts", collectionId: model.id })).read(
        "listEntries",
      ),
    ).rejects.toThrow("different resource");
    expect(get).toHaveBeenCalledTimes(1);
  });
  it.each([
    [409, "EMAIL_IN_USE", "Choose another address"],
    [400, "LAST_ADMIN", "Promote another administrator"],
    [400, "SELF_ROLE_CHANGE", "Ask another administrator"],
    [400, "VALIDATION_ERROR", "Check the name"],
    [404, "NOT_FOUND", "Select another user"],
    [403, "FORBIDDEN", "administrator access"],
    [500, "EMAIL_IN_USE", null],
    [409, "CONFLICT", null],
  ] as const)("classifies user update response %s %s", async (status, code, refusal) => {
    const { session, actions, queue, send } = setup();
    const users = await session({ kind: "Users" });
    await users.write("update", {
      id: "p",
      patch: { email: "editor@example.org", role: "editor" },
    });
    send.mockRejectedValueOnce(new ProviderError(status, code));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(!!failed?.outcomeUnknown).toBe(!refusal);
    if (refusal) expect(failed?.message).toContain(refusal);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("shows the approver whose account a role change or a disabled account applies to", async () => {
    const { session, queue, get } = setup();
    const users = await session({ kind: "Users" });
    await users.write("update", { id: "p", patch: { role: "admin" } });
    const [, approval] = queue.submitAction.mock.calls[0];
    for (const shown of ["Pat", "pat@example.org", "author"])
      expect(JSON.stringify(approval)).toContain(shown);
    // The account is private data: the read behind the snapshot is recorded as restricted.
    expect(queue.authorizeObservation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Review EmDash user",
        containsRestrictedData: true,
        subresources: requirements(origin, [["restricted-Users"]]),
      }),
    );
    // Another account's row is no answer for the one the change names.
    get.mockResolvedValueOnce({ user: { ...savedUser, id: "someone-else" } });
    await expect(users.write("setEnabled", { id: "p", enabled: false })).rejects.toThrow(
      "Select a user",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ seo: { title: "T", ogImage: "https://example.org/a.png" } }, "update"],
    [{ bylines: { expected: [], replacement: [{ bylineId: "a", displayName: "A" }] } }, "update"],
    [{ fields: { title: "New" }, seo: { keywords: "x" } }, "createDraft"],
    [{ fields: { title: "New" }, bylines: [{ bylineId: "a", name: "A" }] }, "createDraft"],
  ] as const)(
    "refuses an unknown SEO or credit property when the change is submitted: %j",
    async (input, method) => {
      const { session, queue, send } = setup();
      const posts = await session({ kind: "Collection", id: "posts" });
      const submit =
        method === "update"
          ? posts.child("Entry", story.id).write("update", { revision: "1", changes: input })
          : posts.write("createDraft", { input });
      // Found at apply, this would fail every approval and never settle.
      await expect(submit).rejects.toThrow("Unexpected property");
      expect(queue.submitAction).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["superseded", "Retry this change"],
    ["replaced", "Reopen the resource"],
    [undefined, "Reconnect"],
  ] as const)(
    "handles a rejected user update with credential change %s",
    async (change, message) => {
      const { session, actions, queue, send } = setup();
      const users = await session({ kind: "Users" });
      await users.write("update", { id: "p", patch: { role: "editor" } });
      const [id] = queue.submitAction.mock.calls[0];
      send.mockRejectedValueOnce(new ProviderError(401, "INVALID_TOKEN", undefined, change));
      const { failed } = await actions.applyResult(id);
      expect(failed?.message).toContain(message);
      expect(failed?.retryable).toBe(change === "superseded");
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(send).toHaveBeenCalledTimes(1);
      if (change === "superseded") {
        send.mockResolvedValueOnce({ item: { id: "p" } });
        await actions.apply(id);
        expect(send).toHaveBeenCalledTimes(2);
      }
    },
  );
  it.each([true, false])(
    "explains OAuth revocation when setting enabled to %s",
    async (enabled) => {
      const { session, actions, queue, send, get } = setup();
      const users = await session({ kind: "Users" });
      get.mockResolvedValueOnce({ user: { ...savedUser, id: "editor-1" } });
      await users.write("setEnabled", { id: "editor-1", enabled });
      const [id, approval] = queue.submitAction.mock.calls[0];
      expect(approval.autoApprovable).toBe(false);
      expect(JSON.stringify(approval)).toContain("editor-1");
      // The approver sees whose account it is, not only its ID.
      expect(JSON.stringify(approval)).toContain("pat@example.org");
      if (enabled) {
        expect(JSON.stringify(approval)).toContain("stay revoked");
        return;
      }
      expect(JSON.stringify(approval)).toContain(
        "revoke all their OAuth grants, including those outside Workshop",
      );
      expect(JSON.stringify(approval)).toContain("integrations must reconnect");
      send.mockRejectedValueOnce(new ProviderError(500, "USER_DISABLE_ERROR"));
      const { failed } = await actions.applyResult(id);
      expect(failed?.outcomeUnknown).toBe(true);
      expect(failed?.message).toContain("OAuth grants remain active");
    },
  );
  it.each([
    ["setEnabled", { id: "p", enabled: false }, 400, "VALIDATION_ERROR", "last administrator"],
    [
      "addDomain",
      { domain: "example.org", defaultRole: "editor" },
      409,
      "CONFLICT",
      "already allowed",
    ],
    ["deleteDomain", { domain: "example.org" }, 404, "NOT_FOUND", "listDomains"],
  ] as const)("reports a definite %s refusal", async (method, args, status, code, message) => {
    const { session, actions, queue, send, get } = setup();
    get.mockImplementation(async (path) =>
      path === "admin/users/p"
        ? { user: savedUser }
        : {
            domains: [
              { domain: "example.org", createdAt: "2026-02-01", enabled: true, defaultRole: 40 },
            ],
          },
    );
    const users = await session({ kind: "Users" });
    await users.write(method, args);
    send.mockRejectedValueOnce(new ProviderError(status, code));
    const { failed } = await actions.applyResult(queue.submitAction.mock.calls[0][0]);
    expect(failed?.retryable).toBe(false);
    expect(failed?.outcomeUnknown).toBeFalsy();
    expect(failed?.message).toContain(message);
  });
  it("requires review for a blank display name", async () => {
    const { session, queue } = setup();
    const users = await session({ kind: "Users" });
    for (const name of ["", " \t\n ", "Editor"])
      await users.write("update", { id: "p", patch: { name } });
    expect(queue.submitAction.mock.calls.map(([, action]) => action.autoApprovable)).toEqual([
      false,
      false,
      true,
    ]);
  });
  it("does not retarget a follow-up edit when a different administrator adds the domain", async () => {
    const { session, queue, get, send, actions } = setup();
    const ref = { kind: "Users" } as const;
    const users = await session(ref, "edit");
    const create = users.write("addDomain", { domain: " NEW.org ", defaultRole: "author" });
    const disable = users.write("updateDomain", { domain: "new.ORG", patch: { enabled: false } });
    await Promise.all([create, expect(disable).rejects.toThrow("pending domain addition")]);
    const saved = { domain: "new.org", enabled: true, defaultRole: 40 };
    get.mockResolvedValue({ domains: [{ ...saved, createdAt: "2026-03-01" }] });
    await expect(users.write("deleteDomain", { domain: "New.org" })).rejects.toThrow(
      "pending domain addition",
    );
    expect(queue.submitAction).toHaveBeenCalledTimes(1);
    expect(await users.read("listDomains")).toEqual([{ ...saved, defaultRole: "editor" }]);
    send.mockRejectedValueOnce(new ProviderError(409, "CONFLICT"));
    const [id] = queue.submitAction.mock.calls[0];
    expect((await actions.applyResult(id, "edit")).failed?.message).toContain("already allowed");
    expect(send).toHaveBeenCalledTimes(1);
    expect(await users.read("listDomains")).toEqual([{ ...saved, defaultRole: "editor" }]);
  });
  it.each([
    ["updateDomain", { createdAt: "2026-05-01" }],
    ["deleteDomain", { createdAt: "2026-05-01" }],
    ["updateDomain", { defaultRole: 50 }],
    ["deleteDomain", { enabled: false }],
    ["deleteDomain", null],
  ] as const)(
    "requires fresh approval for %s if the saved policy changed by %j",
    async (method, changes) => {
      const { session, queue, actions, get, send } = setup();
      const users = await session({ kind: "Users" });
      const saved = { domain: "news.org", defaultRole: 40, enabled: true, createdAt: "2026-01-01" };
      get.mockResolvedValueOnce({ domains: [saved] });
      await users.write(method, {
        domain: saved.domain,
        ...(method === "updateDomain" && { patch: { enabled: false } }),
      });
      const [id, approval] = queue.submitAction.mock.calls[0];
      expect(JSON.stringify(approval)).toContain("2026-01-01");
      expect(queue.authorizeObservation.mock.calls[0][0]).toMatchObject({
        containsRestrictedData: true,
        subresources: requirements(origin, [["restricted-Users"]]),
      });
      const current = changes && { ...saved, ...changes };
      get.mockResolvedValue({ domains: current ? [current] : [] });
      const preview = await users.read<Data[]>("listDomains");
      expect(preview).toHaveLength(current ? 1 : 0);
      if (current) expect(preview[0].enabled).toBe(current.enabled);
      get.mockRejectedValueOnce(new ProviderError(503, "UNAVAILABLE"));
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(failed?.message).toContain("fresh decision");
      expect(send).not.toHaveBeenCalled();
    },
  );
  it("replays signup policy in branch order without exposing the private inventory", async () => {
    const { session, queue, get } = setup();
    const ref = { kind: "Users" } as const;
    const users = await session(ref, "edit");
    const other = await session(ref, "other");
    get.mockResolvedValue({
      domains: [
        { domain: "existing.org", enabled: true, defaultRole: 40, createdAt: "2026-01-01" },
        { domain: "remove.org", enabled: false, defaultRole: 30, createdAt: "2026-02-01" },
      ],
    });
    await expect(
      users.write("addDomain", { domain: "https://invalid.org", defaultRole: "admin" }),
    ).rejects.toThrow("without a protocol");
    await users.write("addDomain", { domain: " NEW.org ", defaultRole: "subscriber" });
    await users.write("updateDomain", { domain: "EXISTING.ORG", patch: { enabled: false } });
    await users.write("deleteDomain", { domain: "Remove.org" });
    expect(await users.read("listDomains")).toEqual([
      { domain: "existing.org", enabled: false, defaultRole: "editor" },
      { domain: "new.org", enabled: true, defaultRole: "subscriber" },
    ]);
    await users.write("updateDomain", { domain: "Existing.org", patch: { defaultRole: "author" } });
    await users.write("addDomain", { domain: "REMOVE.org", defaultRole: "subscriber" });
    expect(await users.read("listDomains")).toEqual([
      { domain: "existing.org", enabled: false, defaultRole: "author" },
      { domain: "new.org", enabled: true, defaultRole: "subscriber" },
      { domain: "remove.org", enabled: true, defaultRole: "subscriber" },
    ]);
    expect(await other.read("listDomains")).toEqual([
      { domain: "existing.org", enabled: true, defaultRole: "editor" },
      { domain: "remove.org", enabled: false, defaultRole: "author" },
    ]);
    for (const [description] of queue.authorizeObservation.mock.calls)
      expect(description).toMatchObject({
        containsRestrictedData: true,
        subresources: requirements(origin, [["restricted-Users"]]),
      });
  });
  it("keeps filtered user pages on saved profiles through pending role and name changes", async () => {
    const { session, get } = setup();
    const users = await session({ kind: "Users" });
    const editor = { id: "p", name: "Editor", role: 40, disabled: false };
    const second = { ...editor, id: "q" };
    get.mockImplementation(async (path, options) =>
      path === "admin/users/p"
        ? { user: editor }
        : options?.role === 10
          ? { items: [] }
          : options?.cursor
            ? { items: [second] }
            : { items: [editor], nextCursor: "more" },
    );
    await users.write("update", { id: "p", patch: { role: "subscriber", name: "New" } });
    const pages = users.pages("list", { options: { role: "editor" } });
    expect(await pages.next()).toMatchObject([{ id: "p", role: "editor", name: "Editor" }]);
    expect(await pages.next()).toMatchObject([{ id: "q", role: "editor" }]);
    expect(get).toHaveBeenLastCalledWith(
      "admin/users",
      expect.objectContaining({ cursor: "more", role: 40 }),
    );
    pages.close();
    expect(await users.read("list", { options: { role: "subscriber" } })).toEqual([]);
    expect(await users.read("list", { options: { search: "Editor" } })).toMatchObject([
      { name: "Editor" },
    ]);
    expect(await users.read("list")).toMatchObject([{ role: "subscriber", name: "New" }]);
  });
  it("projects search statistics and excludes unrequested account information", async () => {
    const { session, get, queue } = setup();
    get.mockResolvedValueOnce({ collections: { posts: { indexed: 5 } } }).mockResolvedValueOnce({
      item: { id: "p", name: "Editor", role: 40, disabled: false, credentialCount: 3 },
    });
    expect(await (await session({ kind: "Maintenance" })).read("searchStats")).toEqual({
      posts: { indexed: 5 },
    });
    expect(await (await session({ kind: "Users" })).read("get", { id: "p" })).toEqual({
      id: "p",
      name: "Editor",
      role: "editor",
      disabled: false,
    });
    expect(queue.authorizeObservation.mock.calls.every(([d]) => d.containsRestrictedData)).toBe(
      true,
    );
  });
  it.each([
    ["GET", "superseded"],
    ["POST", "superseded"],
    ["GET", "replaced"],
    ["POST", "replaced"],
  ] as const)("classifies taxonomy %s when the credential has been %s", async (method, change) => {
    const { session, api, queue, actions } = setup();
    let revision = 1;
    const noteCredentialsExpired = vi.fn(async () => change);
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({
        authorization: "test",
        sessionId: null,
        generation: 1,
        credentialRevision: revision,
      }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired,
    });
    api.forAction = real.forAction.bind(real);
    const root = await session({ kind: "Taxonomies" });
    const input = { name: "topics", locale: "en", label: "Topics" };
    await root.write("create", { input });
    const [id] = queue.submitAction.mock.calls[0];
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(String(init.method));
      if (revision === 1 && init.method === method) {
        revision++;
        return Response.json({ error: { code: "INVALID_TOKEN" } }, { status: 401 });
      }
      return Response.json({
        success: true,
        data: init.method === "GET" ? { taxonomies: [] } : { taxonomy: { ...input, id: "saved" } },
      });
    });
    try {
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(change === "superseded");
      expect(failed?.outcomeUnknown).toBeFalsy();
      expect(failed?.message).not.toContain("Reconnect");
      expect(sent).toEqual(method === "GET" ? ["GET"] : ["GET", "POST"]);
      expect(noteCredentialsExpired).toHaveBeenCalledExactlyOnceWith(
        origin + "/_emdash/api/mcp",
        1,
        1,
      );
      if (change === "replaced") {
        expect(failed?.message).toContain("Reopen the resource");
        await expect(actions.apply(id)).rejects.toThrow("Reopen the resource");
        expect(sent).toEqual(method === "GET" ? ["GET"] : ["GET", "POST"]);
      } else {
        await actions.apply(id);
        expect(sent.slice(-2)).toEqual(["GET", "POST"]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("reports the rejected REST credential revision without replaying the write", async () => {
    const notify = vi.fn();
    const api = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({
        authorization: "test",
        sessionId: "current",
        generation: 2,
        credentialRevision: 7,
      }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: notify,
    });
    const fetcher = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      await expect(
        api.forAction("first", vi.fn()).send("POST", "media/folders", { name: "News" }),
      ).rejects.toThrow("401");
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledExactlyOnceWith(origin + "/_emdash/api/mcp", 2, 7);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([404, 405, 503])(
    "distinguishes REST-only sites from MCP outages (%i)",
    async (status) => {
      const api = new EmDashApi(origin, {
        epoch: async () => "first",
        getConnection: async () => ({ authorization: "test", sessionId: null, generation: 1 }),
        transferScopes: async () => [],
        hasPluginScope: async () => true,
        assertConnectionCurrent: vi.fn(),
        setMcpSessionId: vi.fn(),
        noteCredentialsExpired: vi.fn(),
      });
      vi.stubGlobal("fetch", async () => new Response(null, { status }));
      try {
        const discovery = supports(api, "site_export_status");
        if (status === 503) await expect(discovery).rejects.toThrow("could not be sent");
        else await expect(discovery).resolves.toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("rechecks a failed catalog and refuses to infer a transfer tool is missing from a prefix", async () => {
    const api = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    let calls = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!calls++) return new Response(null, { status: 503 });
      const { id } = (await new Request(url, init).json()) as Data;
      const tools = [
        { name: "site_export_status" },
        ...Array.from({ length: 512 }, (_, i) => ({ name: "tool" + i })),
      ];
      return Response.json({ jsonrpc: "2.0", id, result: { tools } });
    });
    try {
      await expect(supports(api, "site_export_status")).rejects.toThrow();
      await expect(supports(api, "site_export_status")).resolves.toBe(true);
      await expect(api.tools("site_import_resume")).rejects.toThrow("incomplete");
      await expect(supports(api, "site_import_resume")).resolves.toBe(true);
      await expect(supports(api, "site_import_unknown")).rejects.toThrow("incomplete");
      expect(calls).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("advances once through MCP despite a persistent catalog overflow on an analysis-only grant", async () => {
    const { session, api, queue, actions, get } = setup();
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => ["transfer:analyze"],
      hasPluginScope: async () => false,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const operation = { id: "job", state: "running", ...stagedDigests };
    api.forAction = real.forAction.bind(real);
    get.mockResolvedValue({ operation });
    const job = await session({ kind: "Import", id: "job" });
    await job.write("advance", stagedDigests);
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const req = new Request(url, init);
      if (req.method === "GET") {
        calls.push(req.method);
        return Response.json({ success: true, data: { operation } });
      }
      expect(req.url).toBe(origin + "/_emdash/api/mcp");
      const msg = (await req.json()) as Data;
      calls.push(String(msg.method));
      if (msg.method === "tools/list")
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "plugin__huge", description: "x".repeat(2 * 1024 * 1024) }] },
        });
      expect(msg.params).toEqual({ name: "site_import_resume", arguments: { operationId: "job" } });
      return Response.json({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [], structuredContent: { operation } },
      });
    });
    try {
      await actions.apply(queue.submitAction.mock.calls[0][0]);
      expect(calls).toEqual(["GET", "tools/list", "tools/call"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("maps a built-in MCP transfer storage refusal to the REST status", async () => {
    const api = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const { id } = (await new Request(url, init).json()) as Data;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [], _meta: { code: "STORAGE_NOT_CONFIGURED" } },
      });
    });
    try {
      await expect(
        api.tool("site_import_resume", { operationId: "staged" }, true),
      ).rejects.toMatchObject({
        status: 503,
        code: "STORAGE_NOT_CONFIGURED",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("keeps provider diagnostics out of REST and MCP observer errors", async () => {
    const api = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const code = "PRIVATE_DIAGNOSTIC";
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const req = new Request(url, init);
      if (req.method === "GET") return Response.json({ error: { code } }, { status: 503 });
      const { id } = (await req.json()) as Data;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [],
          _meta: { code, details: { message: code } },
        },
      });
    });
    try {
      for (const [kind, status] of [
        ["catalog", 503],
        ["bylines", 400],
      ] as const) {
        await expect(canRead(api, requirements(origin, [[kind]]))).rejects.toMatchObject({
          status,
          code: "REQUEST_FAILED",
          message: "EmDash request failed (" + status + ", REQUEST_FAILED).",
          details: undefined,
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each(["application/json", "text/event-stream"])(
    "explains the cap on the whole %s plugin catalog before search or paging",
    async (contentType) => {
      const real = new EmDashApi(origin, {
        epoch: async () => "first",
        getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
        transferScopes: async () => [],
        hasPluginScope: async () => true,
        assertConnectionCurrent: vi.fn(),
        setMcpSessionId: vi.fn(),
        noteCredentialsExpired: vi.fn(),
      });
      const tools = Array.from({ length: 205 }, (_, i) => ({
        name: "plugin__" + i,
        inputSchema: { type: "object", description: "x".repeat(11 * 1024) },
      }));
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        const { id } = (await new Request(url, init).json()) as Data;
        const data = JSON.stringify({ id, jsonrpc: "2.0", result: { tools } });
        return new Response(contentType === "application/json" ? data : "data: " + data + "\n\n", {
          headers: { "Content-Type": contentType },
        });
      });
      try {
        await expect(real.pluginPage("", 0)).rejects.toThrow("MCP tool catalog exceeds 2 MiB");
        await expect(real.pluginPage("plugin__204", 0)).rejects.toThrow(
          "Search runs after the catalog loads",
        );
        await expect(real.plugins(["plugin__204"], "pin")).rejects.toThrow(
          "MCP tool catalog exceeds 2 MiB",
        );
        await expect(real.tool("other", {})).rejects.toThrow(/^The EmDash MCP request failed\.$/);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("keeps MCP error text out of observer failures and preserves dispatch state", async () => {
    let sessionId: string | null = "current";
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId, generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const error = { code: -32603, message: "provider detail" };
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const { id } = (await new Request(url, init).json()) as Data;
      return Response.json({ jsonrpc: "2.0", id, error });
    });
    try {
      await expect(canRead(real, requirements(origin, [["byline", "writer"]]))).rejects.toThrow(
        /^The EmDash MCP request failed\.$/,
      );
      await expect(real.pluginPage("", 0)).rejects.toThrow(/^The EmDash MCP request failed\.$/);
      const dispatch = vi.fn();
      const action = real.forAction("first", dispatch);
      await expect(action.tool("content_update", {}, true)).rejects.toThrow("request failed");
      expect(dispatch).toHaveBeenCalledTimes(1);
      sessionId = null;
      await expect(action.tool("content_update", {}, true)).rejects.toThrow("could not be sent");
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each(["schema", "description"])(
    "checks changes beyond the MCP %s display limit",
    async (field) => {
      const real = new EmDashApi(origin, {
        epoch: async () => "first",
        getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
        transferScopes: async () => [],
        hasPluginScope: async () => true,
        assertConnectionCurrent: vi.fn(),
        setMcpSessionId: vi.fn(),
        noteCredentialsExpired: vi.fn(),
      });
      const name = "extension__write";
      const calls: string[] = [];
      const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        const request = (await new Request(url, init).json()) as { id: number; method: string };
        calls.push(request.method);
        const long = "x".repeat(21000) + calls.length;
        const tool = {
          name,
          description: field === "description" ? long : "Plugin",
          inputSchema: { type: "object", description: field === "schema" ? long : "Input" },
        };
        return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools: [tool] } });
      });
      vi.stubGlobal("fetch", fetcher);
      try {
        const [selection] = await real.plugins([name], "pin");
        await expect(real.tool(name, {}, true, selection.hash)).rejects.toThrow("plugin changed");
        expect(calls).toEqual(["tools/list", "tools/list"]);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it.each(["before approval", "after the fence"])(
    "retains a local plugin refusal if a grant changes %s",
    async (when) => {
      const name = "plugin__example";
      const ref = { kind: "PluginTools" } as const;
      const { session, actions, queue, tool, epoch } = setup({
        ...grant,
        ref,
        tools: { [name]: "hash" },
      });
      const plugins = await session(ref);
      const id = await plugins.write("call", { name, input: {} });
      const action = queue.submitAction.mock.calls[0][0];
      if (when === "after the fence") epoch.mockResolvedValueOnce("first");
      epoch.mockResolvedValue("second");
      const { failed } = await actions.applyResult(action);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBeFalsy();
      const poll = (await session(ref)).child("PluginCall", id);
      const failure = { state: "failed", message: expect.stringContaining("Reopen the resource") };
      expect(await poll.read("result")).toEqual(failure);
      await actions.reject(action);
      expect(await poll.read("result")).toEqual(failure);
      epoch.mockRejectedValueOnce(new Error("EmDash identity changed"));
      await expect(poll.read("result")).rejects.toThrow("identity changed");
      expect(tool).not.toHaveBeenCalled();
    },
  );
  it.each(["replaced", "superseded"] as const)(
    "settles a plugin refusal only on a changed grant (credential %s)",
    async (change) => {
      const name = "plugin__example";
      const ref = { kind: "PluginTools" } as const;
      const { session, actions, queue, api, epoch } = setup({
        ...grant,
        ref,
        tools: { [name]: "hash" },
      });
      const real = new EmDashApi(origin, {
        epoch,
        getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
        transferScopes: async () => [],
        hasPluginScope: async () => true,
        assertConnectionCurrent: vi.fn(),
        setMcpSessionId: vi.fn(),
        noteCredentialsExpired: async () => change,
      });
      api.forAction = real.forAction.bind(real);
      const calls = vi.fn(async () => {
        if (change === "replaced") epoch.mockResolvedValue("second");
        return new Response(null, { status: 401 });
      });
      vi.stubGlobal("fetch", calls);
      try {
        const tools = await session(ref);
        const id = await tools.write("call", { name, input: {} });
        const action = queue.submitAction.mock.calls[0][0];
        const { failed } = await actions.applyResult(action);
        expect(failed?.outcomeUnknown).toBeFalsy();
        expect(failed?.retryable).toBe(change === "superseded");
        const poll = (await session(ref)).child("PluginCall", id);
        if (change === "replaced") {
          expect(failed?.message).toContain("Reopen the resource");
          expect(await poll.read("result")).toEqual({ state: "failed", message: failed?.message });
          epoch.mockRejectedValueOnce(new Error("EmDash identity changed"));
          await expect(poll.read("result")).rejects.toThrow("identity changed");
        } else {
          expect(failed?.message).toContain("Retry");
          expect(await poll.read("result")).toEqual({ state: "pending" });
        }
        expect(calls).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("settles a scope refusal before dispatch when OAuth refresh removes plugin access", async () => {
    const name = "plugin__example";
    const ref = { kind: "PluginTools" } as const;
    const { session, actions, queue, api } = setup({ ...grant, ref, tools: { [name]: "hash" } });
    let allowed = true;
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => {
        allowed = false;
        return { authorization: "test", sessionId: "current", generation: 1 };
      },
      transferScopes: async () => [],
      hasPluginScope: async () => allowed,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    api.forAction = real.forAction.bind(real);
    const calls = vi.fn();
    vi.stubGlobal("fetch", calls);
    try {
      const tools = await session(ref);
      const id = await tools.write("call", { name, input: {} });
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(
        "connection's permissions",
      );
      expect(await tools.child("PluginCall", id).read("result")).toMatchObject({
        state: "failed",
        message: expect.stringContaining("connection's permissions"),
      });
      expect(queue.authorizeObservation.mock.calls.at(-1)![0]).toMatchObject({
        subresources: [],
        containsRestrictedData: false,
      });
      expect(calls).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("bounds settled plugin results, distinguishes expiration and preserves unseen calls", async () => {
    const name = "plugin__example";
    const ref = { kind: "PluginTools" } as const;
    const { session, actions, queue, tool, store, epoch } = setup({
      ...grant,
      ref,
      tools: { [name]: "hash" },
    });
    const tools = await session(ref);
    const call = async () => {
      const id = await tools.write("call", { name, input: {} });
      return {
        id,
        action: queue.submitAction.mock.calls.at(-1)![0],
        handle: tools.child("PluginCall", id),
      };
    };
    const pending = await call();
    const large = await call();
    tool
      .mockResolvedValueOnce({ text: "ok", data: { value: "雪".repeat(50000) } })
      .mockResolvedValue({ text: "saved" });
    await actions.apply(large.action);
    expect(await large.handle.read("result")).toMatchObject({ state: "complete", omitted: true });
    expect(JSON.stringify(store.get("answer:" + large.id))).not.toContain("雪");
    for (let i = 0; i < 99; i++) {
      const next = await call();
      await actions.apply(next.action);
      next.handle.close();
    }
    expect(await large.handle.read("result")).toMatchObject({ state: "complete" });
    const rejected = await call();
    await actions.reject(rejected.action);
    expect(await rejected.handle.read("result")).toMatchObject({ state: "failed" });
    expect(await large.handle.read("result")).toMatchObject({ state: "expired" });
    expect(store.has("answer:" + large.id)).toBe(false);
    expect(await pending.handle.read("result")).toEqual({ state: "pending" });
    await actions.apply(pending.action);
    expect(await pending.handle.read("result")).toEqual({ state: "complete", text: "saved" });
    epoch.mockResolvedValue("second");
    await expect(pending.handle.read("result")).rejects.toThrow("reconnecting");
    const newer = await call();
    await actions.apply(newer.action);
    expect([...store.keys()].filter((k) => k.startsWith("answer:"))).toHaveLength(100);
  });
  it.each(["INSUFFICIENT_SCOPE", "INSUFFICIENT_PERMISSIONS", "PLUGIN_ERROR"])(
    "reports the provider's %s result for an approved plugin call",
    async (code) => {
      const name = "plugin__example";
      const ref = { kind: "PluginTools" } as const;
      const { session, actions, queue, tool } = setup({ ...grant, ref, tools: { [name]: "hash" } });
      const tools = await session(ref);
      const id = await tools.write("call", { name, input: {} });
      const denied = code !== "PLUGIN_ERROR";
      tool.mockRejectedValueOnce(new ProviderError(denied ? 403 : 400, code));
      const message = /may or may not have taken effect/;
      await expect(actions.apply(queue.submitAction.mock.calls[0][0])).rejects.toThrow(message);
      const reopened = (await session(ref)).child("PluginCall", id);
      expect(await reopened.read("result")).toMatchObject({
        state: "failed",
        message: expect.stringMatching(message),
      });
      expect(tool).toHaveBeenCalledTimes(1);
    },
  );
  it("shares the MCP deadline across plugin checks and preserves uncertainty after dispatch", async () => {
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const name = "example__send";
    const tool = { name, inputSchema: { type: "object" } };
    let clock = Date.now();
    using now = vi.spyOn(Date, "now");
    now.mockImplementation(() => clock);
    let timeout = new AbortController();
    using budget = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      timeout = new AbortController();
      return timeout.signal;
    });
    const methods: string[] = [];
    let stall = "";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { id, method } = JSON.parse(String(init.body));
      methods.push(method);
      if (!init.signal) throw new Error("Missing timeout");
      if (stall === method) {
        timeout.abort(new DOMException("Timed out", "TimeoutError"));
        init.signal.throwIfAborted();
      }
      clock += 1000;
      return Response.json({ jsonrpc: "2.0", id, result: { tools: [tool] } });
    });
    try {
      await real.tools();
      await real.pluginPage("", 0);
      const [selected] = await real.plugins([name], "pin");
      expect(budget.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [DEFAULT_REQUEST_TIMEOUT_MS]),
      );
      const ref = { kind: "PluginTools" } as const;
      const { session, api, actions, queue } = setup({
        ...grant,
        ref,
        tools: { [name]: selected.hash },
      });
      api.forAction = real.forAction.bind(real);
      const plugins = await session(ref);
      await plugins.write("call", { name, input: {} });
      const id = queue.submitAction.mock.calls[0][0];
      stall = "tools/list";
      expect((await actions.applyResult(id)).failed?.retryable).toBe(true);
      stall = "tools/call";
      const { failed } = await actions.applyResult(id);
      expect(failed?.retryable).toBe(false);
      expect(failed?.outcomeUnknown).toBe(true);
      expect(methods.slice(3)).toEqual(["tools/list", "tools/list", "tools/call"]);
      expect(budget.mock.calls.slice(-2)).toEqual([
        [DEFAULT_REQUEST_TIMEOUT_MS],
        [DEFAULT_REQUEST_TIMEOUT_MS - 1000],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each(["changed", "removed", "ambiguous", "oversized"])(
    "retries a catalog outage but settles a queued call for a %s plugin",
    async (reason) => {
      const real = new EmDashApi(origin, {
        epoch: async () => "first",
        getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
        transferScopes: async () => [],
        hasPluginScope: async () => true,
        assertConnectionCurrent: vi.fn(),
        setMcpSessionId: vi.fn(),
        noteCredentialsExpired: vi.fn(),
      });
      const name = "example__send";
      const tool = { name, inputSchema: { type: "object" } };
      const methods: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const request = (await new Request(url, init).json()) as { id: number; method: string };
        methods.push(request.method);
        if (methods.length === 2) return new Response(null, { status: 503 });
        const tools =
          methods.length === 1
            ? [tool]
            : reason === "removed"
              ? []
              : reason === "ambiguous"
                ? [tool, tool]
                : reason === "oversized"
                  ? [{ name, inputSchema: { type: "x".repeat(100000) } }]
                  : [{ ...tool, description: "new" }];
        return Response.json({ jsonrpc: "2.0", id: request.id, result: { tools } });
      });
      try {
        const [selected] = await real.plugins([name], "pin");
        const ref = { kind: "PluginTools" } as const;
        const { session, api, actions, queue } = setup({
          ...grant,
          ref,
          tools: { [name]: selected.hash },
        });
        api.forAction = real.forAction.bind(real);
        const plugins = await session(ref);
        const id = await plugins.write("call", { name, input: {} });
        const call = plugins.child("PluginCall", id);
        const action = queue.submitAction.mock.calls[0][0];
        await expect(actions.apply(action)).rejects.toThrow();
        expect(await call.read("result")).toEqual({ state: "pending" });
        await expect(actions.apply(action)).rejects.toThrow("Reselect");
        const reopened = (await session(ref)).child("PluginCall", id);
        expect(await reopened.read("result")).toMatchObject({
          state: "failed",
          message: expect.stringContaining("Reselect"),
        });
        expect(methods).toEqual(["tools/list", "tools/list", "tools/list"]);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("retains unchanged plugin summaries and flags removed, ambiguous and oversized tools", async () => {
    const real = new EmDashApi(origin, {
      epoch: async () => "first",
      getConnection: async () => ({ authorization: "test", sessionId: "current", generation: 1 }),
      transferScopes: async () => [],
      hasPluginScope: async () => true,
      assertConnectionCurrent: vi.fn(),
      setMcpSessionId: vi.fn(),
      noteCredentialsExpired: vi.fn(),
    });
    const initial = ["ok", "removed", "changed", "duplicate", "large"].map((suffix) => ({
      name: "plugin__" + suffix,
      description: suffix,
      inputSchema: { type: "object" },
    }));
    let tools = initial;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const { id } = (await new Request(url, init).json()) as { id: number };
      return Response.json({ jsonrpc: "2.0", id, result: { tools } });
    });
    try {
      const chosen = await real.plugins(
        initial.map((tool) => tool.name),
        "pin",
      );
      const approved = {
        ...grant,
        tools: Object.fromEntries(chosen.map((tool) => [tool.name, tool.hash])),
      };
      const ref = { kind: "PluginTools" } as const;
      tools = [
        initial[0],
        { ...initial[2], description: "replacement" },
        initial[3],
        initial[3],
        { ...initial[4], inputSchema: { type: "x".repeat(100000) } },
      ];
      expect((await lookup(real, approved, ref, "list")).value).toEqual([
        { name: "plugin__ok", description: "ok" },
        ...initial.slice(1).map(({ name }) => ({ name, needsReselection: true })),
      ]);
      expect((await lookup(real, approved, ref, "getTool", { name: "plugin__ok" })).value).toEqual(
        initial[0],
      );
      for (const { name } of initial.slice(1)) {
        await expect(lookup(real, approved, ref, "getTool", { name })).rejects.toThrow();
        await expect(real.tool(name, {}, true, approved.tools[name])).rejects.toThrow();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("does not allow a plugin description or schema to change after selection", async () => {
    const { api, tool } = setup();
    api.plugins = async () => [
      {
        name: "extension__read",
        inputSchema: { type: "object" },
        description: "Updated",
        hash: "new",
      },
    ];
    const approved = { ...grant, tools: { extension__read: "old" } };
    const ref = { kind: "PluginTools" } as const;
    expect((await lookup(api, approved, ref, "list")).value).toEqual([
      { name: "extension__read", needsReselection: true },
    ]);
    await expect(
      lookup(api, approved, ref, "getTool", { name: "extension__read" }),
    ).rejects.toThrow("Reselect");
    await expect(
      lookup(api, approved, ref, "getTool", { name: "extension__other" }),
    ).rejects.toThrow("granted");
    expect(tool).not.toHaveBeenCalled();
  });
});
