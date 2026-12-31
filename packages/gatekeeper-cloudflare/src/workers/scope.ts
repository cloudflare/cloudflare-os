import { AsyncLocalStorage } from "node:async_hooks";
import type { NotSent } from "@gadgets/gatekeeper-http";

/**
 * What the code that is running may do. One gate serves every script of a connection, and it hands
 * neither its policy nor its `fetch` anything that says which script, or which approval, is asking.
 */
export type Scope = {
  /** Set while approved changes are sent: why the account would not send one. */
  applying?: { stopped?: NotSent };
  /** Requests a script has left. */
  budget?: { left: number };
};

const storage = new AsyncLocalStorage<Scope>();

export const scope = (): Scope => storage.getStore() ?? {};
export const within = <T>(added: Scope, run: () => T): T => storage.run({ ...scope(), ...added }, run);
