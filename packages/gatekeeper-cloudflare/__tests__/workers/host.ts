// Test Worker standing in for the gatekeeper: holds the token, and the Workshop's side of the queue.
import { DurableObject } from "cloudflare:workers";
import { FakeQueue } from "@gadgets/gatekeeper-http/testing";
import type { ActionDescription, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import isolateModules from "isolate-modules.txt";
import { createWorkersGate } from "../../src/workers/gate";
import { stub } from "./gate-setup";
import type { PinnedBinding } from "../../src/workers/resources";
import { runScript } from "../../src/workers/run-script";

export type HostRequest = {
  script: string;
  binding: PinnedBinding;
  /** Which connection's queue to use. */
  connection: string;
  /** Makes the workspace refuse every read. */
  denyReads?: boolean;
  /** Replaces the shell with this module, to attack the gate from inside the isolate. */
  code?: string;
  timeoutMs?: number;
  /** Keeps this Worker alive after it answers, as a Durable Object would be. */
  lingerMs?: number;
};
export type HostState = {
  observations: ObservationDescription[];
  submitted: { id: number; description: ActionDescription }[];
  /** How many files its storage holds. */
  files: number;
  /** How many requests the script sent to the gate. */
  gateCalls: number;
  /** The time each of them has to be done by. */
  deadlines: (number | undefined)[];
  /** The most requests the gate was working on at the same time. */
  atOnce: number;
};
type Env = {
  LOADER: WorkerLoader;
  TOKEN: string;
  CONNECTION: DurableObjectNamespace<Connection>;
};
const text = (value: unknown) =>
  value instanceof Uint8Array ? new TextDecoder().decode(value) : JSON.stringify(value);
const MAIN = { branch: null };
const CHAT = { branch: "chat" };

/** One connection, with its own queue of changes. */
export class Connection extends DurableObject<Env> {
  readonly #submitted: HostState["submitted"] = [];
  #binding: PinnedBinding | undefined;
  #made: ReturnType<typeof createWorkersGate> | undefined;

  /** A connection covers the same thing for good, so a test that asks for another uses its own. */
  #gate(binding = this.#binding!) {
    if (this.#made && JSON.stringify(binding) !== JSON.stringify(this.#binding)) this.#made = undefined;
    this.#binding = binding;
    return (this.#made ??= createWorkersGate({
      storage: this.ctx.storage,
      binding,
      connect: async () => ({ token: this.env.TOKEN, generation: "generation-1" }),
      fetchAs: async (_, request) => fetch(request),
      isConnected: async () => true,
      isSignIn: async () => true,
      inTurn: (run) => run(),
    }));
  }

  /** One session's queue. What was submitted outlives it, as in the Workshop. */
  #queue(refuseObservations = false) {
    return Object.assign(new FakeQueue(), { submitted: this.#submitted, refuseObservations });
  }

  async run(request: HostRequest) {
    const { script, binding, denyReads = false, code, timeoutMs } = request;
    const queue = this.#queue(denyReads);
    const answers: Promise<Response>[] = [];
    let gateCalls = 0;
    const deadlines: (number | undefined)[] = [];
    let active = 0;
    let atOnce = 0;
    const session = await this.#gate(binding).open(stub(queue), {
      branch: CHAT,
      canAsk: true,
    });
    let result;
    try {
      result = await runScript({
        loader: this.env.LOADER,
        isolateModules: code
          ? { "isolate.js": code }
          : (JSON.parse(isolateModules) as Record<string, string>),
        script,
        timeoutMs,
        accountId: binding.accountId,
        gate: (outgoing, deadline) => {
          gateCalls += 1;
          deadlines.push(deadline);
          active += 1;
          atOnce = Math.max(atOnce, active);
          const answer = session.fetch(outgoing, deadline).finally(() => (active -= 1));
          answers.push(answer);
          return answer;
        },
      });
    } finally {
      session[Symbol.dispose]();
    }
    // A read can outlast its script, and must be seen to record nothing.
    await Promise.allSettled(answers);
    // Stored files, so a test can tell they are gone.
    const keys = [...this.ctx.storage.kv.list({ prefix: "http-gate-file-allocation:" })];
    const files = keys.filter(([key]) => !key.endsWith(":totalBytes")).length;
    return { ...result, observations: queue.observations, submitted: this.#submitted, files, gateCalls, deadlines, atOnce };
  }

  reject(action: number) {
    return this.#gate().rejectAction(action);
  }
  approve(actions: number[]) {
    return this.#gate().applyActions(CHAT, actions);
  }
  async preview(anchor: string) {
    const shown = await this.#gate().preview(stub(this.#queue()), MAIN, anchor);
    return { shown, stored: [...this.ctx.storage.kv.list()].map(([, value]) => text(value)).join("\n") };
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const body = await request.json<HostRequest & { actions: number[]; action: number; anchor: string }>();
    const connection = env.CONNECTION.getByName(body.connection);
    switch (new URL(request.url).pathname) {
      case "/approve":
        return Response.json(await connection.approve(body.actions));
      case "/preview":
        return Response.json(await connection.preview(body.anchor));
      case "/reject":
        return Response.json((await connection.reject(body.action)) ?? {});
    }
    ctx.waitUntil(new Promise((resolve) => setTimeout(resolve, body.lingerMs ?? 0)));
    return Response.json(await connection.run(body));
  },
};
