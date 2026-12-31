// The shell's only route to the network: the shared HTTP gate, spoken to as `cf` and `curl` speak to
// Cloudflare. The gate decides what may be read or changed, sends it, and hides credentials. What is
// here is what its policy cannot say: Cloudflare's way of answering, which Worker a name meant,
// what log searches leave out, and changes that wait for approval.

import { isDeepStrictEqual } from "node:util";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import {
  createHttpGate,
  NotSent,
  Refused,
  type Connection as GateConnection,
  type GateCaller,
  type GateSession,
} from "@gadgets/gatekeeper-http";
import type { ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import { readBytesCapped } from "@gadgets/gatekeeper-kit/response-body";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import type { ApplyActionsResult, ApprovalQueue, BranchView } from "@gadgets/workshop-shared/gatekeeper";
import type { RpcStub } from "cloudflare:workers";
import { errorsOf } from "./answers";
import type { Json, ReadCloudflare } from "./change";
import {
  changeActions,
  changeFiles,
  CHANGES,
  identityOf,
  nameReconnected,
  resultsOf,
  type Changes,
  type SavedChange,
  type SavedFile,
  type SavedWrite,
  type WorkersHttpGate,
} from "./changes";
import { Lapsed, Replaced, type FetchAs, type SignIn } from "./connection";
import { liveState } from "./deployments";
import { readForm, type UploadedFile } from "./form";
import { matchRoute, type Call } from "./paths";
import {
  API_BASE_PATH,
  API_ORIGIN,
  CONTENT,
  CREATE_DEPLOYMENT,
  CREATE_VERSION,
  MAX_UPLOAD_BYTES,
  ONLY_AS_ACTION,
  policy,
  TELEMETRY_KEYS,
  TELEMETRY_QUERY,
  TELEMETRY_VALUES,
  WORKER,
  workerPolicy,
} from "./policy";
import { previewChange, type ChangePreview } from "./preview";
import { disclosed, type PinnedBinding } from "./resources";
import { routes } from "./routes/routes";
import { scope, within } from "./scope";
import { inspectQuery, prepareNames, prepareQuery } from "./telemetry";
import { addWaiting, findWaiting, readWaiting } from "./waiting";

export type WorkersGateOptions = {
  storage: ActionFileStorage;
  binding: PinnedBinding;
  /** The account's sign-in, or null when it is disconnected. */
  connect(): Promise<SignIn | null>;
  /** Sends a request if `generation` is still the account's sign-in. */
  fetchAs(generation: string, request: Request): ReturnType<FetchAs>;
  /** Whether the account is still connected, even if its sign-in no longer works. */
  isConnected(): Promise<boolean>;
  /** Whether the account is still connected with this sign-in, even if its token no longer works. */
  isSignIn(generation: string): Promise<boolean>;
  /** Runs one batch of approved changes at a time for the whole account. */
  inTurn(run: () => Promise<void>): Promise<void>;
};

/** Cloudflare allows a user 1200 requests in 5 minutes, across everything they have open. */
export const MAX_REQUESTS = 300;


/** An upload's files are sent as base64, which is a third longer. */
const MAX_SENT_BYTES = 8 * 1024 * 1024;

/** Says which sign-in a request is for, from the gate to `fetchAs`. Never sent. */
const SIGN_IN = "x-gadgets-sign-in";

const ERROR_HEADERS = ["retry-after", "ratelimit", "ratelimit-policy"];

/**
 * Not 403, for which `cf` suggests checking the token's permissions. It has to be a 4xx that no
 * client retries: `cf` repeats 429, and `curl --retry` 408, 429 and most 5xx.
 */
const REFUSED = 422;

/** Answers in Cloudflare's own envelope, so `cf` prints the message as an API error. */
const notDone = (status: number, message: string, errors = [{ code: status, message }]) =>
  Response.json({ success: false, errors, messages: [], result: null }, { status });

const refused = (why: string) => notDone(REFUSED, `Not sent: ${why}`);

const replaced = (worker: string) =>
  `The Worker "${worker}" is gone, or was replaced by another one with its name, so nothing about ` +
  "it was read or changed. If a connection covers only this Worker, ask the user to connect it again.";

type References = Partial<Record<"workers" | "durable_objects" | "dispatch_namespace_outbounds", Json[]>>;

/** The other Workers that a Worker's `references` name. */
const usedBy = ({ workers = [], durable_objects = [], dispatch_namespace_outbounds = [] }: References) =>
  [...workers.map(({ id }) => id), ...[...durable_objects, ...dispatch_namespace_outbounds].map(({ worker_id }) => worker_id)];

/**
 * Takes out what names other Workers and cannot be shown, and lists the ones that are left. A
 * one-Worker connection covers no others. `exports_reconciliation` gives those that use, gave or
 * were given Durable Objects by name only, and a collaborator's access is checked by permanent ID.
 */
function otherWorkers(data: unknown, oneWorker: boolean): string[] {
  const { result } = (data ?? {}) as { result?: Json | Json[] };
  const named: unknown[] = [];
  for (const item of [result].flat()) {
    if (!item) continue;
    delete item.exports_reconciliation;
    if (oneWorker) delete item.references;
    else named.push(...usedBy((item.references ?? {}) as References));
  }
  if (!named.every((id) => typeof id === "string")) throw new Error("A Worker has no ID.");
  return named as string[];
}

/** What to answer for an error that says why nothing was sent, or undefined for any other. */
function explained(error: unknown): Response | undefined {
  if (error instanceof Refused) return notDone(error.status, error.message);
  if (error instanceof RangeError) return refused(TOO_DEEP);
  // Something it asked for is not there, which callers put in their own words.
  if (!(error instanceof Error) || error.name === "NoSuchItem") return undefined;
  if (error instanceof NotSent) return refused(`${error.message}.`);
  // The gate's own `request()` passes on why it has no sign-in as a plain error, in these words.
  return error.message.startsWith("Not sent: ") ? notDone(REFUSED, error.message) : undefined;
}

/** Checking walks the body, and one nested deeply enough overflows the stack. */
const TOO_DEEP = "the body is nested too deeply to check.";

/** Reads that show code always, or only when asked for it. */
const showsCode = ({ route }: Call, query: URLSearchParams) =>
  route === CONTENT ||
  route === "GET /accounts/{account_id}/workers/scripts/{script_name}" ||
  route === "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}" ||
  // Without its code, the latest version holds what the list of versions does, which people who
  // cannot see the code may read. Cloudflare still turns them away from a version by its ID.
  route === "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}" ||
  query.has("include");

export type WorkersSession = {
  /** Asks for no change once `deadline` has passed, in milliseconds since 1970. */
  fetch: (request: Request, deadline?: number) => Promise<Response>;
} & Disposable;

export type WorkersGate = ReturnType<typeof createWorkersGate>;

/** The gate of one connection. Create it once per Durable Object: two would each queue the same change. */
export function createWorkersGate(options: WorkersGateOptions) {
  const { storage, binding, connect, fetchAs } = options;
  const { accountId, worker, workerId } = binding;

  async function send(request: Request): Promise<Response> {
    const { budget, applying } = scope();
    if (budget) {
      if (budget.left === 0) {
        throw new NotSent(`this script used up its ${MAX_REQUESTS} requests to Cloudflare`);
      }
      budget.left -= 1;
    }
    const generation = request.headers.get(SIGN_IN)!;
    request.headers.delete(SIGN_IN);
    const response = await fetchAs(generation, request);
    if (typeof response === "string") {
      const stopped = response === "lapsed" ? new Lapsed() : new Replaced();
      if (applying) applying.stopped = stopped;
      throw stopped;
    }
    return response;
  }

  const files = changeFiles(storage, () => http.journal);
  const http: WorkersHttpGate = createHttpGate<Changes>({
    policy: worker === undefined ? policy : workerPolicy,
    routes,
    storage,
    vendorId: "cloudflare",
    binding: { account_id: accountId, script_name: worker, worker_id: workerId },
    connect: async (): Promise<GateConnection> => {
      const signIn = await connect();
      if (!signIn) {
        if (await options.isConnected()) throw new Lapsed();
        // Disconnected is not lapsed: no one can sign in to it again. The gate ends a session, and
        // closes a change for good, only when it is given another sign-in than theirs.
        return { generation: "disconnected", headers: {}, secrets: [] };
      }
      const { token, generation } = signIn;
      return { generation, headers: { authorization: `Bearer ${token}`, [SIGN_IN]: generation }, secrets: [token] };
    },
    fetch: send,
    limits: { maxBodyBytes: MAX_SENT_BYTES },
    actions: changeActions(files, options.isSignIn),
  });

  /** Asks the gate, and also gives what Cloudflare answered, if it was asked. */
  async function ask(gate: GateCaller, call: Call, query: URLSearchParams, body?: Json) {
    const given = Object.fromEntries([...new Set(query.keys())].map((name) => [name, query.getAll(name)]));
    try {
      const reply = await gate.request({ ...call, query: given, ...(body && { body }) });
      return { reply, answer: reply.response };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return { error, answer: error.response };
    }
  }

  /** Reads for this gatekeeper's own use. The gate still checks and collects each one. */
  const readVia = (gate: GateCaller): ReadCloudflare => async (pathname) => {
    const url = new URL(pathname, API_ORIGIN);
    const { reply } = await ask(gate, matchRoute("GET", url)!, url.searchParams);
    if (!reply) throw new Error("Cloudflare did not answer a check.");
    return (reply.data as { result?: unknown } | undefined)?.result;
  };

  /** Why a request may not reach a one-Worker connection, in words that say what to do. */
  function outsideBinding({ route, path }: Call): string | undefined {
    if (path.account_id !== accountId) return "That account is not the one connected here.";
    if (worker === undefined) return undefined;
    const named = path.script_name ?? path.worker_id;
    if (named === undefined) {
      // A search is limited to the Worker in telemetry.ts.
      return route === TELEMETRY_QUERY
        ? undefined
        : `This connection covers only the Worker "${worker}", and this request reads the whole ` +
            "account. To run it, ask the user for a connection to the whole account.";
    }
    return named === worker
      ? undefined
      : `This connection covers only the Worker "${worker}". Use that name.`;
  }

  async function open(
    queue: RpcStub<ApprovalQueue>,
    { branch, canAsk }: { branch?: BranchView; canAsk: boolean },
  ): Promise<WorkersSession> {
    let signIn: SignIn | null;
    try {
      signIn = await connect();
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }
    if (!signIn) {
      queue[Symbol.dispose]();
      throw new Error(`${new Lapsed().message}.`);
    }
    const { generation } = signIn;
    const budget = { left: MAX_REQUESTS };
    const ended = new AbortController();
    return {
      fetch: async (request, deadline) => {
        const signal = AbortSignal.any([request.signal, ended.signal]);
        // One for each request: each command has its own deadline, and only a new session asks the
        // Workshop about a change it never confirmed.
        using session = await http.open(queue.dup(), branch, { deadline, signal, generation });
        return await within({ budget }, () => respondTo(session, { canAsk, generation }, request));
      },
      [Symbol.dispose]() {
        ended.abort();
        queue[Symbol.dispose]();
      },
    };
  }

  async function respondTo(
    session: GateSession<Changes>,
    { canAsk, generation }: { canAsk: boolean; generation: string },
    request: Request,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin !== API_ORIGIN || !url.pathname.startsWith(`${API_BASE_PATH}/`)) {
      return refused(`Only ${API_ORIGIN}${API_BASE_PATH} can be reached from here.`);
    }
    // The gate offers no HEAD. Its answer is a GET's without the body.
    const method = request.method === "HEAD" ? "GET" : request.method;
    const upload = method === "POST" && /\/workers\/scripts\/[^/]+\/versions$/.test(url.pathname);
    const call = upload
      ? uploadCall(url)
      : matchRoute(method, url);
    if (!call || (call.route === CREATE_VERSION && !upload)) {
      return refused(
        url.pathname.endsWith("/tails")
          ? "The response holds a live log URL that works without a token, so logs read through it " +
              "would skip the gate. Use `cf o11y telemetry query` instead."
          : `${request.method} ${url.pathname} is not a ${method === "GET" ? "read" : "change"} this ` +
              "connection offers. It covers Workers scripts, versions, deployments and Workers Observability.",
      );
    }
    const outside = outsideBinding(call);
    if (outside) return refused(outside);
    const changes = upload || call.route === CREATE_DEPLOYMENT;
    // A change takes no query at all: its flags skip Cloudflare's own safety checks.
    const known = changes ? {} : routes.routes.find(({ route }) => route === call.route)!.query;
    const odd = [...url.searchParams.keys()].find((name) => !Object.hasOwn(known, name));
    if (odd !== undefined) {
      return refused(`This request does not fit Cloudflare's API: the query cannot set ${odd}.`);
    }
    if (changes) {
      if (!canAsk) {
        return refused("a change needs someone's approval, which only an agent in a chat can ask for.");
      }
      return change(session, upload ? "upload" : "deploy", url, call, request);
    }
    return read(session, generation, url, call, request);
  }

  /** A script uploads by name. It is checked, and sent, by permanent ID. */
  function uploadCall(url: URL): Call | undefined {
    const named = matchRoute("POST", new URL(url.href.replace(/\/versions(?=$|\?)/, "/deployments")));
    return named && {
      route: CREATE_VERSION,
      path: { account_id: named.path.account_id!, worker_id: named.path.script_name! },
    };
  }

  async function read(
    session: GateSession<Changes>,
    generation: string,
    url: URL,
    call: Call,
    request: Request,
  ): Promise<Response> {
    const { route } = call;
    const query = url.searchParams;
    let body: Json | undefined;
    if (request.body) {
      const given = await bodyOf(request);
      if (given instanceof Response) return given;
      const parsed = jsonObject(new TextDecoder().decode(given));
      if (!parsed) return refused("The body must be a JSON object.");
      try {
        const prepared =
          route === TELEMETRY_QUERY ? prepareQuery(parsed, worker)
          : route === TELEMETRY_KEYS || route === TELEMETRY_VALUES ? prepareNames(parsed)
          : { refuse: "A read of this route takes no body." };
        if ("refuse" in prepared) return refused(prepared.refuse);
        body = prepared.body;
      } catch {
        return refused(TOO_DEEP);
      }
    }
    const named = call.path.script_name ?? call.path.worker_id;
    // One connection covers one Worker by ID, however the script names it.
    if (workerId !== undefined && call.path.worker_id !== undefined) call.path.worker_id = workerId;

    // Before the read: a change approved while it runs then shows twice for a moment. Asked for
    // afterwards, it could be missing from both. One from before a reconnect is left out: it can no
    // longer be approved, so what builds on it never goes live.
    const pending = session.pending().filter((change) => change.generation === generation) as unknown as
      { id: number; action: SavedChange }[];
    try {
      return await session.readTogether(async (gate) => {
        // A name can pass to a new Worker at any moment, but an ID never does. So a read belongs to
        // the Worker its record names only if the name led to that same ID before and after. The
        // gate's own pin does this for a one-Worker connection.
        const identify = async (): Promise<string | undefined> => {
          if (named === undefined || workerId !== undefined) return workerId;
          const path = { account_id: accountId, worker_id: named };
          const { answer, error, reply } = await ask(gate, { route: WORKER, path }, new URLSearchParams());
          if (answer?.status === 403 || answer?.status === 404) return undefined;
          if (error) throw error;
          const found = (reply.data as { result?: { id?: string; name?: string } } | undefined)?.result;
          if (!found?.id || !found.name) {
            throw new NotSent("Cloudflare's answer about the Worker could not be read. Try again");
          }
          const { id, name } = found;
          // A Worker can also be named like another one's ID, which only some paths accept.
          return name === named || call.path.script_name === undefined ? id : undefined;
        };
        const before = await identify();

        const waiting = pending
          .map(({ id, action }) => ({ id, change: action }))
          // A change keeps the name it was asked for under, which can since have passed to another
          // Worker. Shown there, it would look like that Worker's own.
          .filter(({ change }) => change.payload.state.facts.Worker === before);
        const own = findWaiting(call, waiting);
        let status = 200;
        let data: unknown;
        let headers: Record<string, string> = {};
        let failure: Response | undefined;
        if (own) {
          try {
            data = await readWaiting(own, query, ({ payload }) => files.load(payload));
          } catch {
            failure = notDone(502, "The files of this waiting change could not be read. Try again.");
          }
        } else {
          const { answer, error, reply } = await ask(gate, call, query, body);
          // The gate's own "not found", before or after a read that was: its pin no longer holds.
          const moved = worker !== undefined && error?.status === 404 && !(answer && answer.status >= 300);
          if (error && !answer && !moved) throw error;
          status = answer?.status ?? 200;
          ({ data, headers } = reply ?? { data: undefined, headers: {} });
          if (moved) {
            failure = notDone(400, replaced(worker));
          } else if (status >= 300 && status < 400) {
            failure = notDone(REFUSED, "Cloudflare's API answered with a redirect, which is not followed.");
          } else if (status >= 400) {
            const errors = errorsOf(answer);
            failure = notDone(status, `Cloudflare answered HTTP ${status}.`, errors.length ? errors : undefined);
            for (const name of ERROR_HEADERS) {
              const value = answer!.headers[name];
              if (value !== undefined) failure.headers.set(name, value);
            }
          } else if (error) {
            failure = notDone(error.status, error.message);
          } else if (policy.reads[route]!.text) {
            // Files, whose type holds what separates them. The gate reads all of it as plain text.
            data = answer!.body;
            headers["content-type"] = answer!.headers["content-type"] ?? "application/octet-stream";
          }
        }
        if (!failure) {
          try {
            addWaiting(call, query, data, waiting);
          } catch {
            failure = notDone(502, "A change is waiting for approval, and this list could not show it.");
          }
        }
        let others: string[] = [];
        if (!failure && !policy.reads[route]!.text) {
          try {
            others = otherWorkers(data, worker !== undefined);
          } catch {
            failure = notDone(502, "Cloudflare's answer names a Worker without its ID, so it was withheld.");
          }
        }
        if (!failure && route === TELEMETRY_QUERY) {
          const post = (route: string) => async (body: Json) => {
            const { reply } = await ask(gate, { route, path: call.path }, new URLSearchParams(), body);
            if (!reply) throw new Error("Cloudflare did not answer a check.");
            return reply.data;
          };
          try {
            const verdict = await inspectQuery({
              body: body!, response: data, binding, get: readVia(gate),
              search: post(TELEMETRY_QUERY), listNames: post(TELEMETRY_KEYS),
            });
            if (typeof verdict === "string") failure = notDone(400, verdict);
            else if (verdict) data = { success: true, errors: [], messages: [], ...verdict };
          } catch {
            failure = notDone(400, "Cloudflare's answer could not be checked, so it was withheld. Try again.");
          }
        }
        // After every other request about it. A failed read names no Worker, unless the connection does.
        if (named !== undefined && workerId === undefined && status < 300) {
          const now = await identify().catch(() => undefined);
          if (now === undefined || now !== before) failure = notDone(400, replaced(named));
        }

        const asksForCode = query.has("include");
        const title = (asksForCode ? 'Source code of Worker "{worker_id}"' : policy.reads[route]!.title)
          .replace(/\{(\w+)\}/g, (_, name: string) => (name === "worker_id" ? named : call.path[name])!);
        const details = buildDescription("This only reads. Nothing was changed.")
          .inline("Request", `${request.method} ${url.pathname}`)
          .inline("Response", own ? "The change waiting for approval" : `HTTP ${status}`);
        // Filter values stay out: they can hold customer data.
        const names = [...new Set(query.keys())];
        if (names.length > 0) details.inline("Query fields", names.join(", "));
        if (body) details.inline("Body size", `${JSON.stringify(body).length} characters`);
        const { description, fields } = details.finish();
        return {
          report: {
            title: sanitizeTitle(title),
            description,
            fields,
            // An error can describe the Worker it is about, or the logs, but holds no code. A mistyped
            // name leads to no Worker, so it cannot shut collaborators out of the chat.
            subresources: disclosed(binding, {
              workers: before === undefined ? [] : [before, ...others],
              source: status < 300 && showsCode(call, query),
            }),
          },
          answer: failure ?? respond(request, data, headers, status),
        };
      });
    } catch (error) {
      return explained(error) ?? notDone(REFUSED, "The workspace refused this read, so its result was withheld.");
    }
  }

  /** One at a time: two scripts asking at once would both see no such change waiting, and queue two. */
  const queueing = new SerialTaskQueue();

  async function change(
    session: GateSession<Changes>,
    kind: SavedChange["kind"],
    url: URL,
    call: Call,
    request: Request,
  ): Promise<Response> {
    const given = await bodyOf(request);
    if (given instanceof Response) return given;
    let text = new TextDecoder().decode(given);
    let uploaded: UploadedFile[] | undefined;
    if (kind === "upload") {
      const form = await readForm(given, request.headers.get("content-type") ?? "", "metadata");
      if ("refuse" in form) return refused(form.refuse);
      ({ json: text, files: uploaded } = form);
    }
    const asked = jsonObject(text);
    if (!asked) return refused("The body must be a JSON object.");
    const { path } = call;
    const name = path.script_name ?? path.worker_id!;
    if (workerId !== undefined && path.worker_id !== undefined) path.worker_id = workerId;

    const { title: titleOf, quotes, complete } = CHANGES[kind];
    const title = titleOf(name);
    const queuedAt = new Date().toISOString();
    const stored: SavedFile[] = [];
    let refusal: string | undefined;
    let repeated: number | undefined;
    /**
     * Has the gate check a change against Cloudflare's schema and the connection, by asking for it as
     * it is. The policy stops that right after, for a reason it only gives once all of this fits.
     */
    const fits = async (gate: GateCaller): Promise<void> => {
      try {
        await gate.request({ ...call, body: asked });
      } catch (error) {
        if (error instanceof Refused && error.message.includes(ONLY_AS_ACTION)) return;
        throw error;
      }
      throw new Error("The gate queued a change without its card.");
    };
    /** What to queue, after recording whatever its card or a refusal says about what is live. */
    const prepare = (read: ReadCloudflare) =>
      session.readTogether<SavedChange | undefined>(async (gate) => {
        await fits(gate);
        const state = await liveState(url, read);
        const id = state.facts.Worker;
        if (id === undefined) throw new Error("No Worker to change.");
        if (workerId !== undefined && id !== workerId) throw new Refused(`Not sent: ${replaced(name)}`, REFUSED);
        const subresources = disclosed(binding, { workers: [id] });
        const completed = await complete({
          url, workerId: id, body: asked, files: uploaded ?? [], live: state.live, read,
        });
        if ("refuse" in completed) {
          refusal = completed.refuse;
          // The reason can name what is live, so it is a read like any other.
          const { description, fields } = buildDescription("The change was refused. Nothing was changed.")
            .inline("Change", title)
            .finish();
          return {
            report: { title: "Live state that a change was checked against", description, fields, subresources },
            answer: undefined,
          };
        }
        const payload: SavedWrite = {
          title,
          url: (completed.url ?? url).href,
          body: JSON.stringify(completed.body),
          asked: JSON.stringify(asked),
          queuedAt,
          state,
          ...(uploaded && { files: stored }),
        };
        return {
          report: {
            title: sanitizeTitle(quotes(name)),
            description: "Shown on the approval card of a change. Nothing was changed.",
            subresources,
          },
          answer: { kind, payload },
        };
      });

    let id: number | undefined;
    try {
      id = await queueing.run(() =>
        session.submit(async (read) => {
          const made = await prepare(resultsOf(read));
          if (!made) return undefined;
          for (const { name, type, bytes } of uploaded ?? []) {
            stored.push({ name, type, file: await files.capture(bytes) });
          }
          repeated = await alreadyWaiting(session, made);
          if (repeated !== undefined) return undefined;
          return made;
        }),
      );
    } catch (error) {
      files.release(stored);
      // The gate's own "not found": its pin no longer holds.
      if (error instanceof Refused && error.status === 404) return refused(replaced(name));
      return explained(error) ?? refused(
        "what is live now could not be read or shown to the user, or the change could " +
          "not be queued. Check that the Worker exists, and any version you named.",
      );
    }
    if (id === undefined) files.release(stored);
    if (refusal !== undefined) return refused(refusal);
    // `cf` fails on `success: false`, but `curl -f` only on the status. A 2xx
    // would let its script go on as if this had happened.
    return notDone(
      REFUSED,
      `${id === undefined ? "Already queued" : "Queued"} for approval as action ${id ?? repeated}, ` +
        `and not sent yet: "${title}". It is sent if the user approves it. ` +
        "Do not run it again or rely on its result.",
    );
  }

  /** The same request, if it is already waiting for a decision. */
  async function alreadyWaiting(session: GateSession<Changes>, { kind, payload }: SavedChange) {
    // Against another state, the waiting one would no longer be sent.
    const waiting = session.pending().find(({ action }) => {
      const { asked, state } = action.payload;
      if (action.kind !== kind || !isDeepStrictEqual(state.facts, payload.state.facts)) return false;
      return asked === undefined || isDeepStrictEqual(identityOf(action.payload), identityOf(payload));
    });
    if (!waiting) return undefined;
    if (waiting.action.payload.asked === undefined) {
      throw new NotSent(
        `action ${waiting.id} may be the same change, and was saved without what it was asked for. ` +
          "Ask the user to approve or deny it, then run this again",
      );
    }
    // Approving it would be refused, so calling it queued would leave the agent waiting for nothing.
    if (waiting.generation !== (await connect())?.generation) {
      throw new NotSent(
        `the same change is already waiting as action ${waiting.id}, but the Cloudflare account was ` +
          "reconnected since, so it can no longer be approved. Ask the user to deny it, then run this again",
      );
    }
    return waiting.id;
  }

  /** Compares a waiting change with what is live, for someone who opened its card. */
  async function preview(
    queue: RpcStub<ApprovalQueue>,
    branch: BranchView | undefined,
    anchor: string,
  ): Promise<ChangePreview> {
    using session = await http.open(queue, branch);
    return await previewChange(anchor, {
      session,
      binding,
      // Not this session's own changes: a preview is opened outside the chat that asked for them.
      // Nor ones the Workshop has not confirmed it holds, which may never reach anyone to approve.
      waiting: http.journal
        .listOutstanding()
        .filter(({ record }) => record.state === "pending")
        .map(({ record }) => ({
          change: record.action as SavedChange,
          generation: record.fence?.generation,
        })),
      generation: async () => {
        const signIn = await connect();
        if (!signIn) throw new Lapsed();
        return signIn.generation;
      },
      loadFiles: files.load,
      readVia,
    });
  }

  async function applyActions(branch: BranchView, actions: number[]): Promise<ApplyActionsResult> {
    // The account decides whose turn it is, so that two workspaces cannot both check what is live
    // and then both send. If it goes away while these are sent, their own outcome still counts:
    // the Workshop tells the user that a call which threw may have made the change anyway.
    let applying: Promise<ApplyActionsResult> | undefined;
    let abandoned = false;
    try {
      await options.inTurn(async () => {
        if (abandoned) return;
        applying ??= within({ applying: {} }, () => http.applyActions(branch, actions));
        await applying;
      });
    } catch {
      abandoned = true;
    }
    if (applying) return nameReconnected(await applying, http.journal);
    return {
      applied: [],
      failed: { action: actions[0]!, message: "Not sent: the Cloudflare account could not be reached. Try again.", retryable: true },
    };
  }

  return {
    open,
    preview,
    applyActions,
    stageActions: http.stageActions,
    rejectAction: http.rejectAction,
    autoApprovableKinds: http.autoApprovableKinds,
  };
}

/** Undefined for anything but a JSON object. */
function jsonObject(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

async function bodyOf(request: Request): Promise<Uint8Array<ArrayBuffer> | Response> {
  try {
    return (await readBytesCapped(request, MAX_UPLOAD_BYTES)) as Uint8Array<ArrayBuffer>;
  } catch {
    return notDone(413, `Not sent: a request here can hold at most ${MAX_UPLOAD_BYTES} bytes.`);
  }
}

function respond(request: Request, content: unknown, headers: Record<string, string>, status: number): Response {
  const body = content instanceof Uint8Array ? (content as Uint8Array<ArrayBuffer>) : JSON.stringify(content);
  return new Response(request.method === "HEAD" || status === 204 ? null : body, {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}
