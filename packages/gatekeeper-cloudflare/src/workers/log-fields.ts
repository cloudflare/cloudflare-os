// What logs can be searched by. Whether a filter matches tells something about the field it names, so
// one that could hold what `hide.ts` takes out of an answer cannot be searched for it either.

import { isJson, type Json } from "./json.ts";

const under = (container: string, names: string) =>
  names.trim().split(/\s+/).map((name) => `${container}.${name}`);

/** Fields that Cloudflare fills in, and that never hold text from a request or from a Worker. */
const PLAIN = new Set([
  ...under(
    "$metadata",
    `account cloudService coldStart cost duration endTime endTimeNs eventSize id level metricName
    origin parentSpanId provider rayId region requestId service spanId spanStatus stackId startTime
    startTimeNs statusCode timestampNs traceDuration traceId type`,
  ),
  ...under(
    "$workers",
    `cpuTimeMs dispatchNamespace durableObjectId entrypoint eventType executionModel outcome
    preview.id preview.name preview.slug requestId scriptName scriptVersion.id scriptVersion.tag
    spanId traceId truncated wallTimeMs event.cron event.queue event.scheduledTime
    event.request.method event.request.path event.response.status`,
  ),
]);

/** The other fields that Cloudflare documents. A request's URL can be part of each of them. */
const TEXTS = new Set(
  under(
    "$metadata",
    `error errorTemplate fingerprint message messageTemplate spanName spanStatusMessage
    transactionName trigger url`,
  ),
);

/** Whether logs can have a field of this name, even where none of them does. */
export const isDocumented = (field: string): boolean => PLAIN.has(field) || TEXTS.has(field);

/** A field that holds a message or a URL, going by its name. */
const TEXT_NAME = /(message|msg|error|url|uri|href)$|(^|\.)url\./i;
const isText = (field: string) => /\$(workers|metadata)\b/.test(field) || TEXT_NAME.test(field);

const PRESENCE = ["exists", "is_null", "does_not_exist"];
const WHOLE = ["eq", "neq", "=", "!=", "in", "not_in"];
const ORDER = ["gt", "gte", "lt", "lte", ">", ">=", "<", "<="];

/**
 * Whether a filter could find out a hidden value bit by bit. Comparing a whole value only confirms
 * one that is already known, so a Worker's own fields allow that. Cloudflare's own texts do not: it
 * puts each request's URL there, and a short query is soon guessed.
 */
function guesses({ key, operation, type, value }: Json): boolean {
  const field = String(key);
  const how = String(operation).toLowerCase();
  if (PLAIN.has(field) || PRESENCE.includes(how)) return false;
  if (isText(field)) return true;
  const isNumber = type === "number" && typeof value === "number";
  return !(WHOLE.includes(how) || (isNumber && ORDER.includes(how)));
}

/** The filters in a list, and in its groups. */
export function filtersIn(filters: unknown): Json[] {
  if (!Array.isArray(filters)) return [];
  return filters
    .filter(isJson)
    .flatMap((filter) => (filter.kind === "group" ? filtersIn(filter.filters) : [filter]));
}

/** Why these filters cannot be used, if so. */
export function filterProblem(filters: unknown): string | undefined {
  const all = filtersIn(filters);
  const cut = all.find(({ key }) => String(key).startsWith("."));
  if (cut) {
    return (
      `No field is named ${JSON.stringify(cut.key)}. Put the body in single quotes: inside double ` +
      'quotes, bash turns "$workers" into nothing.'
    );
  }
  const guess = all.find(guesses);
  if (!guess) return undefined;
  return (
    `${JSON.stringify(guess.key)} cannot be searched with "${String(guess.operation)}", because it ` +
    "may hold the URL of a request, whose query is hidden. Filter on other fields, such as " +
    '"$metadata.level" or "$workers.event.request.path", and look for the text in the answer with ' +
    '`jq` or `grep`. Any field can be searched with "exists", and a field that the Worker itself ' +
    'logs with "eq" unless it holds a message or a URL.'
  );
}
