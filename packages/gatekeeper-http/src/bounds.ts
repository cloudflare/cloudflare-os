/** Keeps a request inside what the binding is to. */

import { redact } from "./redact";
import { bindSources, templateOf, type AnyPolicy, type Bind, type Read, type ReadRule, type Refusal, type WriteRule } from "./policy";
import { decodePath, fillPath, findRoute, isId, MissingValue, parseRequest, readSource, type CompiledRoute, type CompiledRoutes, type Values } from "./routes";
import { baseOf, isLimited, NotSent, saysMissing, send, type Connection, type Fetch } from "./send";
import { isObject } from "./schema";

/** The item is another binding's, or is not there. Both get one answer, so neither can be probed. */
export class OutOfBounds extends NotSent {
  constructor() {
    super("this connection has no such item");
    // A hook cannot import this class, since the compiler loads the policy without the Workers runtime.
    this.name = "NoSuchItem";
  }
}

/** A check's own read answered in a way only an item that exists does. An outage or a wrong request is not one. */
export class Unproven extends Error {}

/** Why a `check` refuses. Throws where it says the item is not there. */
export function refusalOf(checked: Refusal): { refuse: string; subresources?: readonly string[] } | undefined {
  if (checked && "missing" in checked) throw new OutOfBounds();
  return checked ?? undefined;
}

/**
 * Reads for the gate's own checks. `used` says whether one ran, since a refusal may then show its
 * result. `ask` asks one route by name, for what its answer proves about the binding.
 */
export type Reader = Read & { used: boolean; /** As `read`, with what the gate hides hidden. */ shown: Read; ask(route: string, path: Readonly<Record<string, string>>): Promise<unknown>;
  /** A read as a caller makes it: limited, checked and hidden as the rule of its route says. `get` sends it. */
  held(path: string, binding: Values["binding"], get?: Read): Promise<{
    rule: ReadRule<unknown, unknown>; values: Values; data: unknown; shown: unknown;
  }>;
};

