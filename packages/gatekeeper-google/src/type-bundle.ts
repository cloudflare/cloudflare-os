// The type imports and re-exports a declaration starts with, and the blank line after them.
const MODULE_PREFIX = /^(?:(?:import|export) type [^;]*? from "[^"]+";\n)+\n/;

/** `source` without its leading type imports, which the flat agent type bundle has no modules for. */
export function stripTypeModulePrefix(source: string): string {
  let prefix = MODULE_PREFIX.exec(source)?.[0];
  if (prefix === undefined) {
    throw new Error("Agent type declaration has an unexpected module prefix.");
  }
  return source.slice(prefix.length);
}
