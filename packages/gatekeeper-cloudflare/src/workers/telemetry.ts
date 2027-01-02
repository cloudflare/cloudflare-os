// Workers log searches. Cloudflare answers most broken ones with zero rows and no
// error, which reads as "no errors", and their path names no Worker to check.

import { observabilityFieldKey, scopeObservabilityFilters } from "../observability-api";
import { deriveKeys } from "../observability-discovery";
import type { CloudflareObservabilityEvent } from "../types";
import type { ReadCloudflare } from "./api";
import { isHiddenInLogs } from "./hide";
import { isJson, type Json } from "./json.ts";
import { filterProblem, filtersIn, isDocumented } from "./log-fields";
import { LOG_DATASETS } from "./policy";
import type { PinnedBinding } from "./resources";

/** The body to send, or why it may not be sent. */
type Prepared = { body: Json } | { refuse: string };

/** Any date since 2001 in milliseconds is above this, and any in seconds is below. */
const MIN_MILLISECONDS = 1e12;

/** A start right at the oldest kept log moves by seconds while the search runs. */
const CLOCK_SLACK_MS = 60_000;

/** An empty answer costs one more request per field, to tell whether the field exists. */
const MAX_FILTER_KEYS = 20;
/** Cloudflare documents this as the most groups that can be inside each other. */
const MAX_FILTER_LEVELS = 4;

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

/** Picks the logs written by the connected Worker itself. */
type OwnLogs = (events: unknown[]) => Promise<unknown[]>;

/**
 * Logs name their Worker but do not give its ID, and a name can pass to another Worker while the
 * old one's logs are still kept. A version belongs to one Worker for good, so a log counts only if
 * its version is one of the connected Worker's. Those are listed once, however often this is asked.
 */
function ownLogsOf({ accountId, workerId }: PinnedBinding, get: ReadCloudflare): OwnLogs {
  const path = `/accounts/${accountId}/workers/workers/${workerId}/versions`;
  const own = new Set<unknown>();
  let page = 1;
  return async (events) => {
    const ids = events.map(versionOf).filter((id) => id !== undefined);
    while (page <= MAX_VERSION_PAGES && ids.some((id) => !own.has(id))) {
      const versions = await get(`${path}?page=${page}&per_page=${VERSIONS_PER_PAGE}`);
      if (!Array.isArray(versions)) throw new Error("No versions.");
      for (const { id } of versions.filter(isJson)) if (id !== undefined) own.add(id);
      page = versions.length < VERSIONS_PER_PAGE ? Infinity : page + 1;
    }
    return events.filter((event) => own.has(versionOf(event)));
  };
}

/** How many pages of a search to look through for the first with a log of the Worker itself. */
const MAX_LOG_PAGES = 10;

/** How many of a Worker's own logs to look through for a field. */
const SAMPLE = 100;

const resultOf = (response: unknown): Json =>
  isJson(response) && isJson(response.result) ? response.result : {};

const eventsOf = (response: unknown): { count?: unknown; events?: unknown[] } => {
  const result = resultOf(response);
  const { count, events } = isJson(result.events) ? result.events : {};
  return { count, events: Array.isArray(events) ? events : undefined };
};

/**
 * Whether Cloudflare says that it searched everything. It can also answer before it has, and what it
 * did not find by then may still be there.
 */
const isFinished = (response: unknown): boolean => {
  const { run } = resultOf(response);
  return isJson(run) && run.status === "COMPLETED";
};
const UNFINISHED =
  "Cloudflare did not say that it finished this search, so finding nothing, or a total of zero, does " +
  "not mean that nothing matched. Run it again, or search a shorter time range.";

/** Whether an answer shows anything that was found. A total is not enough, since it can be zero. */
const hasFound = ({ events, invocations, traces, agents }: Json): boolean =>
  [isJson(events) ? events.events : undefined, invocations, traces, agents].some(
    (found) => typeof found === "object" && found !== null && Object.keys(found).length > 0,
  );

/**
 * The same body with a Worker's own fields named as Cloudflare searches them. A log entry has them
 * under `source`, so that is how a script copies them, and that name matches nothing. Every check
 * of a name has to come after this, or the prefix would hide what is really asked for.
 */
function withSearchedNames(body: Json): Json {
  const renamed = (value: unknown, name: "key" | "value"): unknown => {
    if (Array.isArray(value)) return value.map((part) => renamed(part, name));
    if (!isJson(value)) return value;
    return {
      ...value,
      ...(typeof value[name] === "string" && { [name]: observabilityFieldKey(value[name]) }),
      ...("filters" in value && { filters: renamed(value.filters, name) }),
    };
  };
  const named = renamed(body, "key") as Json;
  const { parameters } = named;
  if (!isJson(parameters)) return named;
  const { calculations, groupBys } = parameters;
  return {
    ...named,
    parameters: {
      ...(renamed(parameters, "key") as Json),
      ...(calculations !== undefined && { calculations: renamed(calculations, "key") }),
      ...(groupBys !== undefined && { groupBys: renamed(groupBys, "value") }),
    },
  };
}

