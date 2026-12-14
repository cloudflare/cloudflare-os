// A setup file of the `gadgets` project: clears, once a test file is done, every timer it left
// set. A gadget module is started once per file and, like the page it runs in, never stops -- a
// debounced focus report or save may still be pending when the file's last test returns. Without
// this, such a timer fires after the jsdom environment is torn down and fails the run with an
// unhandled `ReferenceError: window is not defined`, whenever the worker happens to outlive it.
import { afterAll } from "vitest";

const pending = new Set<ReturnType<typeof setTimeout>>();
const real = { setTimeout, clearTimeout, setInterval, clearInterval };

// Through `globalThis`, so `vi.useFakeTimers()` fakes these and `vi.useRealTimers()` puts them back.
Object.assign(globalThis, {
  setTimeout: Object.assign((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = real.setTimeout((...a: unknown[]) => {
      pending.delete(timer);
      callback(...a);
    }, ms, ...args);
    pending.add(timer);
    return timer;
  }, real.setTimeout),
  clearTimeout: (timer?: ReturnType<typeof setTimeout>) => {
    if (timer !== undefined) pending.delete(timer);
    real.clearTimeout(timer);
  },
  setInterval: Object.assign((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const timer = real.setInterval(callback, ms, ...args);
    pending.add(timer);
    return timer;
  }, real.setInterval),
  clearInterval: (timer?: ReturnType<typeof setInterval>) => {
    if (timer !== undefined) pending.delete(timer);
    real.clearInterval(timer);
  },
});

afterAll(() => {
  // clearTimeout clears an interval too, and the reverse.
  for (const timer of pending) real.clearTimeout(timer);
  pending.clear();
});
