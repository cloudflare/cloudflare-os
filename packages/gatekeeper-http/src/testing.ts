/**
 * In-memory test helpers for driving an HTTP gate outside a Worker.
 */

import type { RpcStub } from "cloudflare:workers";
import type { ActionDescription, ApprovalQueue, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { ActionFileStorage } from "@gadgets/gatekeeper-kit/action-files";
import type { JsonSchema } from "./schema";

/** The compiler's `routes.testing.json`. */
export type TestingRoutes = {
  definitions: Record<string, JsonSchema>;
  responses: Record<string, JsonSchema>;
  denied: string[];
};

/** Durable Object storage in memory, for a gate outside a Worker. */
export function memoryStorage(): ActionFileStorage {
  const values = new Map<string, unknown>();
  return {
    transactionSync: run => run(),
    kv: {
      get: <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
      put: (key, value) => void values.set(key, structuredClone(value)),
      delete: (key) => void values.delete(key),
      list: <T>({ prefix, startAfter, end, limit }: { prefix: string; startAfter?: string; end?: string; limit?: number }) =>
        [...values].filter(([key]) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter)
          && (end === undefined || key < end)).toSorted(([a], [b]) => (a < b ? -1 : 1)).slice(0, limit)
          .map(([key, value]) => [key, structuredClone(value)] as [string, T]),
    },
  };
}

/** The Workshop's side of a session: it accepts everything until a test tells it not to. */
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
    return this.submitted.some(action => action.id === id);
  }
  async requireLive(): Promise<void> { if (this.stopped) throw new Error("The user stopped this turn."); }
  stub(): RpcStub<ApprovalQueue> {
    return Object.assign(Object.create(this) as object, { [Symbol.dispose]: () => {} }) as unknown as RpcStub<ApprovalQueue>;
  }
}
