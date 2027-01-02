// What a gate needs from a Durable Object and the Workshop, in memory.

import type { ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import type {
  ActionDescription,
  ApprovalQueue,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { RpcStub, RpcTarget } from "cloudflare:workers";

type List = { prefix?: string; startAfter?: string; end?: string; limit?: number };

/** Durable Object storage. Values are copied in and out, as a real one does. */
export function memoryStorage(): ActionFileStorage {
  const values = new Map<string, unknown>();
  return {
    transactionSync: <T>(run: () => T) => run(),
    kv: {
      get: <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
      put: (key: string, value: unknown) => void values.set(key, structuredClone(value)),
      delete: (key: string) => values.delete(key),
      list: <T>({ prefix = "", startAfter, end, limit }: List = {}) =>
        [...values]
          .filter(
            ([key]) =>
              key.startsWith(prefix) &&
              (startAfter === undefined || key > startAfter) &&
              (end === undefined || key < end),
          )
          .toSorted(([a], [b]) => (a < b ? -1 : 1))
          .slice(0, limit)
          .map(([key, value]) => [key, structuredClone(value)] as [string, T]),
    },
  } as ActionFileStorage;
}

/** The Workshop's side of a session: accepts everything until a test tells it not to. */
export class FakeQueue {
  readonly observations: ObservationDescription[] = [];
  readonly submitted: { id: number; description: ActionDescription }[] = [];
  refuseObservations = false;
  stopped = false;
  /** Keeps each action and loses every answer about it. */
  losing = false;

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (this.refuseObservations) throw new Error("Refused by the workspace.");
    this.observations.push(description);
  }

  async submitAction(id: number, description: ActionDescription): Promise<void> {
    this.submitted.push({ id, description });
    if (this.losing) throw new Error("The connection was lost.");
  }

  async holdsAction(id: number): Promise<boolean> {
    if (this.losing) throw new Error("The connection was lost.");
    return this.submitted.some((action) => action.id === id);
  }

  /** What the sessions of this queue wait on, each until its session ends. */
  readonly watchers = new Set<Disposable>();

  async watchSession(watcher: RpcTarget & Disposable): Promise<Disposable> {
    this.watchers.add(watcher);
    return { [Symbol.dispose]: () => void this.watchers.delete(watcher) };
  }

  /** The user presses Stop. */
  stop(): void {
    this.stopped = true;
    for (const watcher of this.watchers) watcher[Symbol.dispose]();
    this.watchers.clear();
  }

  async requireLive(): Promise<void> {
    if (this.stopped) throw new Error("The user stopped this turn.");
  }

  stub(): RpcStub<ApprovalQueue> {
    return Object.assign(Object.create(this) as object, {
      [Symbol.dispose]: () => {},
    }) as unknown as RpcStub<ApprovalQueue>;
  }
}