const filterKeys = (filters: unknown) => filtersIn(filters).map(({ key }) => String(key));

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
      'instead, such as "$metadata.level", and look for the text in the answer with `jq` or `grep`.'
    );
  }
  // Groups name their field in `value`, which elsewhere holds what to compare with.
  const groups = isJson(parameters) && Array.isArray(parameters.groupBys) ? parameters.groupBys : [];
  const fields = [...names(body), ...groups.map((group) => (isJson(group) ? group.value : undefined))];
  const hidden = fields.find((field) => typeof field === "string" && isHiddenInLogs(field));
  return hidden === undefined
    ? undefined
    : `Request headers, the query of a request's URL and fields named like a credential are hidden, so logs cannot be searched by them. Use another field than ${JSON.stringify(hidden)}, such as the request's path.`;
}

/** Limits a search to Workers logs, and refuses one that asks for any others. */
function inWorkersLogs(search: Json): Prepared {
  const { datasets = [] } = search as { datasets?: string[] };
  if (datasets.some((name) => !LOG_DATASETS.includes(name))) {
    return {
      refuse: `Only Workers logs can be read, so "datasets" must be ${JSON.stringify(LOG_DATASETS)} or left out.`,
    };
  }
  return { body: { ...search, datasets: LOG_DATASETS } };
}

