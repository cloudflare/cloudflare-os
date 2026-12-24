// The schema extractor: loads a Cap'n Web API's TypeScript declarations with the TypeScript
// compiler API and walks the capability graph from an entry interface, producing the `Schema`
// that `schema.ts` describes.
//
// Types are classified with capnweb-validate's rules (its `transform/type-introspector.ts`): values
// versus capabilities (`RpcStub<X>`, interfaces extending `RpcTarget`, method-only interfaces),
// functions, streams and `any` tails; an `RpcPromise<X>` is awaited, as a `Promise<X>` is. Unlike
// capnweb-validate, the output keeps names, JSDoc (of services and their members, of named types
// and of object properties) and its tags (`@deprecated` and `@mutates` as fields, the others in
// `tags`), records which side implements each service, and is deterministic: services, shapes,
// properties and union branches are sorted, so the generated schema does not move with
// TypeScript's internal type ordering.
//
// The compiler is TypeScript's own (tsgo) through its API (`typescript/sync`), which serves the
// program and its checker from a child process: every query is a round trip, so the walk reads the
// checker's answers through `Facts`, which fetches them ahead in batches. The API's own docs are read
// from its declarations' syntax, which holds their links as written.

import { dirname, resolve } from "node:path";
import { serverFS } from "typescript/fs";
import {
  type BinaryExpression, canHaveModifiers, hasInitializer, isArrayLiteralExpression, isAssignmentOperator,
  isBinaryExpression, isClassLikeDeclaration, isConstructorDeclaration, isExportAssignment, isFunctionLike,
  isIdentifier, isInterfaceDeclaration, isJSDoc, isJSDocAugmentsTag, isJSDocCallbackTag, isJSDocImplementsTag,
  isJSDocOverloadTag, isJSDocParameterTag, isJSDocPropertyTag, isJSDocReturnTag, isJSDocSatisfiesTag, isJSDocSeeTag,
  isJSDocTemplateTag, isJSDocText, isJSDocThrowsTag, isJSDocTypedefTag, isJSDocTypeExpression, isJSDocTypeLiteral,
  isJSDocTypeTag, isLeftHandSideExpression, isModuleDeclaration, isNewExpression, isNumericLiteral,
  isParameterDeclaration, isParenthesizedExpression, isPropertyAssignment, isPropertyDeclaration, isReturnStatement,
  isVariableDeclaration, isVariableStatement, type JSDoc, type JSDocComment, type JSDocTag, type Node,
  type NumericLiteral, type ParameterDeclaration, SyntaxKind,
} from "typescript/ast";
import {
  all, type APIRequestGenerator, type BooleanLiteralType, type Checker, defer, type Diagnostic, ElementFlags,
  formatDiagnostics, IndexKind, type FormatDiagnosticsHost, type JSDocTagInfo, type NodeHandle,
  type NumberLiteralType, type Program, type Project, type RawCompilerOptions, type Signature,
  type StringLiteralType, type Symbol, SymbolFlags, type TupleTypeReference, type Type, TypeFlags,
  TypeFormatFlags, API,
} from "typescript/sync";
import {
  type ApiShape,
  type ApiShapeParam,
  EXCLUDED_TAGS,
  FORMAT,
  type Schema,
  type SchemaMethod,
  type SchemaParam,
  type SchemaProperty,
  type SchemaService,
  type SchemaShape,
  type ShapeDoc,
  type Tags,
} from "./schema.ts";

/** What to extract. */
export interface ExtractOptions {
  /** The file declaring the entry interface. */
  entry: string;
  /** A tsconfig to load it under (its `extends` and `types` resolved as tsc would)... */
  tsconfig?: string;
  /** ...or the compiler options themselves. */
  compilerOptions?: RawCompilerOptions;
  /** The exported interface to walk from. */
  entryName: string;
  /** Exported `new Uint8Array([...])` constants to record. */
  constants?: string[];
  /**
   * Whether a declaration file is Cap'n Web's or the Workers runtime's rather than the API's: a stub
   * of one of their base classes (`RpcStub<RpcTarget>`) promises no methods, so it is untyped, and
   * the members their types declare (a `WorkerEntrypoint`'s `fetch`, the global `DurableObject`
   * interface's `alarm`) are not part of an interface extending or reaching them. Defaults to
   * {@link isInstalledRuntime}; a linked or vendored copy, or capnweb's own sources, needs its own.
   */
  isRuntimeFile?: (fileName: string) => boolean;
}

/**
 * capnweb and the Workers runtime types, by where a package manager installs them (TypeScript reads
 * a file at its real path, which for pnpm is inside its store, still under `node_modules/<name>/`).
 */
export function isInstalledRuntime(fileName: string): boolean {
  return /[\\/]node_modules[\\/](capnweb|@cloudflare[\\/]workers-types)[\\/]/.test(fileName);
}

/** Loads `entry` and extracts the schema of everything reachable from `entryName`. */
export function extractSchema(options: ExtractOptions): Schema {
  return extractSchemaAndSources(options).schema;
}

/**
 * {@link extractSchema}, with the path of every file it read: the tsconfig and the configs it
 * extends, then every source file its program loaded (the entry, what it imports, the TypeScript libs
 * and the installed packages' declarations). A caller that keeps the schema on disk hashes them to
 * tell when it is stale.
 */
export function extractSchemaAndSources(options: ExtractOptions): { schema: Schema; sources: string[] } {
  // From this process's directory, before a program runs in the config's.
  const entryFile = resolve(options.entry);
  const tsconfig = options.tsconfig && resolve(options.tsconfig);
  const { compilerOptions, configFiles } = loadCompilerOptions(tsconfig, options.compilerOptions);
  const api = compilerIn(tsconfig ? dirname(tsconfig) : process.cwd());
  using program = api.createProgram([entryFile], compilerOptions);
  const source = program.getSourceFile(entryFile);
  if (!source) throw new Error(`${options.entry}: not found`);
  // A type the checker cannot resolve becomes `any`, which would quietly turn capabilities, streams
  // and whole interfaces into untyped values: a missing dependency install looks like that.
  const diagnostics = preEmitDiagnostics(api, program);
  if (diagnostics.length) {
    throw new Error(`${options.entry} does not type-check, so its types cannot be read (are its dependencies installed?):\n` +
      formatSome(diagnostics));
  }
  const project = program.getProject();
  const { checker } = project;
  const moduleSymbol = checker.getSymbolOfSourceFile(entryFile);
  const exports = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : [];
  const entrySymbol = exports.find((symbol) => symbol.name === options.entryName);
  if (!entrySymbol) throw new Error(`${options.entry}: no exported ${options.entryName}`);

  const isRuntimeFile = options.isRuntimeFile ?? isInstalledRuntime;
  const fileNames = new Map(program.getSourceFileNames().map((name) => [program.getCanonicalFileName(name), name]));
  // A declaration's handle names its file by canonical path, which may have lost the name's case.
  const isRuntime = (declaration: NodeHandle) => isRuntimeFile(fileNames.get(declaration.path) ?? declaration.path);
  const extractor = new Extractor(new Facts(api, project, isRuntime), checker, project, isRuntime);
  const entryType = checker.getDeclaredTypeOfSymbol(entrySymbol);
  const entry = extractor.service(entryType);
  const constants: Record<string, number[]> = {};
  for (const name of options.constants ?? []) constants[name] = byteConstant(project, exports, name, options.entry);
  const sides = directions(entry, extractor.services, extractor.shapes);
  const services = new Map([...extractor.services].map(([name, { doc, methods, properties, deprecated, tags }]) => {
    const service: SchemaService = {
      doc,
      direction: sides.get(name)!,
      methods,
      ...(properties.length ? { properties } : {}),
      ...(deprecated === undefined ? {} : { deprecated }),
      ...(tags ? { tags } : {}),
    };
    return [name, service];
  }));
  const schema: Schema = {
    format: FORMAT,
    entry,
    constants,
    services: sortKeys(services),
    shapes: sortKeys(extractor.shapes),
  };
  return { schema, sources: [...configFiles, ...program.getSourceFileNames()] };
}

/** The compiler {@link compilerIn} handed out last, and the directory it runs in. */
let lastCompiler: { directory: string; api: API } | undefined;

/**
 * The compiler (a tsgo child process, unref'd and killed when this process exits) whose programs
 * run in `directory`. A program reads some options from its current directory (the `types` it names,
 * the `@types` it includes when it names none), so one built from a tsconfig's options runs in the
 * config's directory, as tsc reads it. Each start costs a process, so the last compiler is kept for
 * the next extraction from the same directory, and closed when one comes from another.
 */
function compilerIn(directory: string): API {
  if (lastCompiler?.directory !== directory) {
    lastCompiler?.api.close();
    lastCompiler = { directory, api: new API({ cwd: directory }) };
  }
  return lastCompiler.api;
}

/**
 * What `tsc --noEmit` reports of a program, asked in one round trip: its options, every file's syntax
 * and types, then the declarations it would emit, when its options emit them.
 */
function preEmitDiagnostics(api: API, program: Program): readonly Diagnostic[] {
  const { declaration, composite } = program.getCompilerOptions();
  return api.batch(
    program.getConfigFileParsingDiagnostics.gen(),
    program.getProgramDiagnostics.gen(),
    program.getSyntacticDiagnostics.gen(),
    program.getGlobalDiagnostics.gen(),
    program.getSemanticDiagnostics.gen(),
    declaration || composite ? program.getDeclarationDiagnostics.gen() : given([]),
  ).flat();
}

