/** Hides credentials in what the provider answered, whether it answered with data or an error. */

import { SENSITIVE_NAME } from "./policy";
import { isObject } from "./schema";

/** What a caller sees in place of a hidden value. A request that contains it is refused. */
export const HIDDEN = "[hidden]";

/**
 * Hides fields by name at any depth: those the policy lists, and any whose name looks like a
 * credential, documented or not, unless the route waives it. `null` stays, since it says only that
 * the field is empty.
 */
export function redact(value: unknown, names: readonly string[], waived: readonly string[] = []): unknown {
  // Followed name by name, not as joined paths: a name can hold dots, and could spell another path.
  const walk = (at: unknown, left: readonly string[]): unknown => {
    if (Array.isArray(at)) return at.map(item => walk(item, after(left, "[]")));
    if (!isObject(at)) return at;
    return Object.fromEntries(Object.entries(at).map(([name, inner]) => {
      const rest = after(left, name);
      const shown = rest.includes("") || waived.includes(`*.${name}`);
      const hidden = names.includes(name) || (SENSITIVE_NAME.test(name) && !shown && typeof inner !== "boolean");
      return [name, hidden && inner !== null ? HIDDEN : walk(inner, rest)];
    }));
  };
  return walk(value, waived.filter(path => !path.startsWith("*.")));
}

/** What is left of each path that goes on through `step`: `""` for one that ends there. `*` is any name. */
function after(paths: readonly string[], step: string): string[] {
  return paths.flatMap(path => [step, ...(step === "[]" ? [] : ["*"])].flatMap(next => {
    if (!path.startsWith(next)) return [];
    const rest = path.slice(next.length);
    return rest === "" || rest.startsWith("[]") ? [rest] : rest.startsWith(".") ? [rest.slice(1)] : [];
  }));
}

/** Removes the connection's own credentials from text, in the forms an echo would give them. */
export function scrub(text: string, secrets: readonly string[]): string {
  for (const secret of secrets) {
    if (secret === "") continue;
    const json = JSON.stringify(secret).slice(1, -1);
    for (const form of new Set([secret, json, encodeURIComponent(secret), base64(secret)])) {
      text = text.replaceAll(form, "[credential removed]");
    }
  }
  return text;
}

/**
 * Whether a header carries a secret, also where escapes spell it. A value outside quotes is not
 * JSON, so the escapes are undone here rather than parsed.
 */
export function holdsSecret(value: string, secrets: readonly string[]): boolean {
  const plain = value.replace(/\\(?:u([0-9a-f]{4})|(.))/gi, (_, hex?: string, char?: string) =>
    hex === undefined ? char! : String.fromCharCode(parseInt(hex, 16)));
  return [value, plain].some(spelling => scrub(spelling, secrets) !== spelling);
}

/**
 * Whether an address carries a secret. A URL may escape any character, always escapes some, and puts
 * its host in lower case, so both are compared unescaped and without regard to case.
 */
export function spells(address: string, secrets: readonly string[]): boolean {
  const plain = address.replace(/(?:%[0-9a-f]{2})+/gi, escaped => {
    try { return decodeURIComponent(escaped); } catch { return escaped; }
  }).toLowerCase();
  return holdsSecret(address, secrets) || secrets.some(secret => secret !== "" && plain.includes(secret.toLowerCase()));
}

function base64(text: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(text)));
}
