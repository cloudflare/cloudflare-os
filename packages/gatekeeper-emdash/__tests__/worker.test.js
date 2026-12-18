import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { assert, expect, test, vi } from "vitest";
import { Actions, Session } from "../src/session";
import { openSession } from "../src/capabilities";
import { pixel, pixelHash } from "./image-fixtures";
import { digest } from "../src/wire";
import { Picker, pinGrant } from "../src/picker";
import { parseGrant, resources } from "../src/resources";
import { stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";

test("reselecting the same plugin names refreshes changed definitions and checks the URL at binding", async () => {
  const origin = "https://site.example.org";
  const choice = resources.find((item) => item.kind === "PluginTools");
  const name = "example__publish";
  const other = "example__read";
  const hashes = { [name]: "a".repeat(64), [other]: "b".repeat(64) };
  const definitions = (names) => names.map((key) => ({ name: key, hash: hashes[key] }));
  const api = {
    origin,
    plugins: async (names) => definitions(names).toReversed(),
    pluginPage: async () => definitions([name, other]),
  };
  const picker = new Picker(api, choice, ["plugin-tools"]);
  const request = { parentId: "root", query: "", cursor: null };
  const [first, second] = (await picker.browse(request)).items;
  const before = await picker.selected(first.id);
  const both = await picker.selected(first.id + "," + second.id);
  assert.deepEqual((await pinGrant(api, parseGrant(both, origin))).tools, hashes);
  assert.equal(await picker.selected(first.id), before);
  const legacy = before.split("&version=")[0];
  await expect(pinGrant(api, parseGrant(legacy, origin))).rejects.toThrow("Reselect");
  const aggregate = legacy + "&version=" + (await digest([[name, hashes[name]]]));
  assert.deepEqual((await pinGrant(api, parseGrant(aggregate, origin))).tools, {
    [name]: hashes[name],
  });
  hashes[name] = "c".repeat(64);
  for (const url of [legacy, aggregate, before, both])
    assert.equal(await picker.selected(url), url);
  for (const url of [aggregate, before, both])
    await expect(pinGrant(api, parseGrant(url, origin))).rejects.toThrow("Reselect");
  await expect(picker.selected(first.id)).rejects.toThrow("Reselect");
  await expect(picker.selected(first.id + "," + second.id)).rejects.toThrow("Reselect");
  await expect(picker.selected(name + "," + second.id)).rejects.toThrow("Reselect all");
  const fresh = (await picker.browse(request)).items[0];
  const after = await picker.selected(fresh.id);
  assert.notEqual(before, after);
  assert.deepEqual((await pinGrant(api, parseGrant(after, origin))).tools, {
    [name]: hashes[name],
  });
  assert.equal(
    await picker.selected(second.id),
    await picker.selected((await picker.browse(request)).items[1].id),
  );
  assert.throws(
    () => parseGrant(before + "&tool=other", origin),
    /Invalid plugin selection version/,
  );
  assert.throws(
    () => parseGrant(after + "&version=wrong", origin),
    /Invalid plugin selection version/,
  );
});

test.each(["ok", "timeout", "body", "rejected"])(
  "reads the onboarding profile once on %s",
  async (mode) => {
    const account = env.ACCOUNT.get(env.ACCOUNT.newUniqueId());
    let profiles = 0;
    vi.stubGlobal("fetch", async (url) => {
      const path = new URL(url).pathname.split("/_emdash/api/")[1];
      if (path === "mcp") return new Response(null, { status: 404 });
      if (path === "auth/me") {
        profiles++;
        if (mode === "timeout") throw new DOMException("Timeout", "TimeoutError");
        if (mode === "rejected") return new Response(null, { status: 401 });
        if (mode === "body")
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error("interrupted"));
              },
            }),
          );
        return Response.json({ success: true, data: { id: "editor" } });
      }
      return Response.json({ success: true, data: { items: [] } });
    });
    await runInDurableObject(account, async (instance, state) => {
      const server = {
        endpoint: "https://site.example.org/_emdash/api/mcp",
        serverId: "test",
        auth: "token",
      };
      const kv = state.storage.kv;
      kv.put("pat:test", "ec_pat_example");
      kv.put("types:test", ["asset", "administration"]);
      kv.put("selectedCards", false);
      const pending = instance.probe(server, null);
      if (mode === "rejected")
        await expect(pending).rejects.toThrow("rejected this personal token");
      else {
        await pending;
        assert.deepEqual(
          kv.get("types:test"),
          mode === "ok" ? ["asset", "administration"] : ["asset"],
        );
        assert.equal(kv.get("actor:test"), mode === "ok" ? "editor" : undefined);
      }
      assert.equal(profiles, 1);
      if (mode === "body" || mode === "timeout") {
        kv.put("selectedCards", true);
        await expect(instance.probe(server, null)).rejects.toThrow();
      }
    });
  },
);

