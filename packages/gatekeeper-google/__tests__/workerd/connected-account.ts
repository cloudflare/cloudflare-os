// Google accounts connected without the OAuth flow, and the answers their requests get.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";

const {UserAccount} = env as unknown as {UserAccount: DurableObjectNamespace};

/**
 * Connects the account `name`, holding `token` for an hour, and returns its object's ID. `stored`
 * is what else the account holds, or holds instead, by storage key.
 */
export async function connectAccount(
    name: string, token: string, stored: Record<string, unknown> = {}): Promise<string> {
  const id = UserAccount.idFromName(name);
  await runInDurableObject(UserAccount.get(id), (_instance: unknown, {storage}: DurableObjectState) => {
    for (const [key, value] of Object.entries({
      refreshToken: `${token}-refresh`,
      accessToken: {token, expires: new Date(Date.now() + 3_600_000)},
      ...stored,
    })) storage.kv.put(key, value);
  });
  return id.toString();
}

/** A Google API's JSON answer. */
export const json = (value: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(value, {status, headers});
