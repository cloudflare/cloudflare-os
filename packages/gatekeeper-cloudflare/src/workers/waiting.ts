import { HIDDEN, pendingId } from "@gadgets/gatekeeper-http";
import type { Json } from "./change";
import { CHANGES, type SavedChange } from "./changes";
import type { UploadedFile } from "./form";
import type { Call } from "./paths";

/** A queued change the user has not decided yet. */
export type Waiting = { id: number; change: SavedChange };

/**
 * How a queued create looks in the list it will join, until it is decided: first, as the newest
 * entry. Field names are the ones Cloudflare's schema uses.
 */
type WaitingEntry = {
  /** The list's route, below the account's Workers. */
  route: string;
  list(result: Json): unknown;
  /** Fields of the request body that an entry repeats. */
  copy: string[];
  /** Whether the list takes `since` and `until`. */
  range: boolean;
};

const ENTRIES: Record<SavedChange["kind"], WaitingEntry> = {
  deploy: {
    route: "GET /accounts/{account_id}/workers/scripts/{script_name}/deployments",
    list: ({ result }) => (result as Json | null)?.deployments,
    copy: ["strategy", "versions", "annotations", "code_update_strategy"],
    range: true,
  },
  upload: {
    route: "GET /accounts/{account_id}/workers/workers/{worker_id}/versions",
    list: ({ result }) => result,
    copy: [
      "annotations", "bindings", "compatibility_date", "compatibility_flags", "main_module", "modules",
    ],
    range: false,
  },
};

function entryFor({ id, change }: Waiting, files?: UploadedFile[]): Json {
  const saved = JSON.parse(change.payload.body) as Json;
  const { encode } = CHANGES[change.kind];
  const body = encode && files ? encode(saved, files) : saved;
  const copied = ENTRIES[change.kind].copy.filter((field) => Object.hasOwn(body, field));
  // Hidden as in every version read back from Cloudflare: a variable often holds a key.
  for (const binding of (body.bindings ?? []) as Json[]) {
    for (const value of ["text", "json"]) if (Object.hasOwn(binding, value)) binding[value] = HIDDEN;
  }
  return {
    ...Object.fromEntries(copied.map((field) => [field, body[field]])),
    source: "api",
    id: pendingId(id),
    created_on: change.payload.queuedAt,
  };
}

/** Whether the change belongs in the part of the list that was asked for. */
function inRange({ change }: Waiting, query: URLSearchParams): boolean {
  const created = Date.parse(change.payload.queuedAt);
  if (ENTRIES[change.kind].range) {
    // Both ends count as inside. A missing one is NaN, which compares as false.
    const at = (field: string) => Date.parse(query.get(field) ?? "");
    if (at("since") > created || at("until") < created) return false;
  }
  return Number(query.get("page") ?? 1) === 1;
}

/** The waiting change that a read asks for by its ID, which Cloudflare does not know. */
export function findWaiting({ route, path }: Call, waiting: readonly Waiting[]): Waiting | undefined {
  const asked = path.deployment_id ?? path.version_id;
  return waiting.find(
    ({ id, change }) =>
      asked === pendingId(id) && route.startsWith(`${ENTRIES[change.kind].route}/{`),
  );
}

/** That change as Cloudflare would answer it. With its files only when asked, like Cloudflare. */
export async function readWaiting(
  found: Waiting,
  query: URLSearchParams,
  loadFiles: (change: SavedChange) => Promise<UploadedFile[]>,
): Promise<Json> {
  const files = query.has("include") ? await loadFiles(found.change) : undefined;
  return { success: true, errors: [], messages: [], result: entryFor(found, files) };
}

/**
 * Puts each waiting change at the top of the list it would join. Throws if the answer holds no such
 * list: returning it as it is would hide the change.
 */
export function addWaiting(
  { route }: Call,
  query: URLSearchParams,
  answer: unknown,
  waiting: readonly Waiting[],
): void {
  // Oldest first, so the newest ends up on top.
  for (const one of waiting) {
    const entry = ENTRIES[one.change.kind];
    if (entry.route !== route || !inRange(one, query)) continue;
    const list = entry.list(answer as Json);
    if (!Array.isArray(list)) throw new Error("The response has no list to add to.");
    list.unshift(entryFor(one));
  }
}
