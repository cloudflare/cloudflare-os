import { RpcTarget } from "cloudflare:workers";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import type { Sender } from "./access";
import { MAX_REQUESTS } from "./gate";
import type Isolate from "./isolate";
import type { ScriptResult } from "./isolate";

export type RunScriptOptions = {
  script: string;
  accountId: string;
  loader: WorkerLoader;
  /** What `scripts/bundle-isolate.ts` builds: `isolate.js`, and files for `cf` to read. */
  isolateModules: Record<string, string>;
  /** Receives every request the script makes, and must pass each one to the gate, with its deadline. */
  gate: (request: Request, deadline: number, sender: Sender) => Promise<Response>;
  /** How long the script may take. Tests shorten it. */
  timeoutMs?: number;
};

const TIMEOUT_MS = 5 * 60_000;

/** For the shell to stop by itself, which says why, before it is cut off. */
const GRACE_MS = 5_000;

/** Stops a loop that never yields, which no timer can. Not enforced by a local `workerd`. */
const CPU_MS = 30_000;

type Pass = (
  request: Request,
  signal: AbortSignal,
  deadline: number,
  sender: Sender,
) => Promise<Response>;

/** The one capability a script's isolate is given. */
export class GateStub extends RpcTarget {
  readonly #gate: Pass;
  readonly #waiting = new Map<number, AbortController>();

  constructor(gate: Pass) {
    super();
    this.#gate = gate;
  }

  /** `id` is the caller's own, to give up on the answer by. It asks for no change after `deadline`. */
  async send(request: Request, sender: Sender, id: number, deadline: number): Promise<Response> {
    const controller = new AbortController();
    this.#waiting.set(id, controller);
    try {
      return await this.#gate(request, controller.signal, deadline, sender);
    } finally {
      this.#waiting.delete(id);
    }
  }

  /** Tells the gate that no one waits for this answer any more. An abort signal cannot cross RPC. */
  giveUp(id: number): void {
    this.#waiting.get(id)?.abort();
  }
}

/**
 * Runs one script in a new isolate. Isolates are never shared: `cf` keeps its state in globals, so
 * two scripts in one isolate mix up their output.
 */
export async function runScript(options: RunScriptOptions): Promise<ScriptResult> {
  const { loader, isolateModules, gate, script, accountId, timeoutMs = TIMEOUT_MS } = options;
  // A job the script leaves behind must not read or queue anything once its
  // result is out, when nobody would connect the two.
  let open = true;
  // Refused requests cost Cloudflare nothing, but checking them still takes work.
  let requests = 0;
  const pass: Pass = async (request, signal, deadline, sender) => {
    if (!open) throw new Error("Not sent: this script has ended.");
    if (!(request instanceof Request)) throw new Error("Not sent: this is not a request.");
    requests += 1;
    if (requests > MAX_REQUESTS) {
      throw new Error(`Not sent: a script can make at most ${MAX_REQUESTS} requests.`);
    }
    return gate(new Request(request, { signal }), deadline, sender);
  };
  // One at a time: the gatekeeper holds each answer whole, up to 10 MiB, to check it, and a few
  // large ones together would run it out of memory.
  const lane = new SerialTaskQueue();
  const stub = new GateStub((...sent) => lane.run(() => pass(...sent)));
  const worker = loader.load({
    compatibilityDate: "2026-09-04",
    compatibilityFlags: ["nodejs_compat"],
    mainModule: "isolate.js",
    modules: Object.fromEntries(
      Object.entries(isolateModules).map(([name, text]) => [
        name,
        name.endsWith(".js") ? text : { text },
      ]),
    ),
    env: {},
    // No network at all: `fetch` and sockets fail, which leaves the gate as the only way out.
    globalOutbound: null,
    limits: { cpuMs: CPU_MS },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cutOff = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`The script was stopped after ${timeoutMs / 1000} seconds.`)),
      timeoutMs + GRACE_MS,
    );
  });
  try {
    const running = worker.getEntrypoint<Isolate>().run({ script, accountId, timeoutMs }, stub);
    const { stdout, stderr, exitCode } = await Promise.race([running, cutOff]);
    return { stdout, stderr, exitCode };
  } finally {
    open = false;
    clearTimeout(timer);
  }
}
