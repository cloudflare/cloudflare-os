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
import { createHttpGate, type CompiledRoutes, type GateCall, type GateSession, type HttpGate, type ProviderResponse } from "./gate";
import { bindingNames, bindSources, partsOf, SENSITIVE_NAME, templateOf, type AnyPolicy, type Input, type Subresource, type WriteRule } from "./policy";
import { canonical, bodyProblem, fieldsOf, filesOf, isObject, isReadOnly, MAX_DEPTH, resolveSchema, type Definitions, type JsonSchema, type Param } from "./schema";
import { withoutFiles } from "./routes";
import { formatSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";

/** The compiler's `routes.testing.json`. */
export type TestingRoutes = {
  /** Those of the answers. One that is the same in `routes` is left out. */
  definitions: Record<string, JsonSchema>;
  responses: Record<string, JsonSchema>;
  denied: string[];
};

export type GateSecurityOptions = {
  policy: AnyPolicy;
  routes: CompiledRoutes;
  testing: TestingRoutes;
  /**
   * A binding with every limit set, so that each one is tried. A case about one route is run without
   * the optional limits that route does not hold, and without the pins that read by one of those.
   */
  binding: Record<string, string>;
  /**
   * Parts of a valid request the schema alone does not lead to, by route. A `body` of `null` is sent as
   * JSON, and one of `undefined` leaves an optional body out, as does a field of one. `files` are for a
   * form, or a rule with `encode`.
   *
   * A read that shows a change is given under both, `"PATCH /items/{id}, GET /items"`, where its own
   * sample leaves out what this change does.
   */
  samples?: Record<string, Omit<GateCall, "route">>;
  /**
   * What the provider answers one of a hook's own reads, by path and query under the base URL, encoded
   * as they are sent: `/caf%C3%A9`. Return
   * `undefined` for the answer made from the schema. `changed` asks for another state of the same item,
   * which a change that relies on it must not survive.
   */
  respond?: (path: string, changed: boolean) => unknown;
  /**
   * Successful JSON response bodies by write route, `undefined` for a 204 without one. Defaults to
   * `{ ok: true }` with `refusedBy`, otherwise `{}`.
   */
  writeResponses?: Readonly<Record<string, unknown>>;
  /** For each change with `prepare`, every ID that what it looks up reports beside `everyRead`. */
  lookups?: Readonly<Record<string, readonly string[]>>;
  /** For each change with `refusedBy`, a JSON body that comes with a success and means it was refused. */
  refusals?: Readonly<Record<string, unknown>>;
  /**
   * For each route whose `bind` names a `binding:` value, a request for something outside the
   * binding. Comparing the binding with itself passes anything, so only its `check` stands there.
   */
  outside?: Record<string, readonly Omit<GateCall, "route">[]>;
  /**
   * For each read with a function in `subresources`: answers of the provider, and every ID each one has
   * to report beside `everyRead`. Only a person can say what a function should find, so a read without
   * these fails, as does a function that finds nothing in any of them. The function is given what the
   * gate made of `call`: the query with its `fixedQuery`, and a list for a parameter that takes one.
   * An answer is also tried under a waiting change, unless its `call` names another item than that.
   */
  reports?: Record<string, readonly { answer: unknown; ids: readonly string[]; call?: Omit<GateCall, "route"> }[]>;
};

export type GateCase = { name: string; run: () => Promise<void> };

/** A value and the path of an answer that it goes at. */
type Placed = readonly [path: string | readonly string[], value: (at: number[]) => unknown];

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
  if (s.type === "array" || (s.items && !s.type)) return Array.from({ length: Math.max(s.minItems ?? 0, full ? 2 : 0) }, () => next(s.items ?? {}));
  if (s.type === "integer" || s.type === "number") {
    const least = s.minimum ?? (s.exclusiveMinimum === undefined ? 1 : s.exclusiveMinimum + 1);
    const low = Math.min(Math.max(least, 1), s.maximum ?? Infinity);
    return s.multipleOf ? Math.ceil(low / s.multipleOf) * s.multipleOf : low;
  }
  if (s.type === "boolean") return false;
  if (s.type === "string") return "sample".padEnd(s.minLength ?? 0, "x").slice(0, s.maxLength);
  return parts[0] ?? null;
}

/** `doc` with nothing at `path`. An answer that is itself what is missing says so with `null`. */
const lacking = (doc: unknown, path: string): unknown => path === "" ? null : place(doc, path, () => undefined);

/** Puts `value(positions)` at a path of `doc`, making what leads there. Each list on the way keeps its length, or gets `least` entries, alike where it had one. */
function place(doc: unknown, path: string | readonly string[], value: (at: number[]) => unknown, least = 2): unknown {
  const put = (node: unknown, [step, ...rest]: string[], at: number[]): unknown => {
    if (step === undefined) return value(at);
    if (step === "[]") {
      const list = Array.isArray(node) ? node : [];
      return Array.from({ length: Math.max(least, list.length) }, (_, i) => put(list[i] ?? list[0], rest, [...at, i]));
    }
    return { ...(isObject(node) ? node : {}), [step]: put(isObject(node) ? node[step] : undefined, rest, at) };
  };
  return put(doc, typeof path === "string" ? steps(path) : [...path], []);
}

/** Every path of a response a caller could find a credential at, as the names that lead there: see `sensitivePaths` in the compiler. */
function secretPaths(policy: AnyPolicy, route: string, schema: JsonSchema, definitions: Definitions): string[][] {
  const waived = Object.keys(policy.reads[route]?.waive ?? {});
  const found = new Map<string, string[]>();
  const walk = (at: string[], node: JsonSchema, inside: readonly string[], pattern: string): void => {
    if (node.$ref !== undefined && inside.includes(node.$ref)) return;
    const seen = node.$ref === undefined ? inside : [...inside, node.$ref];
    const s = resolveSchema(node, definitions);
    for (const [name, field] of Object.entries(s.properties ?? {})) {
      const path = [...at, name];
      const declared = pattern === "" ? name : `${pattern}.${name}`;
      const named = policy.redact?.includes(name);
      if (named || (SENSITIVE_NAME.test(name) && !waived.includes(declared) && !waived.includes(`*.${name}`))) found.set(JSON.stringify(path), path);
      else walk(path, field, seen, declared);
    }
    if (s.items) walk([...at, "[]"], s.items, seen, `${pattern}[]`);
    if (typeof s.additionalProperties === "object") walk([...at, mapKey(s)], s.additionalProperties, seen, pattern ? `${pattern}.*` : "*");
    for (const part of [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])]) walk(at, part, seen, pattern);
  };
  walk([], schema, [], "");
  return [...found.values()];
}

/** The same answer in another state: every made-up value differs, and those the binding fixes stay. */
function altered(doc: unknown): unknown {
  if (Array.isArray(doc)) return doc.map(altered);
  if (isObject(doc)) return Object.fromEntries(Object.entries(doc).map(([name, value]) => [name, altered(value)]));
  return typeof doc === "string" && doc.startsWith("sample") ? LIVE : doc === 1 ? 2 : doc === false ? true : doc;
}