/** Lists the names of log fields, or the values of one. */
export function prepareNames(given: Json): Prepared {
  const body = withSearchedNames(given);
  // The names of a query's parameters are left out of the answer, and a search would find them.
  if ("keyNeedle" in body) {
    return { refuse: '"keyNeedle" also searches fields that are hidden. List them all, and filter the answer with `jq`.' };
  }
  const problem = hiddenProblem(body);
  if (problem) return { refuse: problem };
  const { filters = [] } = body as { filters?: unknown[] };
  if (filters.length) {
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
  "matched. Searching a shorter time range may list more. Totals are never included.";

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

/**
 * What to make of a search that matched nothing: why its answer cannot be trusted, or what to say
 * beside it. A field that no log has is no proof of a mistake, since some are logged only when
 * something goes wrong, so that is only said.
 */
async function whyEmpty(
  { body, response, binding, search, listNames }: Search,
  ownLogs: OwnLogs,
): Promise<{ distrust: string } | { note: string } | undefined> {
  const { worker } = binding;
  const result = resultOf(response);
  const { from, to } = body.timeframe as Json;
  // Cloudflare moves the start up to its oldest kept log, and says so only here.
  const run = isJson(result.run) && isJson(result.run.timeframe) ? result.run.timeframe : {};
  if (Number(run.from) > Number(from) + CLOCK_SLACK_MS) {
    return {
      distrust:
        `Cloudflare keeps no logs from before ${run.from}, so it did not search the whole time ` +
        `range, and nothing was found in the rest. Search again with "from" at ${run.from} or later, and ` +
        "tell the user which range was searched.",
    };
  }
  const keys = [...new Set(filterKeys((body.parameters as Json).filters))];
  const asked = keys.filter((key) => !isDocumented(key));
  if (!asked.length) return undefined;
  const quoted = (names: string[]) => names.map((key) => `"${key}"`).join(", ");
  const advice =
    "It may be logged only when something goes wrong, or the name may be wrong: copy it from a log entry.";
  if (worker !== undefined) {
    // Cloudflare lists field names for the whole account whatever filter it is given, so asking
    // it would tell a one-Worker connection about the others. Its own logs can only suggest.
    const parameters = {
      filters: scopeObservabilityFilters(worker),
      filterCombination: "and",
      datasets: LOG_DATASETS,
    };
    const { queryId, timeframe } = body;
    const recent = { queryId, timeframe, dry: true, view: "events", limit: SAMPLE, parameters };
    const sample = eventsOf(await search(recent)).events;
    if (!sample?.every(isFrom(worker))) throw new Error("Not limited to the Worker.");
    const own = await ownLogs(sample);
    if (!own.length) return undefined;
    const names = new Set(deriveKeys(own as CloudflareObservabilityEvent[]).map(({ key }) => key));
    const absent = asked.filter((key) => !names.has(key));
    if (!absent.length) return undefined;
    return {
      note: `None of this Worker's logs checked in this time range has a field named ${quoted(absent)}. ${advice}`,
    };
  }
  const known = await Promise.all(
    asked.map(async (key) => {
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
  const unknown = asked.filter((_, i) => !known[i]);
  if (!unknown.length) return undefined;
  return { note: `No log in this time range has a field named ${quoted(unknown)}. ${advice}` };
}

/** Checks a search, and limits it to the connected Worker if there is one. */
export function prepareQuery(given: Json, worker: string | undefined): Prepared {
  const body = withSearchedNames(given);
  // First, since it is what a script most often leaves out.
  if (body.dry !== true) return { refuse: 'A telemetry query is saved to the account unless its body has "dry": true.' };
  const problem = hiddenProblem(body);
  if (problem) return { refuse: problem };
  const { parameters, timeframe } = body;
  const filtered = isJson(parameters) ? filterProblem(parameters.filters) : undefined;
  if (filtered) return { refuse: filtered };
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
  const { from, to } = timeframe as Json;
  if ([from, to].some((time) => !(Number(time) >= MIN_MILLISECONDS))) {
    return { refuse: '"timeframe" needs "from" and "to" in Unix milliseconds, not seconds.' };
  }
  const search = inWorkersLogs(parameters);
  if ("refuse" in search) return search;
  const limited = { ...body, parameters: search.body };
  return worker === undefined ? { body: limited } : limitTo(limited, search.body, worker);
}

/** How many groups the deepest filter is in. */
const levelsOf = (filters: unknown[]): number =>
  filters.reduce<number>(
    (most, filter) =>
      isJson(filter) && filter.kind === "group"
        ? Math.max(most, 1 + levelsOf(filter.filters as unknown[]))
        : most,
    0,
  );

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
  const { filters = [], filterCombination = "and" } = parameters as {
    filters?: unknown[];
    filterCombination?: string;
  };
  // Beside ours an "or" would undo it, so it goes in a group of its own. Cloudflare refuses an empty
  // group, and counts each one towards its limit, so there is none that is not needed.
  const isBeside = !filters.length || filterCombination.toLowerCase() === "and";
  const own = isBeside ? filters : [{ kind: "group", filterCombination, filters }];
  if (levelsOf(own) > MAX_FILTER_LEVELS) {
    return {
      refuse:
        `Cloudflare allows filter groups inside each other ${MAX_FILTER_LEVELS} levels deep, and this search has more. ` +
        'A connection to one Worker adds a level around a "filterCombination" of "or" in "parameters". ' +
        "Use fewer levels.",
    };
  }
  return {
    body: {
      ...body,
      parameters: {
        ...parameters,
        filterCombination: "and",
        filters: [...scopeObservabilityFilters(worker), ...own],
      },
    },
  };
}

/** Why the script must not get an answer, or what it gets instead of it, if anything. */
export async function inspectQuery(call: Search): Promise<string | { result: Json } | undefined> {
  const { body, response, binding, search, get } = call;
  const { worker } = binding;
  const ownLogs = ownLogsOf(binding, get);
  let { events } = eventsOf(response);
  if (worker !== undefined) {
    let own: unknown[] = [];
    let finished = isFinished(response);
    for (let page = 1; ; page++) {
      if (!events?.every(isFrom(worker))) {
        return `Cloudflare's answer was not limited to the Worker "${worker}", so it was withheld.`;
      }
      own = await ownLogs(events);
      // The next page starts after the last log of this one. If all of them are left out, the script
      // has no log to go on from, so that is done here.
      const last = events.at(-1) as CloudflareObservabilityEvent | undefined;
      if (own.length || !last?.$metadata.id || page === MAX_LOG_PAGES) break;
      const next = await search({ ...body, offset: last.$metadata.id });
      finished &&= isFinished(next);
      events = eventsOf(next).events;
    }
    if (!own.length && !finished) return UNFINISHED;
    // From here on, nothing may differ because a log was left out: an answer that did would tell
    // whether an earlier Worker's logs matched. So the note is always there, whether the logs or
    // the pages ran out is not said, `run` is that of the first page, and Cloudflare's totals and
    // statistics, which cover every match, are left out.
    const why = own.length || body.offset !== undefined ? undefined : await whyEmpty(call, ownLogs);
    if (why && "distrust" in why) return why.distrust;
    const { statistics: _, ...run } = (resultOf(response).run ?? {}) as Json;
    const note = [ONE_WORKER_NOTE, why?.note].filter(Boolean).join(" ");
    return { result: { run, events: { events: own, note } } };
  }
  if (hasFound(resultOf(response))) return undefined;
  if (!isFinished(response)) return UNFINISHED;
  // Other views answer without events, so a missing list says nothing about them.
  if (body.view !== "events") return undefined;
  if (!events) return UNFINISHED;
  const why = await whyEmpty(call, ownLogs);
  if (!why) return undefined;
  if ("distrust" in why) return why.distrust;
  const result = resultOf(response);
  return { result: { ...result, events: { ...(result.events as Json), note: why.note } } };
}
