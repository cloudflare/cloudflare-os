// Workers log searches. Cloudflare answers most broken ones with zero rows and no
// error, which reads as "no errors", and their path names no Worker to check.

import { SENSITIVE_NAME } from "@gadgets/gatekeeper-http/policy";
import { scopeObservabilityFilters } from "../observability-api";
import { deriveKeys } from "../observability-discovery";
import type { CloudflareObservabilityEvent } from "../types";
import type { Json, ReadCloudflare } from "./change";
import { API_BASE_PATH, LOG_DATASETS, NOT_DRY, policy } from "./policy";
import type { PinnedBinding } from "./resources";

/** The body to send, or why it may not be sent. */
type Prepared = { body: Json } | { refuse: string };

const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Any date since 2001 in milliseconds is above this, and any in seconds is below. */
const MIN_MILLISECONDS = 1e12;

/** A start right at the oldest kept log moves by seconds while the search runs. */
const CLOCK_SLACK_MS = 60_000;

/** An empty answer costs one more request per field, to tell whether the field exists. */
const MAX_FILTER_KEYS = 20;

/** What a one-Worker search may set. All of it only narrows or pages the events. */
const WORKER_FIELDS = [
  "queryId", "dry", "view", "timeframe", "limit", "offset", "offsetDirection", "parameters",
];
const WORKER_PARAMETERS = ["filters", "filterCombination", "datasets"];

/** Whether a log really is this Worker's: Cloudflare could ignore our filter without saying so. */
const isFrom = (worker: string) => (event: unknown) =>
  isJson(event) && isJson(event.$metadata) && event.$metadata.service === worker;

/** Versions are listed newest first, so recent logs need one page. Older ones may need them all. */
const VERSIONS_PER_PAGE = 100;
const MAX_VERSION_PAGES = 10;

const versionOf = (event: unknown): unknown => {
  const workers = isJson(event) && isJson(event.$workers) ? event.$workers : {};
  return isJson(workers.scriptVersion) ? workers.scriptVersion.id : undefined;
};

/**
 * The logs written by the connected Worker itself. Logs name their Worker but do not give its ID,
 * and a name can pass to another Worker while the old one's logs are still kept. A version belongs
 * to one Worker for good, so a log counts only if its version is one of the connected Worker's.
 */
async function ownLogs(
  events: unknown[],
  { accountId, workerId }: PinnedBinding,
  get: ReadCloudflare,
): Promise<unknown[]> {
  const missing = new Set<unknown>(events.map(versionOf).filter((id) => id !== undefined));
  const own = new Set<unknown>();
  const path = `${API_BASE_PATH}/accounts/${accountId}/workers/workers/${workerId}/versions`;
  for (let page = 1; missing.size && page <= MAX_VERSION_PAGES; page++) {
    const versions = await get(`${path}?page=${page}&per_page=${VERSIONS_PER_PAGE}`);
    if (!Array.isArray(versions)) throw new Error("No versions.");
    for (const { id } of versions.filter(isJson)) if (missing.delete(id)) own.add(id);
    if (versions.length < VERSIONS_PER_PAGE) break;
  }
  return events.filter((event) => own.has(versionOf(event)));
}

/** How many of a Worker's own logs to look through for a field. */
const SAMPLE = 100;

const resultOf = (response: unknown): Json =>
  isJson(response) && isJson(response.result) ? response.result : {};

const eventsOf = (response: unknown): { count?: unknown; events?: unknown[] } => {
  const result = resultOf(response);
  const { count, events } = isJson(result.events) ? result.events : {};
  return { count, events: Array.isArray(events) ? events : undefined };
};

function filterKeys(filters: unknown): string[] {
  if (!Array.isArray(filters)) return [];
  return filters.filter(isJson).flatMap((filter) =>
    filter.kind === "group" ? filterKeys(filter.filters) : [String(filter.key)],
  );
}

/** Whether the gate would hide this field in a log entry, for its own name or for one it is under. */
const isHidden = (field: string): boolean =>
  SENSITIVE_NAME.test(field) || field.split(/[^\w-]+/).some((name) => policy.redact?.includes(name));

/**
 * Naming a field that is hidden in log entries would tell its value another way: as a group, as a
 * listed value, or by whether a filter matches. So would text searched for in every field, which
 * Cloudflare cannot limit to the others.
 */
