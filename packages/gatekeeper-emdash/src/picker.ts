import type {
  ConfiguratorUIHierarchyPage,
  ConfiguratorUIHierarchyRequest,
} from "@gadgets/configurator-ui";
import { RpcTarget } from "cloudflare:workers";
import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { validateRpc } from "capnweb-validate";
import { type Grant, parseGrant, resources } from "./resources";
import {
  entry,
  bylinePage,
  bylineProbe,
  canGet,
  sizedPage,
  modelPath,
  taxonomyGroup,
  asset,
  collectionPath,
} from "./access";
import { lookup, record, transfer } from "./reads";
import { entryTitle } from "./simulation";
import {
  type Source,
  digest,
  ProviderError,
  supports,
  str,
  rows,
  segment,
  supportsResourceKey,
  obj,
  type Data,
} from "./wire";
import type { PickerApi } from "./configurator/picker-types";

const paths = {
  Menu: "menus",
  WidgetArea: "widget-areas",
  Section: "sections",
  BlockType: "schema/block-types",
  Taxonomy: "taxonomies",
};

export async function pinGrant(api: Source, parsed: ReturnType<typeof parseGrant>): Promise<Grant> {
  const { kind, names, url } = parsed;
  const ref = { ...parsed.ref };
  const grant: Grant = { origin: api.origin, ref, url };
  switch (kind) {
    case "Collection":
    case "CollectionModel":
      try {
        // Check existence. EmDash has no ID precondition on collection
        // writes, so the picker grants the explicitly selected slug.
        str(record(await api.get(modelPath(ref.id))).id);
      } catch (error) {
        // Editorial users may lack permission to inspect schema.
        if (kind !== "Collection" || !(error instanceof ProviderError && error.status === 403))
          throw error;
        if (!(await canGet(api, collectionPath(ref.id), { limit: 1 }))) throw error;
      }
      break;
    case "Entry": {
      const { item } = await entry(api, ref);
      if (item.locale) ref.locale = str(item.locale);
      break;
    }
    case "Export":
    case "Import":
      await lookup(api, grant, ref, "status");
      break;
    case "MediaFolder":
    case "Byline": {
      const d =
        kind === "Byline"
          ? await api.tool("byline_get", { id: ref.id })
          : await api.get("media/folders/" + segment(ref.id));
      if (record(d).id !== ref.id) throw new Error("Select an existing EmDash resource.");
      break;
    }
    case "Asset":
      await asset(api, ref);
      break;
    case "Menu":
    case "Section":
    case "WidgetArea":
    case "BlockType":
    case "Taxonomy": {
      const item = record(
        await api.get(paths[kind] + "/" + segment(ref.id), { locale: ref.locale }),
      );
      if (ref.locale && item.locale !== ref.locale) throw new Error("Select an existing locale.");
      ref.pin = kind === "Taxonomy" ? taxonomyGroup(item) : str(item.id);
      break;
    }
    case "PluginTools": {
      // An unchanged rename skips binding. A new grant, including one
      // requested through an agent-provided URL, must pin its definitions.
      if (!parsed.version) throw new Error("Reselect the plugin tools to connect this resource.");
      const tools = Object.fromEntries(
        (await api.plugins(names, "pin")).map((x) => [x.name, x.hash]),
      );
      // Verify in URL order even if the catalog was reordered.
      if (parsed.pins) {
        for (const [i, name] of names.entries()) {
          if (parsed.pins[i] !== tools[name])
            throw new Error("The plugin definition changed. Reselect " + name + ".");
        }
      } else if (parsed.version !== (await digest(names.map((name) => [name, tools[name]])))) {
        throw new Error("The selected plugin definitions changed. Reselect the plugin tools.");
      }
      grant.tools = tools;
      break;
    }
  }
  return grant;
}

// A plugin schema can exceed the catalog budget even on a site that
// serves the built-in byline directory. Probe with the requested page.
async function pickerBylines(api: Source, params: Data, limit: number) {
  try {
    return await bylinePage(api, params, limit);
  } catch (error) {
    if (error instanceof ResponseTooLargeError || error instanceof ProviderError) throw error;
    throw new Error(
      "Could not load author credits. Check the EmDash MCP byline tools and try again.",
      { cause: error },
    );
  }
}

/** These endpoints return their whole inventory. Page after filtering for this card. */
function inventoryPage(items: ConfiguratorUIHierarchyPage["items"], cursor: string | null) {
  const offset = cursor === null ? 0 : Number(cursor);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid inventory page.");
  const end = offset + 50;
  return { items: items.slice(offset, end), nextCursor: end < items.length ? String(end) : null };
}

