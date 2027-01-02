// Part of the plugin. Forge's model gives the types, but not what a server has to check:
// lengths, ranges, patterns, `not` and multipart encodings. `document.ts` puts those beside it as
// the document writes them, and this makes them what the runtime reads.

import { Validator } from "@cfworker/json-schema";
import { baseType, isJson } from "../src/media.ts";

export type Node = { [key: string]: any };
/**
 * How one value travels as text. `list` is a list, `csv` one written with commas, and
 * `commaFree` one whose items never have a comma, so that an encoded one parts them too.
 */
export type Wire = {
  types: string[];
  list?: true;
  csv?: true;
  commaFree?: true;
  file?: true;
  json?: true;
  contentType?: string;
};
export type Param = { required?: true; wire: Wire };
export type Params = { schema: Node; fields: { [name: string]: Param } };
/** How the parts of a form travel: by name, and any that no name is given for. */
export type Parts = { parts: { [name: string]: Wire }; rest?: Wire };
export type Content = { schema?: Node } & Partial<Parts>;
export type Spec = {
  strict?: true;
  method: string;
  path: string;
  operationId: string;
  param?: Params;
  query?: Params;
  /** Query names of the API keys that the operation may be called with, for strict mode. */
  queryKeys?: string[];
  header?: Params;
  body?: { required: boolean; contents: { [mediaType: string]: Content } };
};

const ONE = [
  "additionalProperties",
  "items",
  "not",
  "propertyNames",
  "contains",
  "unevaluatedProperties",
  "unevaluatedItems",
  "if",
  "then",
  "else",
];
const LIST = ["allOf", "anyOf", "oneOf", "prefixItems"];
export const MAP = ["properties", "patternProperties", "dependentSchemas", "$defs"];
/** Those of the above whose schemas describe another value: a field's or an item's. */
const VALUE = [
  "additionalProperties",
  "items",
  "unevaluatedProperties",
  "unevaluatedItems",
  "prefixItems",
  "properties",
  "patternProperties",
];
/** What limits text too, or only holds schemas that may. `type` and its like are looked for first. */
const TEXT = [
  "minLength",
  "maxLength",
  "pattern",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
  "$defs",
];
const PLAIN = [
  "type",
  "enum",
  "const",
  "required",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minProperties",
  "maxProperties",
  "minContains",
  "maxContains",
  "dependentRequired",
  "pattern",
];
// `format` only describes a value unless a schema's dialect says otherwise.
const SAID = [
  "title",
  "description",
  "default",
  "example",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "nullable",
  "format",
  "discriminator",
  "xml",
  "externalDocs",
  "$comment",
  "contentEncoding",
  "contentMediaType",
  "contentSchema",
];
/** Those of the above that make a string a file. */
const FILE = ["format", "contentEncoding", "contentMediaType"];
/** On each property: which of `readOnly` and `writeOnly` it is, as Forge's model has only one. */
export const MARKS = "x-hono-marks";
export const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What the document says beside Forge's model, in its `x-hono`. Parameters and the body are no
 * longer `$ref`s; `schemas` has every component schema that they or an answer reach.
 */
export type Given = {
  openapi: string;
  strict: boolean;
  runtime: string;
  source?: string;
  operations: {
    [route: string]: {
      name: string;
      operationId: string;
      method: string;
      path: string;
      parameters: Node[];
      /** Empty unless `strict`, which alone refuses a name that nothing declares. */
      queryKeys: string[];
      requestBody?: Node;
    };
  };
  schemas: Node;
};
export type Operation = { name: string; spec: Spec };
export type Prepared = {
  operations: { [route: string]: Operation };
  runtime: string;
  source: string | undefined;
  schemas: Node;
};

/** Media types whose bytes are text, and so lose nothing when they are read as it. */
const TEXTUAL = /^\s*(text\/|application\/(json|xml)\s*(;|$)|[^;]+\+(json|xml)\s*(;|$))/i;

/** Where a schema stands. `root` is one that describes a whole value, not one part of it. */
type Place = { skip?: readonly string[]; root?: boolean; open?: boolean };

export const fail = (at: string, why: string): never => {
  throw new Error(`${at}: ${why}`);
};
const checkPattern = (pattern: string, at: string): void => {
  try {
    RegExp(pattern, "u");
  } catch {
    fail(at, "is not a pattern JavaScript can run");
  }
};

/** An entry the document wrote. Every object also has a `constructor`, which is not one. */
export const entry = (map: any, name: string): any =>
  typeof map === "object" && map !== null && Object.hasOwn(map, name) ? map[name] : undefined;