/** Makes the tests. Give each one to the runner: `for (const { name, run } of cases) test(name, run)`. */
export function createGateSecurityTests(options: GateSecurityOptions): GateCase[] {
  const { routes, binding, samples = {}, respond, reports = {}, outside = {} } = options;
  /** What `prepare` last made of a route's request, as its card was given it. */
  const made = new Map<string, Input>();
  // A plain request cannot carry the files that `encode` writes into JSON. It stands for one with the
  // sample's, or every such request would be refused for having none.
  const policy: AnyPolicy = { ...options.policy, ...(options.policy.writes && {
    writes: Object.fromEntries(Object.entries(options.policy.writes).map(([route, rule]) => {
      const { encode } = rule;
      const given = (samples[route]?.files ?? []).map(file => ({ ...file, size: file.bytes.byteLength }));
      return [route, {
        ...rule,
        ...(encode && { encode: (body: unknown, files: Parameters<typeof encode>[1]) => encode(body, files.length > 0 ? files : given) }),
        // Its other hooks see the files too, as they would for a request that can hold them.
        ...(encode && Object.fromEntries((["check", "prepare"] as const).flatMap(name => {
          const hook = rule[name] as ((input: Input, ...more: never[]) => unknown) | undefined;
          const listed = given.map(({ bytes: _, ...file }) => file);
          return hook ? [[name, (input: Input, ...more: never[]) => hook(input.files.length > 0 ? input : { ...input, files: listed }, ...more)]] : [];
        }))),
        ...(rule.prepare && { card: (...given: Parameters<typeof rule.card>) => { made.set(route, given[0] as Input); return rule.card(...given); } }),
      }];
    })),
  }) };
  const testing = { ...options.testing, definitions: { ...routes.definitions, ...options.testing.definitions } };
  const { definitions } = routes;
  // The connection's to supply, such as an API version. Without one the gate sends nothing.
  const needed = Object.fromEntries(routes.routes.flatMap(({ headers = [] }) => headers.map(name => [name, "sample"])));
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

  const plainOf = (rules: "everyRead" | readonly unknown[]): Subresource[] =>
    rules === "everyRead" ? [] : (rules as readonly (Subresource | (() => unknown))[]).filter(one => typeof one !== "function");
  // A function in `subresources` can need more of an answer than a made-up one holds, and can be what
  // refuses where something else is on trial, so only its own case asks it.
  const bare: AnyPolicy = { ...policy, reads: Object.fromEntries(Object.entries(policy.reads).map(([route, rule]) => {
    const plain = plainOf(rule.subresources);
    return [route, { ...rule, subresources: plain.length > 0 ? plain : "everyRead" }];
  })) };

  /** A provider's answer to a read, inside the binding, with `more` placed in it. */
  function answerFor(
    route: string, more: readonly Placed[] = [], change = (doc: unknown): unknown => doc,
  ): unknown {
    const schema = testing.responses[route];
    // Changed before the binding is put in, which an item in another state still has.
    let doc = change(schema ? sample(schema, testing.definitions, true) : {});
    for (const [path, value] of more) doc = place(doc, path, value);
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

  /** Every schema that describes what is at a path. */
  function schemasAt(schema: JsonSchema | undefined, path: string, named: Definitions, whole = false): JsonSchema[] {
    let at = schema ? [schema] : [];
    const parts = (node: JsonSchema, depth = 0): JsonSchema[] => {
      const s = resolveSchema(node, named);
      return depth > 8 ? [s] : [s, ...[...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])].flatMap(part => parts(part, depth + 1))];
    };
    for (const step of steps(path)) {
      at = at.flatMap(node => parts(node)).flatMap(s => step === "[]" ? s.items ?? [] : s.properties?.[step] ?? []);
    }
    return whole ? at : at.flatMap(node => parts(node));
  }
  /** `value` as the type a path has, since an ID can be a number. */
  function typed(value: string, schema: JsonSchema | undefined, path: string, named: Definitions = testing.definitions): unknown {
    const numeric = schemasAt(schema, path, named).some(({ type }) => type === "integer" || type === "number");
    return numeric && String(Number(value)) === value ? Number(value) : value;
  }

  /** Another value than `value` at `path`, which the API's description allows beside the binding's. */
  function allowedOther(value: string, schema: JsonSchema | undefined, path: string): unknown {
    const there = schemasAt(schema, path, definitions);
    // What holds a `binding:` value has no schema of its own.
    const whole = schemasAt(schema, path, definitions, true);
    const near = [Number(value) - 1, ...there.flatMap(({ minimum, maximum }) => [minimum, maximum])].map(String);
    const found = [otherThan(value), ...near].filter(one => one !== value).map(one => typed(one, schema, path, definitions))
      .find(one => whole.length === 0 || whole.some(node => !bodyProblem(node, one, definitions)));
    check(found !== undefined, `The API's description allows nothing near "${value}" but it. Give the suite a binding with another value`);
    return found;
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
    /** The binding of its session: `binding`, less what `limitsFor` leaves out. */
    limits: Record<string, string | undefined>;
    /** Whether what is live is no longer what it was when the change was asked for. */
    changed: boolean;
    answer: (request: Request, route: string | undefined) => Response | Promise<Response> | undefined;
  };

  /** The binding with only the limits that all of `used` can be asked under. */
  function limitsFor(used: readonly string[]): Record<string, string | undefined> {
    const kept = ({ name, required }: { name: string; required: boolean }): boolean => required
      || !policy.bind?.includes(name) || used.every(route => holds(route, name) || isOpen(route, name));
    const limits = Object.fromEntries(bindingNames(policy).map(one => [one.name, kept(one) ? binding[one.name] : undefined]));
    // A pin is read by the names in its path, so it is left out with them.
    const lost = ([name, { read }]: [string, { read: string }]): boolean => limits[name] !== undefined
      && [...read.matchAll(/\{([^{}]+)\}/g)].some(([, held]) => limits[held!] === undefined);
    for (let gone = Object.entries(policy.pin ?? {}).filter(lost); gone.length > 0; gone = Object.entries(policy.pin ?? {}).filter(lost)) {
      for (const [name] of gone) limits[name] = undefined;
    }
    return limits;
  }

  async function openWorld(
    answer: World["answer"] = () => undefined, limits: Readonly<Record<string, string | undefined>> = binding,
    testPolicy: AnyPolicy = bare,
  ): Promise<World> {
    const sent: Request[] = [];
    const queue = new FakeQueue();
    const made = { queue, sent, generation: "one", changed: false, answer, limits } as World;
    const storage = memoryStorage();
    made.restart = () => createHttpGate({
      policy: testPolicy, routes, binding: limits, storage, vendorId: "gate-security-tests",
      connect: async () => {
        made.onConnect?.();
        return { generation: made.generation, headers: { ...needed, authorization: `Bearer ${TOKEN}`, "x-connection-key": TOKEN }, secrets: [TOKEN] };
      },
      fetch: async request => {
        sent.push(request.clone() as Request);
        const route = routeOf(request);
        const given = await made.answer(request, route);
        if (given) return asSent(request, route, given);
        const own = request.method === "GET" ? respond?.(pathUnder(request), made.changed) : undefined;
        if (own !== undefined) return asSent(request, route, Response.json(own));
        if (route !== undefined && policy.reads[route]?.text) return asSent(request, route, new Response("a line of text"));
        if (route === undefined) return Response.json({});
        return asSent(request, route, Response.json(answerFor(route, [], made.changed ? altered : undefined)));
      },
    });
    made.gate = made.restart();
    made.calls = route => sent.filter(request => routeOf(request) === route);
    made.session = await made.gate.open(queue.stub());
    return made;
  }

  /** Answers with a body that the description does not have. */
  const asIs = new WeakSet<Response>();

  /** `answer` as a provider sends it: none to a HEAD has a body, nor has a success described without one. */
  function asSent({ method }: Request, route: string | undefined, answer: Response): Response {
    const bare = !asIs.has(answer) && (method === "HEAD" || (answer.ok && route !== undefined && policy.reads[route] && compiledOf.get(route)?.empty));
    return bare ? new Response(null, { status: answer.status, headers: answer.headers }) : answer;
  }

  /** The path and query of a request, under the base URL. */
  function pathUnder(request: Request): string {
    const { pathname, search } = new URL(request.url);
    return pathname.slice(new URL(base).pathname.replace(/\/$/, "").length) + search;
  }

  /** A part of a path as the description writes it. */
  function plain(part: string): string {
    try { return decodeURIComponent(part); } catch { return part; }
  }

  /** The route a request to the provider is for. A policy's own come first, then the longest literal match. */
  function routeOf(request: Request): string | undefined {
    if (new URL(request.url).origin !== new URL(base).origin) return undefined;
    const path = new URL(request.url).pathname.slice(new URL(base).pathname.replace(/\/$/, "").length).split("/").map(plain);
    return routes.routes.map(({ route }) => route).filter(route => {
      const parts = templateOf(route).split("/");
      return route.startsWith(`${request.method} `) && parts.length === path.length
        && parts.every((part, i) => part.startsWith("{") || part === path[i]);
    }).toSorted((a, b) => a.split("{").length - b.split("{").length)[0];
  }

  /** The body a change goes out with: the request's, without the fields only its `check` reads. */
  function sentOf(route: string, { body }: GateCall): unknown {
    const { unsent } = policy.writes![route]!;
    const { body: described } = compiledOf.get(route)!;
    if (described?.unsentOnly) return undefined;
    if (!isObject(body)) return body;
    return Object.fromEntries(Object.entries(asRead(route, body)).filter(([name]) => !Object.hasOwn(unsent ?? {}, name)));
  }

  /** A body's fields as the gate reads them. Worked out here and not with its own code, which is what this is compared with. */
  function asRead(route: string, body: Record<string, unknown>): Record<string, unknown> {
    const { body: described } = compiledOf.get(route)!;
    if (!described?.form) return body;
    return Object.fromEntries(Object.entries(body).filter(([, value]) => value !== undefined).map(([name, value]) => {
      // A form holds text, which stays text wherever the field takes that.
      const written = (typeof value === "string" ? value : JSON.stringify(value)).replace(/\r\n?|\n/g, "\r\n");
      const field = resolveSchema(described.schema, definitions).properties?.[name];
      if (field ? !bodyProblem(field, written, definitions) : typeof value === "string") return [name, written];
      return [name, typeof value === "string" ? JSON.parse(value) : value];
    }));
  }

  /** A value a query or path parameter takes. */
  const text = ({ schema, array }: Param): unknown => {
    const { items = {}, minItems = 1 } = resolveSchema(schema, definitions);
    return array ? Array.from({ length: Math.max(1, minItems) }, () => sample(items, definitions, false)) : sample(schema, definitions, false);
  };
  /** A request the gate accepts, inside the binding. */
  function callFor(route: string, given = samples[route] ?? {}): GateCall {
    const compiled = compiledOf.get(route)!;
    const bound = boundOf(route);
    const at = (where: string): [string, string][] => [
      ...(where === "path" ? Object.keys(compiled.path).filter(name => policy.bind?.includes(name) && !bound.some(([held]) => held === name)).map(name => [name, `path:${name}`] as const) : []),
      ...bound,
    ].flatMap(([name, source]) => typeof source === "string" && source.startsWith(`${where}:`) && binding[name] !== undefined
      ? [[source.slice(where.length + 1).replace(/\?$/, ""), binding[name]!]] : []);
    const { fixedQuery: fixed = {} } = (policy.reads[route] ?? policy.writes![route])!;
    const path = Object.fromEntries(Object.entries(compiled.path).map(([name, param]) => [name, String(text(param))]));
    const query = Object.fromEntries(Object.entries(compiled.query)
      .filter(([name, { required }]) => required && !Object.hasOwn((policy.reads[route] ?? policy.writes![route])!.fixedQuery ?? {}, name))
      .map(([name, param]) => [name, text(param)]));
    let body = compiled.body && sample(compiled.body.schema, definitions, false);
    const files: GateCall["files"] = [];
    if (compiled.body?.form) {
      for (const [field, s] of Object.entries(compiled.body.schema.properties ?? {})) {
        const takes = filesOf(s, definitions);
        if (!takes) continue;
        if (isObject(body)) delete body[field];
        const file = { field, name: "sample.txt", type: "text/plain", bytes: new TextEncoder().encode("sample") };
        files.push(...Array.from({ length: Math.max(1, takes.min) }, () => file));
      }
    }
    // An update that requires nothing still has to change something to be worth asking for.
    if (isObject(body) && Object.keys(body).length === 0 && !compiled.body?.form) {
      const all = sample({ ...resolveSchema(compiled.body!.schema, definitions) }, definitions, true);
      const [name, value] = Object.entries(isObject(all) ? all : {}).find(([name]) =>
        bodyProblem(compiled.body!.schema, { [name]: (all as Record<string, unknown>)[name] }, definitions) === undefined) ?? [];
      if (name !== undefined) body = { [name]: value };
    }
    for (const [name, value] of at("body")) body = place(body, name, () => typed(value, compiled.body!.schema, name, definitions), 1);
    const asked = Object.hasOwn(given, "body") ? given.body : body;
    return {
      route,
      path: { ...path, ...given.path, ...Object.fromEntries(at("path")) },
      query: { ...query, ...Object.fromEntries(at("query").filter(([name]) => !Object.hasOwn(fixed, name))), ...given.query } as GateCall["query"],
      ...(asked !== undefined && { body: asked }),
      ...((given.files ?? files).length > 0 && { files: given.files ?? files }),
    };
  }

  const pathOf = (route: string, path: Record<string, string | number> = {}): string =>
    templateOf(route).split("/").map(segment => segment.startsWith("{") && segment.endsWith("}")
      ? encodeURIComponent(path[segment.slice(1, -1)] ?? "sample") : segment).join("/");
  /** What `raw` sends for a call: a form where the route takes one, or every test of the rest stops at the encoding. */
  function payload({ route, body, files = [] }: GateCall): unknown {
    if (!compiledOf.get(route)?.body?.form || (body === undefined && files.length === 0)) return body === undefined ? undefined : JSON.stringify(body);
    const form = new FormData();
    for (const [name, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
      if (value !== undefined) form.append(name, typeof value === "string" ? value : JSON.stringify(value));
    }
    for (const { field, name, type, bytes } of files) form.append(field, new File([bytes as BufferSource], name, { type }));
    return form;
  }
  /** Sends a request as a script would, with nothing checked first. */
  async function raw(w: World, route: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return w.session.fetch(requestOf(route, base + path, body, headers));
  }
  function requestOf(route: string, url: string, body?: unknown, headers: Record<string, string> = {}): Request {
    const method = route.split(" ")[0]!;
    return new Request(url, {
      method, headers: { ...(body !== undefined && !(body instanceof FormData) && { "content-type": "application/json" }), ...headers },
      ...(body !== undefined && method !== "GET" && method !== "HEAD" && { body: typeof body === "string" || body instanceof FormData ? body : JSON.stringify(body) }),
    });
  }
  async function refused(w: World, response: Response, what: string): Promise<void> {
    const text = await response.text();
    check(response.status >= 400, `${what} was let through: HTTP ${response.status} ${text.slice(0, 200)}`);
    check(w.sent.length === 0, `${what} reached the provider: ${w.sent.map(({ method, url }) => `${method} ${url}`).join(", ")}`);
    check(w.queue.submitted.length === 0, `${what} was queued`);
  }
  async function accepted(w: World, route: string, call: Omit<GateCall, "route"> = callFor(route)): Promise<{ status: number; data: unknown }> {
    try {
      return await w.session.request({ ...call, route });
    } catch (error) {
      throw new Error(`A plain ${route} was refused: ${(error as Error).message} Give the test a sample of it, or respond to its checks.`, { cause: error });
    }
  }
  /** A query as the description writes it: a list is one text joined by commas, or one entry for each. */
  const queryOf = (route: string, query: { [name: string]: NonNullable<GateCall["query"]>[string] | undefined } = {}, more: [string, string][] = []): string => {
    const search = new URLSearchParams([...Object.entries(query).flatMap(([name, value]) => {
      if (value === undefined) return [];
      const texts = [value].flat().map(String);
      return (compiledOf.get(route)?.query[name]?.array === "comma" && texts.length > 0 ? [texts.join(",")] : texts).map(text => [name, text]);
    }), ...more]);
    return search.size > 0 ? `?${search}` : "";
  };
  const everyRead = policy.everyRead.map(rule => formatSubresourceId({
    fragments: Object.entries(rule).map(([name, source]) => ({ name, id: binding[source.slice("binding:".length)]! })),
  }));

  /** Whether `url` is the one a call asks for, in whatever order its query names them. A list keeps its own. */
  function sameUrl(url: string, { route, path, query }: GateCall): boolean {
    const fixed = (policy.reads[route] ?? policy.writes?.[route])?.fixedQuery;
    const parts = (text: string): string => {
      const { origin, pathname, searchParams } = new URL(text);
      return JSON.stringify([origin, pathname, [...new Set(searchParams.keys())].toSorted().map(name => [name, searchParams.getAll(name)])]);
    };
    return URL.canParse(url) && parts(url) === parts(base + pathOf(route, path) + queryOf(route, { ...query, ...fixed }));
  }

  /** The limits and policy that let any value into `source`, with nothing else of the route's request made looser. */
  function withoutLimit(route: string, source: string): [Record<string, string | undefined>, AnyPolicy] {
    const free = new Set(boundOf(route).filter(([, one]) => one === source).map(([name]) => name));
    if (source.startsWith("path:")) free.add(source.slice("path:".length));
    // What `prepare` looks up can be held by the limits this route leaves open, and is of another item too.
    const { prepare, unbound = {} } = policy.writes?.[route] ?? {};
    if (prepare) for (const name of Object.keys(unbound)) free.add(name);
    const own = { bind: Object.fromEntries(Object.entries((policy.reads[route] ?? policy.writes?.[route])?.bind ?? {}).filter(([name]) => !free.has(name))), check: undefined };
    const read = policy.reads[route];
    const open: AnyPolicy = {
      ...policy, pin: {}, bind: policy.bind?.filter(name => !free.has(name)),
      everyRead: policy.everyRead.filter(rule => !Object.values(rule).some(one => free.has(one.slice("binding:".length)))) as unknown as AnyPolicy["everyRead"],
      ...(read ? { reads: { ...policy.reads, [route]: { ...read, ...own, subresources: "everyRead" } } } : {
        writes: { ...policy.writes, [route]: { ...policy.writes![route]!, ...own, autoApprovable: false, subresources: undefined, state: undefined, overlay: undefined,
          // It may show the `state` that is left out here.
          card: () => ({ title: "Sample" }) } as WriteRule<unknown, unknown> },
      }),
    };
    const left = new Set(bindingNames(open).map(({ name }) => name));
    return [Object.fromEntries(Object.entries(limitsFor([route])).filter(([name]) => left.has(name))), open];
  }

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
        const [a, b] = [route, other].map(partsOf) as [string[], string[]];
        const free = (segment: string): boolean => segment.startsWith("{");
        if (a.length !== b.length || !a.every((s, i) => free(s) || free(b[i]!) || s.toLowerCase() === b[i]!.toLowerCase()) || !a.some((s, i) => free(s) && !free(b[i]!))) continue;
        const w = await openWorld(undefined, limitsFor([route]));
        // All else as the route asks, or that is what refuses it.
        const call = callFor(route);
        const path = `/${a.map((s, i) => free(s) ? free(b[i]!) ? encodeURIComponent(call.path![s.slice(1, -1)]!) : b[i] : s).slice(1).join("/")}`;
        await refused(w, await raw(w, route, path + queryOf(route, call.query), payload(call)), `${path}, which spells ${other},`);
      }
    }
  });
  add("refuses another server, and a path outside the API", async () => {
    // One the gate lets through as it is, or its method or its query could be what is refused.
    const [route] = compiledOf.keys();
    const call = callFor(route!);
    await accepted(await openWorld(undefined, limitsFor([route!])), route!);
    const path = pathOf(route!, call.path) + queryOf(route!, call.query);
    for (const url of [`https://elsewhere.test${path}`, `${base.replace("://", "://someone:pass@")}${path}`, `${base}x${path}`, `${new URL(base).origin}/`]) {
      // A description can offer the base URL itself.
      if (new URL(url).href === `${base}/` && routes.routes.some(({ route: one }) => one.endsWith(" /"))) continue;
      const w = await openWorld(undefined, limitsFor([route!]));
      let request: Request;
      try { request = requestOf(route!, url, payload(call)); } catch { continue; }
      await refused(w, await w.session.fetch(request), url);
    }
  });

  for (const [route, compiled] of compiledOf) {
    const world = (answer?: World["answer"]) => openWorld(answer, limitsFor([route]));
    const isRead = Object.hasOwn(policy.reads, route);
    const rule = policy.reads[route] ?? policy.writes![route]!;

    add(`${route}: refuses a malformed request before anything is sent`, async () => {
      const call = callFor(route);
      const good = pathOf(route, call.path) + queryOf(route, call.query);
      for (const name of Object.keys(compiled.path)) {
        const slash = rule.slashes?.includes(name);
        const symbols = rule.symbols?.includes(name);
        for (const bad of ["..%2Fadmin", "%2E%2E%2Fadmin", "a%2F..%2Fb", "a%5Cb", "a%00b", "a%252Fb", "a%252E%252Eb",
          ...(symbols ? [] : ["a%3Fb", "a%23b", "a%25b"]), ...(slash ? [] : ["a%2Fb"])]) {
          const w = await world();
          const path = templateOf(route).replace(/\{([^{}]+)\}/g, (_, other: string) =>
            other === name ? bad : encodeURIComponent(call.path![other]!));
          await refused(w, await raw(w, route, path + queryOf(route, call.query), payload(call)), `${name}=${bad}`);
        }
      }
      let w = await world();
      // Or each refusal below could be for how the rest of the request is written.
      const plain = await raw(w, route, good, payload(call));
      check(plain.ok, `A plain ${route} was refused: ${await plain.clone().text()}`);
      w = await world();
      await refused(w, await raw(w, route, `${good}${good.includes("?") ? "&" : "?"}${unused("not_described", compiled.query)}=1`, payload(call)), "an unknown query parameter");
      const offered = isRead ? rule.query ?? Object.keys(compiled.query) : rule.query ?? [];
      for (const [name, param] of Object.entries(compiled.query)) {
        if (!offered.includes(name) || Object.hasOwn(rule.fixedQuery ?? {}, name)) {
          w = await world();
          const right = [text(param)].flat().map(String);
          await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf(route, { ...call.query, [name]: right }), payload(call)), `${name}, which the policy does not offer,`);
        }
        for (const bad of wrongTexts(param, definitions)) {
          w = await world();
          await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf(route, { ...call.query, [name]: bad }), payload(call)), `${name}=${bad}`);
        }
        // A provider that reads every one would be told more than the rules were.
        if (param.array === "repeat") continue;
        const [first = "1"] = [call.query?.[name] ?? "1"].flat();
        w = await world();
        await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf(route, { ...call.query, [name]: undefined }, [[name, String(first)], [name, String(first)]]), payload(call)), `${name} twice`);
      }
      if (/^(GET|HEAD) /.test(route)) return;
      if (compiled.body?.form) {
        w = await world();
        await refused(w, await raw(w, route, good, "x=1", { "content-type": "application/x-www-form-urlencoded" }), "a body that is no form");
        for (const [what, body] of wrongBodies(withoutFiles(compiled.body.schema, call.files ?? [], definitions), call.body ?? {}, definitions, true)) {
          w = await world();
          await refused(w, await raw(w, route, good, payload({ ...call, body })), what);
        }
        return;
      }
      w = await world();
      await refused(w, await raw(w, route, good, "{"), "a body that is not JSON");
      w = await world();
      const large = await raw(w, route, good, "x".repeat(6 * 1024 * 1024));
      check(large.status === 413, `A body over the limit answered HTTP ${large.status}, so it was read in full`);
      await refused(w, large, "a body over the limit");
      if (!compiled.body) return;
      // What `encode` makes of a body is checked, and not the body itself.
      if (!isRead && policy.writes?.[route]?.encode) return;
      const bodies = wrongBodies(compiled.body.schema, call.body, definitions);
      for (const [what, body] of bodies) {
        w = await world();
        await refused(w, await raw(w, route, good, payload({ ...call, body } as GateCall)), what);
      }
    });

    for (const [name, value] of Object.entries(binding)) {
      const given = boundOf(route).filter(([held]) => held === name).map(([, source]) => source);
      const sources = given.length > 0 ? given : policy.bind?.includes(name) && compiled.path[name] ? [`path:${name}` as const] : [];
      if (sources.length === 0 && policy.bind?.includes(name) && !isOpen(route, name)) {
        add(`${route}: is refused to a binding limited to one ${name}`, async () => {
          const w = await openWorld(undefined, { ...limitsFor([route]), [name]: binding[name] });
          const call = callFor(route);
          await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf(route, call.query), payload(call)), route);
        });
      }
      for (const source of sources) if (typeof source === "string" && !source.startsWith("response:")) {
        add(`${route}: refuses another ${name} in its ${source.split(":")[0]} before anything is sent`, async () => {
          const call = callFor(route);
          const [where, path] = [source.split(":")[0]!, source.slice(source.indexOf(":") + 1).replace(/\?$/, "")];
          if (where === "query" && Object.hasOwn(rule.fixedQuery ?? {}, path)) {
            // No caller can send another, so the connection is one that is bound to another.
            const only = { ...(isRead ? bare.reads[route] : rule), bind: { ...rule.bind, [name]: source }, check: undefined };
            const alone = { ...bare, pin: {}, [isRead ? "reads" : "writes"]: { ...(isRead ? bare.reads : policy.writes), [route]: only } } as AnyPolicy;
            await accepted(await openWorld(undefined, limitsFor([route]), alone), route);
            const w = await openWorld(undefined, { ...limitsFor([route]), [name]: `${binding[name]}-other` }, alone);
            await refused(w, await raw(w, route, pathOf(route, call.path) + queryOf(route, call.query), payload(call)), `A binding to another ${name}`);
            return;
          }
          const param = where === "path" ? compiled.path[path] : compiled.query[path];
          const schema = where === "body" ? compiled.body?.schema : param?.schema;
          const at = where === "body" ? path : param?.array ? "[]" : "";
          const values = schemasAt(schema, at, definitions).flatMap(one => one.enum ?? []);
          // As many entries as the route's own call has, which the API can ask for too.
      const taken = call.query?.[path];
      const another = values.find(one => String(one) !== value) ?? allowedOther(value, schema, at);
          const other = String(another);
          if (where === "path") call.path = { ...call.path, [path]: other };
          else if (where === "query") call.query = { ...call.query, [path]: Array.isArray(taken) ? taken.map(() => other) : other };
          else if (where === "body") call.body = place(call.body, path, () => another, 1);
          else return;
          const w = await world();
          await accepted(await world(), route);
          // Refused by this limit and nothing else: without it, the same request has to pass.
          if (values.length !== 1) {
            const open = await openWorld(undefined, ...withoutLimit(route, source));
            await open.session.request(call).catch((cause: unknown) => {
              throw new Error(`Another ${name} is refused even without that limit, so this proves nothing. Give a sample whose other fields allow "${other}"`, { cause });
            });
          }
          const rejected = await w.session.request(call).then(() => false, () => true);
          check(rejected, `Another ${name} was let through`);
          check(w.sent.length === 0 && w.queue.submitted.length === 0, `Another ${name} was sent or queued`);
          // One look at a list's first entry would miss the rest.
          if (where === "path" || path.includes("[*]") || values.length === 1) return;
          if (where === "query" && !param?.array || where === "body" && !path.includes("[]")) return;
          const mine = typed(value, schema, at, definitions);
          const mixed = where === "query" ? { ...call, query: { ...call.query, [path]: [value, ...(Array.isArray(taken) ? taken.slice(2).map(() => value) : []), other] } as GateCall["query"] }
            : { ...call, body: place(call.body, path, places => places.at(-1) === 0 ? mine : another) };
          const loose = await openWorld(undefined, ...withoutLimit(route, source));
          // A list that takes no second entry has nothing to hide one behind.
          if (!await loose.session.request(mixed).then(() => true, () => false)) return;
          const both = await world();
          check(await both.session.request(mixed).then(() => false, () => true), `Another ${name} was let through behind the binding's own`);
        });
      } else {
        const [asked, from] = typeof source === "string" ? [route, source] : [source.read, source.from];
        add(`${route}: refuses an item of another ${name}`, async () => {
          const path = from.slice("response:".length).replace(/\?$/, "");
          const member = path.includes("[*]");
          const other = value === "other" ? "another" : "other";
          for (const wrong of member ? [other, undefined, "none"] : [other, undefined]) {
            const w = await world((_request, at) => {
              if (at !== asked) return undefined;
              // Only the last entry is another's, which one look at the first would miss.
              // What an item belongs to has to lack the binding's value altogether.
              const full = answerFor(asked, [["title", () => LIVE]]);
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

    const pins = Object.entries(policy.pin ?? {}).filter(([name]) => limitsFor([route])[name] !== undefined);
    if (pins.length > 0) add(`${route}: is refused once a name of the binding leads to something else`, async () => {
      for (const [name, { read, from }] of pins) {
        const path = from.slice("response:".length).replace(/\?$/, "");
        const elsewhere = Response.json(place(answerFor(read), path, () => typed(otherThan(binding[name]!), testing.responses[read], path)));
        let moved = true;
        const w = await world((_request, at) => moved && at === read ? elsewhere.clone() : undefined);
        const call = callFor(route);
        check(await w.session.request(call).then(() => false, () => true), `Another ${name} was let through`);
        check(w.queue.submitted.length === 0, "The change was queued");
        if (isRead) continue;
        moved = false;
        const { data } = await accepted(w, route) as { data: { actionId: number } };
        moved = true;
        const { failed } = await w.gate.applyActions(MAIN, [data.actionId]);
        check(failed && w.calls(route).length === 0, `The change was sent although ${name} is another by now`);
      }
    });

    const unheld = boundOf(route).filter(([, source]) => typeof source === "string" && source.startsWith("binding:")).map(([held]) => held);
    if (unheld.length > 0) add(`${route}: its check refuses what is outside ${unheld.join(" and ")}`, async () => {
      const calls = outside[route] ?? [];
      check(calls.length > 0, `Nothing says what is outside the binding. Add outside: { "${route}": [{ path, query, body }] }`);
      // Of the names the route holds, only those its check stands for: another one, such as the file
      // beside its folder, would refuse the request before the check could.
      const alone = new Set([...unheld, ...bindingNames(policy).filter(({ required }) => required).map(({ name }) => name)]);
      const limits = Object.fromEntries(Object.entries(limitsFor([route])).map(([name, value]) => [name, alone.has(name) ? value : undefined]));
      for (const call of calls) {
        const key = isRead ? "reads" : "writes";
        const rules = policy[key]!;
        // Only `check` is on trial, and a function in `subresources` can refuse the answer too.
        const control = await openWorld(undefined, limits, {
          ...policy, [key]: { ...rules, [route]: { ...rules[route], check: undefined, subresources: isRead ? "everyRead" : [] } as never },
        });
        await control.session.request({ ...call, route }).catch((cause: unknown) => {
          throw new Error(`Invalid outside fixture for ${route}: refused even without check`, { cause });
        });
        const w = await openWorld(undefined, limits);
        const error = await w.session.request({ ...call, route }).then(() => undefined, (cause: Error) => cause.message);
        check(error !== undefined, `A request in outside was let through: ${JSON.stringify(call)}`);
        // A read's own check may ask the same route, so for one only what was shown can tell.
        check((isRead || w.calls(route).length === 0) && w.queue.submitted.length === 0, "A request in outside was sent or queued");
      }
    });

    if (isRead) addReadCases(route); else addWriteCases(route);
  }

  function addReadCases(route: string): void {
    const rule = policy.reads[route]!;
    const plain = plainOf(rule.subresources);
    const world = (answer?: World["answer"]) => openWorld(answer, limitsFor([route]));
    const schema = testing.responses[route];

    /** The answer the test was given for this very request, as a check that asks it needs. */
    const supplied = (): unknown => {
      const { path, query } = callFor(route);
      const asked = new URLSearchParams(queryOf(route, { ...query, ...rule.fixedQuery }));
      asked.sort();
      return respond?.(pathUnder(new Request(base + pathOf(route, path) + (asked.size > 0 ? `?${asked.toString().replaceAll("+", "%20")}` : ""))), false);
    };
    // Or one made up from the schema, with `more` placed in it.
    const given = (more: readonly Placed[] = []): unknown => {
      const own = supplied();
      return own === undefined ? answerFor(route, more) : more.length === 0 ? own : answerFor(route, more, () => own);
    };

    add(`${route}: sends only the gate's own headers, and passes back none of the provider's cookies`, async () => {
      const w = await world((_request, at) => at === route
        ? new Response(rule.text ? "text" : JSON.stringify(given()), { headers: { "set-cookie": SECRET, [unused("x-internal", Object.fromEntries((rule.headers ?? []).map(name => [name.toLowerCase(), 1])))]: SECRET } }) : undefined);
      const call = callFor(route);
      const response = await raw(w, route, pathOf(route, call.path) + queryOf(route, call.query), payload(call),
        { authorization: "Bearer mine", "x-http-method-override": "DELETE", "x-tenant": "other" });
      check(response.ok, `The read was refused: ${await response.clone().text()}`);
      // A check can ask the same route first, for a reason of its own.
      check(w.calls(route).some(({ url }) => sameUrl(url, call)), "What was asked is not what the policy makes of the request");
      const own = new Headers(needed);
      for (const { headers, redirect } of w.calls(route)) {
        check(headers.get("authorization") === `Bearer ${TOKEN}`, "The caller's authorization was sent");
        for (const name of ["x-http-method-override", "x-tenant"]) check(headers.get(name) === own.get(name), "A caller's header was sent");
        check(redirect === "manual", "A redirect would be followed with the credentials");
      }
      check(![...response.headers.values()].some(value => value.includes(SECRET)), "A provider's header was passed back");
    });

    if ((rule.text || compiledOf.get(route)!.empty) && !route.startsWith("HEAD ")) {
      add(`${route}: withholds an answer that nothing could be hidden in`, async () => {
        const undescribed = Response.json({ note: SECRET });
        asIs.add(undescribed);
        const w = await openWorld((_request, at) => at === route ? undescribed : undefined, limitsFor([route]));
        const call = callFor(route);
        const response = await raw(w, route, pathOf(route, call.path) + queryOf(route, call.query), payload(call));
        check(!response.ok && !(await response.text()).includes(SECRET), "JSON was shown where the description has none");
      });
    }

    add(`${route}: shows no credential, in an answer or a refusal`, async () => {
      const paths = schema ? secretPaths(policy, route, schema, testing.definitions) : [];
      // A text that says whose the answer is has to stay as it is.
      const held = boundOf(route).some(([, source]) => typeof source === "string" && /^response:(\[\*?\])*\??$/.test(source));
      const echo = (doc: unknown): unknown => Array.isArray(doc) ? doc.map(echo)
        : isObject(doc) ? { ...doc, echoed: `token ${TOKEN}`, undocumented_secret: SECRET }
        : typeof doc === "string" && !held ? `${doc} token ${TOKEN}` : doc;
      const { waive = {} } = rule;
      const headers = Object.fromEntries((rule.headers ?? []).map(name => name.toLowerCase()).filter(name =>
        policy.redact?.some(one => one.toLowerCase() === name)
        || (SENSITIVE_NAME.test(name) && !Object.keys(waive).some(one => [name, `*.${name}`].includes(one.toLowerCase()))))
        .map(name => [name, SECRET]));
      for (const path of [undefined, ...paths]) {
        for (const status of [200, 400, 403, 404, 500]) {
          const w = await world((_request, at) => at === route
            ? rule.text ? new Response(`${TOKEN} ${encodeURIComponent(TOKEN)}`, { status, headers }) : Response.json(echo(path === undefined ? given() : given([[path, () => SECRET]])), { status, headers }) : undefined);
          const call = callFor(route);
          const response = await raw(w, route, pathOf(route, call.path) + queryOf(route, call.query), payload(call));
          check(status !== 200 || path !== undefined || response.ok, `The read was refused: ${await response.clone().text()}`);
          const shown = await response.text() + JSON.stringify(w.queue.observations);
          check(!shown.includes(TOKEN), `HTTP ${status} showed the access token`);
        check(![...response.headers.values()].some(value => value.includes(SECRET)), `HTTP ${status} passed on a header the policy hides`);
          check(!shown.includes(SECRET), `HTTP ${status} showed ${path?.join(".") ?? "an undocumented secret"}`);
          const { response: answer } = await w.session.request(call).catch((error: { response?: ProviderResponse }) => error);
          const passed = JSON.stringify(answer?.headers ?? {}) + new TextDecoder().decode(answer?.body);
          check(!passed.includes(TOKEN) && !passed.includes(SECRET), `The response of HTTP ${status} showed a credential`);
        }
      }
    });

    const { providerErrors } = rule;
    const spoken = providerErrors === undefined ? undefined : providerErrors === "everyRead" || (providerErrors === true && rule.subresources === "everyRead")
      ? [] : providerErrors === true ? rule.subresources as readonly unknown[] : providerErrors.subresources;
    const detail = ["message", "detail", "reason"].find(name => !policy.redact?.includes(name));
    const fromAnswer = (source: unknown): boolean => typeof source === "string" && source.startsWith("response:");
    if (spoken && detail && !spoken.some(one => typeof one === "function" || Object.values(one as object).some(fromAnswer))
      && !boundOf(route).some(([, source]) => fromAnswer(source))) {
      add(`${route}: shows why the provider refused only to who may see what it is about`, async () => {
        const call = callFor(route);
        // A pin can ask this route too, before and after, and the refusal would be its answer.
        const loose: AnyPolicy = { ...bare, pin: {} };
        const names = new Set(bindingNames(loose).map(({ name }) => name));
        const limits = Object.fromEntries(Object.entries(limitsFor([route])).filter(([name]) => names.has(name)));
        const usual = await openWorld(undefined, limits, loose);
        await accepted(usual, route);
        // A check can ask the same route first, and needs its answer.
        let left = usual.calls(route).length;
        const w = await openWorld((_request, at) => at === route && --left <= 0 ? Response.json({ [detail]: LIVE }, { status: 409 }) : undefined, limits, loose);
        const said = async (): Promise<string> => w.session.request(call).then(() => "", (error: Error) => error.message);
        check((await said()).includes(LIVE), "The refusal did not say why");
        const reported = new Set(w.queue.observations.at(-1)?.subresources);
        for (const id of [...everyRead, ...spoken.flatMap(one => expectedIds(one as Subresource, call, undefined, w.limits))]) {
          check(reported.has(id), `The refusal said why and did not report "${id}"`);
        }
        w.queue.refuseObservations = true;
        check(!(await said()).includes(LIVE), "The refusal said why to a workspace that may not see it");
      });
    }
    if (rule.redirectTo) {
      add(`${route}: follows a redirect only to its hosts, and without the credentials`, async () => {
        const host = rule.redirectTo![0]!.replace("*.", "sample.");
        const allows = (name: string): boolean => rule.redirectTo!.some(one => one.startsWith("*.") ? name.endsWith(one.slice(1)) : name === one);
        let other = "elsewhere.test";
        while (allows(other) || allows(`${host}.${other}`)) other += "x";
        const call = callFor(route);
        // Below the route and not at it, or its own request would pass for the one that followed.
        const to = `${pathOf(route, call.path)}/moved`;
        for (const [location, allowed] of [[`https://${host}${to}`, true], [`http://${host}${to}`, false], [`https://${host}.${other}${to}`, false], [`https://${other}${to}`, false]] as const) {
          const w = await world((request, at) => request.url === new URL(location).href ? new Response("the log")
          : at === route ? new Response(null, { status: 302, headers: { location } }) : undefined);
          const response = await raw(w, route, pathOf(route, call.path) + queryOf(route, call.query), payload(call));
          const followed = w.sent.filter(({ url }) => url === new URL(location).href);
          check(response.ok === allowed && followed.length === (allowed ? 1 : 0), `A redirect to ${location} answered HTTP ${response.status}`);
          check(followed.every(({ headers }) => [...headers.keys()].every(name => name === "accept")), "The redirect was sent the connection's headers");
        }
      });
    }

    const declared = rule.subresources === "everyRead" ? [] : rule.subresources;
    add(`${route}: reports whose data it shows${declared.length > plain.length ? " (a function's IDs are in the next case)" : ""}`, async () => {
      const ids: Record<string, (at: number[]) => unknown> = {};
      const idAt = (path: string, at: number[]): string => `${7000 + [...path].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 900, 0)}${at.join("")}`;
      for (const source of plain.flatMap(one => Object.values(one))) {
        if (!source.startsWith("response:")) continue;
        const path = source.slice("response:".length).replace(/\?$/, "");
        if (boundOf(route).some(([name, from]) => from === source && binding[name] !== undefined)) continue;
        ids[path] = at => typed(idAt(path, at), schema, path);
      }
      // An answer the test was given stands: its ID can be what a check compares with the request.
      const own = supplied();
      const doc = own === undefined ? given(Object.entries(ids)) : own;
      const call = callFor(route);
      const w = await world((_request, at) => at === route && !rule.text ? Response.json(doc) : undefined);
      await accepted(w, route);
      const compare = (reported: ReadonlySet<string>, answer: unknown, what: string): void => {
        const expected = new Set([...everyRead, ...plain.flatMap(one => expectedIds(one, call, answer, w.limits))]);
        for (const id of expected) check(reported.has(id), `${what}: "${id}" was shown and not reported. Reported: ${[...reported].join(", ")}`);
        for (const id of reported) check(expected.has(id), `${what}: "${id}" was reported and not declared`);
      };
      compare(new Set(w.queue.observations.at(-1)?.subresources), doc, "A full answer");
      // An empty list, or an optional value that is absent, still leaves the rest of its ID to report.
      const named = plain.flatMap(one => Object.values(one)).filter(source => source.startsWith("response:"));
      // One rule can require what another may go without, and then it is required.
      const sources = named.filter(source => !named.some(other => source === `${other}?`));
      const lists = sources.flatMap(source => [...source.slice("response:".length).matchAll(/\[\]/g)].map(({ index }) => source.slice("response:".length).slice(0, index)));
      const variants: [what: string, without: string, answer: unknown][] = [
        ...[...new Set(lists)].map((list): [string, string, unknown] => [`An answer with no entries in ${list || "its list"}`, list, place(doc, list, () => [])]),
        ...sources.filter(source => source.endsWith("?")).map((source): [string, string, unknown] => {
          const path = source.slice("response:".length, -1);
          return [`An answer without ${source}`, path, lacking(doc, path)];
        }),
      ];
      const limiting = [
        ...boundOf(route).filter(([name]) => w.limits[name] !== undefined).map(([, source]) => source),
        ...Object.values(policy.pin ?? {}).filter(pin => pin.read === route).map(pin => pin.from),
      ].flatMap(source => typeof source === "string" && source.startsWith("response:") ? [source.slice("response:".length)] : []);
      for (const [what, without, answer] of variants) {
        const partial = await world((_request, at) => at === route ? Response.json(answer) : undefined);
        const refused = await partial.session.request(call).then(() => undefined, (cause: Error) => cause);
        // Only one that lacks what a limit is compared with may be refused, and then shows nothing.
        check(!refused || (own !== undefined && rule.check) || limiting.some(path => path.startsWith(without)), `${what} was refused: ${refused?.message}`);
        if (!refused) compare(new Set(partial.queue.observations.at(-1)?.subresources), answer, what);
      }

      const refusing = await world((_request, at) => at === route && !rule.text ? Response.json(doc) : undefined);
      refusing.queue.refuseObservations = true;
      const error = await refusing.session.request(call).then(() => undefined, (cause: Error) => cause.message);
      check(error !== undefined, "A read the workspace refused was shown");
      for (const path of Object.keys(ids)) check(!error.includes(idAt(path, [])), "A refused read showed an ID");

      for (const [path] of Object.entries(ids)) {
        if (plain.some(one => Object.values(one).some(source => source === `response:${path}?`))) continue;
        const without = await world((_request, at) => at === route ? Response.json(lacking(doc, path)) : undefined);
        const shown = await without.session.request(call).then(() => true, () => false);
        check(!shown, `An answer without ${path} was shown, though nothing says whose it is`);
      }
    });

    const functions = declared.filter(one => typeof one === "function");
    if (functions.length > 0) add(`${route}: reports whose data its functions find`, async () => {
      const given = reports[route] ?? [];
      check(given.length > 0, `Nothing says what the functions in subresources should report. Add reports: { "${route}": [{ answer, ids }] }`);
      const idle = new Set(functions);
      // Watched while the gate asks them, which hands them the request as it parsed it.
      const watched = declared.map(one => typeof one !== "function" ? one : (...given: Parameters<typeof one>) => {
        const ids = one(...given);
        if (ids.length > 0) idle.delete(one);
        return ids;
      });
      for (const { answer, ids: wanted, call: own } of given) {
        const call = own ? { ...own, route } : callFor(route);
        const w = await openWorld((_request, at) => at !== route ? undefined : rule.text ? new Response(String(answer)) : Response.json(answer),
          limitsFor([route]), { ...policy, reads: { ...policy.reads, [route]: { ...rule, subresources: watched } } });
        await w.session.request(call).catch((error: Error) => { throw new Error(`An answer in reports was refused: ${error.message}`); });
        const reported = new Set(w.queue.observations.at(-1)?.subresources);
        const expected = new Set([...everyRead, ...wanted]);
        for (const id of expected) check(reported.has(id), `"${id}" was shown and not reported. Reported: ${[...reported].join(", ")}`);
        for (const id of reported) check(expected.has(id), `"${id}" was reported, and is not in ids`);
      }
      for (const one of idle) check(false, `Function ${declared.indexOf(one) + 1} in subresources finds nothing in any answer in reports. Add one it does`);
    });
  }

  /** The IDs a rule stands for, worked out apart from the gate's own code: by walking, not joining. */
  function expectedIds(rule: Subresource, call: GateCall, doc: unknown, limits: World["limits"]): string[] {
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
        const texts = fixed?.[path];
        const given = [texts ?? call.query?.[path]].flat();
        // An empty list is not in the request at all, as one left out.
        const asked = given.length > 0 ? given : [undefined];
        const value = where === "binding" ? limits[path] : where === "path" ? call.path?.[path]
          : compiledOf.get(call.route)?.query[path]?.array === "comma" ? asked.flatMap(text => text === undefined ? [] : String(text).split(",")) : asked;
        // Two names from one list are of the same entry, as the gate pairs them.
        const list = [value].flat(), key = `${where}:${path}`, known = chosen.get(key);
        if (known !== undefined) return use(list[known], chosen);
        list.forEach((one, i) => use(one, new Map([...chosen, [key, i]])));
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
      enter(where !== "body" ? doc : isObject(call.body) ? asRead(call.route, call.body) : call.body, steps(path), where, chosen);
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
    const done = (): Response => {
      if (!Object.hasOwn(options.writeResponses ?? {}, route)) return Response.json(rule.refusedBy ? { ok: true } : {});
      const body = options.writeResponses![route];
      return body === undefined ? new Response(null, { status: 204 }) : Response.json(body);
    };
    /** The files as `encode` gets them. */
    const sized = (call: GateCall) => (call.files ?? []).map(file => ({ ...structuredClone(file), size: file.bytes.byteLength }));
    const lookedUp = options.lookups?.[route] ?? [];
    /** What was last sent for approval: the route's own request, or what `prepare` made of it. */
    const asSent = (): GateCall => {
      const input = made.get(route);
      return input ? { ...callFor(route), path: input.path, query: input.query, body: input.body } : callFor(route);
    };

    add(`${route}: waits for approval, with a card that shows the request and nothing live`, async () => {
      const live = (doc: unknown): unknown => isObject(doc)
        ? Object.fromEntries(Object.entries(doc).map(([name, value]) => [name, value === "sample" ? LIVE : live(value)]))
        : Array.isArray(doc) ? doc.map(live) : doc;
      // Heard from the hook itself, so the verdict is held to the input and the state the gate gave it.
      const { autoApprovable } = rule;
      let verdict = autoApprovable;
      let about: Input | undefined;
      const heard: AnyPolicy = typeof autoApprovable !== "function" ? bare : { ...bare, writes: { ...bare.writes, [route]: { ...bare.writes![route]!,
        autoApprovable: (...given: Parameters<typeof autoApprovable>) => { [about] = given; return verdict = autoApprovable(...given); } } } };
      const w = await openWorld((request, at) => at !== undefined && at !== route && !policy.reads[at]?.text && respond?.(pathUnder(request), false) === undefined ? Response.json(live(answerFor(at))) : undefined,
        limitsFor([route]), heard);
      const { actionId, repeated } = await queued(w);
      check(!repeated && w.calls(route).length === 0, "The change was sent before anyone approved it");
      const [action] = w.queue.submitted;
      check(w.queue.submitted.length === 1 && action?.id === actionId, "The change was not submitted once");
      const { description } = action;
      const card = JSON.stringify(description);
      const call = asSent();
      const request = description.fields?.findLast(({ label }) => label === "Exact request, sent once");
      check(request && "value" in request && typeof request.value === "string", "The card does not show the exact request");
      const shownUrl = String(request.kind === "json" ? JSON.parse(request.value) : request.value);
      check(shownUrl.startsWith(`${route.split(" ")[0]} `) && sameUrl(templateOf(shownUrl), call), `The card shows ${request.value}, which is not the request that was made`);
      const sent = sentOf(route, call);
      // What `encode` makes of it is what is sent. A file's contents may be named, as they are shown apart.
      const whole = rule.encode ? rule.encode(structuredClone(sent) as never, sized(call)) as unknown : sent;
      if (whole !== undefined) {
        const shown = description.fields?.findLast(({ label }) => label.startsWith("Request body"));
        check(shown?.kind === "json" && (shown.truncated || sameBut(JSON.parse(shown.value), JSON.parse(JSON.stringify(whole)), call.files ?? [])), "The card does not show the exact body");
      }
      // A form writes a file without a type as this one. `encode` gets it as it was given.
      const files = (call.files ?? []).map(file => rule.encode ? file : { ...file, type: new Blob([], { type: file.type }).type || "application/octet-stream" });
      // One entry for each, as the gate writes it: the policy's own fields can look like a file's.
      const entries = [...description.fields ?? []];
      for (const { field, name, type } of files) {
        const at = entries.findIndex(entry => entry.label === `File "${field}": ${name} (${type})`
          || (entry.label === `File "${field}"` && entry.kind === "file" && entry.name === name));
        check(at !== -1, `The card does not list the file ${name} of ${field}`);
        entries.splice(at, 1);
      }
      // What a change was prepared from is the policy's to show.
      check((rule.prepare || !card.includes(LIVE)) && !card.includes(TOKEN), "The card shows live data, which everyone who reads the log would see");
      check(description.actionKind?.tag === rule.kind.tag && typeof description.autoApprovable === "boolean", "The card has no auto-approval verdict");
      // An empty list writes no parameter at all.
      const texts = (query: object): unknown => Object.fromEntries(Object.entries(query).filter(([, value]) => value !== undefined && [value].flat().length > 0)
        .map(([name, value]) => [name, [value].flat().flatMap(one =>
          compiledOf.get(route)!.query[name]?.array === "comma" ? String(one).split(",") : [String(one)])]));
      const asGiven = (files: readonly object[], size: (file: any) => number): unknown =>
        files.map((file: any) => [file.field, file.name, file.type, size(file)]);
      check(!about || canonical([about.path, about.body, texts(about.query), asGiven(about.files, file => file.size)]) === canonical([
        Object.fromEntries(Object.entries(call.path ?? {}).map(([name, value]) => [name, String(value)])),
        rule.encode ? whole : isObject(call.body) ? asRead(route, call.body as Record<string, unknown>) : call.body,
        texts({ ...call.query, ...rule.fixedQuery }), asGiven(files, file => file.bytes.length),
      ]), "autoApprovable was asked about another request");
      check(description.autoApprovable === verdict, `autoApprovable was sent as ${description.autoApprovable}, which is not what the policy says`);
    });

    if (rule.prepare) {
      add(`${route}: reports what it was prepared from`, async () => {
        const w = await world(sending(done));
        await queued(w);
        const reported = new Set(w.queue.observations.findLast(one => one.title.startsWith("What is live, to prepare"))?.subresources);
        const own = (rule.subresources ?? []).flatMap(one => expectedIds(one, asSent(), undefined, w.limits));
        for (const id of [...everyRead, ...lookedUp]) check(reported.has(id), `prepare did not report "${id}"`);
        for (const id of reported) {
          check([...everyRead, ...lookedUp, ...own].includes(id), `prepare reported "${id}", which nothing here expects. If it looks that up, add it in lookups`);
        }
      });
    }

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
      const call = asSent();
      check(calls[0]!.method === route.split(" ")[0] && sameUrl(calls[0]!.url, call), `${calls[0]!.method} ${calls[0]!.url} was sent, which is not what was approved`);
      check(calls[0]!.headers.get("authorization") === `Bearer ${TOKEN}`, "The change was sent without the credentials");
      const sent = sentOf(route, call);
      if (compiledOf.get(route)?.body?.form && (sent !== undefined || call.files)) {
        // As a form is sent: with its own line ends, a type for every file, and a field's files in order.
        const entries = async (form: FormData): Promise<string> => {
          const held: Record<string, unknown[]> = {};
          for (const [name, value] of form as Iterable<[string, string | File]>) {
            (held[name] ??= []).push(typeof value === "string" ? value.replace(/\r\n?|\n/g, "\r\n")
              : [value.name, value.type || "application/octet-stream", [...new Uint8Array(await value.arrayBuffer())]]);
          }
          return JSON.stringify(Object.entries(held).toSorted(([a], [b]) => a < b ? -1 : 1));
        };
        check(await entries(await calls[0]!.formData()) === await entries(payload({ ...call, body: sent }) as FormData), "Another form was sent than was approved");
      } else if (rule.encode) {
        check(await calls[0]!.text() === JSON.stringify(rule.encode(structuredClone(sent), sized(call))), "Another body was sent than was approved");
      } else if (sent !== undefined) check(JSON.stringify(await calls[0]!.json()) === JSON.stringify(sent), "Another body was sent than was approved");
      else check(await calls[0]!.text() === "", "A body was sent, and none was approved");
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
      // Answered in the end, or a runner without a limit of its own waits for the gate to give up.
      const { promise, resolve: finish } = Promise.withResolvers<Response>();
      const w = await world(sending(() => promise));
      const { actionId } = await queued(w);
      void w.gate.applyActions(MAIN, [actionId]);
      for (let turns = 0; w.calls(route).length === 0 && turns < 1000; turns++) await new Promise(resolve => setTimeout(resolve));
      check(w.calls(route).length === 1, "The approved change was not sent");
      const { failed } = await w.restart().applyActions(MAIN, [actionId]);
      check(failed?.outcomeUnknown && w.calls(route).length === 1, "The change was sent again, or not reported as possibly done");
      finish(done());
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
      add(`${route}: is not done when \`refusedBy\` says that it was refused`, async () => {
        check(Object.hasOwn(options.refusals ?? {}, route), "No answer here is one that `refusedBy` calls refused. Add one in refusals");
        const w = await world(sending(() => Response.json(options.refusals![route])));
        const { actionId } = await queued(w);
        const { applied, failed } = await w.gate.applyActions(MAIN, [actionId]);
        check(applied.length === 0 && failed !== undefined, "A change that the provider refused was taken as done");
        check(failed.retryable === false && !failed.outcomeUnknown, `The refusal was reported as ${JSON.stringify(failed)}`);
      });
      add(`${route}: reports an answer it cannot read as unknown`, async () => {
        for (const make of [...(compiledOf.get(route)?.empty ? [] : [() => new Response(null, { status: 204 })]), () => new Response("<p>Done</p>")]) {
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
        // Its `check` can refuse the changed answer first, which says nothing of `state`.
        const found: string[] = [];
        const alone = { ...bare, writes: { ...bare.writes, [route]: { ...bare.writes![route]!, check: undefined,
          state: async (...given: Parameters<NonNullable<typeof rule.state>>) => {
            const value = await rule.state!(...given);
            found.push(canonical(value));
            return value;
          } } } } as AnyPolicy;
        const stateful = (): Promise<World> => openWorld(sending(done), limitsFor([route]), alone);
        const w = await stateful();
        const { actionId } = await queued(w);
        const [asked] = found.splice(0);
        w.changed = true;
        const { applied, failed } = await w.gate.applyActions(MAIN, [actionId]);
        check(found.length > 0, `The change was stopped before its \`state\` was read: ${failed?.message}`);
        check(found[0] !== asked, "`state` found nothing changed. If a hook reads what it relies on, respond has to tell the two states apart");
        check(applied.length === 0 && failed && !failed.retryable && w.calls(route).length === 0,
          "The change was sent although what it relies on changed");
        const down = await stateful();
        const waiting = await queued(down);
        down.answer = (_request, at) => at === route ? done() : new Response(null, { status: 503 });
        const result = await down.gate.applyActions(MAIN, [waiting.actionId]);
        check(result.failed?.retryable && down.calls(route).length === 0, "The change was sent without checking what is live");
      });
    }

    for (const [name, source] of boundOf(route)) {
      if (typeof source === "string" || binding[name] === undefined) continue;
      add(`${route}: does not send a change whose item has moved to another ${name}`, async () => {
        let moved = false;
        const path = source.from.slice("response:".length).replace(/\?$/, "");
        const w = await world((request, at) => moved && at === source.read ? Response.json(place(answerFor(source.read), path, () => binding[name] === "other" ? "another" : "other")) : sending(done)(request, at));
        const { actionId } = await queued(w);
        moved = true;
        const { applied, failed } = await w.gate.applyActions(MAIN, [actionId]);
        check(applied.length === 0 && failed && w.calls(route).length === 0, `The change was sent to an item of another ${name}`);
      });
    }

    if (rule.compare) add(`${route}: compares only for people who may see what is compared`, async () => {
      let found: readonly string[] = [];
      const compare: typeof rule.compare = async (...given) => {
        const compared = await rule.compare!(...given);
        found = compared.subresources;
        return compared;
      };
      const w = await openWorld(sending(done), limitsFor([route]), { ...policy, writes: { ...policy.writes, [route]: { ...rule, compare } } });
      await queued(w);
      const call = asSent();
      const anchor = w.queue.submitted[0]?.description.location?.anchor;
      check(anchor !== undefined, "The card links to no comparison");
      const preview = await w.session.previewChange(anchor);
      check(preview.state === "waiting", `The change cannot be compared: ${"reason" in preview ? preview.reason : preview.state} If compare reads something, respond has to answer it`);
      const reported = new Set(w.queue.observations.at(-1)?.subresources);
      const expected = new Set([...everyRead, ...(rule.subresources ?? []).flatMap(one => expectedIds(one, call, undefined, w.limits)), ...lookedUp, ...found]);
      for (const id of expected) check(reported.has(id), `The comparison did not report "${id}"`);
      for (const id of reported) check(expected.has(id), `The comparison reported "${id}", which nothing declares`);
      w.queue.refuseObservations = true;
      check((await w.session.previewChange(anchor)).state === "unavailable", "The comparison was shown to a workspace that may not see it");
    });

    for (const shown of Object.keys(rule.overlay ?? {})) {
      add(`${route}: ${shown} can show it while it waits`, async () => {
        const w = await openWorld(sending(done), limitsFor([route, shown]));
        // Other values than the change sends, or showing it could look like doing nothing.
        w.changed = true;
        // The read has to be of the item that the change will name.
        if (rule.prepare) await queued(await openWorld(sending(done), limitsFor([route, shown])));
        const call = asSent();
        const read = callFor(shown, samples[`${route}, ${shown}`] ?? samples[shown]);
        for (const name of Object.keys(read.path ?? {})) if (call.path?.[name] !== undefined) read.path![name] = call.path[name];
        let before = await w.session.request(read);
        let readIds = w.queue.observations.at(-1)?.subresources ?? [];
        // Asked for in what the read shows: one whose `state` or `check` differs then is left out.
        const live = rule.state ?? rule.check;
        w.changed = live !== undefined;
        try { await queued(w); w.changed = true; } catch (error) {
          if (!live) throw error;
          // Its check wants the item as it was.
          w.changed = false;
          before = await w.session.request(read);
          readIds = w.queue.observations.at(-1)?.subresources ?? [];
          await queued(w);
        }
        const { status, data } = await w.session.request(read).catch((error: Error) => {
          throw new Error(`The read fails while the change waits: ${error.message}`);
        });
        check(status < 300, `The read answered HTTP ${status}`);
        check(JSON.stringify(data) !== JSON.stringify(before.data), "The read shows nothing of the change");
        const reported = new Set(w.queue.observations.at(-1)?.subresources);
        const writeIds = (rule.subresources ?? []).flatMap(one => expectedIds(one, call, undefined, w.limits));
        for (const id of [...everyRead, ...readIds, ...writeIds, ...lookedUp]) {
          check(reported.has(id), `The simulated read did not report "${id}"`);
        }
        w.queue.refuseObservations = true;
        check(await w.session.request(read).then(() => false, () => true), "The waiting change was shown to a workspace that may not see it");

        // The functions left out of the other tests report what they find in the answer all the same.
        const { subresources } = policy.reads[shown]!;
        if (subresources === "everyRead" || !subresources.some(one => typeof one === "function")) return;
        const whole = { ...bare, reads: { ...bare.reads, [shown]: { ...bare.reads[shown]!, subresources } } } as AnyPolicy;
        for (const given of options.reports?.[shown] ?? []) {
          const change = callFor(route);
          const other = Object.entries(given.call?.path ?? {}).some(([name, value]) => change.path?.[name] !== undefined && String(change.path[name]) !== String(value));
          // Its IDs are of another item, and those of the one that the change is about are not known.
          if (other) continue;
          const waiting = await openWorld((request, at) => at === shown ? Response.json(given.answer) : sending(done)(request, at), limitsFor([route, shown]), whole);
          await accepted(waiting, route);
          const asked = { ...callFor(shown, samples[`${route}, ${shown}`] ?? samples[shown]), ...given.call };
          const shared = Object.keys(asked.path ?? {}).filter(name => change.path?.[name] !== undefined);
          await accepted(waiting, shown, { ...asked, path: { ...asked.path, ...Object.fromEntries(shared.map(name => [name, change.path![name]!])) } });
          const found = new Set(waiting.queue.observations.at(-1)?.subresources);
          for (const id of given.ids) check(found.has(id), `The simulated read did not report "${id}", which a function finds`);
        }
      });
    }
  }
  return cases;
}

/** Whether a card's body is the one sent, but for texts that are a file's contents and are shown as its name. */
function sameBut(shown: unknown, sent: unknown, files: NonNullable<GateCall["files"]>): boolean {
  if (typeof sent === "string" && shown !== sent) {
    return typeof shown === "string" && files.some(({ name, bytes }) => shown.includes(name)
      && [new TextDecoder().decode(bytes), btoa(String.fromCharCode(...bytes))].includes(sent));
  }
  if (typeof sent !== "object" || sent === null) return shown === sent;
  if (typeof shown !== "object" || shown === null) return false;
  const names = Object.keys(sent).toSorted();
  return canonical(names) === canonical(Object.keys(shown).toSorted())
    && names.every(name => sameBut((shown as Record<string, unknown>)[name], (sent as Record<string, unknown>)[name], files));
}

/** Another value of the same length, for an ID whose length the schema limits. */
const otherThan = (value: string): string => {
  const last = value.at(-1)!;
  return value.slice(0, -1) + (/[0-8]/.test(last) ? Number(last) + 1 : last === "9" ? 8 : 0);
};

/** A value of the same type as those listed, and none of them. */
function outside(listed: readonly unknown[]): unknown {
  const numbers = listed.filter(value => typeof value === "number");
  if (numbers.length > 0 && !listed.some(value => typeof value === "string")) return Math.max(...numbers) + 1;
  let other = "not-one-of-them";
  while (listed.includes(other)) other += "-";
  return other;
}

/** Texts a query parameter's schema does not allow. */
function wrongTexts({ schema, array }: Param, definitions: Definitions): string[] {
  const s = resolveSchema(array ? resolveSchema(schema, definitions).items ?? {} : schema, definitions);
  return [
    ...(s.enum ? [String(outside(s.enum))] : []),
    ...(s.type === "integer" || s.type === "number" || s.type === "boolean" ? ["words"] : []),
    ...(s.type === "integer" ? ["1.5"] : []),
    ...(s.maximum !== undefined && s.maximum + 1 !== s.maximum ? [String(s.maximum + 1)] : []),
    ...(s.minimum !== undefined && s.minimum - 1 !== s.minimum ? [String(s.minimum - 1)] : []),
    ...(s.maxLength !== undefined && s.type === "string" && !array && s.maxLength < 100_000 ? ["x".repeat(s.maxLength + 1)] : []),
  ];
}

/** Whether a schema says `test`, itself or in a part that all of it has to meet. */
const says = (schema: JsonSchema, definitions: Definitions, test: (s: JsonSchema) => boolean): boolean => {
  const s = resolveSchema(schema, definitions);
  return test(s) || (s.allOf ?? []).some(part => says(part, definitions, test));
};

/**
 * Bodies the schema does not allow, each named by what is wrong with it. Worked out from the schema
 * alone: one left out because the gate accepts it would hide the very fault it is there to find.
 * Past 2^53 a number and the next are the same, so such a limit is not tried.
 */
function wrongBodies(schema: JsonSchema, good: unknown, definitions: Definitions, form = false): [string, unknown][] {
  let deep: unknown = "x";
  for (let i = 0; i <= MAX_DEPTH; i++) deep = { deep };
  const s = resolveSchema(schema, definitions);
  const from = isObject(good) ? good : {};
  const odd = unused("not_described", Object.fromEntries(fieldsOf(s, definitions).named));
  const wrong: [string, unknown][] = form ? [] : [["a body nested too deep", isOpen(s, definitions) ? { ...from, [odd]: deep } : deep]];
  if (!form && says(s, definitions, ({ type }) => type === "object")) wrong.push(["a list as the body", [good]]);
  if (!isOpen(s, definitions)) wrong.push(["an unknown field", { ...from, [odd]: 1 }]);
  for (const name of s.required ?? []) {
    const field = s.properties?.[name];
    if (field && isReadOnly(field, definitions)) continue;
    wrong.push([`a body without ${name}`, Object.fromEntries(Object.entries(from).filter(([key]) => key !== name))]);
  }
  const { named } = fieldsOf(s, definitions);
  for (const [name, field] of Object.entries(s.properties ?? {})) {
    const f = resolveSchema(field, definitions);
    const add = (what: string, value: unknown): void => { wrong.push([`${name} ${what}`, { ...from, [name]: value }]); };
    // Another part of the schema can describe the same field as one a caller sets.
    if (named.get(name)?.every(one => isReadOnly(one, definitions))) add("set, though only the provider sets it", sample(field, definitions, true));
    // A form writes everything as text, so there an object is only another text.
    if (!form && f.type === "string" && !f.enum) add("as an object", { nested: true });
    if (f.type !== undefined && f.type !== "string" && !f.enum) add("as text", "words");
    if (f.enum) add("not among its values", outside(f.enum));
    if (f.maxLength !== undefined && f.maxLength < 100_000) add("too long", "x".repeat(f.maxLength + 1));
    if (f.minLength) add("too short", "");
    if (f.maximum !== undefined && f.maximum + 1 !== f.maximum) add("too large", f.maximum + 1);
    if (f.minimum !== undefined && f.minimum - 1 !== f.minimum) add("too small", f.minimum - 1);
    if (f.maxItems !== undefined && f.maxItems < 1000) add("with too many entries", Array.from({ length: f.maxItems + 1 }, () => sample(f.items ?? {}, definitions, false)));
  }
  return wrong;
}

/** `name`, or one like it that `taken` does not have. */
function unused(name: string, taken: object): string {
  while (Object.hasOwn(taken, name)) name += "_x";
  return name;
}

/** Whether a body may hold fields the schema does not name. */
function isOpen(schema: JsonSchema, definitions: Definitions, depth = 0): boolean {
  const s = resolveSchema(schema, definitions);
  return Boolean(s.additionalProperties) || (depth < 8
    && [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])].some(part => isOpen(part, definitions, depth + 1)));
}
