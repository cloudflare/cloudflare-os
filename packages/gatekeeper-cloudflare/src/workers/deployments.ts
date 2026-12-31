// Deployments replace whatever is live, so a change approved against an older state
// of the Worker could undo a newer deployment, or reach a different Worker that was
// since created under the same name.

import type { Change, Json, LiveVersion, ReadCloudflare, State } from "./change";
import { DEPLOY_KIND } from "./policy";

/**
 * Where a Worker is read, from a `/scripts/{name}/...` or `/workers/{name or ID}/...` URL, and its
 * name if the URL can hold nothing else.
 */
function workerPath(url: URL) {
  const [, workers, kind, worker] =
    /^(.*\/workers)\/(scripts|workers)\/([^/]+)\/\w+$/.exec(url.pathname)!;
  const name = kind === "scripts" ? decodeURIComponent(worker!) : undefined;
  return { workers, path: `${workers}/workers/${worker}`, name };
}

/** Where one version of the Worker a URL is about can be read. */
export const versionPath = (url: URL, id: string) =>
  `${workerPath(url).path}/versions/${encodeURIComponent(id)}`;

/** What is live on the Worker that a URL is about. */
export async function liveState(url: URL, read: ReadCloudflare): Promise<State> {
  const { workers, path, name } = workerPath(url);
  const worker = (await read(path)) as { id: string; name: string };
  if (!worker.id || !worker.name) throw new Error("Unexpected answer.");
  // The lookup also takes an ID. A name that is another Worker's ID would check and change that
  // Worker, while the user is shown the name that was asked for.
  if (name !== undefined && worker.name !== name) return { facts: {}, live: [] };
  // Deployments are listed under the name only, and the URL can hold the ID.
  const script = `${workers}/scripts/${encodeURIComponent(worker.name)}`;
  const list = (await read(`${script}/deployments`)) as {
    deployments: { id: string; versions: LiveVersion[] }[];
  };
  const [live] = list.deployments;
  if (live && !live.id) throw new Error("Unexpected answer.");
  return {
    // The permanent ID: a Worker created again under the same name has another one.
    facts: { Worker: worker.id, "live deployment": live?.id ?? "none" },
    live: live?.versions ?? [],
  };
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
  const units = [[3600, "hour"], [60, "minute"]] as const;
  const [size, unit] = units.find(([length]) => seconds && seconds % length === 0) ?? [1, "second"];
  const count = seconds / size;
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** Says when old code can keep running, which the versions alone would hide. */
function delayedUpdate({ code_update_strategy: strategy }: Json): string | undefined {
  const { mode, max_delay: delay } = (strategy ?? {}) as { mode?: string; max_delay?: number | null };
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
    ...Object.entries((env ?? {}) as Record<string, Json>).map(([name, b]) => ({ ...b, name }) as Json),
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

export const deployment: Change = {
  kind: DEPLOY_KIND,
  title: (worker) => `Change the live version of Worker "${worker}"`,
  description: "Approving this changes which version visitors get, right away.",
  quotes: (worker) => `Versions of Worker "${worker}"`,

  async complete({ url, body, live, read }) {
    const versions = body.versions as LiveVersion[];
    // The card names a version by its ID alone, so an ID must not hold words of its own.
    const odd = versions.find((v) => !/^[\w-]+$/.test(v.version_id));
    if (odd) return { refuse: `${JSON.stringify(odd.version_id)} is not a version ID.` };
    if (versions.length !== 1 || versions[0]!.percentage !== 100) {
      return {
        refuse: "A deployment here has to send 100% of visitors to one version, not split them.",
      };
    }
    const target = versions[0]!.version_id;
    const readVersion = async (id: string) => {
      const version = (await read(versionPath(url, id))) as Json;
      if (version.id !== id) throw new Error("Unexpected answer.");
      return version;
    };
    const [version, ...running] = await Promise.all(
      [target, ...live.map((v) => v.version_id)].map(readVersion),
    );
    const risk = migrationRisk(version!, running) ?? secretRisk(version!, running);
    return risk
      ? {
          refuse:
            `${risk}, and the user could not see that before approving, so ask the user to deploy ` +
            "this version another way.",
        }
      : { body };
  },

  card({ body, live }) {
    // By ID only: a version's message is live data, and the card outlives access to the account.
    const line = ({ version_id: id, percentage }: LiveVersion) => `${percentage}% to version ${id}`;
    const after = (body.versions as LiveVersion[]).map(line);
    const message = messageOf(body);
    const delayed = delayedUpdate(body);
    return {
      summary: [
        { label: "Live now", items: live.length ? live.map(line) : ["Nothing"] },
        { label: "Live after approval", items: after },
        { label: "What the version brings", text: BROUGHT },
        ...(delayed ? [{ label: "Durable Objects", text: delayed }] : []),
        ...(message ? [{ label: "Message", text: message }] : []),
      ],
    };
  },

  label: (body) =>
    (body.versions as LiveVersion[]).map((v) => `${v.percentage}% to version ${v.version_id}`).join(", "),
};
