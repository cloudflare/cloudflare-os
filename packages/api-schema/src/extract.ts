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
// program and its checker from a child process: every query is a round trip, so the walk asks for
// a declaration's syntax only where its kind and file do not settle the question.

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  canHaveModifiers, isArrayLiteralExpression, isExternalModule, isIdentifier, isModuleDeclaration,
  isNewExpression, isNumericLiteral, isParameterDeclaration, isSourceFile, isVariableDeclaration, type Node,
  type NumericLiteral, SyntaxKind,
} from "typescript/ast";
import {
  type BooleanLiteralType, type Checker, type Diagnostic, ElementFlags, formatDiagnostics, IndexKind,
  type IntersectionType, type NodeHandle, type NumberLiteralType, type Program, type Project,
  type RawCompilerOptions, type Signature, type StringLiteralType, type Symbol, SymbolFlags,
  type TupleTypeReference, type Type, TypeFlags, TypeFormatFlags, type UnionType, API,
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
  const { compilerOptions, configFiles } = loadCompilerOptions(options);
  const api = compilerIn(options.tsconfig ? dirname(options.tsconfig) : process.cwd());
  using program = api.createProgram([options.entry], compilerOptions);
  const source = program.getSourceFile(options.entry);
  if (!source) throw new Error(`${options.entry}: not found`);
  // A type the checker cannot resolve becomes `any`, which would quietly turn capabilities, streams
  // and whole interfaces into untyped values: a missing dependency install looks like that.
  const diagnostics = preEmitDiagnostics(program);
  if (diagnostics.length) {
    throw new Error(`${options.entry} does not type-check, so its types cannot be read (are its dependencies installed?):\n` +
      formatSome(diagnostics));
  }
  const project = program.getProject();
  const { checker } = project;
  const moduleSymbol = checker.getSymbolOfSourceFile(options.entry);
  const exports = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : [];
  const entrySymbol = exports.find((symbol) => symbol.name === options.entryName);
  if (!entrySymbol) throw new Error(`${options.entry}: no exported ${options.entryName}`);

  const isRuntimeFile = options.isRuntimeFile ?? isInstalledRuntime;
  const fileNames = new Map(program.getSourceFileNames().map((name) => [program.getCanonicalFileName(name), name]));
  // A declaration's handle names its file by canonical path, which may have lost the name's case.
  const isRuntime = (declaration: NodeHandle) => isRuntimeFile(fileNames.get(declaration.path) ?? declaration.path);
  const extractor = new Extractor(checker, project, isRuntime);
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

const compilers = new Map<string, API>();

/**
 * The compiler (a tsgo child process, unref'd and killed when this process exits) whose programs
 * run in `directory`, one per directory for the life of the process: each start costs a process,
 * and later programs reuse the libraries it already parsed. A program reads some options from its
 * current directory (the `types` it names, the `@types` it includes when it names none), so one
 * built from a tsconfig's options runs in the config's directory, as tsc reads it.
 */
function compilerIn(directory: string): API {
  let api = compilers.get(directory);
  if (!api) compilers.set(directory, api = new API({ cwd: directory }));
  return api;
}

/** What `tsc --noEmit` reports of a program: its options, then every file's syntax and types. */
function preEmitDiagnostics(program: Program): readonly Diagnostic[] {
  return [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSemanticDiagnostics(),
  ];
}

/** The compiler options `options` asks for, and the config files they were read from (`extends` included). */
function loadCompilerOptions(options: ExtractOptions): { compilerOptions: RawCompilerOptions; configFiles: string[] } {
  if (!options.tsconfig) return { compilerOptions: { ...options.compilerOptions, noEmit: true }, configFiles: [] };
  const parsed = compilerIn(process.cwd()).parseConfigFile(options.tsconfig);
  if (parsed.errors.length) throw new Error(`${options.tsconfig}:\n${formatSome(parsed.errors)}`);
  return {
    compilerOptions: { ...parsed.options, ...options.compilerOptions, noEmit: true },
    configFiles: extendsChain(options.tsconfig),
  };
}

/**
 * `tsconfig` and every config it extends, transitively, in the order they are read. An `extends`
 * is resolved as tsc resolves it: a path from the config's directory, or a package's file.
 */
function extendsChain(tsconfig: string): string[] {
  const chain: string[] = [];
  const visit = (file: string): void => {
    if (chain.includes(file)) return;
    chain.push(file);
    const read = compilerIn(process.cwd()).readConfigFile(file);
    if (read.error) throw new Error(`${file}:\n${formatSome([read.error])}`);
    const extended = (read.config as { extends?: string | string[] } | undefined)?.extends;
    for (const specifier of typeof extended === "string" ? [extended] : extended ?? []) {
      visit(resolveExtends(file, specifier));
    }
  };
  visit(tsconfig);
  return chain;
}

function resolveExtends(from: string, specifier: string): string {
  if (specifier.startsWith(".") || isAbsolute(specifier)) {
    const path = resolve(dirname(from), specifier);
    return existsSync(path) || path.endsWith(".json") ? path : `${path}.json`;
  }
  const require = createRequire(from);
  for (const candidate of [specifier, `${specifier}.json`, `${specifier}/tsconfig.json`]) {
    try {
      return require.resolve(candidate);
    } catch {
      // The next form tsc tries.
    }
  }
  throw new Error(`${from}: cannot resolve the config it extends, ${specifier}`);
}

function formatSome(diagnostics: readonly Diagnostic[]): string {
  const shown = formatDiagnostics(diagnostics.slice(0, 10), compilerIn(process.cwd()));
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

/**
 * Normalized JSDoc: the comment, then (unless `withTags` is false) its tags as text, trimmed, with
 * `\n` newlines. A parameter's comment is its `@param` text.
 */
function docOf(checker: Checker, symbol: Symbol | undefined, withTags = true): string {
  if (!symbol) return "";
  const parts = [symbol.getDocumentationComment(checker)];
  for (const tag of withTags ? symbol.getJsDocTags(checker) : []) {
    const text = tag.text ?? "";
    parts.push(text ? `@${tag.name} ${text}` : `@${tag.name}`);
  }
  return normalizeDoc(parts.filter((part) => part.trim()).join("\n"));
}

/** The text of the symbol's first `@name` JSDoc tag, normalized (`""` when bare), or undefined. */
function tagOf(checker: Checker, symbol: Symbol | undefined, name: string): string | undefined {
  const tag = symbol?.getJsDocTags(checker).find((t) => t.name === name);
  return tag && normalizeDoc(tag.text ?? "");
}

/** The symbol's {@link Tags}, or undefined when it has none left once {@link EXCLUDED_TAGS} are. */
function tagsOf(checker: Checker, symbol: Symbol | undefined): Tags | undefined {
  const texts = new Map<string, string[]>();
  for (const tag of symbol?.getJsDocTags(checker) ?? []) {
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

  constructor(checker: Checker, project: Project, isRuntime: (declaration: NodeHandle) => boolean) {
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
    const symbol = type.getAliasSymbol() ?? type.getSymbol();
    const service: WalkedService = {
      doc: docOf(this.#checker, symbol),
      methods: [],
      properties: [],
      deprecated: tagOf(this.#checker, symbol, "deprecated"),
      tags: tagsOf(this.#checker, symbol),
    };
    this.services.set(name, service);
    for (const prop of this.#members(type)) {
      const signatures = this.#memberType(prop).getCallSignatures();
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
    return this.#checker.getPropertiesOfType(type).filter((prop) => {
      const name = prop.name;
      if (name.startsWith("__@") || BRANDS.has(name) || name === "constructor" || name.startsWith("#")) return false;
      const declaration = prop.valueDeclaration ?? prop.declarations[0];
      if (declaration && this.#isRuntime(declaration)) return false;
      if (declaration && (declaration.kind === SyntaxKind.PropertyDeclaration || declaration.kind === SyntaxKind.Parameter)) {
        return false;
      }
      return !(declaration && CLASS_MEMBERS.has(declaration.kind) && isPrivate(declaration.resolve(this.#project)));
    }).toSorted((a, b) => compare(a.name, b.name));
  }

  /** A member's type, `undefined` removed when it is optional (`x?: T` is `T | undefined`). */
  #memberType(prop: Symbol): Type {
    const type = this.#checker.getTypeOfSymbol(prop);
    return prop.flags & SymbolFlags.Optional ? this.#checker.getNonNullableType(type) : type;
  }

  #method(service: string, prop: Symbol, signatures: readonly Signature[]): SchemaMethod {
    const where = `${service}.${prop.name}`;
    if (signatures.length > 1) throw new Error(`${where}: overloaded; the schema records one signature per method`);
    const signature = signatures[0]!;
    const params = signature.getParameters().map((param): SchemaParam => {
      const { name, type: shape, optional } = this.#param(param, where);
      return { name, type: shape, optional, doc: docOf(this.#checker, param, false) };
    });
    const deprecated = tagOf(this.#checker, prop, "deprecated");
    const tags = tagsOf(this.#checker, prop);
    return {
      name: prop.name,
      doc: docOf(this.#checker, prop),
      params,
      returns: this.#shape(this.#awaited(signature.getReturnType()), 0),
      ...(deprecated === undefined ? {} : { deprecated }),
      ...(tagOf(this.#checker, prop, "mutates") === undefined ? {} : { mutates: true as const }),
      ...(tags ? { tags } : {}),
    };
  }

  /** A non-method member, which a stub reads by pipelining. */
  #property(prop: Symbol): SchemaProperty {
    const optional = (prop.flags & SymbolFlags.Optional) !== 0;
    const shape = this.#shape(this.#checker.getTypeOfSymbol(prop), 0);
    const deprecated = tagOf(this.#checker, prop, "deprecated");
    const tags = tagsOf(this.#checker, prop);
    return {
      name: prop.name,
      doc: docOf(this.#checker, prop),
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
    const shape = this.#shape(this.#checker.getTypeOfSymbol(param), 0);
    // `x?: T` is `T | undefined`; `optional` says so already.
    return { name: param.name, type: optional ? withoutUndefined(shape) : shape, optional };
  }

  /**
   * `Promise<T>` and `RpcPromise<T>` (nested too) as `T`: capnweb awaits results, and types a
   * declared `RpcPromise<T>` as it does `Promise<T>`. `#shape` applies it per union branch.
   */
  #awaited(type: Type, depth = 0): Type {
    if (depth > MAX_DEPTH) return type;
    if (this.#isPromise(type)) {
      const args = this.#typeArguments(type);
      if (args.length === 1) return this.#awaited(args[0]!, depth + 1);
    }
    // An `RpcPromise<T>` is a `Promise` intersected with a stub, whose brand is typed `T`.
    const brand = this.#checker.getPropertyOfType(type, "__RPC_STUB_BRAND");
    if (brand && type.flags & TypeFlags.Intersection
      && (type as IntersectionType).getTypes().some((t) => this.#isPromise(t))) {
      return this.#awaited(this.#checker.getTypeOfSymbol(brand), depth + 1);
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
    if (flags & F.TypeParameter) {
      const constraint = this.#checker.getBaseConstraintOfType(type);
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
      const origin = (type as UnionType).getOrigin();
      if (!this.#userName(type) && origin && origin.flags & F.Union) {
        return union((origin as UnionType).getTypes().map((t) => this.#shape(t, depth + 1)));
      }
      return this.#named(type, () => union((type as UnionType).getTypes().map((t) => this.#shape(t, depth + 1))));
    }
    if (flags & F.Intersection) {
      const primitive = (type as IntersectionType).getTypes().find((t) => t.flags & PRIMITIVE);
      if (primitive) return this.#shape(primitive, depth + 1);
      return this.#named(type, () => this.#object(type, depth));
    }
    if (this.#checker.isTupleType(type)) return this.#tuple(type as TupleTypeReference, depth);
    if (this.#checker.isArrayType(type)) {
      const [element] = this.#typeArguments(type);
      return { kind: "array", element: element ? this.#shape(element, depth + 1) : { kind: "any" } };
    }
    if (flags & F.Object) {
      const builtin = this.#builtin(type, depth);
      if (builtin) return builtin;
      if (type.getCallSignatures().length > 0 && this.#checker.getPropertiesOfType(type).length === 0) {
        return this.#function(type, depth);
      }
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
    const brand = this.#checker.getPropertyOfType(type, "__RPC_STUB_BRAND");
    if (brand) {
      const target = this.#checker.getTypeOfSymbol(brand);
      if (target.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter)
        || this.#isBareRpcBase(target)) {
        return { kind: "stub" };
      }
      if (target.getCallSignatures().length > 0 && this.#checker.getPropertiesOfType(target).length === 0) {
        return this.#function(target, depth);
      }
      return { kind: "stub", service: this.service(target) };
    }
    if (this.#checker.getPropertyOfType(type, "__RPC_TARGET_BRAND")) {
      return { kind: "stub", service: this.service(type) };
    }
    if (!(flags & TypeFlags.Object) || this.#checker.isArrayType(type) || this.#checker.isTupleType(type)) {
      return undefined;
    }
    if (this.#builtinName(type) || this.#checker.getIndexInfosOfType(type).length > 0) return undefined;
    const props = this.#checker.getPropertiesOfType(type);
    const methodOnly = props.length > 0
      && props.every((prop) => this.#checker.getTypeOfSymbol(prop).getCallSignatures().length > 0);
    return methodOnly ? { kind: "stub", service: this.service(type) } : undefined;
  }

  /** `RpcTarget` (or a Workers base class) itself, which promises no methods: an untyped stub. */
  #isBareRpcBase(type: Type): boolean {
    const symbol = type.getSymbol();
    return !!symbol && ["RpcTarget", "WorkerEntrypoint", "DurableObject"].includes(symbol.name)
      && symbol.declarations.every(this.#isRuntime);
  }

  #function(type: Type, depth: number): ApiShape {
    const signature = type.getCallSignatures()[0]!;
    return {
      kind: "function",
      params: signature.getParameters().map((param) => this.#param(param, this.#checker.typeToString(type))),
      returns: this.#shape(this.#awaited(signature.getReturnType()), depth + 1),
    };
  }

  #builtinName(type: Type): string | undefined {
    const symbol = type.getSymbol();
    const name = symbol?.name;
    if (!symbol || !name) return undefined;
    const builtin = name in BUILTINS || name === "Map" || name === "ReadonlyMap" || name === "Set" || name === "ReadonlySet";
    return builtin && this.#isGlobal(symbol) ? name : undefined;
  }

  #builtin(type: Type, depth: number): ApiShape | undefined {
    const name = this.#builtinName(type);
    if (!name) return undefined;
    const args = this.#typeArguments(type);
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
    const args = this.#checker.getTypeArguments(type);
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
    const properties: Record<string, ApiShape> = {};
    const props = this.#checker.getPropertiesOfType(type).filter((prop) => {
      const name = prop.name;
      return !name.startsWith("__@") && !BRANDS.has(name);
    }).toSorted((a, b) => compare(a.name, b.name));
    const docs: [string, ShapeDoc][] = [];
    for (const prop of props) {
      let shape = this.#shape(this.#checker.getTypeOfSymbol(prop), depth + 1);
      if (prop.flags & SymbolFlags.Optional) shape = union([shape, { kind: "undefined" }]);
      properties[prop.name] = shape;
      const doc = this.#shapeDoc(prop);
      if (Object.keys(doc).length) docs.push([prop.name, doc]);
    }
    const index = this.#checker.getIndexTypeOfType(type, IndexKind.String)
      ?? this.#checker.getIndexTypeOfType(type, IndexKind.Number);
    return {
      kind: "object",
      properties,
      ...(docs.length ? { propertyDocs: Object.fromEntries(docs) } : {}),
      ...(index ? { index: this.#shape(index, depth + 1) } : {}),
    };
  }

  /** A named shape's or an object property's JSDoc, each field omitted when absent. */
  #shapeDoc(symbol: Symbol | undefined): ShapeDoc {
    const doc = docOf(this.#checker, symbol);
    const deprecated = tagOf(this.#checker, symbol, "deprecated");
    const tags = tagsOf(this.#checker, symbol);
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
    this.shapes.set(name, { ...this.#shapeDoc(this.#declaredSymbol(type)), ...resolve() });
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

  /** A generic type's arguments; none for any other type, of which the checker cannot be asked. */
  #typeArguments(type: Type): readonly Type[] {
    return type.isTypeReference() ? this.#checker.getTypeArguments(type) : [];
  }

  /** A type's declared name, unless it is anonymous or TypeScript's own (`Record`, `Partial`, ...). */
  #userName(type: Type): string | undefined {
    return this.#declaredSymbol(type)?.name;
  }

  /** The symbol {@link #userName} names the type by: its alias's, or its own. */
  #declaredSymbol(type: Type): Symbol | undefined {
    for (const symbol of [type.getAliasSymbol(), type.getSymbol()]) {
      const name = symbol?.name;
      if (!symbol || !name || name === "__type" || name === "__object") continue;
      if (symbol.declarations.some((d) => LIB_FILE.test(d.path))) return undefined;
      return symbol;
    }
    return undefined;
  }

  /**
   * True for a global declaration of the symbol's name (lib, or `declare global`), so a user type
   * merely named `Date` or `Promise` is not taken for the built-in.
   */
  #isGlobal(symbol: Symbol): boolean {
    for (const handle of symbol.declarations) {
      const declaration = handle.resolve(this.#project);
      for (let node: Node | undefined = declaration?.parent; node; node = node.parent) {
        // `declare global { ... }` is the module declaration named by the identifier `global`.
        if (isModuleDeclaration(node)) return isIdentifier(node.name) && node.name.text === "global";
        if (isSourceFile(node)) return !isExternalModule(node);
      }
    }
    return false;
  }

  /** The global `Promise<T>` or `PromiseLike<T>`. */
  #isPromise(type: Type): boolean {
    const symbol = type.getSymbol();
    return !!symbol && (symbol.name === "Promise" || symbol.name === "PromiseLike") && this.#isGlobal(symbol);
  }
}

/** TypeScript's own declaration files. */
const LIB_FILE = /[\\/]lib\.[\w.-]+\.d\.ts$/;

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
