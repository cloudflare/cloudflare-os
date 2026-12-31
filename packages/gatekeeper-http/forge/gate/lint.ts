/** Fails the build when a policy and an API's description disagree, or a decision was left out. */

import { bindingNames, bindSources, SENSITIVE_NAME, type AnyPolicy, type Subresource } from "../../src/policy.ts";
import type { CompiledRoute } from "../../src/routes.ts";
import { textProblem, type JsonSchema } from "../../src/schema.ts";
import type { Compiled } from "./compile.ts";

type Definitions = Record<string, JsonSchema>;

const resolve = (schema: JsonSchema, definitions: Definitions): JsonSchema => {
  while (schema.$ref !== undefined) schema = definitions[schema.$ref]!;
  return schema;
};
const partsOf = ({ allOf = [], anyOf = [], oneOf = [] }: JsonSchema): JsonSchema[] => [...allOf, ...anyOf, ...oneOf];

/** Whether a value can only be `true`, `false` or `null`, which is a flag and no secret. */
function isFlag(schema: JsonSchema, definitions: Definitions, depth = 0): boolean {
  const s = resolve(schema, definitions);
  if (s.type !== undefined) return s.type === "boolean";
  if (s.enum) return s.enum.some(one => one !== null) && s.enum.every(one => one === null || typeof one === "boolean");
  const parts = partsOf(s).filter(part => resolve(part, definitions).type !== "null");
  return depth < 8 && parts.length > 0 && parts.every(part => isFlag(part, definitions, depth + 1));
}

/** Whether a schema, any it is made of, or the entries it holds are marked never sent, or secret. */
function isMarked(schema: JsonSchema, definitions: Definitions, seen = new Set<JsonSchema>()): boolean {
  const s = resolve(schema, definitions);
  if (seen.has(s)) return false;
  seen.add(s);
  const entries = [s.items, s.additionalProperties].filter(one => typeof one === "object");
  return s.writeOnly === true || s.sensitive === true || [...partsOf(s), ...entries].some(part => isMarked(part, definitions, seen));
}

/**
 * Every field of a response that looks like a credential, or that the description marks `writeOnly`,
 * and so should never have sent, or `x-forge-sensitive`. Each has its path, and its name apart from
 * that, since a name can hold dots. A schema that holds itself is walked once.
 */
export function sensitivePaths(schema: JsonSchema, definitions: Definitions): { path: string; name: string; flag: boolean }[] {
  const found = new Map<string, { path: string; name: string; flag: boolean }>();
  const walk = (at: string, node: JsonSchema, inside: readonly string[]): void => {
    if (node.$ref !== undefined) {
      if (inside.includes(node.$ref)) return;
      inside = [...inside, node.$ref];
    }
    const s = resolve(node, definitions);
    for (const [name, field] of Object.entries(s.properties ?? {})) {
      const path = at === "" ? name : `${at}.${name}`;
      const flag = isFlag(field, definitions);
      // A flag such as `has_password` holds no credential.
      if (isMarked(field, definitions) || (SENSITIVE_NAME.test(name) && !flag)) {
        const key = JSON.stringify([path, name]);
        // One answer can have it as text and another as a marked flag, which only `redact` can hide.
        found.set(key, { path, name, flag: flag || found.get(key)?.flag === true });
      }
      walk(path, field, inside);
    }
    if (s.items) walk(`${at}[]`, s.items, inside);
    if (typeof s.additionalProperties === "object") walk(`${at}.*`, s.additionalProperties, inside);
    for (const part of partsOf(s)) walk(at, part, inside);
  };
  walk("", schema, []);
  return [...found.values()];
}

/** Every field of a request that is required but not described, so that the gate refuses a body with it and one without. */
function unsendable(schema: JsonSchema, definitions: Definitions): string[] {
  const found = new Set<string>();
  // `parts` are the schemas that describe one value together.
  const walk = (at: string, parts: readonly JsonSchema[], inside: readonly JsonSchema[]): void => {
    const all: JsonSchema[] = [];
    const add = (part: JsonSchema): void => {
      const s = resolve(part, definitions);
      if (inside.includes(s) || all.includes(s)) return;
      all.push(s);
      partsOf(s).forEach(add);
    };
    parts.forEach(add);
    const named = Map.groupBy(all.flatMap(s => Object.entries(s.properties ?? {})), ([name]) => name);
    if (!all.some(s => s.additionalProperties)) {
      for (const name of all.flatMap(s => s.required ?? [])) if (!named.has(name)) found.add(at ? `${at}.${name}` : name);
    }
    const seen = [...inside, ...all];
    for (const [name, fields] of named) walk(at ? `${at}.${name}` : name, fields.map(([, field]) => field), seen);
    const items = all.flatMap(s => s.items ? [s.items] : []);
    if (items.length > 0) walk(`${at}[]`, items, seen);
  };
  walk("", [schema], []);
  return [...found];
}

