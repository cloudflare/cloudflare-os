// The paths of Cloudflare's operations, and how one is written for a request.

import type { Operation as Generated } from "@gadgets/forge-hono";

/** Any of Cloudflare's operations. */
export type Operation = Generated<"GET" | "POST", string, any>;

/**
 * Splits a path into decoded segments, or returns undefined when one could be read as a different
 * path by the server than it is here.
 */
export function decodePath(pathname: string): string[] | undefined {
  try {
    const segments = pathname.split("/").slice(1).map(decodeURIComponent);
    return segments.some((s) => ["", ".", ".."].includes(s) || /[/\\%?#\p{Cc}]/u.test(s))
      ? undefined
      : segments;
  } catch {
    return undefined;
  }
}

/** The path an operation stands for, written anew: what is sent is what was checked. */
export const fill = ({ path }: Operation, params: Record<string, string>) =>
  path.replace(/:(\w+)/g, (_, name: string) => encodeURIComponent(params[name]!));