/**
 * The compiler options of `tsconfig` (absolute) with `overrides` over them, and the files reading
 * it read: the config, the configs it extends and what resolving them consulted, as tsc resolves
 * `extends`.
 */
function loadCompilerOptions(tsconfig: string | undefined, overrides: RawCompilerOptions | undefined):
  { compilerOptions: RawCompilerOptions; configFiles: string[] } {
  if (!tsconfig) return { compilerOptions: { ...overrides, noEmit: true }, configFiles: [] };
  const read: string[] = [];
  configReads = read;
  let parsed;
  try {
    // Parsing recovers from the config's own syntax errors; reading it reports them.
    const { error } = configReader().readConfigFile(tsconfig);
    if (error) throw new Error(`${tsconfig}:\n${formatSome([error])}`);
    parsed = configReader().parseConfigFile(tsconfig);
  } finally {
    configReads = undefined;
  }
  if (parsed.errors.length) throw new Error(`${tsconfig}:\n${formatSome(parsed.errors)}`);
  return { compilerOptions: { ...parsed.options, ...overrides, noEmit: true }, configFiles: [...new Set(read)] };
}

/** Where {@link configReader} records the files it reads, while a config is parsed. */
let configReads: string[] | undefined;
let reader: API | undefined;

/** A compiler over the real file system that records each file it reads in {@link configReads}. */
function configReader(): API {
  return reader ??= new API({
    fs: {
      readFile: (name) => {
        configReads?.push(name);
        return serverFS.useOS;
      },
      fileExists: () => serverFS.useOS,
      directoryExists: () => serverFS.useOS,
      realpath: () => serverFS.useOS,
      getAccessibleEntries: () => serverFS.useOS,
      stat: serverFS.fakeStat,
      writeFile: serverFS.noop,
      removeFile: serverFS.noop,
    },
  });
}

/** Paths as the diagnostics name them, relative to this process's directory. */
const FORMAT_HOST: FormatDiagnosticsHost = {
  getCanonicalFileName: (name) => name,
  getCurrentDirectory: () => process.cwd(),
  getNewLine: () => "\n",
};

function formatSome(diagnostics: readonly Diagnostic[]): string {
  const shown = formatDiagnostics(diagnostics.slice(0, 10), FORMAT_HOST);
  return diagnostics.length > 10 ? `${shown}... and ${diagnostics.length - 10} more` : shown;
}

/** The bytes of `export const NAME = new Uint8Array([...])`, which must be numeric literals. */
function byteConstant(project: Project, exports: readonly Symbol[], name: string, file: string): number[] {
  const declaration = exports.find((symbol) => symbol.name === name)?.valueDeclaration?.resolve(project);
  const init = declaration && isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  const list = init && isNewExpression(init) && init.expression.getText() === "Uint8Array"
    ? init.arguments?.[0] : undefined;
  if (!list || !isArrayLiteralExpression(list) || !list.elements.every(isNumericLiteral)) {
    throw new Error(`${file}: ${name} is not an exported \`new Uint8Array([...])\` of numeric literals`);
  }
  return list.elements.map((element) => Number((element as NumericLiteral).text));
}

function sortKeys<T>(map: Map<string, T>): Record<string, T> {
  return Object.fromEntries([...map].toSorted(([a], [b]) => compare(a, b)));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A symbol's JSDoc as the checker gives it: the comment, and its tags. */
interface SymbolDocs {
  comment: string;
  tags: readonly JSDocTagInfo[];
}

/**
 * A member's docs as read on a path of members inheriting them, and the members on that path they
 * left out, whose docs were being read already. Docs that left none out hold on any path.
 */
interface PathDocs {
  docs: SymbolDocs;
  cut: ReadonlySet<number>;
}

/**
 * Normalized JSDoc: the comment, then (unless `withTags` is false) its tags as text, trimmed, with
 * `\n` newlines. A parameter's comment is its `@param` text.
 */
function docOf(docs: SymbolDocs | undefined, withTags = true): string {
  if (!docs) return "";
  const parts = [docs.comment];
  for (const tag of withTags ? docs.tags : []) {
    const text = tag.text ?? "";
    parts.push(text ? `@${tag.name} ${text}` : `@${tag.name}`);
  }
  return normalizeDoc(parts.filter((part) => part.trim()).join("\n"));
}

/** The text of the symbol's first `@name` JSDoc tag, normalized (`""` when bare), or undefined. */
function tagOf(docs: SymbolDocs | undefined, name: string): string | undefined {
  const tag = docs?.tags.find((t) => t.name === name);
  return tag && normalizeDoc(tag.text ?? "");
}

/** The symbol's {@link Tags}, or undefined when it has none left once {@link EXCLUDED_TAGS} are. */
function tagsOf(docs: SymbolDocs | undefined): Tags | undefined {
  const texts = new Map<string, string[]>();
  for (const tag of docs?.tags ?? []) {
    if (EXCLUDED_TAGS.includes(tag.name)) continue;
    const text = normalizeDoc(tag.text ?? "");
    texts.set(tag.name, [...texts.get(tag.name) ?? [], ...text ? [text] : []]);
  }
  return texts.size ? sortKeys(new Map([...texts].map(([name, parts]) => [name, parts.join("\n")]))) : undefined;
}

/**
 * Trims the end of every line (keeping indentation, which marks code blocks) and the whole, unifies
 * newlines, and folds runs of blank lines into one.
 */
export function normalizeDoc(text: string): string {
  return text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd()).join("\n")
    .replace(/\n{3,}/g, "\n\n").trim();
}

/** Brands capnweb's stub and target types carry, never part of an interface's surface. */
const BRANDS = new Set(["__RPC_STUB_BRAND", "__RPC_TARGET_BRAND", "__WORKER_ENTRYPOINT_BRAND",
  "__DURABLE_OBJECT_BRAND"]);

/** Pass-by-value built-ins, honoured only for the global (lib) declaration of the name. */
const BUILTINS: Record<string, ApiShape> = {
  Date: { kind: "date" },
  ArrayBuffer: { kind: "arrayBuffer" },
  DataView: { kind: "dataView" },
  RegExp: { kind: "regexp" },
  Uint8Array: { kind: "bytes" },
  Blob: { kind: "blob" },
  ReadableStream: { kind: "readableStream" },
  WritableStream: { kind: "writableStream" },
  URL: { kind: "url" },
  Headers: { kind: "headers" },
  Request: { kind: "request" },
  Response: { kind: "response" },
  Error: { kind: "error" },
  EvalError: { kind: "error" },
  RangeError: { kind: "error" },
  ReferenceError: { kind: "error" },
  SyntaxError: { kind: "error" },
  TypeError: { kind: "error" },
  URIError: { kind: "error" },
  AggregateError: { kind: "error" },
};
for (const name of ["Int8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
  "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array"]) {
  BUILTINS[name] = { kind: "typedArray", name };
}

const MAX_DEPTH = 64;

/** A service as the walk records it, before its direction is known and its empty fields dropped. */
interface WalkedService {
  doc: string;
  methods: SchemaMethod[];
  properties: SchemaProperty[];
  deprecated: string | undefined;
  tags: Tags | undefined;
}

/** One walk of the graph: the services and named shapes found so far, by name. */
class Extractor {
  readonly services = new Map<string, WalkedService>();
  readonly shapes = new Map<string, SchemaShape>();
  readonly #facts: Facts;
  readonly #checker: Checker;
  /** The program's project, which a declaration's syntax is read from. */
  readonly #project: Project;
  /** Whether a declaration is Cap'n Web's or the Workers runtime's, not the API author's. */
  readonly #isRuntime: (declaration: NodeHandle) => boolean;
  /** The name each service or named shape type was given, by type id, so a revisit is a reference. */
  readonly #names = new Map<number, string>();
  readonly #taken = new Set<string>();
  /** The first service recorded, the entry: a value position may hold it (`self: Entry`) as a stub. */
  #entry: string | undefined;

  constructor(facts: Facts, checker: Checker, project: Project, isRuntime: (declaration: NodeHandle) => boolean) {
    this.#facts = facts;
    this.#checker = checker;
    this.#project = project;
    this.#isRuntime = isRuntime;
  }

  /** Records the capability interface `type` (once) and returns its name. */
  service(type: Type): string {
    const known = this.#names.get(type.id);
    if (known && !this.services.has(known)) {
      throw new Error(`${known}: a value elsewhere in the graph, so it cannot also be a capability`);
    }
    if (known) return known;
    const name = this.#nameFor(type);
    this.#entry ??= name;
    const facts = this.#facts.type(type);
    const docs = this.#facts.docs(facts.aliasSymbol ?? facts.symbol);
    const service: WalkedService = {
      doc: docOf(docs),
      methods: [],
      properties: [],
      deprecated: tagOf(docs, "deprecated"),
      tags: tagsOf(docs),
    };
    this.services.set(name, service);
    for (const prop of this.#members(type)) {
      const signatures = this.#facts.type(this.#memberType(prop)).callSignatures;
      if (signatures.length === 0) service.properties.push(this.#property(prop));
      else service.methods.push(this.#method(name, prop, signatures));
    }
    return name;
  }

  /**
   * An interface's surface: its own and inherited members, less capnweb's brands and machinery,
   * and less a class's instance fields, which capnweb does not serve: only the prototype's members
   * are reachable.
   */
  #members(type: Type): Symbol[] {
    return this.#facts.type(type).properties.filter((prop) => this.#facts.served(prop))
      .toSorted((a, b) => compare(a.name, b.name));
  }

  /** A member's type, `undefined` removed when it is optional (`x?: T` is `T | undefined`). */
  #memberType(prop: Symbol): Type {
    return prop.flags & SymbolFlags.Optional ? this.#facts.nonNullableTypeOf(prop) : this.#facts.typeOf(prop);
  }