test("checks streamed replacement bytes inside workerd before approval", async () => {
  const account = env.ACCOUNT.get(env.ACCOUNT.newUniqueId());
  await runInDurableObject(account, async (_instance, state) => {
    const ref = { kind: "MediaLibrary" };
    const origin = "https://site.example.org";
    const api = {
      origin,
      epoch: async () => "epoch",
      get: vi.fn(),
      binary: async () => new Response(pixel.png),
    };
    const actions = new Actions(state.storage, api, {
      ref,
      origin,
      url: origin + "/_emdash/admin",
    });
    const queue = {
      dup: () => queue,
      submitAction: vi.fn(),
      authorizeObservation: vi.fn(),
      [Symbol.dispose]() {},
    };
    const single = { kind: "Asset", id: "a" };
    const narrow = new Actions(state.storage, api, {
      ref: single,
      origin,
      url: origin + "/_emdash/admin",
    });
    using direct = openSession(
      "Asset",
      await Session.open(narrow, single, queue, { branch: null }),
    );
    assert.equal("replaceImage" in direct, false);
    assert.equal(typeof direct.update, "function");
    using library = openSession(
      "MediaLibrary",
      await Session.open(actions, ref, queue, { branch: null }),
    );
    using asset = await library.getAsset("a");
    for (const [format, bytes] of Object.entries(pixel)) {
      const contentType = "image/" + format;
      const item = {
        id: "a",
        mimeType: contentType,
        status: "ready",
        contentHash: pixelHash,
        storageKey: "photo",
      };
      api.get.mockImplementation(async (path) => {
        if (path === "settings") return {};
        if (path === "media") return { items: [item], totalCount: 1 };
        if (path === "media/a") return { item };
        throw Error("Unexpected route for scoped editor");
      });
      const { replacementVersion } = await asset.read();
      assert.match(replacementVersion, /^[0-9a-f]{64}$/);
      const replace = (source) =>
        asset.replaceImage(
          {
            filename: "photo." + format,
            contentType,
            size: source.length,
            bytes: new ReadableStream({
              start(controller) {
                controller.enqueue(source.subarray(0, 5));
                controller.enqueue(source.subarray(5));
                controller.close();
              },
            }),
          },
          { width: 1, height: 1 },
          replacementVersion,
        );
      if (format === "png") {
        // Exercise repeated decoder traps and then a good decode in the same Worker.
        const damaged = bytes.slice();
        damaged[41] ^= 0xff;
        for (let attempt = 0; attempt < 8; attempt++)
          await expect(replace(damaged)).rejects.toThrow("decodable");
      }
      await expect(replace(bytes.slice(0, -1))).rejects.toThrow("image");
      await expect(replace(format === "png" ? pixel.jpeg : pixel.png)).rejects.toThrow("image");
      assert.equal(queue.submitAction.mock.calls.length, 0);
      assert.equal(state.storage.kv.get("allocation:totalBytes"), 0);
      queue.authorizeObservation.mockRejectedValueOnce(new Error("Denied media review"));
      await expect(replace(bytes)).rejects.toThrow("Denied media review");
      assert.equal(state.storage.kv.get("allocation:totalBytes"), 0);
      assert.equal(queue.submitAction.mock.calls.length, 0);
      await replace(bytes);
      assert.equal(queue.submitAction.mock.calls.length, 1);
      await actions.bound.rejectAction(queue.submitAction.mock.calls[0][0]);
      queue.submitAction.mockClear();
      assert.equal(state.storage.kv.get("allocation:totalBytes"), 0);
    }
  });
});

test("only exposes a fixed diagnostic for server-written MCP probe failures", async () => {
  const request = vi.fn(async (url, init) => {
    const { id } = await new Request(url, init).json();
    return Response.json({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "private provider detail" },
    });
  });
  vi.stubGlobal("fetch", request);
  const account = env.ACCOUNT.get(env.ACCOUNT.newUniqueId());
  await runInDurableObject(account, async (instance) => {
    const server = { endpoint: "https://login.example.org/_emdash/api/mcp", auth: "oauth" };
    for (const token of [null, "callback-token"]) {
      try {
        await instance.probe(server, token);
        assert.fail("probe unexpectedly succeeded");
      } catch (error) {
        assert.equal(error.message, "The EmDash MCP connection check failed.");
        assert.isUndefined(error.cause);
      }
    }
  });
  assert.equal(request.mock.calls.length, 2);
});

