/** Queues each change for approval, and sends it once, unchanged, when someone approves it. */

import type { RpcStub } from "cloudflare:workers";
import type { ApplyActionsResult, ApprovalQueue, BranchView, GitCache } from "@gadgets/workshop-shared/gatekeeper";
import { ActionDescriptionBuilder, plainInline, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import { type ActionFile, ActionFileStore, type ActionFileReference, type ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import {
  ActionApplyError, type ActionContext, type ActionDefinition, type ActionFence, ActionJournal,
  ActionOutcomeUnknownError, type ActionPresentation, type ActionSession, type ActionSessionQueue,
  defineActions, type JournalEntry, type JournalRecord, type TaggedAction, visibleIn,
} from "@gadgets/gatekeeper-kit/actions";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { Retry, SendFailed, type GateAction, type GateHost, type RevertOutcome, type StoredFile, type Submission } from "./custom";
import type { GateCall, GateReply } from "./gate";
import { checkBounds, checkPins, OutOfBounds, reader, refusalOf, unheldName, stateReader } from "./bounds";
import type { AnyPolicy, Card, Comparison, Input, PendingWrite, Read, UploadedFile, WriteRule } from "./policy";
import { redact, spells } from "./redact";
import { canonical, isObject } from "./schema";
import { encodeBody, encodingOf, misnamed, withoutUnsent, type CompiledRoutes, type Limits, type Parsed, type Values } from "./routes";
import { type Answer, baseOf, type Connection, digestOf, type Fetch, isLimited, NotSent, type Outgoing, passedHeaders, type ProviderResponse, send, sha256, Unanswered } from "./send";

/** A change as it was checked, which is exactly what approving it sends. */
export type SavedWrite = {
  route: string;
  /** Its card's title, by which messages name it. A later release's card may not read this record. */
  title?: string;
  /** Path and query, as the gate built them. */
  target: string;
  /** Where it goes. A connection that has moved to another server does not carry it there. */
  base: string;
  /** What is sent, which every hook but `check` is given. */
  input: Input;
  /** What was asked for, where `prepare` made `input` from it. */
  asked?: Input;
  /** Whose data `prepare` read, since the request can hold some of it. */
  from?: readonly string[];
  /** The body that goes out, where it is not `input.body`: that one also has fields only `check` reads. */
  sent?: { body: unknown };
  files?: { field: string; name: string; type: string; file: ActionFileReference }[];
  queuedAt: string;
  /** What `state` found when this was asked for, as canonical JSON. */
  state?: string;
  /** The digest of the request it stands for: see `digestOf`. One without it was asked for by an earlier release, and is not sent. */
  sends?: string;
};
type Writes = Record<string, SavedWrite>;
type RouteAction = TaggedAction<Writes>;

/** Whether a record is a route's. Custom actions share the journal, and their payload can be anything. */
const isRoute = ({ action }: { action: { kind: string } }): boolean => action.kind.includes(" ");
type Journal = ActionJournal<TaggedAction<Writes>>;

/** The answer to a change: `repeated` when the same one was already waiting. */
export type QueuedWrite = { queued: true; actionId: number; repeated: boolean };

export type GateDeps = {
  /** Changes one route cannot express, by a name without a space. They wait in the same queue. */
  actions?: Readonly<Record<string, GateAction<never>>>;
  /** Whether a name in an action's `dependsOn` exists by now. Needed once one declares `dependsOn`. */
  isResolvedReference?(ref: string): boolean;
  policy: AnyPolicy;
  routes: CompiledRoutes;
  storage: ActionFileStorage;
  /** What the binding is limited to and reported as, by name. */
  binding: Readonly<Record<string, string>>;
  /** The account's current sign-in, read afresh. Throws only what a caller may be told. */
  connect: () => Promise<Connection>;
  fetch: Fetch;
  vendorId: string;
  /** Receives a fixed diagnostic identifying the failed step, never a raw cause, credentials or provider data. */
  onError?: (error: Error) => void;
  /**
   * The provider's own words for why it did not make a change, from an answer with `redact`'s fields
   * hidden, added to the gate's message. Whether the change happened or may be sent again is settled
   * without it. Everyone who can see the action reads it, so leave out what its card does not show.
   * Not asked about a change that needs no approval, whose failure the Workshop logs.
   */
  explain?: (response: ProviderResponse) => string | undefined;
  limits: Limits;
};


/** Stands for the ID of what a waiting change creates. Never one of the provider's. */
export const pendingId = (action: number): string => `waiting-for-approval-${action}`;
export const PENDING_ID = /^waiting-for-approval-\d+$/;

/** Per undone action: `true` once undone, `"started"` while an undo may have reached the provider. */
const REVERTED = "http-gate:reverted:";
const FILE_GRACE_MS = 60 * 60 * 1000;
/** Leaves room in the 1024 characters the kit keeps of a failure for what the gate says of it. */
const MAX_EXPLAINED = 400;
const DENY_FIRST = "Deny this request before approving newer ones.";


/** Whether another attempt could do any good, or the provider could already have acted. */
const isLost = (status: number): boolean => status === 408 || status >= 500 || (status >= 300 && status < 400);

export function createWrites(
  deps: GateDeps, parseCall: (call: GateCall, connection: Connection, limits?: Limits) => Promise<Parsed | { refuse: string }>,
) {
  const { policy, routes, storage, binding, connect, fetch, vendorId, limits } = deps;
  const journal: Journal = new ActionJournal(storage.kv, { namespace: "http-gate" });
  const maxActionBytes = limits.maxActionBytes ?? limits.maxBodyBytes;
  const store = new ActionFileStore(storage, {
    filePrefix: "http-gate-file:", allocationPrefix: "http-gate-file-allocation:",
    maxFileBytes: Math.max(limits.maxBodyBytes, maxActionBytes),
    maxTotalBytes: Math.max(10 * limits.maxBodyBytes, 2 * maxActionBytes),
  });
  const lane = new SerialTaskQueue();
  // The sign-in of the custom action being submitted. `lane` takes one at a time,
  // and its card has to be read as that account, not one connected just then.
  /** The body `encode` made for the change that is being queued, and the files it was given. */
  let encoding: { text: string; files: readonly UploadedFile[] } | undefined;
  let describing: { fence: ActionFence; files: readonly ActionFile[] } | undefined;
  const compiledFor = new Map(routes.routes.map(compiled => [compiled.route, compiled]));

  /** The files of changes that could still be sent, including one whose submission got no answer. */
  const needed = (): Set<string> => new Set(
    journal.listUnsettled().flatMap(one => (isRoute(one) ? one.action.payload.files : journal.get(one.id)?.files) ?? []).map(({ file }) => file.handle));
  /** Stores the files of a change while `submit` queues it, and keeps them only if it may be waiting. */
  async function storing<F extends { bytes: Uint8Array }, T>(
    files: readonly F[], submit: (stored: (Omit<F, "bytes"> & { file: ActionFileReference })[]) => Promise<T>,
  ): Promise<T> {
    const stored: (Omit<F, "bytes"> & { file: ActionFileReference })[] = [];
    try {
      store.pruneUnreferenced(needed(), Date.now() - FILE_GRACE_MS);
      for (const { bytes, ...file } of files) stored.push({ ...file, file: await store.capture(bytes) });
      return await submit(stored);
    } catch (error) {
      // Kept when the Workshop may still hold the action, which would then send without them.
      const kept = needed();
      for (const { file } of stored) if (!kept.has(file.handle)) store.delete(file);
      throw error;
    }
  }
  const stored = (files: readonly ActionFile[] = []): Promise<StoredFile[]> =>
    Promise.all(files.map(async ({ name, type, file }) => ({ name, type, digest: file.digest, bytes: await store.read(file) })));
  /** A route's files, as they were given. */
  const filesOf = async ({ files = [], input }: SavedWrite): Promise<(StoredFile & UploadedFile)[]> =>
    (await stored(files)).map((file, index) => ({ ...file, ...input.files[index]! }));
  const drop = ({ files }: { files?: readonly { file: ActionFileReference }[] }): void => {
    for (const { file } of files ?? []) {
      // Orphan pruning retries cleanup. A storage failure must never replay a provider effect.
      try { store.delete(file); } catch { /* best effort */ }
    }
  };

  const ruleOf = (route: string): WriteRule<unknown, unknown> => {
    const rule = Object.hasOwn(policy.writes ?? {}, route) ? policy.writes![route] : undefined;
    if (!rule || !compiledFor.has(route)) throw new ActionApplyError(`"${route}" is no longer offered. ${DENY_FIRST}`);
    return rule;
  };
  const needsNoOne = ({ autoApprovable }: WriteRule<unknown, unknown>, input: Input, state: unknown): boolean =>
    typeof autoApprovable === "function" ? autoApprovable(lent(input), state) : autoApprovable;
  const sentBody = ({ sent, input }: SavedWrite): unknown => sent ? sent.body : input.body;
  const valuesOf = (write: SavedWrite): Values => ({ input: write.input, binding });
  // A field that is only checked does not reach the provider, so it cannot say where the change goes.
  /** What goes out, which `encode` writes from the files, so no record holds it. */
  const sentValuesOf = (write: SavedWrite, out: Outgoing): Values =>
    ({ input: { ...write.input, body: ruleOf(write.route).encode ? parse(String(out.body)) : sentBody(write) }, binding });
  /** Whether nobody need approve it, as the hook says of what the provider will get. */
  const goesAlone = (rule: WriteRule<unknown, unknown>, write: SavedWrite, out: Outgoing, state: unknown): boolean =>
    needsNoOne(rule, rule.encode ? sentValuesOf(write, out).input : write.input, state);
  /** Not by its title, which a card can write from live data: the log gets why an automatic change failed. */
  const nameOf = (write: SavedWrite, id: number): string =>
    `Request ${id}, ${write.route} (${write.queuedAt.slice(0, 16).replace("T", " ")} UTC),`;
  const cardOf = (write: SavedWrite): Card => ruleOf(write.route).card(lent(write.input), {
    asked: lent(write.asked ?? write.input), state: write.state === undefined ? undefined : parse(write.state) as unknown,
  } as never);
  const titleOf = (write: SavedWrite): string => write.title ?? write.route;

  async function describe(write: SavedWrite): Promise<ActionPresentation> {
    const rule = ruleOf(write.route);
    const card = cardOf(write);
    const [method] = write.route.split(" ");
    const builder = new ActionDescriptionBuilder(plainInline(card.intro ?? `Approving this changes ${policy.provider}.`, 1000));
    for (const field of card.fields ?? []) {
      if ("items" in field) builder.list(field.label, field.items);
      else if ("text" in field) builder.inline(field.label, field.text);
      else builder.json(field.label, field.json);
    }
    builder.inline("Exact request, sent once", `${method} ${write.base}${write.target}`);
    const body = sentBody(write);
    if (encoding || body !== undefined) builder.json("Request body", encoding ? withoutContents(encoding.text, encoding.files) : body);
    for (const field of Object.keys(rule.unsent ?? {})) {
      const given = (write.input.body as Record<string, unknown> | undefined)?.[field];
      if (given !== undefined) builder.inline(`Checked, not sent: ${field}`, String(given));
    }
    for (const { field, name, type, file } of write.files ?? []) {
      const text = decode(await store.read(file));
      if (text === undefined) {
        builder.file(`File "${field}"`, { name, mediaType: type, size: file.size, sha256: file.digest, origin: "agent" });
      } else builder.verbatim(`File "${field}": ${name} (${type})`, text);
    }
    const title = sanitizeTitle(card.title);
    return {
      title, implementsRevert: false, ...builder.finish(),
      ...(rule.compare && { location: { anchor: await anchorOf(write), label: title } }),
    };
  }

  const outgoing = (
    { compiled, encoded }: Pick<Parsed, "compiled" | "encoded">, url: string, body: unknown,
    files: readonly (Pick<UploadedFile, "field" | "name" | "type" | "bytes">)[],
  ): Outgoing => ({
    method: compiled.route.split(" ")[0]!, url,
    ...(encoded === undefined ? encodeBody(compiled, body, files) : { body: encoded, contentType: encodingOf(compiled) }),
  });

  /** Checks a request that was checked before, and may have been changed since, as a caller's. */
  const reparse = (
    route: string, { path, query, body }: Pick<Input, "path" | "query" | "body">, files: readonly UploadedFile[],
    connection: Connection, within?: Limits,
  ): Promise<Parsed | { refuse: string }> => {
    const { fixedQuery = {} } = ruleOf(route);
    return parseCall({
      route, path, body, query: Object.fromEntries(Object.entries(query).filter(([name]) => !Object.hasOwn(fixedQuery, name))),
      ...(files.length > 0 && { files }),
    } as GateCall, connection, within);
  };

  /**
   * What the policy makes of the request now. A release can remove a parameter or fix one between
   * the asking and the approval, and the person approved this request.
   */
  async function rebuilt(
    write: SavedWrite, connection: Connection, files: Uint8Array[],
  ): Promise<Outgoing | undefined> {
    const { unsent = {} } = ruleOf(write.route);
    try {
      const now = await reparse(write.route, write.input, write.input.files.map((file, index) => ({ ...file, bytes: files[index]! })),
        // It was under the limit as it came. Written again, a form can be some bytes longer.
        connection, { ...limits, maxBodyBytes: Infinity });
      if ("refuse" in now || now.compiled.route !== write.route) return undefined;
      return outgoing(now, write.base + now.target, withoutUnsent(now.input.body, unsent, now.compiled), now.files);
    } catch { return undefined; }
  }

  /** What a saved change sends now, or why that is not what was approved. */
  async function approved(write: SavedWrite, connection: Connection, files: Uint8Array[]): Promise<Outgoing | string> {
    if (write.sends === undefined) return "it was asked for before this gatekeeper kept what it would send";
    // Nothing has resolved this one, and `prepare` could refuse it now.
    if (ruleOf(write.route).prepare && !write.asked) return "this gatekeeper's rules for it have changed since it was asked for";
    const out = await rebuilt(write, connection, files);
    if (!out) return "this gatekeeper's rules for it have changed since it was asked for";
    return await digestOf(out, connection) === write.sends ? out : "what it would send has changed since it was asked for";
  }

  /**
   * Sends one change, under the sign-in it was asked under. `write.base` is unset for a send that a
   * custom action makes: it was built from this same sign-in.
   */
  async function dispatch(
    name: string, write: SavedWrite, connection: Connection, generation: string | undefined,
    bytesOf: (index: number) => Promise<Uint8Array>, unasked = false, sending: Fetch = fetch, explains = !unasked,
    encoded?: string,
  ): Promise<{ status: number; data: unknown; response: ProviderResponse }> {
    const rule = ruleOf(write.route);
    const stop = (why: string): never => { throw new GateFailed("refused", `${name} was not sent: ${why}.`); };
    if (connection.generation !== generation || baseOf(connection, policy.baseUrl) !== write.base) {
      return stop(`the ${policy.provider} account was disconnected or reconnected after it was asked for`);
    }
    if (write.queuedAt && (write.files ?? []).length !== write.input.files.length) return stop("its files are gone");
    const files = await Promise.all(write.input.files.map((_, index) => bytesOf(index))).catch(() => {
      throw new GateFailed("not-sent", `${name} was not sent: a file of it could not be read. If this repeats, deny it and ask for it again.`);
    });
    // Written out before any hook runs: one that changes what it is handed must not change what is sent.
    // One a custom action makes was built from the policy just now, and nobody approved it alone.
    const out = write.queuedAt ? await approved(write, connection, files)
      : outgoing({ compiled: compiledFor.get(write.route)!, encoded }, write.base + write.target, sentBody(write),
        write.input.files.map((file, index) => ({ ...file, bytes: files[index]! })));
    if (typeof out === "string") return stop(out);
    let stopped: NotSent | undefined;
    const read = reader(connection, policy, (request, sender) => fetch(request, sender).catch((error: unknown) => {
      if (error instanceof NotSent) stopped = error;
      throw error;
    }), routes);
    const inScope = async (): Promise<void> => {
      await checkPins(policy, binding, read);
      await checkBounds(rule, compiledFor.get(write.route)!, policy, sentValuesOf(write, out), read);
    };
    const inBounds = async (): Promise<void> => {
      await inScope();
      const checked = rule.check?.(lent(write.asked ?? write.input), read, binding);
      // Its reason can quote what is live, and everyone who reads the log would see it here.
      if (refusalOf(await checked) !== undefined) stop("what is live now rules it out");
      // The item can have moved while the check asked. One that answers at once left it no time to.
      if (checked !== undefined) await inScope();
    };
    // What it was approved against can no longer be compared.
    if (write.state !== undefined && !rule.state) return stop("this gatekeeper's rules for it have changed since it was asked for");
    try {
      await inBounds();
      const state = write.queuedAt && rule.state ? await rule.state(lent(write.input), stateReader(rule, read, binding), binding) : undefined;
      if (write.queuedAt && rule.state && canonical(state) !== write.state) {
        return stop("what it was prepared against has changed since");
      }
      // It can have left the binding while `state` was read.
      if (rule.state) await inBounds();
      // The Workshop may be applying this without a person, on a verdict an earlier release gave.
      if (unasked && !goesAlone(rule, write, out, state)) return stop("this gatekeeper now wants a person to approve it");
    } catch (error) {
      if (error instanceof SendFailed) throw error;
      deps.onError?.(new Error("Approved request check failed."));
      if (error instanceof OutOfBounds) return stop("its item is gone, or is no longer in this connection");
      // The `fetch` the gate was given says why it asked nothing. Any other cause can quote what is
      // live, so it is not repeated here.
      if (stopped) throw new GateFailed("not-sent", `${name} was not sent: ${stopped.message}.`);
      throw new GateFailed("not-sent", `${name} was not sent: what is live could not be checked. Try again.`);
    }
    let answer: Answer | undefined;
    let lostBefore = false;
    let late = false;
    for (let attempts = rule.retryPolicy === "idempotent" ? 2 : 1; attempts > 0; attempts--) {
      answer = await send(out, connection, sending).catch((error: unknown) => {
        // The `fetch` it was given says that it never left, unlike any other failure.
        if (error instanceof NotSent && !lostBefore) throw new GateFailed("not-sent", `${name} was not sent: ${error.message}.`);
        late = error instanceof Unanswered;
        return undefined;
      });
      if (answer && !isLost(answer.status)) break;
      // One that is still on its way could land after the second, and after a later change too.
      if (attempts === 1 || late) break;
      lostBefore = true;
      // The first try took a while, and the item may have moved out of bounds. `state` is not asked
      // again, since that try may have changed it.
      if (!await inBounds().then(() => true, () => false)) break;
    }
    const { status, text } = answer ?? {};
    const failed = (outcome: SendFailed["outcome"], message: string): SendFailed => {
      const body = refusalBody(text, policy);
      const response = answer && { ...answered(answer), ...(body && { body }) };
      return new GateFailed(outcome, `${message}${response && explains ? explained(response, connection) : ""}`, status, response);
    };
    const unknown = (how: string): SendFailed => failed("unknown",
      `${name} may or may not have happened: ${policy.provider} ${how}. Check what is live, then deny this request.`);
    if (answer && status !== undefined && status >= 200 && status < 300) {
      const data = parse(text);
      const response = answered(answer);
      if (!rule.refusedBy) return { status, data, response };
      let refused: unknown;
      try {
        // Only where the API says a success can have no body. Any other lost its own.
      if (data === undefined && !((status === 204 || status === 205) && compiledFor.get(write.route)?.empty)) throw new Error("No JSON.");
        refused = rule.refusedBy(data as never);
      } catch {
        throw unknown("gave an answer that could not be read");
      }
      if (refused === undefined || refused === null) return { status, data, response };
      if (lostBefore) throw unknown("did not answer the first time, and refused the second");
      throw failed("refused", `${name} was refused by ${policy.provider}, so nothing changed.`);
    }
    if (!lostBefore && answer && isLimited(answer)) {
      throw failed("not-sent", `${name} was not done: ${policy.provider} is limiting requests. Try again later.`);
    }
    // After a lost first try, a refusal of the second can mean that the first one worked.
    if (status === undefined || isLost(status) || lostBefore) {
      throw unknown(status === undefined ? "did not answer" : `answered HTTP ${status}`);
    }
    if (status === 401) {
      throw failed("not-sent", `${name} was not done: ${policy.provider} did not accept the sign-in. Try again, or reconnect it.`);
    }
    // Without what it says: this stays on the action, for people no one checked can see the item.
    throw failed("refused", `${name} was refused by ${policy.provider}, so nothing changed: HTTP ${status}.`);
  }

  /**
   * What `explain` says of an answer. It is asked once the outcome is decided, and cannot change it. Not
   * for a change the Workshop may send on its own: it logs why that failed, and no log may hold an answer.
   */
  function explained(response: ProviderResponse, { secrets }: Connection): string {
    try {
      const words: unknown = deps.explain?.(lent(response));
      // A promise is too late to be used, and its failure is no one else's to handle.
      if (words instanceof Promise) words.catch(() => {});
      if (typeof words !== "string" || words.trim() === "" || spells(words, secrets)) return "";
      const said = sanitizeTitle(words.trim(), MAX_EXPLAINED);
      return ` ${policy.provider} said: ${said}${/[.!?]$/.test(said) ? "" : "."}`;
    } catch {
      // What it throws would replace the outcome, and one that is unknown could be sent again.
      try { deps.onError?.(new Error("Explaining a failed change failed.")); } catch { /* the outcome stands */ }
      return "";
    }
  }

  /** What the kit is told of a failure. `landed` is whether an earlier step of the same change may have happened. */
  function settled(error: unknown, landed: boolean, unasked = false): unknown {
    // The Workshop logs why a change that no one was asked about failed, and a hook's own words can
    // quote the provider. The gate's do not.
    if (unasked && !(error instanceof GateFailed)) error = withheld(error);
    // `Retry` says the whole of it can run again. `ActionApplyError` says nothing changed, which is
    // not so once an earlier step went through.
    if (error instanceof ActionOutcomeUnknownError || error instanceof Retry) return error;
    if (error instanceof ActionApplyError && !landed) return error;
    const message = error instanceof Error ? error.message : String(error);
    if (landed) return new ActionOutcomeUnknownError(`This change was only partly made, or may have been. ${message}`);
    if (!(error instanceof SendFailed) || error.outcome === "not-sent") return error;
    if (error.outcome === "unknown") return new ActionOutcomeUnknownError(message);
    return new ActionApplyError(`${message} ${DENY_FIRST}${error.status === undefined ? " If it is still wanted, ask for it again." : ""}`);
  }

  async function apply(write: SavedWrite, { id, fence }: ActionContext, unasked: boolean): Promise<void> {
    const name = nameOf(write, id);
    try {
      // One read of the credentials decides both who this is and what is sent, so a reconnect that
      // lands while this runs cannot put the change in another account.
      const connection = await connect().catch((error: Error) => { throw new GateFailed("not-sent", `${name} was not sent. ${error.message}`); });
      await dispatch(name, write, connection, fence?.generation, async index => store.read(write.files![index]!.file), unasked);
    } catch (error) {
      const reason = settled(error, false);
      // One that is unknown is never sent again either.
      if (reason instanceof ActionApplyError || reason instanceof ActionOutcomeUnknownError) drop(write);
      throw reason;
    }
    drop(write);
  }

  /** The gate as a custom action's handler sees it, for the account `fence` names. `run` is unset where nothing may be sent, `held` where no files are kept. */
  function hostFor(fence: ActionFence | undefined, run?: Run, held?: ActionContext["files"]): GateHost {
    const current = async (): Promise<Connection> => {
      const connection = await connect().catch((error: Error) => { throw new GateFailed("not-sent", `Not sent. ${error.message}`); });
      if (fence && !isSame(fence, connection)) {
        throw new GateFailed("refused", `Not sent: the ${policy.provider} account was disconnected or reconnected after this was asked for.`);
      }
      return connection;
    };
    const read: Read & { used?: boolean } = async path => reader(await current(), policy, fetch, routes)(path);
    let loaded: Promise<StoredFile[]> | undefined;
    const files = async (): Promise<StoredFile[]> => {
      if (!held || run?.ended) throw new Error("The files of a change can be read only while it is described or applied.");
      return loaded ??= stored(held).catch((error: Error) => { throw new GateFailed("not-sent", `Not sent. ${error.message}`); });
    };
    const change = async (call: GateCall): Promise<GateReply> => {
      if (!run || !fence || run.ended) throw new Error("A change can be sent only while it is applied or undone.");
      const connection = await current();
      const parsed = await parseCall(call, connection);
      if ("refuse" in parsed) throw new GateFailed("refused", `Not sent: ${parsed.refuse}.`);
      if (parsed.compiled.route !== call.route) throw new GateFailed("refused", `Not sent: ${misnamed(call.route, parsed.compiled.route)}.`);
      const { compiled: { route }, target, input, files } = parsed;
      const { unsent, prepare } = ruleOf(route);
      // This action was approved to send one request, and the route would make another one of it.
      if (prepare) throw new GateFailed("refused", `Not sent: "${route}" prepares its request, so only a session can ask for it.`);
      const write: SavedWrite = {
        route, target, base: baseOf(connection, policy.baseUrl), input, queuedAt: "",
        ...(unsent && { sent: { body: withoutUnsent(input.body, unsent, parsed.compiled) } }),
      };
      try {
        const reply = await dispatch(`"${route}"`, write, connection, fence.generation, async index => files[index]!.bytes,
          false, async (request, sender) => {
            // Nobody waits for this any more, and the change may be approved a second time.
            if (run.closed) throw new NotSent("its action is over");
            return fetch(request, sender);
          }, fence.autoApprovable === false, parsed.encoded);
        run.landed++;
        return { ...reply, headers: {} };
      } catch (error) {
        if (error instanceof SendFailed && error.outcome === "unknown") run.landed++;
        throw error;
      }
    };
    return {
      binding, read, files,
      request(call) {
        return run ? Sent.of(run, change(call)) : change(call);
      },
    };
  }

  /**
   * Runs a hook until every request it made has its answer. One of two sent
   * together can fail while the other lands, and only then is `landed` known. A
   * provider that never answers must not hold up every later approval, so after a
   * while the change counts as one that may have happened.
   */
  async function whole<T>(run: Run, hook: () => T | Promise<T>): Promise<T> {
    const settle = async (): Promise<PromiseSettledResult<unknown>[]> => {
      run.ended = true;
      const open = run.sent.filter(one => !one.done || !one.seen);
      if (open.length === 0) return [];
      let timer!: ReturnType<typeof setTimeout>;
      const late = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), LATE_MS); });
      const results = await Promise.race([Promise.allSettled(open), late]);
      clearTimeout(timer);
      if (results) return results.filter((_, i) => !open[i]!.caught);
      run.landed++;
      run.closed = true;
      return [{ status: "rejected", reason: new GateFailed("unknown", `${policy.provider} did not answer. Check what is live, then deny this request.`) }];
    };
    let result: T;
    try {
      result = await hook();
    } catch (error) {
      const known = run.landed;
      await settle();
      // It said that all of it can run again without having heard about this one.
      if (error instanceof Retry && run.landed > known) {
        throw new GateFailed("unknown", "A request that the change did not wait for may have happened. Check what is live, then deny this request.");
      }
      throw error;
    }
    // The hook never saw how these ended, so it cannot have allowed for a failure.
    const failed = (await settle()).find(one => one.status === "rejected");
    if (failed) throw failed.reason;
    return result;
  }
  const custom = deps.actions as Readonly<Record<string, GateAction<unknown>>> | undefined ?? {};
  for (const name of Object.keys(custom)) if (name.includes(" ")) throw new Error(`The action "${name}" has a space in its name, as only routes do.`);
  const customDefinitions = Object.fromEntries(Object.entries(custom).map(([name, { revert: _, identity: __, recover, reject, ...action }]) => [name, {
    ...action, claimBeforeApply: true,
      describe: payload => action.describe(payload, hostFor(describing?.fence, undefined, describing?.files)),
    apply: async (payload, _host, ctx) => {
      const run = newRun();
      try {
        // The Workshop may be applying this without a person, on the verdict it was submitted with.
        if (!action.autoApprovable && ctx.fence?.autoApprovable !== false) {
          throw new GateFailed("refused", "Not sent: this gatekeeper now wants a person to approve this.");
        }
        // The kit compares the sign-in alone, and a hook may send with its own `fetch`.
        const connection = await connect().catch((error: Error) => { throw new GateFailed("not-sent", `Not sent. ${error.message}`); });
        if (!ctx.fence || !isSame(ctx.fence, connection)) {
          throw new GateFailed("refused", `Not sent: the ${policy.provider} account was disconnected or reconnected after this was asked for.`);
        }
        const host = hostFor(ctx.fence, run, ctx.files ?? []);
        // Before the hook, which could send a first step and only then find a file altered.
        await host.files();
        const result = await whole(run, () => action.apply(payload, host, ctx));
        drop(ctx);
        return result;
      } catch (error) {
        const reason = settled(error, run.landed > 0, action.autoApprovable);
        // Only `recover` could have one of unknown outcome sent again, with its files.
        if (reason instanceof ActionApplyError || (!recover && reason instanceof ActionOutcomeUnknownError)) drop(ctx);
        throw reason;
      }
    },
    ...(recover && {
      recover: async (payload: unknown, _host: unknown, ctx: ActionContext) => {
        // Another server cannot say what became of it, however often it is asked.
        const found = ctx.fence && isSame(ctx.fence, await connect()) ? await recover(payload, hostFor(ctx.fence), ctx)
          : { outcome: "unknown" as const };
        // Any other answer is final, so the files are done with.
        if (found.outcome !== "not-applied") drop(ctx);
        return found;
      },
    }),
    reject: async (payload, _host, ctx) => {
      drop(ctx);
      // No one approved what it might send, and one cut short would run again.
      await reject?.(payload, hostFor(ctx.fence), ctx);
    },
  } satisfies ActionDefinition<unknown, GateDeps>]));

  // A route whose verdict depends on the request is two definitions under one tag, since the kit
  // takes one verdict for each. The names are stored with waiting changes, so they never change.
  const definitionName = (route: string, auto: boolean): string => (auto ? route : `${route} (ask)`);
  const definitions = Object.fromEntries(Object.entries(policy.writes ?? {}).flatMap(([route, rule]) =>
    [true, false].map(auto => [definitionName(route, auto), {
      kind: rule.kind,
      autoApprovable: auto && rule.autoApprovable !== false,
      // Only JSON can be changed, so a read of text goes on without what it was promised.
      delivery: !rule.awaitDecision && Object.keys(rule.overlay ?? {}).some(shown => !policy.reads[shown]?.text) ? "continue-with-simulation" : "await-decision",
      // Marked as sent before it is, so a crash in between reports it as unknown, never sends it twice.
      claimBeforeApply: true,
      describe,
      apply: (write, _host, context) => apply(write, context, auto),
      reject: async write => drop(write),
    } satisfies ActionDefinition<SavedWrite, GateDeps>])));
  const actions = defineActions<GateDeps, Writes>({ ...definitions, ...customDefinitions } as typeof definitions, {
    fence: "authority", vendorId,
    // Only what can be undone: kept for every kind, each route's body would stay forever.
    retainApplied: kind => custom[kind]?.revert !== undefined,
    ...(deps.isResolvedReference && { isResolvedReference: (_, ref) => deps.isResolvedReference!(ref) }),
    // The kit can refuse a change for good by itself, as after a reconnect, and no hook here hears of it.
    afterResolve: () => {
      for (const { record } of journal.listOutstanding()) {
        if (record.state === "failed") drop(isRoute(record) ? record.action.payload : record);
      }
    },
  }).bind(journal, deps);

  /** Whether approving a waiting change would still send what was approved. Reads its files. */
  async function stillSends({ kind, payload: write }: RouteAction, connection: Connection): Promise<Values | undefined> {
    try {
      const files = await Promise.all((write.files ?? []).map(({ file }) => store.read(file)));
      const out = files.length === write.input.files.length ? await approved(write, connection, files) : "";
      if (typeof out === "string") return undefined;
      const state = write.state === undefined ? undefined : parse(write.state);
      // Queued as needing no approval, it is refused once its rule wants one.
      if (kind === definitionName(write.route, true) && !goesAlone(ruleOf(write.route), write, out, state)) return undefined;
      return sentValuesOf(write, out);
    } catch { return undefined; }
  }

  const isSame = (fence: ActionFence, connection: Connection): boolean =>
    fence.generation === connection.generation && fence.origin === baseOf(connection, policy.baseUrl);
  const offered = new Set([
    ...Object.values(custom).filter(one => one.autoApprovable !== false).map(({ kind }) => kind.tag),
    ...Object.entries(policy.writes ?? {}).filter(([route, rule]) => rule.autoApprovable !== false &&
      compiledFor.has(route) && unheldName(rule, compiledFor.get(route)!, policy, binding) === undefined).map(([, { kind }]) => kind.tag),
  ]);

  /** What makes two requests the same one, beside when they were asked for. */
  const identity = (write: SavedWrite, digests = (write.files ?? []).map(({ file }) => file.digest)): string => {
    const { asked } = write;
    const { unsent } = ruleOf(write.route);
    const body = asked ? unsent ? withoutUnsent(asked.body, unsent, compiledFor.get(write.route)!) : asked.body : sentBody(write);
    return canonical([write.route, write.base, { ...(asked ?? write.input), body }, digests]);
  };
  /**
   * The same change, asked for before, that no one can say happened or not: sent without an answer, or
   * submitted without one. Asking again could do it twice. `state` is no part of this, since the
   * change may itself have altered it.
   */
  const refuseInDoubt = (view: BranchView, isSame: (record: Pick<JournalRecord<TaggedAction<Writes>>, "action" | "files">) => boolean): void => {
    const seen = (id: number, placed?: BranchView): boolean => visibleIn(view, { id, ...(placed && { view: placed }) });
    const lost = journal.listOutstanding().find(({ id, record }) =>
      // One still marked as sent was cut short, or is being sent now.
      (record.state === "claimed" || (record.state === "failed" && record.outcome === "unknown")) && seen(id, record.view) && isSame(record));
    const staged = lost ?? journal.listUnsettled().find(({ id }) => {
      const record = journal.get(id);
      return record?.state === "staged" && seen(id, record.view) && isSame(record);
    });
    if (!staged) return;
    throw new NotSent(`the same change was asked for before, as action ${staged.id}, and ${lost
      ? `may have happened. Check what is live. If it did not, ask the user to deny action ${staged.id}, then run this again`
      : "may be waiting for approval already. Ask the user to look"}`);
  };
  const pathOf = (write: SavedWrite): string => `${write.base}${write.target.split("?")[0]}`;

  /** A failure stops every newer change too, so it says which one to deny, also where the kit words it. */
  const named = (result: ApplyActionsResult): ApplyActionsResult => {
    const { failed } = result;
    const record = failed && journal.get(failed.action);
    if (!failed || !record || !isRoute(record)) return result;
    const name = nameOf(record.action.payload, failed.action);
    if (failed.message.includes(name)) return result;
    // The kit refused it before it reached a handler, and says only why.
    const said = record.undispatched ? `${name} was not sent` : name.replace(/,$/, "");
    return { ...result, failed: { ...failed, message: `${said}: ${failed.message}` } };
  };

  return {
    reparse,
    journal,
    session: (queue: ActionSessionQueue, branch?: BranchView) => actions.session(queue, branch),
    /** Queues a checked change, or finds the same one already waiting. */
    async queue(
      session: ActionSession<Writes>, { compiled, encoded, input, target, files }: Parsed, state: unknown, connection: Connection,
      prepared?: { asked: Input; from: readonly string[] },
    ): Promise<QueuedWrite> {
      const rule = ruleOf(compiled.route);
      const write: SavedWrite = {
        route: compiled.route, target, base: baseOf(connection, policy.baseUrl), input,
        queuedAt: new Date().toISOString(), ...prepared, ...(rule.unsent && { sent: { body: withoutUnsent(input.body, rule.unsent, compiled) } }), ...(rule.state && { state: canonical(state) }),
      };
      write.title = sanitizeTitle(cardOf(write).title);
      const out = outgoing({ compiled, encoded }, write.base + target, sentBody(write), files);
      write.sends = await digestOf(out, connection);
      const digests = await Promise.all(files.map(file => sha256(file.bytes)));
      // Comparing and submitting are one step: two scripts that ask at once would both see nothing
      // waiting, and approving both would do it twice.
      return lane.run(async () => {
        const asked = identity(write, digests);
        // Asked for by another name, `prepare` can still make the same request of it.
        refuseInDoubt(session.view, record => isRoute(record)
          && (record.action.payload.sends === write.sends || (record.action.payload.route === write.route && identity(record.action.payload) === asked)));
        const waiting = session.pending();
        const same = ({ action: { payload } }: (typeof waiting)[number]): boolean =>
          payload.state === write.state && payload.sends === write.sends;
        // Only the latest change of an item can be repeated: "A, B, A" ends in A. That holds for a
        // `POST` too, which updates as often as it creates, and a second card is one a person can deny.
        // A custom action between them may have changed it too, and only its author can tell.
        // An item is told by its path: nothing says that `/1/close` and `/1/open` are of one, or that
        // two lists of one parent are not.
        const latest = waiting.findLast(one => !isRoute(one) || pathOf(one.action.payload) === pathOf(write));
        const match = latest && isRoute(latest) && same(latest) ? latest : undefined;
        if (match) {
          if (journal.get(match.id)?.fence?.generation !== connection.generation) {
            throw new NotSent(`the same change is waiting as action ${match.id}, but the ${policy.provider} account was `
              + "reconnected since, so it can no longer be approved. Ask the user to deny it, then run this again");
          }
          // Such as one from before the rule had `prepare`: approving it would send nothing.
          if (!await stillSends(match.action, connection)) {
            throw new NotSent(`the same change is waiting as action ${match.id}, but this gatekeeper's rules for it have changed since, `
              + "so it can no longer be approved. Ask the user to deny it, then run this again");
          }
          return { queued: true, actionId: match.id, repeated: true };
        }
        return storing(files.map(({ field, name, type, bytes }) => ({ field, name, type, bytes })), async stored => {
          const auto = goesAlone(rule, write, out, state);
          encoding = encoded === undefined ? undefined : { text: encoded, files };
          try {
            const actionId = await session.submit(definitionName(compiled.route, auto),
              { ...write, ...(stored.length > 0 && { files: stored }) }, { fence: { generation: connection.generation } });
            return { queued: true, actionId, repeated: false };
          } finally { encoding = undefined; }
        });
      });
    },
    /** Applies approved changes under the current sign-in, which has to be the one they were asked under. */
    async applyActions(branch: BranchView, ids: number[], gitCache?: RpcStub<GitCache>): Promise<ApplyActionsResult> {
      const cache = gitCache && { gitCache };
      const connection = await connect().catch((error: Error) => error);
      if (!(connection instanceof Error)) return named(await actions.applyList(branch, ids, { generation: connection.generation, ...cache }));
      // Only what still waits was not sent. The journal knows what became of the rest, and an apply
      // the Workshop never heard of has to be acknowledged, connected or not.
      await actions.acknowledgeList(ids);
      const applied: number[] = [];
      for (const id of ids) {
        const record = journal.get(id);
        if (record?.state === "staged" || record?.state === "pending") {
          return named({ applied, failed: { action: id, message: `Not sent. ${connection.message}`, retryable: true } });
        }
        // Its own sign-in, so that an unfinished one is asked about again later rather than given up.
        const one = await actions.applyList(branch, [id], { generation: record?.fence?.generation ?? "", ...cache });
        applied.push(...one.applied);
        if (one.failed) return named({ ...one, applied });
      }
      return { applied };
    },
    stageActions: (branch: BranchView, ids: number[]) => actions.stageList(branch, ids),
    async rejectAction(id: number) {
      // The kit asks `reject` only of a change that was never sent. Of one cut short, the files go too.
      const record = journal.get(id);
      const rejection = await actions.rejectAction(id);
      if (record && !journal.get(id)) {
        drop(record);
        if (isRoute(record)) drop(record.action.payload);
      }
      return rejection;
    },
    /** Queues a custom action built under one sign-in, which is the one it can be applied under. */
    async submit(
      session: ActionSession<Writes>, connection: Connection, prepare: () => Promise<Submission<Record<string, unknown>> | undefined>,
    ): Promise<number | undefined> {
      const made = await prepare();
      if (!made) return undefined;
      const { kind } = made;
    // Its own copy, as of the files below: what is compared has to be what is queued.
    const payload = structuredClone(made.payload);
      const given = made.files ?? [];
      if (!Object.hasOwn(custom, kind)) throw new NotSent(`"${kind}" is not one of the gate's actions`);
      if (given.length > limits.maxFiles) throw new NotSent(`a change can hold at most ${limits.maxFiles} files`);
      if (given.reduce((size, { bytes }) => size + bytes.byteLength, 0) > maxActionBytes) {
        throw new NotSent(`the files of a change can hold at most ${maxActionBytes} bytes`);
      }
      // Its own copy: the caller's may change while this waits its turn, after it was compared. Not by
      // `slice()`, which for a Node `Buffer` is the same memory.
      const files = given.map(file => ({ ...file, bytes: Uint8Array.from(file.bytes) }));
      const fence = {
        generation: connection.generation, origin: baseOf(connection, policy.baseUrl),
        autoApprovable: custom[kind]!.autoApprovable,
      };
      if (!isSame(fence, await connect())) {
        throw new NotSent(`the ${policy.provider} account was reconnected while this was prepared. Ask for it again`);
      }
      const { identity: identify } = custom[kind]!;
      const digests = await Promise.all(files.map(async ({ name, type, bytes }) => [name, type, await sha256(bytes)]));
      // One at a time, or two scripts that ask at once would both find nothing in doubt.
      return lane.run(async () => {
        const asked = identify?.(payload);
        if (asked !== undefined) {
          const known = canonical([canonical(asked), digests]);
          refuseInDoubt(session.view, ({ action, files: held }) => {
            if (action.kind !== kind) return false;
            // One from an earlier release that it cannot read may be the same.
            try {
              // One without a list kept its files elsewhere, so only the payload can tell.
            if (!held) return canonical(identify!(action.payload)) === canonical(asked);
            return canonical([canonical(identify!(action.payload)), held.map(({ name, type, file }) => [name, type, file.digest])]) === known;
            } catch { return true; }
          });
        }
        return storing(files.map(({ name, type, bytes }) => ({ name, type, bytes })), async stored => {
          describing = { fence, files: stored };
          try {
            return await session.submit(kind, payload as SavedWrite, { fence, files: stored });
          } finally { describing = undefined; }
        });
      });
    },
    /**
     * Undoes an applied change, under the sign-in that made it. Remembered once done, so that asking
     * again after a lost answer does not undo something newer.
     */
    revertAction: (id: number): Promise<RevertOutcome> => actions.runExclusive(async () => {
      const key = `${REVERTED}${id}`;
      const undone = storage.kv.get<unknown>(key);
      if (undone === "started") {
        return { message: "An earlier undo was cut short, so it may have happened. Check what is live.", canRetry: false };
      }
      if (undone) return undefined;
      const record = journal.get(id);
      const revert = record?.state === "applied" ? custom[record.action.kind]?.revert : undefined;
      if (!record || !revert) return { message: "This change cannot be undone automatically.", canRetry: false };
      const run = newRun();
      let outcome: RevertOutcome;
      let known = 0;
      try {
        const connection = await connect();
        const { fence } = record;
        // The payload names what that account changed, which in another one can be something else.
        if (!fence || !isSame(fence, connection)) {
          return { message: `The ${policy.provider} account was reconnected after this was done, so it cannot be undone here.`, canRetry: false };
        }
        // Before the hook, as a claim is for an apply: cut short, it must not simply run again.
        storage.kv.put(key, "started");
        outcome = await whole(run, async () => {
          const said = await revert(record.action.payload, hostFor(fence, run), { id, fence });
          known = run.landed;
          return said;
        });
      } catch (error) {
        const unknown = !(error instanceof Retry) && (run.landed > 0 || error instanceof ActionOutcomeUnknownError
          || (error instanceof SendFailed && error.outcome === "unknown"));
        if (!unknown) storage.kv.delete(key);
        if (error instanceof NotSent) {
          return unknown ? { message: `This may have been undone in part: ${error.message}. Check what is live.`, canRetry: false }
            : { message: `Not undone: ${error.message}.`, canRetry: true };
        }
        if (error instanceof Retry) return { message: error.message, canRetry: true };
        if (!(error instanceof SendFailed)) throw error;
        return { message: error.message, canRetry: !unknown && error.outcome === "not-sent" };
      }
      if (outcome?.message === undefined) {
        storage.kv.put(key, true);
        journal.retire(id);
      } else if (outcome.canRetry && run.landed > known) {
        // It said that all of it can run again without having heard about this one.
        return { message: "This may have been undone in part. Check what is live.", canRetry: false };
      } else if (outcome.canRetry || !run.landed) storage.kv.delete(key);
      return outcome;
    }),
    filesOf,
    files: async (id: number): Promise<StoredFile[]> => {
      const record = journal.get(id);
      if (!record || record.state === "applied" || record.state === "failed") return [];
      return isRoute(record) ? filesOf(record.action.payload) : stored(record.files);
    },
    /** The custom ones of what a session has waiting. */
    customOf: <T extends { id: number; action: { kind: string } }>(entries: readonly T[]): (T & { generation?: string; origin?: string; files?: readonly ActionFile[] })[] =>
      entries.filter(one => !isRoute(one)).map(one => {
        const { fence: { generation, origin } = {}, files } = journal.get(one.id) ?? {};
        return { ...one, generation, origin, ...(files && { files }) };
      }),
    // A kind that this binding refuses in every case would be a setting that does nothing.
    autoApprovableKinds: () => actions.autoApprovableKinds().filter(({ tag }) => offered.has(tag)),
    ruleOf, valuesOf, titleOf,
    /** Whether a waiting change could still be sent under this sign-in. */
    isCurrent: (id: number, write: SavedWrite, connection: Connection): boolean =>
      write.sends !== undefined && journal.get(id)?.fence?.generation === connection.generation
        && write.base === baseOf(connection, policy.baseUrl),
    stillSends,
    /** Where a change that was waiting has got to. One that was sent, or is being sent, has `left`. */
    progress(id: number): "waiting" | "left" | "gone" {
      const state = journal.get(id)?.state;
      if (state === "staged" || state === "pending") return "waiting";
      return state === "claimed" || state === "applied" || journal.wasApplied(id) ? "left" : "gone";
    },
    /** Runs `hook` while no change is being sent. */
    alone: <T>(hook: () => Promise<T>): Promise<T> => actions.runExclusive(hook),
    /** The waiting change an approval card's anchor names. */
    async find(anchor: string, entries: readonly JournalEntry<TaggedAction<Writes>>[]): Promise<{ action: RouteAction; generation?: string } | undefined> {
      for (const { id, action } of entries.filter(isRoute)) {
        if (await anchorOf(action.payload) !== anchor) continue;
        return { action, generation: journal.get(id)?.fence?.generation };
      }
      return undefined;
    },
  };
}

