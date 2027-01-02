import { obj, rows, type Data } from "./wire";

/** The top-level fields whose supplied rich text needs conversion in either direction.
 * Match EmDash's converter, including retained block versions and its single-type shorthand.
 */
export function richTextFields(model: Data | undefined, supplied: Data, saved: Data = {}) {
  const normalized = { ...supplied };
  const markdown = new Set<string>();
  const portable = new Set<string>();
  const record = (name: string, value: unknown) => {
    if (typeof value === "string") markdown.add(name);
    if (Array.isArray(value)) portable.add(name);
  };
  for (const definition of rows(model?.fields ?? [])) {
    const name = String(definition.slug);
    if (!Object.hasOwn(supplied, name)) continue;
    const value = supplied[name];
    if (definition.type === "portableText") record(name, value);
    if (definition.type !== "blocks" || !Array.isArray(value)) continue;
    const allowed = obj(definition.validation ?? {}).allowedTypes;
    const only = Array.isArray(allowed) && allowed.length === 1 ? allowed[0] : undefined;
    const types = rows(definition.blockTypes ?? []);
    // The content repository retains a keyed block's version. The MCP
    // converter sees only the input, so make that version explicit for it.
    const previous = new Map<string, number>();
    if (Array.isArray(saved[name]))
      for (const block of rows(saved[name]))
        if (typeof block._key === "string" && typeof block._version === "number")
          previous.set(block._key, block._version);
    const blocks = rows(value).map((block) => {
      const retained = typeof block._key === "string" ? previous.get(block._key) : undefined;
      return block._version === undefined && retained !== undefined
        ? { ...block, _version: retained }
        : block;
    });
    normalized[name] = blocks;
    for (const block of blocks) {
      const slug = block._type === undefined ? only : block._type;
      const type = types.find((candidate) => candidate.slug === slug);
      if (!type) continue;
      const version = typeof block._version === "number" ? block._version : type.currentVersion;
      const schema = rows(type.versions).find((candidate) => candidate.version === version);
      for (const nested of rows(schema?.fields ?? [])) {
        if (nested.type === "portableText") record(name, block[String(nested.slug)]);
      }
    }
  }
  return { markdown, portable, normalized };
}
