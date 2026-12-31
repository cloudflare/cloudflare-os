import { AsyncLocalStorage } from "node:async_hooks";

/** Requests a script has left. One gate serves every script, and hands `fetch` nothing of which. */
export const budgets = new AsyncLocalStorage<{ left: number }>();
