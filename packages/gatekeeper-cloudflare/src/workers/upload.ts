// `cf` uploads a version as a form, and it is sent as the JSON that the same API takes at the
// Worker's permanent ID: a name can pass to another Worker while the user decides. What the form
// means stays as it is, so a binding it leaves out is dropped, and the card says so. Three things
// change on the way, and none of them changes what the version does:
// - A file is base64 in `modules`, not a part of its own.
// - `keep_bindings` becomes an `inherit` for each live binding of those types, and so does a
//   resource that the form repeats. Each names the version it comes from.
// - `usage_model`, which the form cannot say, is repeated from the live version.

import type { CardField, ChangeKind, FileName } from "./changes";
import { compareFiles, type Files } from "./compare";
import { describeVersion, isEmpty, messageOf, type Worker } from "./deployments";
import type { UploadedFile } from "./form";
import { canonical, type Json } from "./json.ts";
import { JS_MODULE } from "./policy";
import { createVersion } from "./generated/operations";
import { measureFile } from "./version-files";

/** What a script may set. The rest could move data or reach other resources. */
const SETTABLE = [
  "main_module",
  "annotations",
  "bindings",
  "compatibility_date",
  "compatibility_flags",
  "keep_bindings",
  "package_dependencies",
];
const VARIABLES = ["plain_text", "json"];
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
const SETTINGS = ["compatibility_date", "compatibility_flags", "usage_model", "main_module"];

type Binding = {
  name: string;
  type: string;
  text?: string;
  json?: unknown;
  version_id?: string;
};
type Module = { name: string; content_type: string; content_base64: string };

const show = (value: unknown) => (isEmpty(value) ? "none" : JSON.stringify(value));

const refuse = (reason: string) => ({ refuse: reason });

/** A file as a version holds it. */
export const moduleOf = ({ name, type }: FileName, content_base64: string): Module => ({
  name,
  content_type: type,
  content_base64,
});

/** The files in a version, by name and type. Their contents are only read by what compares them. */
const filesOf = ({ modules }: Json): FileName[] =>
  ((modules ?? []) as Module[]).map(({ name, content_type: type }) => ({ name, type }));

/** With source maps, which Cloudflare otherwise leaves out: an upload without the live one removes it. */
const EVERY_FILE = "?include=modules,sourcemaps";

/** Takes pieces of a file and gives them back as one. */
function collect() {
  const pieces: Uint8Array[] = [];
  return {
    write: (piece: Uint8Array) => void pieces.push(piece),
    all: () => Buffer.concat(pieces),
  };
}

/** The live version, with its files measured and the contents of some to be read later. */
async function readLive(worker: Worker, id: string): Promise<{ version: Json; live: Files }> {
  const measures: ReturnType<typeof measureFile>[] = [];
  const version = await worker.version(id, EVERY_FILE, (i) => (measures[i] = measureFile()).write);
  const files = filesOf(version);
  return {
    version,
    live: {
      measured: await Promise.all(
        files.map(async (file, i) => ({ ...file, ...(await measures[i]!.end()) })),
      ),
      async read(names) {
        const found = new Map<string, ReturnType<typeof collect>>();
        const again = await worker.version(id, EVERY_FILE, (i) => {
          const name = files[i]?.name;
          if (name === undefined || !names.has(name)) return undefined;
          const contents = collect();
          found.set(name, contents);
          return contents.write;
        });
        // Contents are told apart by their place in the list, so in any other list one file's
        // would be shown under the name of another.
        if (!isSame(filesOf(again), files)) throw new Error("The live files were listed differently.");
        return new Map([...found].map(([name, { all }]) => [name, all()]));
      },
    },
  };
}

/** The files of an upload, in the same way. */
async function measureUpload(files: readonly UploadedFile[]): Promise<Files> {
  const measured = [];
  for (const { name, type, open } of files) {
    const measure = measureFile();
    for await (const piece of await open()) await measure.write(piece);
    measured.push({ name, type, ...(await measure.end()) });
  }
  return {
    measured,
    async read(names) {
      const contents = new Map<string, Uint8Array>();
      for (const { name, open } of files) {
        if (!names.has(name)) continue;
        const { write, all } = collect();
        for await (const piece of await open()) write(piece);
        contents.set(name, all());
      }
      return contents;
    },
  };
}

