import { fetchWithAuthRetry, type AccessTokenProvider } from "./auth-retry";
import { readGoogleJson } from "./google-response";

const REQUEST_TIMEOUT_MS = 30_000;

/** A POST of `body` as JSON. */
export const postJson = (body: object): RequestInit => ({
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

/** A `batchUpdate` Google answered with a 4xx status, so it applied none of the requests. */
export class WriteRefused extends Error {
  constructor(provider: string, readonly status: number) {
    super(`${provider} refused the update [http=${status}]`);
  }
}

/**
 * Sends one spreadsheet's or presentation's `batchUpdate`, which applies its requests together.
 * Throws `WriteRefused` for a 4xx answer, which applied nothing; any other failure leaves the
 * outcome unknown, since the update may have been committed before the response was lost.
 */
export async function sendBatchUpdate(
  provider: string, file: string, body: object, getAccessToken: AccessTokenProvider,
): Promise<void> {
  let response = await fetchWithAuthRetry(
    `${file}:batchUpdate`, postJson(body), getAccessToken, { timeoutMs: REQUEST_TIMEOUT_MS });
  if (response.ok) {
    await response.body?.cancel();
    return;
  }
  // Always rejects, having logged Google's diagnostics.
  let failure = await readGoogleJson(response, { provider, operation: "batch update", maxBytes: 0 })
    .catch((error: unknown) => error);
  let refused = response.status >= 400 && response.status < 500;
  throw refused ? new WriteRefused(provider, response.status) : failure;
}
