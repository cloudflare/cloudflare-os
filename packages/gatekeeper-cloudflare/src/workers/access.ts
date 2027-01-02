// The middleware every route is made of. Each part hands the next one a narrower
// client, so leaving one out of a route leaves it unable to read or to ask.

import type { RenderedDescription } from "@gadgets/gatekeeper-kit/action-description";
import type { Operation as Generated } from "@gadgets/forge-hono";
import { version } from "cf/package.json";
import type { Context, Handler, Input, MiddlewareHandler } from "hono";
import type { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { defineMiddleware } from "hono/handler";
import { routePath } from "hono/route";
import { NotSent, reader, send, type Answer, type ReadCloudflare } from "./api";
import {
  bodyOf,
  describeRead,
  done,
  failureOf,
  notDone,
  passedOn,
  REFUSED,
  refused,
  stop,
  unclear,
} from "./answers";
import { replaced, type createChanges, type KindName } from "./changes";
import type { Connection } from "./connection";
import { lookUp, type Worker } from "./deployments";
import { uploadedFiles, type FormFile } from "./form";
import { listLogFields, listLogValues, searchLogs, uploadVersion } from "./generated/operations";
import { hide, otherWorkers, permanentIds } from "./hide";
import { isJson, parse, type Json } from "./json.ts";
import { API_BASE_PATH, MAX_JSON_BYTES, MAX_UPLOAD_BYTES } from "./policy";
import type { PinnedBinding } from "./resources";
import { fill, type Operation } from "./routes";

/** What the Workshop is told a script is about to see. */
export type Report = RenderedDescription & {
  title: string;
  workers?: string[];
  source?: string;
  logs?: boolean;
};

type Changes = ReturnType<typeof createChanges>;

/**
 * Which function of the sandbox sent a request. A script cannot choose it, as it can a
 * `User-Agent`. It says whom a change is credited to, and is no reason to allow one: code that
 * broke out of the shell could claim either.
 */
export type Sender = "cf" | "curl";

/** What a change that `cf` asked for is sent to Cloudflare as. */
const clientOf = (c: Context) =>
  sessionOf(c).sender === "cf" ? `cf-cli/${version}` : undefined;

/**
 * One request of a script, with all it takes to read and to ask for changes. What it sends or
 * reads counts toward the script's limits.
 */
export type Session = {
  binding: PinnedBinding;
  connection: Connection;
  changes: Awaited<ReturnType<Changes["session"]>>;
  canAsk: boolean;
  sender?: Sender;
  /** Takes in one upload of the whole connection at a time. */
  uploads: SerialTaskQueue;
  /** Ends with the script, or sooner if no one waits for the answer. */
  signal: AbortSignal;
  /** Refuses if a collaborator may not see it. */
  observe(report: Report): Promise<void>;
};

/** What a handler finds in `c.env`: what the connection covers, and nothing it could act with. */
type Bindings = { binding: PinnedBinding };

// Kept here and not in `c.env`, which every handler is given: one could send with the
// token, or queue a change, without the checks the middleware below makes first.
const sessions = new WeakMap<object, Session>();

export function bindingsFor(session: Session): Bindings {
  const bindings = { binding: session.binding };
  sessions.set(bindings, session);
  return bindings;
}

function sessionOf({ env }: { env: unknown }): Session {
  const session = sessions.get(env as Bindings);
  if (!session) throw new Error("This request was not given its bindings by `bindingsFor`.");
  return session;
}

/** `worker` is the one a read is about, if there is one by that name. */
export type Gate = { Bindings: Bindings; Variables: { operation: Operation; worker?: Worker } };
type Reading = Gate & { Variables: { cloudflare: Cloudflare } };
type Asking = Gate & {
  Variables: {
    propose(
      kind: KindName,
      worker: string,
      body: object,
      files?: FormFile[],
    ): Promise<Response>;
  };
};

/** Cloudflare's answer as a script may see it: values that could be secrets are hidden. */
export type Reply = Json & { result?: unknown };
/** Sends the one operation that the route is for, with the script's own path and query. */
type Cloudflare = {
  read(): Promise<Reply>;
  /** The same, for an answer that is a file. */
  file(): Promise<Response>;
};

// -- What a request may hold

/**
 * Takes a request for `operation`, with its body held to the size limit. What is checked is
 * what gets sent, so the operation has to be the one at the route's own path.
 */
function take(c: Context<Gate>, operation: Operation, limit: number, type?: string) {
  if (routePath(c) !== API_BASE_PATH + operation.path) {
    throw new Error(`${routePath(c)} is not the path of ${operation.method} ${operation.path}`);
  }
  c.set("operation", operation);
  if (operation.method === "GET") return;
  const headers = new Headers(c.req.raw.headers);
  if (type) headers.set("content-type", type);
  c.req.raw = new Request(c.req.url, {
    method: "POST",
    headers,
    body: bodyOf(c.req.raw, limit, sessionOf(c).signal),
    duplex: "half",
  } as RequestInit);
}

/** Checks a request against Cloudflare's schema, before anything is sent. */
export const accepts = <M extends "GET" | "POST", P extends string, I extends Input, A>(
  operation: Generated<M, P, I, A>,
): MiddlewareHandler<Gate, P, I> =>
  async function accept(c, next) {
    // `curl -d` calls JSON a form unless it is told not to, so what it is called is not checked.
    take(c, operation, MAX_JSON_BYTES, "application/json");
    return operation.validate(c, next);
  };

type Upload = { form: { json: Json; files: FormFile[] } };

/** The same for a form, whose `part` is the JSON and whose other parts are files. */
export const acceptsForm = <P extends string, I extends Input, A>(
  operation: Generated<"POST", P, I, A>,
  part: string,
): MiddlewareHandler<Gate, P, { in: Upload; out: Upload }> =>
  async function accept(c, next) {
    // What is sent has to be the user's files. The shell's `curl` changes bytes that are not UTF-8,
    // drops a byte order mark, and sends a file it cannot read as an empty one.
    if (!clientOf(c)) {
      return stop(refused("only `cf workers versions create --prebuilt` can upload files here"));
    }
    // Until its files are stored, a form is held whole, twice over. The gate has 128 MB for all
    // the scripts it serves, so the next form stays in its sandbox until this one is done with.
    return sessionOf(c).uploads.run(() => {
      take(c, operation, MAX_UPLOAD_BYTES);
      return operation.validate(c as never, async () => {
        const { [part]: json, ...rest } = c.req.valid("form" as never) as Json;
        const files = await uploadedFiles(rest as Record<string, File | File[]>);
        if ("refuse" in files) return stop(refused(files.refuse));
        c.req.addValidatedData("form", { json: json as Json, files });
        await next();
      });
    });
  };

// -- Reads

/** Asks Cloudflare for an operation at the script's own path. Throws for a failure. */
export type Ask = (operation: Operation, json?: object) => Promise<Answer>;

type Read = {
  title: string;
  logs?: boolean;
  /** The Worker it is about, and whether only people who may see its code may see this. */
  about?: { find(): Promise<Worker | undefined>; named: string; code: boolean };
  /**
   * Gives the route what it reads with. `names` takes the other Workers it is shown, by ID.
   * `check` reads what the script is not shown, to decide whether it may have an answer.
   */
  give(ask: Ask, names: (workers: string[]) => void, check: ReadCloudflare): void;
};

// Cloudflare takes these as a POST, and they change nothing.
const LOG_READS = new Set<Operation>([searchLogs, listLogFields, listLogValues]);

/**
 * Runs a route that reads, then asks the Workshop before the script gets the answer.
 * A failed read is recorded too, since a refusal can also tell what is live.
 */
export async function reads<Env extends Gate>(
  c: Context<Env>,
  next: () => Promise<void>,
  { title, logs, about, give }: Read,
) {
  const { binding, connection, observe } = sessionOf(c);
  const { operation: own } = c.var;
  const { search } = new URL(c.req.url);
  const workers: string[] = [];
  let sent: Json | undefined;
  let asked = false;

  give(
    async (operation, json) => {
      // A change can be given the middleware of a read by mistake, and it needs approval.
      if (operation.method !== "GET" && !(logs && LOG_READS.has(operation))) {
        throw new NotSent(
          `this route can only read, and not ${operation.method} ${operation.path}`,
        );
      }
      asked = true;
      const path = { ...c.req.param(), account_id: binding.accountId };
      // By ID, since a name can pass to another Worker at any moment.
      if (binding.workerId && "worker_id" in path) path.worker_id = binding.workerId;
      sent ??= json as Json | undefined;
      const answer = await send(
        connection,
        operation.method,
        fill(operation, path) + (operation === own ? search : ""),
        json && JSON.stringify(json),
      );
      const failure = failureOf(answer, binding);
      if (failure) stop(failure);
      passedOn(answer, binding).forEach((value, name) => c.header(name, value));
      return answer;
    },
    (ids) => void workers.push(...ids),
    reader(connection),
  );

  let before: Worker | undefined;
  if (about) {
    asked = true;
    before = await about.find().catch((error: unknown) => {
      if (error instanceof NotSent) throw error;
      return stop(unclear());
    });
  }
  if (binding.workerId && about && !before) answerWith(c, notDone(400, replaced(about.named)));
  else {
    c.set("worker", before);
    await next();
  }
  // Nothing was read, or nothing could be sent at all.
  if (!asked || c.error instanceof NotSent) return;
  // A read belongs to the Worker it is recorded as only if the name led to that one
  // both before and after.
  if (about && (c.res.ok || before)) {
    const after = await about.find().catch(() => undefined);
    if (!after || after.id !== before?.id) {
      answerWith(c, notDone(400, replaced(about.named)));
      workers.length = 0;
    }
  }
  try {
    await observe({
      ...describeRead(c.req.raw, sent, c.res.status),
      logs,
      title: about ? `${title} of Worker "${before?.name ?? about.named}"` : title,
      workers: [...(before ? [before.id] : []), ...workers],
      source: c.res.ok && about?.code ? before?.id : undefined,
    });
  } catch (error) {
    if (error instanceof NotSent) throw error;
    answerWith(c, notDone(REFUSED, "The workspace refused this read, so its result was withheld."));
  }
}

/** Replaces an answer. Hono would otherwise carry over the headers of the old one. */
function answerWith(c: Context, response: Response) {
  c.res = undefined;
  c.res = response;
}

/** Refuses what the connection does not cover: another Worker, or with no name the account. */
export const covers = ({ worker }: PinnedBinding, named?: string) => {
  if (worker === undefined || named === worker) return;
  stop(
    refused(
      named === undefined
        ? `This connection covers only the Worker "${worker}", and this request reads the whole account. To run it, ask the user for a connection to the whole account.`
        : `This connection covers only the Worker "${worker}". Use that name.`,
    ),
  );
};

/** The JSON in an answer, if it is any. */
export function dataOf({ bytes }: Answer): Json {
  const data = parse(bytes!);
  return isJson(data)
    ? data
    : stop(notDone(502, "Cloudflare did not answer with JSON, so it was withheld."));
}

/** `listed` finds the Workers that the answer is a list of. */
const cloudflareFor = (
  c: Context<Reading>,
  ask: Ask,
  names: (workers: string[]) => void,
  listed: (data: Json) => string[] = () => [],
): Cloudflare => {
  // Taken before a handler runs, so that it cannot pass or set another one.
  const { operation } = c.var;
  return {
    async read() {
      const data = dataOf(await ask(operation));
      try {
        names([...listed(data), ...otherWorkers(data, c.env.binding.worker !== undefined)]);
      } catch {
        stop(
          notDone(
            502,
            "Which Workers Cloudflare's answer names could not be told, so it was withheld.",
          ),
        );
      }
      return hide(data, false) as Reply;
    },
    async file() {
      const { bytes, headers, status } = await ask(operation);
      if (status === 204) return c.body(null, 204);
      const type = headers.get("content-type") ?? "application/octet-stream";
      // JSON is no file, and here its values would go out as they are.
      if (/json/i.test(type)) return stop(unclear());
      return c.body(bytes as Uint8Array<ArrayBuffer>, status as 200, { "content-type": type });
    },
  };
};

/** Reads a list of the account's Workers. `id` is the field that holds their permanent ID. */
export const listsWorkers = (title: string, id: string) =>
  defineMiddleware<Reading>((c, next) => {
    covers(c.env.binding);
    const listed = ({ result }: Json) => permanentIds((result as Json[]).map((item) => item[id]));
    return reads(c, next, {
      title,
      give: (ask, names) => c.set("cloudflare", cloudflareFor(c, ask, names, listed)),
    });
  });

const readsOne = (title: string, isCode: boolean) =>
  defineMiddleware<Reading>((c, next) => {
    const { connection, binding } = sessionOf(c);
    const { script_name, worker_id } = c.req.param() as Record<string, string | undefined>;
    const named = script_name ?? worker_id!;
    // Cloudflare's answers name this Worker by its ID, so a script has to be able to use that.
    // A script name is never an ID: another Worker could be called what this one's ID is.
    if (worker_id === undefined || worker_id !== binding.workerId) covers(binding, named);
    // Any read can be asked to include the files.
    const withFiles = c.req.query("include") !== undefined;
    return reads(c, next, {
      title: withFiles ? "Source code" : title,
      about: {
        find: () => lookUp(connection, binding, named, script_name === undefined),
        named,
        code: isCode || withFiles,
      },
      give: (ask, names) => c.set("cloudflare", cloudflareFor(c, ask, names)),
    });
  });

/** Reads something about the Worker in the path, which everyone who may see it may see. */
export const readsWorker = (title: string) => readsOne(title, false);
/** Reads something that has its code in it, which fewer people may see. */
export const readsCode = (title: string) => readsOne(title, true);

/** Cloudflare's envelope around what a script may see. */
export const answer = (c: Context, data: Reply) => {
  const { headers } = c.res;
  return done(data, headers);
};

export const forward: Handler<Reading> = async (c) => answer(c, await c.var.cloudflare.read());

export const forwardFile: Handler<Reading> = (c) => c.var.cloudflare.file();

// -- Changes

/** Lets a route ask for a change. Nothing is sent until the user approves it. */
export const needsApproval = defineMiddleware<Asking>(async (c, next) => {
  const { binding, canAsk, changes, observe } = sessionOf(c);
  covers(binding, c.req.param("script_name"));
  // Some of Cloudflare's flags, such as `force`, skip its own safety checks.
  // `cf` sets one that adds a check: a binding to inherit has to exist. What is sent does without it,
  // as each names the version it comes from, and the gate has found it there.
  const isStrict = ([name, value]: [string, string]) =>
    c.var.operation === uploadVersion && name === "bindings_inherit" && value === "strict";
  const [flag] = [...new URL(c.req.url).searchParams].find((entry) => !isStrict(entry)) ?? [];
  if (flag !== undefined) {
    stop(refused(`a change cannot set "${flag}" in its query, as its approval would not show it.`));
  }
  if (!canAsk) {
    stop(refused("a change needs someone's approval, which only an agent in a chat can ask for."));
  }
  c.set("propose", async (kind, worker, body, files = []) => {
    const ask = { kind, worker, body: body as Json, files, client: clientOf(c) };
    const { id, title, repeated } = await changes
      .ask(ask, (workers, source) =>
        observe({
          title: `What is live in Worker "${worker}", to check a change`,
          ...describeRead(c.req.raw, undefined),
          workers,
          source,
        }),
      )
      .catch((error: unknown) => {
        if (error instanceof NotSent) throw error;
        return stop(
          refused(
            "what is live now could not be read or shown to the user, or the change could not be queued. " +
              "Check that the Worker exists, and any version you named, then try again.",
          ),
        );
      });
    // `cf` fails on `success: false`, but `curl -f` only on the status. A 2xx would let
    // its script go on as if this had happened.
    return notDone(
      REFUSED,
      `${repeated ? "Already queued" : "Queued"} for approval as action ${id}, and not sent yet: "${title}". ` +
        "It is sent if the user approves it. Do not run it again or rely on its result.",
    );
  });
  await next();
});

/** A route that is refused on purpose, with what to do instead. */
export const refuses =
  (why: string): Handler<Gate> =>
  () =>
    refused(why);
