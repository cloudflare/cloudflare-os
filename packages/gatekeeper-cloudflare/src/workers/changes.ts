// What becomes of a change a script asks for: checked, saved, shown to the user, and sent once if
// they approve it. The kit keeps the record. This decides whether what was approved still holds.

import { describe as describeIssue } from "@gadgets/forge-hono";
import {
  ActionDescriptionBuilder,
  sanitizeTitle,
} from "@gadgets/gatekeeper-kit/action-description";
import {
  ActionFileStore,
  type ActionFileReference,
  type ActionFileStorage,
} from "@gadgets/gatekeeper-kit/action-files";
import {
  ActionApplyError,
  ActionJournal,
  ActionOutcomeUnknownError,
  defineActions,
  visibleIn,
  type ActionContext,
  type ActionDefinition,
  type ActionPresentation,
  type ActionSession,
  type ActionSessionQueue,
  type JournalRecord,
  type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import type {
  ActionKind,
  ApplyActionsResult,
  ApprovalQueue,
  BranchView,
} from "@gadgets/workshop-shared/gatekeeper";
import type { RpcStub } from "cloudflare:workers";
import { obsContext } from "../observability.js";
import { VENDOR_ID } from "../vendor.js";
import { answerOf, errorsOf, NotSent, open, reader, type Answer } from "./api";
import { decode, displayable, type ChangePreview, type Comparison } from "./compare";
import { findWorker, Replaced, type Connection } from "./connection";
import { deployment, lookUp, Worker, type State } from "./deployments";
import type { FormFile, UploadedFile } from "./form";
import { HIDDEN } from "./hide";
import { API_BASE_PATH, API_ORIGIN, MAX_UPLOAD_BYTES } from "./policy";
import { canonical, parse, type Json } from "./json.ts";
import type { PinnedBinding } from "./resources";
import { fill, type Operation } from "./routes";
import { streamOf } from "./streams";
import { moduleOf, upload } from "./upload";

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare.workers",
  vendorId: VENDOR_ID,
});

export type CardField = { label: string } & (
  | { text: string }
  | { items: readonly string[] }
  | { json: unknown }
);

/** A file of an upload, without what is in it. */
export type FileName = { name: string; type: string };

/** What a request holds, without keeping it. */
async function measure(
  pieces: AsyncIterable<Uint8Array>,
): Promise<{ digest: string; size: number }> {
  const hash = new crypto.DigestStream("SHA-256");
  const writer = hash.getWriter();
  let size = 0;
  try {
    for await (const piece of pieces) {
      size += piece.byteLength;
      await writer.write(piece);
    }
  } finally {
    // An aborted one would reject a digest that nobody waits for.
    await writer.close();
  }
  return { digest: Buffer.from(await hash.digest).toString("hex"), size };
}

/** A kind of change scripts can ask for. All of it is code for one Worker, already found. */
export type ChangeKind = {
  kind: ActionKind;
  /** What an approved one is sent to. */
  sendsTo: Operation;
  title(worker: string, body: Json): string;
  /**
   * What to send for what was asked, and the live state that rests on, or why not to. Runs when it is
   * asked for and again when it is approved, and has to come to the same both times to be sent.
   */
  plan(
    worker: Worker,
    body: Json,
    files: readonly FileName[],
  ): Promise<{ body: Json; state: State } | { refuse: string }>;
  /** Whether `plan` reads the live code, which fewer people may see than the rest. */
  readsCode?: boolean;
  /**
   * What the user reads before approving. Kept for good, so of what is live it holds no code and no
   * values: only IDs, names, types and the settings that an upload changes.
   */
  card(body: Json, state: State): { intro: string; fields: readonly CardField[] };
  /** What it would change, for someone who opens its card. */
  compare?(
    worker: Worker,
    body: Json,
    files: readonly UploadedFile[],
  ): Promise<Comparison | { reason: string }>;
};

const KINDS = { deployment, upload } satisfies Record<string, ChangeKind>;
export type KindName = keyof typeof KINDS;

/** A change as a script asked for it. `files` are those of an upload. */
export type Ask = {
  kind: KindName;
  worker: string;
  body: Json;
  files: readonly FormFile[];
  /** The `User-Agent` of `cf`, if `cf` asked. */
  client?: string;
};

