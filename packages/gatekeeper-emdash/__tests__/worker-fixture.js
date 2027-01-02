import { DurableObject, WorkerEntrypoint, RpcTarget } from "cloudflare:workers";
import worker from "../src/emdash.ts";
import { runBranchHarness } from "@gadgets/gatekeeper-kit/testing";
export * from "../src/emdash.ts";
/** Store the stage privately in the test Workshop until it confirms the handoff. */
export class Callback extends WorkerEntrypoint {
  async reconnectComplete(stageId) {
    await this.env.TEST.getByName("reconnect").remember(stageId);
    return { ticket: "fake-reconnect", targetOrigin: "https://app.example.org" };
  }
  async complete(user) {
    return { ticket: "example", targetOrigin: "https://app.example.org" };
  }
}
class CountingVerifier extends RpcTarget {
  calls = 0;
  constructor(verifier) {
    super();
    this.verifier = verifier;
  }
  async check(ids) {
    this.calls++;
    return this.verifier.check(ids);
  }
}
class Queue extends RpcTarget {
  observations = [];
  actions = [];
  async submitAction(id, d) {
    this.actions.push({ id, ...d });
  }
  async holdsAction(id) {
    return this.actions.some((a) => a.id === id);
  }
  async authorizeObservation(d) {
    if (!Array.isArray(d.subresources)) throw new Error("missing dependencies");
    this.observations.push(d);
  }
}
const streamFile = (size) => ({
  filename: "chunked.jpg",
  contentType: "image/jpeg",
  size,
  bytes: new ReadableStream({
    type: "bytes",
    start(controller) {
      for (let i = 0; i < 64; i++) controller.enqueue(new Uint8Array([i]));
      controller.close();
    },
  }),
});
async function approve(facet, id) {
  const result = await facet.applyActions({ branch: null }, [id], new RpcTarget());
  if (result.failed || !result.applied.includes(id))
    throw Error("apply: " + JSON.stringify(result));
}

async function checkBranches(facet) {
  await runBranchHarness({
    startSession: (queue, branch) => facet.startSession(queue, branch),
    applyActions: (branch, ids, cache) => facet.applyActions(branch, ids, cache),
    stageActions: (branch, ids) => facet.stageActions(branch, ids),
    async submit(session, marker) {
      using _draft = await session.createDraft({ fields: { title: marker } });
    },
    async reads(session, marker) {
      using page = await session.listEntries();
      return (await page.next()).some((row) => row.title === marker);
    },
  });
}

