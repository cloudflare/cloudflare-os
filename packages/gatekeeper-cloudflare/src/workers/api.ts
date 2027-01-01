// The one place a request leaves for Cloudflare, and the token joins it.

import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import type { Connection } from "./connection";
import { isJson, parse } from "./json.ts";
import { API_BASE_PATH, API_ORIGIN } from "./policy";
import { withoutContents, type SinkOf } from "./version-files";

/** Nothing reached Cloudflare, for a reason the script is told. The message is the reason alone. */
export class NotSent extends Error {}

/** The most of an answer to hold. A log search or a Worker's code can be far larger. */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** What came back, without the token. `bytes` is undefined when there were too many. */
export type Answer = { status: number; headers: Headers; bytes: Uint8Array | undefined };

/** Sends a request and leaves its answer unread. `path` is below the API's base. */
export const open = (
  { token, fetch }: Connection,
  method: string,
  path: string,
  body?: string | ReadableStream<Uint8Array>,
  client?: string,
) =>
  fetch(
    new Request(`${API_ORIGIN}${API_BASE_PATH}${path}`, {
      method,
      headers: {
        accept: "application/json, */*;q=0.1",
        authorization: `Bearer ${token}`,
          // Cloudflare notes what changed a Worker last, and `cf` refuses to upload over a change that
        // something else made. So a change `cf` asked for has to arrive as `cf`'s own.
        ...(client !== undefined && { "user-agent": client }),
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      // Following a redirect would send the token wherever it points.
      redirect: "manual",
      // A stream can be sent only if it is said that the answer comes after it.
      ...(body !== undefined && { body, duplex: "half" }),
    }),
  );

/** Sends a request once, and returns the answer without any echo of the token. */
export const send = async (
  connection: Connection,
  method: string,
  path: string,
  body?: string,
): Promise<Answer> => answerOf(await open(connection, method, path, body), connection);

/** Reads an answer, without any echo of the token. */
export async function answerOf(response: Response, { token }: Connection): Promise<Answer> {
  const { status } = response;
  const headers = new Headers(response.headers);
  for (const [name, value] of response.headers) {
    // Outside quotes a header is not JSON, so its escapes are undone here rather than parsed.
    const plain = value.replace(/\\(?:u([0-9a-f]{4})|(.))/gi, (_, hex?: string, char?: string) =>
      hex === undefined ? char! : String.fromCharCode(parseInt(hex, 16)),
    );
    if ([value, plain].some((spelling) => scrub(spelling, token) !== spelling))
      headers.delete(name);
  }
  try {
    const bytes = await readBytesCapped(response, MAX_RESPONSE_BYTES);
    const text = new TextDecoder().decode(bytes);
    const clean = withoutToken(text, token);
    // As they came unless the token was in them, since text cannot hold every file's bytes.
    return { status, headers, bytes: clean === text ? bytes : new TextEncoder().encode(clean) };
  } catch (error) {
    // What a refusal said may be lost, but its status is known.
    if (response.ok && !(error instanceof ResponseTooLargeError)) throw error;
    return { status, headers, bytes: undefined };
  }
}

/** Removes the token from text, in the forms an echo would give it. */
function scrub(text: string, token: string): string {
  const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(token)));
  for (const form of [
    token,
    JSON.stringify(token).slice(1, -1),
    encodeURIComponent(token),
    base64,
  ]) {
    text = text.replaceAll(form, "[credential removed]");
  }
  return text;
}

/** As `scrub`, and also where JSON spells the token with escapes. */
function withoutToken(answer: string, token: string): string {
  const text = scrub(answer, token);
  const parsed = text.includes("\\") ? parse(text) : undefined;
  if (parsed === undefined) return text;
  const plain = JSON.stringify(parsed);
  const scrubbed = scrub(plain, token);
  // Written out anew only when there was one to remove, since that can change how a number reads.
  return scrubbed === plain ? text : scrubbed;
}

/**
 * Cloudflare's own explanation of a refusal, when it sent one. `cf` acts on the code: 10007 on a
 * 404 is a Worker that is not there. The rest of the answer can hold values, and is left out.
 */
export function errorsOf({ bytes }: Answer): { code: number; message: string }[] {
  const body = parse(bytes);
  const errors = isJson(body) && Array.isArray(body.errors) ? body.errors : [];
  return errors.flatMap((error) =>
    typeof error?.code === "number" && typeof error.message === "string"
      ? [{ code: error.code, message: error.message }]
      : [],
  );
}

/** Cloudflare has nothing at a path. Any other failure does not say whether it has. */
export class NotFound extends Error {}

/** Reads the `result` of a path. What it holds is not for the script, and nor is why it failed. */
export type ReadCloudflare = (
  path: string,
  /** For a version read with its files: takes their contents, which are then not in the result. */
  sinkOf?: SinkOf,
) => Promise<unknown>;

export const reader =
  (connection: Connection): ReadCloudflare =>
  async (path, sinkOf) => {
    const response = await open(connection, "GET", path);
    const { status, bytes } = await answerOf(
      sinkOf && response.ok && response.body
        ? // Without its headers, whose length counts the files and is more than an answer may be.
          new Response(withoutContents(response.body, sinkOf), { status: response.status })
        : response,
      connection,
    );
    const body = parse(bytes);
    if (status === 404) throw new NotFound("Cloudflare has nothing there.");
    if (status !== 200 || !isJson(body))
      throw new Error(`Cloudflare answered a check with HTTP ${status}.`);
    return body.result;
  };
