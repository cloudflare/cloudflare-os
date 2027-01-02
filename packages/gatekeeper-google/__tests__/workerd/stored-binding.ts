// A binding of any of the Google gatekeepers over storage a test writes by its literal keys, with
// Google faked at the fetch layer.

import {env, RpcStub} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {afterEach, beforeEach, vi} from "vitest";
import type {ActionKind, ApprovalQueue, BranchView} from "@gadgets/workshop-shared/gatekeeper";
import {RecordingQueue, type Step} from "@gadgets/gatekeeper-kit/testing";
import * as google from "../../src/google";
import type {ProviderFake} from "../slides-provider";
import {TestGitCache} from "../test-git-cache";
import type {TestHooks} from "./worker";

const testEnv = env as unknown as {
  TestHooks: DurableObjectNamespace<TestHooks>;
  UserAccount: DurableObjectNamespace<google.UserAccount>;
};

export type Rows = Record<string, unknown>;
type ClassName = {[K in keyof typeof google]: K extends `${string}GatekeeperImpl` ? K : never}[keyof typeof google];

/** Installed on each class, since a facet's storage is reached only through the object itself. */
type Seeded = {testSeed(rows: Rows): void; testRows(): Rows};
for (const [name, exported] of Object.entries(google)) {
  if (!name.endsWith("GatekeeperImpl")) continue;
  Object.assign((exported as {prototype: object}).prototype, {
    testSeed(this: {ctx: DurableObjectState}, rows: Rows) {
      for (const [key, value] of Object.entries(rows)) this.ctx.storage.kv.put(key, value);
    },
    testRows(this: {ctx: DurableObjectState}) {
      return Object.fromEntries(this.ctx.storage.kv.list());
    },
  });
}

class Queue extends RecordingQueue {
  async requireLive(): Promise<void> {}
  async getBranch(): Promise<BranchView> {
    return {branch: null};
  }
}

/**
 * Google, answering each request by its method and address without its query: JSON, nothing, a
 * refusal, or a response made for it.
 */
export let routes: Record<string, object | null | {refuse: number} | ((request: Request) => Response)>;
/** What answers a request `routes` does not. */
export let fakes: ProviderFake[];
/** Every write `routes` answered, its body parsed when it is JSON. */
export let writes: {request: string; body?: unknown}[];

beforeEach(() => {
  writes = [];
  fakes = [];
  routes = {"GET www.googleapis.com/oauth2/v3/userinfo": {sub: "1001", name: "Ada", email: "ada@example.com"}};
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const address = `${request.method} ${url.host}${url.pathname}`;
    if (!(address in routes)) {
      for (const fake of fakes) {
        const answer = await fake.handle(request.clone());
        if (answer) return answer;
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    }
    if (request.method !== "GET") {
      const text = await request.clone().text();
      const body = text.startsWith("{") ? JSON.parse(text) : text;
      writes.push({request: `${request.method} ${url.pathname}${url.search}`, ...(text ? {body} : {})});
    }
    const answer = routes[address];
    if (typeof answer === "function") return answer(request);
    if (answer === null) return new Response(null, {status: 204});
    return Response.json(answer, {status: "refuse" in answer ? answer.refuse as number : 200});
  });
});

afterEach(() => vi.unstubAllGlobals());

const SCOPES = ["tasks", "chat.messages", "calendar", "drive", "bigquery"]
  .map(scope => `https://www.googleapis.com/auth/${scope}`);

/** The connected account, as stored by its literal keys. */
async function account(): Promise<string> {
  const id = testEnv.UserAccount.newUniqueId();
  await runInDurableObject(testEnv.UserAccount.get(id), (_instance: unknown, {storage}: DurableObjectState) => {
    for (const [key, value] of Object.entries({
      refreshToken: "refresh", accessToken: {token: "access", expires: new Date(Date.now() + 3_600_000)},
      credentialsId: "credentials-1", grantedScopes: SCOPES,
      grantedResources: ["https://tasks.google.com/#", "https://tasks.google.com/#list/:listId", "https://drive.google.com/drive/my-drive"],
    })) storage.kv.put(key, value);
  });
  return id.toString();
}

type Exports = Record<string, (options: {props: object}) => unknown>;

