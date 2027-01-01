// One connection's gate, in Node, over a Cloudflare that has one Worker.
import { FakeQueue, memoryStorage } from "./fakes";
import { createWorkersGate, type WorkersSession } from "../../src/workers/gate";
import type { PinnedBinding } from "../../src/workers/resources";

export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const WORKERS = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers`;
export const CHAT = { branch: "chat" };
export const API_WORKER = { accountId: ACCOUNT, worker: "api", workerId: "w1" };

/** A Worker's files as Cloudflare sends them. The last is not text. */
export const CODE = {
  type: "multipart/form-data; boundary=b",
  bytes: Uint8Array.from([
    ...Buffer.from('--b\r\nContent-Disposition: form-data; name="a.wasm"; filename="a.wasm"\r\n\r\n'),
    0, 0xff, 0xfe,
    ...Buffer.from("\r\n--b--\r\n"),
  ]),
};

/** `stream` is sent as the body just as it is, in place of `body`. */
export type Sent = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  stream?: ReadableStream<Uint8Array>;
};
export type World = ReturnType<typeof world>;

/** `start()` is a fresh activation over the same storage, as after a restart. */
/** The kit's fake stub cannot be duplicated, as a real one can. */
export const stub = (queue: FakeQueue): ReturnType<FakeQueue["stub"]> =>
  Object.assign(queue.stub(), { dup: () => stub(queue) });

export function world(
  send: () => Promise<Sent> = async () => ({ status: 200 }),
  binding: PinnedBinding = { accountId: ACCOUNT },
) {
  const w = {
    signIn: "one" as string | null,
    /** Whether a missing sign-in only lapsed, so that its owner can renew it. */
    lapsed: false,
    /** The sign-in requests are checked against, when it changes after `signIn` was read. */
    fetchAs: undefined as (() => "replaced" | "lapsed" | undefined) | undefined,
    connectError: undefined as Error | undefined,
    worker: { id: "w1", name: "api" } as object | undefined,
    deployment: "d1",
    /** The version that deployment runs, and what it binds. */
    live: "v0",
    bindings: [] as object[],
    down: false,
    /** Whether the Worker only has assets. */
    noCode: false,
    /** Runs approved changes when it is their turn. */
    inTurn: (_workerId: string, run: () => Promise<void>) => run(),
    /** The deployment to each Worker that has no known outcome. */
    marks: new Map<string, string>(),
    /** Lost after the mark was set. */
    startError: undefined as Error | undefined,
    /** One for each of the next attempts to remove a mark. */
    settleErrors: [] as Error[],
    /** Answers a read in place of the Worker below. */
    respond: undefined as (() => Response | undefined | Promise<Response | undefined>) | undefined,
    storage: memoryStorage(),
    queue: new FakeQueue(),
    /** Every request, and only the changes. */
    asked: [] as { method: string; path: string; headers: Headers; body: string }[],
    changes: () => w.asked.filter(({ method }) => method !== "GET").length,
    files: () =>
      [...w.storage.kv.list({ prefix: "change-body-allocation:" })].filter(([key]) => !key.endsWith(":totalBytes")).length,
    start() {
      const gate = createWorkersGate({
        storage: w.storage,
        binding,
        connect: async () => {
          if (w.connectError) throw w.connectError;
          return w.signIn === null ? null : { token: "the-token", generation: w.signIn };
        },
        fetchAs: async (generation, request) => {
          const stopped = w.fetchAs?.() ?? (generation === w.signIn ? undefined : "replaced");
          if (stopped) return stopped;
          const path = request.url.slice(WORKERS.length);
          const { method, headers } = request;
          w.asked.push({ method, path, headers, body: await request.clone().text() });
          if (method !== "GET" && !path.startsWith("/observability/")) {
            const { status, body = {}, headers: given, stream } = await send();
            if (stream) return new Response(stream, { status, headers: given });
            return Response.json(body, { status, headers: given });
          }
          const instead = await w.respond?.();
          if (instead) return instead;
          if (w.down) return new Response("{}", { status: 500 });
          if (w.noCode && path.endsWith("/content/v2")) return new Response(null, { status: 204 });
          if (path.endsWith("/content/v2")) return new Response(CODE.bytes, { headers: { "content-type": CODE.type } });
          return Response.json({ success: true, errors: [], messages: [], result: answer(path) });
        },
        isConnected: async () => w.lapsed || w.signIn !== null,
        inTurn: (workerId, run) => w.inTurn(workerId, run),
        startDeployment: async (workerId, attempt) => {
          if (w.marks.has(workerId)) return "2026-12-31T10:03:00.000Z";
          w.marks.set(workerId, attempt);
          if (w.startError) throw w.startError;
          return undefined;
        },
        settleDeployment: async (workerId, attempt) => {
          const error = w.settleErrors.shift();
          if (error) throw error;
          if (w.marks.get(workerId) === attempt) w.marks.delete(workerId);
        },
      });
      /** Its requests are from `cf`, unless said otherwise. */
      const session = async (queue = w.queue, canAsk = true): Promise<WorkersSession> => {
        const opened = await gate.open(stub(queue), { branch: CHAT, canAsk });
        return {
          fetch: (request, deadline, sender = "cf") => opened.fetch(request, deadline, sender),
          [Symbol.dispose]: () => opened[Symbol.dispose](),
        };
      };
      /** Sends a request as a script would, and gives the error message, or nothing. */
      const ask = async (request: Request, queue?: FakeQueue): Promise<string | undefined> => {
        using open = await session(queue);
        const { errors } = (await (await open.fetch(request)).json()) as { errors: { message: string }[] };
        return errors[0]?.message;
      };
      return { gate, session, ask, approve: (...ids: number[]) => gate.applyActions(CHAT, ids) };
    },
  };
  function answer(path: string): unknown {
    if (/^\/workers\/(api|w1)$/.test(path)) return w.worker;
    if (path.endsWith("/deployments")) {
      return { deployments: [{ id: w.deployment, versions: [{ version_id: w.live, percentage: 100 }] }] };
    }
    const version = /\/versions\/([^/?]+)/.exec(path)?.[1];
    if (version) return { id: version, number: 1, bindings: w.bindings };
    return [];
  }
  return w;
}

export const deploy = (version = "v1", query = "", extra: object = {}) =>
  new Request(`${WORKERS}/scripts/api/deployments${query}`, {
    method: "POST",
    body: JSON.stringify({ strategy: "percentage", versions: [{ version_id: version, percentage: 100 }], ...extra }),
  });

/** An upload as `cf` sends it. */
export const sentByCf = (body: FormData) =>
  new Request(`${WORKERS}/scripts/api/versions`, { method: "POST", body });

export function upload(...names: string[]) {
  const form = new FormData();
  form.set("metadata", JSON.stringify({ main_module: names[0] }));
  for (const name of names) form.set(name, new File(["x"], name, { type: "application/javascript+module" }));
  return sentByCf(form);
}