/** A binding taken as another version has it. */
const inherit = ({ name }: Binding): Binding => ({ type: "inherit", name });

const isSame = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/**
 * Whether a resource in the form is the one the live version has. Cloudflare adds the namespace of
 * a Durable Object itself. Any other field that only one of them has can lead somewhere else.
 */
function isLive({ namespace_id, ...live }: Json, asked: Json): boolean {
  const added = live.type === "durable_object_namespace" && asked.namespace_id === undefined;
  return isSame(added ? live : { ...live, namespace_id }, asked);
}

/** How the new version differs from the live one, without the values of its variables. */
function differences(body: Json, sent: readonly FileName[], version: Json) {
  const before = (version.bindings ?? []) as Binding[];
  const after = new Map((body.bindings as Binding[]).map((binding) => [binding.name, binding]));
  const old = new Map(before.map((binding) => [binding.name, binding]));
  const named = ({ name, type }: Binding) => `${name} (${type})`;
  const files = new Set(sent.map(({ name }) => name));
  return {
    files: filesOf(version).flatMap(({ name }) => (files.has(name) ? [] : [name])),
    removed: before.filter(({ name }) => !after.has(name)).map(named),
    changed: before.flatMap((live) => {
      const next = after.get(live.name);
      if (!next || next.type === "inherit" || isSame(live, next)) return [];
      return [live.type === next.type ? named(live) : `${named(live)} becomes ${next.type}`];
    }),
    added: [...after.values()].filter(({ name }) => !old.has(name)).map(named),
    settings: SETTINGS.filter((field) => show(body[field]) !== show(version[field])).map(
      (field) => `${field}: ${show(version[field])} to ${show(body[field])}`,
    ),
  };
}

