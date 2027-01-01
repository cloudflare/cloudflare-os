// The shell's only route to the network. It decides what a script's request may read or change,
// tells the user what was read, and answers as Cloudflare would.

import { sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import type { ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import type {
  ApplyActionsResult,
  ApprovalQueue,
  BranchView,
} from "@gadgets/workshop-shared/gatekeeper";
import { RpcTarget, type RpcStub } from "cloudflare:workers";
import { bindingsFor, type Report, type Sender } from "./access";
import { NotSent } from "./api";
import { refused, unclear } from "./answers";
import { app } from "./app";
import { createChanges, type DeploymentMarks } from "./changes";
import type { ChangePreview } from "./compare";
import { Lapsed, Replaced, sent, type Connection, type FetchAs, type SignIn } from "./connection";
import { subresourceId, type PinnedBinding } from "./resources";

export type WorkersGateOptions = DeploymentMarks & {
  storage: ActionFileStorage;
  binding: PinnedBinding;
  /** The account's sign-in, or null when none works. */
  connect(): Promise<SignIn | null>;
  /** Sends a request if `generation` is still the account's sign-in. */
  fetchAs(generation: string, request: Request): ReturnType<FetchAs>;
  /** Whether the account is still connected, even if its sign-in no longer works. */
  isConnected(): Promise<boolean>;
  /** Runs one batch of approved changes to a Worker at a time, whoever signed in to send it. */
  inTurn(workerId: string, run: () => Promise<void>): Promise<void>;
};

/** Cloudflare allows a user 1200 requests in 5 minutes, across everything they have open. */
export const MAX_REQUESTS = 300;

/** `fetch` asks for no change once `deadline` has passed, in milliseconds since 1970. */
export type WorkersSession = {
  fetch(request: Request, deadline?: number, sender?: Sender): Promise<Response>;
} & Disposable;
export type WorkersGate = ReturnType<typeof createWorkersGate>;

/** Calls `end` once the Workshop lets go of it, as it does when a session it watches is over. */
class Watcher extends RpcTarget {
  readonly #end: () => void;

  constructor(end: () => void) {
    super();
    this.#end = end;
  }

  [Symbol.dispose](): void {
    this.#end();
  }
}

/** The gate of one connection. Create it once per Durable Object: two would queue the same change twice. */
export function createWorkersGate(options: WorkersGateOptions) {
  const { storage, binding, connect, fetchAs, startDeployment, settleDeployment } = options;
  const { accountId, workerId } = binding;

  /**
   * The account under its present sign-in. One that is disconnected has no sign-in to wait for, so
   * it counts as another one: a change asked for before can never be approved.
   */
  async function connection(): Promise<Connection> {
    const signIn = await connect();
    if (signIn)
      return {
        ...signIn,
        fetch: async (request) => sent(await fetchAs(signIn.generation, request)),
      };
    if (await options.isConnected()) throw new Lapsed();
    return {
      token: "",
      generation: "disconnected",
      fetch: async () => {
        throw new Replaced();
      },
    };
  }

  const changes = createChanges({
    storage,
    binding,
    connect: connection,
    startDeployment,
    settleDeployment,
  });

  /** Seeing an account does not mean seeing every Worker in it, so each one is named. */
  const observe = (
    queue: RpcStub<ApprovalQueue>,
    { title, description, fields, workers = [], source, logs }: Report,
  ) =>
    queue.authorizeObservation({
      title: sanitizeTitle(title),
      description,
      fields,
      subresources: [
        ...new Set([
          subresourceId({ accountId, workerId }),
          ...(logs ? [subresourceId({ accountId, logs })] : []),
          ...workers.map((id) => subresourceId({ accountId, workerId: id })),
          ...(source === undefined
            ? []
            : [subresourceId({ accountId, workerId: source, source: true })]),
        ]),
      ],
    });

  const uploads = new SerialTaskQueue();
  /** Borrows `queue`, which has to outlive the session. */
  async function open(
    queue: RpcStub<ApprovalQueue>,
    { branch, canAsk }: { branch?: BranchView; canAsk: boolean },
  ): Promise<WorkersSession> {
    const signIn = await connect();
    if (!signIn) throw new Error(`${new Lapsed().message}.`);
    const { generation } = signIn;
    let left = MAX_REQUESTS;
    const ended = new AbortController();
    const end = () => ended.abort();
    // Ends with the turn too: what a script left running could otherwise read on after a Stop.
    const watch = await queue.watchSession(new Watcher(end));
    return {
      async fetch(request, deadline = Infinity, sender = undefined) {
        const hasEnded = () =>
          ended.signal.aborted || request.signal.aborted || Date.now() >= deadline;
        const requireLive = () => {
          if (hasEnded()) throw new NotSent("this session has ended");
        };
        try {
          const now = await connection();
          // A script does not go on with a sign-in made after it started.
          if (now.generation !== generation) throw new Replaced();
          const limited: Connection = {
            ...now,
            fetch: async (out) => {
              requireLive();
              if (left === 0)
                throw new NotSent(`this script used up its ${MAX_REQUESTS} requests to Cloudflare`);
              left -= 1;
              return now.fetch(out);
            },
          };
          return await app.fetch(
            request,
            bindingsFor({
              binding,
              connection: limited,
              changes: await changes.session(queue, branch, limited, hasEnded),
              canAsk,
              sender,
              uploads,
              signal: AbortSignal.any([ended.signal, request.signal]),
              async observe(report: Report) {
                requireLive();
                await observe(queue, report);
                requireLive();
              },
            }),
          );
        } catch (error) {
          if (error instanceof NotSent) return refused(`${error.message}.`);
          // The cause is not shown: it can quote what was read.
          return unclear();
        }
      },
      [Symbol.dispose]() {
        end();
        watch[Symbol.dispose]();
      },
    };
  }

  /** Compares a waiting change with what is live now, for someone who opened its card. */
  const preview = (queue: RpcStub<ApprovalQueue>, anchor: string): Promise<ChangePreview> =>
    changes.preview(anchor, (id, title) =>
      observe(queue, {
        title,
        description: "Compared with what is live. Nothing was changed.",
        workers: [id],
        source: id,
      }),
    );

  async function applyActions(branch: BranchView, all: number[]): Promise<ApplyActionsResult> {
    // One Worker's changes per call. The Workshop calls again with what is left.
    const { workerId, ids } = changes.firstTurn(all);
    if (workerId === undefined) return changes.applyActions(branch, ids);
    // Checking what is live and sending are one turn, so that two connections cannot both check and
    // then both send. If the turn is lost while these are sent, their own outcome still counts: the
    // Workshop tells the user that a call which threw may have made the change anyway.
    let applying: Promise<ApplyActionsResult> | undefined;
    let abandoned = false;
    try {
      await options.inTurn(workerId, async () => {
        if (abandoned) return;
        applying ??= changes.applyActions(branch, ids);
        await applying;
      });
    } catch {
      abandoned = true;
    }
    return (
      applying ?? {
        applied: [],
        failed: {
          action: ids[0]!,
          message: "Not sent: it could not wait its turn with other changes to this Worker. Try again.",
          retryable: true,
        },
      }
    );
  }

  const { stageActions, rejectAction, autoApprovableKinds } = changes;
  return { open, preview, applyActions, stageActions, rejectAction, autoApprovableKinds };
}