/** Shows a change to an overlay: the ID that stands for what it creates, its request, and when. */
export const asPending = (id: number, { input, queuedAt }: SavedWrite): PendingWrite =>
  ({ id: pendingId(id), input, queuedAt });

/**
 * The Workshop's queue, closed to a session that has ended or whose turn the user stopped. Checking a
 * change takes reads, so either can happen between asking for it and submitting it.
 */
export function whileAsked(
  queue: ActionSessionQueue & Pick<RpcStub<ApprovalQueue>, "requireLive">, hasEnded: () => boolean,
): ActionSessionQueue {
  const refused = new Set<number>();
  return {
    submitAction: async (id: number, description: Parameters<ActionSessionQueue["submitAction"]>[1]) => {
      let live = true;
      try { await queue.requireLive(); } catch { live = false; }
      // Asked after the call above, during which the session can end.
      if (!live || hasEnded()) {
        refused.add(id);
        throw new NotSent(hasEnded() ? "this session has ended" : "the user stopped this turn, or it has ended");
      }
      await queue.submitAction(id, description);
    },
    // Answered here for one that was refused: the queue may be gone by now, and without an answer
    // the change and its files would be kept as if the Workshop might hold it.
    holdsAction: async (id: number) => !refused.has(id) && await queue.holdsAction(id),
  } as unknown as ActionSessionQueue;
}

