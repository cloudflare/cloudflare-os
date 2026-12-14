/**
 * Renders a Forge document as type-only schemas for `@gadgets/gatekeeper-kit/http`: one `.d.ts`
 * file per group, holding the models placed in that group and an `Api` schema of its operations.
 *
 * Pure: it reads only the forge and returns files.
 */

import type {
  Field, Forge, Group, Method, Model, ObjectType, Type,
} from "@cloudflare/forge";
import { file, module, type File, type Ident, type Part } from "@cloudflare/forge/ts";

/** The methods `@gadgets/gatekeeper-kit/http` can call, in the order a schema lists them. */
const METHODS = ["get", "post", "put", "patch", "delete"] as const;
type ClientMethod = (typeof METHODS)[number];

/**
 * Where a type is used. A request leaves out `readOnly` fields, which the server sets, and takes
 * readonly arrays; a response has every field.
 */
type Mode = "request" | "response";

/** Lines of parts. A block's first line continues the line it starts on. */
type Block = Part[][];

/** An operation the client cannot call, and why. */
export type Skipped = { method: Method; reason: string };

/** The file a group's types are declared in: `index.d.ts` for the root, else its path. */
export function groupFile(group: Pick<Group, "path">): string {
  if (group.path.length === 0) return "index.d.ts";
  return `${group.path.map(name => name.camel()).join("/")}.d.ts`;
}

/** Renders every group of `forge` as a file, and names the operations left out of them. */
export function emit(forge: Forge): { files: File[]; skipped: Skipped[] } {
  const names = new ModelNames(forge);
  const skipped: Skipped[] = [];
  return { files: forge.groups.map(group => emitGroup(group, names, skipped)), skipped };
}

