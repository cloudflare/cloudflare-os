import { NotSent } from "@gadgets/gatekeeper-http";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import type { UserAccount } from "../cloudflare";
import { API_BASE_PATH, API_ORIGIN, LOG_DATASETS } from "./policy";
import type { GateBinding, PinnedBinding, Subresource } from "./resources";

/** The sign-in no longer works, which only its owner can fix. */
export class Lapsed extends NotSent {
  constructor() {
    super("Cloudflare access has expired. Reconnect the account");
  }
}

/** The user disconnected, or signed in again, after this began. */
class Replaced extends NotSent {
  constructor() {
    super("the Cloudflare account was disconnected or reconnected meanwhile. Run it again");
  }
}

/** `generation` names the sign-in the token came from, so an approval cannot outlive it. */
export type SignIn = { token: string; generation: string };

/** What the account answers a request with when it could not be sent under that sign-in. */
export type FetchAs = (request: Request) => Promise<Response | "replaced" | "lapsed">;

/** A sign-in whose every request the account checks, so none is sent after a disconnect. */
export type Connection = SignIn & { fetch(request: Request): Promise<Response> };

/** The answer, or an error that says why there is none. */
export function sent(answer: Awaited<ReturnType<FetchAs>>): Response {
  if (answer === "replaced") throw new Replaced();
  if (answer === "lapsed") throw new Lapsed();
  return answer;
}

export async function connect(account: DurableObjectStub<UserAccount>): Promise<Connection> {
  const signIn = await account.getConnection();
  if (!signIn) throw new Lapsed();
  return {
    ...signIn,
    fetch: async (request) => sent(await account.fetchAs(signIn.generation, request)),
  };
}

/** Asks Cloudflare outside the gate, for checks whose answers no script sees. */
const ask = ({ token, fetch }: Connection, method: string, url: string, body?: string) =>
  fetch(
    new Request(url, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      // Following a redirect would send the token wherever it points.
      redirect: "manual",
      ...(body !== undefined && { body }),
    }),
  );

/** The Worker that a name or a permanent ID belongs to now, if any. */
async function findWorker(
  connection: Connection,
  accountId: string,
  nameOrId: string,
): Promise<{ id: string; name: string } | undefined> {
  const path = `/accounts/${accountId}/workers/workers/${encodeURIComponent(nameOrId)}`;
  const url = `${API_ORIGIN}${API_BASE_PATH}${path}`;
  const response = await ask(connection, "GET", url);
  const { status } = response;
  if (status !== 200) await response.body?.cancel();
  if (status === 403 || status === 404) return undefined;
  // An outage says nothing about access, so it must not read as a "no".
  if (status !== 200) throw new Error(`Cloudflare answered HTTP ${status}.`);
  try {
    const { id, name } = JSON.parse(await readTextCapped(response)).result;
    if (typeof id === "string" && typeof name === "string") return { id, name };
  } catch {
    // Dropped, not passed on as a cause: callers log what this throws, and a parse error quotes
    // the text it failed on, which can be the Worker's settings.
  }
  throw new Error("Cloudflare's answer about a Worker could not be read.");
}

/**
 * Holds a one-Worker connection to the Worker its name means now, when the user picks it. Settled
 * any later, the name could by then belong to a Worker the user never chose.
 */
export async function pin(
  connection: Connection,
  { accountId, worker }: GateBinding,
): Promise<PinnedBinding> {
  if (worker === undefined) return { accountId };
  const found = await findWorker(connection, accountId, worker);
  if (found?.name !== worker) {
    throw new Error(`Cloudflare shows this account no Worker named "${worker}".`);
  }
  return { accountId, worker, workerId: found.id };
}

/** Whether a token can itself read what a script read. */
export async function canRead(
  connection: Connection,
  { accountId, workerId, source, logs }: Subresource,
): Promise<boolean> {
  const workers = `${API_ORIGIN}${API_BASE_PATH}/accounts/${accountId}/workers`;
  // Only the status counts, and a Worker's code can be of any size.
  const call = async (method: string, url: string, body?: string) => {
    const response = await ask(connection, method, url, body);
    await response.body?.cancel();
    return response.status;
  };
  const allowed = (status: number) => {
    if (status === 403 || status === 404) return false;
    // An outage says nothing about access, so it must not read as a "no". A Worker that only has
    // assets has no code to send, which is a 204.
    if (status !== 200 && status !== 204) throw new Error(`Cloudflare answered HTTP ${status}.`);
    return true;
  };
  if (logs) {
    const keys = JSON.stringify({ datasets: LOG_DATASETS, limit: 1 });
    return allowed(await call("POST", `${workers}/observability/telemetry/keys`, keys));
  }
  if (workerId === undefined) return allowed(await call("GET", `${workers}/scripts`));
  // A deleted Worker's name can pass to a new one, and access to that says nothing about what
  // was read. The ID also has to match as an ID, since a Worker can be named like one.
  const found = await findWorker(connection, accountId, workerId);
  if (found?.id !== workerId) return false;
  // That lookup reads the Worker's own settings, and Cloudflare asks for the same roles as for its
  // versions and deployments. Asking for those too would double the cost of checking a long list.
  if (!source) return true;
  const code = `${workers}/scripts/${encodeURIComponent(found.name)}/content/v2`;
  if (!allowed(await call("GET", code))) return false;
  // Code is only found by name, which can have passed to another Worker since the lookup. The
  // answer is about this one only if the name was still its own afterwards.
  const after = await findWorker(connection, accountId, workerId);
  return after?.id === workerId && after.name === found.name;
}