/** `once` stands before every read, a binding's own included, to share or to limit them. */
export function reader(
  connection: Connection, policy: AnyPolicy, fetch: Fetch, routes: CompiledRoutes,
  once: (path: string, get: Read) => Promise<unknown> = (path, get) => get(path),
): Reader {
  const base = baseOf(connection, policy.baseUrl);
  const root = new URL(base);
  const routeOf = ({ pathname }: URL): string | undefined => {
    const segments = decodePath(pathname.slice(root.pathname.replace(/\/$/, "").length));
    return segments && findRoute(routes, "GET", segments)?.compiled.route;
  };
  const changes = Object.keys(policy.writes ?? {}).filter(route => route.startsWith("GET "));
  /** The change a path is taken for, also by a server that ignores case or a last slash. */
  const changeAt = (url: URL): string | undefined => {
    const exact = routeOf(url);
    if (changes.length === 0 || (exact !== undefined && Object.hasOwn(policy.reads, exact))) return undefined;
    const path = url.pathname.slice(root.pathname.replace(/\/$/, "").length);
    // A `%2F` can stay inside its segment or split it, depending on the server.
    const readings = [path.split("/").map(decodeURIComponent), decodeURIComponent(path).split("/")]
      .map(segments => segments.filter(Boolean).map(segment => segment.toLowerCase()));
    return changes.find(route => {
      const parts = templateOf(route).toLowerCase().split("/").filter(Boolean);
      return readings.some(segments => parts.length === segments.length && parts.every((part, i) => part.startsWith("{") || part === segments[i]));
    });
  };
  const get = async (path: string): Promise<unknown> => {
    const url = new URL(base + path);
    // A hook builds the path from a request's values. One left unencoded would move it elsewhere.
    if (!path.startsWith("/") || url.origin !== root.origin ||
        !url.pathname.startsWith(root.pathname.replace(/\/$/, "") + "/") ||
        `${url.origin}${url.pathname}${url.search}` !== base + path) throw new Error("A check needs an encoded path.");
    const asked = changeAt(url);
    // Some APIs change things on a GET. That needs an approval, which a check does not have.
    if (asked) throw new Error(`"${asked}" is a change, so no check can ask it.`);
    read.used = true;
    const { status, headers, text } = await send({ method: "GET", url: url.href }, connection, fetch).catch((error: unknown) => {
      // Its message is written to be shown, as when the `fetch` it was given stops for its own reason.
      if (error instanceof NotSent) throw error;
      // A custom action's failure is kept with its message, and this one can hold an address or a header.
      throw new Error("A check of what is live got no answer.");
    });
    // "You may not see it" gets the answer of "it is not yours", in a hook as in a binding. An outage stays an outage.
    if (saysMissing({ status, headers, text })) throw new OutOfBounds();
    if (status < 200 || status >= 300 || text === undefined) {
      const about = status < 500 && !isLimited({ status, headers, text }) && ![400, 401, 422].includes(status);
      throw new (about ? Unproven : Error)(`a check of what is live answered HTTP ${status}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      // A parser's own message quotes the text, and this one reaches logs and approval cards.
      throw new Unproven("A check of what is live was not answered with JSON.");
    }
  };
  const read = ((path: string) => once(path, get)) as Reader;
  read.used = false;
  read.shown = async path => {
    const route = routeOf(new URL(base + path));
    const { waive = {} } = (route !== undefined && Object.hasOwn(policy.reads, route) && policy.reads[route]) || {};
    return redact(await read(path), policy.redact ?? [], Object.keys(waive));
  };
  read.ask = async (route, path) => {
    // Sent as it is, without the approval a change waits for.
    if (!Object.hasOwn(policy.reads, route)) throw new Error(`"${route}" is not one of the policy's reads, so no check can ask it.`);
    // The values can come from a request. One that makes this the path of another route would have
    // that route's answer taken for proof. It names no item here, and is told no more than that.
    const parsed = await parseRequest(new Request(base + fillPath(route, path)), base, routes,
      name => policy.reads[name] ?? {}, { maxBodyBytes: 0, maxFiles: 0 });
    if ("refuse" in parsed || parsed.compiled.route !== route) throw new OutOfBounds();
    // Written as a URL writes it: the description can spell a path in plain text.
    return await read(new URL(base + parsed.target).href.slice(base.length));
  };
  read.held = async (path, binding, get = read) => {
    const made = await parseRequest(new Request(base + path), base, routes, name => policy.reads[name] ?? {}, { maxBodyBytes: 0, maxFiles: 0 });
    const rule = "refuse" in made || !Object.hasOwn(policy.reads, made.compiled.route) ? undefined : policy.reads[made.compiled.route];
    if ("refuse" in made || !rule) throw new Error("A change can be prepared only from the policy's own reads.");
    // The request is the one that the rule makes of the path, or the reported IDs could be of another.
    const values: Values = { input: made.input, binding };
    await checkBounds(rule, made.compiled, policy, values, read);
    if (refusalOf(await rule.check?.(structuredClone(made.input) as never, read, binding))) throw new OutOfBounds();
    const data = await get(new URL(base + made.target).href.slice(base.length));
    await checkBounds(rule, made.compiled, policy, { ...values, response: data ?? null }, read);
    // The answer does not say whose it is where the binding is looked up, and it can have moved since.
    if (bindSources(rule.bind).some(([, source]) => typeof source !== "string")) await checkBounds(rule, made.compiled, policy, values, read);
    return { rule, values, data, shown: redact(data, policy.redact ?? [], Object.keys(rule.waive ?? {})) };
  };
  return read;
}

/** The first limited name that a rule neither finds in its requests nor waives, so that the binding refuses them all. */
export const unheldName = (
  { bind = {}, unbound }: { bind?: Bind; unbound?: Readonly<Record<string, string>> }, compiled: CompiledRoute,
  policy: Pick<AnyPolicy, "bind">, binding: Values["binding"],
): string | undefined => [...policy.bind ?? [], ...Object.keys(bind)].find(name => Object.hasOwn(binding, name) && binding[name] !== undefined
  && !Object.hasOwn(compiled.path, name) && !bindSources(bind).some(([held]) => held === name) && !(unbound && Object.hasOwn(unbound, name) && unbound[name]));

/**
 * Compares each value the binding fixes with the request's, asking the provider where only it knows.
 * Call again with `response` for the rules that name one. A value that is not there is refused.
 */
export async function checkBounds(
  { bind = {}, unbound }: { bind?: Bind; unbound?: Readonly<Record<string, string>> }, compiled: CompiledRoute,
  policy: AnyPolicy, values: Values, read: Reader,
): Promise<void> {
  const { binding, input, response } = values;
  // Every rule the request itself can break is checked before the first question, so that a refused
  // request never reaches the provider, in whichever order the policy lists its names.
  const asks: (() => Promise<void>)[] = [];
  const names = new Set([...(policy.bind ?? []), ...Object.keys(bind)]);
  for (const name of names) {
    const fixed = Object.hasOwn(binding, name) ? binding[name] : undefined;
    if (fixed === undefined) continue;
    const given = bindSources(bind).filter(([held]) => held === name).map(([, source]) => source);
    const sources = given.length > 0 || !Object.hasOwn(compiled.path, name) ? given : [`path:${name}` as const];
    if (sources.length === 0) {
      if (unbound && Object.hasOwn(unbound, name) && unbound[name]) continue;
      throw new NotSent(`this route reads beyond this connection's ${name}`);
    }
    let established = false;
    for (const source of sources) {
      if (isObject(source)) {
        established = true;
        if (response !== undefined) continue;
        const named = Object.fromEntries(Object.entries(source.with ?? {}).map(([param, from]) => {
          const [id, ...more] = new Set(attempt(() => readSource(from, values)));
          // Asking about the first of several would let the rest through unchecked.
          if (more.length > 0) {
            throw new NotSent(`this connection covers one ${name}: ${from.replace(":", " ")} can name one item at a time`);
          }
          if (id === undefined) throw new NotSent(`this connection covers one ${name}: ${from.replace(":", " ")} has to say which item this is`);
          return [param, id];
        }));
        asks.push(async () => {
          const asked = await read.ask(source.read, { ...input.path, ...named });
          expectAll(source.from, { ...values, response: asked }, fixed, true);
        });
      } else if (source.startsWith("response:")) {
        established = true;
        if (response !== undefined) expectAll(source as `response:${string}`, values, fixed);
      } else if (response === undefined) {
        // Unset where one is there that is no ID, which is refused whatever the other sources say.
        const held = attempt(() => readSource(source, values));
        if (held && held.length > 0) established = true;
        // A value may be left out only where another source still says which item this is.
        const left = held?.length === 0 && source.endsWith("?") && sources.length > 1;
        if (!left && (!held || held.length === 0 || held.some(value => value !== fixed))) {
          throw new NotSent(`this connection covers one ${name}: set ${source.replace(":", " ").replace(/\?$/, "")} to "${fixed}"`);
        }
      }
    }
    if (response === undefined && !established) throw new NotSent(`this request must identify the bound ${name}`);
  }
  for (const ask of asks) await ask();
}

/** Fails when a name the binding holds now leads to something else. */
export async function checkPins(policy: AnyPolicy, binding: Values["binding"], read: Reader): Promise<void> {
  for (const [name, { read: route, from }] of Object.entries(policy.pin ?? {})) {
    // An account-wide binding has no one item to check. `createHttpGate` had it say so.
    if (binding[name] === undefined) continue;
    const input = { path: binding, query: {}, body: undefined, files: [] };
    const asked = await read.ask(route, binding);
    expectAll(from, { input, binding, response: asked }, binding[name]!, true);
  }
}

/** `lookup` is an answer that has to prove something, which an empty page does not. */
function expectAll(source: `response:${string}`, values: Values, fixed: string, lookup = false): void {
  const steps = source.slice("response:".length).split(/\.|(?=\[[*]?\])/).filter(Boolean);
  if (!holds(values.response, steps, fixed, lookup)) throw new OutOfBounds();
}

/**
 * Whether an answer is only of what the binding fixes. `[]` is a page of items: each has to hold the
 * value, and an empty page shows nothing of anyone's. `[*]` is what one item belongs to: some entry
 * has to be the value, and an item that belongs to nothing is not the binding's.
 */
function holds(value: unknown, [step, ...rest]: readonly string[], fixed: string, inItem: boolean): boolean {
  if (step === undefined) return isId(value) && String(value) === fixed;
  if (step === "[*]") return Array.isArray(value) && value.some(one => holds(one, rest, fixed, true));
  if (step === "[]") {
    return Array.isArray(value) && (value.length > 0 || !inItem) && value.every(one => holds(one, rest, fixed, true));
  }
  return isObject(value) && Object.hasOwn(value, step) && holds(value[step], rest, fixed, inItem);
}

function attempt<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (error) {
    if (error instanceof MissingValue) return undefined;
    throw error;
  }
}

/** What `state` reads with. Where `prepare` took the state first, both have to be told the same. */
export const stateReader = (
  rule: WriteRule<unknown, unknown>, read: Reader, binding: Values["binding"], get: Read = read,
): Read => rule.prepare ? async path => (await read.held(path, binding, get)).shown : get;
