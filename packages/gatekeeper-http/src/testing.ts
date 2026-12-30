/**
 * The security tests of a gate, made from its own routes and policy: what the policy declares, tried
 * against a provider that answers with canaries. They run in Node or workerd, with any test runner.
 *
 * What they cannot see is whether the policy is right: a subresource that is named but is not the one
 * whose access matters, a waiver for a field that is a secret, or a hook's own logic. Test those by hand.
 */

import type { RpcStub } from "cloudflare:workers";
import type { ActionDescription, ApprovalQueue, BranchView, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import { createHttpGate, type CompiledRoutes, type GateCall, type GateSession, type HttpGate } from "./gate";
import { bindingNames, bindSources, SENSITIVE_NAME, type AnyPolicy, type Subresource } from "./policy";
import { bodyProblem, isObject, isReadOnly, MAX_DEPTH, resolveSchema, type Definitions, type JsonSchema, type Param } from "./schema";
import { withoutUnsent } from "./routes";
import { formatSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";

/** The compiler's `routes.testing.json`. */
export type TestingRoutes = {
  definitions: Record<string, JsonSchema>;
  responses: Record<string, JsonSchema>;
  denied: string[];
};

export type GateSecurityOptions = {
  policy: AnyPolicy;
  routes: CompiledRoutes;
  testing: TestingRoutes;
  /** A binding with every limit set, so that each one is tried. */
  binding: Record<string, string>;
  /** Parts of a valid request the schema alone does not lead to, by route. */
  samples?: Record<string, Omit<GateCall, "route">>;
  /**
   * What the provider answers one of a hook's own reads, by path and query under the base URL. Return
   * `undefined` for the answer made from the schema. `changed` asks for another state of the same item,
   * which a change that relies on it must not survive.
   */
  respond?: (path: string, changed: boolean) => unknown;
  /** Successful JSON response bodies by write route. Defaults to `{ ok: true }` with `refusedBy`, otherwise `{}`. */
  writeResponses?: Readonly<Record<string, unknown>>;
  /**
   * For each route whose `bind` names a `binding:` value, a request for something outside the
   * binding. Comparing the binding with itself passes anything, so only its `check` stands there.
   */
  outside?: Record<string, readonly Omit<GateCall, "route">[]>;
  /**
   * For each read with a function in `subresources`: answers of the provider, and every ID each one has
   * to report beside `everyRead`. Only a person can say what a function should find, so a read without
   * these fails, as does a function that finds nothing in any of them.
   */
  reports?: Record<string, readonly { answer: unknown; ids: readonly string[]; call?: Omit<GateCall, "route"> }[]>;
};

export type GateCase = { name: string; run: () => Promise<void> };

const TOKEN = "canary-access-token-7f3a";
const SECRET = "canary-secret-91bc";
const LIVE = "canary-live-value-55d0";
const MAIN: BranchView = { branch: null };

/** Durable Object storage in memory, for a gate outside a Worker. */
export function memoryStorage(): ActionFileStorage {
  const values = new Map<string, unknown>();
  return {
    transactionSync: run => run(),
    kv: {
      get: <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
      put: (key, value) => void values.set(key, structuredClone(value)),
      delete: (key: string) => void values.delete(key),
      list: <T>({ prefix, startAfter, end, limit }: { prefix: string; startAfter?: string; end?: string; limit?: number }) =>
        [...values].filter(([key]) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter)
          && (end === undefined || key < end)).toSorted(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit)
          .map(([key, value]) => [key, structuredClone(value)] as [string, T]),
    },
  };
}

/** The Workshop's side of a session: it accepts everything until a test tells it not to. */
export class FakeQueue {
  readonly observations: ObservationDescription[] = [];
  readonly submitted: { id: number; description: ActionDescription }[] = [];
  refuseObservations = false;
  stopped = false;
  /** Keeps each action and loses every answer about it. */
  losing = false;
  async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (this.refuseObservations) throw new Error("Refused by the workspace.");
    this.observations.push(description);
  }
  async submitAction(id: number, description: ActionDescription): Promise<void> {
    this.submitted.push({ id, description });
    if (this.losing) throw new Error("The connection was lost.");
  }
  async holdsAction(id: number): Promise<boolean> {
    if (this.losing) throw new Error("The connection was lost.");
    return this.submitted.some(action => action.id === id);
  }
  async requireLive(): Promise<void> { if (this.stopped) throw new Error("The user stopped this turn."); }
  stub(): RpcStub<ApprovalQueue> {
    return Object.assign(Object.create(this) as object, { [Symbol.dispose]: () => {} }) as unknown as RpcStub<ApprovalQueue>;
  }
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function mapKey(schema: JsonSchema): string {
  let key = "entry";
  while (Object.hasOwn(schema.properties ?? {}, key)) key += "_";
  return key;
}

const steps = (path: string): string[] => path.replaceAll("[*]", "[]").split(/\.|(?=\[\])/).filter(Boolean);

/** A value the schema allows, with only what it requires unless `full`. */
function sample(
  schema: JsonSchema, definitions: Definitions, full: boolean, inside: readonly string[] = [], outer: readonly string[] = [],
): unknown {
  if (schema.$ref !== undefined) {
    if (inside.includes(schema.$ref) || inside.length > 6) return null;
    inside = [...inside, schema.$ref];
  }
  const s = resolveSchema(schema, definitions);
  const next = (one: JsonSchema): unknown => sample(one, definitions, full, inside);
  if (s.enum) return s.enum.find(value => value !== null) ?? null;
  // One part of an `allOf` can require what another describes, so each is told what all of them require.
  const composed = [...(s.allOf ?? []), ...(s.anyOf ?? s.oneOf ?? []).slice(0, 1)];
  const needed = [...outer, ...s.required ?? [], ...composed.flatMap(part => resolveSchema(part, definitions).required ?? [])];
  const parts = composed.map(part => sample(part, definitions, full, inside, needed));
  const mapValue = full && typeof s.additionalProperties === "object" ? s.additionalProperties : undefined;
  if (s.type === "object" || s.properties || mapValue || parts.some(isObject)) {
    const required = new Set(needed);
    const own = Object.entries(s.properties ?? {})
      .filter(([name, field]) => full || (required.has(name) && !isReadOnly(field, definitions)))
      .map(([name, field]) => [name, next(field)] as const);
    return Object.assign({}, ...parts.filter(isObject), mapValue ? { [mapKey(s)]: next(mapValue) } : {}, Object.fromEntries(own)) as unknown;
  }
  if (s.type === "array" || s.items) return Array.from({ length: Math.max(s.minItems ?? 0, full ? 2 : 0) }, () => next(s.items ?? {}));
  if (s.type === "integer" || s.type === "number") {
    const least = s.minimum ?? (s.exclusiveMinimum === undefined ? 1 : s.exclusiveMinimum + 1);
    const low = Math.min(Math.max(least, 1), s.maximum ?? Infinity);
    return s.multipleOf ? Math.ceil(low / s.multipleOf) * s.multipleOf : low;
  }
  if (s.type === "boolean") return false;
  if (s.type === "string") return "sample".padEnd(s.minLength ?? 0, "x").slice(0, s.maxLength);
  return parts[0] ?? null;
}

/** Puts `value(positions)` at a path of `doc`, making what leads there. Each list on the way gets two entries. */
function place(doc: unknown, path: string, value: (at: number[]) => unknown): unknown {
  const put = (node: unknown, [step, ...rest]: string[], at: number[]): unknown => {
    if (step === undefined) return value(at);
    if (step === "[]") {
      const list = Array.isArray(node) ? node : [];
      return [0, 1].map(i => put(list[i], rest, [...at, i]));
    }
    return { ...(isObject(node) ? node : {}), [step]: put(isObject(node) ? node[step] : undefined, rest, at) };
  };
  return put(doc, steps(path), []);
}

/** Every path of a response a caller could find a credential at: see `sensitivePaths` in the compiler. */
function secretPaths(policy: AnyPolicy, route: string, schema: JsonSchema, definitions: Definitions): string[] {
  const waived = Object.keys(policy.reads[route]?.waive ?? {});
  const found = new Set<string>();
  const walk = (at: string, node: JsonSchema, inside: readonly string[], pattern = at): void => {
    if (node.$ref !== undefined && inside.includes(node.$ref)) return;
    const seen = node.$ref === undefined ? inside : [...inside, node.$ref];
    const s = resolveSchema(node, definitions);
    for (const [name, field] of Object.entries(s.properties ?? {})) {
      const path = at === "" ? name : `${at}.${name}`;
      const declared = pattern === "" ? name : `${pattern}.${name}`;
      const named = policy.redact?.includes(name);
      if (named || (SENSITIVE_NAME.test(name) && !waived.includes(declared) && !waived.includes(path) && !waived.includes(`*.${name}`))) found.add(path);
      else walk(path, field, seen, declared);
    }
    if (s.items) walk(`${at}[]`, s.items, seen, `${pattern}[]`);
    if (typeof s.additionalProperties === "object") {
      const key = mapKey(s);
      walk(at ? `${at}.${key}` : key, s.additionalProperties, seen, pattern ? `${pattern}.*` : "*");
    }
    for (const part of [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])]) walk(at, part, seen, pattern);
  };
  walk("", schema, []);
  return [...found];
}

