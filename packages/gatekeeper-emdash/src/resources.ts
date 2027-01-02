import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import { validateCustomEndpoint } from "@gadgets/mcp-shared/endpoint";
import { supportsResourceKey } from "./wire";

const definitions = {
  Site: ["", "Editorial site", "Content, media, bylines, taxonomy and layout."],
  Collection: [
    "content/:collection",
    "Collection by slug",
    "Edit entries at this slug, including in any collection that replaces the current one.",
  ],
  Entry: [
    "content/:collection/:id",
    "Entry",
    "Review one article or page by ID. Open it through a collection to edit or publish.",
  ],
  MediaLibrary: ["media", "Media library", "Organize assets and folders."],
  MediaFolder: [
    "media/folders/:id",
    "Media folder",
    "Browse and upload files in one folder, rename it or remove it.",
  ],
  Asset: [
    "media/assets/:id",
    "Media asset",
    "Read a file, edit its metadata or delete it. Replacing image bytes requires the media library.",
  ],
  Bylines: ["bylines", "Bylines", "Manage the directory of author credits."],
  Byline: ["bylines/:id", "Author credit", "Manage a single byline."],
  Taxonomies: ["taxonomies", "Taxonomies", "Manage classifications and terms."],
  Taxonomy: [
    "taxonomies/:id",
    "Taxonomy",
    "Read one term tree and its translations. Use Taxonomies for edits.",
  ],
  Layout: ["layout", "Layout", "Menus, reusable sections and widget areas."],
  Menu: ["menus/:id/:locale", "Menu", "Read one localized menu. Use Layout to edit menus."],
  Section: ["sections/:id", "Section", "Read one reusable section. Use Layout to edit sections."],
  WidgetArea: [
    "widget-areas/:id",
    "Widget area",
    "Read one widget area. Use Layout to edit widgets.",
  ],
  Schema: ["schema", "Schema", "Manage collections, fields and block definitions."],
  CollectionModel: [
    "schema/collections/:id",
    "Collection model by slug",
    "Configure fields at this slug, including in any collection that replaces the current one.",
  ],
  BlockType: ["schema/block-types/:id", "Block type", "Manage a reusable block and its versions."],
  Moderation: ["comments", "Moderation", "Review visitor comments and moderate submissions."],
  Administration: [
    "settings",
    "Administration",
    "Manage site settings, users, redirects and maintenance.",
  ],
  Redirects: ["redirects", "Redirects", "Manage routing rules and missing-page logs."],
  Users: ["users", "Users", "Manage site membership and signup domains."],
  Maintenance: [
    "maintenance",
    "Maintenance",
    "Inspect site-wide asset usage and operate search and media indexes.",
  ],
  Transfers: ["transfer", "Site transfers", "Import and export site packages."],
  Export: ["transfer/exports/:id", "Export", "Inspect, advance and download one export."],
  Import: ["transfer/imports/:id", "Import", "Inspect and run one staged import."],
  PluginTools: ["plugins/tools", "Plugin tools", "Call only the chosen plugin tools."],
} as const;

export type Root = keyof typeof definitions;
export type Kind = Root | "Discussion" | "Thread" | "TrashedEntry" | "PluginCall";
export type Ref = {
  kind: Kind;
  id?: string;
  collection?: string;
  locale?: string;
  folder?: string;
  entry?: string;
  pin?: string;
  /** Legacy ID pins remain read-only. New collections are granted by slug. */
  collectionId?: string;
  single?: boolean;
};
export type Grant = { origin: string; ref: Ref; tools?: Record<string, string>; url: string };

/** Staging requires permanent permission even when execution can use a one-time approval. */
export function needsImportAnalysis(kind: Kind, method: string) {
  return (
    (kind === "Transfers" && method === "createImport") ||
    (kind === "Import" && (method === "uploadFile" || method === "analyze"))
  );
}

/** These grants can remain usable when EmDash narrows OAuth consent to reads. */
export function optionalWritePermission(kind: Kind) {
  if (kind === "Entry") return "content";
  if (kind === "Asset" || kind === "MediaFolder" || kind === "MediaLibrary") return "media";
  return undefined;
}

// Only combine resources with the same consent requirements.
const groupedWith: Partial<Record<Root, Root>> = {
  Entry: "Collection",
  MediaFolder: "MediaLibrary",
  Asset: "MediaLibrary",
  Byline: "Bylines",
  CollectionModel: "Schema",
  BlockType: "Schema",
};
function resourceId(kind: Root) {
  return kind.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase();
}
const base = "/_emdash/admin";
export const resources = (Object.keys(definitions) as Root[]).map((kind) => {
  const [path, title, description] = definitions[kind];
  const card = groupedWith[kind] ?? kind;
  const resource: SupportedResource & { id: string } = {
    grantable: true,
    id: resourceId(kind),
    ...(card === kind ? {} : { groupedWith: resourceId(card) }),
    urlPattern: "https://*:*" + base + (path ? "/" + path : ""),
    title,
    description,
  };
  return { kind, path, resource, card };
});

