/**
 * Shared canonical write-only redaction path parser and coverage matcher.
 * Kept dependency-free so both the Node build-time Forge compiler
 * (`scripts/forge-compiler.ts`) and the runtime redactor
 * (`src/transport-policy.ts`) use the exact same grammar and matching rules.
 */

export type RedactionPathSegment =
  | { readonly kind: "key"; readonly key: string }
  | { readonly kind: "wildcard" }
  | { readonly kind: "array" };

/**
 * Parses a canonical write-only redaction path pattern shared between the Forge compiler
 * and runtime redactor. Supports bare keys (`text`), dotted paths (`a.b`), array markers
 * (`bindings[]`), wildcards (`env.*`), and JSON-quoted bracket keys
 * (`["auth.token"]`, `metadata["auth.token"]`) to preserve literal wire names containing
 * `.`, `[`, `]`, or `*`.
 * Returns `undefined` for empty, untrimmed, or malformed patterns.
 */
export function parseRedactionPathPattern(
  pattern: string,
): readonly RedactionPathSegment[] | undefined {
  if (pattern.length === 0 || pattern !== pattern.trim()) return undefined;
  const segs: RedactionPathSegment[] = [];
  let pos = 0;
  let expectAfterDot = false;
  while (pos < pattern.length) {
    const ch = pattern[pos]!;
    if (ch === "[") {
      if (expectAfterDot) return undefined;
      if (pattern.startsWith("[]", pos)) {
        segs.push({ kind: "array" });
        pos += 2;
      } else if (pattern[pos + 1] === '"') {
        let end = pos + 2;
        let escaped = false;
        while (end < pattern.length) {
          const c = pattern[end]!;
          if (escaped) {
            escaped = false;
          } else if (c === "\\") {
            escaped = true;
          } else if (c === '"') {
            break;
          }
          end++;
        }
        if (end >= pattern.length || pattern[end + 1] !== "]") return undefined;
        let decoded: unknown;
        try {
          decoded = JSON.parse(pattern.slice(pos + 1, end + 1));
        } catch {
          return undefined;
        }
        if (typeof decoded !== "string" || decoded.length === 0) return undefined;
        segs.push({ kind: "key", key: decoded });
        pos = end + 2;
      } else {
        return undefined;
      }
      expectAfterDot = false;
    } else if (ch === "*") {
      const next = pattern[pos + 1];
      if (next !== undefined && next !== "." && next !== "[") return undefined;
      segs.push({ kind: "wildcard" });
      pos += 1;
      expectAfterDot = false;
    } else if (ch === ".") {
      if (segs.length === 0 || expectAfterDot) return undefined;
      pos += 1;
      expectAfterDot = true;
      continue;
    } else {
      let end = pos;
      while (end < pattern.length) {
        const c = pattern[end]!;
        if (c === "." || c === "[") break;
        if (c === "*" || c === "]" || /\s/.test(c)) return undefined;
        end++;
      }
      if (end === pos) return undefined;
      segs.push({ kind: "key", key: pattern.slice(pos, end) });
      pos = end;
      expectAfterDot = false;
    }
    if (pos < pattern.length) {
      const next = pattern[pos]!;
      if (next === ".") {
        pos += 1;
        expectAfterDot = true;
      } else if (next !== "[") {
        return undefined;
      }
    }
  }
  if (expectAfterDot || segs.length === 0) return undefined;
  return segs;
}

/**
 * Returns true when a compiled redaction pattern covers a Forge-sensitive request path.
 */
export function isSensitivePathCoveredByRedactionPattern(
  sensitivePath: readonly RedactionPathSegment[],
  pattern: readonly RedactionPathSegment[],
): boolean {
  if (pattern.length === 0 || pattern.length > sensitivePath.length) return false;
  return pattern.every((seg, i) => {
    const target = sensitivePath[i]!;
    if (seg.kind === "array") return target.kind === "array";
    if (seg.kind === "wildcard") return target.kind !== "array";
    return target.kind === "key" && target.key === seg.key;
  });
}
