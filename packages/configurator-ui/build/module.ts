import { basename, resolve } from "node:path";
import { typescriptApi } from "@gadgets/scripts/typescript-api";
import { formatDiagnosticsWithColorAndContext, JsxEmit, ModuleKind, ScriptTarget } from "typescript/sync";
import { CONFIGURATOR_MODULE_GLOBAL } from "../src/runtime/moduleGlobal.ts";
import { sourceTrailer } from "./sourceTrailer.ts";

/** One configurator module, ready to embed in its frame. */
export type ConfiguratorModule = {
  /** The script defining the module for the runtime, ending in its `sourceURL` comment. */
  script: string;
  /** The script's source map, built only for frontend error reporting. */
  sourceMap: string | null;
};

/** How to transpile a {@link ConfiguratorModule}. */
export type ConfiguratorModuleOptions = {
  /** The `.tsx` file's path, which diagnostics name; its base name names the module and its source map's source. */
  path: string;
  /** Where the module and its original source are named in stack traces. */
  sourceBase: string;
  /** Whether the deployment collects frontend errors, which adds a source map. */
  frontendReporting: boolean;
};

const blankCode = (text: string): string => text.replace(/[^\r\n]/g, " ");

/**
 * The transpiled module as a function body. Imports from `@gadgets/configurator-ui` are dropped,
 * since the runtime provides those names as globals, and the default export becomes the body's
 * `return`. Blanked rather than deleted, so every position the source map records stays put.
 */
const toFunctionBody = (outputText: string): string => outputText
  .replace(/^import\s+[^;]+from\s+["']@gadgets\/configurator-ui["'];\s*\n?/gm, blankCode)
  .replace(/^import\s+type\s+[^;]+;\s*\n?/gm, blankCode)
  .replace(/^export\s+{};\s*\n?/gm, blankCode)
  .replace(/^\/\/# sourceMappingURL=.*$/gm, blankCode)
  .replace(/export[\t ]+default[\t ]+/, match => "return".padEnd(match.length));

/**
 * Every non-ASCII UTF-16 unit as a `\u` escape, which reads the same in strings, cooked templates,
 * regular expressions, comments and identifiers -- but not in a template's raw text (`String.raw`,
 * a tag's `strings.raw`), and an identifier beyond the Basic Multilingual Plane no longer parses.
 * One such character would make V8 store the whole frame at two bytes per character (see
 * `runtime.ts`). Each escape shifts the rest of its line by five columns, so a mapped column after
 * it is off by that much; positions are otherwise kept.
 */
const asciiOnly = (code: string): string => code.replace(/[\u0080-\uffff]/g,
  char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

const MODULE_SCRIPT_PREFIX = `globalThis.${CONFIGURATOR_MODULE_GLOBAL} = function () {\n`;
/** Lines {@link MODULE_SCRIPT_PREFIX} puts before the module's first line. */
const MODULE_SCRIPT_LINE_OFFSET = 1;

/**
 * Compiles one configurator `.tsx` on its own, as the frame runs it: JSX through the runtime's
 * `h`, and nothing imported but the runtime's components and types. Throws on a syntax error or
 * on any import the frame could not resolve.
 */
export const transpileConfiguratorModule = (
  source: string,
  { path, sourceBase, frontendReporting }: ConfiguratorModuleOptions,
): ConfiguratorModule => {
  const fileName = basename(path);
  const api = typescriptApi();
  const output = api.transpileModule(source, {
    compilerOptions: {
      target: ScriptTarget.ES2022,
      module: ModuleKind.ESNext,
      jsx: JsxEmit.React,
      jsxFactory: "h",
      jsxFragmentFactory: "Fragment",
      removeComments: false,
      sourceMap: frontendReporting,
      inlineSources: frontendReporting,
    },
    // Absolute, since the compiler takes a bare name to be at the file system's root.
    fileName: resolve(path),
    reportDiagnostics: true,
  });
  if (output.diagnostics?.length) {
    throw new Error(formatDiagnosticsWithColorAndContext(output.diagnostics, api));
  }

  const body = asciiOnly(toFunctionBody(output.outputText));
  if (/^\s*import\s/m.test(body) || /^\s*export\s+.*\sfrom\s/m.test(body)) {
    throw new Error(
      `${fileName} generated unsupported import or re-export statements. ` +
      `Configurator UI modules must be self-contained after generation.`);
  }

  const moduleName = fileName.replace(/\.tsx$/, "");
  const sourceUrl = `${sourceBase}/${moduleName}.js`;
  const mapped = frontendReporting && output.sourceMapText !== undefined;
  const script = `${MODULE_SCRIPT_PREFIX}${body}\n};\n${sourceTrailer(sourceUrl, mapped)}`;
  if (!mapped) return { script, sourceMap: null };

  const sourceMap = JSON.parse(output.sourceMapText!);
  sourceMap.file = `${moduleName}.js`;
  sourceMap.sources = [`${sourceBase}/${fileName}`];
  sourceMap.mappings = ";".repeat(MODULE_SCRIPT_LINE_OFFSET) + sourceMap.mappings;
  return { script, sourceMap: JSON.stringify(sourceMap) };
};
