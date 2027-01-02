// What counts as JSON, for the generator, the runtime and the types alike. A type that only
// one of them took for JSON would promise a handler a value that nothing read or checked.

/** A media type as it is compared: in lower case, without its parameters. */
export const baseType = (type: string): string => type.split(";")[0]!.trim().toLowerCase();
/** `isJson`, for a type in the form `baseType` gives it. */
export type JsonType = "application/json" | `application/${string}+json`;
export const isJson = (type: string): boolean =>
  // An answer may be listed under several types at once, and goes by the first, as `Base` does.
  /^application\/(json|[^,]*\+json)\s*(,|$)/.test(baseType(type));
