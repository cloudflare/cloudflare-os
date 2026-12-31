// Uploading a version replaces the Worker's whole configuration, and Cloudflare
// silently drops what the upload leaves out. So an upload here starts from the live
// version, and one that would lose something it cannot carry over is refused.

import { HIDDEN } from "@gadgets/gatekeeper-http";
import type { CardField } from "@gadgets/gatekeeper-http/policy";
import type { Change, Json } from "./change";
import { compareFiles, decode } from "./compare";
import { describeVersion, isEmpty, messageOf, versionPath } from "./deployments";
import { UPLOAD_KIND } from "./policy";

/** What a script may set. The rest could move data or reach other resources. */
const SETTABLE = ["main_module", "annotations", "bindings", "compatibility_date", "compatibility_flags"];
const SETTABLE_BINDINGS = ["plain_text", "json"];
/** What an upload takes from the live version unless it sets its own. */
const CARRIED = ["compatibility_date", "compatibility_flags", "usage_model"];
/** What a version says about itself, which is not configuration. */
const DESCRIPTIVE = [
  "annotations", "author_email", "author_id", "created_on", "id", "main_module", "modules",
  "number", "package_dependencies", "source", "startup_time_ms", "urls",
];

/** The settings a person deciding on an upload is shown. */
const SETTINGS = [...CARRIED, "main_module"];

type Binding = { name: string; type: string; text?: string; json?: unknown };
type Module = { name: string; content_type: string; content_base64: string };

const show = (value: unknown) => (isEmpty(value) ? "none" : JSON.stringify(value));

const refuse = (reason: string) => ({ refuse: reason });

export const upload: Change = {
  kind: UPLOAD_KIND,
  title: (worker) => `Upload a new version of Worker "${worker}"`,
  description:
    "Approving this adds a version. Visitors keep getting the live one until a version is " +
    "deployed. If this Worker has preview addresses, the new version can be opened at its own. " +
    "The preview of this change shows what differs from the live version.",
  quotes: (worker) => `Settings of Worker "${worker}"`,

  async complete({ url, workerId, body, files, live, read }) {
    const main = body.main_module;
    if (!files.some(({ name }) => name === main)) {
      return refuse(`"main_module" is "${String(main)}", which is not one of the files.`);
    }
    const other = Object.keys(body).filter((field) => !SETTABLE.includes(field));
    if (other.length) return refuse(`An upload here cannot set ${other.join(", ")}.`);
    const added = (body.bindings ?? []) as Binding[];
    const odd = added.find(({ type }) => !SETTABLE_BINDINGS.includes(type));
    if (odd) {
      return refuse(
        `An upload here can only set plain_text and json bindings, and "${odd.name}" is ` +
          `${odd.type}. Leave out the ones the live version has: they are kept.`,
      );
    }
    const names = new Set<string>();
    for (const { name, type, ...value } of added) {
      // The schema merges every binding type, so it lets one carry another's fields.
      const stray = Object.keys(value).find((key) => key !== (type === "json" ? "json" : "text"));
      if (stray) return refuse(`The ${type} binding "${name}" cannot set ${stray}.`);
      if (names.has(name)) return refuse(`"${name}" is set more than once.`);
      names.add(name);
    }

    const [workers] = /^.*\/workers(?=\/scripts\/)/.exec(url.pathname)!;
    if (live.length !== 1) {
      return refuse("An upload starts from the live version, and this Worker does not have exactly one.");
    }
    const from = live[0]!.version_id;
    const version = (await read(versionPath(url, from))) as Json;
    if (version.id !== from) throw new Error("Unexpected answer.");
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
          "Uploading would drop it, so ask the user to deploy this Worker another way.",
      );
    }

    // Both would have the same name, so ours would silently replace a secret or a resource.
    const taken = bindings.find(
      ({ name, type }) => names.has(name) && !SETTABLE_BINDINGS.includes(type),
    );
    if (taken) {
      return refuse(
        `"${taken.name}" is already a ${taken.type} binding of the live version, which an upload ` +
          "here cannot replace. Use another name.",
      );
    }

    const kept = bindings.filter((binding) => !names.has(binding.name));
    const carried = Object.fromEntries(
      CARRIED.filter((field) => !isEmpty(version[field])).map((field) => [field, version[field]]),
    );
    return {
      // Not where the script sent it: that endpoint only keeps bindings of the latest
      // upload, live or not, and refuses a version ID (error 10057). And by ID, because the
      // name can pass to another Worker between the last check and the send.
      url: new URL(`${workers}/workers/${workerId}/versions`, url),
      body: {
        ...carried,
        ...body,
        bindings: [
          ...kept.map((binding) => ({ type: "inherit", name: binding.name, version_id: from })),
          ...added,
        ],
      },
    };
  },

  card({ body, files }) {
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
      summary: message ? [{ label: "Message", text: message }] : [],
      files: files
        .filter(({ bytes }) => bytes.length)
        .map(({ name, bytes }) => ({ name, label: `File ${name}`, text: decode(bytes)! })),
      changes: [...variables, ...lists.filter(({ items }) => items.length)],
    };
  },

  async compare({ url, body, files, live, read }) {
    const from = live[0]?.version_id;
    let version: Json = {};
    if (from !== undefined) {
      // With source maps, which Cloudflare otherwise leaves out: an upload without the live one
      // removes it, and the comparison has to say so.
      version = (await read(`${versionPath(url, from)}?include=modules,sourcemaps`)) as Json;
      if (version.id !== from) throw new Error("Unexpected answer.");
    }
    const modules = (version.modules ?? []) as Module[];
    const before = new Map(((version.bindings ?? []) as Binding[]).map((b) => [b.name, b]));
    return {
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
        return `${name} (${type}): ${old ? `replaces the live ${old}, value ${HIDDEN}` : "new"}`;
      }),
    };
  },

  label: messageOf,

  encode: (body, files) => ({
    ...body,
    modules: files.map(({ name, type, bytes }) => ({
      name,
      content_type: type,
      content_base64: Buffer.from(bytes).toString("base64"),
    })),
  }),
};
