/** The one place a credential joins a request. */

import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { scrub } from "./redact";

/** Nothing reached the provider, for a reason the caller is told. */
export class NotSent extends Error {}

/**
 * One sign-in, as a single read of the stored credentials gives it. `headers` and `generation` have
 * to come from that same read: a change is sent only under the sign-in it was asked under.
 */
export type Connection = {
  /** Names the sign-in, and changes when the user disconnects or signs in again. */
  generation: string;
  /** Sent with every request, over whatever the caller gave: `Authorization`, and an API version. */
  headers: Readonly<Record<string, string>>;
  /** What must never reach a caller, such as the access token. */
  secrets: readonly string[];
  /** Overrides the policy's, for a provider with regions or a self-hosted server. */
  baseUrl?: string;
  /** Told of a 401, so the account can refresh or ask for a reconnect. */
  rejected?(): Promise<void>;
};

/** Sends a request. The kit has no other way out, so a test can stand in for the provider here. */
export type Fetch = (request: Request) => Promise<Response>;

export type Outgoing = { method: string; url: string; body?: BodyInit; contentType?: string; accept?: string };

/** The most of an answer to hold. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** What came back. `text` is `undefined` when it was over the limit, which does not mean it failed. */
export type Answer = { status: number; headers: Headers; text: string | undefined };

/** Sends one request with the credentials, once, and returns the answer without any echo of them. */
export async function send(out: Outgoing, connection: Connection, fetch: Fetch): Promise<Answer> {
  // Built here rather than copied from the caller, whose own headers could override the method or
  // name another tenant.
  const headers = new Headers({ accept: out.accept ?? "application/json" });
  for (const [name, value] of Object.entries(connection.headers)) headers.set(name, value);
  // The type belongs to the body, which was approved with it. `fetch` writes that of a form itself.
  if (out.body !== undefined) headers.delete("content-type");
  if (out.contentType) headers.set("content-type", out.contentType);
  // Following a redirect would send the credentials wherever it points.
  const response = await fetch(new Request(out.url, {
    method: out.method, headers, body: out.body, redirect: "manual",
  }));
  // The answer stands whether or not the account could be told: a change that got a 401 was refused.
  if (response.status === 401) await connection.rejected?.().catch(() => {});
  const safeHeaders = new Headers(response.headers);
  for (const [name, value] of response.headers) {
    if (scrub(value, connection.secrets) !== value) safeHeaders.delete(name);
  }
  try {
    const bytes = await readBytesCapped(response, MAX_RESPONSE_BYTES);
    const text = clean(new TextDecoder().decode(bytes), connection.secrets);
    return { status: response.status, headers: safeHeaders, text };
  } catch (error) {
    if (!(error instanceof ResponseTooLargeError)) throw error;
    return { status: response.status, headers: safeHeaders, text: undefined };
  }
}

/** Whether the provider refused for now, having done nothing. Some say so with a 403, in a header or only in words. */
export const isLimited = ({ status, headers, text = "" }: Answer): boolean => status === 429 || (status === 403 && (
  headers.has("retry-after") || /rate limit/i.test(text)
  || ["x-ratelimit-remaining", "ratelimit-remaining"].some(name => headers.get(name) === "0")));

/**
 * Whether the provider says there is no such item, or none for this account. Taking a rate limit for
 * that would drop an approved change that only had to wait.
 */
export const saysMissing = (answer: Answer): boolean =>
  answer.status === 404 || answer.status === 410 || (answer.status === 403 && !isLimited(answer));

/** Removes the credentials from an answer, also where its JSON spells them with escapes. */
function clean(answer: string, secrets: readonly string[]): string {
  const text = scrub(answer, secrets);
  if (!text.includes("\\")) return text;
  try {
    const plain = JSON.stringify(JSON.parse(text));
    const scrubbed = scrub(plain, secrets);
    // Written out anew only when there was one to remove, since that can change how a number reads.
    return scrubbed === plain ? text : scrubbed;
  } catch {
    return text;
  }
}

/** Follows one redirect to a host on the list, without the credentials. Undefined when it leads elsewhere. */
export async function follow(
  location: string | null, hosts: readonly string[], connection: Connection, fetch: Fetch,
): Promise<Answer | undefined> {
  const url = location === null ? null : URL.parse(location);
  const listed = url?.protocol === "https:" && url.port === "" && url.username === "" && url.password === ""
    && hosts.some(host => host.startsWith("*.") ? url.hostname.endsWith(host.slice(1)) : url.hostname === host);
  if (!listed) return undefined;
  return send({ method: "GET", url: url.href, accept: "text/plain, */*;q=0.5" },
    { generation: connection.generation, headers: {}, secrets: connection.secrets }, fetch);
}

/** The URL a connection's paths are under, without a trailing slash. */
export const baseOf = (connection: Connection, baseUrl: string): string =>
  (connection.baseUrl ?? baseUrl).replace(/\/$/, "");
