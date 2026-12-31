/** The one place a credential joins a request. */

import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { holdsSecret, scrub } from "./redact";
import { canonical } from "./schema";

/** Nothing reached the provider, for a reason the caller is told. The message is the reason alone. */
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

/**
 * Sends a request. The kit has no other way out, so a test can stand in for the provider here.
 * `connection` is the sign-in it is sent under, whose headers it already has. The one for a redirect
 * to another host has no headers or secrets.
 */
export type Fetch = (request: Request, connection: Connection) => Promise<Response>;

export type Outgoing = { method: string; url: string; body?: BodyInit; contentType?: string; accept?: string };

/** The provider took longer than it has. What it was sent may be carried out yet. */
export class Unanswered extends Error {}

/**
 * Built here rather than copied from the caller, whose own headers could override the method or
 * name another tenant.
 */
function headersOf(out: Outgoing, connection: Connection): Headers {
  const headers = new Headers({ accept: out.accept ?? "application/json, */*;q=0.1" });
  for (const [name, value] of Object.entries(connection.headers)) headers.set(name, value);
  // The type belongs to the body, which was approved with it. `fetch` writes that of a form itself.
  if (out.body !== undefined) headers.delete("content-type");
  if (out.contentType) headers.set("content-type", out.contentType);
  return headers;
}

export async function sha256(content: Uint8Array | string): Promise<string> {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  const hash = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * What a request does, as one digest to approve it by. Read from what `send` is given, so that
 * nothing between the two can differ. A header that holds a credential is left out, since a
 * refresh changes it, and a form is taken by its parts, since each writing has its own boundary.
 */
export async function digestOf(out: Outgoing, connection: Connection): Promise<string> {
  const headers = [...headersOf(out, connection)].filter(([name, value]) =>
    !/^(proxy-)?authorization$|^cookie$/.test(name) && !holdsSecret(value, connection.secrets));
  const body = out.body instanceof FormData
    ? await Promise.all([...out.body as unknown as Iterable<[string, string | File]>].map(async ([name, part]) =>
      typeof part === "string" ? [name, part]
        : [name, part.name, part.type, await sha256(new Uint8Array(await part.arrayBuffer()))]))
    : out.body === undefined ? [] : JSON.parse(out.body as string) as unknown;
  return sha256(canonical([out.method, out.url, headers, body]));
}

/** How long a provider has to answer. Approvals wait in line, so one that never came would hold up all of them. */
const ANSWER_MS = 60_000;
/** The most of an answer to hold. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** What came back. `text` and `bytes` are `undefined` when it was over the limit, which does not mean it failed. */
export type Answer = { status: number; headers: Headers; text: string | undefined; bytes: Uint8Array | undefined };

/**
 * What the provider answered, as far as the gate passes it on: never the credentials, no header but
 * its type, its rate limits and those the route lists, and no body where one would show what the
 * gate hides. A read of text has the bytes as they came. A refusal has its JSON with the hidden
 * fields hidden, for a read only where the route sets `providerErrors`. JSON of a success is `data`.
 */
export type ProviderResponse = { status: number; headers: Readonly<Record<string, string>>; body?: Uint8Array };

const RESPONSE_HEADERS = ["retry-after", "ratelimit", "ratelimit-policy", "x-ratelimit-reset", "x-ratelimit-remaining"];

/** The headers of an answer that a caller may see: those of a rate limit, and `more`. */
export const passedHeaders = (from: Headers, more: readonly string[] = []): Record<string, string> =>
  Object.fromEntries([...RESPONSE_HEADERS, ...more].map(name => name.toLowerCase()).flatMap(name => from.has(name) ? [[name, from.get(name)!]] : []));

/** Whether a media type is JSON, by its own name or by the `+json` it ends in. */
export const isJsonType = (type: string | null): boolean => /^[^;]*[/+]json\s*(?:;|$)/i.test(type ?? "");

/** Sends one request with the credentials, once, and returns the answer without any echo of them. */
export async function send(out: Outgoing, connection: Connection, fetch: Fetch): Promise<Answer> {
  let timer!: ReturnType<typeof setTimeout>;
  // Raced, not aborted: a `fetch` that is a call to another Durable Object cannot carry a signal.
  // Each step on its own, since what an earlier one found stands: a status that came is an answer,
  // though its body or the notice of a 401 never ends.
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Unanswered("The provider did not answer in time.")), ANSWER_MS);
  });
  late.catch(() => {});
  try {
    return await exchange(out, connection, fetch, step => Promise.race([step, late]));
  } finally {
    clearTimeout(timer);
  }
}

async function exchange(
  out: Outgoing, connection: Connection, fetch: Fetch, inTime: <T>(step: Promise<T>) => Promise<T>,
): Promise<Answer> {
  const headers = headersOf(out, connection);
  // Following a redirect would send the credentials wherever it points.
  const response = await inTime(fetch(new Request(out.url, {
    method: out.method, headers, body: out.body, redirect: "manual",
  }), connection));
  if (response.status === 401 && connection.rejected) await inTime(connection.rejected()).catch(() => {});
  const safeHeaders = new Headers(response.headers);
  for (const [name, value] of response.headers) {
    if (holdsSecret(value, connection.secrets)) safeHeaders.delete(name);
  }
  try {
    const bytes = await inTime(readBytesCapped(response, MAX_RESPONSE_BYTES));
    const plain = new TextDecoder().decode(bytes);
    const text = clean(plain, connection.secrets);
    // As they came unless a credential was taken out, since text cannot hold every file's bytes.
    return { status: response.status, headers: safeHeaders, text, bytes: text === plain ? bytes : new TextEncoder().encode(text) };
  } catch (error) {
    // The status of a refusal is known, whatever became of its words: a 429 did nothing.
    if (response.ok && !(error instanceof ResponseTooLargeError)) throw error;
    return { status: response.status, headers: safeHeaders, text: undefined, bytes: undefined };
  }
}

/** Whether the provider refused for now, having done nothing. Some say so with a 403, in a header or only in words. */
export const isLimited = ({ status, headers, text }: Omit<Answer, "bytes">): boolean => status === 429 || (status === 403 && (
  // Its words were lost, so it may have said so in them. Either way it did nothing.
  text === undefined ||
  headers.has("retry-after") || /rate limit/i.test(text)
  || ["x-ratelimit-remaining", "ratelimit-remaining"].some(name => headers.get(name) === "0")));

/**
 * Whether the provider says there is no such item, or none for this account. Taking a rate limit for
 * that would drop an approved change that only had to wait.
 */
export const saysMissing = (answer: Omit<Answer, "bytes">): boolean =>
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
    { generation: connection.generation, headers: {}, secrets: connection.secrets },
    // The answer is still searched for the secrets. Who sends the request has no need of them.
    request => fetch(request, { generation: connection.generation, headers: {}, secrets: [] }));
}

/** The URL a connection's paths are under, without a trailing slash. */
export function baseOf(connection: Connection, baseUrl: string): string {
  const base = connection.baseUrl ?? baseUrl;
  // As a request's own URL is written, with its host in lower case, since the two are compared.
  return (URL.parse(base)?.href ?? base).replace(/\/$/, "");
}
