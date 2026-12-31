// Deployments replace whatever is live, so a change approved against an older state
// of the Worker could undo a newer deployment, or reach a different Worker that was
// since created under the same name.

import type { Read, WriteRule } from "@gadgets/gatekeeper-http/policy";
import { leads, resultOf, type Json, type LiveVersion, type State } from "./change";

type WorkerPath = Readonly<Record<string, string>>;

/** The Worker of a request's path, which has its name or its permanent ID. */
const workerPath = ({ account_id, script_name, worker_id }: WorkerPath): string =>
  `/accounts/${account_id}/workers/workers/${encodeURIComponent((script_name ?? worker_id)!)}`;

export async function readVersion(
  read: Read,
  path: WorkerPath,
  id: string,
  query = "",
): Promise<Json> {
  const version = (await resultOf(
    read,
    `${workerPath(path)}/versions/${encodeURIComponent(id)}${query}`,
  )) as Json;
  if (version.id !== id) throw new Error("Unexpected answer.");
  return version;
}

/** What is live on the Worker a request is about. */
export async function liveState(read: Read, path: WorkerPath): Promise<State> {
  const { id, name } = (await resultOf(read, workerPath(path))) as { id: string; name: string };
  if (!id || !name) throw new Error("Unexpected answer.");
  // The lookup also takes an ID. A name that is another Worker's ID would check and change that
  // Worker, while the user is shown the name that was asked for.
  if (path.script_name !== undefined && name !== path.script_name)
    return { deployment: "none", live: [] };
  // Deployments are listed under the name only, and the path can hold the ID.
  const list = (await resultOf(
    read,
    `/accounts/${path.account_id}/workers/scripts/${encodeURIComponent(name)}/deployments`,
  )) as { deployments: { id: string; versions: LiveVersion[] }[] };
  const [live] = list.deployments;
  if (live && !live.id) throw new Error("Unexpected answer.");
  return { worker: { id, name }, deployment: live?.id ?? "none", live: live?.versions ?? [] };
}

/** Whether a version's setting says nothing, however Cloudflare spells that. */
export const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  value === false ||
  (typeof value === "object" && Object.values(value).every(isEmpty));

/** The message someone gave a version or deployment. Quoted, so it cannot pass for our words. */
export function messageOf({ annotations }: Json): string | undefined {
  const message = (annotations as Json | null | undefined)?.["workers/message"];
  return typeof message === "string" && message ? JSON.stringify(message) : undefined;
}

/** `version 2, "Fix totals" (820263ff-...)`: the number and message are what people know it by. */
export const describeVersion = (version: Json) =>
  [`version ${String(version.number)}`, messageOf(version)].filter(Boolean).join(", ") +
  ` (${String(version.id)})`;