/** A person always decides: the version runs with real bindings. */
export const upload: ChangeKind = {
  readsCode: true,
  kind: { tag: "upload-worker-version", label: "Upload a new version of a Worker" },
  // By ID, because the name can pass to another Worker between the last check and the send.
  sendsTo: createVersion,
  title: (worker) => `Upload a new version of Worker "${worker}"`,
  async plan(worker, body, files) {
    const main = body.main_module;
    const entry = files.find(({ name }) => name === main);
    if (!entry) return refuse(`"main_module" is "${String(main)}", which is not one of the files`);
    if (entry.type !== JS_MODULE) {
      return refuse(
        `"${entry.name}" is ${entry.type}, and a Worker starts from a JavaScript module, such as ` +
          "main.js. Nothing is compiled here, so TypeScript has to be written as JavaScript",
      );
    }
    const other = Object.keys(body).filter((field) => !SETTABLE.includes(field));
    if (other.length) return refuse(`An upload here cannot set ${other.join(", ")}`);
    const added = (body.bindings ?? []) as Binding[];
    const names = new Set<string>();
    for (const { name } of added) {
      if (names.has(name)) return refuse(`"${name}" is set more than once`);
      names.add(name);
    }

    const state = await worker.state();
    const { live } = state;
    if (live.length !== 1) {
      return refuse(
        "An upload is checked against the live version, and this Worker does not have exactly one",
      );
    }
    const from = live[0]!.version_id;
    const version = await worker.version(from, EVERY_FILE, () => undefined);
    const bindings = (version.bindings ?? []) as Binding[];
    // `env`, which the schema omits, repeats the bindings by name.
    const repeats = Object.keys(version.env ?? {}).every((key) =>
      bindings.some((binding) => binding.name === key),
    );
    const known = [...SETTINGS, ...DESCRIPTIVE, "bindings", ...(repeats ? ["env"] : [])];
    const lost = Object.keys(version).filter(
      (field) => !known.includes(field) && !isEmpty(version[field]),
    );
    if (lost.length) {
      return refuse(
        `The live version has ${lost.join(", ")}, which an upload here cannot carry over yet. ` +
          "Uploading would drop it, so ask the user to deploy this Worker another way",
      );
    }

    const sent: Binding[] = [];
    for (const one of added) {
      const old = bindings.find(({ name }) => name === one.name);
      if (VARIABLES.includes(one.type)) {
        // Both have the same name, so a variable would silently replace a secret or a resource.
        if (old && !VARIABLES.includes(old.type)) {
          return refuse(
            `"${one.name}" is already a ${old.type} binding of the live version, which an upload ` +
              "here cannot replace. Use another name",
          );
        }
        sent.push(one);
      } else if (old && (one.type === "inherit" ? isSame(one, inherit(one)) : isLive(old, one))) {
        sent.push({ ...inherit(old), version_id: from });
      } else {
        // What the live version already reaches is no new access. Anything else would be.
        return refuse(
          `"${one.name}" is a ${one.type} binding, and the live version has no binding just like ` +
            "it. An upload here can only repeat the resources that are live",
        );
      }
    }
    const keep = (body.keep_bindings ?? []) as string[];
    const kept = bindings.filter(({ name, type }) => !names.has(name) && keep.includes(type));
    const { keep_bindings: _, ...rest } = body;
    const next = {
      ...(!isEmpty(version.usage_model) && { usage_model: version.usage_model }),
      ...rest,
      bindings: [...kept.map((one) => ({ ...inherit(one), version_id: from })), ...sent],
    };
    return { body: next, state: { ...state, differences: differences(next, files, version) } };
  },

  card(body, { differences: differs }) {
    const sent = body.bindings as Binding[];
    const variables = sent
      .filter(({ type }) => VARIABLES.includes(type))
      .map(({ name, type, text, json }): CardField => {
        const label = `Variable ${JSON.stringify(name)} (${type})`;
        return type === "json" ? { label, json } : { label, text: text! };
      });
    const kept = sent.filter(({ type }) => type === "inherit").map(({ name }) => name);
    const message = messageOf(body);
    // What the user could lose comes first.
    const lists = [
      { label: "Files removed: live now, and not in the new version", items: differs?.files },
      { label: "Bindings removed: the new version cannot use these", items: differs?.removed },
      { label: "Bindings changed", items: differs?.changed },
      { label: "Bindings added", items: differs?.added },
      { label: "Settings changed from the live version", items: differs?.settings },
      { label: "Bindings kept from the live version", items: kept },
    ];
    return {
      intro:
        "Approving this adds a version made of only the files below. It does not patch the live " +
        "one: a file or binding that is live now and not listed here is left out. Visitors " +
        "keep getting the live one until a version is deployed. If this Worker has preview " +
        "addresses, the new version can be opened at its own. The preview of this change shows how " +
        "each file differs from the live version.",
      fields: [
        ...(message ? [{ label: "Message", text: message }] : []),
        ...lists.flatMap(({ label, items }) => (items?.length ? [{ label, items }] : [])),
        ...variables,
      ],
    };
  },

  async compare(worker, body, files) {
    const { live } = await worker.state();
    if (live.length > 1) {
      return {
        reason:
          "Visitors are now split between versions, so there is no one version to compare with. Approving this will not send it.",
      };
    }
    const from = live[0]?.version_id;
    const { version, live: before }: { version: Json; live: Files } =
      from === undefined
        ? { version: {}, live: { measured: [], read: async () => new Map() } }
        : await readLive(worker, from);
    const { removed, changed, added, settings } = differences(body, files, version);
    const sent = new Map((body.bindings as Binding[]).map(({ name, type }) => [name, type]));
    const kept = ((version.bindings ?? []) as Binding[]).filter(
      ({ name }) => sent.get(name) === "inherit",
    );
    return {
      ...(from !== undefined && { live: describeVersion(version) }),
      files: await compareFiles(await measureUpload(files), before, body.main_module),
      settings,
      // Live values stay hidden here as they do in every read: they can be keys.
      bindings: [
        ...removed.map((name) => `${name}: removed`),
        ...changed.map((name) => `${name}: replaces the live one, value hidden`),
        ...added.map((name) => `${name}: new`),
        ...kept.map(({ name, type }) => `${name} (${type}): kept as it is`),
      ],
    };
  },
};
