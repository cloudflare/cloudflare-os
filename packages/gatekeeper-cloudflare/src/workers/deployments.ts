// Deployments replace whatever is live, so a change approved against an older state
// of the Worker could undo a newer deployment, or reach a different Worker that was
// since created under the same name.

import { NotFound, reader, type ReadCloudflare } from "./api";
import type { ChangeKind } from "./changes";
import { findWorker, type Connection } from "./connection";
import { canonical, type Json } from "./json.ts";
import { createDeployment } from "./generated/operations";
import type { PinnedBinding } from "./resources";
import type { SinkOf } from "./version-files";

export type LiveVersion = { version_id: string; percentage: number };

/**
 * The Worker a name leads to now. Some paths also take an ID, which another Worker can have for its
 * name. A one-Worker connection covers only the Worker that had the name when it was connected.
 */
export async function lookUp(
  connection: Connection,
  { accountId, workerId }: PinnedBinding,
  name: string,
  orId = false,
): Promise<Worker | undefined> {
  const found = await findWorker(connection, accountId, name);
  const isIt =
    workerId === undefined
      ? found?.name === name || (orId && found?.id === name)
      : found?.id === workerId;
  return found && isIt
    ? new Worker(reader(connection), accountId, found.id, found.name)
    : undefined;
}

/** What a change relies on. If any of it is different when the user approves, it is not sent. */
export type State = {
  deployment: string;
  live: LiveVersion[];
  /** How a new version differs from what is live, in words for the card. Names and types only. */
  differences?: Partial<Record<"files" | "removed" | "changed" | "added" | "settings", string[]>>;
};

/** One Worker, held by the permanent ID its name led to, so a read of it cannot reach another. */
export class Worker {
  readonly #get: ReadCloudflare;
  readonly #workers: string;

  constructor(
    get: ReadCloudflare,
    readonly accountId: string,
    readonly id: string,
    readonly name: string,
  ) {
    this.#get = get;
    this.#workers = `/accounts/${accountId}/workers`;
  }

  async version(id: string, query = "", sinkOf?: SinkOf): Promise<Json> {
    const version = (await this.#get(
      `${this.#workers}/workers/${this.id}/versions/${encodeURIComponent(id)}${query}`,
      sinkOf,
    )) as Json;
    if (version.id !== id) throw new Error("Unexpected answer.");
    return version;
  }

  /** Cloudflare lists deployments under the name only. */
  async state(): Promise<State> {
    const path = `${this.#workers}/scripts/${encodeURIComponent(this.name)}/deployments`;
    const { deployments } = (await this.#get(path)) as {
      deployments: { id: string; versions: LiveVersion[] }[];
    };
    const [live] = deployments;
    if (live && !live.id) throw new Error("Unexpected answer.");
    return {
      deployment: live?.id ?? "none",
      live: (live?.versions ?? []).map(({ version_id, percentage }) => ({
        version_id,
        percentage,
      })),
    };
  }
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

/**
 * A binding as text, the same whatever order its fields come in. A list keeps its order, since the
 * Worker's code can depend on it, except for what a secret key is used for.
 */
const spelled = (binding: Json) =>
  canonical(
    binding.type === "secret_key" && Array.isArray(binding.usages)
      ? { ...binding, usages: binding.usages.toSorted() }
      : binding,
  );

/** What each binding of a version is, by name. `is` leaves out what is no secret. */
function bindingsOf({ env, bindings }: Json) {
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
      const is = spelled(Object.fromEntries(shown));
      const type = binding.type as string;
      const whole = spelled(binding);
      return [binding.name as string, { type, secret: fields !== undefined, is, whole }];
    }),
  );
}

