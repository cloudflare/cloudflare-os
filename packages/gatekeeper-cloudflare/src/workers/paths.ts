import { API_BASE_PATH, API_ORIGIN, policy } from "./policy";

/** A request as the gate takes one: a route of the policy, and what fills it in. */
export type Call = { route: string; path: Record<string, string> };

const paramName = (segment: string) => /^\{(.+)\}$/.exec(segment)?.[1];
const literals = ({ template }: { template: string[] }) =>
  template.filter((segment) => paramName(segment) === undefined).length;

/** The most literal first: `/versions/latest` is also a `/versions/{version_id}`. */
const ROUTES = [...Object.keys(policy.reads), ...Object.keys(policy.writes ?? {})]
  .map((route) => {
    const [method, path] = route.split(" ") as [string, string];
    return { route, method, template: path.split("/").slice(1) };
  })
  .toSorted((a, b) => literals(b) - literals(a));

/**
 * The route a request is for, with its path decoded. The gate builds what it sends from this, and
 * checks that itself, so a request read wrongly here is refused or is still one of the policy's.
 */
export function matchRoute(method: string, url: URL): Call | undefined {
  if (url.origin !== API_ORIGIN || !url.pathname.startsWith(`${API_BASE_PATH}/`)) return undefined;
  let segments: string[];
  try {
    segments = url.pathname.slice(API_BASE_PATH.length + 1).split("/").map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const found = ROUTES.find(
    (known) =>
      known.method === method &&
      known.template.length === segments.length &&
      known.template.every((part, i) => paramName(part) !== undefined || part === segments[i]),
  );
  if (!found) return undefined;
  const path = found.template.flatMap((part, i) => {
    const name = paramName(part);
    return name === undefined ? [] : [[name, segments[i]!] as const];
  });
  return { route: found.route, path: Object.fromEntries(path) };
}