/** A change as it waits. */
type Saved = {
  worker: string;
  asked: Json;
  path: string;
  /** What approving it sends, as JSON, all but the files. */
  body: string;
  files: readonly (FileName & { stored: ActionFileReference })[];
  /** Of exactly what approving it sends. */
  digest: string;
  workerId: string;
  /** The live state it rests on, as JSON. */
  state: string;
  /** Alike for two asks that would do the same, whatever is live. */
  identity: string;
  title: string;
  anchor: string;
  queuedAt: string;
  /** See `Ask`. */
  client?: string;
};
type Changes = Record<KindName, Saved>;

/** Kept per Worker for every connection that can deploy to it, whoever signed in. */
export type DeploymentMarks = {
  /** Marks an attempt to deploy as started, or gives the time of one whose outcome is not known. */
  startDeployment(workerId: string, attempt: string): Promise<string | undefined>;
  /** Removes the mark of that attempt, once its outcome is known. */
  settleDeployment(workerId: string, attempt: string): Promise<void>;
};

/** The Worker was not found under its name, or is not the one connected. */
export class NoWorker extends NotSent {}

const DENY_FIRST = "Deny this request before asking for another change.";

/** How many of Cloudflare's error codes a refusal names. */
const MAX_ERROR_CODES = 5;
/** How long a stored file may go without a change that needs it, such as while one is queued. */
const BODY_GRACE_MS = 60 * 60 * 1000;

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Buffer.from(digest).toString("hex");
}

export const replaced = (worker: string) =>
  `The Worker "${worker}" is gone, or was replaced by another one with its name, so nothing about ` +
  "it was read or changed. If a connection covers only this Worker, ask the user to connect it again";

const unavailable = (reason: string): ChangePreview => ({ state: "unavailable", reason });

/** Names a request in an error. A chat can have asked for the same more than once, so it has a time. */
const nameOf = ({ title, queuedAt }: Saved, id: number) =>
  `Request ${id}, "${title}" (${minuteOf(queuedAt)}),`;
const minuteOf = (time: string) => `${time.slice(0, 16).replace("T", " ")} UTC`;

/** What stands in the way of a new change while `record` has no decision, and what to ask for. */
function undecided(
  { state, outcome, fence }: JournalRecord<TaggedAction<Changes>>,
  { generation }: Connection,
): string {
  if (state === "claimed" || outcome === "unknown")
    return "may have happened. Check what is live, ask the user to deny that action";
  if (state === "failed")
    return "was not done, and has to be denied first. Ask the user to do that";
  if (fence?.generation !== generation)
    return (
      "was asked for before the Cloudflare account was reconnected, so it can no longer be " +
      "approved. Ask the user to deny it"
    );
  return (
    "still waits for the user, and approving a newer change would send that one first. Ask the " +
    "user to approve or deny it"
  );
}

const valuesIn = (value: unknown): unknown[] =>
  typeof value === "object" && value !== null ? Object.values(value).flatMap(valuesIn) : [value];

/**
 * The Workshop's queue, closed to a script that has ended or whose turn the user stopped. Checking a
 * change takes reads, so either can happen between asking for it and submitting it.
 */
function whileAsked(queue: RpcStub<ApprovalQueue>, hasEnded: () => boolean): ActionSessionQueue {
  const refused = new Set<number>();
  return {
    submitAction: async (
      id: number,
      description: Parameters<ActionSessionQueue["submitAction"]>[1],
    ) => {
      let live = true;
      try {
        await queue.requireLive();
      } catch {
        live = false;
      }
      // Asked after the call above, during which the script can end.
      if (!live || hasEnded()) {
        refused.add(id);
        throw new NotSent(
          hasEnded() ? "this session has ended" : "the user stopped this turn, or it has ended",
        );
      }
      await queue.submitAction(id, description);
    },
    // Answered here for one that was refused: the queue may be gone by now, and without an answer
    // the change would be kept as if the Workshop might hold it.
    holdsAction: async (id: number) => !refused.has(id) && (await queue.holdsAction(id)),
  } as unknown as ActionSessionQueue;
}