export class Test extends DurableObject {
  async remember(stageId) {
    this.ctx.storage.kv.put("stage", stageId);
  }
  async stage() {
    return this.ctx.storage.kv.get("stage");
  }
  async checkResources(user, specs) {
    const reads = {
      Site: "listCollections",
      Collection: "getSchema",
      MediaLibrary: "list",
      Bylines: "list",
      Taxonomies: "list",
      Layout: "listMenus",
      Schema: "listCollections",
      Moderation: "counts",
      Administration: "settings",
      Redirects: "list",
      Users: "list",
      Maintenance: "searchStats",
      Transfers: "listExports",
      Export: "status",
      Import: "status",
      PluginTools: "list",
    };
    for (const spec of specs) {
      const config = await user.startResourceConfigurator(spec.id);
      using _picker = config.ui;
      if (!config.iframeHtml) throw Error("missing picker for " + spec.id);
      let link =
        spec.urlPattern
          .replace("https://*:*", "https://site.example.org:8443")
          .replace(":collection", "posts")
          .replace(":locale", "en")
          .replace(":id", "one") + (spec.id === "plugin-tools" ? "#tool=extra__check" : "");
      if (spec.id === "plugin-tools") {
        const legacy = link;
        if ((await _picker.selected(legacy)) !== legacy)
          throw Error("renaming changed a legacy URL");
        let refused = false;
        try {
          await user.getGatekeeperClassFor(legacy);
        } catch (error) {
          refused = String(error).includes("Reselect");
        }
        if (!refused) throw Error("name-only prefill created a new plugin binding");
        const request = { parentId: "root", query: "", cursor: null };
        const extra = (await _picker.browse({ ...request, query: "extra__check" })).items[0].id;
        link = await _picker.selected(extra);
        if (!link.startsWith(legacy + "&version=v2.") || !/[a-f0-9]{64}$/.test(link))
          throw Error("plugin selection lost the connected port or definition version");
        const names = new Set();
        let cursor = null;
        do {
          const page = await _picker.browse({ ...request, cursor });
          if (!page.items.length || page.items.length > 50)
            throw Error("unexpected plugin page size");
          for (const tool of page.items) {
            if (tool.title === "oversized__tool") {
              if (tool.selectable !== false || !tool.unselectableReason?.includes("96 KiB"))
                throw Error("unreadable schema offered");
              continue;
            }
            if (names.has(tool.id)) throw Error("repeated plugin tool");
            names.add(tool.id);
          }
          cursor = page.nextCursor;
        } while (cursor);
        if (names.size !== 202) throw Error("incomplete plugin catalog");
        const oversize = await _picker.browse({ ...request, query: "oversized__tool" });
        if (oversize.items.length !== 1 || oversize.items[0].selectable !== false)
          throw Error("unavailable schema not explained");
        let blocked = false;
        try {
          await user.getGatekeeperClassFor(link.replace("extra__check", "oversized__tool"));
        } catch (error) {
          blocked = String(error).includes("96 KiB");
        }
        if (!blocked) throw Error("unreadable schema bound by URL");
        const byDescription = await _picker.browse({ ...request, query: "last extension" });
        if (
          byDescription.items.length !== 1 ||
          byDescription.items[0].subtitle !== "Last extension"
        )
          throw Error("missing plugin description match");
        const found = await _picker.browse({ ...request, query: "TOOL200" });
        if (found.items.length !== 1 || found.items[0].title !== "catalog__tool200")
          throw Error("missing plugin search result");
        if (
          !(await _picker.selected(extra + "," + found.items[0].id)).startsWith(
            legacy + "&tool=catalog__tool200&version=",
          )
        )
          throw Error("lost plugin selection across pages");
        const selection = [...names].slice(0, 49).concat(found.items[0].id);
        const selected = await _picker.selected(selection.join(","));
        const { class: full } = await user.getGatekeeperClassFor(selected);
        const fullFacet = this.ctx.facets.get("all-plugins", () => ({ class: full }));
        const fullQueue = new Queue();
        using tools = await fullFacet.startSession(fullQueue);
        const summaries = await tools.list();
        if (summaries.length !== 50 || summaries.some((tool) => "inputSchema" in tool))
          throw Error("unexpected plugin summaries");
        const last = await tools.getTool("catalog__tool200");
        if (
          last.inputSchema.properties.title.description.length !== 21000 ||
          last.description !== "Last extension" ||
          fullQueue.observations.length !== 2 ||
          // The selection is private to the account but is not restricted
          // data. Only a completed call's output is (checked below).
          !fullQueue.observations.every(
            (item) =>
              !item.containsRestrictedData &&
              item.subresources.length === 1 &&
              item.subresources[0].includes("private-PluginTools"),
          )
        )
          throw Error("missing selected tool schema or read approval");
      }
      const { class: binding } = await user.getGatekeeperClassFor(link);
      const facet = this.ctx.facets.get("test-" + spec.id, () => ({ class: binding }));
      const description = await facet.describe();
      const kind = description.tsType.slice("EmDash".length);
      if (
        ["Collection", "CollectionModel"].includes(kind) &&
        !description.snippet.includes("replaces")
      )
        throw Error("missing scope of collection grant");
      if (!(await facet.getTypeScriptTypes()).includes("interface " + description.tsType + " "))
        throw Error("no types for " + spec.id);
      const queue = new Queue();
      using session = await facet.startSession(queue);
      const method = reads[kind] ?? "read";
      if (["MediaLibrary", "Bylines", "Redirects", "Users", "Transfers"].includes(kind)) {
        using cursor = await session[method]();
        await cursor.next();
      } else if (kind === "Asset") {
        const metadata = await session.read();
        if (
          metadata.url !== "https://site.example.org:8443/_emdash/api/media/file/images/x.png" ||
          "storageKey" in metadata
        )
          throw Error("missing public URL or exposed internal field");
      } else {
        await session[method]();
      }
      if (queue.observations.length !== 1 || queue.observations[0].subresources.length === 0)
        throw Error("missing read approval for " + spec.id);
      if (kind === "Maintenance") {
        for (const state of [undefined, "pending", "leased", "retry", "failed"]) {
          using jobs = await session.collectionDeletions(state);
          const [first] = await jobs.next();
          const [late] = await jobs.next();
          if (
            first.state !== (state ?? "failed") ||
            late.state !== first.state ||
            first.collectionSlug !== "photos" ||
            late.collectionSlug !== "posts" ||
            late.phase !== "registry" ||
            late.collectionId !== "late"
          )
            throw Error("lost collection deletion state across pages");
        }
      }
      if (kind === "Bylines") {
        let invalid = false;
        try {
          using _unusable = await session.create({ displayName: "Sam" });
        } catch (error) {
          invalid = String(error).includes("slug");
        }
        if (!invalid || queue.actions.length) throw Error("accepted a byline with no slug");
      }
      if (kind === "MediaLibrary") {
        let mismatch = false;
        try {
          using _invalid = await session.upload(streamFile(63));
        } catch (error) {
          mismatch = String(error).includes("declared size");
        }
        if (!mismatch || queue.actions.length) throw Error("accepted mismatched stream");
        using file = await session.upload(streamFile(64));
        if ((await file.read()).size !== 64) throw Error("stream capture lost bytes");
        await facet.rejectAction(queue.actions[0].id);
      }
      if (kind === "Administration") {
        await session.updateSettings({ title: "New title" });
        await approve(facet, queue.actions[0].id);
      }
      if (kind === "Transfers") {
        let requestId;
        {
          using operation = await session.startExport({ comments: false });
          requestId = await operation.getId();
        }
        await approve(facet, queue.actions[0].id);
        const after = new Queue();
        using transfers = await facet.startSession(after);
        using review = await transfers.getExport(requestId);
        const waiting = await review.status();
        if (waiting.state !== "awaitingReview" || waiting.id !== requestId)
          throw Error("export review lost across turns");
        await review.resumeAfterReview();
        const refusal = await facet.applyActions(
          { branch: null },
          [after.actions[0].id],
          new RpcTarget(),
        );
        if (
          refusal.failed?.outcomeUnknown ||
          !refusal.failed?.message.includes("Check the decision in EmDash")
        )
          throw Error("did not recognize a refused transfer approval");
        if ((await review.status()).state !== "awaitingReview")
          throw Error("pending approval lost");
        await review.resumeAfterReview();
        await approve(facet, after.actions[1].id);
        using finalSession = await facet.startSession(new Queue());
        using completed = await finalSession.getExport(requestId);
        if ((await completed.status()).id !== "one") throw Error("approved export ID lost");
      }
      if (["Menu", "Section", "WidgetArea", "Taxonomy"].includes(kind)) {
        let refused = false;
        try {
          await session.delete();
        } catch {
          refused = true;
        }
        if (!refused || queue.actions.length) throw Error("writable direct " + kind);
      }
      if (kind === "Taxonomies") {
        using family = await session.get("one");
        const { locale } = await family.read();
        await family.update({ locale, label: "Changed" });
        if ((await family.read(locale)).label !== "Changed") throw Error("lost taxonomy preview");
        await facet.rejectAction(queue.actions[0].id);
      }
      if (kind === "Layout") {
        let refused = false;
        try {
          using _ambiguous = await session.getMenu("one");
        } catch {
          refused = true;
        }
        if (!refused) throw Error("unqualified menu handle");
        using menu = await session.getMenu("one", "en");
        if ((await menu.read()).locale !== "en") throw Error("menu locale lost");
        await menu.rename("New label");
        await approve(facet, queue.actions[0].id);
        using section = await session.getSection("one");
        const detail = await section.read();
        if (detail.title !== "Footer" || !detail.contentFingerprint)
          throw Error("wrong layout section");
        await section.update({
          title: "Replacement",
          content: [{ text: "Edited" }],
          expectedContentFingerprint: detail.contentFingerprint,
          expectedSectionId: detail.id,
        });
        await facet.rejectAction(queue.actions[1].id);
        let fallback = false;
        try {
          await session.listWidgetAreas();
        } catch (error) {
          fallback = error.message.includes("getWidgetArea(name)");
        }
        if (!fallback) throw Error("missing widget area fallback");
        using area = await session.getWidgetArea("one");
        const areaDetails = await area.read();
        if (areaDetails.name !== "one" || !areaDetails.widgetsVersion)
          throw Error("wrong widget area");
        await area.delete(areaDetails.widgetsVersion);
        await facet.rejectAction(queue.actions[2].id);
      }
      if (kind === "PluginTools") {
        let callId;
        {
          using call = await session.call("extra__check", {});
          callId = await call.getId();
          if (
            (await call.result()).state !== "pending" ||
            queue.observations.length !== 2 ||
            queue.observations[1].containsRestrictedData ||
            queue.observations[1].subresources.length !== 0 ||
            queue.actions[0].autoApprovable !== false ||
            !queue.actions[0].awaitDecision
          )
            throw Error("plugin not queued");
        }
        await approve(facet, queue.actions[0].id);
        const next = new Queue();
        using reopened = await facet.startSession(next);
        using previous = await reopened.getCall(callId);
        if (
          (await previous.result()).state !== "complete" ||
          next.observations.length !== 1 ||
          !next.observations[0].containsRestrictedData ||
          next.actions.length
        )
          throw Error("plugin result unavailable to the next execution");
        using rejected = await session.call("extra__check", {});
        await facet.rejectAction(queue.actions[1].id);
        if (
          (await rejected.result()).state !== "failed" ||
          queue.observations.at(-1).subresources.length
        )
          throw Error("rejected plugin call restricted the workspace");
      }
    }
  }
  async run(mode) {
    const vendor = this.ctx.exports.GatekeeperVendor({});
    const specs = await vendor.getSupportedResources();
    const connect = async (token, resourceTypeIds) => {
      const auth = await vendor.connectAccount(
        this.ctx.exports.Callback({}),
        resourceTypeIds ? { resourceTypeIds } : undefined,
      );
      const url = new URL(auth.url);
      if (!url.pathname.startsWith("/gatekeeper/emdash/") || url.pathname.includes("//"))
        throw Error("Invalid EmDash connect URL");
      const accountObjectId = url.pathname.split("/").at(-2);
      // A browser names its origin on a form POST only when the page asked it
      // to send referrers to its own origin. Without that it posts `Origin: null`.
      const page = await worker.fetch(new Request(url), this.env, this.ctx);
      if (
        page.status !== 200 ||
        page.headers.get("Referrer-Policy") !== "same-origin" ||
        !page.headers.get("Content-Security-Policy")?.includes("form-action 'self'")
      )
        throw Error("the connect form cannot be submitted from a browser");
      const foreign = await worker.fetch(
        new Request(url, { method: "POST", headers: { Origin: "null" }, body: "site=x" }),
        this.env,
        this.ctx,
      );
      if (foreign.status !== 403) throw Error("accepted a form post without an origin");
      const handoff = await worker.fetch(
        new Request(url, {
          method: "POST",
          headers: { Origin: url.origin },
          body: new URLSearchParams({ site: "https://site.example.org:8443", token }),
        }),
        this.env,
        this.ctx,
      );
      if (handoff.status !== 200 || !(await handoff.text()).includes("/connect/handoff"))
        throw new Error("bad handoff " + handoff.status);
      return { user: this.ctx.exports.GatekeeperUserImpl({ props: { accountObjectId } }), url };
    };
    if (mode === "MCP") {
      const resourceTypeIds = ["plugin-tools", "asset"];
      const first = await vendor.connectAccount(this.ctx.exports.Callback({}), { resourceTypeIds });
      const { user: plugins } = await connect("ec_pat_example", resourceTypeIds);
      const rotation = await plugins.reconnect();
      for (const link of [first.url, rotation.url]) {
        const form = await worker.fetch(new Request(link), this.env, this.ctx);
        if (!(await form.text()).includes("Plugin tools require MCP"))
          throw Error("missing plugin requirement on the connect form");
        const result = await worker.fetch(
          new Request(link, {
            method: "POST",
            headers: { Origin: new URL(link).origin },
            body: new URLSearchParams({
              site: "https://site.example.org:8443",
              token: "ec_pat_rest",
              replace: "yes",
            }),
          }),
          this.env,
          this.ctx,
        );
        if (result.status !== 400 || !(await result.text()).includes("Plugin tools require MCP"))
          throw Error("accepted a REST-only plugin connection");
      }
      const config = await plugins.startResourceConfigurator("plugin-tools");
      using active = config.ui;
      const page = await active.browse({ parentId: "root", query: "extra__check", cursor: null });
      if (page.items.length !== 1) throw Error("token rotation lost the old plugin connection");
      await connect("ec_pat_rest", ["asset"]);
    }
    const { user: pickerUser, url } = await connect(
      "ec_pat_example",
      mode === "MCP" ? specs.map((spec) => spec.id) : undefined,
    );
    const collection = specs.find((spec) => spec.id === "collection");
    const choosePosts = async (resourceTypeId) => {
      const frame = await pickerUser.startResourceConfigurator(resourceTypeId);
      using picker = frame.ui;
      const {
        items: [posts],
      } = await picker.browse({ parentId: "root", query: "Posts", cursor: null });
      if (!posts.choice?.subtitle.includes("replacement collection"))
        throw Error("missing slug grant explanation");
      return await picker.selected(posts.id);
    };
    const resourceUrl = await choosePosts(collection.id);
    if (
      resourceUrl !== "https://site.example.org:8443/_emdash/admin/content/posts" ||
      (await choosePosts(collection.urlPattern)) !== resourceUrl
    )
      throw Error("Wrong collection URL");
    const card = await pickerUser.startResourceConfigurator("entry");
    using groupPicker = card.ui;
    const root = { parentId: "root", query: "", cursor: null };
    for (const type of ["import", "export"]) {
      const transferCard = await pickerUser.startResourceConfigurator(type);
      using transferPicker = transferCard.ui;
      const queryPage = { ...root, query: "late-operation" };
      const page = await transferPicker.browse(queryPage);
      if (page.items.length || !page.nextCursor) throw Error("lost transfer cursor");
      const found = await transferPicker.browse({ ...queryPage, cursor: page.nextCursor });
      if (
        !found.items[0]?.id.endsWith("/transfer/" + type + "s/late-operation") ||
        found.nextCursor
      )
        throw Error("lost transfer selection");
    }
    const mediaCard = await pickerUser.startResourceConfigurator("media-library");
    using libraryPicker = mediaCard.ui;
    const locations = (await libraryPicker.browse(root)).items;
    if (!locations.some((item) => item.id.endsWith("/admin/media") && item.kind === "leaf"))
      throw Error("missing whole media library grant");
    for (const [type, path] of [
      ["media-folder", "folders"],
      ["asset", "assets"],
    ]) {
      const location = locations.find((item) => item.id === type);
      if (location?.kind !== "container" || location.selectable)
        throw Error("media browse location is not a directory");
      const requestPage = { ...root, parentId: location.id, query: "Photo" };
      const page = await libraryPicker.browse(requestPage);
      if (type === "media-folder" && !page.notice?.includes("by name"))
        throw Error("missing folder search hint");
      if (!page.nextCursor) throw Error("lost media continuation");
      const next = await libraryPicker.browse({ ...requestPage, cursor: page.nextCursor });
      const chosenMedia = await libraryPicker.selected(next.items[0].id);
      if (!chosenMedia.endsWith("/media/" + path + "/late") || next.nextCursor)
        throw Error("could not select a later media result");
      const onlyMedia = [specs.find((spec) => spec.id === type).urlPattern];
      const filtered = await libraryPicker.browse({ ...root, query: "Photo" }, onlyMedia);
      if (!filtered.items[0]?.id.endsWith("/media/" + path + "/first") || !filtered.nextCursor)
        throw Error("single-type media picker lost a result");
    }
    if (mode === "REST") {
      if ((await pickerUser.describe()).grantedResourceTypeIds.includes("bylines"))
        throw Error("advertised bylines on a site without MCP byline tools");
    } else {
      const bylineCard = await pickerUser.startResourceConfigurator("bylines");
      using bylinePicker = bylineCard.ui;
      const credits = await bylinePicker.browse(root);
      if (!credits.items[0]?.id.endsWith("/admin/bylines") || !credits.nextCursor)
        throw Error("lost byline directory or continuation");
      const bylineOnly = [specs.find((spec) => spec.id === "byline").urlPattern];
      const bylineSearch = { ...root, query: " alex " };
      const initial = await bylinePicker.browse(bylineSearch, bylineOnly);
      if (!initial.items[0]?.id.endsWith("/bylines/one") || !initial.nextCursor)
        throw Error("missing first credit");
      const later = await bylinePicker.browse(
        { ...bylineSearch, cursor: initial.nextCursor },
        bylineOnly,
      );
      if (
        later.items.length !== 1 ||
        later.nextCursor ||
        !(await bylinePicker.selected(later.items[0].id)).endsWith("/bylines/late")
      )
        throw Error("could not select an author credit on the second page");
    }
    const menuCard = await pickerUser.startResourceConfigurator("menu");
    using menuPicker = menuCard.ui;
    const menus = await menuPicker.browse(root);
    if (menus.items.length !== 1 || !menus.items[0].id.endsWith("/menus/one/en"))
      throw Error("unsupported menu name hid a valid menu");
    const widgetCard = await pickerUser.startResourceConfigurator("widget-area");
    using widgetPicker = widgetCard.ui;
    const overflow = await widgetPicker.browse(root);
    const widgetRoot = new URL(resourceUrl).origin + "/_emdash/admin/widget-areas/";
    if (mode === "REST") {
      if (
        overflow.items.length ||
        !overflow.notice?.includes(widgetRoot) ||
        !overflow.notice.includes("Use a link")
      )
        throw Error("missing widget area link instructions");
    } else if (overflow.items.length !== 1 || overflow.items[0].id !== widgetRoot + "one") {
      throw Error("unsupported area name hid a valid widget area");
    }
    if ((await widgetPicker.selected(widgetRoot + "one")) !== widgetRoot + "one")
      throw Error("could not select a known widget area by link");
    const sectionCard = await pickerUser.startResourceConfigurator("section");
    using sectionPicker = sectionCard.ui;
    const filter = { ...root, query: "Footer" };
    const firstPage = await sectionPicker.browse(filter);
    if (
      firstPage.items.length !== 1 ||
      !firstPage.items[0].id.endsWith("/sections/first") ||
      !firstPage.nextCursor
    )
      throw Error("unsupported section slug hid a valid section or the next page");
    const more = await sectionPicker.browse({ ...filter, cursor: firstPage.nextCursor });
    if (!more.items[0]?.id.endsWith("/sections/late") || more.nextCursor)
      throw Error("missing section on the second page");
    const checkInventory = async (picker, patterns, query, count) => {
      const ids = new Set();
      let cursor = null;
      do {
        const page = await picker.browse({ ...root, query, cursor }, patterns);
        if (!page.items.length || page.items.length > 50) throw Error("invalid inventory page");
        for (const row of page.items) {
          if (ids.has(row.id)) throw Error("repeated inventory item");
          ids.add(row.id);
        }
        cursor = page.nextCursor;
      } while (cursor);
      if (ids.size !== count || !Array.from(ids).some((id) => id.endsWith("/news198")))
        throw Error("incomplete collection inventory");
    };
    await checkInventory(groupPicker, undefined, "", 201);
    await checkInventory(groupPicker, [collection.urlPattern], "News", 199);
    const schemaCard = await pickerUser.startResourceConfigurator("collection-model");
    using schemaPicker = schemaCard.ui;
    const blockRoot = new URL(resourceUrl).origin + "/_emdash/admin/schema/block-types/";
    for (const query of ["", "one"]) {
      const partial = await schemaPicker.browse({ ...root, query });
      if (
        !partial.notice?.includes(blockRoot + "SLUG") ||
        !partial.notice.includes("Use a link") ||
        !partial.items.some((row) => row.id.endsWith("/schema"))
      )
        throw Error("missing Schema choice or block type fallback");
    }
    if ((await schemaPicker.selected(blockRoot + "one")) !== blockRoot + "one")
      throw Error("could not select block type by slug");
    await checkInventory(
      schemaPicker,
      [specs.find((s) => s.id === "collection-model").urlPattern],
      "",
      201,
    );
    const { items: options } = await groupPicker.browse(root);
    const leaves = await groupPicker.browse(root, [collection.urlPattern]);
    const leaf = leaves.items.find((x) => x.id === resourceUrl);
    if (leaf?.kind !== "leaf" || !leaf.subtitle.includes("replacement collection"))
      throw Error("collection-only picker omitted the grant scope");
    const entryUrl = resourceUrl + "/one";
    const only = [specs.find((s) => s.id === "entry").urlPattern];
    const { items: containers } = await groupPicker.browse(root, only);
    if (
      !containers.length ||
      containers.some((x) => x.kind !== "container" || x.selectable !== false)
    )
      throw Error("collection selectable in entry-only picker");
    const request = { ...root, parentId: resourceUrl };
    const { items: entryOnly } = await groupPicker.browse(request, only);
    const search = { ...request, query: "Unpublished story" };
    const results = await groupPicker.browse(search, only);
    if (results.items.length || !results.nextCursor)
      throw Error("lost cursor while searching for draft");
    const draft = await groupPicker.browse({ ...search, cursor: results.nextCursor }, only);
    if (draft.items[0]?.id !== resourceUrl + "/late") throw Error("draft not found by title");
    if (!entryOnly.length || entryOnly.some((x) => x.id !== entryUrl))
      throw Error("wrong picker type");
    if (
      !options.some((x) => x.id === resourceUrl && x.selectable) ||
      (await groupPicker.selected(resourceUrl)) !== resourceUrl
    )
      throw Error("collection and entry missing from the same card");
    const { user } = await connect("ec_pat_example", ["collection", "users"]);
    const { class: cls } = await user.getGatekeeperClassFor(resourceUrl);
    await checkBranches(this.ctx.facets.get("branches", () => ({ class: cls })));
    const facet = this.ctx.facets.get("posts", () => ({ class: cls }));
    const q = new Queue();
    using s = await facet.startSession(q);
    using e = await s.getEntry("one");
    const row = await e.read();
    if (row.fields.title !== "A") throw new Error("read");
    await e.update(row.revision, { fields: { title: "B" } });
    const preview = await e.read();
    if (preview.fields.title !== "B" || preview.title !== "B") throw new Error("simulation");
    await approve(facet, q.actions[0].id);
    if ((await e.read()).fields.title !== "B") throw new Error("apply");
    using page = await s.listEntries();
    await page.next();
    await page.next();
    let denied = false;
    try {
      await e.update(5, { fields: {} });
    } catch {
      denied = true;
    }
    if (!denied) throw new Error("bad argument not rejected");
    const observer = await user.getVerifier();
    const deniedAccess = await facet.verifyObserverAccess(
      [{ id: "reader", verifier: observer }],
      ["unrecognized-resource"],
    );
    if (deniedAccess.allowedObserverIds.length) throw new Error("unexpected observer access");
    const viewer = await connect("ec_pat_viewer");
    const readerChecks = new CountingVerifier(observer);
    const viewerChecks = new CountingVerifier(await viewer.user.getVerifier());
    const result = await facet.verifyObserverAccess(
      [
        { id: "reader", verifier: readerChecks },
        { id: "viewer", verifier: viewerChecks },
      ],
      // Exercise more than one account batch over a single verifier call.
      Array.from({ length: 33 }, () => q.observations[0].subresources).flat(),
    );
    if (readerChecks.calls !== 1 || viewerChecks.calls !== 1)
      throw new Error("Expected one verifier call per observer across all account batches.");
    if (result.allowedObserverIds.includes("viewer")) throw Error("observer without draft access");
    if (!result.allowedObserverIds.includes("reader")) throw new Error("verification failed");
    using trash = await s.listTrash({ locale: "fr" });
    await trash.next();
    if ((await trash.next())[0]?.id !== "late-trash") throw Error("missing late trashed row");
    const recorded = q.observations.at(-1).subresources;
    if (recorded.length !== 1 || !recorded[0].startsWith("editorial/"))
      throw Error("expected only collection draft access");
    const visible = await facet.verifyObserverAccess(
      [
        { id: "reader", verifier: readerChecks },
        { id: "viewer", verifier: viewerChecks },
      ],
      recorded,
    );
    if (
      !visible.allowedObserverIds.includes("reader") ||
      visible.allowedObserverIds.includes("viewer")
    )
      throw Error("trash verification did not use each observer's account");
    if (mode === "MCP") await this.checkResources(pickerUser, specs);
    const reconnectAs = async (token, current) => {
      const reconnect = await user.reconnect();
      const rejected = await worker.fetch(
        new Request(reconnect.url, {
          method: "POST",
          headers: { Origin: url.origin },
          body: new URLSearchParams({ token: "ec_pat_viewer", replace: "yes" }),
        }),
        this.env,
        this.ctx,
      );
      const rejection = await rejected.text();
      if (
        !rejection.includes("read the selected card") ||
        rejection.includes("fake-reconnect") ||
        (await e.read()).fields.title !== current ||
        !(await user.describe()).grantedResourceTypeIds.includes("users")
      )
        throw Error("an unreadable personal token displaced the live account on reconnect");
      const staged = await worker.fetch(
        new Request(reconnect.url, {
          method: "POST",
          headers: { Origin: url.origin },
          body: new URLSearchParams({ site: "https://other.example.org", token, replace: "yes" }),
        }),
        this.env,
        this.ctx,
      );
      if (staged.status !== 200 || !(await staged.text()).includes("fake-reconnect"))
        throw Error("bad staged handoff");
      if ((await e.read()).fields.title !== current)
        throw Error("reconnect activated before confirmation");
      const stageId = await this.env.TEST.getByName("reconnect").stage();
      // Starting the next flow must leave the first handoff redeemable.
      await user.reconnect();
      await user.commitReconnect(stageId);
    };
    await reconnectAs("ec_pat_staged", "B");
    if (mode === "MCP") {
      if ((await e.read()).fields.title !== "C") throw Error("same-user reconnect failed");
      await reconnectAs("ec_pat_another", "C");
    }
    // The REST fixture withholds the profile. The MCP fixture changes user IDs.
    let blocked = false;
    try {
      await e.read();
    } catch (error) {
      blocked = error.message.includes("fresh binding");
    }
    if (!blocked) throw Error("old binding survived a change of identity");
    const fresh = await user.getGatekeeperClassFor(resourceUrl);
    const rebound = this.ctx.facets.get("rebound", () => ({ class: fresh.class }));
    using newSession = await rebound.startSession(new Queue());
    using current = await newSession.getEntry("one");
    await current.read();
    // A generic MCP handshake or media list cannot grant the Users card.
    // A rejected first attempt must leave this popup available for retry.
    const initial = await vendor.connectAccount(this.ctx.exports.Callback({}), {
      resourceTypeIds: ["users"],
    });
    const tryToken = async (auth, token) => {
      const response = await worker.fetch(
        new Request(auth.url, {
          method: "POST",
          headers: { Origin: new URL(auth.url).origin },
          body: new URLSearchParams({ site: "https://site.example.org:8443", token }),
        }),
        this.env,
        this.ctx,
      );
      return response.text();
    };
    const deniedUsers = await tryToken(initial, "ec_pat_viewer");
    if (!deniedUsers.includes("read the selected card") || deniedUsers.includes("/connect/handoff"))
      throw Error("accepted a media token for Users on first connect");
    if (!(await tryToken(initial, "ec_pat_example")).includes("/connect/handoff"))
      throw Error("could not retry a rejected Users token");
    // An analyze-only token can work with imports on the general card.
    // Explicitly adding Export still requires the exports inventory.
    await connect("ec_pat_analyzer", ["transfers", "import"]);
    const exportCard = await vendor.connectAccount(this.ctx.exports.Callback({}), {
      resourceTypeIds: ["transfers", "export"],
    });
    if (!(await tryToken(exportCard, "ec_pat_analyzer")).includes("read the selected card"))
      throw Error("accepted an analyze-only token for Export");
    const { user: onboarded } = await connect("ec_pat_media");
    const mediaTypes = "asset,media-folder,media-library";
    if ((await onboarded.describe()).grantedResourceTypeIds.toSorted().join() !== mediaTypes)
      throw Error("onboarding did not discover only readable media cards");
    const rotation = await onboarded.reconnect();
    const rotated = await worker.fetch(
      new Request(rotation.url, {
        method: "POST",
        headers: { Origin: url.origin },
        body: new URLSearchParams({ token: "ec_pat_rotated", replace: "yes" }),
      }),
      this.env,
      this.ctx,
    );
    if (!(await rotated.text()).includes("fake-reconnect"))
      throw Error("same-scope rotation failed");
    await onboarded.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
    if ((await onboarded.describe()).grantedResourceTypeIds.toSorted().join() !== mediaTypes)
      throw Error("rotation changed personal token access");
    const { user: mediaOnly } = await connect("ec_pat_viewer", ["asset"]);
    const photoUrl = "https://site.example.org:8443/_emdash/admin/media/assets/one";
    const pinned = await mediaOnly.getGatekeeperClassFor(photoUrl);
    const photoBinding = this.ctx.facets.get("media-only", () => ({ class: pinned.class }));
    for (const missing of ["users", "entry", "collection", "maintenance"]) {
      const expansion = await mediaOnly.ensureResources([missing]);
      const unsuccessful = await worker.fetch(
        new Request(expansion.url, {
          method: "POST",
          headers: { Origin: new URL(expansion.url).origin },
          body: new URLSearchParams({ token: "ec_pat_viewer", replace: "yes" }),
        }),
        this.env,
        this.ctx,
      );
      if (
        !(await unsuccessful.text()).includes("existing and requested resources") ||
        (await mediaOnly.describe()).grantedResourceTypeIds.join() !== "asset"
      )
        throw Error("personal token gained an unverified resource");
      using preserved = await photoBinding.startSession(new Queue());
      if ((await preserved.read()).filename !== "x.png")
        throw Error("failed personal token expansion broke the existing asset");
    }
    // Authorize A, open B, then confirm A before finishing B's handoff.
    const { user: expanding } = await connect("ec_pat_example", ["entry"]);
    const stage = async ({ url: consentUrl }) => {
      const response = await worker.fetch(
        new Request(consentUrl, {
          method: "POST",
          headers: { Origin: new URL(consentUrl).origin },
          body: new URLSearchParams({ token: "ec_pat_example", replace: "yes" }),
        }),
        this.env,
        this.ctx,
      );
      if (!(await response.text()).includes("fake-reconnect")) throw Error("missing staged grant");
      return this.env.TEST.getByName("reconnect").stage();
    };
    const first = await stage(await expanding.ensureResources(["collection"]));
    const second = await expanding.ensureResources(["asset"]);
    await expanding.commitReconnect(first);
    const stale = await stage(second);
    let blockedStale = false;
    try {
      await expanding.commitReconnect(stale);
    } catch {
      blockedStale = true;
    }
    const live = (await expanding.describe()).grantedResourceTypeIds;
    if (!blockedStale || !live.includes("collection") || live.includes("asset"))
      throw Error("overlapping grant replaced the current consent");
    await expanding.commitReconnect(await stage(await expanding.ensureResources(["asset"])));
    const finalGrants = (await expanding.describe()).grantedResourceTypeIds;
    if (!finalGrants.includes("collection") || !finalGrants.includes("asset"))
      throw Error("reopened consent lost a resource");
    await expanding.commitReconnect(await stage(await expanding.ensureResources(["maintenance"])));
    if (!(await expanding.describe()).grantedResourceTypeIds.includes("maintenance"))
      throw Error("adding Maintenance required full-text search");
    await expanding.commitReconnect(await stage(await expanding.ensureResources(["widget-area"])));
    if (!(await expanding.describe()).grantedResourceTypeIds.includes("widget-area"))
      throw Error("adding Widget Area buffered the complete inventory");
    const oauthAccount = async (
      resourceTypeIds,
      scopes,
      code,
      reconnect,
      extra = "settings:read",
    ) => {
      const o =
        reconnect ??
        (await vendor.connectAccount(this.ctx.exports.Callback({}), {
          resourceTypeIds,
        }));
      if (!reconnect && code === "asset-only") {
        const failure = await worker.fetch(
          new Request(o.url, {
            method: "POST",
            headers: { Origin: url.origin },
            body: new URLSearchParams({ site: "https://mistyped.example.org" }),
          }),
          this.env,
          this.ctx,
        );
        if (!(await failure.text()).includes("Could not connect"))
          throw Error("expected an editable form after OAuth discovery failed");
      }
      const redirect = await worker.fetch(
        new Request(o.url, {
          method: "POST",
          headers: { Origin: url.origin },
          body: new URLSearchParams({
            site: reconnect ? "https://mistyped.example.org" : "https://login.example.org",
            scope: extra,
            ...(reconnect && { replace: "yes" }),
          }),
        }),
        this.env,
        this.ctx,
      );
      // The form's page limits where its forms may go, so sign-in continues from a page.
      const next = (await redirect.text()).match(/<a id="continue" href="([^"]+)"/)?.[1];
      if (redirect.status !== 200 || redirect.headers.has("Location") || !next)
        throw Error("OAuth initiation failed " + redirect.status);
      const location = new URL(next.replaceAll("&amp;", "&"));
      const qargs = location.searchParams;
      if (
        !qargs.get("code_challenge") ||
        qargs.get("code_challenge_method") !== "S256" ||
        qargs.get("scope") !== scopes + " " + extra
      )
        throw Error("unexpected scopes or PKCE");
      const finish = new URL(qargs.get("redirect_uri"));
      finish.searchParams.set("state", qargs.get("state"));
      finish.searchParams.set("code", code);
      const oauth = await worker.fetch(new Request(finish), this.env, this.ctx);
      if (
        oauth.status !== 200 ||
        !(await oauth.text()).includes(reconnect ? "fake-reconnect" : "/connect/handoff")
      )
        throw Error("OAuth handoff failed " + oauth.status);
      const replay = await worker.fetch(new Request(finish), this.env, this.ctx);
      if (replay.status === 200 && (await replay.text()).includes("/connect/handoff"))
        throw Error("code replayed");
      if (reconnect) return;
      return this.ctx.exports.GatekeeperUserImpl({
        props: { accountObjectId: new URL(o.url).pathname.split("/").at(-2) },
      });
    };
    const oauthUser = await oauthAccount(
      ["asset", "users"],
      "media:read media:write admin",
      "asset-only",
    );
    // The Workshop opens the lead type even when only a sibling is granted.
    const media = await oauthUser.startResourceConfigurator("media-library");
    using mediaPicker = media.ui;
    const editablePhoto = await mediaPicker.selected(
      "https://login.example.org/_emdash/admin/media/assets/one",
    );
    const { class: editableClass } = await oauthUser.getGatekeeperClassFor(editablePhoto);
    const editable = this.ctx.facets.get("editable-asset", () => ({ class: editableClass }));
    if (
      !(await editable.getAutoApprovableActions()).some(
        (kind) => kind.tag === "emdash-asset-update",
      )
    )
      throw Error("missing editable asset pre-approval");
    let rejectedLibrary = false;
    try {
      await mediaPicker.selected("https://login.example.org/_emdash/admin/media");
    } catch {
      rejectedLibrary = true;
    }
    if (!rejectedLibrary) throw Error("asset-only account allowed the whole media library");
    for (const code of ["analyzer", "executor", "exporter"]) {
      const transferUser = await oauthAccount(
        ["transfers", "import", "export"],
        "transfer:export transfer:analyze transfer:execute",
        code,
      );
      const type = code === "exporter" ? "export" : "import";
      const expected = [type, "transfers"];
      if (
        (await transferUser.describe()).grantedResourceTypeIds.toSorted().join() !==
          expected.join() ||
        (await transferUser.ensureResources(expected)).url
      )
        throw Error("transfer access did not follow the consented scope");
      for (const id of expected) {
        const transferFrame = await transferUser.startResourceConfigurator(id);
        using picker = transferFrame.ui;
        const transferPage = await picker.browse(root);
        if (!transferPage.items.length) throw Error("empty transfer picker");
        if (id === "transfers") {
          const note = transferPage.items[0].subtitle;
          if (
            note.includes("Use a token") !== (code === "exporter" && mode === "REST") ||
            note.includes("Could not check") !== (code === "executor")
          )
            throw Error("misleading MCP transfer notice for " + code);
        }
      }
      const transferUrl = "https://login.example.org/_emdash/admin/transfer";
      const { class: transferClass } = await transferUser.getGatekeeperClassFor(transferUrl);
      const transferBinding = this.ctx.facets.get("transfer-" + code, () => ({
        class: transferClass,
      }));
      const tags = (await transferBinding.getAutoApprovableActions()).map((kind) => kind.tag);
      const staging = [
        "emdash-transfers-createimport",
        "emdash-import-uploadfile",
        "emdash-import-analyze",
      ];
      if (staging.some((tag) => tags.includes(tag) !== (code === "analyzer")))
        throw Error("offered staging without analysis permission");
      const transferQueue = new Queue();
      using transfers = await transferBinding.startSession(transferQueue);
      using stagedImport = await transfers.getImport("one");
      if (code !== "analyzer") {
        for (const attempt of [
          () => transfers.createImport(new Uint8Array([1])),
          () => stagedImport.uploadFile("records/entry/000000.ndjson", new Uint8Array([1])),
          () => stagedImport.analyze(),
        ]) {
          let refused = false;
          try {
            await attempt();
          } catch (error) {
            refused = error.message.includes("transfer:analyze");
          }
          if (!refused || transferQueue.actions.length)
            throw Error("unavailable staging action queued");
        }
        if (code === "executor") {
          await stagedImport.execute("package", "plan");
          if (transferQueue.actions.length !== 1)
            throw Error("execution-only import could not start");
        }
      }
      if (code === "analyzer") {
        await stagedImport.analyze();
        if (transferQueue.actions.length !== 1) throw Error("analysis was not queued");
        using plannedImport = await transfers.getImport("planned");
        const { settings, planDigest } = await plannedImport.plan();
        if (settings.title.package !== "New" || settings.title.target !== "Old")
          throw Error("import settings missing");
        const canonical = await plannedImport.canonicalPlan();
        if (
          !(canonical instanceof Uint8Array) ||
          new TextDecoder().decode(canonical) !==
            '{"decisions":{"siteTitle":"target"},"settings":{"tagline":{},"title":{"package":"New","target":"Old"}}}'
        )
          throw Error("missing canonical import bytes");
        await plannedImport.analyze({ planDigest, choices: { siteTitle: "package" } });
        if (
          transferQueue.actions.length !== 2 ||
          !transferQueue.actions[0].autoApprovable ||
          transferQueue.actions[1].autoApprovable ||
          transferQueue.observations.length !== 2 ||
          transferQueue.observations.some((observation) => !observation.containsRestrictedData)
        )
          throw Error("import reads and choice replacement require separate decisions");
        const expandTransfer = await transferUser.ensureResources(["export"]);
        const expansion = await worker.fetch(new Request(expandTransfer.url), this.env, this.ctx);
        const html = await expansion.text();
        if (html.includes('name="token"') || !html.includes("reconnect explicitly"))
          throw Error("offered OAuth expansion with a personal token");
        const pat = await worker.fetch(
          new Request(expandTransfer.url, {
            method: "POST",
            headers: { Origin: url.origin },
            body: new URLSearchParams({ token: "ec_pat_example", replace: "yes" }),
          }),
          this.env,
          this.ctx,
        );
        if (pat.status !== 400 || !(await pat.text()).includes("reconnect explicitly"))
          throw Error("accepted a personal token during OAuth expansion");
        await oauthAccount(
          [],
          "transfer:export transfer:analyze transfer:execute",
          "swapped",
          expandTransfer,
        );
        let refusedSwap = false;
        try {
          await transferUser.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
        } catch (error) {
          refusedSwap = error.message.includes("no longer covers");
        }
        if (
          !refusedSwap ||
          (await transferUser.describe()).grantedResourceTypeIds.includes("export")
        )
          throw Error("adding Export displaced import analysis access");
      }
    }
    const elevated = await oauthAccount(
      ["collection"],
      "content:read content:write schema:read",
      "optional-admin",
      undefined,
      "admin",
    );
    await oauthAccount(
      [],
      "content:read content:write schema:read media:read media:write",
      "dropped-admin",
      await elevated.ensureResources(["asset"]),
      "admin",
    );
    let lostAdmin = false;
    try {
      await elevated.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
    } catch (error) {
      lostAdmin = error.message.includes("no longer covers");
    }
    if (!lostAdmin || (await elevated.describe()).grantedResourceTypeIds.join() !== "collection")
      throw Error("adding Asset replaced the optional administration grant");
    const partial = await oauthAccount(
      ["asset", "schema"],
      "media:read media:write schema:read schema:write",
      "partial-schema",
    );
    if ((await partial.describe()).grantedResourceTypeIds.join() !== "asset")
      throw Error("partial schema permission granted the entire card");
    const addBylines = await partial.ensureResources(["bylines", "byline"]);
    const partialForm = await worker.fetch(new Request(addBylines.url), this.env, this.ctx);
    if (!(await partialForm.text()).includes("schema:read"))
      throw Error("partial schema permission hidden from expansion consent");
    await oauthAccount(
      [],
      "media:read media:write content:read content:write schema:read",
      "expanded-schema",
      addBylines,
    );
    await partial.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
    if (mode === "MCP") {
      const expanded = await partial.startResourceConfigurator("bylines");
      using expandedPicker = expanded.ui;
      const combined = await expandedPicker.browse(root);
      if (
        !combined.items.some((item) => item.id.endsWith("/admin/bylines")) ||
        !combined.notice?.includes("2 MiB") ||
        combined.nextCursor
      )
        throw Error("large author biography hid the directory");
      const searched = await expandedPicker.browse({ ...root, query: "alex" });
      if (!searched.items.some((item) => item.id.endsWith("/bylines/one")))
        throw Error("large MCP catalog hid individual bylines");
      const directory = await expandedPicker.browse(root, [
        specs.find((spec) => spec.id === "bylines").urlPattern,
      ]);
      if (directory.items.length !== 1 || !directory.items[0].id.endsWith("/admin/bylines"))
        throw Error("large MCP catalog hid the byline directory");
    }
    const addMenu = await partial.ensureResources(["menu"]);
    const nextForm = await worker.fetch(new Request(addMenu.url), this.env, this.ctx);
    if (
      (await partial.describe()).grantedResourceTypeIds.toSorted().join() !==
        "asset,byline,bylines" ||
      !(await nextForm.text()).includes("schema:read")
    )
      throw Error("omitted scope lost the carried permission on the next expansion");
    const admin = await oauthAccount(["users", "plugin-tools"], "admin mcp:tools", "admin-only");
    if (
      (await admin.describe()).grantedResourceTypeIds.join() !== "users" ||
      !(await admin.ensureResources(["plugin-tools"])).url
    )
      throw Error("admin implied plugin access");
    const editor = await oauthAccount(
      ["menu", "taxonomies", "layout"],
      "content:read taxonomies:manage content:write menus:manage",
      "writer",
    );
    if ((await editor.ensureResources(["menu", "taxonomies"])).url)
      throw Error("lost implicit editor permissions");
    const subscriber = await oauthAccount(
      ["collection", "entry", "media-library", "media-folder", "asset"],
      "content:read content:write schema:read media:read media:write",
      "subscriber",
    );
    if (
      (await subscriber.describe()).grantedResourceTypeIds.toSorted().join() !==
      "asset,entry,media-folder,media-library"
    )
      throw Error("read-only OAuth grant did not retain Entry and media");
    const mediaReaderFrame = await subscriber.startResourceConfigurator("media-library");
    using mediaReaderPicker = mediaReaderFrame.ui;
    const assets = (await mediaReaderPicker.browse(root)).items.find((item) => item.id === "asset");
    const photos = await mediaReaderPicker.browse({ ...root, parentId: assets.id, query: "Photo" });
    const photo = await mediaReaderPicker.selected(photos.items[0].id);
    const { class: assetClass } = await subscriber.getGatekeeperClassFor(photo);
    const assetBinding = this.ctx.facets.get("subscriber-asset", () => ({ class: assetClass }));
    const assetQueue = new Queue();
    if ((await assetBinding.getAutoApprovableActions()).length)
      throw Error("read-only media offered pre-approval");
    using readOnlyAsset = await assetBinding.startSession(assetQueue);
    if ((await readOnlyAsset.read()).filename !== "x.png") throw Error("missing read-only asset");
    let mediaDenied = false;
    try {
      await readOnlyAsset.update({ caption: "New caption" });
    } catch (error) {
      mediaDenied = String(error).includes("media:write");
    }
    if (!mediaDenied || assetQueue.actions.length) throw Error("read-only asset permitted a write");
    const readerFrame = await subscriber.startResourceConfigurator("collection");
    using readerPicker = readerFrame.ui;
    const parent = (await readerPicker.browse({ ...root, query: "posts" })).items[0];
    if (parent.selectable) throw Error("subscriber can bind a collection");
    const readerLeaf = (await readerPicker.browse({ ...root, parentId: parent.id })).items[0];
    const chosen = await readerPicker.selected(readerLeaf.id);
    const { class: readerClass } = await subscriber.getGatekeeperClassFor(chosen);
    const readerBinding = this.ctx.facets.get("subscriber", () => ({ class: readerClass }));
    const readerQueue = new Queue();
    if ((await readerBinding.getAutoApprovableActions()).length)
      throw Error("read-only Entry offered pre-approval");
    using published = await readerBinding.startSession(readerQueue);
    if ((await published.read()).status !== "published") throw Error("missing published Entry");
    let writeDenied = false;
    try {
      await published.postComment({
        body: "Test",
        authorName: "Test",
        authorEmail: "visitor@example.org",
      });
    } catch (error) {
      writeDenied = String(error).includes("content:write");
    }
    if (!writeDenied || readerQueue.actions.length)
      throw Error("read-only Entry permitted a write");
    const writer = await oauthAccount(
      ["collection", "entry"],
      "content:read content:write schema:read",
      "writer",
    );
    if ((await writer.describe()).grantedResourceTypeIds.length !== 2)
      throw Error("editorial grant needs schema");
    const writerFrame = await writer.startResourceConfigurator("collection");
    using writerPicker = writerFrame.ui;
    const ownCollection = (await writerPicker.browse({ ...root, query: "posts" })).items[0].id;
    const ownEntry = (await writerPicker.browse({ ...root, parentId: ownCollection })).items[0].id;
    for (const link of [ownCollection, ownEntry]) {
      const { class: writerClass } = await writer.getGatekeeperClassFor(link);
      const binding = this.ctx.facets.get("writer-" + link, () => ({ class: writerClass }));
      const queue = new Queue();
      using owner = await binding.startSession(queue);
      using article = link === ownCollection ? await owner.getEntry("one") : null;
      const handle = article ?? owner;
      const before = await handle.read();
      if (article) {
        using discussion = await article.discussion();
        let refusedAnchor = false;
        try {
          using _unexpected = await discussion.start("Review", {
            anchor: { type: "block", field: "body", blockKey: "a" },
          });
        } catch {
          refusedAnchor = true;
        }
        if (!refusedAnchor || queue.actions.length)
          throw Error("allowed a block anchor without a revision");
        let refusedDraft = false;
        try {
          await article.postComment({
            authorName: "Reader",
            authorEmail: "reader@example.org",
            body: "Hello",
          });
        } catch {
          refusedDraft = true;
        }
        if (!refusedDraft || queue.actions.length)
          throw Error("visitor comment allowed on a draft");
        await article.update(before.revision, { fields: { title: "New title" } });
        if (queue.actions[0].autoApprovable) throw Error("unverified field scope needs review");
      } else {
        for (const attempt of [
          () => owner.update(before.revision, { fields: { title: "Outside scope" } }),
          () => owner.update(before.revision, { slug: "outside-scope" }),
          () => owner.publish(before.revision),
        ]) {
          let refused = false;
          try {
            await attempt();
          } catch {
            refused = true;
          }
          if (!refused || queue.actions.length) throw Error("single entry queued an edit");
        }
        await owner.postComment({
          authorName: "Reader",
          authorEmail: "reader@example.org",
          body: "Hello",
        });
        if (queue.actions.length !== 1 || queue.actions[0].autoApprovable !== false)
          throw Error("visitor comment missing approval");
        await binding.rejectAction(queue.actions[0].id);
        continue;
      }
      await approve(binding, queue.actions[0].id);
      const saved = await handle.read();
      if (saved.title !== "New title") throw Error("content-only edit failed");
      await article.update(saved.revision, { slug: "edited" });
      await approve(binding, queue.actions[1].id);
      if ((await handle.read()).slug !== "edited") throw Error("collection slug edit failed");
    }
    if ((await oauthUser.describe()).grantedResourceTypeIds.join() !== "asset")
      throw Error("reported scopes withheld by provider");
    if ((await oauthUser.ensureResources(["asset"])).url) throw Error("already granted");
    const expand = await oauthUser.ensureResources(["users"]);
    if (!expand.url || (await oauthUser.describe()).grantedResourceTypeIds.includes("users"))
      throw Error("grant expansion was not staged");
    const warning = await worker.fetch(new Request(expand.url), this.env, this.ctx);
    const text = await warning.text();
    if (
      !text.includes("Reconnecting will stop") ||
      !text.includes("Connect new account") ||
      !text.includes('name="replace" value="yes" required')
    )
      throw Error("missing warning before replacing an unverified connection");
    const refused = await worker.fetch(
      new Request(expand.url, {
        method: "POST",
        headers: { Origin: url.origin },
        body: new URLSearchParams({ scope: "settings:read" }),
      }),
      this.env,
      this.ctx,
    );
    if (
      refused.status !== 200 ||
      !(await refused.text()).includes("Reconnecting will stop") ||
      (await oauthUser.describe()).grantedResourceTypeIds.join() !== "asset"
    )
      throw Error("unconfirmed expansion displaced a working connection");
    const mediaScopes = "media:read media:write admin";
    await oauthAccount([], mediaScopes, "narrowed", await oauthUser.ensureResources(["users"]));
    let refusedGrant = false;
    try {
      await oauthUser.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
    } catch (error) {
      refusedGrant = error.message.includes("no longer covers");
    }
    if (!refusedGrant || (await oauthUser.describe()).grantedResourceTypeIds.join() !== "asset")
      throw Error("narrowed expansion replaced live grant");
    await oauthAccount([], mediaScopes, "unchanged", await oauthUser.ensureResources(["users"]));
    let unchanged = false;
    try {
      await oauthUser.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
    } catch (error) {
      unchanged = error.message.includes("No requested resource was added");
    }
    if (!unchanged) throw Error("an empty expansion replaced the active grant");
    using original = await editable.startSession(new Queue());
    if ((await original.read()).filename !== "x.png")
      throw Error("an empty expansion broke an existing binding");
    await oauthAccount([], mediaScopes, "displaced", await oauthUser.reconnect());
    const again = await oauthUser.reconnect();
    const form = await worker.fetch(new Request(again.url), this.env, this.ctx);
    if (!(await form.text()).includes('value="settings:read" checked'))
      throw Error("OAuth reconnect lost selected scopes");
    await oauthAccount(["asset", "users"], "media:read media:write admin", "replacement", again);
    const readPhoto = async (name) => {
      const bound = await oauthUser.getGatekeeperClassFor(editablePhoto);
      const binding = this.ctx.facets.get(name, () => ({ class: bound.class }));
      using assetSession = await binding.startSession(new Queue());
      return (await assetSession.read()).filename;
    };
    if ((await readPhoto("before-confirmation")) !== "x.png")
      throw Error("premature OAuth replacement");
    await oauthUser.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
    if ((await readPhoto("after-confirmation")) !== "replacement.png")
      throw Error("lost replacement grant");
    await oauthAccount([], mediaScopes, "unconfirmed", await oauthUser.reconnect());
    await oauthUser.revoke();
    const limited = await oauthAccount(
      ["asset", "users"],
      "media:read media:write admin",
      "pat-switch",
    );
    if ((await limited.describe()).grantedResourceTypeIds.join() !== "asset")
      throw Error("expected limited consent");
    const { url: replaceUrl } = await limited.reconnect();
    const replaced = await worker.fetch(
      new Request(replaceUrl, {
        method: "POST",
        headers: { Origin: new URL(replaceUrl).origin },
        body: new URLSearchParams({ token: "ec_pat_viewer", replace: "yes" }),
      }),
      this.env,
      this.ctx,
    );
    if (!(await replaced.text()).includes("fake-reconnect"))
      throw Error("personal token had to cover a denied OAuth card");
    await limited.commitReconnect(await this.env.TEST.getByName("reconnect").stage());
    if ((await limited.describe()).grantedResourceTypeIds.join() !== "asset")
      throw Error("personal token acquired a denied OAuth card");
    await limited.revoke();
    return {
      reconnected: true,
      oauth: true,
      types: specs.length,
      observations: q.observations.length,
      actions: q.actions.length,
      read: row.fields.title,
      denied,
      verified: true,
    };
  }
}
export default worker;