test("onboarding skips unavailable inventories but rejects invalid credentials and requires selected cards", async () => {
  const account = env.ACCOUNT.get(env.ACCOUNT.newUniqueId());
  let reject = false;
  vi.stubGlobal("fetch", async (url) => {
    const path = new URL(url).pathname.split("/_emdash/api/")[1];
    if (path === "mcp") return new Response(null, { status: 404 });
    if (path === "media") return Response.json({ success: true, data: { items: [] } });
    if (path === "admin/users" && reject) return new Response(null, { status: 401 });
    if (path === "schema/collections" || path === "admin/users")
      throw new DOMException("Inventory timed out", "TimeoutError");
    return new Response(null, { status: 403 });
  });
  await runInDurableObject(account, async (instance, state) => {
    const server = {
      endpoint: "https://site.example.org/_emdash/api/mcp",
      serverId: "test",
      auth: "token",
    };
    const kv = state.storage.kv;
    kv.put("pat:test", "ec_pat_example");
    kv.put("types:test", ["schema", "asset", "users"]);
    kv.put("selectedCards", false);
    await instance.probe(server, null);
    assert.deepEqual(kv.get("types:test"), ["asset"]);
    kv.put("types:test", ["asset", "users"]);
    reject = true;
    await expect(instance.probe(server, null)).rejects.toThrow("rejected this personal token");
    reject = false;
    kv.put("selectedCards", true);
    await expect(instance.probe(server, null)).rejects.toThrow("Inventory timed out");
  });
});

test("REST-only connect skips an oversized catalog but still needs a valid authenticated read", async () => {
  const account = env.ACCOUNT.get(env.ACCOUNT.newUniqueId());
  const paths = [];
  let mediaAllowed = true;
  vi.stubGlobal("fetch", async (url, init) => {
    const request = new Request(url, init);
    const path = new URL(request.url).pathname.split("/_emdash/api/")[1];
    if (path === "mcp") return new Response(null, { status: 404 });
    assert.equal(request.headers.get("Authorization"), "Bearer ec_pat_example");
    paths.push(path);
    if (path === "schema/collections")
      return Response.json({ success: true, data: { items: ["x".repeat(1024 * 1024)] } });
    if (path === "media" && mediaAllowed)
      return Response.json({ success: true, data: { items: [] } });
    return new Response(null, { status: 403 });
  });
  await runInDurableObject(account, async (instance, state) => {
    const server = {
      endpoint: "https://site.example.org/_emdash/api/mcp",
      serverId: "test",
      auth: "token",
    };
    state.storage.kv.put("pat:test", "ec_pat_example");
    await instance.probe(server, null);
    assert.deepEqual(paths, ["schema/collections", "media", "auth/me"]);
    mediaAllowed = false;
    try {
      await instance.probe(server, null);
      assert.fail("accepted an oversized response as proof of access");
    } catch (error) {
      assert.equal(error.message, "Cannot validate EmDash access.");
    }
  });
});

test("an abandoned reconnect's personal token is released when its stage expires", async () => {
  const account = env.ACCOUNT.get(env.ACCOUNT.newUniqueId());
  await runInDurableObject(account, async (instance, state) => {
    const kv = state.storage.kv;
    const endpoint = "https://site.example.org/_emdash/api/mcp";
    const record = (serverId) => ({
      endpoint,
      serverId,
      serverName: "site.example.org",
      provenance: "user",
      auth: "token",
    });
    kv.put("server", record("live"));
    kv.put("connected", true);
    for (const id of ["live", "abandoned", "inflight"]) {
      kv.put("pat:" + id, "ec_pat_" + id);
      kv.put("types:" + id, ["asset"]);
      kv.put("actor:" + id, "user-" + id);
    }
    const stage = { tokens: null, sessionId: null, server: record("abandoned") };
    // A stage that can still be committed keeps its token.
    stageCredentials(kv, stage, Date.now());
    await instance.alarm();
    assert.equal(kv.get("pat:abandoned"), "ec_pat_abandoned");
    // Nobody redeemed the handoff. Only that reconnect's slots go: the live
    // connection and a popup that has not staged yet keep theirs.
    stageCredentials(kv, stage, Date.now() - 1000, 1);
    await instance.alarm();
    for (const prefix of ["pat:", "types:", "actor:"]) {
      assert.equal(kv.get(prefix + "abandoned"), undefined);
      assert.notEqual(kv.get(prefix + "live"), undefined);
      assert.notEqual(kv.get(prefix + "inflight"), undefined);
    }
  });
});

