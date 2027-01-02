// `cf` uploads Worker code with its bundled undici, which opens sockets, and a script's isolate has
// none. undici lets its host replace what carries its requests, so they go where `fetch` goes: to
// the gate. Without this, `cf workers versions create` fails to connect.

import { streamOf } from "./streams";

/** The symbol undici 7 and later publish for this. `pnpm conformance` fails if `cf` moves past it. */
const DISPATCHER = Symbol.for("undici.globalDispatcher.2");

type Request = {
  origin: string | URL;
  path: string;
  method: string;
  /** Plain pairs, or undici's own record that keeps the spelling of each name. */
  headers?: Record<string, string | { name: string; value: string }>;
  body?: string | Uint8Array | AsyncIterable<Uint8Array> | null;
};

/** What undici passes along with each event. Nothing here can pause, since answers arrive whole. */
class Controller {
  aborted = false;
  paused = false;
  reason: unknown;
  rawHeaders: string[] = [];
  #stop = new AbortController();
  signal = this.#stop.signal;
  pause() {}
  resume() {}
  abort(reason: unknown) {
    this.aborted = true;
    this.reason = reason;
    this.#stop.abort(reason);
  }
}

type Handler = {
  onRequestStart?(controller: Controller, context: null): void;
  onResponseStarted?(): void;
  onResponseStart?(
    controller: Controller,
    status: number,
    headers: Record<string, string>,
    statusText: string,
  ): void;
  onResponseData?(controller: Controller, chunk: Uint8Array): void;
  onResponseEnd?(controller: Controller, trailers: object): void;
  onResponseError?(controller: Controller, error: unknown): void;
};

/** A form arrives in pieces. They go on as they come, so that an upload is not held twice here. */
function bodyOf(body: Request["body"]): BodyInit | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string" || body instanceof Uint8Array) return body as BodyInit;
  return streamOf(body);
}

async function carry(request: Request, handler: Handler, controller: Controller) {
  handler.onRequestStart?.(controller, null);
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (typeof value === "string") headers.set(name, value);
    else headers.set(value.name, value.value);
  }
  const response = await fetch(new URL(request.path, request.origin), {
    method: request.method,
    headers,
    body: bodyOf(request.body),
    redirect: "manual",
    signal: controller.signal,
  });
  const answer = Object.fromEntries(response.headers);
  controller.rawHeaders = Object.entries(answer).flat();
  handler.onResponseStarted?.();
  handler.onResponseStart?.(controller, response.status, answer, response.statusText);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 0) handler.onResponseData?.(controller, bytes);
  handler.onResponseEnd?.(controller, {});
}

export function sendUndiciThroughFetch(): void {
  const dispatcher = {
    dispatch(request: Request, handler: Handler): boolean {
      const controller = new Controller();
      carry(request, handler, controller).catch((error: unknown) =>
        handler.onResponseError?.(controller, error),
      );
      return true;
    },
  };
  // Assigned, because undici has defined it by now and only its value can change.
  (globalThis as { [DISPATCHER]?: typeof dispatcher })[DISPATCHER] = dispatcher;
}