  #method(service: string, prop: Symbol, signatures: readonly Signature[]): SchemaMethod {
    const where = `${service}.${prop.name}`;
    if (signatures.length > 1) throw new Error(`${where}: overloaded; the schema records one signature per method`);
    const { parameters, returns } = this.#facts.signature(signatures[0]!);
    const params = parameters.map((param): SchemaParam => {
      const { name, type: shape, optional } = this.#param(param, where);
      return { name, type: shape, optional, doc: docOf(this.#facts.docs(param), false) };
    });
    const docs = this.#facts.docs(prop);
    const deprecated = tagOf(docs, "deprecated");
    const tags = tagsOf(docs);
    return {
      name: prop.name,
      doc: docOf(docs),
      params,
      returns: this.#shape(this.#awaited(returns), 0),
      ...(deprecated === undefined ? {} : { deprecated }),
      ...(tagOf(docs, "mutates") === undefined ? {} : { mutates: true as const }),
      ...(tags ? { tags } : {}),
    };
  }

  /** A non-method member, which a stub reads by pipelining. */
  #property(prop: Symbol): SchemaProperty {
    const optional = (prop.flags & SymbolFlags.Optional) !== 0;
    const shape = this.#shape(this.#facts.typeOf(prop), 0);
    const docs = this.#facts.docs(prop);
    const deprecated = tagOf(docs, "deprecated");
    const tags = tagsOf(docs);
    return {
      name: prop.name,
      doc: docOf(docs),
      type: optional ? withoutUndefined(shape) : shape,
      optional,
      ...(deprecated === undefined ? {} : { deprecated }),
      ...(tags ? { tags } : {}),
    };
  }

  #param(param: Symbol, where: string): ApiShapeParam {
    const declaration = param.valueDeclaration?.resolve(this.#project);
    if (declaration && isParameterDeclaration(declaration) && declaration.dotDotDotToken) {
      throw new Error(`${where}: rest parameter ${param.name}; the schema records fixed parameters only`);
    }
    const optional = !!declaration && isParameterDeclaration(declaration)
      && (!!declaration.questionToken || !!declaration.initializer);
    const shape = this.#shape(this.#facts.typeOf(param), 0);
    // `x?: T` is `T | undefined`; `optional` says so already.
    return { name: param.name, type: optional ? withoutUndefined(shape) : shape, optional };
  }

  /**
   * `Promise<T>` and `RpcPromise<T>` (nested too) as `T`: capnweb awaits results, and types a
   * declared `RpcPromise<T>` as it does `Promise<T>`. `#shape` applies it per union branch.
   */
  #awaited(type: Type, depth = 0): Type {
    if (depth > MAX_DEPTH) return type;
    const facts = this.#facts.type(type);
    if (this.#isPromise(type)) {
      const args = facts.typeArguments;
      if (args.length === 1) return this.#awaited(args[0]!, depth + 1);
    }
    // An `RpcPromise<T>` is a `Promise` intersected with a stub, whose brand is typed `T`.
    if (facts.stubBrand && type.flags & TypeFlags.Intersection && facts.types.some((t) => this.#isPromise(t))) {
      return this.#awaited(this.#facts.typeOf(facts.stubBrand), depth + 1);
    }
    return type;
  }

  #shape(type: Type, depth: number): ApiShape {
    if (depth > MAX_DEPTH) return { kind: "unsupported", reason: "nested too deeply" };
    const flags = type.flags;
    const F = TypeFlags;
    if (flags & F.StringLiteral) return { kind: "literal", value: (type as StringLiteralType).value };
    if (flags & F.NumberLiteral) return { kind: "literal", value: (type as NumberLiteralType).value };
    if (flags & F.BigIntLiteral) return { kind: "bigint" };
    if (flags & F.BooleanLiteral) return { kind: "literal", value: (type as BooleanLiteralType).value };
    if (flags & (F.TemplateLiteral | F.StringMapping | F.String)) return { kind: "string" };
    if (flags & (F.Number | F.Enum)) return { kind: "number" };
    if (flags & F.Boolean) return { kind: "boolean" };
    if (flags & F.BigInt) return { kind: "bigint" };
    if (flags & F.Null) return { kind: "null" };
    if (flags & F.Undefined) return { kind: "undefined" };
    if (flags & F.Void) return { kind: "void" };
    if (flags & (F.Any | F.Unknown)) return { kind: "any" };
    if (flags & F.Never) return { kind: "unsupported", reason: "never" };
    if (flags & F.NonPrimitive) return { kind: "unsupported", reason: "the `object` keyword has no shape" };
    const facts = this.#facts.type(type);
    if (flags & F.TypeParameter) {
      const constraint = facts.constraint;
      return constraint && constraint !== type ? this.#shape(constraint, depth + 1) : { kind: "any" };
    }

    const awaited = this.#awaited(type);
    if (awaited !== type) return this.#shape(awaited, depth + 1);

    const stub = this.#stub(type, depth);
    if (stub) return stub;

    if (flags & F.Union) {
      // `Alias | undefined` (an optional `x?: Alias` too) is a fresh union with no alias, its
      // members the alias's own spread out. TypeScript keeps the union as written in its origin
      // (`typeToString` prints from it), whose members still carry their names.
      const origin = facts.origin;
      if (!this.#userName(type) && origin && origin.flags & F.Union) {
        return union(this.#facts.type(origin).types.map((t) => this.#shape(t, depth + 1)));
      }
      return this.#named(type, () => union(facts.types.map((t) => this.#shape(t, depth + 1))));
    }
    if (flags & F.Intersection) {
      const primitive = facts.types.find((t) => t.flags & PRIMITIVE);
      if (primitive) return this.#shape(primitive, depth + 1);
      return this.#named(type, () => this.#object(type, depth));
    }
    if (facts.isTuple) return this.#tuple(type as TupleTypeReference, depth);
    if (facts.isArray) {
      const [element] = facts.typeArguments;
      return { kind: "array", element: element ? this.#shape(element, depth + 1) : { kind: "any" } };
    }
    if (flags & F.Object) {
      const builtin = this.#builtin(type, depth);
      if (builtin) return builtin;
      if (facts.callSignatures.length > 0 && facts.properties.length === 0) return this.#function(type, depth);
      return this.#named(type, () => this.#object(type, depth));
    }
    return { kind: "unsupported", reason: `unsupported type ${this.#checker.typeToString(type)}` };
  }

  /**
   * A capability, or undefined for a value: an `RpcStub<X>` (by capnweb's stub brand, whose type is
   * `X`), an interface extending `RpcTarget` (by its target brand), or a method-only interface. A
   * stub over a function is that function.
   */
  #stub(type: Type, depth: number): ApiShape | undefined {
    const flags = type.flags;
    if (!(flags & (TypeFlags.Object | TypeFlags.Intersection))) return undefined;
    const facts = this.#facts.type(type);
    if (facts.stubBrand) {
      const target = this.#facts.typeOf(facts.stubBrand);
      if (target.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter)
        || this.#isBareRpcBase(target)) {
        return { kind: "stub" };
      }
      const targetFacts = this.#facts.type(target);
      if (targetFacts.callSignatures.length > 0 && targetFacts.properties.length === 0) {
        return this.#function(target, depth);
      }
      return { kind: "stub", service: this.service(target) };
    }
    if (facts.targetBrand) {
      return { kind: "stub", service: this.service(type) };
    }
    if (!(flags & TypeFlags.Object) || facts.isArray || facts.isTuple) {
      return undefined;
    }
    if (this.#builtinName(type) || facts.indexed) return undefined;
    const props = facts.properties;
    const methodOnly = props.length > 0
      && props.every((prop) => this.#facts.type(this.#facts.typeOf(prop)).callSignatures.length > 0);
    return methodOnly ? { kind: "stub", service: this.service(type) } : undefined;
  }

  /** `RpcTarget` (or a Workers base class) itself, which promises no methods: an untyped stub. */
  #isBareRpcBase(type: Type): boolean {
    const symbol = this.#facts.type(type).symbol;
    return !!symbol && ["RpcTarget", "WorkerEntrypoint", "DurableObject"].includes(symbol.name)
      && symbol.declarations.every(this.#isRuntime);
  }

  #function(type: Type, depth: number): ApiShape {
    const { parameters, returns } = this.#facts.signature(this.#facts.type(type).callSignatures[0]!);
    return {
      kind: "function",
      params: parameters.map((param) => this.#param(param, this.#checker.typeToString(type))),
      returns: this.#shape(this.#awaited(returns), depth + 1),
    };
  }

  #builtinName(type: Type): string | undefined {
    const { symbol, global } = this.#facts.type(type);
    const name = symbol?.name;
    if (!symbol || !name) return undefined;
    const builtin = name in BUILTINS || name === "Map" || name === "ReadonlyMap" || name === "Set" || name === "ReadonlySet";
    return builtin && global ? name : undefined;
  }