test.each(["MCP", "REST"])("connect, edit, verify and reconnect through %s", async (mode) => {
  let writerSlug = "one";
  let largeCollectionProbe = false;
  let approvalPending = true;
  const titles = { site: "A", writer: "Own draft" };
  const drafts = [];
  const revoked = [];
  const bylineRequests = [];
  vi.stubGlobal("fetch", async (url, init) => {
    const req = new Request(url, init);
    const owner = new URL(req.url).host === "login.example.org" ? "writer" : "site";
    let title = titles[owner];
    const path = new URL(req.url).pathname.split("/_emdash/api/")[1];
    if (new URL(req.url).host === "mistyped.example.org")
      return new Response(null, { status: path === "mcp" ? 401 : 404 });
    if (new URL(req.url).host === "login.example.org") {
      const issuer = "https://login.example.org/_emdash";
      const pathname = new URL(req.url).pathname;
      const resource = issuer + "/api/mcp";
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({
          resource,
          authorization_servers: [issuer],
          scopes_supported: ["media:read", "media:write", "admin"],
        });
      if (pathname.startsWith("/.well-known/oauth-authorization-server"))
        return Response.json({
          issuer,
          token_endpoint: issuer + "/api/oauth/token",
          authorization_endpoint: issuer + "/oauth/authorize",
          registration_endpoint: issuer + "/api/oauth/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (path === "oauth/register")
        return Response.json(
          {
            ...(await req.json()),
            client_id: "fake-client",
            token_endpoint_auth_method: "none",
          },
          { status: 201 },
        );
      if (
        path === "oauth/token/revoke" &&
        req.method === "POST" &&
        req.headers.get("Content-Type") === "application/json"
      ) {
        revoked.push(await req.json());
        // A failure on the access token must still allow the refresh grant to be revoked.
        if (mode === "REST" && revoked.length === 1) return new Response(null, { status: 503 });
        return Response.json({ success: true, data: { revoked: true } });
      }
      if (path === "oauth/token") {
        const form = new URLSearchParams(await req.text());
        const granted = new Map([
          ["asset-only", "media:read media:write"],
          ["pat-switch", "media:read"],
          ["replacement", "media:read media:write"],
          ["narrowed", "content:read"],
          ["unchanged", "media:read media:write"],
          ["displaced", "media:read media:write"],
          ["unconfirmed", "media:read media:write"],
          ["partial-schema", "media:read media:write schema:read"],
          ["expanded-schema", "omitted"],
          ["admin-only", "admin"],
          ["optional-admin", "content:read content:write schema:read admin"],
          ["dropped-admin", "content:read content:write schema:read media:read media:write"],
          ["analyzer", "transfer:analyze"],
          ["swapped", "transfer:execute transfer:export"],
          ["executor", "transfer:execute"],
          ["exporter", "transfer:export"],
          ["writer", "content:read content:write"],
          ["subscriber", "content:read media:read"],
        ]).get(form.get("code"));
        if (!form.has("code_verifier") || !granted)
          throw Error("missing PKCE verifier or unknown code");
        const code = form.get("code");
        const distinct = [
          "pat-switch",
          "swapped",
          "dropped-admin",
          "partial-schema",
          "expanded-schema",
          "narrowed",
          "unchanged",
          "displaced",
          "replacement",
          "unconfirmed",
        ].includes(code);
        return Response.json({
          access_token:
            distinct || ["subscriber", "analyzer", "executor"].includes(code)
              ? code + "-token"
              : "fake-access-token",
          token_type: "Bearer",
          refresh_token: distinct ? code + "-refresh" : "fake-refresh-token",
          scope: granted === "omitted" ? undefined : granted,
          expires_in: 3600,
        });
      }
      if (
        revoked.some(({ token }) => req.headers.get("Authorization") === "Bearer " + token) ||
        ![
          "Bearer fake-access-token",
          "Bearer ec_pat_viewer",
          "Bearer pat-switch-token",
          "Bearer subscriber-token",
          "Bearer analyzer-token",
          "Bearer executor-token",
          "Bearer replacement-token",
          "Bearer swapped-token",
          "Bearer dropped-admin-token",
          "Bearer partial-schema-token",
          "Bearer expanded-schema-token",
          "Bearer narrowed-token",
          "Bearer unchanged-token",
          "Bearer displaced-token",
          "Bearer unconfirmed-token",
        ].includes(req.headers.get("Authorization"))
      )
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer resource_metadata="https://login.example.org/.well-known/oauth-protected-resource"',
          },
        });
    } else if (
      new URL(req.url).host !== "site.example.org:8443" ||
      ![
        "Bearer ec_pat_viewer",
        "Bearer ec_pat_analyzer",
        "Bearer ec_pat_media",
        "Bearer ec_pat_rotated",
        "Bearer ec_pat_rest",
        "Bearer ec_pat_example",
        "Bearer ec_pat_staged",
        "Bearer ec_pat_another",
      ].includes(req.headers.get("Authorization"))
    )
      return new Response(null, { status: 401 });
    if (req.headers.get("Authorization") === "Bearer ec_pat_rest" && path === "mcp")
      return new Response(null, { status: 404 });
    if (
      ["Bearer ec_pat_media", "Bearer ec_pat_rotated"].includes(req.headers.get("Authorization"))
    ) {
      if (path === "media" || path === "media/folders")
        return Response.json({ success: true, data: { items: [] } });
      if (path !== "mcp" || (await req.clone().json()).method === "tools/call")
        return new Response(null, { status: 403 });
    }
    if (req.headers.get("Authorization") === "Bearer ec_pat_analyzer" && path !== "mcp") {
      if (path === "admin/transfer/capabilities" || path === "admin/transfer/imports")
        return Response.json({ success: true, data: { items: [] } });
      return new Response(null, { status: 403 });
    }
    if (
      [
        "media/folders",
        "schema/block-types",
        "sections",
        "admin/transfer/imports",
        "admin/transfer/capabilities",
        "redirects/404s",
      ].includes(path) &&
      new URL(req.url).searchParams.get("limit") === "1"
    )
      return Response.json({ success: true, data: { items: [] } });
    if (path === "content/posts/permission-check/revisions/editors") {
      if (req.headers.get("Authorization") === "Bearer ec_pat_viewer")
        return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
      return Response.json({ success: true, data: { items: [] } });
    }
    if (path === "schema/block-types" && new URL(req.url).searchParams.get("limit") === "50")
      return Response.json({
        success: true,
        data: { items: [{ slug: "one", versions: ["x".repeat(2 * 1024 * 1024)] }] },
      });
    if (path === "admin/media-usage/collection-deletions") {
      const params = new URL(req.url).searchParams;
      const state = params.get("state");
      const more = params.has("cursor");
      if (more) assert.equal(params.get("cursor"), state + "-next");
      return Response.json({
        success: true,
        data: {
          items: [
            {
              collectionId: more ? "late" : "first",
              collectionSlug: more ? "posts" : "photos",
              state,
              attemptCount: 1,
              phase: "registry",
              nextAttemptAt: "2026-01-01",
              leaseExpiresAt: null,
              updatedAt: "2026-01-01",
            },
          ],
          nextCursor: more ? undefined : state + "-next",
        },
      });
    }
    if (path === "content/limited") throw Error("picker read an unrelated collection");
    if (new URL(req.url).host === "login.example.org" && path?.startsWith("schema/"))
      return Response.json({ error: { code: "INSUFFICIENT_SCOPE" } }, { status: 403 });
    if (
      owner === "writer" &&
      path === "content/posts" &&
      req.method === "GET" &&
      new URL(req.url).searchParams.get("limit") === "1"
    ) {
      largeCollectionProbe = true;
      return Response.json({
        success: true,
        data: { items: [{ id: "large", data: { text: "x".repeat(2 * 1024 * 1024) } }] },
      });
    }
    if (path === "content/posts/one/translations")
      return Response.json({
        success: true,
        data: { translationGroup: "one", translations: [{ id: "one", status: "draft" }] },
      });
    if (req.headers.get("Authorization") === "Bearer ec_pat_viewer" && path === "content/posts/one")
      return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
    if (path === "search") return Response.json({ success: true, data: { items: [] } });
    if (
      ["admin/users", "taxonomies", "admin/media-usage/activation"].includes(path) &&
      req.headers.get("Authorization") === "Bearer ec_pat_viewer"
    )
      return new Response(null, { status: 403 });
    if (path === "admin/media-usage/progress")
      return Response.json({ error: { code: "MEDIA_USAGE_PROGRESS_NOT_ACTIVE" } }, { status: 409 });
    if (path === "search/stats" && mode === "REST")
      return Response.json({ error: { code: "SEARCH_UNAVAILABLE" } }, { status: 503 });
    if (path === "auth/me") {
      if (mode === "REST" || owner === "writer") return new Response(null, { status: 403 });
      const id = req.headers.get("Authorization") === "Bearer ec_pat_another" ? "other" : "editor";
      return Response.json({ success: true, data: { id } });
    }
    if (path === "mcp") {
      const msg = await req.json();
      if (!msg.id && msg.id !== 0) return new Response(null, { status: 202 });
      const largeBylines = req.headers.get("Authorization") === "Bearer expanded-schema-token";
      if (msg.method === "tools/list") {
        if (largeBylines) bylineRequests.push("catalog");
        if (largeBylines || req.headers.get("Authorization") === "Bearer analyzer-token")
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "plugin__huge", description: "x".repeat(2 * 1024 * 1024) }] },
          });
        if (req.headers.get("Authorization") === "Bearer executor-token")
          return new Response(null, { status: 503 });
      }
      if (msg.method === "tools/call") {
        if (mode === "REST" && msg.params.name === "byline_list")
          return Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: "Unknown tool" },
          });
        assert.equal(mode, "MCP");
        const result = (data) =>
          Response.json({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: JSON.stringify(data) }] },
          });
        if (msg.params.name === "byline_get")
          return result({ id: "one", displayName: "Alex", slug: "alex" });
        if (msg.params.name === "byline_list") {
          const { search, cursor, limit } = msg.params.arguments;
          if (largeBylines) {
            bylineRequests.push(msg.params.arguments.userId ? "probe" : limit);
            if (!search && !msg.params.arguments.userId)
              return result({ items: [{ id: "large", bio: "x".repeat(2 * 1024 * 1024) }] });
          }
          const late = cursor === "more-credits";
          if (late && limit === 50)
            return result({
              items: Array.from({ length: 50 }, (_, i) => ({
                id: "large-" + i,
                bio: "x".repeat(55000),
              })),
            });
          if (limit !== (late ? 25 : 50)) return result({ items: [] });
          if (search) assert.equal(search, "alex");
          if (late) assert.equal(search, "alex");
          return result({
            items: [
              { id: late ? "late" : "one", displayName: "Alex", slug: late ? "alex-b" : "alex-a" },
            ],
            nextCursor: late ? undefined : "more-credits",
          });
        }
        if (msg.params.name === "site_export_start") {
          assert.equal(msg.params.arguments.comments, false);
          if (!msg.params.arguments.approvalId)
            return Response.json({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [],
                isError: true,
                _meta: {
                  code: "TRANSFER_APPROVAL_REQUIRED",
                  details: { approvalId: "decision", expiresAt: "tomorrow" },
                },
              },
            });
          assert.equal(msg.params.arguments.approvalId, "decision");
          if (approvalPending) {
            approvalPending = false;
            return Response.json({
              jsonrpc: "2.0",
              id: msg.id,
              result: { content: [], isError: true, _meta: { code: "TRANSFER_APPROVAL_INVALID" } },
            });
          }
          return result({ operation: { id: "one", state: "running" } });
        }
        if (msg.params.name === "extra__check") return result({ ok: true });
        if (
          msg.params.name !== "content_update" ||
          msg.params.arguments._rev !== title ||
          msg.params.arguments.collection !== "posts" ||
          msg.params.arguments.id !== "one"
        )
          return new Response(null, { status: 400 });
        title = msg.params.arguments.data.title;
        titles[owner] = title;
        return Response.json({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  item: { id: "one", data: { title } },
                  _rev: title,
                }),
              },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: msg.id,
        result:
          msg.method === "initialize"
            ? {
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "EmDash", version: "1" },
              }
            : {
                tools:
                  mode === "REST"
                    ? []
                    : [
                        "content_update",
                        "byline_get",
                        "byline_list",
                        "extra__check",
                        ...Array.from({ length: 201 }, (_, i) => "catalog__tool" + i),
                        "oversized__tool",
                        "site_export_start",
                      ].map((name) => ({
                        name,
                        description: name === "catalog__tool200" ? "Last extension" : undefined,
                        // Together these exceed the MCP projected catalog budget.
                        inputSchema: {
                          type: "object",
                          properties: {
                            title: {
                              type: "string",
                              description: "t".repeat(
                                name === "oversized__tool"
                                  ? 99000
                                  : name === "catalog__tool200"
                                    ? 21000
                                    : 2300,
                              ),
                            },
                            body: { type: "string" },
                            publish: { type: "boolean" },
                          },
                        },
                      })),
              },
      });
    }
    if (path === "admin/transfer/imports" || path === "admin/transfer/exports") {
      const params = new URL(req.url).searchParams;
      if (params.get("limit") === "50") {
        assert.equal(params.has("q"), false);
        const more = params.get("cursor") === "more-jobs";
        return Response.json({
          success: true,
          data: {
            items: [{ id: more ? "late-operation" : "new-operation", state: "complete" }],
            nextCursor: more ? undefined : "more-jobs",
          },
        });
      }
    }
    if (path === "media" || path === "media/folders") {
      const params = new URL(req.url).searchParams;
      if (params.get("limit") === "50") {
        assert.equal(params.get("q"), "Photo");
        if (req.headers.get("Authorization") === "Bearer subscriber-token")
          return Response.json({
            success: true,
            data: { items: [{ id: "one", filename: "Photo.jpg" }] },
          });
        const cursor = path === "media" ? "assets-next" : "folders-next";
        const more = params.has("cursor");
        if (more) assert.equal(params.get("cursor"), cursor);
        return Response.json({
          success: true,
          data: {
            items: [{ id: more ? "late" : "first", filename: "Photo.jpg", name: "Photos" }],
            nextCursor: more ? undefined : cursor,
          },
        });
      }
    }
    if (path === "widget-areas") {
      if (mode === "MCP" && new URL(req.url).searchParams.get("limit") === "50")
        return Response.json({
          success: true,
          data: {
            items: [
              { name: "bad/area" },
              { name: "pending:" + crypto.randomUUID() },
              { name: "one", label: "Valid area" },
            ],
          },
        });
      return Response.json({
        success: true,
        data: { items: [{ name: "footer", widgets: [{ content: "x".repeat(2 * 1024 * 1024) }] }] },
      });
    }
    if (path === "sections") {
      const params = new URL(req.url).searchParams;
      assert.equal(params.get("search"), "Footer");
      const more = params.get("cursor") === "more-sections";
      return Response.json({
        success: true,
        data: {
          items: [
            { slug: "a".repeat(513), title: "Footer" },
            { slug: more ? "late" : "first", title: "Footer" },
          ],
          nextCursor: more ? undefined : "more-sections",
        },
      });
    }
    if (path === "content/posts" && new URL(req.url).searchParams.get("cursor") === "more-drafts") {
      return Response.json({
        success: true,
        data: { items: [{ id: "late", status: "draft", data: { title: "Unpublished story" } }] },
      });
    }
    if (path === "content/posts" && req.method === "POST") {
      const { data } = await req.json();
      const item = { id: crypto.randomUUID(), type: "posts", status: "draft", data };
      drafts.push(item);
      return Response.json({ success: true, data: { item, _rev: "1" } });
    }
    if (path === "settings" && req.method !== "GET") {
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const patch = await req.json();
      assert.deepEqual(patch, { title: "New title" });
      return Response.json({ success: true, data: patch });
    }
    if (path === "menus/one") {
      assert.equal(new URL(req.url).searchParams.get("locale"), "en");
      if (req.method === "PUT")
        return Response.json({ success: true, data: { label: "New label" } });
    }
    if (req.method === "PUT") {
      const body = await req.json();
      assert.equal(body._rev, title);
      if (body.slug) {
        assert.equal(owner, "writer");
        assert.equal(body.data, undefined);
        writerSlug = body.slug;
      } else {
        assert.equal(mode, "REST");
        title = body.data.title;
        titles[owner] = title;
      }
    }
    const subscriber = req.headers.get("Authorization") === "Bearer subscriber-token";
    const item = {
      id: "one",
      translationGroup: "one",
      type: "posts",
      status: subscriber ? "published" : "draft",
      data: {
        title: req.headers.get("Authorization") === "Bearer ec_pat_staged" ? "C" : title,
      },
      bylines: [],
      authorId: owner === "writer" ? "editor" : null,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      slug: owner === "writer" ? writerSlug : "one",
      locale: "en",
    };
    if (
      path === "content/posts/trash" &&
      req.headers.get("Authorization") === "Bearer ec_pat_viewer"
    )
      return Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
    if (path === "content/posts/trash" && new URL(req.url).searchParams.get("locale") === "fr") {
      const later = new URL(req.url).searchParams.get("cursor") === "later-page";
      return Response.json({
        success: true,
        data: {
          items: later
            ? [{ ...item, id: "late-trash", locale: "fr", deletedAt: "2026-01-01" }]
            : [],
          nextCursor: later ? undefined : "later-page",
        },
      });
    }
    const collection = {
      id: "posts1",
      slug: "posts",
      label: "Posts",
      fields: [],
      supports: ["revisions"],
    };
    const empty = { items: [] };
    const resource = { id: "one", name: "one", label: "One", locale: "en", slug: "one" };
    const definition = {
      ...resource,
      id: "definition-en",
      translationGroup: "group-one",
      hierarchical: false,
      collections: [],
    };
    const operation = {
      operation: { id: "one", state: "complete", stage: null, progress: null },
    };
    const responses = {
      "schema/collections": {
        items: [
          collection,
          { id: "limited", slug: "limited", label: "Private" },
          ...Array.from({ length: 199 }, (_, index) => ({
            id: "model" + index,
            slug: "news" + index,
            label: "News " + index,
          })),
        ],
      },
      "schema/collections/one": { item: collection },
      "schema/block-types/one": {
        item: {
          ...resource,
          versions: [{ version: 1, active: true, fields: [], fingerprint: "fp" }],
        },
      },
      media: empty,
      "media/folders/one": { item: resource },
      "media/one": {
        item: {
          ...resource,
          filename:
            req.headers.get("Authorization") === "Bearer replacement-token"
              ? "replacement.png"
              : "x.png",
          storageKey: "images/x.png",
          mimeType: "image/png",
          size: 1,
        },
      },
      taxonomies: {
        taxonomies: new URL(req.url).searchParams.get("locale") === "en" ? [definition] : [],
      },
      "taxonomies/one": {
        // The default can change within the family. An explicit locale
        // addresses the same definition throughout an edit.
        taxonomy:
          new URL(req.url).searchParams.get("locale") === "en"
            ? definition
            : { ...definition, id: crypto.randomUUID() },
      },
      menus: {
        items: [
          { ...resource, name: "footer/legal" },
          { ...resource, name: "pending:" + crypto.randomUUID() },
          resource,
        ],
      },
      "menus/one": { ...resource, items: [] },
      "sections/one": { ...resource, title: "Footer", content: [], source: "user" },
      "widget-areas/one": { ...resource, widgets: [] },
      "admin/comments/counts": { pending: 0, approved: 0, spam: 0, trash: 0 },
      settings: { title: "EmDash" },
      redirects: empty,
      "admin/users": empty,
      "search/stats": { collections: {} },
      "admin/media-usage/activation": { state: "expanded" },
      "admin/transfer/exports": empty,
      "admin/transfer/exports/one": operation,
      "admin/transfer/imports/one": operation,
      "admin/transfer/imports/planned": {
        operation: {
          id: "planned",
          state: "planned",
          planDigest: "sha256:f41b3e8a92ef95e2ceab5f2ea49b6c19f6fc1e413b99ad293b8eec5e753f2e4b",
        },
      },
      "admin/transfer/imports/planned/plan": {
        planDigest: "sha256:f41b3e8a92ef95e2ceab5f2ea49b6c19f6fc1e413b99ad293b8eec5e753f2e4b",
        plan: {
          settings: { title: { package: "New", target: "Old" }, tagline: {} },
          decisions: { siteTitle: "target" },
        },
      },
    };
    if (Object.hasOwn(responses, path))
      return Response.json({ success: true, data: responses[path] });
    const published = { ...item, id: "public", slug: "public", status: "published" };
    if (path === "content/posts/public")
      return Response.json({ success: true, data: { item: published, _rev: title } });
    const data =
      path === "schema/collections/posts"
        ? { item: { id: "posts1", slug: "posts", fields: [], supports: ["revisions"] } }
        : path === "content/posts/one"
          ? { item, _rev: subscriber ? undefined : title }
          : path === "content/posts"
            ? {
                items: owner === "writer" ? [published, item, ...drafts] : [item, ...drafts],
                nextCursor:
                  new URL(req.url).searchParams.get("limit") === "8" &&
                  !new URL(req.url).searchParams.has("q")
                    ? "more-drafts"
                    : undefined,
              }
            : path === "content/posts/trash"
              ? { items: [] }
              : null;
    if (!data) return new Response(null, { status: 404 });
    return Response.json({ success: true, data });
  });
  const result = await env.TEST.get(env.TEST.newUniqueId()).run(mode);
  assert.deepEqual(result, {
    reconnected: true,
    oauth: true,
    types: 26,
    // Each reconnect also reads through the old binding after a refused replacement.
    observations: mode === "REST" ? 9 : 12,
    actions: 1,
    read: "A",
    denied: true,
    verified: true,
  });
  assert.deepEqual(bylineRequests, mode === "MCP" ? [50, 25, 12, 6, 3, 1, 50, "probe"] : []);
  assert.deepEqual(revoked, [
    { token: "swapped-token" },
    { token: "swapped-refresh" },
    { token: "dropped-admin-token" },
    { token: "dropped-admin-refresh" },
    { token: "partial-schema-token" },
    { token: "partial-schema-refresh" },
    { token: "narrowed-token" },
    { token: "narrowed-refresh" },
    { token: "unchanged-token" },
    { token: "unchanged-refresh" },
    { token: "displaced-token" },
    { token: "displaced-refresh" },
    { token: "fake-access-token" },
    { token: "fake-refresh-token" },
    { token: "unconfirmed-token" },
    { token: "unconfirmed-refresh" },
    { token: "replacement-token" },
    { token: "replacement-refresh" },
    { token: "pat-switch-token" },
    { token: "pat-switch-refresh" },
  ]);
  assert.equal(titles.site, "B");
  assert.equal(titles.writer, "New title");
  assert.equal(writerSlug, "edited");
  assert.equal(largeCollectionProbe, true);
});