/** A binding of `className` with `props` over the account, holding `rows` from before it started. */
export async function binding(className: ClassName, props: object, rows: Rows = {}) {
  const host = testEnv.TestHooks.get(testEnv.TestHooks.newUniqueId());
  const bound = {userObjectId: await account(), ...props};
  /** Runs `use` over the binding's facet, returning its value, or the message it threw. */
  const run = <T>(use: (gatekeeper: any, exports: Exports) => Promise<T>): Promise<{value?: T; error?: string}> =>
    runInDurableObject(host, async (_instance: unknown, state: DurableObjectState) => {
      const exports = state.exports as unknown as Exports;
      const gatekeeper = state.facets.get("gatekeeper", () => ({class: exports[className]!({props: bound}) as DurableObjectClass}));
      try {
        return {value: await use(gatekeeper, exports)};
      } catch (error) {
        return {error: (error as Error).message};
      }
    });
  const seed = async (added: Rows) => {
    await run((gatekeeper: Seeded) => gatekeeper.testSeed(added) as never);
    // So the object starts over what is stored, as it does once a deployment replaces it.
    await runInDurableObject(host, (_instance: unknown, state: DurableObjectState) =>
      state.facets.abort("gatekeeper", new Error("test: restart")));
  };
  await seed(rows);
  /**
   * Calls each of `steps` on what the one before returned, starting with a session, and answers
   * with `result` of the last and of what was queued. A step `["message"]` takes the capability an
   * entry comes with.
   */
  const session = (steps: Step[], result: (last: any, queue: Queue) => unknown) => run(async gatekeeper => {
    const recorder = new Queue();
    using queue = new RpcStub(recorder as unknown as ApprovalQueue);
    const opened: any[] = [await gatekeeper.startSession(queue, {branch: null})];
    try {
      for (const [method, ...args] of steps) {
        const from = opened.at(-1);
        opened.push(method === "message" ? from.message : await from[method](...args));
      }
      return result(opened.at(-1), recorder);
    } finally {
      for (const each of opened.toReversed()) each?.[Symbol.dispose]?.();
    }
  }).then(({value, error}) => error ?? value);
  const listed = className === "GoogleTasksGatekeeperImpl";
  return {
    seed,
    rows: async () => (await run((gatekeeper: Seeded) => gatekeeper.testRows() as never)).value as unknown as Rows,
    /** What the last of `steps` returned, a page of entries as what each says of itself. */
    read: (...steps: Step[]) => session(steps, last =>
      structuredClone(Array.isArray(last) ? last.map(entry => entry.info ?? entry) : last)),
    /** The verdict on each action `steps` queued. */
    queued: (...steps: Step[]) => session(steps, (_last, {submitted}) =>
      submitted.map(({description: {actionKind, autoApprovable}}) => ({...actionKind, autoApprovable}))),
    /** Undefined once applied, or the message it was refused with. */
    apply: (id: number) => run(async gatekeeper => {
      using cache = new RpcStub(new TestGitCache());
      if (!listed) return void await gatekeeper.applyAction(id, cache);
      const {failed} = await gatekeeper.applyActions({branch: null}, [id], cache);
      if (failed) throw new Error(JSON.stringify(failed));
    }).then(({error}) => error),
    reject: (id: number) => run(gatekeeper => gatekeeper.rejectAction(id)).then(({error}) => error),
    revert: (id: number) => run<{message?: string} | undefined>(gatekeeper => gatekeeper.revertAction(id))
      .then(({value, error}) => error ?? value?.message),
    card: (id: number) => run<string | null>(gatekeeper => gatekeeper.renderActionCard(id, {}))
      .then(({value, error}) => error ?? value),
    /** Admits an observer with an account of their own, or gives the message it was refused with. */
    observe: async (id: string) => {
      const userObjectId = await account();
      const {error} = await run((gatekeeper, exports) =>
        gatekeeper.addObserver(id, exports.GoogleVerifier!({props: {userObjectId}})));
      return error;
    },
    kinds: () => run<ActionKind[]>(gatekeeper => gatekeeper.getAutoApprovableActions())
      .then(({value, error}) => error ?? value),
  };
}
