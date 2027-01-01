// Answers a script gets, in Cloudflare's own envelope.

import {
  buildDescription,
  type RenderedDescription,
} from "@gadgets/gatekeeper-kit/action-description";
import { HTTPException } from "hono/http-exception";
import { errorsOf, type Answer } from "./api";
import type { Json } from "./json.ts";
import type { PinnedBinding } from "./resources";

/** What a script may know of the headers of any answer. */
const PASSED_ON = ["retry-after", "ratelimit", "ratelimit-policy"];

/** Answers in Cloudflare's own envelope, so `cf` prints the message as an API error. */
export const notDone = (status: number, message: string) =>
  Response.json(
    { success: false, errors: [{ code: status, message }], messages: [], result: null },
    { status },
  );

/** Not 403, for which `cf` suggests checking the token, nor one that it or `curl --retry` repeats. */
export const REFUSED = 422;
/** Answers as Cloudflare does. `data` has at least a `result`. */
export const done = (data: Json, headers?: Headers) =>
  Response.json({ success: true, errors: [], messages: [], ...data }, { headers });
export const unclear = () =>
  notDone(REFUSED, "The request or its answer could not be checked, sent or shown. Try again.");
export const tooLarge = () =>
  notDone(413, "Nothing was shown: the answer is too large. Ask for less at a time.");
export const refused = (why: string) => notDone(REFUSED, `Not sent: ${why}`);

/** Ends a request with this answer, from anywhere under a route. */
export const stop = (response: Response): never => {
  throw new HTTPException(response.status as 400, { res: response });
};

/**
 * A connection to one Worker learns no counts. They fall with each page of logs that is read and
 * left out because another Worker wrote it, so they would tell how many there are.
 */
export function passedOn({ headers }: Answer, { worker }: PinnedBinding): Headers {
  const names = worker === undefined ? PASSED_ON : ["retry-after"];
  return new Headers(
    names.flatMap((name) => {
      const value = headers.get(name);
      return value === null ? [] : [[name, value] as [string, string]];
    }),
  );
}

/**
 * A request's body as it arrives. Reading it past `limit` throws the answer that says so. It ends
 * with `signal`, as one that never finished would keep every later upload waiting.
 */
export function bodyOf({ body }: Request, limit: number, signal: AbortSignal): BodyInit {
  let size = 0;
  return (
    body?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(piece, controller) {
          size += piece.byteLength;
          if (size > limit)
            stop(notDone(413, `Not sent: this request can hold at most ${limit} bytes.`));
          controller.enqueue(piece);
        },
      }),
      { signal },
    ) ?? new Uint8Array()
  );
}

/** The card of a read. Filter values stay out, as they can hold customer data. */
export function describeRead(
  request: Request,
  body: Json | undefined,
  status?: number,
): RenderedDescription {
  const url = new URL(request.url);
  const names = [...new Set(url.searchParams.keys())];
  const card = buildDescription("This only reads. Nothing was changed.").inline(
    "Request",
    `${request.method} ${url.pathname}`,
  );
  if (status) card.inline("Response", `HTTP ${status}`);
  if (names.length) card.inline("Query fields", names.join(", "));
  if (body) card.inline("Body size", `${JSON.stringify(body).length} characters`);
  return card.finish();
}

/** What a script gets when Cloudflare did not do what it asked, in words that `cf` prints. */
export function failureOf(answer: Answer, binding: PinnedBinding): Response | undefined {
  const { status, bytes } = answer;
  if (status >= 200 && status < 300) return bytes ? undefined : tooLarge();
  if (status < 400)
    return notDone(REFUSED, "Cloudflare's API answered with a redirect, which is not followed.");
  const errors = errorsOf(answer);
  const given = errors.length
    ? errors
    : [{ code: status, message: `Cloudflare answered HTTP ${status}.` }];
  return Response.json(
    { success: false, errors: given, messages: [], result: null },
    { status, headers: passedOn(answer, binding) },
  );
}