/** Keep unrelated administration and plugin permissions out of editorial consent. */
export function requestedScopes(ids: string[], includeOptional = true) {
  const scopes = new Set<string>();
  for (const { kind, resource } of resources) {
    if (!ids.includes(resource.id)) continue;
    let group: string;
    switch (kind) {
      case "Site":
        group =
          "content:read content:write schema:read media:read media:write menus:manage taxonomies:manage";
        break;
      case "Collection":
      case "Entry":
        // Authors can use the editorial APIs without inspecting the schema.
        group = includeOptional
          ? "content:read content:write schema:read"
          : kind === "Entry"
            ? "content:read"
            : "content:read content:write";
        break;
      case "MediaLibrary":
      case "MediaFolder":
      case "Asset":
        group = includeOptional ? "media:read media:write" : "media:read";
        break;
      case "Taxonomies":
        group = "content:read taxonomies:manage";
        break;
      case "Taxonomy":
      case "Menu":
      case "WidgetArea":
      case "Section":
        group = "content:read";
        break;
      case "Layout":
        group = "content:read content:write menus:manage";
        break;
      case "Schema":
      case "CollectionModel":
      case "BlockType":
        group = "schema:read schema:write";
        break;
      case "Moderation":
      case "Users":
      case "Maintenance":
      case "Administration":
        group = "admin";
        break;
      case "Redirects":
        group = "content:read settings:read settings:manage";
        break;
      case "Transfers":
        group = "transfer:export transfer:analyze transfer:execute";
        break;
      case "Export":
        group = "transfer:export";
        break;
      case "Import":
        group = "transfer:analyze transfer:execute";
        break;
      case "PluginTools":
        group = "mcp:tools";
        break;
      default:
        group = "content:read content:write";
    }
    for (const s of group.split(" ")) scopes.add(s);
  }
  return [...scopes];
}
function checkUrl(input: string) {
  // URL normalizes dot segments and backslashes before matching a grant. A
  // malformed entry link must never normalize to its collection or the site.
  if (
    !/^https:\/\//i.test(input) ||
    /[\\\r\n\t]/.test(input) ||
    input
      .split(/[?#]/, 1)[0]
      .split("/")
      .some((s) => /^(?:\.|%2e){1,2}$/i.test(s))
  ) {
    throw new Error("Invalid EmDash URL.");
  }
}
export function site(input: string) {
  checkUrl(input);
  const result = validateCustomEndpoint({}, input);
  if (!result.ok) throw new Error(result.reason);
  const url = new URL(result.url);
  if (
    !["", "/_emdash/admin", "/_emdash/api/mcp"].includes(url.pathname.replace(/\/+$/, "")) ||
    url.search ||
    url.hash
  )
    throw new Error("Enter your HTTPS site root, EmDash dashboard or MCP URL.");
  return url.origin;
}

export function parseGrant(input: string, origin: string) {
  checkUrl(input);
  const url = new URL(input);
  if (url.origin !== origin || url.username || url.password || url.search)
    throw new Error("Choose a resource on the connected EmDash site.");
  const path = url.pathname.replace(/\/$/, "") || base;
  if (path !== base && !path.startsWith(base + "/")) throw new Error("Unsupported EmDash URL.");
  const parts = path
    .slice(base.length + 1)
    .split("/")
    .map(decodeURIComponent);
  for (const { kind, path: pattern, resource } of resources) {
    const fields = pattern.split("/");
    if (
      fields.length !== parts.length ||
      fields.some((name, i) => !name.startsWith(":") && name !== parts[i])
    )
      continue;
    const ref: Ref = { kind };
    for (const key of ["collection", "id", "locale"] as const) {
      const i = fields.indexOf(":" + key);
      if (i >= 0) {
        if (!supportsResourceKey(parts[i])) throw new Error("Invalid EmDash resource identifier.");
        ref[key] = parts[i];
      }
    }
    if (kind === "Collection") {
      ref.id = ref.collection;
      delete ref.collection;
    }
    if (kind === "Entry" || kind === "Byline") ref.single = true;
    if (kind !== "PluginTools" && url.hash) throw new Error("Unexpected resource fragment.");
    const fragment = new URLSearchParams(url.hash.slice(1));
    const names = fragment.getAll("tool");
    const versions = fragment.getAll("version");
    const version = versions[0];
    // Older links have one digest over the entire selection. New links
    // retain a digest per tool so removing one need not repin the others.
    const pins = version?.startsWith("v2.") ? version.slice(3).split(".") : undefined;
    if (
      versions.length > 1 ||
      (pins && pins.length !== names.length) ||
      (pins ?? versions).some((pin) => !/^[a-f0-9]{64}$/.test(pin))
    )
      throw new Error("Invalid plugin selection version.");
    if (
      kind === "PluginTools" &&
      (!names.length ||
        names.length > 50 ||
        names.includes("") ||
        new Set(names).size !== names.length)
    )
      throw new Error("Choose between one and fifty distinct plugin tools.");
    return { ref, names, version, pins, resource, kind, url: origin + path + url.hash };
  }
  throw new Error("Unknown EmDash resource.");
}

/** Select this grant’s reachable declarations using the top-level JSDoc boundaries. */
export function sessionTypes(source: string, kind: Kind) {
  const blocks = source.split(/(?=^\/\*\*)/m);
  const wanted = new Set(["EmDash" + kind]);
  const result: string[] = [];
  for (const name of wanted) {
    const block = blocks.find((b) => b.match(/export (?:interface|type) (\w+)/)?.[1] === name);
    if (!block) throw new Error("Missing session declaration for " + name);
    result.push(block.trim());
    for (const dep of block.match(/\bEmDash[A-Z]\w*/g) ?? []) wanted.add(dep);
  }
  return result.join("\n\n") + "\n";
}