/** Cloudflare counts a delay in seconds, up to a day. */
function duration(seconds: number): string {
  const units = [
    [3600, "hour"],
    [60, "minute"],
  ] as const;
  const [size, unit] = units.find(([length]) => seconds && seconds % length === 0) ?? [1, "second"];
  const count = seconds / size;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** Says when old code can keep running, which the versions alone would hide. */
function delayedUpdate({ code_update_strategy: strategy }: Json): string | undefined {
  const { mode, max_delay: delay } = (strategy ?? {}) as {
    mode?: string;
    max_delay?: number | null;
  };
  if (mode !== "deferred") return undefined;
  return (
    "Update delayed. Active Durable Objects can keep running their old code for up to " +
    `${typeof delay === "number" ? duration(delay) : "Cloudflare's default maximum delay"} after approval.`
  );
}

/**
 * Why deploying a version might run Durable Object migrations, if it might. Cloudflare may not show
 * the ones a version is waiting to run. It does tag a version once it is deployed, so where the live
 * one has a tag, one without may still have some to run.
 */
function migrationRisk(version: Json, running: Json[]): string | undefined {
  const risk = !isEmpty(version.migrations)
    ? `Version ${version.id} has Durable Object migrations.`
    : !version.migration_tag && running.some((v) => v.migration_tag)
      ? `This Worker uses Durable Objects, and version ${version.id} does not look like it was ever ` +
        "deployed, so it may have migrations that have not run."
      : undefined;
  return risk && `${risk} Migrations can delete stored data`;
}

/** The kinds of secret, with the fields that Cloudflare shows. It never shows a value. */
const SECRET_FIELDS: Record<string, string[]> = {
  secret_text: [],
  secret_key: ["algorithm", "format", "usages"],
  secrets_store_secret: ["store_id", "secret_name"],
};

/** A value as text, the same whatever order its fields or a list like `usages` come in. */
const unordered = (value: unknown) =>
  JSON.stringify(value, (_, part: unknown) =>
    Array.isArray(part)
      ? part.toSorted()
      : part && typeof part === "object"
        ? Object.fromEntries(Object.entries(part).toSorted(([a], [b]) => (a < b ? -1 : 1)))
        : part,
  );

/** What each binding of a version is, by name, as far as Cloudflare shows it. */
function bindingsOf({ env, bindings }: Json): Map<string, { secret: boolean; is: string }> {
  // `env` repeats the bindings by name. One that only it lists still counts.
  const all = [
    ...Object.entries((env ?? {}) as Record<string, Json>).map(
      ([name, b]) => ({ ...b, name }) as Json,
    ),
    ...((bindings ?? []) as Json[]),
  ];
  return new Map(
    all.map((binding) => {
      const fields = SECRET_FIELDS[binding.type as string];
      const shown = ["type", ...(fields ?? [])].map((field) => [field, binding[field]]);
      const is = unordered(Object.fromEntries(shown));
      return [binding.name as string, { secret: fields !== undefined, is }];
    }),
  );
}

/** Which live secrets deploying a version would remove or visibly change, if any. */
function secretRisk(version: Json, running: Json[]): string | undefined {
  const after = bindingsOf(version);
  const changes = new Set<string>();
  for (const [name, { secret, is }] of running.flatMap((v) => [...bindingsOf(v)])) {
    const next = after.get(name);
    if (!secret || next?.is === is) continue;
    changes.add(`${next ? "change" : "remove"} the live secret ${JSON.stringify(name)}`);
  }
  return changes.size
    ? `Deploying version ${version.id} would ${[...changes].join(" and ")}`
    : undefined;
}

/** The same on every card: what differs is live data, and a changed value cannot be seen. */
const BROUGHT =
  "Its own code, secrets, variables and settings, which replace the live ones. A secret with the " +
  "same name can have a different value, and that cannot be detected.";

/** Names the version, since an error about one of two waiting deployments quotes only this. */
export const deployTitle = (worker: string, body: unknown) =>
  `Change the live version of Worker "${worker}" to ${(body as { versions: LiveVersion[] }).versions[0]!.version_id}`;

/** A person always decides: this picks the code for live traffic. */
/** A connection to one Worker reads it only by ID. Its pin holds the name to that ID. */
const pathOf = (path: WorkerPath, binding: Readonly<Record<string, string | undefined>>): WorkerPath =>
  binding.worker_id ? { account_id: path.account_id!, worker_id: binding.worker_id } : path;

export const deployment: WriteRule<any, any> = {
  kind: { tag: "create-worker-deployment", label: "Deploy or roll back a Worker" },
  autoApprovable: false,
  // The list shows it waiting, but reads of its effects, such as logs, cannot.
  awaitDecision: true,
  retryPolicy: "never",
  unbound: { worker_id: "The pin holds the name to its ID." },
  // The path has only the name. What `prepare` reads reports the Worker by ID.
  subresources: [],
  state: ({ path }, read, binding) => liveState(read, pathOf(path, binding)),
  async prepare({ path: asked, body }, read, binding) {
    const path = pathOf(asked, binding);
    const versions = (body as { versions: LiveVersion[] }).versions;
    // The card names a version by its ID alone, so an ID must not hold words of its own.
    const odd = versions.find((v) => !/^[\w-]+$/.test(v.version_id));
    if (odd) return { refuse: `${JSON.stringify(odd.version_id)} is not a version ID` };
    if (versions.length !== 1 || versions[0]!.percentage !== 100) {
      return {
        refuse: "A deployment here has to send 100% of visitors to one version, not split them",
      };
    }
    const state = await liveState(read, path);
    if (!state.worker) return { refuse: "No Worker has that name" };
    const { version_id: id } = versions[0]!;
    const [version, ...running] = await Promise.all([
      // Only "no such version" gets past this: any other failure stops the change even if caught.
      readVersion(read, path, id).catch(() => undefined),
      ...state.live.map((v) => readVersion(read, path, v.version_id)),
    ]);
    if (!version) return { refuse: `The Worker has no version ${id} that could be read` };
    const live = running as Json[];
    const risk = migrationRisk(version, live) ?? secretRisk(version, live);
    if (risk) {
      return {
        refuse: `${risk}, and the user could not see that before approving, so ask the user to deploy this version another way`,
      };
    }
    return { input: {}, state };
  },
  card({ body }, given) {
    const { worker, live } = given.state as State;
    // By ID only: a version's message is live data, and the card outlives access to the account.
    const line = ({ version_id: id, percentage }: LiveVersion) => `${percentage}% to version ${id}`;
    const message = messageOf(body as Json);
    const delayed = delayedUpdate(body as Json);
    return {
      title: deployTitle(worker!.name, body),
      intro: "Approving this changes which version visitors get, right away.",
      fields: [
        { label: "Live now", items: live.length ? live.map(line) : ["Nothing"] },
        {
          label: "Live after approval",
          items: (body as { versions: LiveVersion[] }).versions.map(line),
        },
        { label: "What the version brings", text: BROUGHT },
        ...(delayed ? [{ label: "Durable Objects", text: delayed }] : []),
        ...(message ? [{ label: "Message", text: message }] : []),
      ],
    };
  },
  overlay: {
    "GET /accounts/{account_id}/workers/scripts/{script_name}/deployments": leads(
      ["strategy", "versions", "annotations", "code_update_strategy"],
      (result) => result?.deployments,
    ),
  },
};