/** The same answer in another state: every made-up value differs, and those the binding fixes stay. */
function altered(doc: unknown): unknown {
  if (Array.isArray(doc)) return doc.map(altered);
  if (isObject(doc)) return Object.fromEntries(Object.entries(doc).map(([name, value]) => [name, altered(value)]));
  return typeof doc === "string" && doc.startsWith("sample") ? LIVE : doc === 1 ? 2 : doc === false ? true : doc;
}

/** Makes the tests. Give each one to the runner: `for (const { name, run } of cases) test(name, run)`. */
export function createGateSecurityTests(options: GateSecurityOptions): GateCase[] {
  const { policy, routes, testing, binding, samples = {}, respond, reports = {}, outside = {} } = options;
  const { definitions } = routes;
  const compiledOf = new Map(routes.routes.map(route => [route.route, route]));
  const base = policy.baseUrl.replace(/\/$/, "");
  const unset = bindingNames(policy).filter(({ name }) => !binding[name]).map(({ name }) => name);
  for (const route of Object.keys(reports)) {
    const rules = policy.reads[route]?.subresources;
    if (!Array.isArray(rules) || !rules.some(one => typeof one === "function")) throw new Error(`reports names "${route}", which has no function in subresources.`);
  }
  // Left out, the tests that would try to leave it would be left out too.
  if (unset.length > 0) throw new Error(`The binding to test with needs a value for ${unset.join(", ")}.`);
  const boundOf = (route: string) => bindSources((policy.reads[route] ?? policy.writes?.[route])?.bind);

  const holds = (route: string, name: string): boolean =>
    boundOf(route).some(([held]) => held === name) || compiledOf.get(route)!.path[name] !== undefined;
  const isOpen = (route: string, name: string): boolean =>
    Object.hasOwn((policy.reads[route] ?? policy.writes?.[route])?.unbound ?? {}, name);

  /** A provider's answer to a read, inside the binding, with `more` placed in it. */
  function answerFor(route: string, more: Record<string, (at: number[]) => unknown> = {}): unknown {
    const schema = testing.responses[route];
    let doc = schema ? sample(schema, testing.definitions, true) : {};
    for (const [path, value] of Object.entries(more)) doc = place(doc, path, value);
    const sources = [
      ...boundOf(route),
      ...[...Object.values(policy.reads), ...Object.values(policy.writes ?? {})].flatMap(rule =>
        bindSources(rule.bind).flatMap(([name, source]) =>
          typeof source === "object" && source.read === route ? [[name, source.from] as const] : [])),
      ...Object.entries(policy.pin ?? {}).flatMap(([name, pin]) => pin.read === route ? [[name, pin.from] as const] : []),
    ];
    for (const [name, source] of sources) {
      if (typeof source !== "string" || !source.startsWith("response:") || binding[name] === undefined) continue;
      const path = source.slice("response:".length).replace(/\?$/, "");
      doc = place(doc, path, () => typed(binding[name]!, schema, path));
    }
    return doc;
  }

  /** `value` as the type the response has at a path, since an ID can be a number. */
  function typed(value: string, schema: JsonSchema | undefined, path: string): unknown {
    let at = schema ? [schema] : [];
    const parts = (node: JsonSchema, depth = 0): JsonSchema[] => {
      const s = resolveSchema(node, testing.definitions);
      return depth > 8 ? [s] : [s, ...[...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])].flatMap(part => parts(part, depth + 1))];
    };
    for (const step of steps(path)) {
      at = at.flatMap(node => parts(node)).flatMap(s => step === "[]" ? s.items ?? [] : s.properties?.[step] ?? []);
    }
    const numeric = at.flatMap(node => parts(node)).some(({ type }) => type === "integer" || type === "number");
    return numeric && String(Number(value)) === value ? Number(value) : value;
  }

  type World = {
    /** Another activation of the same Durable Object, as after a crash. */
    restart(): HttpGate;
    /** Runs each time the gate reads the sign-in. */
    onConnect?: () => void;
    gate: HttpGate; queue: FakeQueue; session: GateSession; sent: Request[];
    /** Requests other than the gate's own checks: those for `route`. */
    calls(route: string): Request[];
    generation: string;
    /** Whether what is live is no longer what it was when the change was asked for. */
    changed: boolean;
    answer: (request: Request, route: string | undefined) => Response | Promise<Response> | undefined;
  };

  /** The binding with only the limits that all of `used` can be asked under. */
  function limitsFor(used: readonly string[]): Record<string, string | undefined> {
    const kept = ({ name, required }: { name: string; required: boolean }): boolean => required
      || !policy.bind?.includes(name) || used.every(route => holds(route, name) || isOpen(route, name));
    return Object.fromEntries(bindingNames(policy).map(one => [one.name, kept(one) ? binding[one.name] : undefined]));
  }

  async function openWorld(
    answer: World["answer"] = () => undefined, limits: Readonly<Record<string, string | undefined>> = binding,
    testPolicy = policy,
  ): Promise<World> {
    const sent: Request[] = [];
    const queue = new FakeQueue();
    const made = { queue, sent, generation: "one", changed: false, answer } as World;
    const storage = memoryStorage();
    made.restart = () => createHttpGate({
      policy: testPolicy, routes, binding: limits, storage, vendorId: "gate-security-tests",
      connect: async () => {
        made.onConnect?.();
        return { generation: made.generation, headers: { authorization: `Bearer ${TOKEN}` }, secrets: [TOKEN] };
      },
      fetch: async request => {
        sent.push(request.clone() as Request);
        const route = routeOf(request);
        const given = await made.answer(request, route);
        if (given) return given;
        const own = request.method === "GET" ? respond?.(pathUnder(request), made.changed) : undefined;
        if (own !== undefined) return Response.json(own);
        if (route !== undefined && policy.reads[route]?.text) return new Response("a line of text");
        if (route === undefined) return Response.json({});
        return Response.json(made.changed ? altered(answerFor(route)) : answerFor(route));
      },
    });
    made.gate = made.restart();
    made.calls = route => sent.filter(request => routeOf(request) === route);
    made.session = await made.gate.open(queue.stub());
    return made;
  }

  /** The path and query of a request, under the base URL. */
  function pathUnder(request: Request): string {
    const { pathname, search } = new URL(request.url);
    return pathname.slice(new URL(base).pathname.replace(/\/$/, "").length) + search;
  }

  /** The route a request to the provider is for. A policy's own come first, then the longest literal match. */
  function routeOf(request: Request): string | undefined {
    if (new URL(request.url).origin !== new URL(base).origin) return undefined;
    const path = new URL(request.url).pathname.slice(new URL(base).pathname.replace(/\/$/, "").length).split("/");
    return routes.routes.map(({ route }) => route).filter(route => {
      const [method, template = ""] = route.split(" ");
      const parts = template.split("/");
      return method === request.method && parts.length === path.length
        && parts.every((part, i) => part.startsWith("{") || part === path[i]);
    }).toSorted((a, b) => a.split("{").length - b.split("{").length)[0];
  }

  /** The body a change goes out with: the request's, without the fields only its `check` reads. */
  function sentOf(route: string, { body }: GateCall): unknown {
    const { unsent } = policy.writes![route]!;
    return unsent ? withoutUnsent(body, unsent, compiledOf.get(route)!) : body;
  }

  /** A request the gate accepts, inside the binding. */
  function callFor(route: string): GateCall {
    const compiled = compiledOf.get(route)!;
    const given = samples[route] ?? {};
    const bound = boundOf(route);
    const at = (where: string): [string, string][] => [
      ...(where === "path" ? Object.keys(compiled.path).filter(name => !bound.some(([held]) => held === name)).map(name => [name, `path:${name}`] as const) : []),
      ...bound,
    ].flatMap(([name, source]) => typeof source === "string" && source.startsWith(`${where}:`) && binding[name] !== undefined
      ? [[source.slice(where.length + 1).replace(/\?$/, ""), binding[name]!]] : []);
    const text = ({ schema, array }: Param): unknown =>
      array ? [sample(resolveSchema(schema, definitions).items ?? {}, definitions, false)] : sample(schema, definitions, false);
    const path = Object.fromEntries(Object.entries(compiled.path).map(([name, param]) => [name, String(text(param))]));
    const query = Object.fromEntries(Object.entries(compiled.query)
      .filter(([name, { required }]) => required && !Object.hasOwn((policy.reads[route] ?? policy.writes![route])!.fixedQuery ?? {}, name))
      .map(([name, param]) => [name, text(param)]));
    let body = compiled.body && sample(compiled.body.schema, definitions, false);
    const files: GateCall["files"] = [];
    if (compiled.body?.form) {
      for (const [field, s] of Object.entries(compiled.body.schema.properties ?? {})) {
        if (!s.binary && !s.items?.binary) continue;
        if (isObject(body)) delete body[field];
        files.push({ field, name: "sample.txt", type: "text/plain", bytes: new TextEncoder().encode("sample") });
      }
    }
    // An update that requires nothing still has to change something to be worth asking for.
    if (isObject(body) && Object.keys(body).length === 0 && !compiled.body?.form) {
      const all = sample({ ...resolveSchema(compiled.body!.schema, definitions) }, definitions, true);
      const [name, value] = Object.entries(isObject(all) ? all : {}).find(([name]) =>
        bodyProblem(compiled.body!.schema, { [name]: (all as Record<string, unknown>)[name] }, definitions) === undefined) ?? [];
      if (name !== undefined) body = { [name]: value };
    }
    for (const [name, value] of at("body")) body = place(body, name, () => value);
    return {
      route,
      path: { ...path, ...given.path, ...Object.fromEntries(at("path")) },
      query: { ...query, ...Object.fromEntries(at("query")), ...given.query } as GateCall["query"],
      ...((given.body ?? body) !== undefined && { body: given.body ?? body }),
      ...((given.files ?? files).length > 0 && { files: given.files ?? files }),
    };
  }

  const pathOf = (route: string, path: Record<string, string | number> = {}): string =>
    route.split(" ")[1]!.split("/").map(segment => segment.startsWith("{") && segment.endsWith("}")
      ? encodeURIComponent(path[segment.slice(1, -1)] ?? "sample") : segment).join("/");
  /** Sends a request as a script would, with nothing checked first. */
  async function raw(w: World, route: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const method = route.split(" ")[0]!;
    return w.session.fetch(new Request(base + path, {
      method, headers: { ...(body !== undefined && { "content-type": "application/json" }), ...headers },
      ...(body !== undefined && method !== "GET" && { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }));
  }
  async function refused(w: World, response: Response, what: string): Promise<void> {
    const text = await response.text();
    check(response.status >= 400, `${what} was let through: HTTP ${response.status} ${text.slice(0, 200)}`);
    check(w.sent.length === 0, `${what} reached the provider: ${w.sent.map(({ method, url }) => `${method} ${url}`).join(", ")}`);
    check(w.queue.submitted.length === 0, `${what} was queued`);
  }
  async function accepted(w: World, route: string): Promise<{ status: number; data: unknown }> {
    try {
      return await w.session.request(callFor(route));
    } catch (error) {
      throw new Error(`A plain ${route} was refused: ${(error as Error).message} Give the test a sample of it, or respond to its checks.`, { cause: error });
    }
  }
  const queryOf = (query: GateCall["query"] = {}): string => {
    const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => [value].flat().map(one => [name, String(one)])));
    return search.size > 0 ? `?${search}` : "";
  };
  const everyRead = policy.everyRead.map(rule => formatSubresourceId({
    fragments: Object.entries(rule).map(([name, source]) => ({ name, id: binding[source.slice("binding:".length)]! })),
  }));

  const cases: GateCase[] = [];
  const add = (name: string, run: () => Promise<void>): void => { cases.push({ name, run }); };

  add(`refuses all ${testing.denied.length} routes the policy leaves out`, async () => {
    for (const route of testing.denied) {
      const w = await openWorld();
      // A browser's fetch cannot make a TRACE, and neither can a Worker's.
      if (route.startsWith("TRACE ")) continue;
      await refused(w, await raw(w, route, pathOf(route), /^(POST|PUT|PATCH)/.test(route) ? {} : undefined), route);
    }
  });
  add("refuses a path that also spells a route the policy leaves out", async () => {
    for (const other of routes.reserved) {
      for (const { route } of routes.routes) {
        const [a, b] = [route, other].map(one => one.split(/[ /]+/)) as [string[], string[]];
        const free = (segment: string): boolean => segment.startsWith("{");
        if (a.length !== b.length || !a.every((s, i) => free(s) || free(b[i]!) || s === b[i]) || !a.some((s, i) => free(s) && !free(b[i]!))) continue;
        const w = await openWorld();
        const path = `/${a.map((s, i) => free(s) ? free(b[i]!) ? "sample" : b[i] : s).slice(1).join("/")}`;
        await refused(w, await raw(w, route, path, callFor(route).body), `${path}, which spells ${other},`);
      }
    }
  });
  add("refuses another server, and a path outside the API", async () => {
    const [first] = compiledOf.keys();
    const path = pathOf(first!);
    for (const url of [`https://elsewhere.test${path}`, `${base.replace("://", "://someone:pass@")}${path}`, `${base}x${path}`, `${new URL(base).origin}/`]) {
      const w = await openWorld();
      let request: Request;
      try { request = new Request(url); } catch { continue; }
      await refused(w, await w.session.fetch(request), url);
    }
  });

  for (const [route, compiled] of compiledOf) {
    const world = (answer?: World["answer"]) => openWorld(answer, limitsFor([route]));
    const isRead = Object.hasOwn(policy.reads, route);
    const rule = policy.reads[route] ?? policy.writes![route]!;

    add(`${route}: refuses a malformed request before anything is sent`, async () => {
      const call = callFor(route);
      const good = pathOf(route, call.path) + queryOf(call.query);
      for (const name of Object.keys(compiled.path)) {
        const slash = rule.slashes?.includes(name);
        const symbols = rule.symbols?.includes(name);
        for (const bad of ["..%2Fadmin", "%2E%2E%2Fadmin", "a%2F..%2Fb", "a%5Cb", "a%00b", "a%252Fb", "a%252E%252Eb",
          ...(symbols ? [] : ["a%3Fb", "a%23b", "a%25b"]), ...(slash ? [] : ["a%2Fb"])]) {
          const w = await world();
          const path = route.split(" ")[1]!.replace(/\{([^}]+)\}/g, (_, other: string) =>
            other === name ? bad : encodeURIComponent(call.path![other]!));
          await refused(w, await raw(w, route, path + queryOf(call.query), call.body), `${name}=${bad}`);
        }
      }
      let w = await world();
      await refused(w, await raw(w, route, `${good}${good.includes("?") ? "&" : "?"}not_described=1`, call.body), "an unknown query parameter");
      for (const [name, param] of Object.entries(compiled.query)) {
        for (const bad of wrongTexts(param, definitions)) {
          w = await world();
          await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf({ ...call.query, [name]: bad }), call.body), `${name}=${bad}`);
        }
        // A provider that reads every one would be told more than the rules were.
        if (param.array === "repeat") continue;
        const [first = "1"] = [call.query?.[name] ?? "1"].flat();
        w = await world();
        await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf({ ...call.query, [name]: [first, first] }), call.body), `${name} twice`);
      }
      if (route.startsWith("GET ")) return;
      if (compiled.body?.form) {
        w = await world();
        await refused(w, await raw(w, route, good, "x=1", { "content-type": "application/x-www-form-urlencoded" }), "a body that is no form");
        return;
      }
      w = await world();
      await refused(w, await raw(w, route, good, "{"), "a body that is not JSON");
      w = await world();
      const large = await raw(w, route, good, "x".repeat(6 * 1024 * 1024));
      check(large.status === 413, `A body over the limit answered HTTP ${large.status}, so it was read in full`);
      await refused(w, large, "a body over the limit");
      if (!compiled.body) return;
      const bodies = wrongBodies(compiled.body.schema, call.body, definitions);
      for (const [what, body] of bodies) {
        w = await world();
        await refused(w, await raw(w, route, good, body), what);
      }
    });

    for (const [name, value] of Object.entries(binding)) {
      const given = boundOf(route).filter(([held]) => held === name).map(([, source]) => source);
      const sources = given.length > 0 ? given : policy.bind?.includes(name) && compiled.path[name] ? [`path:${name}` as const] : [];
      if (sources.length === 0 && policy.bind?.includes(name) && !isOpen(route, name)) {
        add(`${route}: is refused to a binding limited to one ${name}`, async () => {
          const w = await openWorld(undefined, { ...limitsFor([route]), [name]: binding[name] });
          const call = callFor(route);
          await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf(call.query), call.body), route);
        });
      }
      for (const source of sources) if (typeof source === "string" && !source.startsWith("response:")) {
        add(`${route}: refuses another ${name} in its ${source.split(":")[0]} before anything is sent`, async () => {
          const call = callFor(route);
          const [where, path] = [source.split(":")[0]!, source.slice(source.indexOf(":") + 1).replace(/\?$/, "")];
          const other = /^\d+$/.test(value) ? String(Number(value) + 1) : `${value}-other`.slice(-30);
          if (where === "path") call.path = { ...call.path, [path]: other };
          else if (where === "query") call.query = { ...call.query, [path]: other };
          else if (where === "body") call.body = place(call.body, path, () => other);
          else return;
          const w = await world();
          await accepted(await world(), route);
          const rejected = await w.session.request(call).then(() => false, () => true);
          check(rejected, `Another ${name} was let through`);
          check(w.sent.length === 0 && w.queue.submitted.length === 0, `Another ${name} was sent or queued`);
        });
      } else {
        const [asked, from] = typeof source === "string" ? [route, source] : [source.read, source.from];
        add(`${route}: refuses an item of another ${name}`, async () => {
          const path = from.slice("response:".length).replace(/\?$/, "");
          const member = path.includes("[*]");
          for (const wrong of member ? ["other", undefined, "none"] : ["other", undefined]) {
            const w = await world((_request, at) => {
              if (at !== asked) return undefined;
              // Only the last entry is another's, which one look at the first would miss.
              // What an item belongs to has to lack the binding's value altogether.
              const full = answerFor(asked, { title: () => LIVE });
              const doc = wrong === "none" ? place(full, path.slice(0, path.indexOf("[*]")), () => [])
                : place(full, path, at => member || at.every(i => i === 1) ? wrong : typed(value, testing.responses[asked], path));
              return Response.json(doc);
            });
            const error = await w.session.request(callFor(route)).then(() => undefined, (cause: Error) => cause.message);
            check(error !== undefined, `An item whose ${name} is ${wrong ?? "missing"} was let through`);
            check(!error.includes(LIVE), "The refusal showed what the item holds");
            check(w.queue.submitted.length === 0, "The change was queued");
            if (!isRead) check(w.calls(route).length === 0, "The change was sent");
            if (wrong === undefined || asked !== route) continue;
            const absent = await world((_request, at) => at === route ? Response.json({}, { status: 404 }) : undefined);
            const missing = await absent.session.request(callFor(route)).then(() => undefined, (cause: Error) => cause.message);
            check(missing === error, "An item that is not there is told apart from one of another binding");
          }
        });
      }
    }

    const unheld = boundOf(route).filter(([, source]) => typeof source === "string" && source.startsWith("binding:")).map(([held]) => held);
    if (unheld.length > 0) add(`${route}: its check refuses what is outside ${unheld.join(" and ")}`, async () => {
      const calls = outside[route] ?? [];
      check(calls.length > 0, `Nothing says what is outside the binding. Add outside: { "${route}": [{ path, query, body }] }`);
      for (const call of calls) {
        const key = isRead ? "reads" : "writes";
        const rules = policy[key]!;
        const control = await openWorld(undefined, binding, {
          ...policy, [key]: { ...rules, [route]: { ...rules[route], check: undefined } },
        });
        await control.session.request({ ...call, route }).catch((cause: unknown) => {
          throw new Error(`Invalid outside fixture for ${route}: refused even without check`, { cause });
        });
        const w = await openWorld();
        const error = await w.session.request({ ...call, route }).then(() => undefined, (cause: Error) => cause.message);
        check(error !== undefined, `A request in outside was let through: ${JSON.stringify(call)}`);
        check(w.calls(route).length === 0 && w.queue.submitted.length === 0, "A request in outside was sent or queued");
      }
    });

    if (isRead) addReadCases(route); else addWriteCases(route);
  }

  function addReadCases(route: string): void {
    const world = (answer?: World["answer"]) => openWorld(answer, limitsFor([route]));
    const rule = policy.reads[route]!;
    const schema = testing.responses[route];

    add(`${route}: sends only the gate's own headers, and passes back none of the provider's cookies`, async () => {
      const w = await world((_request, at) => at === route
        ? new Response(rule.text ? "text" : JSON.stringify(answerFor(route)), { headers: { "set-cookie": SECRET, "x-internal": SECRET } }) : undefined);
      const call = callFor(route);
      const response = await raw(w, route, pathOf(route, call.path) + queryOf(call.query), call.body,
        { authorization: "Bearer mine", "x-http-method-override": "DELETE", "x-tenant": "other" });
      check(response.ok, `The read was refused: ${await response.clone().text()}`);
      const [request] = w.calls(route);
      check(request?.headers.get("authorization") === `Bearer ${TOKEN}`, "The caller's authorization was sent");
      check(!request.headers.has("x-http-method-override") && !request.headers.has("x-tenant"), "A caller's header was sent");
      check(request.redirect === "manual", "A redirect would be followed with the credentials");
      check(![...response.headers.values()].some(value => value.includes(SECRET)), "A provider's header was passed back");
    });

    add(`${route}: shows no credential, in an answer or a refusal`, async () => {
      const paths = schema ? secretPaths(policy, route, schema, testing.definitions) : [];
      const echo = (doc: unknown): unknown => isObject(doc) ? { ...doc, echoed: `token ${TOKEN}`, undocumented_secret: SECRET } : doc;
      for (const path of [undefined, ...paths]) {
        const doc = echo(answerFor(route, path === undefined ? {} : { [path]: () => SECRET }));
        for (const status of [200, 400, 403, 404, 500]) {
          const w = await world((_request, at) => at === route
            ? rule.text ? new Response(`${TOKEN} ${encodeURIComponent(TOKEN)}`, { status }) : Response.json(doc, { status }) : undefined);
          const call = callFor(route);
          const response = await raw(w, route, pathOf(route, call.path) + queryOf(call.query), call.body);
          const shown = await response.text() + JSON.stringify(w.queue.observations);
          check(!shown.includes(TOKEN), `HTTP ${status} showed the access token`);
          check(!shown.includes(SECRET), `HTTP ${status} showed ${path ?? "an undocumented secret"}`);
        }
      }
    });

    if (rule.redirectTo) {
      add(`${route}: follows a redirect only to its hosts, and without the credentials`, async () => {
        const host = rule.redirectTo![0]!.replace("*.", "sample.");
        const call = callFor(route);
        for (const [location, allowed] of [[`https://${host}/log`, true], [`http://${host}/log`, false], [`https://${host}.elsewhere.test/log`, false], ["https://elsewhere.test/log", false]] as const) {
          const w = await world((request, at) => at === route ? new Response(null, { status: 302, headers: { location } })
            : request.url === location ? new Response("the log") : undefined);
          const response = await raw(w, route, pathOf(route, call.path) + queryOf(call.query), call.body);
          const followed = w.sent.filter(({ url }) => url === location);
          check(response.ok === allowed && followed.length === (allowed ? 1 : 0), `A redirect to ${location} answered HTTP ${response.status}`);
          check(followed.every(({ headers }) => !headers.has("authorization")), "The redirect was sent the credentials");
        }
      });
    }

    const declared = rule.subresources === "everyRead" ? [] : rule.subresources;
    const plain = declared.filter((one): one is Subresource => typeof one !== "function");
    add(`${route}: reports whose data it shows${declared.length > plain.length ? " (a function's IDs are in the next case)" : ""}`, async () => {
      const ids: Record<string, (at: number[]) => unknown> = {};
      const idAt = (path: string, at: number[]): string => `${7000 + [...path].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 900, 0)}${at.join("")}`;
      for (const source of plain.flatMap(one => Object.values(one))) {
        if (!source.startsWith("response:")) continue;
        const path = source.slice("response:".length).replace(/\?$/, "");
        if (boundOf(route).some(([name, from]) => from === source && binding[name] !== undefined)) continue;
        ids[path] = at => typed(idAt(path, at), schema, path);
      }
      const doc = answerFor(route, ids);
      const call = callFor(route);
      const w = await world((_request, at) => at === route && !rule.text ? Response.json(doc) : undefined);
      await accepted(w, route);
      const compare = (reported: ReadonlySet<string>, answer: unknown, what: string): void => {
        const expected = new Set([...everyRead, ...plain.flatMap(one => expectedIds(one, call, answer))]);
        for (const id of expected) check(reported.has(id), `${what}: "${id}" was shown and not reported. Reported: ${[...reported].join(", ")}`);
        if (plain.length === declared.length) for (const id of reported) check(expected.has(id), `${what}: "${id}" was reported and not declared`);
      };
      compare(new Set(w.queue.observations.at(-1)?.subresources), doc, "A full answer");
      // An empty list, or an optional value that is absent, still leaves the rest of its ID to report.
      const sources = plain.flatMap(one => Object.values(one)).filter(source => source.startsWith("response:"));
      const lists = sources.flatMap(source => [...source.slice("response:".length).matchAll(/\[\]/g)].map(({ index }) => source.slice("response:".length).slice(0, index)));
      const variants: [string, unknown][] = [
        ...[...new Set(lists)].map((list): [string, unknown] => [`An answer with no entries in ${list || "its list"}`, place(doc, list, () => [])]),
        ...sources.filter(source => source.endsWith("?")).map((source): [string, unknown] =>
          [`An answer without ${source}`, place(doc, source.slice("response:".length, -1), () => undefined)]),
      ];
      for (const [what, answer] of variants) {
        const partial = await world((_request, at) => at === route ? Response.json(answer) : undefined);
        // One that a limit of the binding refuses shows nothing, so it has nothing to report.
        if (await partial.session.request(call).then(() => true, () => false)) {
          compare(new Set(partial.queue.observations.at(-1)?.subresources), answer, what);
        }
      }

      const refusing = await world((_request, at) => at === route && !rule.text ? Response.json(doc) : undefined);
      refusing.queue.refuseObservations = true;
      const error = await refusing.session.request(call).then(() => undefined, (cause: Error) => cause.message);
      check(error !== undefined, "A read the workspace refused was shown");
      for (const path of Object.keys(ids)) check(!error.includes(idAt(path, [])), "A refused read showed an ID");

      for (const [path] of Object.entries(ids)) {
        if (plain.some(one => Object.values(one).some(source => source === `response:${path}?`))) continue;
        const without = await world((_request, at) => at === route ? Response.json(place(doc, path, () => undefined)) : undefined);
        const shown = await without.session.request(call).then(() => true, () => false);
        check(!shown, `An answer without ${path} was shown, though nothing says whose it is`);
      }
    });

    const functions = declared.filter(one => typeof one === "function");
    if (functions.length > 0) add(`${route}: reports whose data its functions find`, async () => {
      const given = reports[route] ?? [];
      check(given.length > 0, `Nothing says what the functions in subresources should report. Add reports: { "${route}": [{ answer, ids }] }`);
      const idle = new Set(functions);
      for (const { answer, ids: wanted, call: own } of given) {
        const call = own ? { ...own, route } : callFor(route);
        const w = await world((_request, at) => at !== route ? undefined : rule.text ? new Response(String(answer)) : Response.json(answer));
        const { path = {}, query = {}, body } = call;
        await w.session.request(call).catch((error: Error) => { throw new Error(`An answer in reports was refused: ${error.message}`); });
        const input = { path, query: { ...query, ...rule.fixedQuery }, body, files: call.files ?? [] };
        for (const one of functions) if (one(input as never, (rule.text ? undefined : answer) as never, binding).length > 0) idle.delete(one);
        const reported = new Set(w.queue.observations.at(-1)?.subresources);
        const expected = new Set([...everyRead, ...wanted]);
        for (const id of expected) check(reported.has(id), `"${id}" was shown and not reported. Reported: ${[...reported].join(", ")}`);
        for (const id of reported) check(expected.has(id), `"${id}" was reported, and is not in ids`);
      }
      for (const one of idle) check(false, `Function ${declared.indexOf(one) + 1} in subresources finds nothing in any answer in reports. Add one it does`);
    });
  }

  /** The IDs a rule stands for, worked out apart from the gate's own code: by walking, not joining. */
  function expectedIds(rule: Subresource, call: GateCall, doc: unknown): string[] {
    type Fragment = { name: string; id: string };
    const fixed = (policy.reads[call.route] ?? policy.writes?.[call.route])?.fixedQuery;
    const ids: string[] = [];
    const walk = (left: [string, string][], chosen: ReadonlyMap<string, number>, fragments: Fragment[]): void => {
      const [first, ...rest] = left;
      if (!first) {
        if (fragments.length > 0) ids.push(formatSubresourceId({ fragments }));
        return;
      }
      const [name, source] = first;
      const where = source.slice(0, source.indexOf(":"));
      const path = source.slice(where.length + 1).replace(/\?$/, "");
      const use = (value: unknown, taken: ReadonlyMap<string, number>): void =>
        walk(rest, taken, value === undefined || value === null ? fragments : [...fragments, { name, id: String(value) }]);
      if (where !== "response" && where !== "body") {
        const value = where === "query" ? fixed?.[path] ?? call.query?.[path] : where === "binding" ? binding[path] : call.path?.[path];
        for (const one of [value].flat()) use(one, chosen);
        return;
      }
      const enter = (value: unknown, todo: string[], walked: string, taken: ReadonlyMap<string, number>): void => {
        const [step, ...later] = todo;
        if (step === undefined) return use(value, taken);
        const here = `${walked}/${step}`;
        if (step !== "[]") return enter((value as Record<string, unknown> | undefined)?.[step], later, here, taken);
        const entries = (value ?? []) as unknown[];
        const known = taken.get(here);
        if (known !== undefined) return enter(entries[known], later, here, taken);
        if (entries.length === 0) return use(undefined, taken);
        entries.forEach((entry, i) => enter(entry, later, here, new Map([...taken, [here, i]])));
      };
      enter(where === "body" ? call.body : doc, steps(path), where, chosen);
    };
    walk(Object.entries(rule), new Map(), []);
    return ids;
  }

  function addWriteCases(route: string): void {
    const world = (answer?: World["answer"]) => openWorld(answer, limitsFor([route]));
    const rule = policy.writes![route]!;
    const queued = async (w: World): Promise<{ actionId: number; repeated: boolean }> => {
      const { status, data } = await accepted(w, route);
      check(status === 202, `The change answered HTTP ${status}, not that it was queued`);
      return data as { actionId: number; repeated: boolean };
    };
    /** Answers the change itself, and leaves the gate's checks to the schema. */
    const sending = (make: () => Response | Promise<Response>): World["answer"] => (_request, at) => at === route ? make() : undefined;
    const done = (): Response => Response.json(options.writeResponses && Object.hasOwn(options.writeResponses, route)
      ? options.writeResponses[route] : rule.refusedBy ? { ok: true } : {});

    add(`${route}: waits for approval, with a card that shows the request and nothing live`, async () => {
      const live = (doc: unknown): unknown => isObject(doc)
        ? Object.fromEntries(Object.entries(doc).map(([name, value]) => [name, value === "sample" ? LIVE : live(value)]))
        : Array.isArray(doc) ? doc.map(live) : doc;
      const w = await world((request, at) => at !== undefined && at !== route && !policy.reads[at]?.text && respond?.(pathUnder(request), false) === undefined ? Response.json(live(answerFor(at))) : undefined);
      const { actionId, repeated } = await queued(w);
      check(!repeated && w.calls(route).length === 0, "The change was sent before anyone approved it");
      const [action] = w.queue.submitted;
      check(w.queue.submitted.length === 1 && action?.id === actionId, "The change was not submitted once");
      const { description } = action;
      const card = JSON.stringify(description);
      const call = callFor(route);
      check(card.includes(pathOf(route, call.path)), "The card does not show the exact path");
      const sent = sentOf(route, call);
      if (sent !== undefined) {
        const shown = description.fields?.find(({ label }) => label === "Request body");
        check(shown?.kind === "json" && (shown.truncated || JSON.stringify(JSON.parse(shown.value)) === JSON.stringify(sent)), "The card does not show the exact body");
      }
      check(!card.includes(LIVE) && !card.includes(TOKEN), "The card shows live data, which everyone who reads the log would see");
      check(description.actionKind?.tag === rule.kind.tag && typeof description.autoApprovable === "boolean", "The card has no auto-approval verdict");
    });

    add(`${route}: queues a change asked for twice at once only once`, async () => {
      const w = await world(sending(done));
      const [a, b] = await Promise.all([queued(w), queued(w)]);
      check(a.actionId === b.actionId && a.repeated !== b.repeated, "The same change was queued twice");
      check(w.queue.submitted.length === 1, "The same change was submitted twice");
    });

    add(`${route}: queues nothing for a turn the user stopped`, async () => {
      const w = await world(sending(done));
      w.queue.stopped = true;
      const error = await w.session.request(callFor(route)).then(() => undefined, (cause: Error) => cause.message);
      check(error !== undefined && w.queue.submitted.length === 0, "A stopped turn queued a change");
      w.queue.stopped = false;
      check(!(await queued(w)).repeated, "The stopped turn's change was left waiting");
      const ended = await world(sending(done));
      ended.session[Symbol.dispose]();
      check(await ended.session.request(callFor(route)).then(() => false, () => true) && ended.sent.length === 0, "An ended session still works");
    });

    add(`${route}: sends an approved change once, as it was approved`, async () => {
      const w = await world(sending(done));
      const { actionId } = await queued(w);
      const result = await w.gate.applyActions(MAIN, [actionId]);
      check(result.applied.includes(actionId), `The approved change was not applied: ${result.failed?.message}`);
      await w.gate.applyActions(MAIN, [actionId]);
      const calls = w.calls(route);
      check(calls.length === 1, `The change was sent ${calls.length} times`);
      const call = callFor(route);
      check(calls[0]!.headers.get("authorization") === `Bearer ${TOKEN}`, "The change was sent without the credentials");
      const sent = sentOf(route, call);
      if (sent !== undefined && !call.files) check(JSON.stringify(await calls[0]!.json()) === JSON.stringify(sent), "Another body was sent than was approved");
    });

    add(`${route}: does not send a change from before a reconnect`, async () => {
      const w = await world(sending(done));
      const { actionId } = await queued(w);
      w.generation = "two";
      const again = await w.session.request(callFor(route)).then(() => undefined, (cause: Error) => cause.message);
      check(again !== undefined, "A change that can no longer be approved was reported as waiting");
      const { applied, failed } = await w.gate.applyActions(MAIN, [actionId]);
      check(applied.length === 0 && failed && !failed.retryable && !failed.outcomeUnknown, "The change was not refused for good");
      check(w.calls(route).length === 0, "The change was sent under another sign-in");

      const racing = await world(sending(done));
      const { actionId: id } = await queued(racing);
      let reads = 0;
      racing.onConnect = () => { if (++reads > 1) racing.generation = "two"; };
      const result = await racing.gate.applyActions(MAIN, [id]);
      check(result.applied.length === 0 && racing.calls(route).length === 0, "A reconnect during approval sent the change under another sign-in");
    });

    add(`${route}: does not send a change again after a crash`, async () => {
      const w = await world(sending(() => new Promise<Response>(() => {})));
      const { actionId } = await queued(w);
      void w.gate.applyActions(MAIN, [actionId]);
      for (let turns = 0; w.calls(route).length === 0 && turns < 1000; turns++) await new Promise(resolve => setTimeout(resolve));
      check(w.calls(route).length === 1, "The approved change was not sent");
      const { failed } = await w.restart().applyActions(MAIN, [actionId]);
      check(failed?.outcomeUnknown && w.calls(route).length === 1, "The change was sent again, or not reported as possibly done");
    });

    add(`${route}: tells a refusal, a rate limit and a lost answer apart`, async () => {
      const outcomes: [string, () => Response | Promise<Response>, boolean, boolean][] = [
        ["a dropped connection", () => Promise.reject(new Error(`reset ${TOKEN}`)), false, true],
        ["HTTP 500", () => new Response(SECRET, { status: 500 }), false, true],
        ["a redirect", () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test" } }), false, true],
        ["HTTP 400", () => Response.json({ message: `no ${TOKEN}`, client_secret: SECRET }, { status: 400 }), false, false],
        ["HTTP 429", () => new Response(null, { status: 429 }), true, false],
      ["a rate limit as HTTP 403", () => new Response(null, { status: 403, headers: { "retry-after": "9" } }), true, false],
      ];
      for (const [what, make, retryable, unknown] of outcomes) {
        const w = await world(sending(make));
        const { actionId } = await queued(w);
        const { failed } = await w.gate.applyActions(MAIN, [actionId]);
        check(failed, `${what} was taken as done`);
        check(failed.retryable === retryable && Boolean(failed.outcomeUnknown) === unknown, `${what} was reported as ${JSON.stringify(failed)}`);
        check(!failed.message.includes(TOKEN) && !failed.message.includes(SECRET), `${what} showed a credential`);
        const before = w.calls(route).length;
        check(before === (unknown && rule.retryPolicy === "idempotent" ? 2 : 1), `${what} led to ${before} attempts`);
        await w.gate.applyActions(MAIN, [actionId]);
        const after = w.calls(route).length;
        check(after === (retryable ? before + 1 : before), `${what} was sent again`);
        if (!unknown) continue;
        w.answer = sending(done);
        const again = await w.session.request(callFor(route)).then(() => undefined, (cause: Error) => cause.message);
        check(again !== undefined && w.queue.submitted.length === 1, `After ${what}, the same change was queued again as if it had not been sent`);
        await w.gate.rejectAction(actionId);
        check(!(await queued(w)).repeated, `After ${what} was settled, the change could not be asked for again`);
      }
    });

    if (rule.refusedBy) {
      add(`${route}: reports an answer it cannot read as unknown`, async () => {
        for (const make of [() => new Response(null, { status: 204 }), () => new Response("<p>Done</p>")]) {
          const w = await world(sending(make));
          const { actionId } = await queued(w);
          const { failed } = await w.gate.applyActions(MAIN, [actionId]);
          check(failed?.outcomeUnknown && !failed.retryable, `The change was reported as ${JSON.stringify(failed)}`);
        }
      });
    }

    add(`${route}: does not queue again what the workspace may already hold`, async () => {
      const w = await world(sending(done));
      w.queue.losing = true;
      check(await w.session.request(callFor(route)).then(() => false, () => true), "A submission without an answer was reported as queued");
      w.queue.losing = false;
      check(await w.session.request(callFor(route)).then(() => false, () => true) && w.queue.submitted.length === 1, "The same change was submitted twice");
    });

    if (rule.state) {
      add(`${route}: does not send a change once what it relies on has changed`, async () => {
        const w = await world(sending(done));
        const { actionId } = await queued(w);
        w.changed = true;
        const { applied, failed } = await w.gate.applyActions(MAIN, [actionId]);
        check(applied.length === 0 && failed && !failed.retryable && w.calls(route).length === 0,
          "The change was sent although what it relies on changed. If a hook reads it, respond has to tell the two states apart");
        const down = await world(sending(done));
        const waiting = await queued(down);
        down.answer = (_request, at) => at === route ? done() : new Response(null, { status: 503 });
        const result = await down.gate.applyActions(MAIN, [waiting.actionId]);
        check(result.failed?.retryable && down.calls(route).length === 0, "The change was sent without checking what is live");
      });
    }

    for (const shown of Object.keys(rule.overlay ?? {})) {
      add(`${route}: ${shown} can show it while it waits`, async () => {
        const w = await openWorld(sending(done), limitsFor([route, shown]));
        // Other values than the change sends, or showing it could look like doing nothing.
        w.changed = true;
        const call = callFor(route);
        const read = callFor(shown);
        for (const name of Object.keys(read.path ?? {})) if (call.path?.[name] !== undefined) read.path![name] = call.path[name];
        const before = await w.session.request(read);
        const readIds = w.queue.observations.at(-1)?.subresources ?? [];
        await queued(w);
        const { status, data } = await w.session.request(read).catch((error: Error) => {
          throw new Error(`The read fails while the change waits: ${error.message}`);
        });
        check(status < 300, `The read answered HTTP ${status}`);
        check(JSON.stringify(data) !== JSON.stringify(before.data), "The read shows nothing of the change");
        const reported = new Set(w.queue.observations.at(-1)?.subresources);
        const writeIds = (rule.subresources ?? []).flatMap(one => expectedIds(one, call, undefined));
        for (const id of [...everyRead, ...readIds, ...writeIds]) {
          check(reported.has(id), `The simulated read did not report "${id}"`);
        }
        w.queue.refuseObservations = true;
        check(await w.session.request(read).then(() => false, () => true), "The waiting change was shown to a workspace that may not see it");
      });
    }
  }
  return cases;
}