/** A change's name in the preview its card opens. Everyone who reads the log sees it, so it is a hash. */
async function anchorOf({ route, target, input, queuedAt, files }: SavedWrite): Promise<string> {
  const digests = files?.map(({ name, file }) => [name, file.digest]);
  return `change-${await sha256(canonical([route, target, input, queuedAt, digests]))}`;
}

/**
 * What `encode` wrote, for a card that shows each file on its own: a text that is nothing but a file's
 * contents, as they are or in Base64, is given as that. Everything else is as it will be sent.
 */
function withoutContents(text: string, files: readonly UploadedFile[]): unknown {
  // A caller could write these words in a field, which would then seem to hold a file.
  const mark = "[contents of file ";
  const body: unknown = JSON.parse(text);
  if (text.includes(mark)) return body;
  // A file that is not text is shown by its size alone, so a short word that happens to be one in
  // Base64 stays as it is.
  const contents = new Map(files.filter(({ bytes }) => bytes.length > 0).flatMap(({ field, name, bytes }) =>
    (decode(bytes) === undefined && bytes.length < 200 ? [] : [decode(bytes), base64Of(bytes)]).map(held => [held, `${mark}${JSON.stringify(field)}: ${name}]`] as const)));
  const walk = (value: unknown): unknown =>
    typeof value === "string" ? contents.get(value) ?? value
      : Array.isArray(value) ? value.map(walk)
        : isObject(value) ? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, walk(inner)])) : value;
  return walk(body);
}

