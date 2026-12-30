/** Queues each change for approval, and sends it once, unchanged, when someone approves it. */

import type { RpcStub } from "cloudflare:workers";
import type { ApplyActionsResult, ApprovalQueue, BranchView, GitCache } from "@gadgets/workshop-shared/gatekeeper";
import { ActionDescriptionBuilder, plainInline, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import { ActionFileStore, type ActionFileReference, type ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import {
  ActionApplyError, type ActionContext, type ActionDefinition, ActionJournal,
  ActionOutcomeUnknownError, type ActionPresentation, type ActionSession, type ActionSessionQueue,
  defineActions, type JournalEntry, type TaggedAction, visibleIn,
} from "@gadgets/gatekeeper-kit/actions";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { Retry, SendFailed, type GateAction, type GateHost, type RevertOutcome } from "./custom";
import type { GateCall } from "./gate";
import { checkBounds, checkPins, OutOfBounds, reader, refusalOf } from "./bounds";
import type { AnyPolicy, Comparison, Input, PendingWrite, Read, WriteRule } from "./policy";
import { redact } from "./redact";
import { canonical } from "./schema";
import { encodeBody, encodingOf, misnamed, withoutUnsent, type CompiledRoutes, type Limits, type Parsed, type Values } from "./routes";
import { type Answer, baseOf, type Connection, type Fetch, isLimited, NotSent, send } from "./send";

/** A change as it was checked, which is exactly what approving it sends. */
export type SavedWrite = {
  route: string;
  /** Path and query, as the gate built them. */
  target: string;
  /** Where it goes. A connection that has moved to another server does not carry it there. */
  base: string;
  /** What was asked, which every hook is given. */
  input: Input;
  /** The body that goes out, where it is not `input.body`: that one also has fields only `check` reads. */
  sent?: { body: unknown };
  files?: { field: string; name: string; type: string; file: ActionFileReference }[];
  queuedAt: string;
  /** What `state` found when this was asked for, as canonical JSON. */
  state?: string;
  /** The media type its body goes out as: a provider can read the same JSON differently under another. */
  encoding?: string;
};
type Writes = Record<string, SavedWrite>;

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
  limits: Limits;
};


/** Stands for the ID of what a waiting change creates. Never one of the provider's. */
export const pendingId = (action: number): string => `waiting-for-approval-${action}`;
export const PENDING_ID = /^waiting-for-approval-\d+$/;

/** Per undone action: `true` once undone, `"started"` while an undo may have reached the provider. */
const REVERTED = "http-gate:reverted:";
const FILE_GRACE_MS = 60 * 60 * 1000;
const DENY_FIRST = "Deny this request before approving newer ones.";


/** Whether another attempt could do any good, or the provider could already have acted. */
const isLost = (status: number): boolean => status === 408 || status >= 500 || (status >= 300 && status < 400);

export function createWrites(
  deps: GateDeps, parseCall: (call: GateCall, connection: Connection, limits?: Limits) => Promise<Parsed | { refuse: string }>,
) {
  const { policy, routes, storage, binding, connect, fetch, vendorId, limits } = deps;
  const journal: Journal = new ActionJournal(storage.kv, { namespace: "http-gate" });
  const store = new ActionFileStore(storage, {
    filePrefix: "http-gate-file:", allocationPrefix: "http-gate-file-allocation:",
    maxFileBytes: limits.maxBodyBytes, maxTotalBytes: 10 * limits.maxBodyBytes,
  });
  const lane = new SerialTaskQueue();
  const compiledFor = new Map(routes.routes.map(compiled => [compiled.route, compiled]));

  /** The files a change still needs, including one whose submission got no answer. */
  const needed = (): Set<string> => new Set(
    [...journal.listUnsettled(), ...journal.listOutstanding().map(({ record }) => record)]
      .filter(isRoute).flatMap(({ action }) => action.payload.files ?? []).map(({ file }) => file.handle));
  const release = (files: SavedWrite["files"]): void => {
    const kept = needed();
    for (const { file } of files ?? []) if (!kept.has(file.handle)) store.delete(file);
  };
  const drop = (write: SavedWrite): void => {
    for (const { file } of write.files ?? []) {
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
    typeof autoApprovable === "function" ? autoApprovable(input as never, state) : autoApprovable;
  const sentBody = ({ sent, input }: SavedWrite): unknown => sent ? sent.body : input.body;
  const valuesOf = (write: SavedWrite): Values => ({ input: write.input, binding });
  const nameOf = (write: SavedWrite, id: number): string =>
    `Request ${id}, "${titleOf(write)}" (${write.queuedAt.slice(0, 16).replace("T", " ")} UTC),`;
  const titleOf = (write: SavedWrite): string => sanitizeTitle(ruleOf(write.route).card(write.input as never).title);

  async function describe(write: SavedWrite): Promise<ActionPresentation> {
    const rule = ruleOf(write.route);
    const card = rule.card(write.input as never);
    const [method] = write.route.split(" ");
    const builder = new ActionDescriptionBuilder(plainInline(card.intro ?? `Approving this changes ${policy.provider}.`, 1000));
    for (const field of card.fields ?? []) {
      if ("items" in field) builder.list(field.label, field.items);
      else if ("text" in field) builder.inline(field.label, field.text);
      else builder.json(field.label, field.json);
    }
    builder.inline("Exact request, sent once", `${method} ${write.base}${write.target}`);
    const body = sentBody(write);
    if (body !== undefined) builder.json("Request body", body);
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

  /**
   * Whether the policy would still make exactly this request of what was asked. A release can remove
   * a parameter or fix one between the asking and the approval, and the person approved this text.
   */
  async function stillStands(write: SavedWrite, connection: Connection, files: Uint8Array[]): Promise<boolean> {
    const { fixedQuery = {}, unsent } = ruleOf(write.route);
    const { path, query, body } = write.input;
    try {
      const now = await parseCall({
        route: write.route, path, body,
        query: Object.fromEntries(Object.entries(query).filter(([name]) => !Object.hasOwn(fixedQuery, name))),
        ...(write.files && { files: write.files.map(({ field, name, type }, index) => ({ field, name, type, bytes: files[index]! })) }),
        // It was under the limit as it came. Written again, a form can be some bytes longer.
      }, connection, { ...limits, maxBodyBytes: Infinity });
      if ("refuse" in now || now.compiled.route !== write.route || now.target !== write.target
        || encodingOf(now.compiled) !== write.encoding) return false;
      return canonical(withoutUnsent(now.input.body, unsent ?? {}, now.compiled)) === canonical(sentBody(write));
    } catch {
      return false;
    }
  }

  /**
   * Sends one change, under the sign-in it was asked under. `write.base` is unset for a send that a
   * custom action makes: it was built from this same sign-in.
   */
  async function dispatch(
    name: string, write: SavedWrite, connection: Connection, generation: string | undefined,
    bytesOf: (index: number) => Promise<Uint8Array>, unasked = false,
  ): Promise<{ status: number; data: unknown }> {
    const rule = ruleOf(write.route);
    const stop = (why: string): never => { throw new SendFailed("refused", `${name} was not sent: ${why}.`); };
    if (connection.generation !== generation || baseOf(connection, policy.baseUrl) !== write.base) {
      return stop(`the ${policy.provider} account was disconnected or reconnected after it was asked for`);
    }
    const files = await Promise.all(write.input.files.map((_, index) => bytesOf(index)));
    // One a custom action makes was built from the policy just now.
    if (write.queuedAt && !await stillStands(write, connection, files)) {
      return stop("this gatekeeper's rules for it have changed since it was asked for");
    }
    // Written out before any hook runs: one that changes what it is handed must not change what is sent.
    const out = { method: write.route.split(" ")[0]!, url: write.base + write.target,
      ...encodeBody(compiledFor.get(write.route)!, sentBody(write), write.input.files.map((file, index) => ({ ...file, bytes: files[index]! }))),
    };
    const read = reader(connection, policy, fetch, routes);
    const inBounds = async (): Promise<void> => {
      await checkPins(policy, binding, read);
      await checkBounds(rule, compiledFor.get(write.route)!, policy, valuesOf(write), read);
      // Its reason can quote what is live, and everyone who reads the log would see it here.
      if (refusalOf(await rule.check?.(write.input as never, read, binding)) !== undefined) stop("what is live now rules it out");
    };
    // What it was approved against can no longer be compared.
    if (write.state !== undefined && !rule.state) return stop("this gatekeeper's rules for it have changed since it was asked for");
    try {
      await inBounds();
      const state = write.queuedAt && rule.state ? await rule.state(write.input as never, read, binding) : undefined;
      if (write.queuedAt && rule.state && canonical(state) !== write.state) {
        return stop("what it was prepared against has changed since");
      }
      // It can have left the binding while `state` was read.
      if (rule.state) await inBounds();
      // The Workshop may be applying this without a person, on a verdict an earlier release gave.
      if (unasked && !needsNoOne(rule, write.input, state)) return stop("this gatekeeper now wants a person to approve it");
    } catch (error) {
      if (error instanceof SendFailed) throw error;
      deps.onError?.(new Error("Approved request check failed."));
      if (error instanceof OutOfBounds) return stop("its item is gone, or is no longer in this connection");
      // Nothing was sent. The cause can quote what is live, so it is not repeated here.
      throw new SendFailed("not-sent", `${name} was not sent: what is live could not be checked. Try again.`);
    }
    let answer: Answer | undefined;
    let lostBefore = false;
    for (let attempts = rule.retryPolicy === "idempotent" ? 2 : 1; attempts > 0; attempts--) {
      answer = await send(out, connection, fetch).catch((error: unknown) => {
        // The `fetch` it was given says that it never left, unlike any other failure.
        if (error instanceof NotSent && !lostBefore) throw new SendFailed("not-sent", `${name} was not sent: ${error.message}.`);
        return undefined;
      });
      if (answer && !isLost(answer.status)) break;
      if (attempts === 1) break;
      lostBefore = true;
      // The first try took a while, and the item may have moved out of bounds. `state` is not asked
      // again, since that try may have changed it.
      if (!await inBounds().then(() => true, () => false)) break;
    }
    const { status, text } = answer ?? {};
    const unknown = (how: string): SendFailed => new SendFailed("unknown",
      `${name} may or may not have happened: ${policy.provider} ${how}. Check what is live, then deny this request.`, status);
    if (status !== undefined && status >= 200 && status < 300) {
      const data = parse(text);
      if (!rule.refusedBy) return { status, data };
      let refused: unknown;
      try {
        if (data === undefined) throw new Error("No JSON.");
        refused = rule.refusedBy(data as never);
      } catch {
        throw unknown("gave an answer that could not be read");
      }
      if (refused === undefined || refused === null) return { status, data };
      if (lostBefore) throw unknown("did not answer the first time, and refused the second");
      throw new SendFailed("refused", `${name} was refused by ${policy.provider}, so nothing changed.`, status);
    }
    if (!lostBefore && answer && isLimited(answer)) {
      throw new SendFailed("not-sent", `${name} was not done: ${policy.provider} is limiting requests. Try again later.`, status);
    }
    // After a lost first try, a refusal of the second can mean that the first one worked.
    if (status === undefined || isLost(status) || lostBefore) {
      throw unknown(status === undefined ? "did not answer" : `answered HTTP ${status}`);
    }
    if (status === 401) {
      throw new SendFailed("not-sent", `${name} was not done: ${policy.provider} did not accept the sign-in. Try again, or reconnect it.`, status);
    }
    // Without what it says: this stays on the action, for people no one checked can see the item.
    throw new SendFailed("refused", `${name} was refused by ${policy.provider}, so nothing changed: HTTP ${status}.`, status);
  }

  /** What the kit is told of a failure. `landed` is whether an earlier step of the same change may have happened. */
  function settled(error: unknown, landed: boolean): unknown {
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
      const connection = await connect().catch((error: Error) => { throw new SendFailed("not-sent", `${name} was not sent. ${error.message}`); });
      await dispatch(name, write, connection, fence?.generation, async index => store.read(write.files![index]!.file), unasked);
    } catch (error) {
      const reason = settled(error, false);
      if (reason instanceof ActionApplyError) drop(write);
      throw reason;
    }
    drop(write);
  }

  /** The gate as a custom action's handler sees it, under the sign-in of `generation`. `run` is unset where nothing may be sent. */
  function hostFor(generation: string | undefined, run?: { landed: boolean }): GateHost {
    const current = async (): Promise<Connection> => {
      const connection = await connect().catch((error: Error) => { throw new SendFailed("not-sent", `Not sent. ${error.message}`); });
      if (generation !== undefined && connection.generation !== generation) {
        throw new SendFailed("refused", `Not sent: the ${policy.provider} account was disconnected or reconnected after this was asked for.`);
      }
      return connection;
    };
    const read: Read & { used?: boolean } = async path => reader(await current(), policy, fetch, routes)(path);
    return {
      binding, read,
      async request(call) {
        if (!run || generation === undefined) throw new Error("A change can be sent only while it is applied, denied or undone.");
        const connection = await current();
        const parsed = await parseCall(call, connection);
        if ("refuse" in parsed) throw new SendFailed("refused", `Not sent: ${parsed.refuse}.`);
        if (parsed.compiled.route !== call.route) throw new SendFailed("refused", `Not sent: ${misnamed(call.route, parsed.compiled.route)}.`);
        const { compiled: { route }, target, input, files } = parsed;
        const { unsent } = ruleOf(route);
        const write: SavedWrite = {
          route, target, base: baseOf(connection, policy.baseUrl), input, queuedAt: "",
          ...(unsent && { sent: { body: withoutUnsent(input.body, unsent, parsed.compiled) } }),
        };
        try {
          const reply = await dispatch(`"${route}"`, write, connection, generation, async index => files[index]!.bytes);
          run.landed = true;
          return { ...reply, headers: {} };
        } catch (error) {
          if (error instanceof SendFailed && error.outcome === "unknown") run.landed = true;
          throw error;
        }
      },
    };
  }

  const custom = deps.actions as Readonly<Record<string, GateAction<unknown>>> | undefined ?? {};
  for (const name of Object.keys(custom)) if (name.includes(" ")) throw new Error(`The action "${name}" has a space in its name, as only routes do.`);
  const customDefinitions = Object.fromEntries(Object.entries(custom).map(([name, { revert: _, recover, reject, ...action }]) => [name, {
    ...action, claimBeforeApply: true,
    describe: payload => action.describe(payload, hostFor(undefined)),
    apply: async (payload, _host, ctx) => {
      const run = { landed: false };
      try {
        return await action.apply(payload, hostFor(ctx.fence?.generation, run), ctx);
      } catch (error) {
        throw settled(error, run.landed);
      }
    },
    ...(recover && {
      recover: (payload: unknown, _host: unknown, ctx: ActionContext) =>
        recover(payload, hostFor(ctx.fence?.generation), ctx),
    }),
    ...(reject && {
      reject: (payload: unknown, _host: unknown, ctx: ActionContext) =>
        reject(payload, hostFor(ctx.fence?.generation, { landed: false }), ctx),
    }),
  } satisfies ActionDefinition<unknown, GateDeps>]));

  // A route whose verdict depends on the request is two definitions under one tag, since the kit
  // takes one verdict for each. The names are stored with waiting changes, so they never change.
  const definitionName = (route: string, auto: boolean): string => (auto ? route : `${route} (ask)`);
  const definitions = Object.fromEntries(Object.entries(policy.writes ?? {}).flatMap(([route, rule]) =>
    [true, false].map(auto => [definitionName(route, auto), {
      kind: rule.kind,
      autoApprovable: auto && rule.autoApprovable !== false,
      delivery: rule.overlay && Object.keys(rule.overlay).length > 0 ? "continue-with-simulation" : "await-decision",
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
  }).bind(journal, deps);

  /** What makes two requests the same one, beside when they were asked for. */
  const identity = (write: SavedWrite, digests = (write.files ?? []).map(({ file }) => file.digest)): string =>
    canonical([write.route, write.base, write.target, { ...write.input, body: sentBody(write) }, digests]);
  /**
   * The same change, asked for before, that no one can say happened or not: sent without an answer, or
   * submitted without one. Asking again could do it twice. `state` is no part of this, since the
   * change may itself have altered it.
   */
  const inDoubt = (view: BranchView, asked: string): { id: number; sent: boolean } | undefined => {
    const seen = (id: number, placed?: BranchView): boolean => visibleIn(view, { id, ...(placed && { view: placed }) });
    const lost = journal.listOutstanding().find(({ id, record }) => isRoute(record)
      // One still marked as sent was cut short, or is being sent now.
      && (record.state === "claimed" || (record.state === "failed" && record.outcome === "unknown")) && seen(id, record.view) && identity(record.action.payload) === asked);
    if (lost) return { id: lost.id, sent: true };
    const staged = journal.listUnsettled().filter(isRoute).find(({ id, action }) => {
      const record = journal.get(id);
      return record?.state === "staged" && seen(id, record.view) && identity(action.payload) === asked;
    });
    return staged && { id: staged.id, sent: false };
  };
  const pathOf = (write: SavedWrite): string => `${write.base}${write.target.split("?")[0]}`;

  return {
    journal,
    session: (queue: ActionSessionQueue, branch?: BranchView) => actions.session(queue, branch),
    /** Queues a checked change, or finds the same one already waiting. */
    async queue(
      session: ActionSession<Writes>, { compiled, input, target, files }: Parsed, state: unknown, connection: Connection,
    ): Promise<QueuedWrite> {
      const rule = ruleOf(compiled.route);
      const write: SavedWrite = {
        route: compiled.route, target, base: baseOf(connection, policy.baseUrl), input,
        queuedAt: new Date().toISOString(), ...(rule.unsent && { sent: { body: withoutUnsent(input.body, rule.unsent, compiled) } }), ...(rule.state && { state: canonical(state) }),
        ...(compiled.body && { encoding: encodingOf(compiled) }),
      };
      const digests = await Promise.all(files.map(file => digest(file.bytes)));
      // Comparing and submitting are one step: two scripts that ask at once would both see nothing
      // waiting, and approving both would do it twice.
      return lane.run(async () => {
        const asked = identity(write, digests);
        const doubt = inDoubt(session.view, asked);
        if (doubt) {
          throw new NotSent(`the same change was asked for before, as action ${doubt.id}, and ${doubt.sent
            ? `may have happened. Check what is live. If it did not, ask the user to deny action ${doubt.id}, then run this again`
            : "may be waiting for approval already. Ask the user to look"}`);
        }
        const waiting = session.pending();
        const same = ({ action: { payload } }: (typeof waiting)[number]): boolean =>
          identity(payload) === asked && payload.state === write.state;
        // A second identical update still counts when another change to the same item came between.
        // A custom action between them may have changed it too, and only its author can tell.
        const latest = waiting.findLast(one => !isRoute(one) || pathOf(one.action.payload) === pathOf(write));
        const match = compiled.route.startsWith("POST ") ? waiting.filter(isRoute).find(same)
          : latest && isRoute(latest) && same(latest) ? latest : undefined;
        if (match) {
          if (journal.get(match.id)?.fence?.generation !== connection.generation) {
            throw new NotSent(`the same change is waiting as action ${match.id}, but the ${policy.provider} account was `
              + "reconnected since, so it can no longer be approved. Ask the user to deny it, then run this again");
          }
          return { queued: true, actionId: match.id, repeated: true };
        }
        const stored: NonNullable<SavedWrite["files"]> = [];
        try {
          store.pruneUnreferenced(needed(), Date.now() - FILE_GRACE_MS);
          for (const { field, name, type, bytes } of files) stored.push({ field, name, type, file: await store.capture(bytes) });
          const auto = needsNoOne(rule, input, state);
          const actionId = await session.submit(definitionName(compiled.route, auto),
            { ...write, ...(stored.length > 0 && { files: stored }) }, { fence: { generation: connection.generation } });
          return { queued: true, actionId, repeated: false };
        } catch (error) {
          // Kept when the Workshop may still hold the action, which would then send without them.
          release(stored);
          throw error;
        }
      });
    },
    /** Applies approved changes under the current sign-in, which has to be the one they were asked under. */
    async applyActions(branch: BranchView, ids: number[], gitCache?: RpcStub<GitCache>): Promise<ApplyActionsResult> {
      let generation: string;
      try {
        ({ generation } = await connect());
      } catch (error) {
        const message = `Not sent. ${(error as Error).message}`;
        return { applied: [], ...(ids[0] !== undefined && { failed: { action: ids[0], message, retryable: true } }) };
      }
      return actions.applyList(branch, ids, { generation, ...(gitCache && { gitCache }) });
    },
    stageActions: (branch: BranchView, ids: number[]) => actions.stageList(branch, ids),
    rejectAction: (id: number) => actions.rejectAction(id),
    /** Queues a custom action built under one sign-in, which is the one it can be applied under. */
    async submit(
      session: ActionSession<Writes>, connection: Connection, prepare: () => Promise<{ kind: string; payload: unknown } | undefined>,
    ): Promise<number | undefined> {
      const made = await prepare();
      if (!made) return undefined;
      if (!Object.hasOwn(custom, made.kind)) throw new NotSent(`"${made.kind}" is not one of the gate's actions`);
      if ((await connect()).generation !== connection.generation) {
        throw new NotSent(`the ${policy.provider} account was reconnected while this was prepared. Ask for it again`);
      }
      return session.submit(made.kind, made.payload as SavedWrite, { fence: { generation: connection.generation } });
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
      const run = { landed: false };
      let outcome: RevertOutcome;
      try {
        const { generation } = await connect();
        // The payload names what that account changed, which in another one can be something else.
        if (record.fence?.generation !== generation) {
          return { message: `The ${policy.provider} account was reconnected after this was done, so it cannot be undone here.`, canRetry: false };
        }
        // Before the hook, as a claim is for an apply: cut short, it must not simply run again.
        storage.kv.put(key, "started");
        outcome = await revert(record.action.payload, hostFor(generation, run), { id, fence: { generation } });
      } catch (error) {
        const unknown = !(error instanceof Retry) && (run.landed || error instanceof ActionOutcomeUnknownError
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
      } else if (outcome.canRetry || !run.landed) storage.kv.delete(key);
      return outcome;
    }),
    /** The custom ones of what a session has waiting. */
    customOf: <T extends { id: number; action: { kind: string } }>(entries: readonly T[]): (T & { generation?: string })[] =>
      entries.filter(one => !isRoute(one)).map(one => ({ ...one, generation: journal.get(one.id)?.fence?.generation })),
    autoApprovableKinds: () => actions.autoApprovableKinds(),
    ruleOf, valuesOf, titleOf,
    /** Whether a waiting change could still be sent under this sign-in. */
    isCurrent: (id: number, write: SavedWrite, connection: Connection): boolean =>
      journal.get(id)?.fence?.generation === connection.generation && write.base === baseOf(connection, policy.baseUrl),
    /** The waiting change an approval card's anchor names. */
    async find(anchor: string, entries: readonly JournalEntry<TaggedAction<Writes>>[]): Promise<{ write: SavedWrite; generation?: string } | undefined> {
      for (const { id, action } of entries.filter(isRoute)) {
        if (await anchorOf(action.payload) !== anchor) continue;
        return { write: action.payload, generation: journal.get(id)?.fence?.generation };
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
  return `change-${await digest(new TextEncoder().encode(canonical([route, target, input, queuedAt, digests])))}`;
}

async function digest(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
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

/** What the provider said when it refused, for a route that passes it on. Text that is not JSON is dropped. */
export function providerDetail(text: string | undefined, policy: AnyPolicy): string {
  const body = parse(text);
  return body === undefined ? "" : `: ${plainInline(JSON.stringify(redact(body, policy.redact ?? [])), 1000)}`;
}

export type { Comparison };
