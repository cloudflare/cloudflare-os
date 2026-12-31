// Uploading a version replaces the Worker's whole configuration, and Cloudflare
// silently drops what the upload leaves out. So an upload here starts from the live
// version, and one that would lose something it cannot carry over is refused.

import type { CardField, Input, WriteRule } from "@gadgets/gatekeeper-http/policy";
import { leads, type Json, type State } from "./change";
import { compareFiles, type Comparison } from "./compare";
import { describeVersion, isEmpty, liveState, messageOf, readVersion } from "./deployments";
import { subresourceId } from "./resources";

/** What a script may set. The rest could move data or reach other resources. */
const SETTABLE = [
  "main_module",
  "annotations",
  "bindings",
  "compatibility_date",
  "compatibility_flags",
];
const SETTABLE_BINDINGS = ["plain_text", "json"];
/** What an upload takes from the live version unless it sets its own. */
const CARRIED = ["compatibility_date", "compatibility_flags", "usage_model"];
/** What a version says about itself, which is not configuration. */
const DESCRIPTIVE = [
  "annotations",
  "author_email",
  "author_id",
  "created_on",
  "id",
  "main_module",
  "modules",
  "number",
  "package_dependencies",
  "source",
  "startup_time_ms",
  "urls",
];

/** The settings a person deciding on an upload is shown. */
const SETTINGS = [...CARRIED, "main_module"];

type Binding = { name: string; type: string; text?: string; json?: unknown };
type Module = { name: string; content_type: string; content_base64: string };

const show = (value: unknown) => (isEmpty(value) ? "none" : JSON.stringify(value));

const refuse = (reason: string) => ({ refuse: reason });

/** Files as a version holds them. */
export const modulesOf = (
  files: readonly { name: string; type: string; bytes: Uint8Array }[],
): Module[] =>
  files.map(({ name, type, bytes }) => ({
    name,
    content_type: type,
    content_base64: Buffer.from(bytes).toString("base64"),
  }));

export const uploadTitle = (worker: string) => `Upload a new version of Worker "${worker}"`;