function base64Of(bytes: Uint8Array): string {
  let text = "";
  // A multiple of three, so that no padding falls inside.
  for (let at = 0; at < bytes.length; at += 24_576) text += btoa(String.fromCharCode(...bytes.subarray(at, at + 24_576)));
  return text;
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function parse(text: string | undefined): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a hook sent. `landed`: how much of it may have happened. `ended`: it can ask for no more.
 * `closed`: what it asked for and is not on its way is not sent either.
 */
type Run = { landed: number; ended: boolean; closed: boolean; readonly sent: Sent<unknown>[] };
const newRun = (): Run => ({ landed: 0, ended: false, closed: false, sent: [] });

/**
 * A request of a hook's, and every promise made from it. It knows whether anyone
 * waited for it: a hook that sends without `await` returns as if all went well,
 * and a failure it never saw must not be recorded as a change that was made.
 */
class Sent<T> extends Promise<T> {
  done = false;
  seen = false;
  /** Whether its failure went on to what `then`, `catch` or `finally` made, which is followed in its place. */
  caught = false;
  #run?: Run;

  static of<T>(run: Run, request: Promise<T>): Sent<T> {
    return new Sent<T>((resolve, reject) => { request.then(resolve, reject); }).#join(run);
  }

  #join(run: Run): this {
    this.#run = run;
    run.sent.push(this);
    const done = (): void => { this.done = true; };
    super.then(done, done);
    return this;
  }

  override finally(then?: (() => void) | null): Promise<T> {
    const next = super.finally(then);
    this.caught = true;
    return next;
  }

  // oxlint-disable-next-line unicorn/no-thenable -- it is a promise, and has to know who waits for it.
  override then<A = T, B = never>(
    fulfilled?: ((value: T) => A | PromiseLike<A>) | null, rejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    this.seen = true;
    // With both, it could be an `await`, whose failure went to code that nothing here can follow.
    if (!rejected || !fulfilled) this.caught = true;
    const next = super.then(fulfilled, rejected) as Sent<A | B>;
    return this.#run ? next.#join(this.#run) : next;
  }
}