  #builtin(type: Type, depth: number): ApiShape | undefined {
    const name = this.#builtinName(type);
    if (!name) return undefined;
    const args = this.#facts.type(type).typeArguments;
    const arg = (i: number): ApiShape => args[i] ? this.#shape(args[i], depth + 1) : { kind: "any" };
    if (name === "Map" || name === "ReadonlyMap") return { kind: "map", key: arg(0), value: arg(1) };
    if (name === "Set" || name === "ReadonlySet") return { kind: "set", element: arg(0) };
    if (name === "ReadableStream" || name === "WritableStream") {
      const kind = name === "ReadableStream" ? "readableStream" : "writableStream";
      const element = arg(0);
      return element.kind === "any" ? { kind } : { kind, element };
    }
    return BUILTINS[name];
  }

  #tuple(type: TupleTypeReference, depth: number): ApiShape {
    const args = this.#facts.type(type).typeArguments;
    const flags = type.getTarget().elementFlags;
    const elements: ApiShape[] = [];
    let minLength = 0;
    let rest: ApiShape | undefined;
    args.forEach((arg, i) => {
      const shape = this.#shape(arg, depth + 1);
      if (rest) {
        throw new Error(`${this.#checker.typeToString(type)}: an element after the variadic one; `
          + "the schema records a variadic tail only");
      }
      if (flags[i]! & ElementFlags.Variable) {
        // A rest element (`...T[]`) is typed `T`; a variadic one (`...T`) by the array `T` itself.
        rest = flags[i]! & ElementFlags.Variadic && shape.kind === "array" ? shape.element : shape;
        return;
      }
      elements.push(shape);
      if (flags[i]! & ElementFlags.Required) minLength = elements.length;
    });
    return {
      kind: "tuple",
      elements,
      ...(minLength === elements.length ? {} : { minLength }),
      ...(rest ? { rest } : {}),
    };
  }

  #object(type: Type, depth: number): ApiShape {
    const facts = this.#facts.type(type);
    const properties: Record<string, ApiShape> = {};
    const props = facts.properties.filter((prop) => {
      const name = prop.name;
      return !name.startsWith("__@") && !BRANDS.has(name);
    }).toSorted((a, b) => compare(a.name, b.name));
    const docs: [string, ShapeDoc][] = [];
    for (const prop of props) {
      let shape = this.#shape(this.#facts.typeOf(prop), depth + 1);
      if (prop.flags & SymbolFlags.Optional) shape = union([shape, { kind: "undefined" }]);
      properties[prop.name] = shape;
      const doc = this.#shapeDoc(prop);
      if (Object.keys(doc).length) docs.push([prop.name, doc]);
    }
    const index = facts.stringIndex ?? facts.numberIndex;
    return {
      kind: "object",
      properties,
      ...(docs.length ? { propertyDocs: Object.fromEntries(docs) } : {}),
      ...(index ? { index: this.#shape(index, depth + 1) } : {}),
    };
  }

  /** A named shape's or an object property's JSDoc, each field omitted when absent. */
  #shapeDoc(symbol: Symbol | undefined): ShapeDoc {
    const docs = this.#facts.docs(symbol);
    const doc = docOf(docs);
    const deprecated = tagOf(docs, "deprecated");
    const tags = tagsOf(docs);
    return { ...(doc ? { doc } : {}), ...(deprecated === undefined ? {} : { deprecated }), ...(tags ? { tags } : {}) };
  }

  /**
   * A named object or union type (an interface, or an alias declared outside TypeScript's lib)
   * resolved once into {@link shapes} and referred to by name; an anonymous one inline. The entry,
   * a capability whatever its members, is a stub of it; any other named service here is refused, as
   * {@link service} refuses a value, so the outcome does not depend on which is reached first. An
   * anonymous type is inlined even when it is also a stub's target (`RpcStub<{}>` and a value `{}`
   * are one type to TypeScript): it is never recorded as a shape, so {@link service} has nothing to
   * collide with either.
   */
  #named(type: Type, resolve: () => ApiShape): ApiShape {
    const known = this.#names.get(type.id);
    if (known && known === this.#entry) return { kind: "stub", service: known };
    if (!this.#userName(type)) return resolve();
    if (known && this.services.has(known)) {
      throw new Error(`${known}: a capability elsewhere in the graph, so it cannot also be a value`);
    }
    if (known) return { kind: "ref", name: known };
    // Named before resolving, so a recursive reference finds the name.
    const name = this.#nameFor(type);
    this.shapes.set(name, { ...this.#shapeDoc(declaredSymbol(this.#facts.type(type))), ...resolve() });
    return { kind: "ref", name };
  }

  /**
   * The type's own name, or, when another type already has it (two instantiations of one generic),
   * the type as TypeScript prints it.
   */
  #nameFor(type: Type): string {
    const base = this.#userName(type) ?? this.#checker.typeToString(type);
    let name = base;
    if (this.#taken.has(name)) name = this.#checker.typeToString(type, undefined, TypeFormatFlags.NoTruncation);
    for (let n = 2; this.#taken.has(name); n++) name = `${base}#${n}`;
    this.#taken.add(name);
    this.#names.set(type.id, name);
    return name;
  }

  /** A type's declared name, unless it is anonymous or TypeScript's own (`Record`, `Partial`, ...). */
  #userName(type: Type): string | undefined {
    return declaredSymbol(this.#facts.type(type))?.name;
  }

  /** The global `Promise<T>` or `PromiseLike<T>`. */
  #isPromise(type: Type): boolean {
    const { symbol, global } = this.#facts.type(type);
    return !!symbol && (symbol.name === "Promise" || symbol.name === "PromiseLike") && global;
  }
}

/** The symbol a type is named by: its alias's, or its own, unless anonymous or TypeScript's own. */
function declaredSymbol({ aliasSymbol, symbol }: TypeFacts): Symbol | undefined {
  for (const candidate of [aliasSymbol, symbol]) {
    const name = candidate?.name;
    if (!candidate || !name || name === "__type" || name === "__object") continue;
    if (candidate.declarations.some((d) => LIB_FILE.test(d.path))) return undefined;
    return candidate;
  }
  return undefined;
}

/** How many types a batch of {@link Facts} fetches before it stops fetching ahead. */
const AHEAD = 5_000;

/** The names whose global declaration the walk treats as a built-in or a promise. */
const GLOBAL_NAMES = new Set([...Object.keys(BUILTINS), "Map", "ReadonlyMap", "Set", "ReadonlySet", "Promise",
  "PromiseLike"]);

/** What the walk asks of a type. An answer that does not apply to the type's kind is empty. */
interface TypeFacts {
  readonly symbol: Symbol | undefined;
  readonly aliasSymbol: Symbol | undefined;
  /**
   * Whether {@link symbol} is the global type of its name (lib, a script's, or merged in by `declare
   * global`), so a user type merely named `Date` or `Promise`, in a module or in a namespace that is
   * itself named `global`, is not taken for the built-in. Asked only of {@link GLOBAL_NAMES}.
   */
  global: boolean;
  /** capnweb's stub brand, typed as the stub's target. */
  readonly stubBrand: Symbol | undefined;
  /** capnweb's `RpcTarget` brand. */
  readonly targetBrand: Symbol | undefined;
  readonly isArray: boolean;
  readonly isTuple: boolean;
  readonly callSignatures: readonly Signature[];
  /** Whether it has an index signature, of any key type. */
  readonly indexed: boolean;
  readonly stringIndex: Type | undefined;
  readonly numberIndex: Type | undefined;
  readonly properties: readonly Symbol[];
  /** A generic type's arguments. */
  readonly typeArguments: readonly Type[];
  /** A union's or an intersection's members. */
  readonly types: readonly Type[];
  /** A union as written, before the aliases in it were spread out. */
  readonly origin: Type | undefined;
  /** A type parameter's base constraint. */
  readonly constraint: Type | undefined;
}

/**
 * The checker's answers to the walk, fetched ahead in batches. Every query is a round trip to the
 * compiler process, which on a busy machine waits for a free core twice, and the walk asks many
 * thousands, each depending on the last. So the first question about a type fetches everything the
 * walk may ask of it, and the same batch goes on, a round per step, to what the walk asks next: the
 * facts of the types it names (its arguments, members, constraint, index types and the target of its
 * stub brand), its signatures' parameters and results, and its named symbol's docs. A type the API
 * declares has its properties fetched too, so the batch from the entry covers the graph the walk
 * reaches; the members of TypeScript's lib, of installed packages and of the runtime are fetched only
 * when the walk asks, since it reaches few of them. Asking of a symbol fetches its group with it: a
 * type's properties, or a signature's parameters. The program does not change under the walk, so
 * neither does an answer.
 */
class Facts {
  readonly #api: API;
  readonly #project: Project;
  readonly #checker: Checker;
  readonly #isRuntime: (declaration: NodeHandle) => boolean;
  readonly #types = new Map<number, TypeFacts>();
  readonly #signatures = new Map<number, { parameters: readonly Symbol[]; returns: Type }>();
  readonly #symbolTypes = new Map<number, Type>();
  readonly #nonNullableTypes = new Map<number, Type>();
  readonly #docs = new Map<number, SymbolDocs>();
  /** An accessor's inherited docs, by the overridden member's id and the accessor's kind. */
  readonly #accessorDocs = new Map<string, SymbolDocs>();
  readonly #served = new Map<number, boolean>();
  /** The types whose facts led on to what the walk asks next of them. */
  readonly #descended = new Set<number>();
  /** The types whose facts the running batch is fetching that a step wants descended from too. */
  readonly #toDescend = new Set<number>();
  /** The symbols fetched with each symbol: the properties of a type, or the parameters of a signature. */
  readonly #groups = new Map<number, readonly Symbol[]>();
  /** What the running batch has started fetching, so that no two of its steps fetch it twice. */
  readonly #started = new Set<string>();
  /** How many types the running batch has fetched, which bounds what it fetches ahead. */
  #fetched = 0;

  constructor(api: API, project: Project, isRuntime: (declaration: NodeHandle) => boolean) {
    this.#api = api;
    this.#project = project;
    this.#checker = project.checker;
    this.#isRuntime = isRuntime;
  }

  type(type: Type): TypeFacts {
    return this.#types.get(type.id) ?? this.#fetch(this.#fetchType(type), () => this.#types.get(type.id));
  }

  signature(signature: Signature): { parameters: readonly Symbol[]; returns: Type } {
    return this.#signatures.get(signature.id)
      ?? this.#fetch(this.#fetchSignature(signature), () => this.#signatures.get(signature.id));
  }

  typeOf(symbol: Symbol): Type {
    return this.#symbolTypes.get(symbol.id)
      ?? this.#fetch(this.#fetchSymbols(this.#groupOf(symbol)), () => this.#symbolTypes.get(symbol.id));
  }

  /** An optional symbol's type without `undefined`. */
  nonNullableTypeOf(symbol: Symbol): Type {
    return this.#nonNullableTypes.get(symbol.id)
      ?? this.#fetch(this.#fetchSymbols(this.#groupOf(symbol)), () => this.#nonNullableTypes.get(symbol.id));
  }

  /** Whether a service serves `member`, one of its properties: whether the walk's `#members` keeps it. */
  served(member: Symbol): boolean {
    return this.#served.get(member.id)
      ?? this.#fetch(this.#fetchServed(this.#groupOf(member)), () => this.#served.get(member.id));
  }

  docs(symbol: Symbol | undefined): SymbolDocs | undefined {
    if (!symbol) return undefined;
    const fetch = this.#groups.has(symbol.id) ? this.#fetchSymbols(this.#groupOf(symbol)) : this.#fetchDocs([symbol]);
    return this.#docs.get(symbol.id) ?? this.#fetch(fetch, () => this.#docs.get(symbol.id));
  }

  #groupOf(symbol: Symbol): readonly Symbol[] {
    return this.#groups.get(symbol.id) ?? [symbol];
  }

  #fetch<T>(request: APIRequestGenerator<void>, read: () => T | undefined): T {
    try {
      this.#api.batch(request);
    } finally {
      this.#started.clear();
      this.#toDescend.clear();
      this.#fetched = 0;
    }
    const answer = read();
    if (answer === undefined) throw new Error("the compiler left a question unanswered");
    return answer;
  }

  /** True the first time the running batch asks for `key`. */
  #start(key: string): boolean {
    if (this.#started.has(key)) return false;
    this.#started.add(key);
    return true;
  }

  /**
   * Starts `requests` beside the running batch, each a generator of its own, so the batch's depth
   * is not the graph's: none waits for them, and the batch ends when they do. Once the batch has
   * fetched {@link AHEAD} types it starts no more: a generic type can instantiate new types without
   * end, which the walk stops at its depth limit, and a later question fetches from where it stands.
   */
  *#ahead(requests: readonly APIRequestGenerator<void>[]): APIRequestGenerator<void> {
    for (const request of requests) {
      if (this.#fetched >= AHEAD) return;
      yield* defer(request);
    }
  }

  /** The type's facts and, unless `descend` is false, ahead, what the walk asks next of it. */
  *#fetchType(type: Type, descend = true): APIRequestGenerator<void> {
    const known = this.#types.get(type.id);
    if (known) {
      if (descend) yield* this.#descend(type, known);
      return;
    }
    if (!this.#start(`type:${type.id}`)) {
      if (descend) this.#toDescend.add(type.id);
      return;
    }
    this.#fetched++;
    const checker = this.#checker;
    const F = TypeFlags;
    const flags = type.flags;
    const object = (flags & F.Object) !== 0;
    const structured = (flags & (F.Object | F.Intersection)) !== 0;
    const [
      symbol, aliasSymbol, stubBrand, callSignatures, targetBrand, isArray, isTuple, indexInfos, properties,
      stringIndex, numberIndex, typeArguments, types, origin, constraint,
    ] = yield* all(
      type.getSymbol.gen(),
      type.getAliasSymbol.gen(),
      checker.getPropertyOfType.gen(type, "__RPC_STUB_BRAND"),
      type.getCallSignatures.gen(),
      structured ? checker.getPropertyOfType.gen(type, "__RPC_TARGET_BRAND") : given(undefined),
      object ? checker.isArrayType.gen(type) : given(false),
      object ? checker.isTupleType.gen(type) : given(false),
      object ? checker.getIndexInfosOfType.gen(type) : given([]),
      flags & (F.Object | F.Intersection | F.Union) ? checker.getPropertiesOfType.gen(type) : given([]),
      structured ? checker.getIndexTypeOfType.gen(type, IndexKind.String) : given(undefined),
      structured ? checker.getIndexTypeOfType.gen(type, IndexKind.Number) : given(undefined),
      type.isTypeReference() ? checker.getTypeArguments.gen(type) : given([]),
      type.isUnionType() || type.isIntersectionType() ? type.getTypes.gen() : given([]),
      type.isUnionType() ? type.getOrigin.gen() : given(undefined),
      flags & F.TypeParameter ? checker.getBaseConstraintOfType.gen(type) : given(undefined),
    );
    const facts: TypeFacts = {
      symbol, aliasSymbol, global: false, stubBrand, targetBrand, isArray, isTuple, callSignatures,
      indexed: indexInfos.length > 0, stringIndex, numberIndex, properties, typeArguments, types, origin, constraint,
    };
    this.#types.set(type.id, facts);
    for (const property of properties) this.#groups.set(property.id, properties);
    if (descend || this.#toDescend.has(type.id)) yield* this.#descend(type, facts);
    if (symbol && GLOBAL_NAMES.has(symbol.name)) {
      facts.global = (yield* checker.resolveName.gen(symbol.name, SymbolFlags.Type))?.id === symbol.id;
    }
  }

  /**
   * Starts fetching, ahead, what the walk asks next of a type: the facts of the types it names, its
   * named symbol's docs and, for a type the API declares, its members' and its signatures'. A member
   * no service serves, such as a private method, has only its own facts fetched, so that what it
   * alone reaches does not take the batch's {@link AHEAD} budget.
   */
  *#descend(type: Type, facts: TypeFacts): APIRequestGenerator<void> {
    if (this.#descended.has(type.id)) return;
    this.#descended.add(type.id);
    const { properties, stubBrand, callSignatures, typeArguments, types, origin, constraint } = facts;
    const named = declaredSymbol(facts);
    // The API's own types, whose members and signatures the walk reads: fetched ahead only for
    // those, so the batch stays within the API's sources whatever its declarations reach.
    const owner = facts.aliasSymbol ?? facts.symbol;
    const own = !!owner && !GLOBAL_NAMES.has(owner.name) && owner.declarations.length > 0
      && !owner.declarations.some((d) => LIB_FILE.test(d.path) || INSTALLED.test(d.path) || this.#isRuntime(d));
    const structured = (type.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0;
    // The walk reads the type arguments of an array, a tuple, a promise and a built-in; any other
    // type's reach it through its members, as far as those hold them.
    const readsArguments = facts.isArray || facts.isTuple || (!!facts.symbol && GLOBAL_NAMES.has(facts.symbol.name));
    yield* this.#ahead([
      ...named ? [this.#fetchDocs([named])] : [],
      ...structured && own ? [this.#fetchSymbols(properties, true)] : [],
      ...stubBrand ? [this.#fetchSymbols([stubBrand])] : [],
      ...(own ? callSignatures : []).map((signature) => this.#fetchSignature(signature)),
      ...[...readsArguments ? typeArguments : [], ...types, origin, constraint, facts.stringIndex, facts.numberIndex]
        .filter((t) => t !== undefined).map((t) => this.#fetchType(t)),
    ]);
  }

  *#fetchSignature(signature: Signature): APIRequestGenerator<void> {
    if (this.#signatures.has(signature.id) || !this.#start(`signature:${signature.id}`)) return;
    const [parameters, returns] = yield* all(signature.getParameters.gen(), signature.getReturnType.gen());
    this.#signatures.set(signature.id, { parameters, returns });
    for (const parameter of parameters) this.#groups.set(parameter.id, parameters);
    yield* this.#ahead([this.#fetchSymbols(parameters), this.#fetchType(returns)]);
  }

  /**
   * The symbols' types (an optional one's without `undefined` too) and docs, and ahead, the types'
   * facts. Of a type's `members`, whether a service serves each too, and only a served one's type is
   * descended from.
   */
  *#fetchSymbols(symbols: readonly Symbol[], members = false): APIRequestGenerator<void> {
    const wanted = symbols.filter((symbol) => !this.#symbolTypes.has(symbol.id) && this.#start(`symbol:${symbol.id}`));
    if (!wanted.length) return;
    const [types] = yield* all(
      this.#checker.getTypeOfSymbol.gen(wanted),
      this.#fetchDocs(wanted),
      members ? this.#fetchServed(wanted) : given(undefined),
    );
    const optional = wanted.flatMap((symbol, i) => symbol.flags & SymbolFlags.Optional ? [i] : []);
    const nonNullable = yield* all(...optional.map((i) => this.#checker.getNonNullableType.gen(types[i]!)));
    wanted.forEach((symbol, i) => this.#symbolTypes.set(symbol.id, types[i]!));
    optional.forEach((i, j) => this.#nonNullableTypes.set(wanted[i]!.id, nonNullable[j]!));
    const descend = (i: number) => !members || this.#served.get(wanted[i]!.id) === true;
    yield* this.#ahead([
      ...types.map((type, i) => this.#fetchType(type, descend(i))),
      ...nonNullable.map((type, j) => this.#fetchType(type, descend(optional[j]!))),
    ]);
  }

  /**
   * Whether a service serves each of `members`: not capnweb's brands and machinery, nor what the
   * runtime declares, nor a class's instance fields, which capnweb does not serve (only the
   * prototype's members are reachable), nor its `private` or `protected` members.
   */
  *#fetchServed(members: readonly Symbol[]): APIRequestGenerator<void> {
    const wanted = members.filter((member) => !this.#served.has(member.id) && this.#start(`served:${member.id}`));
    const declarations = wanted.map((member) => member.valueDeclaration ?? member.declarations[0]);
    const unmarked = wanted.map((member, i) => {
      const name = member.name;
      if (name.startsWith("__@") || BRANDS.has(name) || name === "constructor" || name.startsWith("#")) return false;
      const declaration = declarations[i];
      return !declaration || (!this.#isRuntime(declaration) && declaration.kind !== SyntaxKind.PropertyDeclaration
        && declaration.kind !== SyntaxKind.Parameter);
    });
    // Only a class member's modifiers can make it private, and reading them takes its syntax.
    const marked = (i: number) => unmarked[i] && !!declarations[i] && CLASS_MEMBERS.has(declarations[i].kind);
    const syntax = yield* all(...wanted.map((_, i) => marked(i) ? declarations[i]!.resolve.gen(this.#project) : given(undefined)));
    wanted.forEach((member, i) => this.#served.set(member.id, unmarked[i]! && !(marked(i) && isPrivate(syntax[i]))));
  }

  *#fetchDocs(symbols: readonly Symbol[]): APIRequestGenerator<void> {
    const wanted = symbols.filter((symbol) => !this.#docs.has(symbol.id) && this.#start(`docs:${symbol.id}`));
    yield* all(...wanted.map((symbol) => this.#docsOf(symbol)));
  }

  /**
   * A symbol's docs, as tsc's language service gives them. A comment the API's own declarations carry
   * is read from their syntax, where it holds its links as written: the checker gives `{@link
   * Result.id | the id}` as `the id`.
   */
  *#docsOf(symbol: Symbol, path: ReadonlySet<number> = new Set()): APIRequestGenerator<PathDocs> {
    const known = this.#docs.get(symbol.id);
    if (known) return { docs: known, cut: NONE };
    const libraries = yield* all(...symbol.declarations.map((declaration) => this.#isLibrary(declaration)));
    const declarations = symbol.declarations.filter((d, i) => !libraries[i] && !this.#isRuntime(d));
    let found: PathDocs;
    if (declarations.length) {
      const nodes = yield* all(...declarations.map((declaration) => declaration.resolve.gen(this.#project)));
      const tags = nodes.flatMap((node) => node ? declarationTags(node) : []);
      found = yield* this.#inherit(symbol, nodes, { comment: commentOf(nodes), tags }, path);
    } else {
      const [comment, tags] = yield* all(symbol.getDocumentationComment.gen(this.#checker), symbol.getJsDocTags.gen(this.#checker));
      found = { docs: { comment, tags }, cut: NONE };
    }
    if (!found.cut.size) this.#docs.set(symbol.id, found.docs);
    return found;
  }

  /**
   * The docs an accessor of `kind` takes from `symbol`, the member it overrides: those of the
   * member's own accessors of that kind, the comment and the tags each where they have one, else
   * the member's.
   */
  *#accessorDocsOf(symbol: Symbol, kind: AccessorKind, path: ReadonlySet<number>): APIRequestGenerator<PathDocs> {
    const key = `${symbol.id}:${kind}`;
    const known = this.#accessorDocs.get(key);
    if (known) return { docs: known, cut: NONE };
    const libraries = yield* all(...symbol.declarations.map((declaration) => this.#isLibrary(declaration)));
    const own = (declaration: NodeHandle, i: number) => declaration.kind === kind && !libraries[i] && !this.#isRuntime(declaration);
    let found: PathDocs;
    const declarations = symbol.declarations.filter(own);
    if (declarations.length) {
      const nodes = yield* all(...declarations.map((declaration) => declaration.resolve.gen(this.#project)));
      const accessors = nodes.filter((node) => node !== undefined);
      const accessor = yield* this.#inherit(symbol, accessors, { comment: commentOf(accessors), tags: accessors.flatMap(declarationTags) }, path);
      const member = accessor.docs.comment && accessor.docs.tags.length ? accessor : yield* this.#docsOf(symbol, path);
      found = {
        docs: {
          comment: accessor.docs.comment || member.docs.comment,
          tags: accessor.docs.tags.length ? accessor.docs.tags : member.docs.tags,
        },
        cut: new Set([...accessor.cut, ...member.cut]),
      };
    } else {
      found = yield* this.#docsOf(symbol, path);
    }
    if (!found.cut.size) this.#accessorDocs.set(key, found.docs);
    return found;
  }

  /** Whether a declaration is in one of TypeScript's own libraries, whose docs the checker gives. */
  *#isLibrary(declaration: NodeHandle): APIRequestGenerator<boolean> {
    return (yield* this.#project.program.getSourceFileMetadataByPath.gen(declaration.path))?.isDefaultLibrary ?? false;
  }

  /**
   * `own`, the docs `symbol`'s `declarations` carry, with what they inherit. A member with no comment
   * of its own, or no tags, or one tagged `@inheritDoc`, takes its base type's member's before its
   * own, which the checker does only for a comment, and only through `extends`. A base member whose
   * docs are being read below on `path` (a class can implement an interface that extends it) has
   * none, and docs that leave it out hold only on this path: they name it in `cut`.
   */
  *#inherit(symbol: Symbol, declarations: readonly (Node | undefined)[], own: SymbolDocs, path: ReadonlySet<number>): APIRequestGenerator<PathDocs> {
    const inheritDoc = declarations.some((declaration) => declaration && hasInheritDoc(declaration));
    const inheritComment = !own.comment || inheritDoc;
    const inheritTags = own.tags.length === 0 || inheritDoc;
    if (!inheritComment && !inheritTags) return { docs: own, cut: NONE };
    let { comment, tags } = own;
    const below = new Set([...path, symbol.id]);
    const cut = new Set<number>();
    const docsOf = (base: Symbol, declaration: Node | undefined) => this.#baseDocs(base, declaration, below, cut);
    // As tsc's language service: per declaration, the first base member not taken already, and for
    // tags, the first an accessor overrides or declared once.
    const commentBases = new Set<number>();
    const tagBases = new Set<number>();
    for (const [i, bases] of (yield* this.#basesOf(symbol.name, declarations)).entries()) {
      const declaration = declarations[i];
      const commentBase = inheritComment ? bases.find((base) => !commentBases.has(base.id)) : undefined;
      if (commentBase) {
        commentBases.add(commentBase.id);
        const inherited = (yield* docsOf(commentBase, declaration)).comment;
        if (inherited) comment = comment ? `${inherited}\n${comment}` : inherited;
      }
      for (const base of inheritTags ? bases : []) {
        if (tagBases.has(base.id)) continue;
        tagBases.add(base.id);
        if (!(declaration && isAccessorKind(declaration.kind)) && base.declarations.length !== 1) continue;
        tags = [...(yield* docsOf(base, declaration)).tags, ...tags];
        break;
      }
    }
    // A member that is its own base leaves out only itself, on whatever path reaches it.
    cut.delete(symbol.id);
    return { docs: { comment, tags }, cut };
  }

  /**
   * The docs `declaration` takes from `base`, read on `below`: none if `base` is on it, which
   * `cut` then names, as it does what reading them left out.
   */
  *#baseDocs(base: Symbol, declaration: Node | undefined, below: ReadonlySet<number>, cut: Set<number>): APIRequestGenerator<SymbolDocs> {
    if (below.has(base.id)) {
      cut.add(base.id);
      return NO_DOCS;
    }
    const found = declaration && isAccessorKind(declaration.kind)
      ? yield* this.#accessorDocsOf(base, declaration.kind, below)
      : yield* this.#docsOf(base, below);
    for (const id of found.cut) cut.add(id);
    return found.docs;
  }

  /**
   * For each of a member's declarations, the members named `name` of the types its class or
   * interface extends or implements, in the order written: of their instances for an instance
   * member, of the constructors for a static one.
   */
  *#basesOf(name: string, declarations: readonly (Node | undefined)[]): APIRequestGenerator<Symbol[][]> {
    const nodes = declarations.map((declaration) => declaration ? baseTypeNodes(declaration) : []);
    const statics = nodes.flatMap((list, i) => list.map(() => isStatic(declarations[i]!)));
    const types = nodes.some((list) => list.length) ? yield* this.#checker.getTypeAtLocation.gen(nodes.flat()) : [];
    const symbols = yield* all(...types.map((type, i) => statics[i] ? type.getSymbol.gen() : given(undefined)));
    const holders = yield* all(...types.map((type, i) => {
      if (!statics[i]) return given(type);
      const symbol = symbols[i];
      return symbol ? this.#checker.getTypeOfSymbol.gen(symbol) : given(undefined);
    }));
    const members = yield* all(...holders.map((type) => type ? this.#checker.getPropertyOfType.gen(type, name) : given(undefined)));
    let next = 0;
    return nodes.map((list) => members.slice(next, next += list.length).filter((member) => member !== undefined));
  }
}

/**
 * The comment the declarations carry, each distinct one on its own line, its links (`{@link}`,
 * `{@linkcode}`, `{@linkplain}`) as written.
 */
function commentOf(declarations: readonly (Node | undefined)[]): string {
  const parts: string[] = [];
  for (const comment of declarations.flatMap((declaration) => declaration ? ownComments(declaration) : [])) {
    const text = renderComment(comment);
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.join("\n");
}

/**
 * The JSDoc blocks and tags tsc finds for a node (its `getJSDocCommentsAndTags`): the last block
 * before it or before what declares it, as far up as {@link nextJSDocLocation} climbs, and a
 * parameter's `@param` tags in its signature's. The compiler's own, in `typescript/ast`, climbs
 * less: not from a function to the assignment that holds it, nor from a namespace to the one its
 * dotted name continues, nor from an inline type to a variable statement that declares it after
 * another variable. Left out is what no declaration read here can reach: a type parameter's
 * `@template` tags, a bare `x.y;` statement's JSDoc, which declares nothing to the compiler, and a
 * function's in `x.y = x.y || function () {}`, which the compiler types as `any` or refuses.
 */
function jsDocCommentsAndTags(host: Node): (JSDoc | JSDocTag)[] {
  const result: (JSDoc | JSDocTag)[] = [];
  if (VARIABLE_LIKE.has(host.kind) && hasInitializer(host) && host.initializer?.jsDoc?.length) {
    result.push(...ownedJSDoc(host.initializer.jsDoc));
  }
  for (let node: Node | undefined = host; node?.parent; node = nextJSDocLocation(node)) {
    if (node.jsDoc?.length) result.push(...ownedJSDoc(node.jsDoc));
    if (isParameterDeclaration(node)) return [...result, ...parameterTags(node)];
  }
  return result;
}

/** The tags of {@link jsDocCommentsAndTags}, tsc's `getJSDocTags`. */
function jsDocTags(node: Node): JSDocTag[] {
  return jsDocCommentsAndTags(node).flatMap((doc) => isJSDoc(doc) ? [...doc.tags ?? []] : [doc]);
}

/** tsc's `isVariableLike`. */
const VARIABLE_LIKE: ReadonlySet<SyntaxKind> = new Set([
  SyntaxKind.BindingElement, SyntaxKind.EnumMember, SyntaxKind.Parameter, SyntaxKind.PropertyAssignment,
  SyntaxKind.PropertyDeclaration, SyntaxKind.PropertySignature, SyntaxKind.ShorthandPropertyAssignment,
  SyntaxKind.VariableDeclaration,
]);

/**
 * Of the JSDoc blocks before a node, the last, less a `@type` or `@satisfies` that a parenthesized
 * expression owns, and the `@overload` tags of the rest (tsc's `filterOwnedJSDocTags`, for a
 * declaration, which is never the parenthesized expression).
 */
function ownedJSDoc(blocks: readonly JSDoc[]): (JSDoc | JSDocTag)[] {
  const last = blocks.at(-1);
  return blocks.flatMap((block): (JSDoc | JSDocTag)[] => {
    if (block !== last) return block.tags?.filter(isJSDocOverloadTag) ?? [];
    const owned = block.tags?.filter((tag) =>
      !(isJSDocTypeTag(tag) || isJSDocSatisfiesTag(tag)) || !isParenthesizedExpression(block.parent));
    return !owned || owned.length === block.tags!.length ? [block] : owned;
  });
}

/** A parameter's `@param` tags in its signature's JSDoc: by name, or a binding pattern's by position. */
function parameterTags(param: ParameterDeclaration): JSDocTag[] {
  const tags = jsDocTags(param.parent).filter(isJSDocParameterTag);
  const { name } = param;
  if (isIdentifier(name)) return tags.filter((tag) => isIdentifier(tag.name) && tag.name.text === name.text);
  const i = isFunctionLike(param.parent) ? [...param.parent.parameters].indexOf(param) : -1;
  return i >= 0 && i < tags.length ? [tags[i]!] : [];
}

/** Where tsc reads a node's JSDoc next (its `getNextJSDocCommentLocation`), if anywhere. */
function nextJSDocLocation(node: Node): Node | undefined {
  const parent = node.parent!;
  if (isPropertyAssignment(parent) || isExportAssignment(parent) || isPropertyDeclaration(parent) || isReturnStatement(parent)
    || isModuleDeclaration(parent) && !!parent.body && isModuleDeclaration(parent.body) || isAssignment(node)) {
    return parent;
  }
  const grandparent = parent.parent;
  if (grandparent && (firstDeclaration(grandparent) === node || isAssignment(parent))) return grandparent;
  const above = grandparent?.parent;
  if (above && firstDeclaration(above)) return above;
  return undefined;
}

/** tsc's `isAssignmentExpression`. */
function isAssignment(node: Node): node is BinaryExpression {
  return isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind) && isLeftHandSideExpression(node.left);
}

/** tsc's `getSingleVariableOfVariableStatement`: a variable statement's first declaration. */
function firstDeclaration(node: Node): Node | undefined {
  return isVariableStatement(node) ? node.declarationList.declarations[0] : undefined;
}


/** A JSDoc comment's text, its links as written. */
function renderComment(comment: readonly JSDocComment[]): string {
  return comment.map((part) => isJSDocText(part) ? part.text : part.getText()).join("");
}

/**
 * A declaration's JSDoc comments, where {@link jsDocCommentsAndTags tsc finds them}. A block's `@inheritDoc` text follows its comment, as in tsc's language
 * service, and a block that {@link definesType defines a type} is the type's: a JavaScript type
 * alias, which the compiler makes of a `@typedef` or `@callback` tag, takes that tag's text, then
 * the block's.
 */
function ownComments(declaration: Node): JSDocComment[][] {
  const definedHere = declaration.kind === SyntaxKind.JSTypeAliasDeclaration;
  return jsDocCommentsAndTags(declaration).flatMap((doc) => {
    if (!isJSDoc(doc)) return [[...doc.comment ?? []]];
    if (!definedHere && definesType(doc.tags ?? [])) return [];
    const inheritDoc = doc.tags?.find((tag) => INHERIT_DOC.has(tag.tagName.text));
    const own = [...doc.comment, ...inheritDoc?.comment ?? []];
    if (!definedHere) return [own];
    // One block can define several types: this one's tag spans the alias.
    const tag = doc.tags?.find((tag) => tag.pos === declaration.pos && tag.end === declaration.end);
    return [[...tag?.comment ?? []], own];
  });
}

/**
 * Whether a declaration is tagged `@inheritDoc`, in any of its blocks: one that {@link definesType
 * defines a type} too, whose tags are not the declaration's, still asks for its base's docs.
 */
function hasInheritDoc(declaration: Node): boolean {
  return jsDocTags(declaration).some((tag) => INHERIT_DOC.has(tag.tagName.text));
}

/**
 * A declaration's tags, as tsc's language service renders them, where {@link jsDocCommentsAndTags
 * tsc finds them}.
 */
function declarationTags(declaration: Node): JSDocTagInfo[] {
  // The block that defines a JavaScript type alias holds the type's tags, but tsc gives it none.
  if (declaration.kind === SyntaxKind.JSTypeAliasDeclaration) return [];
  const tags = jsDocTags(declaration);
  return definesType(tags) ? [] : tags.flatMap(withNestedTags).map(tagInfo);
}

/**
 * A tag, then the `@param` or `@property` tags of the object type it gives, each followed by its
 * own (`@param {object} options` holds `@param options.key`), as tsc's language service lists them.
 */
function withNestedTags(tag: JSDocTag): JSDocTag[] {
  if (!(isJSDocParameterTag(tag) || isJSDocPropertyTag(tag)) || !tag.isNameFirst) return [tag];
  const type = tag.typeExpression && isJSDocTypeExpression(tag.typeExpression) ? tag.typeExpression.type : tag.typeExpression;
  if (!type || !isJSDocTypeLiteral(type)) return [tag];
  // The literal's `jsdocPropertyTags` reaches this process as its first tag alone: its children are all of them.
  const nested: JSDocTag[] = [];
  type.forEachChild((child) => {
    if (isJSDocParameterTag(child) || isJSDocPropertyTag(child)) nested.push(child);
  });
  return [tag, ...nested.flatMap(withNestedTags)];
}

/**
 * Whether JSDoc tags define a type (`@typedef`, `@callback`) and document no parameter or return,
 * so describe the type, not what they precede: tsc's language service takes no comment or tag of
 * theirs for it.
 */
function definesType(tags: readonly JSDocTag[]): boolean {
  return tags.some((tag) => isJSDocTypedefTag(tag) || isJSDocCallbackTag(tag))
    && !tags.some((tag) => isJSDocParameterTag(tag) || isJSDocReturnTag(tag));
}

/** A tag as the checker gives it: its name, and its text if any. */
function tagInfo(tag: JSDocTag): JSDocTagInfo {
  const text = tagText(tag);
  return text ? { name: tag.tagName.text, text } : { name: tag.tagName.text };
}

/**
 * A JSDoc tag's text as tsc's language service renders it: what the tag names or types (a `@param`'s
 * name, a `@throws`'s type, a `@see`'s reference), then its comment.
 */
function tagText(tag: JSDocTag): string {
  const comment = renderComment(tag.comment ?? []);
  const withNode = (node: Node | undefined) => {
    const text = node?.getText();
    return text && comment ? `${text} ${comment}` : text || comment;
  };
  if (isJSDocThrowsTag(tag) || isJSDocTypeTag(tag) || isJSDocSatisfiesTag(tag)) return withNode(tag.typeExpression);
  if (isJSDocImplementsTag(tag) || isJSDocAugmentsTag(tag)) return withNode(tag.className);
  if (isJSDocSeeTag(tag)) return withNode(tag.nameExpression);
  if (isJSDocParameterTag(tag) || isJSDocPropertyTag(tag) || isJSDocTypedefTag(tag) || isJSDocCallbackTag(tag)) {
    return withNode(tag.name);
  }
  if (isJSDocTemplateTag(tag)) {
    const constraint = tag.constraint?.getText() ?? "";
    const names = tag.typeParameters.map((parameter) => parameter.getText()).join(", ");
    return `${constraint}${constraint && names ? " " : ""}${names}${comment ? ` ${comment}` : ""}`;
  }
  return comment;
}

/** A getter's or a setter's kind. */
type AccessorKind = SyntaxKind.GetAccessor | SyntaxKind.SetAccessor;

/** Whether `kind` is an {@link AccessorKind}. */
function isAccessorKind(kind: SyntaxKind): kind is AccessorKind {
  return kind === SyntaxKind.GetAccessor || kind === SyntaxKind.SetAccessor;
}

/** Whether a class member is static. */
function isStatic(member: Node): boolean {
  return canHaveModifiers(member) && !!member.getModifiers()?.some((modifier) => modifier.kind === SyntaxKind.StaticKeyword);
}

/** The types a member's class or interface extends or implements, in order, as written. */
function baseTypeNodes(member: Node): Node[] {
  // A constructor's parameter declares a property of the constructor's class; a source file (a
  // module's namespace) is in nothing.
  const parent = member.parent as Node | undefined;
  const container = parent && isConstructorDeclaration(parent) ? parent.parent : parent;
  if (!container || (!isInterfaceDeclaration(container) && !isClassLikeDeclaration(container))) return [];
  return (container.heritageClauses ?? []).flatMap((clause) => [...clause.types]);
}

/** A step that asks nothing and answers `value`. */
// eslint-disable-next-line require-yield -- it answers without a round trip.
function* given<T>(value: T): Generator<never, T, unknown> {
  return value;
}

const NO_DOCS: SymbolDocs = { comment: "", tags: [] };

/** No member left out. */
const NONE: ReadonlySet<number> = new Set();

/** The tag asking for a base type's docs as well as a member's own. */
const INHERIT_DOC = new Set(["inheritDoc", "inheritdoc"]);

/** TypeScript's own declaration files. */
const LIB_FILE = /[\\/]lib\.[\w.-]+\.d\.ts$/;

/** A package's files, as a package manager installs them. */
const INSTALLED = /[\\/]node_modules[\\/]/;

/** The kinds of a class's members, the only declarations a `private` or `protected` can mark. */
const CLASS_MEMBERS = new Set([SyntaxKind.MethodDeclaration, SyntaxKind.GetAccessor, SyntaxKind.SetAccessor]);

type Side = "server" | "client";

const OTHER: Record<Side, Side> = { server: "client", client: "server" };

/**
 * Which side implements each service, by {@link SchemaService.direction}'s rule: every service and
 * named shape is walked once per side it is reached for, from the entry as the server's, so the
 * result is the same whatever order the graph was found in.
 */
function directions(entry: string, services: Map<string, WalkedService>, shapes: Map<string, ApiShape>):
  Map<string, SchemaService["direction"]> {
  const reached = new Map<string, Set<Side>>();
  const walked = new Set<string>();
  const queue: { of: "service" | "shape"; name: string; side: Side }[] = [
    { of: "service", name: entry, side: "server" },
  ];
  // `side` implements `shape`'s value: it supplies capabilities and results, the other side parameters.
  const visit = (shape: ApiShape, side: Side): void => {
    switch (shape.kind) {
      case "stub":
        if (shape.service !== undefined) queue.push({ of: "service", name: shape.service, side });
        return;
      case "ref":
        queue.push({ of: "shape", name: shape.name, side });
        return;
      case "function":
        for (const param of shape.params) visit(param.type, OTHER[side]);
        visit(shape.returns, side);
        return;
      case "array":
      case "set":
        visit(shape.element, side);
        return;
      case "map":
        visit(shape.key, side);
        visit(shape.value, side);
        return;
      case "tuple":
        for (const element of shape.elements) visit(element, side);
        if (shape.rest) visit(shape.rest, side);
        return;
      case "object":
        for (const property of Object.values(shape.properties)) visit(property, side);
        if (shape.index) visit(shape.index, side);
        return;
      case "union":
        for (const branch of shape.branches) visit(branch, side);
        return;
      // A readable stream's elements come from its implementer, a writable one's from its holder.
      case "readableStream":
      case "writableStream":
        if (shape.element) visit(shape.element, shape.kind === "readableStream" ? side : OTHER[side]);
        return;
      default:
        return;
    }
  };
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { of, name, side } = next;
    const key = JSON.stringify([of, name, side]);
    if (walked.has(key)) continue;
    walked.add(key);
    if (of === "shape") {
      visit(shapes.get(name)!, side);
      continue;
    }
    reached.set(name, (reached.get(name) ?? new Set<Side>()).add(side));
    const service = services.get(name)!;
    for (const method of service.methods) {
      for (const param of method.params) visit(param.type, OTHER[side]);
      visit(method.returns, side);
    }
    for (const property of service.properties) visit(property.type, side);
  }
  return new Map([...services.keys()].map((name) => {
    const sides = reached.get(name);
    if (!sides) throw new Error(`${name}: recorded but not reached from ${entry}`);
    return [name, sides.size === 2 ? "both" : [...sides][0]!];
  }));
}

const PRIMITIVE = TypeFlags.String | TypeFlags.Number | TypeFlags.Boolean | TypeFlags.BigInt
  | TypeFlags.StringLiteral | TypeFlags.NumberLiteral | TypeFlags.BooleanLiteral | TypeFlags.BigIntLiteral;

/**
 * A union's shape: nested unions flattened, duplicate branches dropped (`RpcStub<any>` resolves to
 * two identical stub branches), `true | false` as `boolean`, branches sorted.
 */
function union(shapes: ApiShape[]): ApiShape {
  const branches = new Map<string, ApiShape>();
  for (const shape of shapes.flatMap((s) => s.kind === "union" ? s.branches : [s])) {
    branches.set(JSON.stringify(shape), shape);
  }
  const t = JSON.stringify({ kind: "literal", value: true });
  const f = JSON.stringify({ kind: "literal", value: false });
  if (branches.has(t) && branches.has(f)) {
    branches.delete(t);
    branches.delete(f);
    branches.set(JSON.stringify({ kind: "boolean" }), { kind: "boolean" });
  }
  const sorted = [...branches].toSorted(([a], [b]) => compare(a, b)).map(([, shape]) => shape);
  return sorted.length === 1 ? sorted[0]! : { kind: "union", branches: sorted };
}

function withoutUndefined(shape: ApiShape): ApiShape {
  return shape.kind === "union" ? union(shape.branches.filter((branch) => branch.kind !== "undefined")) : shape;
}

function isPrivate(declaration: Node | undefined): boolean {
  return !!declaration && canHaveModifiers(declaration) && !!declaration.getModifiers()?.some((modifier) =>
    modifier.kind === SyntaxKind.PrivateKeyword || modifier.kind === SyntaxKind.ProtectedKeyword);
}