@validateRpc()
export class Picker extends RpcTarget implements PickerApi {
  #api: Source;
  #choice: (typeof resources)[number];
  #granted: string[];
  constructor(api: Source, choice: (typeof resources)[number], granted: string[]) {
    super();
    this.#granted = granted;
    this.#api = api;
    this.#choice = choice;
  }
  async selected(value: string) {
    const { kind, resource } = this.#choice;
    // An unchanged prefill is already a URL. Preserve it exactly, even
    // when a tool is unavailable, so a rename cannot rebind the resource.
    const changed = kind === "PluginTools" && !value.startsWith("https://");
    if (changed) {
      const p = new URLSearchParams();
      const pins = [];
      for (const id of value.split(",")) {
        const [name, hash] = id.split(":");
        if (!hash) throw new Error("Reselect all plugin tools to edit this older selection.");
        p.append("tool", decodeURIComponent(name));
        pins.push(hash);
      }
      p.set("version", "v2." + pins.join("."));
      value = this.#api.origin + "/_emdash/admin/" + this.#choice.path + "#" + p;
    }
    const parsed = parseGrant(value, this.#api.origin);
    if (
      !resources.some(
        (r) =>
          r.kind === parsed.kind &&
          r.card === this.#choice.card &&
          this.#granted.includes(r.resource.id),
      )
    )
      throw new Error("Choose " + resource.title + " on the connected site.");
    if (changed) await pinGrant(this.#api, parsed);
    return parsed.kind === "PluginTools" ? value : parsed.url;
  }
  #members(acceptedPatterns?: string[]) {
    return resources.filter(
      (r) =>
        r.card === this.#choice.card &&
        this.#granted.includes(r.resource.id) &&
        (!acceptedPatterns || acceptedPatterns.includes(r.resource.urlPattern)),
    );
  }
  #titles = new Map<string, string>();
  async browse(
    { parentId, query, cursor }: ConfiguratorUIHierarchyRequest,
    acceptedPatterns?: string[],
  ): Promise<ConfiguratorUIHierarchyPage> {
    const members = this.#members(acceptedPatterns);
    if (!members.length) return { items: [] };
    const card = this.#choice.card;
    if (card === "PluginTools") {
      const search = query.trim().toLowerCase();
      const offset = cursor === null ? 0 : Number(cursor);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid plugin tool page.");
      const matches = await this.#api.pluginPage(search, offset);
      const items = matches.slice(0, 50).map((tool) => ({
        id: encodeURIComponent(tool.name) + ":" + tool.hash,
        title: tool.name,
        subtitle: tool.description?.slice(0, 160),
        selectable: !tool.unavailable,
        unselectableReason: tool.unavailable,
        kind: "leaf" as const,
      }));
      return {
        items,
        nextCursor: matches.length > items.length ? String(offset + items.length) : null,
      };
    }
    if (card === "MediaLibrary") {
      const base = this.#api.origin + "/_emdash/admin/";
      const directories = members.filter((member) => member.kind !== "MediaLibrary");
      const library = members.find((member) => member.kind === "MediaLibrary");
      if (parentId === "root" && (library || directories.length > 1)) {
        return {
          items: [
            ...(library
              ? [
                  {
                    id: base + library.path,
                    title: library.resource.title,
                    subtitle: library.resource.description,
                    kind: "leaf" as const,
                  },
                ]
              : []),
            ...directories.map(({ kind, resource }) => ({
              id: resource.id,
              title: kind === "Asset" ? "Assets" : "Folders",
              kind: "container" as const,
              selectable: false,
            })),
          ],
          notice: query && directories.length ? "Open Assets or Folders to search by name." : "",
        };
      }
      const view = directories.find(
        ({ resource }) =>
          resource.id === parentId || (parentId === "root" && directories.length === 1),
      );
      if (!view) throw new Error("Choose an available media view.");
      const assets = view.kind === "Asset";
      const data = await this.#api.get(assets ? "media" : "media/folders", {
        q: query.trim() || undefined,
        cursor,
        limit: 50,
      });
      const nextCursor = data.nextCursor ? str(data.nextCursor) : null;
      if (nextCursor && cursor === nextCursor) throw new Error("EmDash repeated a media page.");
      return {
        items: rows(data.items)
          .filter((row) => supportsResourceKey(row.id))
          .map((row) => ({
            id: base + view.path.replace(":id", segment(row.id)),
            title: String((assets ? row.filename : row.name) || row.id),
            subtitle: str(row.id),
            kind: "leaf" as const,
          })),
        nextCursor,
        notice: assets ? "" : "Search folders by name.",
      };
    }
    if (card === "Bylines" && members.some((member) => member.kind === "Byline")) {
      const directory = members.find((member) => member.kind === "Bylines");
      const base = this.#api.origin + "/_emdash/admin/bylines";
      const data = await pickerBylines(
        this.#api,
        {
          search: query.trim() || undefined,
          cursor: cursor ?? undefined,
        },
        50,
      ).catch((error: unknown) => {
        if (error instanceof ResponseTooLargeError) return undefined;
        throw error;
      });
      const nextCursor = data?.nextCursor ? str(data.nextCursor) : null;
      if (nextCursor && nextCursor === cursor) throw new Error("EmDash repeated a byline page.");
      const items = rows(data ? data.items : [])
        .filter((row) => supportsResourceKey(row.id))
        .map((row) => ({
          id: base + "/" + segment(row.id),
          title: str(row.displayName || row.slug || row.id),
          subtitle: [row.slug, row.locale, row.id].filter(Boolean).join(" · "),
          kind: "leaf" as const,
        }));
      if (directory && (!data || (!cursor && !query.trim())))
        items.unshift({
          id: base,
          title: directory.resource.title,
          subtitle: directory.resource.description,
          kind: "leaf",
        });
      return {
        items,
        nextCursor,
        notice: data
          ? undefined
          : "An author credit exceeds the 2 MiB preview limit. Search by name or slug for another credit or choose Use a link.",
      };
    }
    if (card === "Section" || card === "Import" || card === "Export") {
      const section = card === "Section";
      const data = section
        ? await sizedPage(this.#api, "sections", { search: query.trim() || undefined, cursor }, 50)
        : await this.#api.get(transfer + (card === "Import" ? "imports" : "exports"), {
            cursor,
            limit: 50,
          });
      const nextCursor = data.nextCursor ? str(data.nextCursor) : null;
      if (nextCursor && nextCursor === cursor) throw new Error("EmDash repeated a page.");
      return {
        items: rows(data.items).flatMap((item) => {
          const key = section ? item.slug : (item.id ?? item.operationId);
          if (!supportsResourceKey(key)) return [];
          const title = section ? str(item.title || key) : key;
          const subtitle = section ? key : String(item.state ?? "");
          if (
            !section &&
            !(title + " " + subtitle).toLowerCase().includes(query.trim().toLowerCase())
          )
            return [];
          return [
            {
              id:
                this.#api.origin +
                "/_emdash/admin/" +
                this.#choice.path.replace(":id", segment(key)),
              title,
              subtitle,
              kind: "leaf" as const,
            },
          ];
        }),
        nextCursor,
        notice: query && !section && nextCursor ? "Load more to search the next page." : "",
      };
    }
    if (this.#choice.card !== "Collection") {
      const { choices, notice } = await this.#choices(query, members);
      return {
        ...inventoryPage(
          choices.map(({ value, title, subtitle }) => ({
            id: value,
            title,
            subtitle,
            kind: "leaf",
          })),
          cursor,
        ),
        notice,
      };
    }
    const collection = members.some((m) => m.kind === "Collection");
    const entries = members.some((m) => m.kind === "Entry");
    const api = this.#api;
    const matches = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase());
    if (parentId === "root") {
      let models: Data[];
      let notice: string | undefined;
      try {
        models = rows((await api.get("schema/collections")).items);
      } catch (error) {
        if (
          !(error instanceof ResponseTooLargeError) &&
          !(error instanceof ProviderError && error.status === 403)
        )
          throw error;
        // Authors may know a slug even when they cannot list the schema.
        const slug = query.trim();
        notice =
          (error instanceof ResponseTooLargeError ? "The collection list is too large. " : "") +
          "Enter the exact collection slug, such as posts, or use a link.";
        models = /^[a-zA-Z0-9_-]+$/.test(slug) ? [{ slug }] : [];
      }
      const items = models.flatMap((model) => {
        const slug = model.slug;
        if (!supportsResourceKey(slug)) return [];
        const title = str(model.label || slug);
        if (!matches(title + " " + slug)) return [];
        if (model.titleField) this.#titles.set(slug, str(model.titleField));
        const scope = "Edit all entries at this slug, including in a replacement collection.";
        return [
          {
            id: api.origin + "/_emdash/admin/content/" + segment(slug),
            title,
            subtitle: entries ? slug : slug + " · " + scope,
            kind: entries ? ("container" as const) : ("leaf" as const),
            selectable: collection,
            choice: { subtitle: scope },
          },
        ];
      });
      return { notice, ...inventoryPage(items, cursor) };
    }
    const parent = parseGrant(parentId, api.origin);
    if (!entries || parent.kind !== "Collection") throw new Error("Choose a collection.");
    const slug = str(parent.ref.id);
    const titleField = this.#titles.get(slug) ?? "title";
    // The provider applies q before overlaying saved revisions. Match the
    // displayed values on this page and let the user request the next one.
    const page = await sizedPage(api, collectionPath(slug), { cursor }, 8);
    const items = rows(page.items).flatMap((item) => {
      if (!supportsResourceKey(item.id)) return [];
      const data = obj(item.data);
      const title = entryTitle(data, item.slug, titleField) ?? str(item.id);
      const subtitle = [item.id, item.locale, item.status].filter(Boolean).join(" · ");
      return matches(title + " " + subtitle)
        ? [
            {
              id: parent.url + "/" + segment(item.id),
              title,
              subtitle,
              kind: "leaf" as const,
              path: [{ id: parent.url, title: slug, selectable: collection }],
            },
          ]
        : [];
    });
    const nextCursor = page.nextCursor ? str(page.nextCursor) : null;
    if (nextCursor && nextCursor === cursor) throw new Error("EmDash repeated a page.");
    return {
      items,
      nextCursor,
      notice: query && nextCursor ? "Load more to search the next page." : "",
    };
  }
  async #choices(query: string, members: (typeof resources)[number][]) {
    // Preserve usable choices and tell the user which inventories are missing.
    const groups = await Promise.allSettled(members.map((member) => this.#options(member, query)));
    const notices: string[] = [];
    const choices = groups.flatMap((group, index) => {
      const member = members[index];
      if (group.status === "fulfilled") {
        if (members.length === 1) return group.value;
        return group.value.map((choice) => ({
          ...choice,
          subtitle: [member.resource.title, choice.subtitle].filter(Boolean).join(" · "),
        }));
      }
      const oversized = group.reason instanceof ResponseTooLargeError;
      if (members.length === 1 && !oversized) throw group.reason;
      const label = member.resource.title;
      const reason = oversized ? " list is too large." : " list could not be loaded.";
      const bySlug = member.kind === "BlockType" || member.kind === "CollectionModel";
      const path = member.path
        .replace(":id", bySlug ? "SLUG" : "NAME")
        .replace(":locale", "LOCALE");
      const url = this.#api.origin + "/_emdash/admin/" + path;
      const hint = bySlug
        ? "the exact slug"
        : member.kind === "Menu"
          ? "the menu name and locale"
          : "the exact name";
      notices.push(
        "The " + label + reason + " Select “Use a link” and paste " + url + " using " + hint + ".",
      );
      return [];
    });
    return { choices, notice: notices.join(" ") || undefined };
  }
  async #options(choice: (typeof resources)[number], query: string) {
    const api = this.#api;
    const { kind, path, resource } = choice;
    const root = api.origin + "/_emdash/admin";
    if (!path.includes(":")) {
      let note = resource.description;
      if (kind === "Bylines") await pickerBylines(api, bylineProbe(), 1);
      if (kind === "Site") {
        const tools = await api.tools("content_get").catch(() => undefined);
        if (tools && !tools.some((t) => t.name === "content_get"))
          note += " The MCP content tool is unavailable. Markdown reads may be unavailable.";
      }
      if (kind === "Transfers") {
        const review = await supports(api, "site_export_start").catch(() => undefined);
        if (review === false)
          note +=
            " Export review through MCP is unavailable. Use a token with transfer:export to start an export.";
        if (review === undefined)
          note += " Could not check MCP export review availability. Try again later.";
      }
      return [
        {
          value: root + (path ? "/" + path : ""),
          title: resource.title + " · " + new URL(api.origin).host,
          subtitle: note,
        },
      ];
    }
    const options: { value: string; title: string; subtitle: string }[] = [];
    const add = (id: unknown, x: Data, collection?: string) => {
      const value =
        root +
        "/" +
        path.replace(/:(id|locale|collection)/g, (_, k: string) =>
          segment(k === "id" ? id : k === "locale" ? x.locale : (collection ?? x.slug)),
        );
      const title = String(
        x.label ?? x.title ?? x.displayName ?? x.filename ?? x.name ?? x.slug ?? id,
      );
      const subtitle = [
        collection,
        id,
        x.locale,
        x.state,
        kind === "CollectionModel" && "Applies to any replacement at this slug.",
      ]
        .filter(Boolean)
        .join(" · ");
      if ((title + " " + subtitle).toLowerCase().includes(query.toLowerCase()))
        options.push({ value, title, subtitle });
    };
    const list = await api.get(
      kind === "Collection" || kind === "CollectionModel"
        ? "schema/collections"
        : kind === "Import"
          ? transfer + "imports"
          : kind === "Export"
            ? transfer + "exports"
            : paths[kind as keyof typeof paths],
      { q: query || undefined, limit: 50 },
    );
    for (const x of rows(list.items ?? list.taxonomies)) {
      const id = ["Collection", "CollectionModel", "BlockType", "Section"].includes(kind)
        ? x.slug
        : ["Taxonomy", "Menu", "WidgetArea"].includes(kind)
          ? x.name
          : x.id;
      if (!supportsResourceKey(id) || (kind === "Menu" && !supportsResourceKey(x.locale))) continue;
      add(id, x);
    }
    return options;
  }
}