async function locate(
  connection: Connection,
  binding: PinnedBinding,
  name: string,
): Promise<Worker> {
  const worker = await lookUp(connection, binding, name);
  if (worker) return worker;
  throw new NoWorker(binding.workerId === undefined ? "No Worker has that name" : replaced(name));
}

/** The changes of one connection. Create it once per Durable Object: two would queue the same one twice. */
export function createChanges({
  storage,
  binding,
  connect,
  startDeployment,
  settleDeployment,
}: DeploymentMarks & {
  storage: ActionFileStorage;
  binding: PinnedBinding;
  /** The account under its present sign-in. Throws `NotSent` when there is none that works. */
  connect(): Promise<Connection>;
}) {
  // Counts on from where the gate before this one stopped. Its cards are still open, and if
  // a new change had the number of one, approving the old card would send the new change.
  const journal = new ActionJournal<TaggedAction<Changes>>(storage.kv, {
    legacyKeys: { recordPrefix: "changes:action:", nextIdKey: "http-gate:nextActionId" },
  });
  const store = new ActionFileStore(storage, {
    filePrefix: "change-body:",
    allocationPrefix: "change-body-allocation:",
    maxFileBytes: MAX_UPLOAD_BYTES,
    maxTotalBytes: 10 * MAX_UPLOAD_BYTES,
  });
  /**
   * What approving it sends, a piece at a time. Throws before the last piece of a file that is not
   * as it was stored, so what was sent by then is not whole JSON.
   */
  async function* requestOf({
    body,
    files,
  }: Pick<Saved, "body" | "files">): AsyncGenerator<Uint8Array> {
    const text = new TextEncoder();
    if (files.length === 0) {
      yield text.encode(body);
      return;
    }
    yield text.encode(`${body.slice(0, -1)},"modules":[`);
    for (const [i, file] of files.entries()) {
      // Ends in the quotes that its content goes between.
      const module = JSON.stringify(moduleOf(file, ""));
      yield text.encode((i > 0 ? "," : "") + module.slice(0, -2));
      let rest: Uint8Array = new Uint8Array();
      for await (const chunk of await store.readStream(file.stored)) {
        // Base64 writes three bytes at a time, and pads what is left over only at the end.
        const bytes = Buffer.concat([rest, chunk]);
        const whole = bytes.length - (bytes.length % 3);
        yield text.encode(bytes.toString("base64", 0, whole));
        rest = bytes.subarray(whole);
      }
      yield text.encode(Buffer.from(rest).toString("base64") + module.slice(-2));
    }
    yield text.encode("]}");
  }
  const drop = ({ files }: Pick<Saved, "files">) => {
    // What is left over goes with the next upload. A failure here must not undo what was decided.
    try {
      for (const { stored } of files) store.delete(stored);
    } catch {
      /* as above */
    }
  };
  const needed = () =>
    new Set(
      [
        ...journal.listUnsettled(),
        ...journal.listOutstanding().map(({ record }) => record),
      ].flatMap(({ action }) => action.payload.files.map(({ stored }) => stored.handle)),
    );

  /** Finds the Worker and has the change planned for it, as things are now. */
  async function plan(
    connection: Connection,
    { kind, worker: name, body, files }: Omit<Ask, "files"> & { files: readonly FileName[] },
  ) {
    const { sendsTo, plan: planFor }: ChangeKind = KINDS[kind];
    const worker = await locate(connection, binding, name);
    const planned = await planFor(worker, body, files);
    // Last, and about the same name: it can pass to another Worker at any moment.
    if ((await locate(connection, binding, name)).id !== worker.id)
      throw new NoWorker(replaced(name));
    if ("refuse" in planned) return { worker, refuse: planned.refuse };
    const path = fill(sendsTo, {
      account_id: binding.accountId,
      script_name: name,
      worker_id: worker.id,
    });
    const [problem] = sendsTo.checkJson(
      files.length === 0
        ? planned.body
        : { ...planned.body, modules: files.map((file) => moduleOf(file, "")) },
    );
    if (problem)
      return {
        worker,
        refuse: `This request does not fit Cloudflare's API: ${describeIssue(problem)}`,
      };
    return {
      worker,
      path,
      body: JSON.stringify(planned.body),
      state: JSON.stringify(planned.state),
    };
  }

  async function describe(kind: KindName, saved: Saved): Promise<ActionPresentation> {
    const body = parse(saved.body) as Json;
    const { files } = saved;
    const { card, compare }: ChangeKind = KINDS[kind];
    const { intro, fields } = card(body, parse(saved.state) as State);
    const builder = new ActionDescriptionBuilder(intro);
    for (const field of fields) {
      if ("items" in field) builder.list(field.label, field.items);
      else if ("text" in field) builder.inline(field.label, field.text);
      else builder.json(field.label, field.json);
    }
    builder
      .inline("Exact request, sent once", `POST ${API_ORIGIN}${API_BASE_PATH}${saved.path}`)
      .json(
        "Request body",
        files.length === 0
          ? body
          : {
              ...body,
              modules: files.map((file) => moduleOf(file, `[contents of file ${file.name}]`)),
            },
      );
    for (const { name, type, stored } of files)
      // Keeps a byte order mark, which the builder then writes out. `acceptsForm` lets in only UTF-8.
      builder.verbatim(`File "${name}" (${type})`, decode(await store.read(stored))!);
    return {
      title: saved.title,
      implementsRevert: false,
      ...builder.finish(),
      ...(compare && { location: { anchor: saved.anchor, label: saved.title } }),
    };
  }

  async function apply(kind: KindName, saved: Saved, { id, fence }: ActionContext): Promise<void> {
    const name = nameOf(saved, id);
    const stopped = (why: string) =>
      new ActionApplyError(`${name} was not sent: ${why}. ${DENY_FIRST}`);
    let request: Awaited<ReturnType<typeof measure>>;
    try {
      request = await measure(requestOf(saved));
    } catch (cause) {
      throw new Error(
        `${name} was not sent: a file of it could not be read. If this repeats, deny it and ask for it again.`,
        { cause },
      );
    }
    let connection: Connection;
    try {
      connection = await connect();
      if (connection.generation !== fence?.generation) throw new Replaced();
      const ask = {
        kind,
        worker: saved.worker,
        body: saved.asked,
        files: saved.files,
      };
      const now = await plan(connection, ask);
      // Its reason can quote what is live, and everyone who reads the chat's log sees this.
      if (now.refuse !== undefined) throw stopped("what is live now rules it out");
      if (now.worker.id !== saved.workerId || now.state !== saved.state)
        throw stopped("what it was prepared against has changed since");
      if (
        now.path !== saved.path ||
        now.body !== saved.body ||
        request.digest !== saved.digest
      )
        throw stopped("what it would send has changed since it was asked for");
    } catch (error) {
      if (error instanceof ActionApplyError) throw error;
      if (error instanceof NoWorker)
        throw stopped("its Worker is gone, or is no longer the one this connection covers");
      throw new Error(
        `${name} was not sent: ${error instanceof NotSent ? `${error.message}.` : "what is live could not be checked. Try again."}`,
        { cause: error },
      );
    }
    let answer: Answer | undefined;
    try {
      // Of a fixed length, so that one cut short is not a whole request either.
      const body = streamOf(requestOf(saved)).pipeThrough(new FixedLengthStream(request.size));
      const response = await open(connection, "POST", saved.path, body, saved.client);
      if (response.ok) {
        // Its status says that Cloudflare did it, and nothing here uses the rest. Reading that could
        // fail, and a change that was made would then count as one with no known outcome.
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      answer = await answerOf(response, connection);
    } catch (error) {
      if (error instanceof NotSent)
        throw new Error(`${name} was not sent: ${error.message}.`, { cause: error });
      // Anything else may have reached Cloudflare.
    }
    const status = answer?.status;
    if (status === undefined || status < 400 || status === 408 || status >= 500) {
      const how = status === undefined ? "did not answer" : `answered HTTP ${status}`;
      throw new ActionOutcomeUnknownError(
        `${name} may or may not have happened: Cloudflare ${how}. Check what is live, then deny this request.${kind === "deployment" ? " Denying it does not stop it, so no other deployment to this Worker is sent from the Workshop." : ""}`,
      );
    }
    const errors = errorsOf(answer!);
    // Turned away before it was handled, so the user may approve it again.
    const isLimited =
      answer!.headers.has("retry-after") || errors.some(({ message }) => /rate limit/i.test(message));
    if (status === 429 || (status === 403 && isLimited))
      throw new Error(`${name} was not done: Cloudflare is limiting requests. Try again later.`);
    // Kept in the action log, which everyone in the workspace can read. Cloudflare's words
    // can quote the code or a value that was sent, so only its error codes are named.
    const codes = [...new Set(errors.map(({ code }) => code))].slice(0, MAX_ERROR_CODES);
    throw new ActionApplyError(
      `${name} was refused by Cloudflare, so nothing changed: HTTP ${status}${codes.length > 0 ? `, Cloudflare error ${codes.join(", ")}` : ""}. ${DENY_FIRST}`,
    );
  }

  /**
   * Runs `send` while its Worker is marked as being deployed to. The mark is there before `send` looks
   * at what is live, so a deployment that lands later cannot go unseen by it. One whose outcome is not
   * known leaves the mark: nothing Cloudflare lists says which request made a deployment, so neither
   * what is live now nor a denial shows that it will not land yet.
   */
  async function deploying(saved: Saved, id: number, send: () => Promise<void>): Promise<void> {
    // Names this attempt, not the change: connections number their changes alike, and those of one
    // workspace share an ID, so a name made of these could pass for that of another deployment.
    const attempt = crypto.randomUUID();
    const settle = () => settleDeployment(saved.workerId, attempt);
    let isKnown = true;
    try {
      const other = await startDeployment(saved.workerId, attempt);
      if (other !== undefined)
        throw new Error(
          `${nameOf(saved, id)} was not sent: a deployment to this Worker that started ${minuteOf(other)} has no known outcome. It may still take effect, and would replace this one.`,
        );
      await send();
    } catch (error) {
      isKnown = !(error instanceof ActionOutcomeUnknownError);
      throw error;
    } finally {
      // Tried twice, since a mark left by mistake holds back every later deployment for good. What
      // became of this one stands either way.
      if (isKnown)
        await settle()
          .catch(settle)
          .catch((error: unknown) =>
            logger.warn("failed to settle a deployment", {
              event: "deployment.settle.failed",
              error,
            }),
          );
    }
  }

  const define = (kind: KindName): ActionDefinition<Saved, unknown> => ({
    kind: KINDS[kind].kind,
    // Each picks code that runs with real bindings, so a person always decides.
    autoApprovable: false,
    // A list shows it waiting, but reads of what it causes, such as logs, cannot.
    delivery: "await-decision",
    // Marks it as started before it is sent, so that one cut short is never sent a second time.
    claimBeforeApply: true,
    describe: (saved) => describe(kind, saved),
    apply: async (saved, _, context) => {
      try {
        const send = () => apply(kind, saved, context);
        await (kind === "deployment" ? deploying(saved, context.id, send) : send());
      } catch (error) {
        // One that is unknown is never sent again either. Any other can still be approved.
        if (error instanceof ActionApplyError || error instanceof ActionOutcomeUnknownError)
          drop(saved);
        throw error;
      }
      drop(saved);
    },
    reject: async (saved) => drop(saved),
  });
  const actions = defineActions<unknown, Changes>(
    { deployment: define("deployment"), upload: define("upload") },
    { fence: "authority", vendorId: "cloudflare" },
  ).bind(journal, {});

  /** Comparing and submitting are one step: two scripts asking at once would both see nothing waiting. */
  const lane = new SerialTaskQueue();

  /**
   * The change a chat already waits on, whatever became of it, until the user approves or denies it.
   * There can only be one: the Workshop sends a chat's earlier changes along with the one a user
   * approves, so beside an upload that changes nothing for visitors, a second card could hide a
   * rollback.
   */
  const openIn = (view: BranchView) =>
    [...journal.listUnsettled(), ...journal.listOutstanding()]
      .map(({ id }) => ({ id, record: journal.get(id)! }))
      .find(({ id, record }) => visibleIn(view, { id, ...(record.view && { view: record.view }) }));

  /** What a script sees of the changes that wait, and how it asks for one. */
  async function session(
    queue: RpcStub<ApprovalQueue>,
    branch: BranchView | undefined,
    connection: Connection,
    hasEnded: () => boolean,
  ) {
    const own: ActionSession<Changes> = await actions.session(whileAsked(queue, hasEnded), branch);
    return {
      /**
       * Checks a change and queues it, or finds the same one waiting. `observe` records what was read
       * to check it, whatever comes of that: a refusal tells what is live too.
       */
      async ask(
        ask: Ask,
        observe: (workers: string[], source?: string) => Promise<void>,
      ): Promise<{ id: number; title: string; repeated: boolean }> {
        const { kind, worker: name, body, files, client } = ask;
        const { title: titleOf, readsCode }: ChangeKind = KINDS[kind];
        const values = valuesIn(body);
        if (values.includes(HIDDEN))
          throw new NotSent(
            `"${HIDDEN}" stands for a value that is not shown, so it cannot be sent`,
          );
        const planned = await plan(connection, ask).catch(async (error: unknown) => {
          await observe([]);
          throw error;
        });
        const { worker } = planned;
        await observe([worker.id], readsCode ? worker.id : undefined);
        if (planned.refuse !== undefined) throw new NotSent(planned.refuse);

        const title = sanitizeTitle(titleOf(name, body));
        const queuedAt = new Date().toISOString();
        return lane.run(async () => {
          store.pruneUnreferenced(needed(), Date.now() - BODY_GRACE_MS);
          const stored: Saved["files"][number][] = [];
          try {
            for (const { name, type, part } of files)
              stored.push({ name, type, stored: await store.captureStream(part.stream()) });
            const identity = await sha256(
              canonical([
                kind,
                worker.id,
                body,
                stored.map(({ name, type, stored: { digest } }) => [name, type, digest]),
              ]),
            );
            const earlier = openIn(own.view);
            if (earlier) {
              const { id, record } = earlier;
              const { payload } = record.action;
              const isRepeat =
                record.state === "pending" &&
                payload.identity === identity &&
                payload.state === planned.state &&
                record.fence?.generation === connection.generation;
              if (isRepeat) return { id, title, repeated: true };
              throw new NotSent(
                `action ${id}, "${payload.title}", ${undecided(record, connection)}, then run this again if it is still needed`,
              );
            }
            const sent = { body: planned.body, files: stored };
            const id = await own.submit(
              kind,
              {
                ...sent,
                worker: name,
                asked: body,
                path: planned.path,
                digest: (await measure(requestOf(sent))).digest,
                workerId: worker.id,
                state: planned.state,
                identity,
                title,
                // Random, since chats can ask for the same change at once, and each card opens its own.
                anchor: `change-${crypto.randomUUID()}`,
                queuedAt,
                ...(client !== undefined && { client }),
              },
              { fence: { generation: connection.generation } },
            );
            return { id, title, repeated: false };
          } finally {
            // Kept when the Workshop may still hold the change, which would then send without them.
            const kept = needed();
            drop({ files: stored.filter(({ stored: { handle } }) => !kept.has(handle)) });
          }
        });
      },

    };
  }

  /** The change behind a card while it waits, or else what became of it. */
  function waitingAt(anchor: string) {
    const over = (preview: ChangePreview) => ({ preview });
    // The page belongs to no chat, so this looks through the changes of all of them.
    const found = journal
      .listOutstanding()
      .find(({ record }) => record.action.payload.anchor === anchor);
    if (!found) return over({ state: "settled" });
    const { record } = found;
    const { compare }: ChangeKind = KINDS[record.action.kind];
    if (!compare) return over({ state: "settled" });
    // It is never sent again, and its files can be gone, so this shows only what became of it.
    if (record.state === "failed")
      return over({
        state: "failed",
        title: record.action.payload.title,
        reason: record.error,
        isUnknown: record.outcome === "unknown",
      });
    if (record.state === "claimed")
      return over(
        unavailable("It is being sent now, or was cut short while it was. Check what is live."),
      );
    return { record, compare };
  }

  /** Compares a waiting change with what is live, for someone who opened its card. */
  async function preview(
    anchor: string,
    observe: (workerId: string, title: string) => Promise<void>,
  ): Promise<ChangePreview> {
    const waiting = waitingAt(anchor);
    if ("preview" in waiting) return displayable(waiting.preview);
    const compared = await compareWithLive(waiting, observe);
    // It can be approved or denied while that runs, which can also be why it failed: the files
    // of a change that was decided are gone.
    const now = waitingAt(anchor);
    return displayable("preview" in now ? now.preview : compared);
  }

  async function compareWithLive(
    { record, compare }: Extract<ReturnType<typeof waitingAt>, { record: unknown }>,
    observe: (workerId: string, title: string) => Promise<void>,
  ): Promise<ChangePreview> {
    const saved = record.action.payload;
    let preview: ChangePreview;
    try {
      const connection = await connect();
      if (connection.generation !== record.fence?.generation) {
        return unavailable(
          "The Cloudflare account was reconnected after this was asked for, so approving it will not send it.",
        );
      }
      const now = await findWorker(connection, binding.accountId, saved.workerId);
      if (now?.id !== saved.workerId)
        return unavailable(
          "The Worker this was asked for is gone, so approving it will not send it.",
        );
      const worker = new Worker(reader(connection), binding.accountId, now.id, now.name);
      const files = saved.files.map(({ name, type, stored }): UploadedFile => ({
        name,
        type,
        open: () => store.readStream(stored),
      }));
      const details = await compare(worker, parse(saved.body) as Json, files);
      // What an upload changes rests on these two, so they say enough.
      const { deployment, live } = parse(saved.state) as State;
      const stale =
        now.name !== saved.worker ||
        canonical(await worker.state()) !== canonical({ deployment, live });
      preview =
        "reason" in details
          ? unavailable(details.reason)
          : { state: "waiting", title: saved.title, stale, ...details };
    } catch (error) {
      // The cause is not shown: it can quote the live code.
      return unavailable(
        error instanceof NotSent
          ? `${error.message}.`
          : "What is live now could not be read. Try again.",
      );
    }
    try {
      await observe(saved.workerId, saved.title);
    } catch {
      return unavailable(
        "Not everyone in this workspace may see what is live, so it is not compared here.",
      );
    }
    return preview;
  }

  /** Says which request failed, also where the kit words it. */
  function named(result: ApplyActionsResult): ApplyActionsResult {
    const { failed } = result;
    const record = failed && journal.get(failed.action);
    if (!record) return result;
    const name = nameOf(record.action.payload, failed!.action);
    if (failed!.message.includes(name)) return result;
    const said =
      record.state === "failed" && record.undispatched ? `${name} was not sent` : name.slice(0, -1);
    return { ...result, failed: { ...failed!, message: `${said}: ${failed!.message}` } };
  }

  /** Applies approved changes under the current sign-in, which has to be the one they were asked under. */
  async function applyActions(branch: BranchView, ids: number[]): Promise<ApplyActionsResult> {
    const signIn = await connect().catch(() => undefined);
    if (signIn)
      return named(await actions.applyList(branch, ids, { generation: signIn.generation }));
    // Without a sign-in `apply` stops each one that still waits, and says why. What became of the
    // rest is known, and has to be told even now.
    const applied: number[] = [];
    for (const id of ids) {
      const generation = journal.get(id)?.fence?.generation ?? "";
      const one = await actions.applyList(branch, [id], { generation });
      applied.push(...one.applied);
      if (one.failed) return named({ ...one, applied });
    }
    return { applied };
  }

  return {
    session,
    preview,
    applyActions,
    /** The Worker the first of these is for, and those that come before one for another Worker. */
    firstTurn(ids: number[]): { workerId: string | undefined; ids: number[] } {
      const workerOf = (id: number) => journal.get(id)?.action.payload.workerId;
      const workerId = ids.map(workerOf).find((found) => found !== undefined);
      const end = ids.findIndex((id) => (workerOf(id) ?? workerId) !== workerId);
      return { workerId, ids: end === -1 ? ids : ids.slice(0, end) };
    },
    stageActions: (branch: BranchView, ids: number[]) => actions.stageList(branch, ids),
    async rejectAction(id: number) {
      // The kit cleans up only after a change that was never sent. One cut short has a body too.
      const record = journal.get(id);
      const rejection = await actions.rejectAction(id);
      if (record) drop(record.action.payload);
      return rejection;
    },
    autoApprovableKinds: () => actions.autoApprovableKinds(),
    /** Runs `hook` while nothing is approved or denied. */
  };
}