/** How long to wait for an answer that a hook left behind. */
const LATE_MS = 30_000;

/** A hook's own copy of what was checked. One that changes it must not change what is sent, shown or saved. */
export const lent = (input: unknown): never => structuredClone(input) as never;

const answered = ({ status, headers }: Answer): ProviderResponse => ({ status, headers: passedHeaders(headers, ["content-type"]) });

/** The JSON of a refusal, with what the policy hides hidden. Anything else could hold it unseen. */
export function refusalBody(text: string | undefined, policy: AnyPolicy): Uint8Array | undefined {
  const body = parse(text);
  // One nested too deep to walk is left out: throwing would lose what the refusal says of the change.
  try {
    return body === undefined ? undefined : new TextEncoder().encode(JSON.stringify(redact(body, policy.redact ?? [])));
  } catch {
    return undefined;
  }
}

/** What the provider said when it refused, for a route that passes it on. Text that is not JSON is dropped. */
export function providerDetail(text: string | undefined, policy: AnyPolicy): string {
  const body = parse(text);
  try {
    return body === undefined ? "" : `: ${plainInline(JSON.stringify(redact(body, policy.redact ?? [])), 1000)}`;
  } catch {
    return "";
  }
}

export type { Comparison };

/** One that the gate worded itself, and so quotes nobody. A hook can throw `SendFailed` with any text. */
class GateFailed extends SendFailed {}

/** `error` as the same kind of failure, told by its class alone. */
function withheld(error: unknown): Error {
  const said = `Its own code stopped it (${error instanceof Error && /^\w{1,60}$/.test(error.name) ? error.name : "no Error"}).`;
  if (error instanceof SendFailed) return new SendFailed(error.outcome, said, error.status);
  const Kind = [Retry, ActionOutcomeUnknownError, ActionApplyError].find(one => error instanceof one) ?? Error;
  return new Kind(said);
}
