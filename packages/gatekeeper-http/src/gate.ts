/**
 * One gate between a caller and a provider's HTTP API. A caller speaks plain HTTP to it, from a
 * generated client, a CLI or a script, and holds no credential. A known read inside the binding is
 * sent and recorded; a known change is checked and queued for approval; everything else is refused.
 */

import type { RpcStub } from "cloudflare:workers";
import type { ApplyActionsResult, ApprovalQueue, BranchView, ActionKind, GitCache, ObservationDescription }
  from "@gadgets/workshop-shared/gatekeeper";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type {
  ActionJournal, ActionRejection, JournalEntry, TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import type { ActionFile } from "@gadgets/gatekeeper-kit/action-files";
import type { AnyAction, GateActions, RevertOutcome, StoredFile, Submission } from "./custom";
import { checkBounds, checkPins, OutOfBounds, reader, refusalOf, Unproven, stateReader } from "./bounds";
import { bindingNames, bindSources, type Binding, type Compared, type Comparison, type Input, type Read, type ReadRule, type Source, type Subresource, type UploadedFile, type WriteRule } from "./policy";
import { HIDDEN, redact, spells } from "./redact";
import { encodeBody, fillPath, MissingValue, misnamed, parseRequest, subresourceIds, toJson, withoutUnsent, type Limits, type Parsed, type QueryRule, type Values } from "./routes";
import { canonical } from "./schema";
import { baseOf, follow, isJsonType, isLimited, NotSent, passedHeaders, saysMissing, send, type Connection, type Fetch, type ProviderResponse } from "./send";
import {
  asPending, createWrites, lent, parse, pendingId, PENDING_ID, providerDetail, refusalBody, whileAsked, type GateDeps, type QueuedWrite, type SavedWrite,
} from "./writes";

export { NotSent, type Connection, type Fetch, type ProviderResponse } from "./send";
export type { CompiledRoutes, Limits } from "./routes";
export type { Prepared, UploadedFile } from "./policy";
export type { QueuedWrite } from "./writes";
export {
  Retry, SendFailed, type AnyAction, type ChangeFile, type GateAction, type GateActions, type GateHost,
  type RevertOutcome, type StoredFile, type Submission,
} from "./custom";
export type { ActionRecovery } from "@gadgets/gatekeeper-kit/actions";

export type HttpGateOptions<M extends Record<string, unknown> = {}> = Omit<GateDeps, "limits" | "fetch" | "connect" | "binding" | "actions"> & {
  /** Changes one route cannot express, by a name without a space. They wait in the same queue as the routes'. */
  actions?: GateActions<M>;
  /**
   * What the binding is to: a value for every name the policy has in `bind`, `pin` or `everyRead`.
   * One it does not limit has to be given as `undefined`, since a name left out by mistake would
   * otherwise open everything.
   */
  binding: Binding;
  /**
   * The account's current sign-in, read afresh, or `null` when it is disconnected. What it throws is
   * not shown to anyone, but for a `NotSent`, whose message says why there is none.
   */
  connect: () => Promise<Connection | null>;
  /** Reaches the provider. Defaults to the global `fetch`. */
  fetch?: Fetch;
  limits?: Partial<Limits>;
};

/** One request, for a caller that would rather not build a `Request`. */
export type GateCall = {
  /** `GET /items/{id}`, as the policy names it. */
  route: string;
  path?: Record<string, string | number>;
  query?: Record<string, string | number | boolean | readonly (string | number | boolean)[]>;
  body?: unknown;
  /** Files of a form, whose other fields are in `body`. */
  files?: { field: string; name: string; type: string; bytes: Uint8Array }[];
};
export type GateReply = {
  status: number; data: unknown; headers: Record<string, string>;
  /** What the provider answered, for one that was asked: a change that was only queued has none. */
  response?: ProviderResponse;
};

/** What the page an approval card opens shows about its change. */
export type ChangePreview =
  | { state: "waiting"; title: string; stale: boolean; comparison: Comparison; details?: unknown }
  /** Approved, denied or never there. */
  | { state: "settled" }
  | { state: "unavailable"; reason: string };

/** What was read. `subresources` names whose data it is, or is `[]` where it is only `everyRead`'s: left out, nobody could tell. */
export type Observed = ObservationDescription & { subresources: string[] };
type Seen = { response?: ProviderResponse };

/** What one caller holds. Dispose it with the session: nothing it started is recorded or sent after. */
export type GateSession<M extends Record<string, unknown> = {}> = Disposable & {
  /** What the binding is limited to, by name. */
  readonly binding: Readonly<Record<string, string>>;
  /** Answers like the provider would, and a refusal with a 4xx whose JSON `error` says why. */
  fetch(request: Request): Promise<Response>;
  /** The same as one call. Throws the reason when it is refused. */
  request(call: GateCall): Promise<GateReply>;
  /**
   * The files of a change that waits, checked against their digests, for a preview or a read it is laid
   * over. None for one this session cannot see, or that the Workshop has not confirmed.
   */
  files(action: number): Promise<StoredFile[]>;
  /** Compares a waiting change with what is live, for the anchor its card holds. */
  previewChange(anchor: string): Promise<ChangePreview>;
  /**
   * Queues a custom action and answers its ID. `prepare` builds it from reads that are not reported, or
   * answers nothing to queue nothing. Refused if the account reconnected meanwhile, the session
   * ended or the turn stopped. Two calls are two actions, however alike.
   */
  submit(prepare: (read: Read) => Submission<M> | undefined | Promise<Submission<M> | undefined>): Promise<number | undefined>;
  /**
   * The custom actions waiting in this view, oldest first. Take it before the read it is laid over.
   * `generation` is the sign-in one was asked for under, and `origin` the address its account had:
   * leave out those of another of either, which can no longer be approved. `files` are its files.
   */
  pending(): (JournalEntry<TaggedAction<M>> & { readonly generation?: string; readonly origin?: string; readonly files?: readonly ActionFile[] })[];
  /**
   * Reports a read made beside the gate, such as of a log or a git pack, adding the policy's
   * `everyRead`. Call it before showing any of the answer: it throws once the session has ended.
   */
  observe(description: Observed): Promise<void>;
  /**
   * Makes several reads and reports them as one, for a method whose answer takes more than one or is
   * reworked before it is shown. `run` gives the report and the answer. Every ID the reads found is
   * added to the report, and nothing is returned until the workspace allows it. A read whose error
   * `run` catches counts too. Do not show anything from inside `run`.
   */
  readTogether<T>(run: (gate: GateCaller) => Promise<{ report: Observed; answer: T }>): Promise<T>;
};

/** Why `request` failed, with the HTTP status a caller of `fetch` would see. */
export class Refused extends Error {
  readonly status: number;
  /** What the provider answered, where that is why and it was asked. */
  readonly response?: ProviderResponse;

  constructor(message: string, status: number, response?: ProviderResponse) {
    super(message);
    this.name = "Refused";
    this.status = status;
    if (response) this.response = response;
  }
}

type Report = (description: ObservationDescription) => Promise<void>;

/** What a generated session class calls: a session, or the `GateHost` a custom action's handler is given. */
export type GateCaller = Pick<GateSession, "binding" | "request"> & Partial<Pick<GateSession, "previewChange"> & Disposable>;

/** What ends a session before it is disposed. Then it starts nothing, shows nothing and queues nothing. */
export type SessionEnd = {
  /** In milliseconds since 1970. Known ahead, so it holds even where word of the end would come late. */
  deadline?: number;
  signal?: AbortSignal;
  /** The sign-in it was started under, so that two reads of one session never come from two accounts. */
  generation?: string;
};

export type HttpGate<M extends Record<string, unknown> = {}> = {
  /** Starts a session. Takes ownership of `queue`: pass `approvalQueue.dup()`. */
  open(queue: RpcStub<ApprovalQueue>, branch?: BranchView, until?: SessionEnd): Promise<GateSession<M>>;
  /** `gitCache` reaches a custom action as `ctx.gitCache`. */
  applyActions(branch: BranchView, actions: number[], gitCache?: RpcStub<GitCache>): Promise<ApplyActionsResult>;
  stageActions(branch: BranchView, actions: number[]): Promise<void>;
  rejectAction(action: number): Promise<ActionRejection>;
  /** Undoes an applied custom action that has a `revert`, once, under the sign-in that made it. A route's change cannot be undone. */
  revertAction(action: number): Promise<RevertOutcome>;
  autoApprovableKinds(): ActionKind[];
  /** For cards and for guards in custom actions. */
  readonly journal: Pick<ActionJournal<AnyAction<M>>, "get" | "pendingBefore" | "listPendingAcrossBranches" | "listPendingIn" | "listUnsettled" | "listOutstanding">;
};

/** Every value a request carries: each segment of a path parameter, and each query and body value. */
function valuesIn({ path, ...rest }: Input): unknown[] {
  const leaves = (value: unknown): unknown[] =>
    typeof value === "object" && value !== null ? Object.values(value).flatMap(leaves) : [value];
  return [...Object.values(path).flatMap(value => String(value).split("/")), ...leaves(rest)];
}

/** Requests one read may add to check the waiting changes it shows. A change past them is left out. */
const MAX_STATE_READS = 10;
/** How often `readTogether` waits again for reads that others led to. */
const MAX_ROUNDS = 20;
const LIMITS: Limits = { maxBodyBytes: 5 * 1024 * 1024, maxFiles: 20 };
// Not a 401, 403, 408, 429 or 5xx, which clients take as a reason to sign in again or to retry.
const REFUSED = 422;

const refusal = (why: string, status = REFUSED): Response =>
  Response.json({ error: `Not sent: ${why}.` }, { status });

/**
 * Creates the gate of one binding. Create it once, in the Durable Object's constructor: its queue of
 * changes is per gate, and two over one storage could each send the same change.
 */
export function createHttpGate<M extends Record<string, unknown> = {}>(options: HttpGateOptions<M>): HttpGate<M> {
  const deps: GateDeps = {
    ...options as HttpGateOptions, fetch: options.fetch ?? (request => fetch(request)), limits: { ...LIMITS, ...options.limits },
    binding: checkedBinding(options),
    connect: async () => {
      let connection: Connection | null;
      try {
        connection = await options.connect();
      } catch (error) {
        if (error instanceof NotSent) throw error;
        options.onError?.(new Error("Provider connection failed."));
        // A failed refresh can quote its own request, with the refresh token in it.
        throw new NotSent(`the ${options.policy.provider} sign-in could not be read. Try again`);
      }
      if (!connection) throw new NotSent(`the ${options.policy.provider} account is disconnected. Ask the user to reconnect it`);
      const address = baseOf(connection, options.policy.baseUrl);
      const base = URL.parse(address);
      // A credential kept in the address would be sent, stored and shown as part of every request, and
      // one sent without TLS can be read on the way.
      if (base?.protocol !== "https:" || base.username || base.password || /[?#]/.test(base.href)
        || spells(address, connection.secrets)) {
        throw new NotSent(`the ${options.policy.provider} account has an address that cannot be used. Ask the user to reconnect it`);
      }
      return connection;
    },
  };
  const answered = [
    ...Object.entries(options.policy.writes ?? {}),
    ...Object.entries(options.policy.reads).filter(([, { text }]) => text),
  ].find(([, { bind }]) => bindSources(bind).some(([, source]) => typeof source === "string" && source.startsWith("response:")));
  // Nothing reads those answers for the binding, so the rule would hold in name only.
  if (answered) throw new Error(`"${answered[0]}" cannot be limited by its answer. Use { read, from } in its bind.`);
  const { policy, routes, binding } = deps;
  /** Those a rule passes on, by the same names that hide a field of the body. */
  const shownHeaders = (headers: Headers, { waive = {} }: ReadRule<unknown, unknown>, names?: readonly string[]) =>
    redact(passedHeaders(headers, names), (policy.redact ?? []).map(name => name.toLowerCase()), Object.keys(waive).map(name => name.toLowerCase())) as Record<string, string>;
  /** The header `route`, or a read that places what this binding limits, needs and the connection lacks. */
  const absentHeader = (route: string, connection: Connection): string | undefined => {
    const supplied = new Headers(connection.headers);
    const rule = own(policy.reads, route) ?? own(policy.writes ?? {}, route);
    const asked = new Set([route, ...bindSources(rule?.bind).flatMap(([name, source]) => typeof source === "string" || binding[name] === undefined ? [] : [source.read]),
      ...Object.entries(policy.pin ?? {}).flatMap(([name, { read }]) => binding[name] === undefined ? [] : [read])]);
    return routes.routes.filter(one => asked.has(one.route)).flatMap(({ headers = [] }) => headers).find(name => !supplied.get(name));
  };
  const parsed = async (request: Request, connection: Connection, limits = deps.limits, files?: readonly UploadedFile[]): Promise<Parsed | { refuse: string; status?: number }> => {
    const made = await parseRequest(request, baseOf(connection, policy.baseUrl), routes, queryRule, limits, files);
    if ("refuse" in made) return made;
    // Without a version header, say, the provider may read the request as another version of it would.
    const absent = absentHeader(made.compiled.route, connection);
    if (absent) return { refuse: `the API requires a "${absent}" header, which the connection does not supply` };
    if (!own(policy.writes ?? {}, made.compiled.route)) return made;
    // Either would replace what is really there with what stood in for it. Only as a whole value:
    // a page may well say "[hidden]", and refusing that would leave it impossible to edit.
    const given = valuesIn(made.input);
    if (given.includes(HIDDEN)) return { refuse: `"${HIDDEN}" stands for a value that is not shown, so it cannot be sent` };
    if (given.some(value => typeof value === "string" && PENDING_ID.test(value))) return { refuse: "it names something that is still waiting for approval" };
    return made;
  };
  const writes = createWrites(deps, async (call, connection, limits) => {
    if (own(policy.reads, call.route)) return { refuse: `"${call.route}" is a read. Use read` };
    const { request, files } = requestOf(call, connection);
    return parsed(request, connection, limits, files);
  });
  /** A call as a request. Files that `encode` writes into the body travel beside it. */
  const requestOf = (call: GateCall, connection: Connection): { request: Request; files?: UploadedFile[] } => {
    const apart = own(policy.writes ?? {}, call.route)?.encode !== undefined;
    return {
      request: toRequest(apart ? { ...call, files: undefined } : call, routes, baseOf(connection, policy.baseUrl)),
      ...(apart && { files: (call.files ?? []).map(file => ({ ...file, size: file.bytes.byteLength })) }),
    };
  };
  /** What the provider gets of a request: not what is only checked, and what `encode` made of its body. */
  const sentInput = ({ unsent }: WriteRule<unknown, unknown>, { input, compiled, encoded }: Parsed): Input => ({
    ...input, ...(encoded !== undefined ? { body: parse(encoded) } : unsent && { body: withoutUnsent(input.body, unsent, compiled) }),
  });
  const everyRead = policy.everyRead.flatMap(rule =>
    subresourceIds(rule, { input: { path: {}, query: {}, body: undefined, files: [] }, binding }));
  const queryRule = (route: string): QueryRule => {
    const read = own(policy.reads, route);
    if (read) return read;
    const write = own(policy.writes ?? {}, route);
    // A flag can skip a safety check, so leaving the list out offers none, however it is left out.
    return { ...write, query: write?.query ?? [] };
  };

  async function open(queue: RpcStub<ApprovalQueue>, branch?: BranchView, until: SessionEnd = {}): Promise<GateSession<M>> {
    let disposed = false;
    const ended = (): boolean => disposed || until.signal?.aborted === true || !(Date.now() < (until.deadline ?? Infinity));
    const live = (): void => { if (ended()) throw new NotSent("this session has ended"); };
    const sending: Fetch = async (request, connection) => { live(); return deps.fetch(request, connection); };
    const connect = async (): Promise<Connection> => {
      const connection = await deps.connect();
      if (until.generation !== undefined && connection.generation !== until.generation) {
        throw new NotSent(`the ${policy.provider} account was disconnected or reconnected while this ran`);
      }
      return connection;
    };
    const authorize: Report = async description => {
      live();
      await queue.authorizeObservation({ ...description, subresources: [...new Set(description.subresources)] });
      live();
    };
    let session: Awaited<ReturnType<typeof writes.session>>;
    try {
      session = await writes.session(whileAsked(queue, ended), branch);
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }

    /** Refuses, recording it first when the reason comes from something that was read. */
    async function refuse(
      { refuse: why, subresources }: { refuse: string; subresources?: readonly string[] }, read: { used: boolean },
      ids: readonly string[] | undefined, authorize: Report,
    ): Promise<Response> {
      if (read.used) {
        // The hook can have read anything. Only it knows whose data its reason quotes.
        if (!subresources) return refusal("what is live rules it out");
        try {
          await authorize({
            title: "What is live, to check a request", description: "The request was refused.",
            subresources: [...new Set([...everyRead, ...ids ?? [], ...subresources])],
          });
        } catch {
          return refusal("the workspace may not show why");
        }
      }
      return refusal(why);
    }

    const idsOf = (write: SavedWrite): string[] =>
      [...(writes.ruleOf(write.route).subresources ?? []).flatMap(rule => subresourceIds(rule, writes.valuesOf(write))), ...(write.from ?? [])];

    /**
     * Whether a waiting change could still be sent, as far as its binding, `check` and `state` tell:
     * approving one they stop sends nothing, so no read shows it as if it would happen. The changes of
     * one answer share their reads, which begin with that answer. One that cannot be checked does not stand.
     * `ids` gets whose those reads were: a change shown or left out tells what they found.
     */
    function standing(
      connection: Connection, target: string | undefined, answer: unknown, ids: string[],
    ): (write: SavedWrite, sent: Values) => Promise<boolean> {
      const live = new Map<string, Promise<unknown>>(target === undefined ? [] : [[target, Promise.resolve(answer)]]);
      let left = MAX_STATE_READS;
      let denied = 0;
      const unnamed = new Set<string>();
      // Shared by the changes of one answer, and counted, those that a binding asks included.
      const read = reader(connection, policy, sending, routes, async (path, get) => {
        let found = live.get(path);
        if (!found) {
          if (left-- <= 0 && ++denied) throw new Error("Too many reads to check what is waiting.");
          live.set(path, found = get(path));
        }
        return structuredClone(await found);
      });
      const reported = async (path: string): Promise<unknown> => {
        const base = baseOf(connection, policy.baseUrl);
        const parsed = (one: string) => parseRequest(new Request(base + one), base, routes, queryRule, { maxBodyBytes: 0, maxFiles: 0 });
        let made = await parsed(path);
        // A hook may give a query that no caller can. It is still of that item.
        if ("refuse" in made && path.includes("?")) made = await parsed(path.slice(0, path.indexOf("?")));
        const rule = "refuse" in made ? undefined : own(policy.reads, made.compiled.route);
        // Only the change's own `subresources` can speak for a read the policy does not offer, or
        // for one with another query than a caller's would have.
        if ("refuse" in made || !rule || made.target !== path) unnamed.add(path);
        if ("refuse" in made || !rule) return read(path);
        const values = { input: made.input, binding };
        ids.push(...requestIds(rule.subresources, values) ?? []);
        const data = await read(path);
        ids.push(...reportedIds(rule.subresources, values, data));
        return data;
      };
      return async (write, sent) => {
        const rule = writes.ruleOf(write.route);
        const before = denied;
        const told = (async (path: string) => {
          try { return await reported(path); } finally { if (unnamed.has(path)) ids.push(...idsOf(write)); }
        }) as Read;
        try {
          await checkBounds(rule, routes.routes.find(({ route }) => route === write.route)!, policy, sent, read);
          const refused = refusalOf(await rule.check?.(lent(write.asked ?? write.input), told, binding));
          if (refused !== undefined) {
            // Whose data left it out, as asking for the change again would report.
            ids.push(...(refused.subresources ?? []));
            return false;
          }
          const state = await rule.state?.(lent(write.input), stateReader(rule, read, binding, told), binding);
          // A hook can take the refused read for an item that is not there.
          return (rule.state && canonical(state)) === write.state && denied === before;
        } catch { return false; }
      };
    }

    async function answerRead(connection: Connection, parsed: Parsed, rule: ReadRule<unknown, unknown>, authorize: Report, seen: Seen): Promise<Response> {
      const read = reader(connection, policy, sending, routes);
    // Apart from the bindings' reads, which no reason can quote.
    const asked = reader(connection, policy, sending, routes);
      const values: Values = { input: parsed.input, binding };
      await checkBounds(rule, parsed.compiled, policy, values, read);
      await checkPins(policy, binding, read);
      const ofRequest = requestIds(rule.subresources, values);
      const refused = refusalOf(await rule.check?.(lent(parsed.input), asked, binding));
      if (refused !== undefined) {
        // The reason can quote an item that left the binding while the check read it.
        if (asked.used) {
          await checkPins(policy, binding, read);
          await checkBounds(rule, parsed.compiled, policy, values, read);
        }
        return refuse(refused, asked, ofRequest, authorize);
      }

      const [method] = parsed.compiled.route.split(" ");
      const overlayOf = (write: SavedWrite) => agrees(write.input.path, parsed.input.path)
        ? own(own(policy.writes ?? {}, write.route)?.overlay ?? {}, parsed.compiled.route) as ((...given: unknown[]) => unknown) | undefined
        : undefined;
      const ask = async () => {
        // Listed before the provider is asked, so that one approved meanwhile is not lost from the answer.
        // Only what could still be sent under this sign-in: another account's answer is not what a change
        // asked for before a reconnect would alter, and approving that one is refused.
        const waiting = session.pending().filter(({ id, action }) => action.kind.includes(" ")
          && writes.isCurrent(id, action.payload, connection) && overlayOf(action.payload));
        const answer = await send({
          method: method!, url: baseOf(connection, policy.baseUrl) + parsed.target,
          accept: rule.text ? "text/plain, */*;q=0.5" : undefined,
          ...encodeBody(parsed.compiled, parsed.input.body, parsed.files),
        }, connection, sending);
        const moved = rule.redirectTo && answer.status >= 300 && answer.status < 400;
        return { waiting, answer: moved ? await follow(answer.headers.get("location"), rule.redirectTo!, connection, sending) ?? answer : answer };
      };
      let { waiting, answer } = await ask();
      // One sent while the provider answered is in that answer or is not, and nothing tells which: to
      // show it could count it twice. Asked again while none is being sent, the answer has it once.
      if (waiting.some(({ id }) => writes.progress(id) === "left")) ({ waiting, answer } = await writes.alone(ask));
      const { status, headers, text, bytes } = answer;
      // The rule's own headers can describe the item, such as its file name, so
      // they go only with an answer that is reported as the item's.
      const see = (body?: Uint8Array, more: readonly string[] = []): void => {
        seen.response = { status, headers: { ...passedHeaders(headers, ["content-type"]), ...shownHeaders(headers, rule, more) }, ...(body && { body }) };
      };
      const title = sanitizeTitle(fillTitle(rule.title, parsed.input));
      const details = buildDescription("This only reads. Nothing was changed.")
        .inline("Request", `${parsed.compiled.route}`).inline("Response", `HTTP ${status}`);
      const names = Object.keys(parsed.input.query);
      if (names.length > 0) details.inline("Query fields", names.join(", "));
      const record = (ids: readonly string[]): Promise<void> => {
        const { description, fields } = details.finish();
        return authorize({ title, description, fields, subresources: [...everyRead, ...ids] });
      };

      // Where only the answer tells whose the item is, one that cannot be read is
      // refused as if there were none: being too large, moved or not JSON says it
      // exists. A malformed request or an outage is no answer about an item.
      const byAnswer = bindSources(rule.bind).some(([name, source]) =>
        typeof source === "string" && source.startsWith("response:") && binding[name] !== undefined);
      const about = !isLimited({ status, headers, text }) && status < 500 && ![400, 401, 422].includes(status);
      if (byAnswer && about && (text === undefined || status >= 300)) throw new OutOfBounds();
      if (status < 200 || status >= 300) {
        const missing = saysMissing({ status, headers, text });
        const about = byAnswer ? undefined : refusalIds(rule, values, ofRequest, missing);
        let says = about !== undefined;
        // The item can have moved while the provider answered, and this would be about where it is now.
        if (says) {
          try {
            await checkPins(policy, binding, read);
            await checkBounds(rule, parsed.compiled, policy, values, read);
          } catch (error) {
            if (error instanceof NotSent) throw error;
            // Such as the same rate limit. The status is still the answer, without the words.
            says = false;
          }
        }
        const detail = says ? providerDetail(text, policy) : "";
        await record(detail && about ? about : []);
        if (status >= 300 && status < 400) {
          see();
          return refusal(`${policy.provider} answered with a redirect, which is not followed`, 502);
        }
        see(says ? refusalBody(text, policy) : undefined);
        return Response.json({ error: `${policy.provider} answered HTTP ${status}${detail}` },
          { status, headers: passedHeaders(headers) });
      }
      if (text === undefined) {
        await record([]);
        see();
        return refusal("the answer is too large. Ask for less at a time", 413);
      }
      let shown: unknown;
      let ids: string[];
      if (rule.text) {
        // A provider that answers one route with either would get its fields past `redact` this way.
        if (text !== "" && isJsonType(headers.get("content-type"))) {
          throw new NotSent(`${policy.provider} answered with JSON where text was asked for, so it was withheld`);
        }
        ids = reportedIds(rule.subresources, values, text);
        shown = text;
      } else {
        let data: unknown;
        try {
          data = text === "" ? undefined : JSON.parse(text);
        } catch {
          if (byAnswer) throw new OutOfBounds();
          throw new NotSent(`${policy.provider} did not answer with JSON, so it was withheld`);
        }
        // Nothing the compiler could look through for credentials.
        if (parsed.compiled.empty && data !== undefined) {
          throw new NotSent(`${policy.provider} answered with a body that its description does not have, so it was withheld`);
        }
        await checkBounds(rule, parsed.compiled, policy, { ...values, response: data ?? null }, read);
        // From the answer as it came: an overlay can move an item elsewhere, and hiding can hide an ID.
        ids = reportedIds(rule.subresources, values, data);
        const stands = standing(connection,
          parsed.compiled.route.startsWith("GET ") && !rule.redirectTo ? parsed.target : undefined, data, ids);
        for (const { id, action } of waiting) {
          const { payload } = action;
          // An answer without a body has nothing to change, and its status allows none.
          if (data === undefined) break;
          // Before the overlay, which knows only what today's rules let a caller ask for.
          // One that was sent meanwhile has let go of its files, so it is told from one that cannot be.
          const sent = await writes.stillSends(action, connection);
        if (!sent && writes.progress(id) !== "left") continue;
          const copy = structuredClone(data);
          const next = overlayOf(payload)!(copy, structuredClone(asPending(id, payload)), structuredClone(parsed.input)) ?? copy;
          // Reported anyway, an edit of a private item would keep people from every list it is not in.
          if (canonical(next) === canonical(data)) continue;
          // Asked last, as it can cost a request: only of a change this answer would show.
          const stood = sent !== undefined && await stands(payload, sent);
          // One sent since then moved its own state, and this answer is from before it. One that was
          // refused or withdrawn since then changes nothing.
          const progress = writes.progress(id);
          if (progress === "left" || (progress === "waiting" && stood)) {
            data = next;
            // One left out names its item only through what the check read: nobody saw the change.
            ids.push(...idsOf(payload));
          }
        }
        shown = redact(data, policy.redact ?? [], Object.keys(rule.waive ?? {}));
      }
      await checkPins(policy, binding, read);
      // Neither says that an item another read vouched for is still where it was.
      if (bindSources(rule.bind).some(([, source]) => typeof source !== "string")) await checkBounds(rule, parsed.compiled, policy, values, read);
      await record(ids);
      see(rule.text ? bytes : undefined, rule.headers);
      const passed = shownHeaders(headers, rule, rule.headers);
      // These statuses allow no body, not even an empty one.
      if (rule.text) return new Response(status === 204 || status === 205 ? null : shown as string, { status, headers: { ...passed, "content-type": "text/plain" } });
      return shown === undefined ? new Response(null, { status, headers: passed })
        : Response.json(shown, { status, headers: passed });
    }

    async function queueWrite(connection: Connection, parsed: Parsed, authorize: Report, together: boolean): Promise<Response> {
      const rule = writes.ruleOf(parsed.compiled.route);
      const read = reader(connection, policy, sending, routes);
    // Apart from the bindings' reads, which no reason can quote.
    const asked = reader(connection, policy, sending, routes);
      const values = { input: parsed.input, binding };
      // A field that is only checked does not reach the provider, so it cannot say where the change goes.
      const sent = { input: sentInput(rule, parsed), binding };
      const ids = (rule.subresources ?? []).flatMap(one => subresourceIds(one, values));
      await checkBounds(rule, parsed.compiled, policy, sent, read);
      await checkPins(policy, binding, read);
      const refused = refusalOf(await rule.check?.(lent(parsed.input), asked, binding));
      if (refused !== undefined) {
        if (asked.used) {
          await checkPins(policy, binding, read);
          await checkBounds(rule, parsed.compiled, policy, sent, read);
        }
        return refuse(refused, asked, rule.subresources && ids, authorize);
      }
      // It would stay queued if what was read with it may then not be shown. Last, since asking for a
      // change that its `check` always refuses is how a caller has one checked without queueing it.
      if (together) throw new NotSent("a change cannot be queued while reads are made together");
      if (rule.prepare) return prepareWrite(connection, parsed, rule.prepare, authorize);
      const state = await rule.state?.(lent(parsed.input), read, binding);
      const queued: QueuedWrite = await writes.queue(session, parsed, state, connection);
      return Response.json(queued, { status: 202 });
    }

    /**
     * Queues what `prepare` makes of a request. All it says can quote what it read, even why it
     * failed, so its reads are reported before anything else happens.
     */
    async function prepareWrite(
      connection: Connection, asked: Parsed, prepare: NonNullable<WriteRule<unknown, unknown>["prepare"]>, authorize: Report,
    ): Promise<Response> {
      const { route, body: takes } = asked.compiled;
      const rule = writes.ruleOf(route);
      const read = reader(connection, policy, sending, routes);
      const ids = new Set<string>();
      const open = openReads();
      // Kept, as the hook may catch what its read throws.
      let failed: unknown;
      const noted = (path: string): Promise<unknown> => open.track(async () => {
        try {
          const { rule: from, values, data, shown } = await read.held(path, binding);
          reportedIds(from.subresources, values, data).forEach(id => ids.add(id));
          return shown;
        } catch (error) {
          // An item that is not there is an answer. After any other failure nobody knows whose data it was.
          if (!(error instanceof OutOfBounds)) failed ??= error;
          throw error;
        }
      });
      const prepared = await (async () => prepare(lent(asked.input), noted as Read, binding))().catch((error: unknown) => { failed ??= error; });
      await open.settle();
      // What the hook answers can quote an item that left the binding while it read.
      if (!failed) await checkPins(policy, binding, read);
      if (prepared && "refuse" in prepared) prepared.subresources?.forEach(id => ids.add(id));
      await authorize({
        title: `What is live, to prepare ${route}`, description: "This only reads. Nothing was changed.",
        subresources: [...new Set([...everyRead, ...ids])],
      });
      if (failed) throw failed;
      if (!prepared || !("input" in prepared)) {
        const refused = refusalOf(prepared);
        if (!refused) throw new Error("`prepare` has to give a request or a refusal.");
        return refusal(refused.refuse);
      }
      const made = await writes.reparse(route, { ...asked.input, ...prepared.input }, asked.files, connection,
        // What a form is written with can differ from how it came, so only its parts are counted, below.
        takes?.form ? { ...deps.limits, maxBodyBytes: Infinity } : undefined);
      if ("refuse" in made) throw new Error("`prepare` made a request that the policy refuses.");
      if (takes?.form && partBytes(made) > deps.limits.maxBodyBytes) return refusal(`a request can hold at most ${deps.limits.maxBodyBytes} bytes`, 413);
      if (made.compiled.route !== route) throw new Error("`prepare` made a request for another route.");
      // Hidden before and after, it would look unchanged whatever became of it.
      if (JSON.stringify(prepared.state)?.includes(HIDDEN)) throw new Error("`prepare` gave a `state` with a hidden field.");
      const values = { input: sentInput(rule, made), binding };
      await checkBounds(rule, made.compiled, policy, values, read);
      const queued = await writes.queue(session, made, prepared.state, connection, { asked: asked.input, from: [...ids] });
      return Response.json(queued, { status: 202 });
    }

    async function answer(request: Request, report: Report, snapshot?: Connection, named?: string, seen: Seen = {}, files?: readonly UploadedFile[]): Promise<Response> {
      try {
        live();
        const connection = snapshot ?? await connect();
        const asked = await parsed(request, connection, deps.limits, files);
        if ("refuse" in asked) return refusal(asked.refuse, asked.status);
        if (named !== undefined && asked.compiled.route !== named) return refusal(misnamed(named, asked.compiled.route));
        const rule = own(policy.reads, asked.compiled.route);
        return await (rule ? answerRead(connection, asked, rule, report, seen) : queueWrite(connection, asked, report, report !== authorize));
      } catch (error) {
        if (error instanceof OutOfBounds) return refusal(error.message, 404);
        if (error instanceof NotSent) return refusal(error.message);
        deps.onError?.(new Error("Gate request failed."));
        // As a missing item is refused, or the difference would say that this one exists.
      if (error instanceof Unproven) return refusal(new OutOfBounds().message, 404);
      if (error instanceof MissingValue) return refusal("whose data the answer is could not be told, so it was withheld");
        // The cause can quote what a check read, or a request with its credentials.
        return Response.json({ error: "Not done: the request could not be checked, sent or shown here. Try again." }, { status: 502 });
      }
    }

    const requestWith = async (call: GateCall, report: Report): Promise<GateReply> => {
      const snapshot = await connect().catch((error: Error) => { throw new NotSent(error.message); });
      const seen: Seen = {};
      let made: ReturnType<typeof requestOf>;
      // `NotSent` is left to say that there is no sign-in, which a caller can offer to repair.
      try { made = requestOf(call, snapshot); } catch (error) {
        throw error instanceof NotSent ? new Refused(`Not sent: ${error.message}.`, REFUSED) : error;
      }
      const { request, files } = made;
      const response = await answer(request, report, snapshot, call.route, seen, files);
      const text = await response.text();
      const data = response.headers.get("content-type")?.startsWith("text/plain") ? text : parse(text);
      if (!response.ok) throw new Refused((data as { error: string }).error, response.status, seen.response);
      return { status: response.status, data, headers: Object.fromEntries(response.headers), ...seen };
    };

    // The page a card opens belongs to no chat, and has to find the change of any.
    const waitingHere = () => (branch?.branch ?? null) === null ? writes.journal.listUndecidedAcrossBranches() : session.undecided();
    return {
      binding,
      fetch: request => answer(request, authorize),
      request: call => requestWith(call, authorize),
      async readTogether(run) {
        const ids = new Set<string>();
        let reads = 0;
        const collect: Report = async ({ subresources }) => { live(); reads++; subresources?.forEach(id => ids.add(id)); };
        const report = ({ subresources = [], ...rest }: ObservationDescription): Promise<void> =>
          authorize({ ...rest, subresources: [...everyRead, ...ids, ...subresources] });
        const open = openReads();
        const request = (call: GateCall): Promise<GateReply> => open.track(() => requestWith(call, collect));
        let made: Awaited<ReturnType<typeof run>>;
        try {
          made = await run({ binding, request });
          await open.settle();
        } catch (error) {
          await open.settle();
          // The error can tell what the reads before it found, so it waits for the same permission.
          if (reads > 0) await report({ title: "What is live, for an answer that failed", description: "This only reads. Nothing was changed." });
          throw error;
        }
        await report(made.report);
        return made.answer;
      },
      async submit(prepare) {
        live();
        const connection = await connect();
        return writes.submit(session, connection, async () => {
          const made = await prepare(reader(connection, policy, sending, routes));
          live();
          return made as Submission<Record<string, unknown>> | undefined;
        });
      },
      pending: () => (live(), writes.customOf(session.pending())) as unknown as (JournalEntry<TaggedAction<M>> & { generation?: string; origin?: string; files?: readonly ActionFile[] })[],
      observe: description => authorize({ ...description, subresources: [...everyRead, ...description.subresources] }),
      async files(id) {
        live();
        // One being sent is no longer undecided, and an overlay still shows it.
      const files = [...waitingHere(), ...session.pending()].some(one => one.id === id) ? await writes.files(id) : [];
      live();
      return files;
      },
      async previewChange(anchor) {
        const found = await writes.find(anchor, waitingHere());
        if (!found) return { state: "settled" };
        const { action, generation } = found;
        const write = action.payload;
      const unavailable = (reason: string): ChangePreview => ({ state: "unavailable", reason });
      if (!own(policy.writes ?? {}, write.route)) return unavailable("This change is no longer offered, so approving it will not send it.");
        const rule = writes.ruleOf(write.route);
        const { compare, state, subresources = [], bind, unbound } = rule;
          if (!compare) return unavailable("This change has nothing to compare.");
        const title = writes.titleOf(write);
        let preview: ChangePreview;
        let compared: Compared;
        try {
          const connection = await connect();
          if (generation !== connection.generation || baseOf(connection, policy.baseUrl) !== write.base) {
            return unavailable(`The ${policy.provider} account was reconnected after this was asked for, so approving it will not send it.`);
          }
          const sent = await writes.stillSends(action, connection);
          if (!sent) {
            return unavailable("It can no longer be sent as it was asked for, so approving it will not send it.");
          }
          const absent = absentHeader(write.route, connection);
          if (absent) return unavailable(`The API requires a "${absent}" header, which the connection does not supply.`);
          const read = reader(connection, policy, sending, routes);
          await checkPins(policy, binding, read);
          await checkBounds({ bind, unbound }, routes.routes.find(({ route }) => route === write.route)!, policy,
            sent, read);
          // What a hook holds can move out while the change waits, and its values must not show then.
          if (refusalOf(await writes.ruleOf(write.route).check?.(lent(write.asked ?? write.input), read, binding)) !== undefined) {
            return unavailable("What is live now rules this change out.");
          }
          const stale = state !== undefined && canonical(await state(lent(write.input), stateReader(rule, read, binding), binding)) !== write.state;
          compared = await compare(lent(write.input), read.shown, binding, await writes.filesOf(write));
          // The hooks read a while after the first check, and what they read may have moved since.
          await checkPins(policy, binding, read);
          await checkBounds({ bind, unbound }, routes.routes.find(({ route }) => route === write.route)!, policy,
            sent, read);
          preview = {
            state: "waiting", title, stale,
            comparison: compared.comparison.map(({ label, before, after }) => ({ label, before: String(before), after: String(after) })),
            ...(compared.details !== undefined && { details: parse(toJson(compared.details)) }),
          };
        } catch {
          return unavailable("What is live now could not be read. Try again.");
        }
        try {
          await authorize({
            title: "What is live, beside a waiting change", description: `Shown in the preview of "${title}". Nothing was changed.`,
            subresources: [
              ...everyRead,
              ...subresources.flatMap(rule => subresourceIds(rule, writes.valuesOf(write))),
              ...(write.from ?? []), ...compared.subresources,
            ],
          });
        } catch {
          return unavailable("Not everyone in this workspace may see what is live, so it is not compared here.");
        }
        return preview;
      },
      [Symbol.dispose]() {
        disposed = true;
        queue[Symbol.dispose]();
      },
    };
  }

  return {
    open,
    applyActions: writes.applyActions, stageActions: writes.stageActions, revertAction: writes.revertAction, journal: writes.journal as never,
    rejectAction: writes.rejectAction, autoApprovableKinds: writes.autoApprovableKinds,
  };
}

/** The values that limit the binding. Throws when a name is missing or is not one of the policy's. */
function checkedBinding({ policy, binding }: Pick<HttpGateOptions, "policy" | "binding">): Record<string, string> {
  const names = bindingNames(policy);
  for (const { name, required } of names) {
    if (!Object.hasOwn(binding, name) || (required && !binding[name]) || binding[name] === "") {
      throw new Error(`The binding needs a value for "${name}"${required ? "" : ", or undefined where it does not limit it"}.`);
    }
  }
  const extra = Object.keys(binding).find(given => !names.some(({ name }) => name === given));
  if (extra !== undefined) throw new Error(`The policy has no "${extra}" for the binding to give.`);
  return Object.fromEntries(Object.entries(binding).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

const own = <T>(rules: Readonly<Record<string, T>>, name: string): T | undefined =>
  Object.hasOwn(rules, name) ? rules[name] : undefined;

/**
 * The reads a hook starts. What it answers can hold one that is still under way, whose IDs a report
 * would lack. One read can lead to another, but a loop nobody waits for must not hold up the answer.
 */
function openReads(): { track<T>(read: () => Promise<T>): Promise<T>; settle(): Promise<void> } {
  const open = new Set<Promise<unknown>>();
  let over = false;
  return {
    track(read) {
      if (over) return Promise.reject(new Refused("reads made together cannot go on once they are answered", REFUSED));
      const started = read();
      open.add(started);
      return started;
    },
    async settle() {
      for (let seen = -1, round = 0; seen !== open.size && round < MAX_ROUNDS; round++) {
        seen = open.size;
        await Promise.allSettled(open);
      }
      over = true;
      // One begun during the last round is under way too. No more can begin.
      await Promise.allSettled(open);
    },
  };
}

/** What the parts of a form hold, without what stands between them. */
const partBytes = ({ input: { body }, files }: Parsed): number =>
  Object.entries((body ?? {}) as Record<string, unknown>).reduce((size, [name, value]) =>
    size + new TextEncoder().encode(name + (typeof value === "string" ? value : JSON.stringify(value))).length, 0)
  + files.reduce((size, { bytes }) => size + bytes.length, 0);

/** Whether two paths name the same values for the parameters they share. */
const agrees = (a: Input["path"], b: Input["path"]): boolean =>
  Object.keys(a).every(name => !Object.hasOwn(b, name) || a[name] === b[name]);

const fillTitle = (title: string, { path }: Input): string =>
  title.replace(/\{(\w+)\}/g, (whole, name: string) => own(path, name) ?? whole);

/**
 * Whose data the words of a refusal are, or `undefined` where nothing says, which leaves the gate's
 * own message. For `true` that is an item the provider says is not there: naming it would shut out
 * everyone who cannot be shown to have access to it. A scope of its own is recorded for that too.
 */
function refusalIds(
  { providerErrors }: ReadRule<unknown, unknown>, values: Values, ofRequest: string[] | undefined, missing: boolean,
): string[] | undefined {
  if (providerErrors === "everyRead") return [];
  if (providerErrors === true) return missing && ofRequest?.length ? undefined : ofRequest;
  if (!providerErrors) return undefined;
  try {
    const ids = providerErrors.subresources.flatMap(one => typeof one === "function"
      ? [...one(lent(values.input) as never, values.binding)] : subresourceIds(one, values));
    return ids.length > 0 ? ids : undefined;
  } catch {
    // The status is still the answer. Whose words these are is not known, so they are not shown.
    return undefined;
  }
}

/** The IDs a read reports whatever it answers, or `undefined` when only its answer says. */
function requestIds(rules: ReadRule<unknown, unknown>["subresources"], values: Values): string[] | undefined {
  if (rules === "everyRead") return [];
  const known = rules.every(rule => typeof rule !== "function" && Object.values(rule).every(source => !source.startsWith("response:")));
  return known ? reportedIds(rules, values, undefined) : undefined;
}

function reportedIds(rules: ReadRule<unknown, unknown>["subresources"], values: Values, response: unknown): string[] {
  if (rules === "everyRead") return [];
  return rules.flatMap(rule => typeof rule === "function"
    ? [...rule(values.input as never, response as never, values.binding)] : subresourceIds(rule, { ...values, response }));
}

function toRequest(
  { route, path = {}, query = {}, body, files }: GateCall, { routes }: HttpGateOptions["routes"], base: string,
): Request {
  const [method] = route.split(" ");
  const compiled = routes.find(one => one.route === route);
  const url = new URL(base + fillPath(route, Object.fromEntries(Object.entries(path).map(([k, v]) => [k, String(v)]))));
  for (const [name, value] of Object.entries(query)) {
    // Left out by the caller. As text it would be the word.
    if (value === undefined) continue;
    const texts = [value].flat().map(one => {
      if (["string", "number", "boolean"].includes(typeof one)) return String(one);
      throw new NotSent(`"${name}" has to be text, a number or true or false`);
    });
    const comma = Array.isArray(value) && compiled?.query[name]?.array === "comma";
    if (comma && texts.some(text => text.includes(","))) throw new NotSent(`a value of "${name}" cannot contain ","`);
    for (const text of comma && texts.length > 0 ? [texts.join(",")] : texts) url.searchParams.append(name, text);
  }
  const form = compiled?.body?.form;
  if (form ? body === undefined && !files?.length : !files) {
    return new Request(url, {
      method, ...(body !== undefined && { body: toJson(body), headers: { "content-type": "application/json" } }),
    });
  }
  const data = new FormData();
  for (const [name, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
    if (value !== undefined) data.append(name, typeof value === "string" ? value : toJson(value));
  }
  for (const { field, name, type, bytes } of files ?? []) data.append(field, new File([bytes as BufferSource], name, { type }));
  return new Request(url, { method, body: data });
}

export { HIDDEN, pendingId };
export type { Binding, Source, Subresource };