/** The bindings visitors lose, gain or see changed. Names and types only, as values can be secret. */
function bindingChanges(version: Json, running: Json[]): State["differences"] {
  const after = bindingsOf(version);
  // Each version that is live, as visitors can be split between several.
  const before = running.length ? running.map(bindingsOf) : [new Map() as typeof after];
  const named = (bindings: typeof after, isListed: (name: string, whole: string) => boolean) =>
    [...bindings]
      .filter(([name, { whole }]) => isListed(name, whole))
      .map(([name, { type }]) => `${name} (${type})`);
  const isChanged = (name: string, whole: string) =>
    before.some((old) => old.has(name) && old.get(name)!.whole !== whole);
  const isNew = (name: string, whole: string) =>
    !isChanged(name, whole) && before.some((old) => !old.has(name));
  return {
    removed: [...new Set(before.flatMap((old) => named(old, (name) => !after.has(name))))].toSorted(),
    changed: named(after, isChanged).toSorted(),
    added: named(after, isNew).toSorted(),
  };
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

/** The same on every card: the code is live data, and a changed secret cannot be seen. */
const BROUGHT =
  "Its own code, secrets, variables and settings, which replace the live ones. A secret with the " +
  "same name can have a different value, and that cannot be detected.";

/** A person always decides: this picks the code for live traffic. */
export const deployment: ChangeKind = {
  kind: { tag: "create-worker-deployment", label: "Deploy or roll back a Worker" },
  sendsTo: createDeployment,
  /** Names the version, since an error about one of two waiting deployments quotes only this. */
  title: (worker, body) =>
    `Change the live version of Worker "${worker}" to ${(body.versions as LiveVersion[])[0]!.version_id}`,
  async plan(worker, body) {
    const versions = body.versions as LiveVersion[];
    // The card names a version by its ID alone, so an ID must not hold words of its own.
    const odd = versions.find((v) => !/^[\w-]+$/.test(v.version_id));
    if (odd) return { refuse: `${JSON.stringify(odd.version_id)} is not a version ID` };
    if (versions.length !== 1 || versions[0]!.percentage !== 100) {
      return {
        refuse: "A deployment here has to send 100% of visitors to one version, not split them",
      };
    }
    const state = await worker.state();
    const { version_id: id } = versions[0]!;
    const [version, ...live] = await Promise.all([
      // A refusal here is final and drops the change, so an outage or a rate limit must not be one.
      worker.version(id).catch((error: unknown) => {
        if (error instanceof NotFound) return undefined;
        throw error;
      }),
      ...state.live.map((v) => worker.version(v.version_id)),
    ]);
    if (!version) return { refuse: `The Worker has no version ${id}` };
    const risk = migrationRisk(version, live as Json[]) ?? secretRisk(version, live as Json[]);
    if (risk) {
      return {
        refuse: `${risk}, and the user could not see that before approving, so ask the user to deploy this version another way`,
      };
    }
    const differences = bindingChanges(version, live as Json[]);
    return { body, state: { ...state, differences } };
  },
  card(body, { live, differences: differs }) {
    // No message of a version: it is live data, and the card outlives access to the account.
    const line = ({ version_id: id, percentage }: LiveVersion) => `${percentage}% to version ${id}`;
    const message = messageOf(body);
    const delayed = delayedUpdate(body);
    const lists = [
      { label: "Bindings removed: visitors' version will not have these", items: differs?.removed },
      { label: "Bindings changed", items: differs?.changed },
      { label: "Bindings added", items: differs?.added },
    ];
    return {
      intro: "Approving this changes which version visitors get, right away.",
      fields: [
        { label: "Live now", items: live.length ? live.map(line) : ["Nothing"] },
        { label: "Live after approval", items: (body.versions as LiveVersion[]).map(line) },
        ...lists.flatMap(({ label, items }) => (items?.length ? [{ label, items }] : [])),
        { label: "What the version brings", text: BROUGHT },
        ...(delayed ? [{ label: "Durable Objects", text: delayed }] : []),
        ...(message ? [{ label: "Message", text: message }] : []),
      ],
    };
  },};