/** Renders `group` as a file, adding the operations it leaves out to `leftOut`. */
function emitGroup(group: Group, names: ModelNames, leftOut: Skipped[]): File {
  const f = file(groupFile(group));
  const printer = new Printer(names);

  const operations = new Map<ClientMethod, Block[]>();
  const skipped: Skipped[] = [];
  for (const method of group.methods.toSorted(byPath)) {
    const verb = method.httpMethod.toLowerCase();
    if (!isClientMethod(verb)) {
      skipped.push({ method, reason: `${method.httpMethod} is not a method the client sends` });
      continue;
    }
    const result = printer.operation(method);
    if ("reason" in result) {
      skipped.push({ method, reason: result.reason });
      continue;
    }
    operations.set(verb, [...operations.get(verb) ?? [], result.block]);
  }

  leftOut.push(...skipped);
  if (skipped.length > 0) {
    f("/*");
    f(" * Operations left out, which the client cannot call:");
    for (const { method, reason } of skipped) {
      // A media type such as `*/*` would otherwise end the comment.
      f(` * - ${method.httpMethod} ${method.path}${operationId(method)}: ${reason}.`.replaceAll("*/", "*\\/"));
    }
    f(" */");
    f();
  }

  for (const model of group.models) {
    for (const line of docLines(model.description, model.deprecated)) f(...line);
    // Declared names are identifiers, so that Forge aliases an import of the same name.
    printBlock(f, "", [["export type ", names.ref(model, "response"), " = "]],
      printer.type(model.type, "response"), ";");
    if (names.needsRequestType(model)) {
      f(`/** {@link ${names.name(model, "response")}} as a request sends it, without its \`readOnly\` fields. */`);
      printBlock(f, "", [["export type ", names.ref(model, "request"), " = "]],
        printer.type(model.type, "request"), ";");
    }
    f();
  }

  if (operations.size > 0) {
    f.doc(
      `The ${group.path.length === 0 ? "ungrouped" : `\`${group.path.join(".")}\``} operations, ` +
      "as a schema for `createOpenAPIClient` from `@gadgets/gatekeeper-kit/http`.");
    f("export type ", f.ident(names.apiName(group)), " = {");
    for (const verb of METHODS) {
      const blocks = operations.get(verb);
      if (!blocks) continue;
      f(`  ${verb}: [`);
      for (const block of blocks) printBlock(f, "    ", [[]], block, ",");
      f("  ];");
    }
    f("};");
  }
  return f;
}

function isClientMethod(verb: string): verb is ClientMethod {
  return (METHODS as readonly string[]).includes(verb);
}

function byPath(a: Method, b: Method): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : a.httpMethod < b.httpMethod ? -1 : 1;
}

/** ` (operationId)`, from the `x-operation-id` the bin copies `operationId` into, or nothing. */
function operationId(method: Method): string {
  const id = method.extension("x-operation-id");
  return typeof id === "string" ? ` (${id})` : "";
}

/**
 * Names models and group schemas uniquely within each group file. A model gets its PascalCase
 * name; one with `readOnly` fields, anywhere inside it, also gets a request type named with
 * `Input`.
 */
class ModelNames {
  #names = new Map<Model, { response: string; request?: string }>();
  #apiNames = new Map<Group, string>();

  constructor(forge: Forge) {
    const needsRequest = modelsWithReadOnlyFields(forge);
    for (const group of forge.groups) {
      const taken = new Set<string>();
      const claim = (wanted: string) => {
        let name = wanted;
        for (let n = 2; taken.has(name); n++) name = `${wanted}${n}`;
        taken.add(name);
        return name;
      };
      // The schema's name first, since it is the one a caller imports: a model of that name is
      // numbered. Then every model's own name, so that only a name two models share is numbered:
      // `job-result` and `job_result` are both `JobResult`.
      if (group.methods.length > 0) {
        this.#apiNames.set(group, claim(identifier(`${group.path.map(name => name.pascal()).join("")}Api`)));
      }
      const responses = group.models.map(model => claim(identifier(model.name.pascal())));
      group.models.forEach((model, index) => {
        const response = responses[index];
        this.#names.set(model, needsRequest.has(model)
          ? { response, request: claim(`${response}Input`) }
          : { response });
      });
    }
  }

  needsRequestType(model: Model): boolean {
    return this.#names.get(model)?.request !== undefined;
  }

  name(model: Model, mode: Mode): string {
    const names = this.#names.get(model)!;
    return (mode === "request" ? names.request : undefined) ?? names.response;
  }

  /** The identifier, which the file declaring the model leaves unimported. */
  ref(model: Model, mode: Mode): Ident {
    return module(groupFile(model.group)).ident(this.name(model, mode)).ty();
  }

  apiName(group: Group): string {
    return this.#apiNames.get(group)!;
  }
}

/** `name` as an identifier, which cannot start with a digit. */
function identifier(name: string): string {
  return /^[0-9]/.test(name) ? `_${name}` : name;
}

/**
 * The models whose request type differs from their response type: those with a `readOnly` field,
 * and those that refer to one, directly or through other models.
 */
function modelsWithReadOnlyFields(forge: Forge): Set<Model> {
  const models = forge.groups.flatMap(group => group.models);
  const refs = new Map<Model, Set<Model>>();
  const result = new Set<Model>();
  for (const model of models) {
    const found = new Set<Model>();
    if (scan(model.type, found)) result.add(model);
    refs.set(model, found);
  }
  // A fixed point, since models refer to each other in cycles.
  for (let changed = true; changed;) {
    changed = false;
    for (const model of models) {
      if (result.has(model)) continue;
      if ([...refs.get(model)!].some(ref => result.has(ref))) {
        result.add(model);
        changed = true;
      }
    }
  }
  return result;
}

/** Whether `type` has a `readOnly` field of its own, collecting the models it refers to. */
function scan(type: Type, refs: Set<Model>): boolean {
  switch (type.kind) {
    case "scalar":
    case "enum":
      return false;
    case "array":
      return scan(type.elem, refs);
    case "object": {
      let readOnly = false;
      for (const field of type.fields) {
        if (field.readOnly) readOnly = true;
        if (scan(field.type, refs)) readOnly = true;
      }
      if (type.extra && scan(type.extra, refs)) readOnly = true;
      return readOnly;
    }
    case "union":
    case "intersection":
      return type.members.map(member => scan(member, refs)).some(Boolean);
    case "model":
      refs.add(type.model);
      return false;
  }
}

class Printer {
  #names: ModelNames;

  constructor(names: ModelNames) {
    this.#names = names;
  }

  operation(method: Method): { block: Block } | { reason: string } {
    // Set by the bin for an operation with a parameter Forge would not read.
    const leftOut = method.extension("x-left-out");
    if (typeof leftOut === "string") return { reason: leftOut };
    const lines: Block = [["{"]];
    const id = method.extension("x-operation-id");
    const tag = typeof id === "string" ? `\`${id}\`` : "";
    const title = method.summary && tag ? `${method.summary} (${tag})` : method.summary || tag;
    // Shown, never acted on: what an action needs is the gatekeeper's to decide, and a description
    // can list scopes that are alternatives as if every one were needed.
    const scopes = method.extension("x-declared-scopes");
    const notes = [
      method.confirmation !== undefined && `Asks for confirmation${method.confirmation ? `: ${method.confirmation}` : "."}`,
      method.hidden && "Hidden from the description's listings.",
      method.availability && `Availability: ${method.availability}.`,
      typeof scopes === "string" && `Scopes the description declares: ${scopes}`,
    ].filter(note => typeof note === "string");
    const doc = [title, notes.join("\n")].filter(Boolean).join("\n\n");
    if (doc || method.deprecated) {
      lines.unshift(...docLines(doc, method.deprecated));
    }
    lines.push([`  path: ${JSON.stringify(method.path)};`]);

    const path: Field[] = [];
    const query: Field[] = [];
    for (const field of parameters(method)) {
      const where = method.location(field)?.in;
      if (where === "path") path.push(field);
      if (where === "query") query.push(field);
    }
    if (path.length > 0) {
      // Each one required, whatever the document says: the path is not whole without it.
      const fields = path.flatMap(field => this.#field(field, this.#pathValue(field.type), true));
      lines.push(...wrapObject("  pathParams: ", fields));
    }
    if (query.length > 0) {
      const fields: Block = [];
      for (const field of query) {
        const location = method.location(field);
        const value = this.#queryValue(field.wireName, field.type,
          location?.in === "query" && location.exploded);
        if (value === undefined) {
          return { reason: `query parameter \`${field.wireName}\` is not a scalar or an array of scalars` };
        }
        fields.push(...this.#field(field, value));
      }
      lines.push(...wrapObject("  query: ", fields));
    }

    const headers = method.headers?.fields ?? [];
    if (headers.length > 0) {
      const fields: Block = [];
      for (const field of headers) {
        const value = field.type.kind === "enum" && field.type.values.every(v => typeof v === "string")
          ? this.type(field.type, "request")
          : [["string"]];
        fields.push(...this.#field(field, value));
      }
      lines.push(...wrapObject("  headers: ", fields));
    }

    // A request cannot be made with a GET's body, so an optional one is left out.
    const { body } = method;
    if (body && method.httpMethod.toUpperCase() === "GET") {
      if (body.required) return { reason: "it requires a request body, which a GET cannot send" };
    } else if (body) {
      // Exactly this type, which is the one the client sends: Forge's `json` also takes `+json`.
      const json = body.contents.find(({ mediaType }) =>
        mediaType.split(";")[0].trim().toLowerCase() === "application/json");
      if (!json) {
        const types = body.contents.map(content => content.mediaType).join(", ");
        return { reason: `its request body is not \`application/json\` (${types})` };
      }
      lines.push(...indent(wrap(body.required ? "body: " : "body?: ", this.type(json.type, "request"), ";")));
    }

    if (method.responses.length === 0) return { reason: "it documents no 2xx response" };
    const responses: Block[] = [];
    for (const response of method.responses) {
      if (response.contents.length === 0) {
        responses.push([["undefined"]]);
      } else if (response.json) {
        responses.push(this.type(response.json.type, "response"));
      } else {
        const types = response.contents.map(content => content.mediaType).join(", ");
        return { reason: `its ${response.status} response is not JSON (${types})` };
      }
    }
    lines.push(...indent(wrap("response: ", joinBlocks(uniqueBlocks(responses), " | "), ";")));
    lines.push(["}"]);
    return { block: lines };
  }

  /**
   * A query parameter's type, or undefined for one the client cannot send. A parameter sent
   * comma-separated takes the values already joined, as a string. A parameter named `name[]`, the
   * bracket convention for an array, takes an array even where the document declares one value.
   * A parameter that is one value or a list of them takes either.
   */
  #queryValue(name: string, type: Type, exploded: boolean): Block | undefined {
    const value = sendable(type);
    if (value) {
      const one = this.type(value, "request");
      return name.endsWith("[]") ? wrap("readonly ", needsParens(value) ? wrap("(", one, ")") : one, "[]") : one;
    }
    const rest = withoutNull(type);
    const forms = (rest.kind === "union" ? rest.members : [rest]).map(form => this.#queryForm(form, exploded));
    return forms.length > 0 && forms.every(form => form !== undefined) ? joinBlocks(uniqueBlocks(forms), " | ") : undefined;
  }

  /** One form a query parameter takes: a value, or a list of them. */
  #queryForm(type: Type, exploded: boolean): Block | undefined {
    const value = sendable(type);
    if (value) return this.type(value, "request");
    if (type.kind !== "array") return undefined;
    const elem = sendable(type.elem);
    return elem && (exploded ? this.type({ ...type, elem }, "request") : [["string"]]);
  }

  /**
   * A path parameter's type: the strings the document limits it to, or else any string or number,
   * since the path takes either as text whatever type the document declares.
   */
  #pathValue(type: Type): Block {
    const value = sendable(type);
    return value && literals(value) ? this.type(value, "request") : [["string | number"]];
  }

  #field(field: Field, value: Block, required = field.required): Block {
    const doc = [field.description.trim(), field.sensitive && "A secret: keep it out of logs and errors."];
    return [
      ...indent(docLines(doc.filter(Boolean).join("\n\n"), field.deprecated)),
      ...indent(wrap(`${key(field.wireName)}${required ? "" : "?"}: `, value, ";")),
    ];
  }

  type(type: Type, mode: Mode): Block {
    switch (type.kind) {
      case "scalar":
        return [[scalar(type)]];
      case "enum":
        return [[type.values.map(value => JSON.stringify(value)).join(" | ")]];
      case "array": {
        const elem = this.type(type.elem, mode);
        const readonly = mode === "request" ? "readonly " : "";
        // `readonly` applies to one array type, so an array of arrays brackets the inner one.
        const parens = needsParens(type.elem) || (readonly !== "" && type.elem.kind === "array");
        const grouped = parens ? wrap("(", elem, ")") : elem;
        return wrap(readonly, grouped, "[]");
      }
      case "object":
        return this.#object(type, mode);
      case "union":
        return joinBlocks(type.members.map(member => this.#member(member, mode)), " | ");
      case "intersection":
        return joinBlocks(type.members.map(member => this.#member(member, mode, true)), " & ");
      case "model":
        return [[this.#names.ref(type.model, mode)]];
    }
  }

  #member(type: Type, mode: Mode, intersected = false): Block {
    const block = this.type(type, mode);
    // `&` binds tighter than the `|` between an enum's values.
    const grouped = type.kind === "union" || type.kind === "intersection" ||
      (intersected && type.kind === "enum" && type.values.length > 1);
    return grouped ? wrap("(", block, ")") : block;
  }

  #object(type: ObjectType, mode: Mode): Block {
    const fields = mode === "request" ? type.fields.filter(field => !field.readOnly) : type.fields;
    const body: Block = [];
    for (const field of fields) body.push(...this.#field(field, this.type(field.type, mode)));
    const extra = type.extra && indent(wrap("[key: string]: ", this.type(type.extra, mode), ";"));
    if (body.length === 0 && !extra) return [["{}"]];
    if (body.length === 0) return [["{"], ...extra!, ["}"]];
    const object: Block = [["{"], ...body, ["}"]];
    // Fields beside an index signature must fit it, so the two are intersected instead.
    return extra ? [...object.slice(0, -1), ["} & {"], ...extra, ["}"]] : object;
  }
}

/** The fields of a method's path, query and body parameters. */
function parameters(method: Method): Field[] {
  const request = method.request;
  if (!request) return [];
  const objects = request.kind === "intersection" ? request.members : [request];
  return objects.flatMap(type => type.kind === "object" ? type.fields : []);
}

const isNull = (type: Type): boolean => type.kind === "scalar" && type.scalar === "null";

/** `type` without the `null` a union of it allows. */
function withoutNull(type: Type): Type {
  if (type.kind !== "union") return type;
  const members = type.members.filter(member => !isNull(member));
  return members.length === 1 ? members[0] : { ...type, members };
}

/**
 * `type` as a query parameter sends it, or undefined where a value of it is not a string, number
 * or boolean. A parameter has no way to send `null`, so this is `type` without it. `known` is what
 * the type of each model met so far came to.
 */
function sendable(type: Type, known = new Map<Model, Type | undefined>()): Type | undefined {
  switch (type.kind) {
    case "scalar":
      return isNull(type) || type.scalar === "unknown" ? undefined : type;
    case "enum":
      return type;
    case "union": {
      const members: Type[] = [];
      for (const member of type.members) {
        if (isNull(member)) continue;
        const sent = sendable(member, known);
        if (!sent) return undefined;
        members.push(sent);
      }
      if (members.length === 0) return undefined;
      // Itself where nothing in it changed, so that a model of it keeps its name.
      if (members.length === type.members.length && members.every((member, i) => member === type.members[i])) return type;
      // Flat, and each member once: what a changed model came to is written out wherever it is
      // used, so left nested it would be written again by every union above it.
      const flat = [...new Set(members.flatMap(member => member.kind === "union" ? member.members : [member]))];
      return flat.length === 1 ? flat[0] : { ...type, members: flat };
    }
    case "model": {
      // Nothing while it is looked into, which is what a model within itself comes to. Looked
      // into once: a model met again down another branch is what it came to then.
      if (!known.has(type.model)) {
        known.set(type.model, undefined);
        known.set(type.model, sendable(type.model.type, known));
      }
      // By name, unless the name would bring back a `null` it allows.
      const named = known.get(type.model);
      return named === type.model.type ? type : named;
    }
    default:
      return undefined;
  }
}

/**
 * Whether `type` is only listed strings.
 * It is one `sendable` passed, so no model in it holds itself.
 */
function literals(type: Type): boolean {
  switch (type.kind) {
    case "enum":
      return type.values.every(value => typeof value === "string");
    case "union":
      return type.members.every(member => literals(member));
    case "model":
      return literals(type.model.type);
    default:
      return false;
  }
}

function scalar(type: Extract<Type, { kind: "scalar" }>): string {
  switch (type.scalar) {
    case "unknown": return "unknown";
    case "null": return "null";
    case "boolean": return "boolean";
    case "number": return "number";
    default: return "string";
  }
}

function needsParens(type: Type): boolean {
  return type.kind === "union" || type.kind === "intersection" ||
    (type.kind === "enum" && type.values.length > 1) ||
    // Printed as an intersection: fields beside an index signature.
    (type.kind === "object" && type.fields.length > 0 && type.extra !== undefined);
}

function key(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

function docLines(text: string, deprecated: boolean): Block {
  const lines = text.trim() === "" ? [] : text.trim().replaceAll("*/", "*\\/").split("\n");
  if (deprecated) lines.push("@deprecated");
  if (lines.length === 0) return [];
  if (lines.length === 1) return [[`/** ${lines[0]} */`]];
  return [["/**"], ...lines.map(line => [` * ${line}`.trimEnd()]), [" */"]];
}

/** `prefix` before the block's first line and `suffix` after its last. */
function wrap(prefix: string, block: Block, suffix: string): Block {
  const lines = block.map(line => [...line]);
  lines[0] = [prefix, ...lines[0]];
  lines[lines.length - 1] = [...lines[lines.length - 1], suffix];
  return lines;
}

/** An operation's member holding `fields`, such as `  query: {`, each field one level in. */
function wrapObject(prefix: string, fields: Block): Block {
  return [[prefix, "{"], ...indent(fields), ["  };"]];
}

function indent(block: Block): Block {
  return block.map(line => ["  ", ...line]);
}

/** The blocks one after another, `separator` between each one's last line and the next's first. */
function joinBlocks(blocks: Block[], separator: string): Block {
  const lines: Block = [];
  blocks.forEach((block, index) => {
    if (index === 0) {
      lines.push(...block.map(line => [...line]));
      return;
    }
    const [first, ...rest] = block;
    lines[lines.length - 1] = [...lines[lines.length - 1], separator, ...first];
    lines.push(...rest.map(line => [...line]));
  });
  return lines;
}

function uniqueBlocks(blocks: Block[]): Block[] {
  const seen = new Set<string>();
  return blocks.filter(block => {
    const text = JSON.stringify(block.map(line => line.map(part => String(part))));
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

function printBlock(f: File, prefix: string, head: Block, block: Block, suffix: string): void {
  const lines = joinBlocks([head, block], "");
  lines[lines.length - 1] = [...lines[lines.length - 1], suffix];
  for (const line of lines) f(prefix, ...line);
}
