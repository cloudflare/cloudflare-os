import { obj, rows, type Data } from "./wire";

/** The top-level fields whose supplied rich text needs conversion in either direction.
 * Match EmDash's converter, including retained block versions and its single-type shorthand.
 */
export function richTextFields(model: Data | undefined, supplied: Data) {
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
    for (const block of rows(value)) {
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
  return { markdown, portable };
}