/** Whether a schema describes a value at `path`, and whether every way there promises one. */
function lookUp(schema: JsonSchema, path: string, definitions: Definitions): "missing" | "nullable" | "present" | "no ID" {
  let at = [schema];
  let nullable = false;
  const expand = (node: JsonSchema, depth = 0): JsonSchema[] => {
    const s = resolve(node, definitions);
    if (s.nullable) nullable = true;
    return depth > 10 ? [s] : [s, ...partsOf(s).flatMap(part => expand(part, depth + 1))];
  };
  for (const step of path.split(/\.|(?=\[\])/).filter(Boolean)) {
    at = at.flatMap(node => expand(node)).flatMap(s => step === "[]" ? s.items ? [s.items] : []
      : s.properties && Object.hasOwn(s.properties, step) ? [s.properties[step]!]
        : typeof s.additionalProperties === "object" ? [s.additionalProperties] : []);
    if (at.length === 0) return "missing";
  }
  const ends = at.flatMap(node => expand(node));
  if (ends.every(s => s.type ? ["object", "array", "boolean", "null"].includes(s.type) : s.properties || s.items || partsOf(s).length > 0)) return "no ID";
  return nullable ? "nullable" : "present";
}

/**
 * Query parameters that carry a credential, or that pick an answer's fields or format, which can leave
 * out what `bind` and `subresources` read or add what the description does not cover.
 */
const RISKY_QUERY = /^(\$?(select|expand|fields|format|callback|alt)|jsonp|\$?\.?xgafv|(access|oauth|auth|api)?[_-]?(token|key)|authorization|password|(client[_-]?)?secret)$/i;

const UNNAMED = "its whole answer, or each entry in it, is marked as a credential, and only a field with a name can be hidden";