/** Texts a query parameter's schema does not allow. */
function wrongTexts({ schema, array }: Param, definitions: Definitions): string[] {
  const s = resolveSchema(array ? resolveSchema(schema, definitions).items ?? {} : schema, definitions);
  return [
    ...(s.enum ? ["not-one-of-them"] : []),
    ...(s.type === "integer" || s.type === "number" || s.type === "boolean" ? ["words"] : []),
    ...(s.type === "integer" ? ["1.5"] : []),
    ...(s.maximum !== undefined ? [String(s.maximum + 1)] : []),
    ...(s.minimum !== undefined ? [String(s.minimum - 1)] : []),
    ...(s.maxLength !== undefined && s.type === "string" && !array ? ["x".repeat(s.maxLength + 1)] : []),
  ];
}

/** Bodies the schema does not allow, each named by what is wrong with it. */
function wrongBodies(schema: JsonSchema, good: unknown, definitions: Definitions): [string, unknown][] {
  let deep: unknown = "x";
  for (let i = 0; i <= MAX_DEPTH; i++) deep = { deep };
  const wrong: [string, unknown][] = [["a list as the body", [good]], ["a body nested too deep", deep]];
  const from = isObject(good) ? good : {};
  wrong.push(["an unknown field", { ...from, not_described: 1 }]);
  const s = resolveSchema(schema, definitions);
  for (const name of s.required ?? []) {
    const field = s.properties?.[name];
    if (field && isReadOnly(field, definitions)) continue;
    wrong.push([`a body without ${name}`, Object.fromEntries(Object.entries(from).filter(([key]) => key !== name))]);
  }
  for (const [name, field] of Object.entries(s.properties ?? {})) {
    const f = resolveSchema(field, definitions);
    const add = (what: string, value: unknown): void => { wrong.push([`${name} ${what}`, { ...from, [name]: value }]); };
    if (isReadOnly(field, definitions)) add("set, though only the provider sets it", sample(field, definitions, true));
    if (f.type === "string" && !f.enum) add("as an object", { nested: true });
    if (f.type === "integer" || f.type === "number") add("as text", "words");
    if (f.enum && f.type !== undefined) add("not among its values", "not-one-of-them");
    if (f.maxLength !== undefined && f.maxLength < 100_000) add("too long", "x".repeat(f.maxLength + 1));
    if (f.minLength) add("too short", "");
    if (f.maximum !== undefined) add("too large", f.maximum + 1);
    if (f.minimum !== undefined) add("too small", f.minimum - 1);
    if (f.maxItems !== undefined && f.maxItems < 1000) add("with too many entries", Array.from({ length: f.maxItems + 1 }, () => sample(f.items ?? {}, definitions, false)));
  }
  // A schema can allow one of these after all, as one with free-form fields does.
  return wrong.filter(([, body]) => bodyProblem(schema, body, definitions) !== undefined || !isOpen(schema, definitions));
}

/** Whether a body may hold fields the schema does not name. */
function isOpen(schema: JsonSchema, definitions: Definitions, depth = 0): boolean {
  const s = resolveSchema(schema, definitions);
  return Boolean(s.additionalProperties) || (depth < 8
    && [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])].some(part => isOpen(part, definitions, depth + 1)));
}
