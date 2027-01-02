// What a script never sees in an answer: values that could be credentials, and other Workers that
// its collaborators' access cannot be checked for.

import { isJson, type Json } from "./json.ts";

/** What a script sees in place of a hidden value. A change that contains it is refused. */
export const HIDDEN = "[hidden]";

/** A field named like a credential, documented or not. */
const SENSITIVE_NAME = /secret|token|key|password|passwd|credential/i;
/** Values of variables, which often hold a key, and in logs the headers of a request. */
const SENSITIVE_FIELDS = ["json", "text", "key_base64", "key_jwk", "jwt", "headers"];

/**
 * The query of a URL once it is taken apart. Tracing calls it `url.query`, and Cloudflare keeps that
 * of a logged request under `$workers`. A Worker's own `query` or `search` can be anything.
 */
const QUERY_FIELD =
  /(^|\.)(url\.(query|search)|(query|search)[_-]?params|query[_-]?string|\$(workers|metadata)\.(.+\.)?(query|search))(\.|$)/i;
/** The URL of a logged request. An answer shows it without its query. */
const REQUEST_URL = /(^|\.)\$(workers|metadata)\.(.+\.)?url(\.|$)/;
/**
 * A text up to where a URL in it must end. An apostrophe can be part of one. So can a backslash where
 * the text is JSON, as in `\u0026`, but not one that escapes a quote or a line break.
 */
const UNBROKEN = /(?:[^\s"<>\\]+|\\(?!\\{0,3}["nrt]))+/g;

/**
 * Takes the query out of each URL in a text, whether or not it names a host. Signed links carry a
 * credential there under a name that tells nothing, and a log's message repeats the URL.
 */
const withoutQueries = (text: string) =>
  text.replace(UNBROKEN, (part) => {
    const at = part.indexOf("?");
    if (at === -1 || at === part.length - 1) return part;
    // Not every question mark starts a query: `a?.b is not a function`.
    return part.includes("/") || part.includes("=", at) ? part.slice(0, at + 1) + HIDDEN : part;
  });

/** Whether a field is part of a URL's query. Its name can hold a parameter, which can be a value. */
export const isQueryField = (field: string): boolean => QUERY_FIELD.test(field);

/** Whether a field is hidden in a log entry, by its own name or that of one it is under. */
export const isHiddenInLogs = (field: string): boolean =>
  SENSITIVE_NAME.test(field) ||
  QUERY_FIELD.test(field) ||
  REQUEST_URL.test(field) ||
  field.split(/[^\w-]+/).some((name) => SENSITIVE_FIELDS.includes(name));

/**
 * Where an answer about logs names a field or counts tokens. By path, because log entries are
 * whatever a Worker logged: a field called `key` or `token` in one stays hidden.
 */
const LOG_FIELD_NAMES = new Set(
  [
    "key",
    "agents.inputTokens",
    "agents.outputTokens",
    "calculations.aggregates.groups.key",
    "calculations.series.data.groups.key",
    "compare.aggregates.groups.key",
    "compare.series.data.groups.key",
    "events.fields.key",
    "run.query.parameters.calculations.key",
    "run.query.parameters.calculations.keyType",
    "run.query.parameters.filters.key",
    "run.query.parameters.havings.key",
  ].map((path) => JSON.stringify(["result", ...path.split(".")])),
);

/**
 * Hides fields by name at any depth. `null` and booleans stay, since they say only whether the field
 * is set. Lists are looked through, and a path is kept as names because a name can hold dots.
 */
export function hide(value: unknown, isLogs: boolean, path: readonly string[] = []): unknown {
  if (Array.isArray(value)) return value.map((item) => hide(item, isLogs, path));
  if (isLogs && typeof value === "string") return withoutQueries(value);
  if (!isJson(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => {
      const here = [...path, name];
      // A secret's own name is no value, and Cloudflare never sends the value back.
      const isName = isLogs ? LOG_FIELD_NAMES.has(JSON.stringify(here)) : name === "secret_name";
      const isHidden =
        SENSITIVE_FIELDS.includes(name) ||
        (isLogs && QUERY_FIELD.test(here.join("."))) ||
        (SENSITIVE_NAME.test(name) && !isName && typeof inner !== "boolean");
      return [
        isLogs ? withoutQueries(name) : name,
        isHidden && inner !== null ? HIDDEN : hide(inner, isLogs, here),
      ];
    }),
  );
}

type References = Partial<
  Record<"workers" | "durable_objects" | "dispatch_namespace_outbounds", Json[]>
>;

/** The other Workers that a Worker's `references` name. */
const usedBy = ({
  workers = [],
  durable_objects = [],
  dispatch_namespace_outbounds = [],
}: References) => [
  ...workers.map(({ id }) => id),
  ...[...durable_objects, ...dispatch_namespace_outbounds].map(({ worker_id }) => worker_id),
];

/** Lists of other Workers by name. Access is checked by permanent ID, so these cannot be shown. */
const NAME_LISTS = ["exports_reconciliation", "tail_consumers"];
/** The Worker that gave or was given a Durable Object class. */
const MOVES = ["from_script", "transfer_from", "transferred_to"];
/** The Worker a binding leads to. Elsewhere these name the Worker that was asked about. */
const TARGETS = ["service", "script_name"];

/**
 * Hides other Workers that Cloudflare gives by name only. A binding keeps its own name and type, and
 * shows that its target is hidden -- one without `script_name` would seem to lead to this Worker.
 */
function hideNames(value: unknown, inBinding = false): void {
  if (typeof value !== "object" || value === null) return;
  const item = value as Json;
  for (const [name, inner] of Object.entries(item)) {
    const other = MOVES.includes(name) || (inBinding && TARGETS.includes(name));
    if (NAME_LISTS.includes(name)) delete item[name];
    else if (other && typeof inner === "string") item[name] = HIDDEN;
    else hideNames(inner, inBinding || name === "bindings" || name === "env");
  }
}

/**
 * Hides the other Workers in an answer, and returns the ones left, by ID. A one-Worker connection
 * covers none, so shows none. Throws for one that has no ID to check access by.
 */
export function otherWorkers(data: unknown, oneWorker: boolean): string[] {
  hideNames(data);
  const { result } = (data ?? {}) as { result?: Json | Json[] };
  const named: unknown[] = [];
  for (const item of [result].flat()) {
    if (!item) continue;
    if (oneWorker) delete item.references;
    else named.push(...usedBy((item.references ?? {}) as References));
  }
  return permanentIds(named);
}

export function permanentIds(ids: unknown[]): string[] {
  if (!ids.every((id) => typeof id === "string" && id !== ""))
    throw new Error("A Worker has no ID.");
  return ids as string[];
}