/** Every way `policy` fails to fit what was compiled, each naming its route. Adds hints to `compiled.notes`. */
export function lint(policy: AnyPolicy, { routes, testing, refusals, operations, problems: found, notes }: Compiled): string[] {
  const problems = [...found];
  if (!/^https:/i.test(policy.baseUrl)) problems.push(`baseUrl has to be https: every request to it carries the credentials`);
  const required = new Set(bindingNames(policy).filter(one => one.required).map(({ name }) => name));
  const refused = new Map<string, string[]>();
  const compiled = new Map(routes.routes.map(route => [route.route, route]));
  const known = new Set([
    ...(policy.bind ?? []), ...Object.keys(policy.pin ?? {}),
    ...(policy.everyRead ?? []).flatMap(rule => Object.values(rule)).map(source => source.slice("binding:".length)),
  ]);

  if (!policy.everyRead?.some(rule => Object.values(rule).some(source => source.startsWith("binding:") && source.length > "binding:".length))) problems.push("everyRead: has to name what the binding is to, such as its account");
  for (const rule of policy.everyRead ?? []) {
    for (const source of Object.values(rule)) {
      if (!source.startsWith("binding:")) problems.push(`everyRead: "${source}" has to be a binding: value`);
      if (source.endsWith("?")) problems.push(`everyRead: "${source}" cannot be optional: a read reported without it would be open to all`);
    }
  }

  /** Checks one `where:path` against the route it reads. */
  function checkSource(source: string, route: CompiledRoute, response: JsonSchema | undefined, say: (message: string) => void): void {
    const [, where, path, optional] = /^(\w+):(.*?)(\??)$/.exec(source) ?? [];
    if (where === "path") { if (!route.path[path!]) say(`"${source}" is not in its path`); return; }
    if (where === "query") {
      const rule = policy.reads[route.route] ?? policy.writes?.[route.route];
      if (!route.query[path!]) say(`"${source}" is not one of its query parameters`);
      else if (!(rule?.query ? rule.query.includes(path!) : policy.reads[route.route]) && !Object.hasOwn(rule?.fixedQuery ?? {}, path!)) {
        say(`"${source}" is a parameter that no caller can give. List it in query, or give it in fixedQuery`);
      }
      return;
    }
    if (where === "binding") {
      if (!known.has(path!)) say(`"${source}" is not in bind, pin or everyRead, so nothing says the binding has it`);
      return;
    }
    if (where !== "body" && where !== "response") { say(`"${source}" has to start with path:, query:, body:, binding: or response:`); return; }
    const [schema, definitions] = where === "body" ? [route.body?.schema, routes.definitions] : [response, testing.definitions];
    if (!schema) { say(`"${source}" names a ${where} the API does not describe. Describe it in an overlay`); return; }
    const state = lookUp(schema, path!.replaceAll("[*]", "[]"), definitions);
    if (state === "no ID") say(`"${source}" is an object, a list or a flag, which cannot be an ID`);
    else if (state === "missing") say(`"${source}" is not in the ${where} the API describes`);
    else if (state === "nullable" && !optional) {
      notes.push(`${route.route}: "${source}" can be null, and the answer is then withheld. End it with ? if that is safe`);
    }
  }

  /** Checks a `GET` that is asked first: it exists, and the values that fill its path are at hand. */
  function checkGuard({ read, from }: { read: string; from: string }, given: readonly string[], say: (message: string) => void): void {
    const guard = compiled.get(read);
    if (!guard || !policy.reads[read]) { say(`asks "${read}", which is not one of the policy's reads`); return; }
    for (const name of Object.keys(guard.path)) if (!given.includes(name)) say(`asks "${read}" without a ${name}`);
    for (const [name, { required }] of Object.entries(guard.query)) {
      if (required && !Object.hasOwn(policy.reads[read].fixedQuery ?? {}, name)) {
        say(`asks "${read}", which needs the query parameter "${name}". Give it in that read's fixedQuery`);
      }
    }
    checkSource(from, guard, testing.responses[read], say);
  }

  for (const [name, pin] of Object.entries(policy.pin ?? {})) {
    checkGuard(pin, [...known], message => problems.push(`pin.${name}: ${message}`));
  }

  for (const [kind, rules] of [["read", policy.reads], ["write", policy.writes ?? {}]] as const) {
    for (const [name, rule] of Object.entries(rules)) {
      const route = compiled.get(name);
      if (!route) continue;
      const say = (message: string): void => { problems.push(`${name}: ${message}`); };
      const response = kind === "read" ? testing.responses[name] : undefined;
      let fromResponse = false;
      const check = (source: string): void => {
        fromResponse ||= source.startsWith("response:");
        if (kind === "write" && source.startsWith("response:")) say(`"${source}" is known only once the change is made. Use { read, from }`);
        else checkSource(source, route, response, say);
      };
      const shown = (source: string): void => {
        if (source.includes("[*]")) say(`"${source}" uses [*], which only bind has. Every entry is already meant by []`);
        check(source);
      };
      for (const [bound, source] of bindSources(rule.bind)) {
        for (const given of typeof source === "string" ? [source] : Object.values(source.with ?? {})) {
          const field = /^body:([^.[\]?]+)/.exec(given)?.[1];
          if (kind === "write" && field && Object.hasOwn(policy.writes![name]!.unsent ?? {}, field)) {
            say(`bind.${bound}: "${given}" is checked and never sent, so it cannot say what the change is of`);
          }
        }
        const from = typeof source === "string" ? source : source.from;
        if (from.startsWith("response:") && from.endsWith("?")) say(`bind.${bound} cannot end in ?, since an item without it would pass`);
        if (!known.has(bound)) say(`bind.${bound} is not in the policy's bind`);
        if (typeof source === "string") check(source);
        else {
          for (const [param, value] of Object.entries(source.with ?? {})) {
            if (!compiled.get(source.read)?.path[param]) say(`bind.${bound}: "${source.read}" has no ${param} for with to fill`);
            if (!/^(path|query|body):[^[\]?]+$/.test(value)) say(`bind.${bound}: with.${param} has to be one path:, query: or body: value`);
            else checkSource(value, route, undefined, say);
          }
          checkGuard(source, [...Object.keys(route.path), ...Object.keys(source.with ?? {})], say);
        }
      }
      for (const bound of policy.bind ?? []) {
        const held = rule.bind?.[bound] !== undefined || route.path[bound] !== undefined;
        const open = rule.unbound && Object.hasOwn(rule.unbound, bound);
        if (open && held) say(`unbound names "${bound}", which it holds`);
        if (open && !rule.unbound![bound]) say(`unbound.${bound} needs a reason`);
        if (open || held) continue;
        // Every binding gives a required name, so none could use the route.
        if (required.has(bound)) say(`holds no ${bound}, so every binding is refused it. Say where it is in bind, or in unbound why it may be left open`);
        else refused.set(bound, [...refused.get(bound) ?? [], name]);
      }
      for (const flag of rule.query ?? []) if (!route.query[flag]) say(`query names "${flag}", which it does not take`);
      for (const [flag, value] of Object.entries<string>(rule.fixedQuery ?? {})) {
        if (!route.query[flag]) say(`fixedQuery names "${flag}", which it does not take`);
        if (rule.query?.includes(flag)) say(`"${flag}" is in query and in fixedQuery. A caller sets it, or the policy does`);
        const wrong = route.query[flag] && textProblem(route.query[flag], flag, [value], routes.definitions);
        if (wrong) say(`fixedQuery: ${wrong}`);
      }
      for (const [flag, { required }] of Object.entries(route.query)) {
        if (Object.hasOwn(rule.fixedQuery ?? {}, flag) || rule.query?.includes(flag)) continue;
        if (required && (rule.query || kind === "write")) say(`needs the query parameter "${flag}". Add it to query to let a caller set it, or to fixedQuery`);
        else if (kind === "read" && !rule.query && RISKY_QUERY.test(flag)) {
          say(`takes "${flag}" in its query, which can carry a credential or change what the answer holds. List in query the parameters to offer`);
        }
      }
      // Its value is the binding's own, so comparing the two passes whatever the request reaches.
      for (const [bound, source] of bindSources(rule.bind)) {
        if (typeof source === "string" && source.startsWith("binding:") && !rule.check) {
          say(`bind.${bound}: "${source}" compares the binding with itself. Add a check that refuses what is outside it`);
        }
        const makes = policy.writes?.[route.route];
        if (typeof source === "string" && source.startsWith("binding:") && (makes?.prepare || makes?.encode)) {
          say(`bind.${bound}: "${source}" leaves it to check, which sees what was asked for and not what ${makes.prepare ? "prepare" : "encode"} `
            + "makes of it. Name the part of the request that holds it");
        }
      }
      for (const slash of rule.slashes ?? []) if (!route.path[slash]) say(`slashes names "${slash}", which is not in its path`);
      for (const name of rule.symbols ?? []) if (!route.path[name]) say(`symbols names "${name}", which is not in its path`);

      if (kind === "read") {
        const read = policy.reads[name]!;
        if (!read.title) say("has no title");
        if (read.subresources !== "everyRead" && !(Array.isArray(read.subresources) && read.subresources.length > 0)) {
          say('has to say whose data it shows in subresources, or "everyRead" when that covers all of it');
        }
        for (const one of read.subresources === "everyRead" ? [] : read.subresources ?? []) {
          if (typeof one === "function") fromResponse = true;
          else for (const source of Object.values(one)) shown(source as string);
        }
        if (policy.writes?.[name]) say("is both a read and a write");
        if (!read.text && !response && !route.empty) say("the API describes no JSON answer, so nothing in it can be checked. Describe it in an overlay, or set text");
        const statuses = Object.keys((operations.get(name)?.node.responses ?? {}) as object);
        if (read.redirectTo && !read.text) say("can follow a redirect only with text");
        if (!read.redirectTo && statuses.length > 0 && !statuses.some(status => status.startsWith("2") || status === "default")) {
          say("the API answers only with a redirect. Name the hosts it leads to in redirectTo, with text");
        }
        const byList = bindSources(rule.bind).some(([, source]) => typeof source === "string" && source.startsWith("response:") && source.includes("[]"));
        if (byList && !read.check) {
          notes.push(`${name}: only the entries it answers with are held to the binding, so a count or an empty page can tell of others. Add a check of its query if it can name them. If the list is what an item belongs to, write [*]`);
        }
        if (response && isMarked(response, testing.definitions)) say(UNNAMED);
    const sensitive = response ? sensitivePaths(response, testing.definitions) : [];
        for (const [header, schema] of refusals.headers[name] ?? []) {
          const named = (one: string): boolean => one.toLowerCase() === header.toLowerCase();
          if ((isMarked(schema, refusals.definitions) || sensitivePaths(schema, refusals.definitions).length > 0) && !policy.redact?.some(named) && !Object.keys(read.waive ?? {}).some(named)) {
            say(`passes on the header "${header}", which could be a credential. List it in redact, or in waive with the reason it is safe`);
          }
        }
        const covers = (key: string, { path, name: field }: { path: string; name: string }): boolean =>
        key === path || key === `*.${field}`;
        const open = sensitive.filter(one => !(policy.redact ?? []).includes(one.name)
          && !Object.keys(read.waive ?? {}).some(key => covers(key, one)));
        if (open.length > 0) say(`shows what could be a credential: ${open.map(({ path }) => path).join(", ")}. List the name in redact, or in waive with the reason it is safe`);
        for (const [key, reason] of Object.entries(read.waive ?? {})) {
          if (!reason) say(`waive."${key}" needs a reason`);
          // A map of names people choose. Sensitive names the API itself describes in it still need their own.
          if (/(^|\.)\*$/.test(key) && response) {
            if (lookUp(response, key, testing.definitions) === "missing") say(`waive."${key}" is not a map the API describes with additionalProperties`);
          } else if (!sensitive.some(one => covers(key, one)) && !read.headers?.some(header => header.toLowerCase() === key.toLowerCase())) say(`waive."${key}" matches nothing the API describes`);
        }
      } else {
        const write = policy.writes![name]!;
        if (!write.kind?.tag || !write.kind.label) say("has no kind with a tag and a label");
        // A person switches a tag to automatic approval by its label, so one tag has one.
        const first = Object.entries(policy.writes ?? {}).find(([, other]) => other.kind?.tag === write.kind?.tag);
        if (write.kind?.tag && first && first[1].kind.label !== write.kind.label) say(`calls "${write.kind.tag}" "${write.kind.label}", which ${first[0]} calls "${first[1].kind.label}". One tag has one label`);
        if (typeof write.autoApprovable !== "boolean" && typeof write.autoApprovable !== "function") say("has no autoApprovable");
        if (write.retryPolicy !== "never" && write.retryPolicy !== "idempotent") say('has no retryPolicy, "never" or "idempotent"');
        if (typeof write.card !== "function") say("has no card");
        for (const one of write.subresources ?? []) for (const source of Object.values(one)) shown(source);
        for (const [field, use] of Object.entries(write.unsent ?? {})) if (!use) say(`unsent.${field} has to say what to put in it`);
        if (write.unsent && !write.check) say("has unsent fields, which only a check can use");
        if (write.prepare && !write.state) say("prepares its request from what is live, so state has to read that again before it is sent");
        if (write.prepare && !write.subresources) say("prepares its request, so subresources has to say whose data that names, or be [] for only the binding's");
        if (write.encode && (!route.body || route.body.form || route.body.unsentOnly)) say("has encode, which writes a JSON body, and the API takes none here");
        // They are looked up in the API's body, which a caller of this route does not write.
        if (write.encode && JSON.stringify([write.subresources]).includes('"body:')) say("has encode, so subresources cannot name a body field: they are of what was asked for");
        if (write.encode && write.unsent) say("has both encode and unsent. Leave the field out in encode instead");
        if ((write.compare || write.check) && !write.subresources) {
          say("can show what is live in its preview or in why it is refused, so subresources has to say whose data that is, or be [] for only the binding's");
        }
        for (const shown of Object.keys(write.overlay ?? {})) {
          if (!policy.reads[shown]) say(`overlay names "${shown}", which is not one of the policy's reads`);
        else if (policy.reads[shown].text) say(`overlay names "${shown}", which answers with text, and only JSON can be changed`);
        else if (compiled.get(shown)?.empty) say(`overlay names "${shown}", which answers without a body, so there is nothing to change`);
          // Runs only where these agree, and an ID of a page and one of a space never do: it would be silent.
          const before = (path: string, param: string): string => path.slice(path.indexOf("/"), path.indexOf(`{${param}}`));
          const apart = Object.keys(route.path).filter(param => shown.includes(`{${param}}`) && before(shown, param) !== before(name, param));
          if (apart.length > 0) notes.push(`${name}: its overlay of ${shown} runs only where ${apart.join(", ")} is the same in both. If they are IDs of different things, rename one in an overlay file`);
        }
        const missing = route.body ? unsendable(route.body.schema, routes.definitions) : [];
        if (missing.length > 0) notes.push(`${name}: requires ${missing.join(", ")}, which the API does not describe, so the gate refuses it. Describe it in an overlay`);
        if (write.overlay && !write.subresources) say("shows itself in reads, so subresources has to say whose data it names, or be [] for only the binding's");
      }
      // The gate hides these by the names in `redact` and by what looks like a credential, and no more.
      const refusal = refusals.responses[name];
      if (refusal && isMarked(refusal, refusals.definitions)) say(`${UNNAMED}, in a refusal that providerErrors passes on`);
      const passed = refusal ? sensitivePaths(refusal, refusals.definitions).filter(one => (one.flag || !SENSITIVE_NAME.test(one.name)) && !policy.redact?.includes(one.name)) : [];
      if (passed.length > 0) say(`providerErrors passes on what could be a credential: ${passed.map(({ path }) => path).join(", ")}. List the name in redact`);
      const boundByAnswer = Object.values(rule.bind ?? {}).flat().some(source => typeof source === "string" && source.startsWith("response:"));
      if (rule.providerErrors === "everyRead") {
        // Only a name that every binding has holds a path to one item.
        // One that only `everyRead` names is reported, and limits no path.
        const limiting = new Set([...policy.bind ?? [], ...Object.keys(rule.bind ?? {})]);
        const held = new Set([...required].filter(name => limiting.has(name)).flatMap(name => {
          const given = Object.hasOwn(rule.bind ?? {}, name) ? [rule.bind![name]].flat() : [`path:${name}`];
          return given.filter(source => typeof source === "string");
        }));
        const covered = new Set([...held, ...(policy.everyRead ?? []).flatMap(one => Object.values(one) as string[])]);
        const named = rule.subresources === "everyRead" ? [] : (rule.subresources ?? []).filter((one: Subresource | (() => unknown)) =>
          typeof one !== "function" && Object.values(one).some(source => !source.startsWith("response:") && !covered.has(source)));
        if (named.length > 0) say('names its item in the request, so a refusal can be about it: providerErrors has to be true, not "everyRead"');
        const free = Object.keys(route.path).filter(name => !held.has(`path:${name}`));
        if (Object.values(rule.bind ?? {}).flat().some(source => typeof source !== "string")) {
          say('has to ask whose item the request names, so a refusal can be about it: providerErrors cannot be "everyRead"');
        }
        if (free.length > 0) say(`takes ${free.join(", ")} from the request, so a refusal can be about that item: providerErrors cannot be "everyRead"`);
        if (boundByAnswer) {
          say("cannot pass on providerErrors: only its answer says whose data it is, and a refusal has none");
        }
      } else if (typeof rule.providerErrors === "object") {
        const scope: readonly (Record<string, string> | ((...given: never[]) => unknown))[] = rule.providerErrors.subresources ?? [];
        if (scope.length === 0) say('has to name whose data a refusal is in providerErrors, or say "everyRead"');
        for (const source of scope.flatMap(one => typeof one === "function" ? [] : Object.values(one))) {
          if (source.startsWith("response:")) say(`providerErrors names "${source}", and a refusal has no answer to read it from`);
          else shown(source);
        }
        if (boundByAnswer) say("cannot pass on providerErrors: only its answer says whose data it is, and a refusal has none");
      } else if (rule.providerErrors && fromResponse) {
        say("cannot pass on providerErrors: only its answer says whose data it is, and a refusal has none");
      }
      if (route.headers) notes.push(`${name}: the API requires ${route.headers.join(", ")}, which the connection's headers have to hold`);
    }
  }
  for (const [bound, routes] of refused) notes.push(`a binding limited to one ${bound} is refused ${routes.join(", ")}`);
  for (const field of policy.redact ?? []) {
    const used = Object.values(testing.responses).some(schema =>
      sensitivePaths(schema, testing.definitions).some(({ name }) => name === field));
    if (!used) notes.push(`redact: no response the policy offers describes a sensitive "${field}"`);
  }
  return problems;
}