function hiddenProblem(body: Json): string | undefined {
  const names = (value: unknown): unknown[] => {
    if (Array.isArray(value)) return value.flatMap(names);
    if (!isJson(value)) return [];
    return [value.key, ...Object.values(value).flatMap(names)];
  };
  const { parameters } = body;
  if ("needle" in body || (isJson(parameters) && "needle" in parameters)) {
    return (
      '"needle" also searches request headers and other hidden fields. Filter on a field ' +
      'instead, such as "$metadata.message" or "$metadata.error" with "operation": "includes".'
    );
  }
  // Groups name their field in `value`, which elsewhere holds what to compare with.
  const groups = isJson(parameters) && Array.isArray(parameters.groupBys) ? parameters.groupBys : [];
  const fields = [...names(body), ...groups.map((group) => (isJson(group) ? group.value : undefined))];
  const hidden = fields.find((field) => typeof field === "string" && isHidden(field));
  return hidden === undefined
    ? undefined
    : `Request headers and fields named like a credential are hidden, so logs cannot be searched by them. Use another field than ${JSON.stringify(hidden)}.`;
}

/** Limits a search to Workers logs, and refuses one that asks for any others. */
function inWorkersLogs(search: Json): Prepared {
  const { datasets = [] } = search;
  if (!Array.isArray(datasets) || datasets.some((name) => !LOG_DATASETS.includes(name))) {
    return {
      refuse: `Only Workers logs can be read, so "datasets" must be ${JSON.stringify(LOG_DATASETS)} or left out.`,
    };
  }
  return { body: { ...search, datasets: LOG_DATASETS } };
}

/** Lists the names of log fields, or the values of one. */
export function prepareNames(body: Json): Prepared {
  const problem = hiddenProblem(body);
  if (problem) return { refuse: problem };
  const { filters = [] } = body;
  if (!Array.isArray(filters) || filters.length) {
    return {
      refuse:
        'Cloudflare ignores "filters" here and would answer for every Worker. To filter, search ' +
        'events with `cf o11y telemetry query` and "view": "events", and read the fields there.',
    };
  }
  return inWorkersLogs(body);
}

/** Without this, an empty list would read as "no errors". */
const ONE_WORKER_NOTE =
  "Only logs that match a version of the connected Worker are listed. Any others are left out, such " +
  "as those of an earlier Worker with the same name, so an empty list does not prove that nothing " +
  "matched. Totals are never included.";

/** An answered search. */
type Search = {
  /** As it was sent. */
  body: Json;
  /** With what the script may not see already hidden. */
  response: unknown;
  binding: PinnedBinding;
  /** These answer as Cloudflare did: a hidden field is still a field that logs have. */
  search(body: Json): Promise<unknown>;
  listNames(body: Json): Promise<unknown>;
  get: ReadCloudflare;
};

/** Why a search that matched nothing may be wrong, if anything points to that. */
async function whyEmpty({
  body, response, binding, search, listNames, get,
}: Search): Promise<string | undefined> {
  const { worker } = binding;
  const result = resultOf(response);
  const { from, to } = body.timeframe as Json;
  // Cloudflare moves the start up to its oldest kept log, and says so only here.
  const run = isJson(result.run) && isJson(result.run.timeframe) ? result.run.timeframe : {};
  if (Number(run.from) > Number(from) + CLOCK_SLACK_MS) {
    return (
      `Cloudflare keeps no logs from before ${run.from}, so it did not search the whole time ` +
      `range, and nothing was found in the rest. Search again with "from" at ${run.from} or later, and ` +
      "tell the user which range was searched."
    );
  }
  const keys = [...new Set(filterKeys((body.parameters as Json).filters))];
  const advice =
    'Copy field names from a log entry, without the "source." prefix. Put the body in single ' +
    'quotes: inside double quotes, bash turns "$workers" into nothing.';
  if (worker !== undefined) {
    // Cloudflare lists field names for the whole account whatever filter it is given, so asking
    // it would tell a one-Worker connection about the others. Its own logs can only suggest.
    const asked = keys.filter((key) => key !== "$metadata.service");
    if (!asked.length) return undefined;
    const parameters = {
      filters: scopeObservabilityFilters(worker),
      filterCombination: "and",
      datasets: LOG_DATASETS,
    };
    const { queryId, timeframe } = body;
    const recent = { queryId, timeframe, dry: true, view: "events", limit: SAMPLE, parameters };
    const sample = eventsOf(await search(recent)).events;
    if (!sample?.every(isFrom(worker))) throw new Error("Not limited to the Worker.");
    const own = await ownLogs(sample, binding, get);
    if (!own.length) return undefined;
    const names = new Set(deriveKeys(own as CloudflareObservabilityEvent[]).map(({ key }) => key));
    const absent = asked.filter((key) => !names.has(key));
    if (!absent.length) return undefined;
    return (
      "No log of this Worker was found, and none of its logs checked in this time range " +
      `has a field named ${absent.map((key) => `"${key}"`).join(", ")}. The name may be wrong. ` +
      advice
    );
  }
  const known = await Promise.all(
    keys.map(async (key) => {
      const names = await listNames({
        from,
        to,
        datasets: LOG_DATASETS,
        filters: [],
        limit: 1000,
        keyNeedle: { value: key },
      });
      if (!isJson(names) || !Array.isArray(names.result)) throw new Error("No field names.");
      return names.result.some((name) => isJson(name) && name.key === key);
    }),
  );
  const unknown = keys.filter((_, i) => !known[i]);
  if (!unknown.length) return undefined;
  return (
    `No log in this time range has a field named ${unknown.map((key) => `"${key}"`).join(", ")}, ` +
    `so finding nothing does not mean there were no errors. ${advice}`
  );
}