/** One step of a `$ref`, as the name it stands for. */
export const unescaped = (key: string): string =>
  decodeURIComponent(key).replace(/~1/g, "/").replace(/~0/g, "~");
/** What a `$ref` in `doc` points to, which may be another one. */
export const pointer =
  (doc: Node) =>
  ({ $ref }: Node): Node =>
    $ref
      .slice(2)
      .split("/")
      .reduce((at: any, key: string) => entry(at, unescaped(key)), doc) ??
    fail($ref, "points to nothing");
/** Follows `$ref`s in `doc` until there is something else. */
export const follower = (doc: Node) => {
  const target = pointer(doc);
  return (node: Node): Node => {
    for (let hops = 0; typeof node?.$ref === "string"; hops++) {
      if (hops > 20 || !node.$ref.startsWith("#/")) fail(node.$ref, "cannot be followed");
      node = target(node);
    }
    return node;
  };
};
/** Says whether only the other side sets a field: the server with `readOnly`, a client with `writeOnly`. */
export const marker = (doc: Node) => {
  const target = pointer(doc);
  const toEnd = follower(doc);
  const marked = (schema: any, flag: string): boolean => {
    if (!isNode(schema)) return false;
    toEnd(schema as Node & { $ref: string });
    return (
      schema[flag] === true ||
      (schema.$ref !== undefined && marked(target(schema as { $ref: string }), flag)) ||
      (schema.allOf ?? []).some((part: Node) => marked(part, flag))
    );
  };
  return marked;
};
/** A copy of a map with `each` applied to its values. */
export const mapped = (map: Node, each: (value: any) => unknown): Node =>
  Object.fromEntries(Object.entries(map).map(([key, value]) => [key, each(value)]));
/**
 * A copy of a schema with `each` applied to the schemas directly inside it. Everything else
 * is data, such as an example, and what looks like a `$ref` in there is not one.
 */
export const within = (schema: Node, each: (one: any) => unknown): Node =>
  Object.fromEntries(
    Object.entries(schema).map(([key, value]) => {
      if (ONE.includes(key)) return [key, each(value)];
      if (LIST.includes(key) && Array.isArray(value)) return [key, value.map((one) => each(one))];
      return [key, MAP.includes(key) && isNode(value) ? mapped(value, each) : value];
    }),
  );

