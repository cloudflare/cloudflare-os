import { defineOwnJsonProperty, isPlainRecord } from "./openapi-prep.ts";

/** A matched node within a JSON document, along with its parent container and key/index. */
export interface JsonPathMatch {
  readonly parent: Record<string, unknown> | unknown[] | null;
  readonly key: string | number | null;
  readonly value: unknown;
}

/** Minimal OpenAPI Overlay 1.0.0 action shape applied to a working document. */
export interface OverlayActionLike {
  readonly target: string;
  readonly update?: Record<string, unknown>;
  readonly remove?: true;
}

type PathSegment =
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "wildcard" };

function parseQuotedKey(src: string, start: number, quote: "'" | '"'): { value: string; next: number } {
  let out = "";
  for (let i = start; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === quote) return { value: out, next: i + 1 };
    if (ch === "\\") {
      if (i + 1 >= src.length) throw new Error(`Unterminated escape in JSONPath "${src}".`);
      const esc = src[++i]!;
      out += esc === "n" ? "\n" : esc === "r" ? "\r" : esc === "t" ? "\t" : esc;
    } else {
      out += ch;
    }
  }
  throw new Error(`Unterminated quoted key in JSONPath "${src}".`);
}

function parseJsonPath(path: string, allowWildcard: boolean): PathSegment[] {
  const src = path.trim();
  if (!src.startsWith("$")) throw new Error(`Unsupported JSONPath "${path}": must start with "$".`);
  const segments: PathSegment[] = [];
  let i = 1;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === ".") {
      i++;
      if (src[i] === "*") {
        if (!allowWildcard) throw new Error(`Unsupported wildcard in singular JSONPath "${path}".`);
        segments.push({ kind: "wildcard" });
        i++;
        continue;
      }
      const m = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(src.slice(i));
      if (!m) throw new Error(`Unsupported JSONPath "${path}" near offset ${i}.`);
      segments.push({ kind: "name", name: m[0] });
      i += m[0].length;
    } else if (ch === "[") {
      i++;
      const next = src[i];
      if (next === "'" || next === '"') {
        const parsed = parseQuotedKey(src, i + 1, next);
        if (src[parsed.next] !== "]") throw new Error(`Expected "]" in JSONPath "${path}".`);
        segments.push({ kind: "name", name: parsed.value });
        i = parsed.next + 1;
      } else if (next === "*" && src[i + 1] === "]") {
        if (!allowWildcard) throw new Error(`Unsupported wildcard in singular JSONPath "${path}".`);
        segments.push({ kind: "wildcard" });
        i += 2;
      } else {
        const m = /^(0|[1-9][0-9]*)\]/.exec(src.slice(i));
        if (!m) throw new Error(`Unsupported bracket selector in JSONPath "${path}".`);
        segments.push({ kind: "index", index: Number(m[1]) });
        i += m[0].length;
      }
    } else {
      throw new Error(`Unsupported JSONPath "${path}" near offset ${i}.`);
    }
  }
  return segments;
}

function selectSegments(root: unknown, segments: readonly PathSegment[]): JsonPathMatch[] {
  let matches: JsonPathMatch[] = [{ parent: null, key: null, value: root }];
  for (const seg of segments) {
    const next: JsonPathMatch[] = [];
    for (const m of matches) {
      if (seg.kind === "name") {
        if (isPlainRecord(m.value) && Object.hasOwn(m.value, seg.name)) {
          next.push({ parent: m.value, key: seg.name, value: m.value[seg.name] });
        }
      } else if (seg.kind === "index") {
        if (Array.isArray(m.value) && seg.index < m.value.length) {
          next.push({ parent: m.value, key: seg.index, value: m.value[seg.index] });
        }
      } else if (isPlainRecord(m.value)) {
        for (const key of Object.keys(m.value)) {
          next.push({ parent: m.value, key, value: m.value[key] });
        }
      } else if (Array.isArray(m.value)) {
        for (let idx = 0; idx < m.value.length; idx++) {
          next.push({ parent: m.value, key: idx, value: m.value[idx] });
        }
      }
    }
    matches = next;
  }
  return matches;
}

/** Resolves a strict singular JSONPath (`$`, `.ident`, `['key']`, `[0]`) against `root`. */
export function resolveSingularJsonPath(root: unknown, path: string): JsonPathMatch | undefined {
  return selectSegments(root, parseJsonPath(path, false))[0];
}

function mergeOverlayObject(target: Record<string, unknown>, update: Record<string, unknown>): boolean {
  let modified = false;
  for (const [key, val] of Object.entries(update)) {
    const existing = Object.hasOwn(target, key) ? target[key] : undefined;
    if (isPlainRecord(existing) && isPlainRecord(val)) {
      if (mergeOverlayObject(existing, val)) modified = true;
    } else {
      const cloned = JSON.parse(JSON.stringify(val)) as unknown;
      if (!Object.hasOwn(target, key) || JSON.stringify(existing) !== JSON.stringify(cloned)) {
        defineOwnJsonProperty(target, key, cloned);
        modified = true;
      }
    }
  }
  return modified;
}

/** Applies a single OpenAPI Overlay 1.0.0 action (`update` or `remove`) in place, failing closed on unsupported selectors. */
export function applyOverlayAction(
  workingDoc: Record<string, unknown>,
  action: OverlayActionLike,
): { readonly matchedCount: number; readonly modifiedCount: number } {
  const matches = selectSegments(workingDoc, parseJsonPath(action.target, true));
  let modifiedCount = 0;
  if (action.remove) {
    const arrayRemovals = new Map<unknown[], number[]>();
    for (const m of matches) {
      if (m.parent === null || m.key === null) {
        throw new Error(`Overlay remove action "${action.target}" cannot remove the root document.`);
      }
      if (Array.isArray(m.parent) && typeof m.key === "number") {
        const list = arrayRemovals.get(m.parent) ?? [];
        list.push(m.key);
        arrayRemovals.set(m.parent, list);
      } else if (isPlainRecord(m.parent) && typeof m.key === "string") {
        delete m.parent[m.key];
        modifiedCount++;
      }
    }
    for (const [arr, indices] of arrayRemovals) {
      for (const idx of [...new Set(indices)].toSorted((a, b) => b - a)) {
        arr.splice(idx, 1);
        modifiedCount++;
      }
    }
    return { matchedCount: matches.length, modifiedCount };
  }
  if (!action.update) {
    throw new Error(`Overlay action for "${action.target}" must specify update or remove.`);
  }
  for (const m of matches) {
    if (!isPlainRecord(m.value)) {
      throw new Error(`Overlay update target "${action.target}" matched a primitive value (${typeof m.value}) at ${action.target}.`);
    }
    if (mergeOverlayObject(m.value, action.update)) modifiedCount++;
  }
  return { matchedCount: matches.length, modifiedCount };
}