/** Checks a search, and limits it to the connected Worker if there is one. */
export function prepareQuery(body: Json, worker: string | undefined): Prepared {
  // The gate checks this too. Said first here, since it is what a script most often leaves out.
  if (body.dry !== true) return { refuse: `${NOT_DRY}.` };
  const problem = hiddenProblem(body);
  if (problem) return { refuse: problem };
  const { parameters, timeframe } = body;
  if (!isJson(parameters)) {
    return {
      refuse:
        'Add "parameters": {} to the body, with any filters inside it. Without it Cloudflare ' +
        "looks for a saved query with this queryId.",
    };
  }
  if (new Set(filterKeys(parameters.filters)).size > MAX_FILTER_KEYS) {
    return { refuse: `A search can filter on at most ${MAX_FILTER_KEYS} different fields.` };
  }
  const times = isJson(timeframe) ? [timeframe.from, timeframe.to] : [];
  if (!times.length || times.some((time) => !(Number(time) >= MIN_MILLISECONDS))) {
    return { refuse: '"timeframe" needs "from" and "to" in Unix milliseconds, not seconds.' };
  }
  const search = inWorkersLogs(parameters);
  if ("refuse" in search) return search;
  const limited = { ...body, parameters: search.body };
  return worker === undefined ? { body: limited } : limitTo(limited, search.body, worker);
}

function limitTo(body: Json, parameters: Json, worker: string): Prepared {
  const extra = [
    ...Object.keys(body).filter((key) => !WORKER_FIELDS.includes(key)),
    ...Object.keys(parameters).filter((key) => !WORKER_PARAMETERS.includes(key)),
  ];
  // Only events name their Worker, so only events can be checked on the way back.
  if (body.view !== "events" || extra.length) {
    return {
      refuse:
        `This connection covers only the Worker "${worker}", so "view" must be "events"` +
        `${extra.length ? ` and the body cannot set ${extra.join(", ")}` : ""}. ` +
        "For anything else, ask the user for a connection to the whole account.",
    };
  }
  const { filters = [], filterCombination = "and" } = parameters;
  if (!Array.isArray(filters)) return { refuse: '"filters" must be an array.' };
  // The caller's filters go in their own group: beside ours, an "or" would undo it.
  const group = { kind: "group", filterCombination, filters };
  return {
    body: {
      ...body,
      parameters: {
        ...parameters,
        filterCombination: "and",
        // Cloudflare refuses an empty group.
        filters: [...scopeObservabilityFilters(worker), ...(filters.length ? [group] : [])],
      },
    },
  };
}

/** Why the script must not get an answer, or what it gets instead of it, if anything. */
export async function inspectQuery(call: Search): Promise<string | { result: Json } | undefined> {
  const { body, response, binding, get } = call;
  const { worker } = binding;
  const { events } = eventsOf(response);
  if (worker !== undefined) {
    if (!events?.every(isFrom(worker))) {
      return `Cloudflare's answer was not limited to the Worker "${worker}", so it was withheld.`;
    }
    // From here on, nothing may differ because a log was left out: an answer that did would tell
    // whether an earlier Worker's logs matched. So the note is always there, and Cloudflare's
    // totals and statistics, which cover every match, never are.
    const own = await ownLogs(events, binding, get);
    const why = own.length || body.offset !== undefined ? undefined : await whyEmpty(call);
    if (why) return why;
    const { statistics: _, ...run } = (resultOf(response).run ?? {}) as Json;
    const checked = { run, events: { events: own, note: ONE_WORKER_NOTE } };
    return { result: checked };
  }
  // Other views answer without events, so a missing list says nothing about them.
  if (body.view !== "events" || events?.length) return undefined;
  return whyEmpty(call);
}