export function prepare(given: Given): Prepared {
  const { strict } = given;
  const old = given.openapi.startsWith("3.0");
  const components = { components: { schemas: given.schemas } };
  const target = pointer(components);
  const toEnd = follower(components);
  /**
   * The schema a `$ref` stands for. 3.1 also reads what is written beside one, at
   * every step of a chain, so there both become parts of one schema.
   */
  function follow(schema: Node): Node {
    if (schema?.$ref === undefined) return schema;
    toEnd(schema); // Fails on a chain without an end.
    const { $ref, ...beside } = schema;
    return old || Object.keys(beside).every((key) => SAID.includes(key) && !FILE.includes(key))
      ? follow(target(schema))
      : { ...beside, allOf: [{ $ref }, ...(beside.allOf ?? [])] };
  }
  /** The types a value may have, or none when the schema does not say. */
  function typesOf(schema: Node): string[] {
    const s = follow(schema);
    if (s.type) return [s.type].flat();
    const values = s.enum ?? (s.const === undefined ? undefined : [s.const]);
    const typeOf = (value: unknown) => (value === null ? "null" : typeof value);
    if (values) return [...new Set<string>(values.map(typeOf))];
    const parts = [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])];
    return s.properties ? ["object"] : [...new Set<string>(parts.flatMap(typesOf))];
  }
  const isFile = (schema: Node): boolean => {
    const s = follow(schema);
    return s.format === "binary" || (s.allOf ?? []).some(isFile);
  };
  /** Whether a file is among what fits, also one that only its media type tells. */
  const mayBeFile = (schema: Node): boolean => {
    const s = follow(schema);
    return (
      isFile(s) ||
      ([s.type ?? "string"].flat().includes("string") &&
        s.contentMediaType !== undefined &&
        s.contentEncoding === undefined) ||
      [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])].some(mayBeFile)
    );
  };
  /** What every item has to fit, from each part of the list's schema that says something of it. */
  const itemsOf = (schema: Node): Node | undefined => {
    const s = follow(schema);
    const inParts = (parts: Node[] = []) =>
      parts.map(itemsOf).filter((items) => items !== undefined);
    const any = [...inParts(s.anyOf), ...inParts(s.oneOf)];
    const all = [
      ...(s.items === undefined ? [] : [s.items]),
      ...inParts(s.allOf),
      ...(any.length > 1 ? [{ anyOf: any }] : any),
    ];
    // Two parts often say the same of an item, which is then no more than one of them.
    const apart = [...new Map(all.map((one) => [JSON.stringify(one), one])).values()];
    return apart.length > 1 ? { allOf: apart } : apart[0];
  };
  /** Whether one part that every value has to fit meets `test`, or every alternative does. */
  const settled = (schema: unknown, test: (s: Node) => boolean): boolean => {
    if (!isNode(schema)) return false;
    const s = follow(schema);
    const by = (part: unknown) => settled(part, test);
    return (
      test(s) ||
      (s.allOf ?? []).some(by) ||
      [s.anyOf, s.oneOf].some((any) => any?.length > 0 && any.every(by))
    );
  };
  /** Whether no text with a comma is one of these: a number, or one of some words. */
  const isWord = (schema: unknown): boolean =>
    settled(schema, ({ type, enum: words, const: word }) => {
      const values = words ?? (word === undefined ? undefined : [word]);
      return values
        ? values.every((value: unknown) => !String(value).includes(","))
        : [type].flat().every((one) => /^(integer|number|boolean|null)$/.test(one));
    });
  /**
   * Whether no item of a list can have a comma, by what an item may be and nothing
   * else: a limit on the list says nothing about one. A `pattern` is not worked out.
   */
  const isCommaFree = (list: Node): boolean =>
    settled(list, (s) => isWord(s) || (s.prefixItems === undefined && isWord(s.items)));

  /** Names a value must have, by any part of its schema. */
  const asked = (schema: Node): string[] => {
    const s = follow(schema);
    return [...(s.required ?? []), ...(s.allOf ?? []).flatMap(asked)];
  };
  /** Every alternative a schema gives, at any depth of the same value. */
  const choices = (schema: Node, seen = new Set<Node>()): Node[] => {
    const s = follow(schema);
    if (seen.has(s)) return [];
    seen.add(s);
    const any = [...(s.anyOf ?? []), ...(s.oneOf ?? [])];
    return [...any, ...[...any, ...(s.allOf ?? [])].flatMap((part) => choices(part, seen))];
  };
  /** Whether any bytes fit, so that a body nobody reads cannot break its schema. */
  const isBytes = (schema: any): boolean =>
    schema === true ||
    (isNode(schema) &&
      Object.entries(schema).every(([key, value]) =>
        key === "$ref"
          ? isBytes(follow(schema))
          : key === "type"
            ? [value].flat().includes("string")
            : key === "allOf"
              ? value.every(isBytes)
              : SAID.includes(key) || key.startsWith("x-"),
      ));

  /** Whether any text fits, so that a value read as text is never refused for not being a number. */
  const isText = (schema: Node): boolean => {
    const { allOf = [], anyOf = [], oneOf = [], ...beside } = follow(schema);
    const any = [...anyOf, ...oneOf];
    return isBytes(beside) && allOf.every(isText) && (any.length === 0 || any.some(isText));
  };
  /** What a schema demands, without what it only says. */
  const rules = (schema: Node): string =>
    JSON.stringify(
      Object.entries(follow(schema))
        .filter(([key]) => !SAID.includes(key))
        .toSorted(),
    );
  /** What a tuple says of each position, in any part of its schema. */
  const positions = (list: Node): Node[] => {
    const { prefixItems = [], allOf = [], anyOf = [], oneOf = [] } = follow(list);
    return [...prefixItems, ...[...allOf, ...anyOf, ...oneOf].flatMap(positions)];
  };
  /** How an item is read: as text if it may be text, or else as what its types say. */
  const kind = (item: Node): string => {
    if (mayBeFile(item)) return "file";
    const types = typesOf(item).map((type) => (type === "integer" ? "number" : type));
    const other = [...new Set(types)].filter((type) => type !== "null");
    return types.includes("string") ? "" : other.toSorted().join();
  };
  /**
   * A keyword that limits numbers, lists or objects where nothing says the value is
   * one. JSON Schema then skips it for text, which is what a request sends.
   */
  const idle = (schema: unknown): string | undefined => {
    const typed = (s: Node) =>
      [s.type, s.enum, s.const, s.properties].some((said) => said !== undefined);
    if (!isNode(schema) || settled(schema, typed)) return undefined;
    const s = follow(schema);
    const parts = [s.allOf, s.anyOf, s.oneOf, s.not, s.if, s.then, s.else].flat();
    return (
      Object.keys(s).find(
        (key) => !TEXT.includes(key) && !SAID.includes(key) && !key.startsWith("x-"),
      ) ?? parts.map(idle).find(Boolean)
    );
  };
  /** What a list of files is held to that needs the files: a check sees only that they are there. */
  const unseen = (list: Node): string | undefined => {
    const s = follow(list);
    return (
      ["uniqueItems", "contains", "enum", "const", "not", "if"].find((key) => s[key]) ??
      [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])].map(unseen).find(Boolean)
    );
  };
  /** One rule reads every item of a list, which is not enough for a tuple that needs several. */
  function checkTuple(list: Node, at: string): void {
    for (const [i, item] of positions(list).entries()) {
      if (kind(item) !== kind(itemsOf(list) ?? {}))
        fail(at, "is a tuple whose items differ in type, which are not read by position");
      // A value on its own is the first item, never a later one.
      checkReading(i === 0 ? list : item, item, at);
    }
  }
  /** Text has one reading, chosen by type alone. Fails where that could be the wrong one. */
  function checkReading(schema: Node, item: Node, at: string): void {
    const types = typesOf(item);
    // A part that may be an object is read as JSON, which says what its values are.
    const limit = types.includes("object") ? undefined : (idle(schema) ?? idle(item));
    if (limit) fail(at, `has \`${limit}\` but no type, so text would not be held to it`);
    if (
      item !== schema &&
      types.includes("array") &&
      !types.some((type) => /^(object|string)$/.test(type))
    )
      fail(at, "is a list of lists, which is not read from text");
    const others = types.filter((type) => type !== "string" && type !== "null");
    if (
      types.includes("string") &&
      others.length > 0 &&
      (others.includes("object") || !isText(item))
    )
      fail(at, `may be text or ${others.join(" or ")}, which are not told apart`);
    if (item === schema) return;
    // Even one value is read as a list, so a value allowed on its own has to fit in one.
    const { anyOf = [], oneOf = [] } = follow(schema);
    const any = anyOf.length + oneOf.length > 0 ? [...anyOf, ...oneOf] : [schema];
    const single = any.filter((one) =>
      typesOf(one).some((type) => type !== "array" && type !== "null"),
    );
    const long = (one: Node): boolean => {
      const { minItems = 0, allOf = [], anyOf = [], oneOf = [] } = follow(one);
      return minItems > 1 || [...allOf, ...anyOf, ...oneOf].some(long);
    };
    if (
      single.length > 0 &&
      (long(schema) ||
        (single.some((one) => typesOf(one).includes("object")) &&
          !typesOf(item).includes("object")) ||
        (!isText(item) && single.some((one) => rules(one) !== rules(item))))
    )
      fail(at, "may be one value or a list with other rules, which are not told apart");
  }
  const marked = marker(components);
  /** The component schemas that requests reach, as JSON Schema 2020-12. */
  const definitions: Node = Object.create(null);
  /** Names this side does not send, so they may be missing though `required` lists them. */
  const unsent = (schema: Node): string[] => [
    ...Object.entries(schema.properties ?? {})
      .filter(([, value]) => marked(value, "readOnly"))
      .map(([name]) => name),
    ...(schema.allOf ?? []).flatMap((part: Node) => unsent(follow(part))),
  ];

  /** Whether a part written in place lists a field as if it were not marked. */
  const lists = (schema: Node, name: string): boolean =>
    schema.$ref === undefined &&
    ((entry(schema.properties, name) !== undefined &&
      !marked(schema.properties[name], "readOnly")) ||
      (schema.allOf ?? []).some((part: Node) => lists(part, name)));
  /**
   * A field one part of an `allOf` leaves to the other side may be missing, though
   * another part requires it. Fails where that part's own type would still promise it.
   */
  function checkExempt(schema: Node, skip: readonly string[], at: string): void {
    /** Names a part asks for though another leaves them out, which it does not know. */
    const unaware = (part: Node) =>
      asked(part).filter((name) => skip.includes(name) && !unsent(follow(part)).includes(name));
    const wrong = [
      ...(schema.$ref
        ? unaware(schema)
        : asked(schema).filter((name) => skip.includes(name) && lists(schema, name))),
      ...choices(schema).flatMap(unaware),
    ];
    if (wrong.length > 0) fail(at, `requires ${wrong[0]}, which another part marks readOnly`);
  }
  /** In strict mode: each schema of a whole value and where it is, and those sealed below. */
  const wholes = new Map<Node, string>();
  const sealed = new Set<unknown>();
  /**
   * A value's whole schema refuses any field no part of it describes. It has to
   * be the whole: one part of an `allOf` does not know the fields of the others.
   */
  function convert(schema: any, at: string, place: Place = {}): any {
    const made = bare(schema, at, place);
    if (!strict || !place.root || place.open || !isNode(made)) return made;
    wholes.set(made, at);
    const { type } = follow(schema);
    if (
      !("unevaluatedProperties" in made) &&
      (type === undefined || [type].flat().includes("object"))
    ) {
      made.unevaluatedProperties = false;
      sealed.add(made);
    }
    return made;
  }

  function bare(schema: any, at: string, { skip: unasked = [], open = false }: Place): any {
    if (typeof schema === "boolean") return schema;
    if (!isNode(schema)) return fail(at, "is not a schema");
    const skip = [...unasked, ...unsent(schema)];
    checkExempt(schema, skip, at);
    if (schema.$ref !== undefined) {
      const name = unescaped(
        /^#\/components\/schemas\/([^/]+)$/.exec(schema.$ref)?.[1] ??
          fail(at, `${schema.$ref} is not under components/schemas`),
      );
      // OpenAPI allows none of these in a name, and the validator would not find it.
      if (/[~/%#]/.test(name)) fail(at, `${name} is not a name a schema can have`);
      const key = open && strict ? `${name} (open)` : name;
      if (!(key in definitions)) {
        definitions[key] = true;
        definitions[key] = convert(target(schema), name, { open });
      }
      const { $ref, ...beside } = schema;
      if (!old && Object.keys(beside).some((key) => !SAID.includes(key)))
        return bare(follow(schema), at, { skip: unasked, open });
      return { $ref: `#/$defs/${key}` };
    }
    const out: Node = {};
    for (const [key, value] of Object.entries(schema)) {
      const where = `${at}.${key}`;
      if (key === "required") {
        const left = (value as string[]).filter((name) => !skip.includes(name));
        if (left.length > 0) out.required = left;
      } else if (key === "pattern") {
        checkPattern(value as string, where);
        out.pattern = value;
      } else if (PLAIN.includes(key)) out[key] = value;
      else if (ONE.includes(key))
        out[key] = convert(value as Node, where, {
          root: VALUE.includes(key),
          open: open || ["not", "if", "contains"].includes(key),
        });
      else if (LIST.includes(key))
        out[key] = (value as Node[]).map((part, i) =>
          convert(part, `${where}.${i}`, {
            skip: key === "allOf" ? skip : [],
            root: key === "prefixItems",
            open,
          }),
        );
      else if (MAP.includes(key)) {
        if (key === "patternProperties")
          for (const pattern of Object.keys(value as Node))
            checkPattern(pattern, `${where}.${pattern}`);
        out[key] = Object.fromEntries(
          Object.entries(value as Node).map(([name, part]) => [
            name,
            strict && !open && key === "properties" && marked(part, "readOnly")
              ? false
              : convert(part, `${where}.${name}`, { root: VALUE.includes(key), open }),
          ]),
        );
      } else if (!SAID.includes(key) && !key.startsWith("x-"))
        fail(where, "is a keyword this target does not know");
    }
    if (old) {
      for (const [flag, limit] of [
        ["exclusiveMinimum", "minimum"],
        ["exclusiveMaximum", "maximum"],
      ] as const) {
        if (typeof out[flag] !== "boolean") continue;
        if (out[flag]) {
          out[flag] = out[limit];
          delete out[limit];
        } else delete out[flag];
      }
      // It only adds to a `type` beside it: an `enum` without null still refuses null.
      if (schema.nullable === true && out.type !== undefined) out.type = [out.type, "null"];
    }
    return out;
  }

  /** A form's schema with its files left open: they are not text, and `parts` checks them. */
  function withoutFiles(schema: Node, at: string, place: Place = { root: true }): any {
    const open = (value: any): any => {
      if (!isNode(value)) return value;
      const s = follow(value);
      const kept = marked(value, "readOnly") ? { readOnly: true } : {};
      if (isFile(s)) return kept;
      if (s.type === "array" && s.items && isFile(s.items)) return { ...s, ...kept, items: {} };
      return value;
    };
    if (!isNode(schema)) return convert(schema, at);
    const skip = [...(place.skip ?? []), ...unsent(follow(schema))];
    const s = { ...follow(schema) };
    checkExempt(s, skip, at);
    if (s.properties)
      s.properties = Object.fromEntries(
        Object.entries(s.properties).map(([name, value]) => [name, open(value)]),
      );
    if (isNode(s.additionalProperties)) s.additionalProperties = open(s.additionalProperties);
    const parts: Node = {};
    for (const key of ["allOf", "anyOf", "oneOf"])
      if (s[key]) {
        parts[key] = s[key].map((part: Node, i: number) =>
          withoutFiles(part, `${at}.${key}.${i}`, { skip: key === "allOf" ? skip : [] }),
        );
        delete s[key];
      }
    // Into the same object, which `wholes` and `sealed` know.
    return Object.assign(convert(s, at, { ...place, skip }), parts);
  }

  const nameOf = (made: any): string | undefined => made.$ref?.slice("#/$defs/".length);
  /** `via` has the definitions already entered, as one may lead back to itself. */
  function mayBeObject(made: any, via: readonly string[] = []): boolean {
    if (!isNode(made)) return made === true;
    if (made.type !== undefined) return [made.type].flat().includes("object");
    const name = nameOf(made);
    if (
      name !== undefined &&
      !via.includes(name) &&
      !mayBeObject(definitions[name], [...via, name])
    )
      return false;
    return (
      (made.allOf ?? []).every((part: any) => mayBeObject(part, via)) &&
      [made.anyOf, made.oneOf].every(
        (any) => any?.some((one: any) => mayBeObject(one, via)) ?? true,
      )
    );
  }
  /** What `made` and its parts say of the values inside it, by field, `*` or `[]`. */
  function inside(made: any, at: string, via: readonly string[] = []): Map<string, any[]> {
    const found = new Map<string, any[]>();
    if (!isNode(made)) return found;
    const add = (name: string, values: any[]) =>
      found.set(name, [...(found.get(name) ?? []), ...values.filter(isNode)]);
    for (const [name, value] of Object.entries(made.properties ?? {})) add(`/${name}`, [value]);
    for (const value of Object.values(made.patternProperties ?? {})) add("*", [value]);
    add("*", [made.additionalProperties]);
    add("[]", [made.items, ...(made.prefixItems ?? [])]);
    let before = new Map(found);
    const join = (parts: any[], through = via) => {
      const all = parts.map((part) => inside(part, at, through));
      // Alternatives are not compared: each describes a value of its own.
      for (const part of all)
        for (const [name, values] of part)
          for (const [other, others] of before)
            if (name === other || (name !== "[]" && other !== "[]" && [name, other].includes("*")))
              for (const a of values) for (const b of others) meet(a, b, `${at}${name}`);
      for (const part of all) for (const [name, values] of part) add(name, values);
      before = new Map(found);
    };
    const name = nameOf(made);
    if (name !== undefined && !via.includes(name)) join([definitions[name]], [...via, name]);
    for (const part of made.allOf ?? []) join([part]);
    for (const part of Object.values(made.dependentSchemas ?? {})) join([part]);
    for (const key of ["anyOf", "oneOf"]) join(made[key] ?? []);
    join([made.then, made.else]);
    return found;
  }
  /** Two parts that describe one value. Each would refuse the fields only the other knows. */
  function meet(a: any, b: any, at: string) {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (
      [a, b].some((one) => one.unevaluatedProperties === false) &&
      mayBeObject(a) &&
      mayBeObject(b)
    )
      fail(at, "is an object described in two places, which strict mode cannot join");
    inside({ allOf: [a, b] }, at);
  }
  /** The objects and lists that `const` and `enum` give for a value, in any part of its schema. */
  function literals(made: any, seen = new Set<string>()): unknown[] {
    if (!isNode(made)) return [];
    const name = nameOf(made);
    const known = name === undefined || seen.has(name);
    if (name !== undefined) seen.add(name);
    const { allOf = [], anyOf = [], oneOf = [], dependentSchemas = {} } = made;
    return [
      ...[made.const, ...(made.enum ?? [])].filter((one) => typeof one === "object" && one),
      ...[
        ...allOf,
        ...anyOf,
        ...oneOf,
        made.if,
        made.then,
        made.else,
        ...Object.values(dependentSchemas),
        ...(known ? [] : [definitions[name]]),
      ].flatMap((part) => literals(part, seen)),
    ];
  }
  /** Fails where a literal fits only without the seals, which go by fields that are described. */
  function checkLiterals(made: Node, at: string) {
    const all = literals(made);
    if (all.length === 0) return;
    const validator = (drop: boolean) => {
      const text = JSON.stringify(
        { allOf: [made], $defs: definitions },
        function (this: unknown, key, value) {
          return drop && key === "unevaluatedProperties" && sealed.has(this) ? undefined : value;
        },
      );
      return new Validator(JSON.parse(text), "2020-12");
    };
    const [strictly, openly] = [validator(false), validator(true)];
    if (all.some((one) => !strictly.validate(one).valid && openly.validate(one).valid))
      fail(
        at,
        "has a `const` or `enum` with fields it does not describe, which strict mode refuses",
      );
  }
  /** Fails where sealing each part of a value would refuse what the whole allows. */
  function checkSeals(made: any, at: string, seen = new Set<string>()) {
    if (!strict || !isNode(made)) return;
    inside(made, at);
    for (const key of [...ONE, ...LIST, ...MAP])
      for (const [name, part] of Object.entries(
        ONE.includes(key) ? [made[key]] : (made[key] ?? {}),
      ))
        checkSeals(part, `${at}.${key}.${name}`, seen);
    const name = nameOf(made);
    if (name === undefined || seen.has(name)) return;
    seen.add(name);
    checkSeals(definitions[name], name, seen);
  }

  function parameters(given: Node[], where: string, at: string): Params | undefined {
    const own = given.filter(
      (one) =>
        one.in === where &&
        !(where === "header" && /^(accept|content-type|authorization)$/i.test(one.name)),
    );
    if (own.length === 0) return undefined;
    const fields: Params["fields"] = {};
    const properties: Node = Object.create(null);
    for (const one of own) {
      const name = `${at} ${where} ${one.name}`;
      const form = where === "query";
      if (!one.schema) fail(name, "has no schema");
      if (
        (one.style ?? (form ? "form" : "simple")) !== (form ? "form" : "simple") ||
        one.allowReserved
      )
        fail(name, "uses a style this target does not read");
      const types = typesOf(one.schema);
      if (types.includes("object")) fail(name, "is an object");
      const list = types.includes("array");
      // Hono decodes a path before anything can see which commas were part of an item.
      if (list && where === "path") fail(name, "is a list in a path");
      const items = list ? (itemsOf(one.schema) ?? {}) : one.schema;
      const csv = list && !(form && one.explode !== false);
      if (typesOf(items).includes("object")) fail(name, "is a list of objects");
      checkReading(one.schema, items, name);
      if (list) checkTuple(one.schema, name);
      fields[one.name] = {
        ...((one.required || where === "path") && { required: true as const }),
        wire: {
          types: typesOf(items),
          ...(list && { list: true as const }),
          ...(csv && { csv: true as const }),
          // Only a query is percent-decoded.
          ...(csv && form && isCommaFree(one.schema) && { commaFree: true as const }),
        },
      };
      properties[one.name] = convert(one.schema, name);
    }
    const required = Object.keys(fields).filter((name) => fields[name]!.required);
    return {
      schema: { type: "object", properties, ...(required.length > 0 && { required }) },
      fields,
    };
  }

  function partsOf(schema: Node, encoding: Node, at: string, type: string): Parts {
    const s = follow(schema);
    const parts: Parts["parts"] = Object.create(null);
    let rest: Wire | undefined;
    /** What the runtime's `read` goes by. Only these types are ever anything but text. */
    const reading = ({ types, ...wire }: Wire) =>
      JSON.stringify([
        wire,
        !types.includes("string") && types.includes("boolean"),
        !types.includes("string") && types.some((type) => type === "number" || type === "integer"),
      ]);
    const same = (name: string, known: Wire | undefined, wire: Wire): Wire =>
      reading(known ?? wire) === reading(wire)
        ? wire
        : fail(at, `describes ${name} in two ways, which are not told apart`);
    for (const part of [...(s.allOf ?? []), ...(s.anyOf ?? []), ...(s.oneOf ?? [])]) {
      const inner = partsOf(part, encoding, at, type);
      for (const [name, wire] of Object.entries(inner.parts))
        parts[name] = same(name, parts[name], wire);
      if (inner.rest) rest = same("other fields", rest, inner.rest);
    }
    const one = (given: Node, said: Node = {}): Wire => {
      const { contentType, style, explode, allowReserved } = said;
      const list = typesOf(given).includes("array");
      const item = list ? (itemsOf(given) ?? {}) : given;
      const types = typesOf(item);
      if ((style ?? "form") !== "form" || explode === false || allowReserved)
        fail(at, "has a part encoded in a style this target does not read");
      // Its bytes would reach a handler as text, or as a file that the types call text.
      // A comma inside quotes belongs to a parameter.
      const sent: string[] = contentType?.replace(/"(\\.|[^"\\])*"/g, "").split(",") ?? [];
      const declared = sent.length > 0 && sent.every(isJson);
      const multipart = type.startsWith("multipart/");
      // Naming a style, even the default, rules out JSON, but 3.0 ignores one in multipart.
      if (
        (style ?? explode ?? allowReserved) !== undefined &&
        (declared || types.includes("object")) &&
        !(old && multipart)
      )
        fail(at, "has a part encoded in a style, which rules out the JSON it is read as");
      // The whole list as one JSON value, or each item as its own: documents mean either.
      if (list && declared && !multipart)
        fail(at, "has a list sent as JSON in a URL-encoded form, which is not read");
      const named = sent.some((type) => !TEXTUAL.test(type));
      if (!isFile(item) && (mayBeFile(item) || (named && types.length === 0)))
        fail(at, "may have a file, which has to be `type: string` with `format: binary` alone");
      // A part without a file name reaches a server without its type, so that cannot choose.
      if (!isFile(item) && !declared && sent.some(isJson))
        fail(at, "may be sent as JSON or as other text, which are not told apart");
      if (sent.length > 0 && !declared && types.includes("object"))
        fail(at, "may be an object, which is read only from a part declared as JSON");
      if (isFile(item) && !isBytes(item))
        fail(at, "limits what a file may hold, which is not checked");
      const limit = list && isFile(item) && unseen(given);
      if (limit) fail(at, `has \`${limit}\` on a list of files, which are not compared`);
      if (!isFile(item) && !declared) checkReading(given, item, at);
      if (list && !declared) checkTuple(given, at);
      return {
        types,
        ...(list && { list: true as const }),
        ...(isFile(item) && { file: true as const }),
        ...(!isFile(item) &&
          (declared || types.includes("object")) && {
            json: true as const,
          }),
        ...(contentType && { contentType }),
      };
    };
    for (const [name, value] of Object.entries(s.properties ?? {}))
      parts[name] = same(name, parts[name], one(value as Node, encoding[name]));
    if (isNode(s.additionalProperties) && Object.keys(s.additionalProperties).length > 0)
      rest = same("other fields", rest, one(s.additionalProperties));
    // The runtime knows a field by its name, so it takes one that fits a pattern for any other.
    for (const value of [s.unevaluatedProperties, ...Object.values(s.patternProperties ?? {})])
      if (isNode(value) && reading(one(value)) !== reading(rest ?? { types: [] }))
        fail(at, "describes a field that is not text by a pattern, which is not read");
    return { parts, ...(rest && { rest }) };
  }
  const found: Prepared["operations"] = {};
  for (const [at, one] of Object.entries(given.operations)) {
    const { name, operationId, method, path, parameters: all, queryKeys, requestBody: body } = one;
    if (method === "HEAD" || method === "TRACE")
      fail(at, "Hono answers HEAD with GET's route, and fetch cannot carry TRACE");
    for (const part of path.split("/"))
      if (/[{}*?]|^:/.test(part) && !/^\{[^{}:*?]+\}$/.test(part))
        fail(at, `"${part}" is not a whole parameter, which Hono's router needs`);
    for (const { in: where } of all)
      if (!["path", "query", "header"].includes(where))
        fail(at, `a parameter in ${where} is not read`);
    if (body && method === "GET") fail(at, "fetch cannot carry a body on GET");
    const spec: Spec = {
      ...(strict && { strict: true as const }),
      method,
      path: path.replace(/\{([^}]+)\}/g, ":$1"),
      operationId,
    };
    for (const [where, target] of [
      ["path", "param"],
      ["query", "query"],
      ["header", "header"],
    ] as const) {
      const sent = parameters(all, where, at);
      if (sent) spec[target] = sent;
    }
    if (queryKeys.length > 0) spec.queryKeys = queryKeys;
    if (body) {
      spec.body = { required: body.required === true, contents: {} };
      for (const [type, content] of Object.entries(body.content as Node)) {
        const where = `${at} ${type}`;
        const base = baseType(type);
        const { schema, encoding = {} } = content;
        const form = /^(multipart\/form-data|application\/x-www-form-urlencoded)$/.test(base);
        if (base.startsWith("multipart/") && !form) fail(where, "only form-data is read");
        if (base.includes(",")) fail(where, "names more than one type");
        if (Object.hasOwn(spec.body.contents, base))
          fail(where, "differs from another type only in parameters, which are not compared");
        if (!form && !isJson(base) && schema !== undefined && !isBytes(schema))
          fail(where, "has a schema, but only JSON and forms are checked");
        spec.body.contents[base] = form
          ? {
              schema: withoutFiles(schema ?? {}, where),
              ...partsOf(schema ?? {}, encoding, where, base),
            }
          : isJson(base) && schema !== undefined
            ? { schema: convert(schema, where, { root: true }) }
            : {};
        checkSeals(spec.body.contents[base]!.schema, where);
      }
    }
    found[at] = { name, spec };
  }
  for (const [made, at] of wholes) checkLiterals(made, at);
  return {
    operations: found,
    runtime: given.runtime,
    source: given.source,
    schemas: definitions,
  };
}
