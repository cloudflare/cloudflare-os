import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { type Grant, parseGrant, resources } from "./resources";
import { entry, modelPath, asset, collectionPath } from "./access";
import { lookup, record, transfer } from "./reads";
import { type Source, ProviderError, plugins, str, rows, segment, obj, type Data } from "./wire";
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
      ref.collectionId = str(record(await api.get(modelPath(ref.id))).id);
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
      ref.pin = str(item.id);
      break;
    }
    case "PluginTools":
      grant.tools = Object.fromEntries((await plugins(api, names)).map((x) => [x.name, x.hash]));
      break;
  }
  return grant;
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
    if (kind === "PluginTools") {
      const p = new URLSearchParams();
      for (const name of value.split(",")) p.append("tool", decodeURIComponent(name));
      value = resource.urlPattern.replace("https://*", this.#api.origin) + "#" + p;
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
    return parsed.url;
  }
  async choices(
    query: string,
    acceptedPatterns?: string[],
  ): Promise<{ value: string; title: string; subtitle?: string }[]> {
    const members = resources.filter(
      (r) =>
        r.card === this.#choice.card &&
        this.#granted.includes(r.resource.id) &&
        (!acceptedPatterns || acceptedPatterns.includes(r.resource.urlPattern)),
    );
    if (members.length === 0) return [];
    if (members.length === 1) return this.#options(members[0], query);
    // A site may offer only a subset of the card's operations (e.g. no MCP).
    const groups = await Promise.allSettled(
      members.map(async (member) => {
        const choices = await this.#options(member, query);
        return choices.map((choice) => ({
          ...choice,
          subtitle: [member.resource.title, choice.subtitle].filter(Boolean).join(" · "),
        }));
      }),
    );
    const choices = groups.flatMap((group) => (group.status === "fulfilled" ? group.value : []));
    if (!choices.length) {
      const failed = groups.find((group) => group.status === "rejected");
      if (failed) throw failed.reason;
    }
    return choices;
  }
  async #options(choice: (typeof resources)[number], query: string) {
    const api = this.#api;
    const { kind, path, resource } = choice;
    const root = api.origin + "/_emdash/admin";
    if (kind === "PluginTools")
      return (await plugins(api)).map((tool) => ({
        value: encodeURIComponent(tool.name),
        title: tool.name,
        subtitle: tool.description?.slice(0, 160),
      }));
    if (!path.includes(":")) {
      let note = resource.description;
      if (kind === "Bylines" || kind === "Site" || kind === "Transfers") {
        const tools = await api.tools().catch(() => []);
        if (kind === "Bylines" && !tools.some((t) => t.name === "byline_list"))
          throw new Error("This connection needs the EmDash MCP byline tools.");
        if (kind === "Site" && !tools.some((t) => t.name === "content_get"))
          note += " MCP is unavailable. Markdown reads, history and bylines may be unavailable.";
        if (kind === "Transfers" && !tools.some((t) => t.name === "site_export_start"))
          note += " Site review through MCP is unavailable. Use a token with transfer scopes.";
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
      const subtitle = [collection, id, x.locale, x.state].filter(Boolean).join(" · ");
      if ((title + " " + subtitle).toLowerCase().includes(query.toLowerCase()))
        options.push({ value, title, subtitle });
    };
    if (kind === "Entry") {
      // Public search ignores bearer credentials. Search inside collections
      // so EmDash applies the editor's draft permissions. Limit concurrency
      // and stop once the autocomplete has enough matches.
      const catalog = rows((await api.get("schema/collections")).items);
      const collections = query ? catalog : catalog.slice(0, 6);
      for (let i = 0; i < collections.length && options.length < 40; i += 4) {
        const batch = await Promise.all(
          collections.slice(i, i + 4).map(async (model) => {
            const collection = str(model.slug);
            const page = await api
              .get(collectionPath(collection), {
                q: query || undefined,
                limit: query ? 40 : 8,
              })
              .catch((error) => {
                if (error instanceof ProviderError && [403, 404].includes(error.status))
                  return { items: [] };
                throw error;
              });
            return {
              collection,
              items: rows(page.items),
              titleField: str(model.titleField || "title"),
            };
          }),
        );
        for (const { collection, items, titleField } of batch) {
          for (const item of items) {
            const data = obj(item.data);
            add(item.id, { ...item, title: data[titleField] ?? data.title }, collection);
          }
        }
      }
      return options.slice(0, 40);
    }
    const list =
      kind === "Byline"
        ? await api.tool("byline_list", { search: query || undefined })
        : await api.get(
            kind === "Collection" || kind === "CollectionModel"
              ? "schema/collections"
              : kind === "Asset"
                ? "media"
                : kind === "MediaFolder"
                  ? "media/folders"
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
      add(id, x);
    }
    return options;
  }
}
