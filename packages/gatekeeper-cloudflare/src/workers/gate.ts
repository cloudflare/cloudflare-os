// The shell's only route to the network: the shared HTTP gate, spoken to as `cf` and `curl` speak to
// Cloudflare. The gate decides what may be read or changed, sends it, and hides credentials. What is
// here is what its policy cannot say: Cloudflare's way of answering, which Worker a name meant,
// and what log searches leave out.

import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import {
  createHttpGate, HIDDEN,
  NotSent,
  Refused,
  type Connection as GateConnection,
  type GateCaller,
  type GateSession,
  type HttpGate,
  type QueuedWrite,
} from "@gadgets/gatekeeper-http";
import type { ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import { readBytesCapped } from "@gadgets/gatekeeper-kit/response-body";
import type { ApplyActionsResult, ApprovalQueue, BranchView } from "@gadgets/workshop-shared/gatekeeper";
import type { RpcStub } from "cloudflare:workers";
import { errorsOf } from "./answers";
import type { Json, ReadCloudflare } from "./change";
import type { ChangePreview, Comparison } from "./compare";
import { Lapsed, Replaced, type FetchAs, type SignIn } from "./connection";
import { deployTitle } from "./deployments";
import { readForm, type UploadedFile } from "./form";
import { matchRoute, type Call } from "./paths";
import {
  API_BASE_PATH,
  API_ORIGIN,
  CONTENT,
  CREATE_DEPLOYMENT,
  CREATE_VERSION,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_BYTES,
  policy,
  TELEMETRY_KEYS,
  TELEMETRY_QUERY,
  TELEMETRY_VALUES,
  WORKER,
  workerPolicy,
} from "./policy";
import { disclosed, type PinnedBinding } from "./resources";
import { routes } from "./routes/routes";
import { budgets } from "./scope";
import { inspectQuery, prepareNames, prepareQuery } from "./telemetry";
import { modulesOf, uploadTitle } from "./upload";

export type WorkersGateOptions = {
  storage: ActionFileStorage;
  binding: PinnedBinding;
  /** The account's sign-in, or null when it is disconnected. */
  connect(): Promise<SignIn | null>;
  /** Sends a request if `generation` is still the account's sign-in. */
  fetchAs(generation: string, request: Request): ReturnType<FetchAs>;
  /** Whether the account is still connected, even if its sign-in no longer works. */
  isConnected(): Promise<boolean>;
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

/** Lists of other Workers by name. Access is checked by permanent ID, so these cannot be shown. */
const NAME_LISTS = ["exports_reconciliation", "tail_consumers"];
/** The Worker that gave or was given a Durable Object class. */
const MOVES = ["from_script", "transfer_from", "transferred_to"];
/** The Worker a binding leads to. Elsewhere these name the Worker that was asked about. */
const TARGETS = ["service", "script_name"];

/**
 * Hides other Workers that Cloudflare gives by name only. A binding keeps its own name and type, and
 * shows that its target is hidden -- one without `script_name` would seem to lead to this Worker.
 */
function hideNames(value: unknown, inBinding = false): void {
  if (typeof value !== "object" || value === null) return;
  const item = value as Json;
  for (const [name, inner] of Object.entries(item)) {
    const other = MOVES.includes(name) || (inBinding && TARGETS.includes(name));
    if (NAME_LISTS.includes(name)) delete item[name];
    else if (other && typeof inner === "string") item[name] = HIDDEN;
    else hideNames(inner, inBinding || name === "bindings" || name === "env");
  }
}

/** The other Workers left in an answer, by ID. A one-Worker connection covers none, so shows none. */
function otherWorkers(data: unknown, oneWorker: boolean): string[] {
  hideNames(data);
  const { result } = (data ?? {}) as { result?: Json | Json[] };
  const named: unknown[] = [];
  for (const item of [result].flat()) {
    if (!item) continue;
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
    const budget = budgets.getStore();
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
      throw response === "lapsed" ? new Lapsed() : new Replaced();
    }
    return response;
  }

  const http: HttpGate = createHttpGate({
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
    limits: { maxBodyBytes: MAX_SENT_BYTES, maxFiles: MAX_UPLOAD_FILES },
    explain: (response) =>
      errorsOf(response).map(({ code, message }) => `${message} [${code}]`).join("; ") || undefined,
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
        return await budgets.run(budget, () => respondTo(session, canAsk, request));
      },
      [Symbol.dispose]() {
        ended.abort();
        queue[Symbol.dispose]();
      },
    };
  }

  async function respondTo(
    session: GateSession,
    canAsk: boolean,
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
      return change(session, call, request);
    }
    return read(session, url, call, request);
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
    session: GateSession,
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

    // One waiting change is read out of its list, where the gate shows it only while it can still be sent.
    const own = waitingIn(call);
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

        const asked = own?.list ?? call;
        // An upload waits under the Worker's ID, so a list asked for by name would leave it out.
        const byId = before && asked.path.worker_id && http.journal.listUnsettled().length > 0;
        const path = { ...asked.path, ...(byId && { worker_id: before }) };
        let failure: Response | undefined;
        const params = own ? new URLSearchParams() : query;
        const { answer, error, reply } = await ask(gate, { ...asked, path }, params, body);
        // The gate's own "not found", before or after a read that was: its pin no longer holds.
        const moved = worker !== undefined && error?.status === 404 && !(answer && answer.status >= 300);
        if (error && !answer && !moved) throw error;
        const status = answer?.status ?? 200;
        const headers = { ...reply?.headers };
        let data = reply?.data;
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
        if (own && !failure) {
          const { result } = data as { result: Json[] | { deployments: Json[] } };
          const entry = (Array.isArray(result) ? result : result.deployments).find(({ id }) => id === own.id);
          if (!entry) {
            failure = refused("that change is no longer waiting, or can no longer be sent");
          } else {
            if (query.has("include")) entry.modules = modulesOf(await http.files(own.action));
            data = { success: true, errors: [], messages: [], result: entry };
          }
        }
        let others: string[] = [];
        // A log entry is whatever a Worker logged, so a field's name says nothing about what it holds.
        if (!failure && !policy.reads[route]!.text && !route.includes("/observability/")) {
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
              workers: [before ?? [], others].flat(),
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

  /** Has the gate check a change and queue it. Nothing is sent until the user approves it. */
  async function change(session: GateSession, call: Call, request: Request): Promise<Response> {
    const given = await bodyOf(request);
    if (given instanceof Response) return given;
    let text = new TextDecoder().decode(given);
    let files: UploadedFile[] | undefined;
    if (call.route === CREATE_VERSION) {
      const form = await readForm(given, request.headers.get("content-type") ?? "", "metadata");
      if ("refuse" in form) return refused(form.refuse);
      ({ json: text, files } = form);
    }
    const body = jsonObject(text);
    if (!body) return refused("The body must be a JSON object.");
    const name = (call.path.script_name ?? call.path.worker_id)!;
    const path = { ...call.path, ...(files && workerId !== undefined && { worker_id: workerId }) };
    try {
      const { data } = await session.request({
        ...call,
        path,
        body,
        ...(files && { files: files.map((file) => ({ field: file.name, ...file })) }),
      });
      const { actionId, repeated } = data as QueuedWrite;
      // `cf` fails on `success: false`, but `curl -f` only on the status. A 2xx
      // would let its script go on as if this had happened.
      return notDone(
        REFUSED,
        `${repeated ? "Already queued" : "Queued"} for approval as action ${actionId}, ` +
          `and not sent yet: "${files ? uploadTitle(name) : deployTitle(name, body)}". It is sent if the user approves it. ` +
          "Do not run it again or rely on its result.",
      );
    } catch (error) {
      // The gate's own "not found": the Worker is not there, or its pin no longer holds.
      if (error instanceof Refused && error.status === 404) return refused(replaced(name));
      const why = error instanceof Refused && error.status >= 500 ? undefined : explained(error);
      return why ?? refused(
        "what is live now could not be read or shown to the user, or the change could not be queued. " +
          "Check that the Worker exists, and any version you named",
      );
    }
  }

  /** Compares a waiting change with what is live, for someone who opened its card. */
  async function preview(queue: RpcStub<ApprovalQueue>, anchor: string): Promise<ChangePreview> {
    // The page belongs to no chat, so this looks through the changes of all of them.
    using session = await http.open(queue);
    const shown = await session.previewChange(anchor);
    if (shown.state !== "waiting") return shown;
    const { title, stale } = shown;
    const details = shown.details as Comparison | { reason: string };
    return "reason" in details
      ? { state: "unavailable", ...details }
      : { state: "waiting", title, stale, ...details };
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
        applying ??= http.applyActions(branch, actions);
        await applying;
      });
    } catch {
      abandoned = true;
    }
    if (applying) return await applying;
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

/** For a read of one waiting change by its ID, the list that the gate shows it in. */
function waitingIn({ route, path }: Call): { id: string; action: number; list: Call } | undefined {
  const { deployment_id, version_id, ...rest } = path;
  const id = deployment_id ?? version_id;
  const [, action] = /^waiting-for-approval-(\d+)$/.exec(id ?? "") ?? [];
  const list = route.replace(/\/\{\w+\}$/, "");
  if (!action || !Object.hasOwn(policy.reads ?? {}, list)) return undefined;
  return { id: id!, action: Number(action), list: { route: list, path: rest } };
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