/** A person always decides: the version runs with real bindings. */
export const upload: WriteRule<any, any> = {
  kind: { tag: "upload-worker-version", label: "Upload a new version of a Worker" },
  autoApprovable: false,
  // The list shows it waiting, but reads of its effects, such as logs, cannot.
  awaitDecision: true,
  retryPolicy: "never",
  unbound: { script_name: "The pin holds the ID to its name." },
  subresources: [{ account: "path:account_id", worker: "path:worker_id" }],
  state: ({ path }, read) => liveState(read, path),

  async prepare({ path, body: asked, files }: Input, read, binding) {
    const body = asked as Json;
    const main = body.main_module;
    if (!files.some(({ name }) => name === main)) {
      return refuse(`"main_module" is "${String(main)}", which is not one of the files`);
    }
    const other = Object.keys(body).filter((field) => !SETTABLE.includes(field));
    if (other.length) return refuse(`An upload here cannot set ${other.join(", ")}`);
    const added = (body.bindings ?? []) as Binding[];
    const odd = added.find(({ type }) => !SETTABLE_BINDINGS.includes(type));
    if (odd) {
      return refuse(
        `An upload here can only set plain_text and json bindings, and "${odd.name}" is ` +
          `${odd.type}. Leave out the ones the live version has: they are kept`,
      );
    }
    const names = new Set<string>();
    for (const { name, type, ...value } of added) {
      // The schema merges every binding type, so it lets one carry another's fields.
      const stray = Object.keys(value).find((key) => key !== (type === "json" ? "json" : "text"));
      if (stray) return refuse(`The ${type} binding "${name}" cannot set ${stray}`);
      if (names.has(name)) return refuse(`"${name}" is set more than once`);
      names.add(name);
    }

    // A script uploads by name. One Worker's connection has put its ID there instead.
    const { account_id, worker_id } = path;
    const state = await liveState(
      read,
      binding.worker_id ? path : { account_id: account_id!, script_name: worker_id! },
    );
    const { worker, live } = state;
    if (!worker) return refuse("No Worker has that name");
    if (live.length !== 1) {
      return refuse(
        "An upload starts from the live version, and this Worker does not have exactly one",
      );
    }
    const from = live[0]!.version_id;
    const version = await readVersion(read, path, from);
    const bindings = (version.bindings ?? []) as Binding[];
    // `env`, which the schema omits, repeats the bindings by name.
    const repeats = Object.keys(version.env ?? {}).every((key) =>
      bindings.some((binding) => binding.name === key),
    );
    const known = [...CARRIED, ...DESCRIPTIVE, "bindings", ...(repeats ? ["env"] : [])];
    const lost = Object.keys(version).filter(
      (field) => !known.includes(field) && !isEmpty(version[field]),
    );
    if (lost.length) {
      return refuse(
        `The live version has ${lost.join(", ")}, which an upload here cannot carry over yet. ` +
          "Uploading would drop it, so ask the user to deploy this Worker another way",
      );
    }

    // Both would have the same name, so ours would silently replace a secret or a resource.
    const taken = bindings.find(
      ({ name, type }) => names.has(name) && !SETTABLE_BINDINGS.includes(type),
    );
    if (taken) {
      return refuse(
        `"${taken.name}" is already a ${taken.type} binding of the live version, which an upload ` +
          "here cannot replace. Use another name",
      );
    }

    const kept = bindings.filter((binding) => !names.has(binding.name));
    const carried = Object.fromEntries(
      CARRIED.filter((field) => !isEmpty(version[field])).map((field) => [field, version[field]]),
    );
    const inherited = kept.map(({ name }) => ({ type: "inherit", name, version_id: from }));
    return {
      input: {
        // By ID, because the name can pass to another Worker between the last check and the send.
        path: { ...path, worker_id: worker.id },
        body: { ...carried, ...body, bindings: [...inherited, ...added] },
      },
      state,
    };
  },

  card(input, given) {
    const body = input.body as Json;
    const sent = body.bindings as Binding[];
    const variables = sent
      .filter(({ type }) => type !== "inherit")
      .map(({ name, type, text, json }): CardField => {
        const label = `Variable ${JSON.stringify(name)} (${type})`;
        return type === "json" ? { label, json } : { label, text: text! };
      });
    const kept = sent.filter(({ type }) => type === "inherit").map(({ name }) => name);
    const settings = SETTINGS.filter((field) => !isEmpty(body[field]));
    const message = messageOf(body);
    const lists = [
      { label: "Settings", items: settings.map((field) => `${field}: ${show(body[field])}`) },
      { label: "Bindings kept from the live version", items: kept },
    ];
    return {
      title: uploadTitle((given.state as State).worker!.name),
      intro:
        "Approving this adds a version. Visitors keep getting the live one until a version is " +
        "deployed. If this Worker has preview addresses, the new version can be opened at its own. " +
        "The preview of this change shows what differs from the live version.",
      fields: [
        ...(message ? [{ label: "Message", text: message }] : []),
        ...variables,
        ...lists.filter(({ items }) => items.length),
      ],
    };
  },

  async compare({ path, body: sent }: Input, read, _binding, files) {
    const body = sent as Json;
    const { worker, live } = await liveState(read, path);
    // Who may see the Worker may still not see its code, which takes access of its own.
    const source = subresourceId({
      accountId: path.account_id!,
      workerId: path.worker_id!,
      source: true,
    });
    const reason =
      // Another Worker can answer to this ID by having it as its name. Its code is not what this is about.
      worker?.id !== path.worker_id
        ? "The Worker this was asked for is gone, so approving it will not send it."
        : live.length > 1
          ? "Visitors are now split between versions, so there is no one version to compare with. Approving this will not send it."
          : undefined;
    if (reason) return { comparison: [], details: { reason }, subresources: [source] };
    const from = live[0]?.version_id;
    // With source maps, which Cloudflare otherwise leaves out: an upload without the live one
    // removes it, and the comparison has to say so.
    const version: Json =
      from === undefined ? {} : await readVersion(read, path, from, "?include=modules,sourcemaps");
    const modules = (version.modules ?? []) as Module[];
    const before = new Map(((version.bindings ?? []) as Binding[]).map((b) => [b.name, b]));
    const details: Comparison = {
      ...(from !== undefined && { live: describeVersion(version) }),
      files: compareFiles(
        files,
        modules.map(({ name, content_type: type, content_base64: content }) => ({
          name,
          type,
          bytes: Buffer.from(content, "base64"),
        })),
      ),
      settings: SETTINGS.filter((field) => show(body[field]) !== show(version[field])).map(
        (field) => `${field}: ${show(version[field])} to ${show(body[field])}`,
      ),
      // Live values stay hidden here as they do in every read: they can be keys.
      bindings: (body.bindings as Binding[]).map(({ name, type }) => {
        const old = before.get(name)?.type;
        if (type === "inherit") return `${name}${old ? ` (${old})` : ""}: kept as it is`;
        return `${name} (${type}): ${old ? `replaces the live ${old}, value hidden` : "new"}`;
      }),
    };
    return { comparison: [], details, subresources: [source] };
  },

  encode: (body, files) => ({ ...body, modules: modulesOf(files) }),

  overlay: {
    "GET /accounts/{account_id}/workers/workers/{worker_id}/versions": leads([
      "annotations",
      "bindings",
      "compatibility_date",
      "compatibility_flags",
      "main_module",
    ]),
  },
};
