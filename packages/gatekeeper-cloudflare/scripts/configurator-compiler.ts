/**
 * Vendor-agnostic build-time configurator UI compiler generating deterministic,
 * ASCII-only `.tsx` picker modules from declarative `SliceConfiguratorSpec`
 * metadata (`@gadgets/configurator-ui` + `import type` only).
 */

import type {
  CompiledForgeCatalog,
  ConfiguratorFieldSpec,
  ConfiguratorPrefillNoticeSpec,
  ConfiguratorUiModuleSpec,
  ResourceUrlParamSpec,
} from "../src/metadata/overlay-policy.ts";

/** Generated `.tsx` configurator UI file artifact. */
export interface CompiledConfiguratorModule {
  readonly fileName: string;
  readonly source: string;
}

/** Options controlling `renderConfiguratorUiModule` and `compileConfiguratorUiModules`. */
export interface CompileConfiguratorUiOptions {
  /** Regeneration command printed in the generated `DO NOT EDIT` header. */
  readonly regenerateCommand?: string;
  /** Type-only import path for provider configurator RPC interfaces. */
  readonly typesImportPath?: string;
  /** Identifier emitted for incremental grant URL constant (defaults to `"INCREMENTAL_GRANT_PATTERN"`). */
  readonly grantConstantName?: string;
  /** Identifier emitted for incremental grant action callback (defaults to `"requestIncrementalGrant"`). */
  readonly grantHandlerName?: string;
}

function renderTemplateMatcher(
  template: string,
  paramMap: ReadonlyMap<string, ResourceUrlParamSpec>,
  fieldNames: ReadonlySet<string>,
  prefillNotice?: ConfiguratorPrefillNoticeSpec,
): string {
  const parts = template.split("/").filter(Boolean);
  const literalChecks: string[] = [];
  const extractions: string[] = [];
  const returnProps: string[] = [];

  parts.forEach((part, index) => {
    const match = /^(?:\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+))$/.exec(part);
    if (!match) {
      literalChecks.push(`segments[${index}] === ${JSON.stringify(part)}`);
      return;
    }
    const paramName = (match[1] ?? match[2])!;
    const paramSpec = paramMap.get(paramName);
    if (!paramSpec) {
      throw new Error(`Unknown urlParam "${paramName}" in template "${template}".`);
    }
    const varName = `param_${paramName}`;
    extractions.push(`const ${varName} = decodeURIComponent(segments[${index}]!);`);
    const regexLiteral = `/${paramSpec.pattern}/${paramSpec.flags ?? ""}`;
    extractions.push(`if (!${regexLiteral}.test(${varName})) return {};`);
    if (fieldNames.has(paramName)) {
      const valueExpr =
        paramSpec.normalize === "lowercase"
          ? `${varName}.toLowerCase()`
          : paramSpec.normalize === "trim"
            ? `${varName}.trim()`
            : varName;
      returnProps.push(`${paramName}: ${valueExpr}`);
      if (prefillNotice && prefillNotice.field === paramName) {
        returnProps.push(`${prefillNotice.stateField}: ${valueExpr}`);
      }
    }
  });

  const conditionParts = [`segments.length === ${parts.length}`, ...literalChecks];
  return [
    `if (${conditionParts.join(" && ")}) {`,
    ...extractions.map((line) => `        ${line}`),
    `        return { ${returnProps.join(", ")} };`,
    `      }`,
  ].join("\n");
}

function renderResourceUrlExpression(urlOrigin: string, urlTemplate: string): string {
  const interpolated = urlTemplate.replaceAll(
    /\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+)/g,
    (_m, braceName?: string, colonName?: string) =>
      `\${encodeURIComponent(values.${(braceName ?? colonName)!}!)}`,
  );
  return `\`${urlOrigin}${interpolated}\``;
}

function renderFieldJsx(
  field: ConfiguratorFieldSpec,
  noticeField: string | undefined,
  usesLoadNotice: boolean,
  prefillNotice: ConfiguratorPrefillNoticeSpec | undefined,
): string {
  if ((field.kind ?? "autocomplete") === "autocomplete") {
    let loadOptionsExpr: string;
    if (field.dependsOn && field.surfaceLoadErrorNotice && noticeField) {
      loadOptionsExpr = `async (query) => {
          if (!values.${field.dependsOn}) return [];
          const gen = ++loadGeneration;
          try {
            const options = await ui.${field.loadMethod}(values.${field.dependsOn}, query);
            if (gen === loadGeneration && (activeLoadNotice || values.${noticeField})) {
              activeLoadNotice = false;
              setValues({ ${noticeField}: null });
            }
            return options;
          } catch (err) {
            if (gen === loadGeneration) {
              activeLoadNotice = true;
              setValues({ ${noticeField}: err instanceof Error ? err.message : String(err) });
            }
            throw err;
          }
        }`;
    } else if (field.dependsOn) {
      loadOptionsExpr = `(query) => (values.${field.dependsOn} ? ui.${field.loadMethod}(values.${field.dependsOn}, query) : Promise.resolve([]))`;
    } else if (field.surfaceLoadErrorNotice && noticeField) {
      loadOptionsExpr = `async (query) => {
          const gen = ++loadGeneration;
          try {
            const options = await ui.${field.loadMethod}(query);
            if (gen === loadGeneration && (activeLoadNotice || values.${noticeField})) {
              activeLoadNotice = false;
              setValues({ ${noticeField}: null });
            }
            return options;
          } catch (err) {
            if (gen === loadGeneration) {
              activeLoadNotice = true;
              setValues({ ${noticeField}: err instanceof Error ? err.message : String(err) });
            }
            throw err;
          }
        }`;
    } else {
      loadOptionsExpr = `(query) => ui.${field.loadMethod}(query)`;
    }
    const clearsPrefill = prefillNotice?.field === field.name;
    const clearSetValues = [
      ...(field.clearOnParentChange ?? []).map((c) => `${c}: null`),
      ...(noticeField && !(field.clearOnParentChange ?? []).includes(noticeField)
        ? [`${noticeField}: null`]
        : []),
      ...(clearsPrefill ? [`${prefillNotice.stateField}: null`] : []),
    ];
    const invalidateLoad =
      usesLoadNotice && noticeField ? "loadGeneration++; activeLoadNotice = false; " : "";
    const onChangeExpr = field.clearOnParentChange?.length
      ? `(${field.name}) => {
          if (${field.name} !== values.${field.name}) {
            ${invalidateLoad}setValues({ ${field.name}, ${clearSetValues.join(", ")} });
            clearFields(${field.clearOnParentChange.map((c) => JSON.stringify(c)).join(", ")});
          }${clearsPrefill ? ` else if (values.${prefillNotice.stateField} !== null) {\n            setValues({ ${prefillNotice.stateField}: null });\n          }` : ""}
        }`
      : clearsPrefill
        ? `(${field.name}) => setValues({ ${field.name}, ${prefillNotice.stateField}: null })`
        : `(${field.name}) => setValues({ ${field.name} })`;

    const placeholderAttr =
      field.dependsOn && field.disabledPlaceholder
        ? `{values.${field.dependsOn} ? ${JSON.stringify(field.placeholder)} : ${JSON.stringify(field.disabledPlaceholder)}}`
        : JSON.stringify(field.placeholder);

    const disabledLine = field.dependsOn ? `\n        disabled={!values.${field.dependsOn}}` : "";

    return `      <Field label=${JSON.stringify(field.label)} description=${JSON.stringify(field.description)}>
        <Autocomplete
          name=${JSON.stringify(field.name)}
          value={values.${field.name}}
          placeholder=${placeholderAttr}${disabledLine}
          loadOptions={${loadOptionsExpr}}
          onChange={${onChangeExpr}}
        />
      </Field>`;
  }

  return `      <Field label=${JSON.stringify(field.label)} description=${JSON.stringify(field.description)}>
        <input
          type="text"
          name=${JSON.stringify(field.name)}
          value={values.${field.name} ?? ""}
          placeholder=${JSON.stringify(field.placeholder)}
          onChange={(e) => setValues({ ${field.name}: e.currentTarget.value${prefillNotice?.field === field.name ? `, ${prefillNotice.stateField}: null` : ""} })}
        />
      </Field>`;
}

/**
 * Renders a single declarative `ConfiguratorUiModuleSpec` into a strict
 * ASCII-only `.tsx` module targeting `@gadgets/configurator-ui`.
 */
export function renderConfiguratorUiModule(
  spec: ConfiguratorUiModuleSpec,
  sliceId: string,
  grantTiming?: { readonly pollMs: number; readonly waitMs: number },
  options?: CompileConfiguratorUiOptions,
): string {
  const paramMap = new Map(spec.urlParams.map((p) => [p.name, p]));
  const fieldNames = new Set(spec.fields.map((f) => f.name));
  const templates = [spec.urlTemplate, ...(spec.acceptedPrefillTemplates ?? [])];
  const usesNotice = Boolean(spec.noticeField || spec.incrementalGrant || spec.prefillNotice);
  const usesLoadNotice = Boolean(
    spec.noticeField && spec.fields.some((f) => f.surfaceLoadErrorNotice),
  );
  const uiImports = ["Autocomplete", "Field", "h", ...(usesNotice ? ["Notice"] : []), "Section", "type ConfiguratorUISpec"];
  const regenerateCmd = options?.regenerateCommand ?? "pnpm run compile:metadata";
  const typesImportPath = options?.typesImportPath ?? "./configurator-types";
  const grantConstantName =
    spec.incrementalGrant?.constantName ?? options?.grantConstantName ?? "INCREMENTAL_GRANT_PATTERN";
  const grantHandlerName =
    spec.incrementalGrant?.handlerName ?? options?.grantHandlerName ?? "requestIncrementalGrant";

  const lines: string[] = [
    `// GENERATED BY \`${regenerateCmd}\` - DO NOT EDIT BY HAND.`,
    `// Source slice: ${sliceId}`,
    `import { ${uiImports.join(", ")} } from "@gadgets/configurator-ui";`,
    `import type { ${spec.rpcTypeName}, ${spec.valuesTypeName} } from ${JSON.stringify(typesImportPath)};`,
    "",
  ];

  if (spec.incrementalGrant) {
    const grant = spec.incrementalGrant;
    const pollMs = grantTiming?.pollMs ?? 1500;
    const waitMs = grantTiming?.waitMs ?? 180000;
    lines.push(
      `const ${grantConstantName} = ${JSON.stringify(grant.grantPattern)};`,
      `const ACCESS_POLL_MS = ${pollMs};`,
      `const ACCESS_WAIT_MS = ${waitMs};`,
      "",
      "let checkingAdminAccess = false;",
      "let openingGrant = false;",
      "let pollGeneration = 0;",
      "",
      "function sleep(ms: number): Promise<void> {",
      "  const { promise, resolve } = Promise.withResolvers<void>();",
      "  setTimeout(resolve, ms);",
      "  return promise;",
      "}",
      "",
    );
  }
  if (usesLoadNotice) {
    lines.push("let loadGeneration = 0;");
    lines.push("let activeLoadNotice = false;");
    lines.push("");
  }

  const initialEntries: string[] = spec.fields.map((f) =>
    (f.kind ?? "autocomplete") === "autocomplete" ? `${f.name}: null` : `${f.name}: ""`,
  );
  if (spec.prefillNotice) {
    initialEntries.push(`${spec.prefillNotice.stateField}: null`);
  }
  if (spec.noticeField) {
    initialEntries.push(`${spec.noticeField}: null`);
  }
  if (spec.incrementalGrant) {
    initialEntries.push(
      `${spec.incrementalGrant.statusField}: "checking"`,
      `${spec.incrementalGrant.errorField}: null`,
    );
  }

  const readyChecks = spec.fields.map((f) => {
    const paramSpec = paramMap.get(f.name);
    if ((f.kind ?? "autocomplete") === "autocomplete") {
      return `values.${f.name}`;
    }
    const useCreatable = paramSpec?.creatablePattern !== undefined;
    const regexStr = useCreatable ? paramSpec!.creatablePattern! : (paramSpec?.pattern ?? ".+");
    const flagsStr = useCreatable ? (paramSpec!.creatableFlags ?? "") : (paramSpec?.flags ?? "");
    return `/${regexStr}/${flagsStr}.test(values.${f.name}.trim())`;
  });
  if (spec.incrementalGrant?.blocking) {
    readyChecks.push(`values.${spec.incrementalGrant.statusField} === "granted"`);
  }
  const isReadyExpr =
    readyChecks.length === 1 && readyChecks[0]!.includes("===")
      ? `Boolean(${readyChecks[0]})`
      : readyChecks.some((c) => c.includes("==="))
        ? `Boolean(${readyChecks.slice(0, -1).join(" && ")}) && ${readyChecks[readyChecks.length - 1]}`
        : `Boolean(${readyChecks.join(" && ")})`;

  const matchers = templates.map((tpl) =>
    renderTemplateMatcher(tpl, paramMap, fieldNames, spec.prefillNotice),
  );
  const resourceUrlExpr = renderResourceUrlExpression(spec.urlOrigin, spec.urlTemplate);

  lines.push(
    "export default {",
    `  initial: { ${initialEntries.join(", ")} },`,
    "",
    "  isReady({ values }) {",
    `    return ${isReadyExpr};`,
    `  },`,
    "",
    "  initialValuesFromResourceUrl({ resourceUrl }) {",
    "    try {",
    "      const url = new URL(resourceUrl);",
    `      if (url.origin !== ${JSON.stringify(spec.urlOrigin)}) return {};`,
    '      const segments = url.pathname.split("/").filter(Boolean);',
    ...matchers.map((m) => `      ${m}`),
    "      return {};",
    "    } catch {",
    "      return {};",
    "    }",
    "  },",
    "",
    "  resourceUrl({ values }) {",
    `    return ${resourceUrlExpr};`,
    "  },",
    "",
  );

  const usesClearFields = spec.fields.some((f) => (f.clearOnParentChange?.length ?? 0) > 0);
  const renderArgs = spec.incrementalGrant
    ? usesClearFields
      ? "{ values, setValues, clearFields, ensureResources, ui }"
      : "{ values, setValues, ensureResources, ui }"
    : usesClearFields
      ? "{ values, setValues, clearFields, ui }"
      : "{ values, setValues, ui }";
  lines.push(`  render(${renderArgs}) {`);

  if (spec.incrementalGrant) {
    const grant = spec.incrementalGrant;
    lines.push(
      `    const status = values.${grant.statusField} ?? "checking";`,
      `    if (status === "checking" && !checkingAdminAccess) {`,
      `      if (typeof ui.${grant.checkMethod} === "function") {`,
      "        checkingAdminAccess = true;",
      "        const checkGen = pollGeneration;",
      `        void ui`,
      `          .${grant.checkMethod}()`,
      "          .then((granted) => {",
      "            checkingAdminAccess = false;",
      "            if (checkGen !== pollGeneration || openingGrant) return;",
      `            setValues({ ${grant.statusField}: granted ? "granted" : "missing" });`,
      "          })",
          "          .catch((err) => {",
          "            checkingAdminAccess = false;",
          "            if (checkGen !== pollGeneration || openingGrant) return;",
          "            setValues({",
          `              ${grant.statusField}: "error",`,
          `              ${grant.errorField}: err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.",`,
          "            });",
          "          });",
          "      }",
          "    }",
          "",
          `    const retryCheck_${grantHandlerName} = (): void => {`,
          "      if (checkingAdminAccess || openingGrant) return;",
          `      setValues({ ${grant.statusField}: "checking", ${grant.errorField}: null });`,
          "    };",
          "",
          `    const ${grantHandlerName} = async (): Promise<void> => {`,
          `      if (openingGrant || typeof ui.${grant.checkMethod} !== "function") return;`,
          "      const gen = ++pollGeneration;",
          "      openingGrant = true;",
          `      setValues({ ${grant.statusField}: "waiting", ${grant.errorField}: null });`,
          "      try {",
          `        await ensureResources([${grantConstantName}]);`,
          "      } catch (err) {",
          "        if (gen !== pollGeneration) return;",
          "        setValues({",
          `          ${grant.statusField}: "missing",`,
          `          ${grant.errorField}: err instanceof Error && err.message ? err.message : ${JSON.stringify(grant.deniedFallbackMessage)},`,
          "        });",
          "        return;",
          "      } finally {",
          "        openingGrant = false;",
          "      }",
          "      if (gen !== pollGeneration) return;",
          "      let lastCheckError: string | null = null;",
          "      const checkGrant = async (): Promise<boolean> => {",
          "        try {",
          `          const granted = await ui.${grant.checkMethod}();`,
          "          if (!granted) lastCheckError = null;",
          "          return granted;",
          "        } catch (err) {",
          '          lastCheckError = err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.";',
          "          return false;",
          "        }",
          "      };",
          "      if (await checkGrant()) {",
          `        if (gen === pollGeneration) {${usesLoadNotice ? " activeLoadNotice = false;" : ""} setValues({ ${grant.statusField}: "granted", ${grant.errorField}: null${spec.noticeField ? `, ${spec.noticeField}: null` : ""} }); }`,
          "        return;",
          "      }",
          "      const deadline = Date.now() + ACCESS_WAIT_MS;",
          "      while (Date.now() < deadline) {",
          "        await sleep(ACCESS_POLL_MS);",
          "        if (gen !== pollGeneration) return;",
          "        if (await checkGrant()) {",
          `          if (gen === pollGeneration) {${usesLoadNotice ? " activeLoadNotice = false;" : ""} setValues({ ${grant.statusField}: "granted", ${grant.errorField}: null${spec.noticeField ? `, ${spec.noticeField}: null` : ""} }); }`,
          "          return;",
          "        }",
          "      }",
          "      if (gen === pollGeneration) {",
          "        setValues({",
          `          ${grant.statusField}: lastCheckError ? "error" : "missing",`,
          `          ${grant.errorField}: lastCheckError ?? ${JSON.stringify(grant.timeoutMessage)},`,
          "        });",
          "      }",
          "    };",
      "",
    );
  }

  lines.push("    return (", "      <Section>");

  for (const field of spec.fields) {
    lines.push(renderFieldJsx(field, spec.noticeField, usesLoadNotice, spec.prefillNotice));
  }

  if (spec.prefillNotice) {
    lines.push(
      `        {values.${spec.prefillNotice.stateField} !== null && values.${spec.prefillNotice.field} === values.${spec.prefillNotice.stateField} && (`,
      '          <Notice tone="info">',
      `            {${JSON.stringify(spec.prefillNotice.message)}}`,
      "          </Notice>",
      "        )}",
    );
  }

  if (spec.noticeField) {
    lines.push(
      `        {values.${spec.noticeField} ? <Notice tone="error">{values.${spec.noticeField}}</Notice> : null}`,
    );
  }

  if (spec.incrementalGrant) {
    const grant = spec.incrementalGrant;
    lines.push(
      `        {status === "missing" && (`,
      `          <Notice`,
      `            tone={values.${grant.errorField} ? "error" : "info"}`,
      "            action={{",
      `              label: values.${grant.errorField} ? ${JSON.stringify(grant.retryLabel)} : ${JSON.stringify(grant.missingLabel)},`,
      `              onClick: () => void ${grantHandlerName}(),`,
      "            }}",
      "          >",
      `            {values.${grant.errorField} ?? ${JSON.stringify(grant.missingMessage)}}`,
      "          </Notice>",
      "        )}",
      `        {status === "error" && (`,
      '          <Notice',
      '            tone="error"',
      "            action={{",
      `              label: ${JSON.stringify(grant.retryLabel)},`,
      `              onClick: () => retryCheck_${grantHandlerName}(),`,
      "            }}",
      "          >",
      `            {values.${grant.errorField} ?? "Could not verify permission status. Try again."}`,
      "          </Notice>",
      "        )}",
      `        {status === "waiting" && (`,
      '          <Notice',
      '            tone="info"',
      "            action={{",
      `              label: ${JSON.stringify(grant.retryLabel)},`,
      `              onClick: () => void ${grantHandlerName}(),`,
      "            }}",
      "          >",
      `            {${JSON.stringify(grant.waitingMessage)}}`,
      "          </Notice>",
      "        )}",
    );
  }

  lines.push(
    "      </Section>",
    "    );",
    "  },",
    `} satisfies ConfiguratorUISpec<${spec.rpcTypeName}, ${spec.valuesTypeName}>;`,
    "",
  );

  const source = lines.join("\n");
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code > 0x7f) {
      throw new Error(
        `Generated configurator UI ${spec.fileName} contains non-ASCII code point U+${code.toString(16)} at offset ${i}.`,
      );
    }
  }
  return source;
}

/**
 * Compiles all declarative `bindUi` and `createUi` configurator specifications
 * across a `CompiledForgeCatalog` into deterministic `.tsx` source modules.
 */
export function compileConfiguratorUiModules(
  catalog: CompiledForgeCatalog,
  options?: CompileConfiguratorUiOptions,
): CompiledConfiguratorModule[] {
  const modules: CompiledConfiguratorModule[] = [];
  for (const [sliceId, sliceSpec] of Object.entries(catalog.slices)) {
    if (!sliceSpec.configurator) continue;
    const grantTiming = sliceSpec.lifecycle?.incrementalGrant
      ? {
          pollMs: sliceSpec.lifecycle.incrementalGrant.pollMs,
          waitMs: sliceSpec.lifecycle.incrementalGrant.waitMs,
        }
      : undefined;
    modules.push({
      fileName: sliceSpec.configurator.bindUi.fileName,
      source: renderConfiguratorUiModule(
        sliceSpec.configurator.bindUi,
        sliceId,
        grantTiming,
        options,
      ),
    });
    if (sliceSpec.configurator.createUi) {
      modules.push({
        fileName: sliceSpec.configurator.createUi.fileName,
        source: renderConfiguratorUiModule(
          sliceSpec.configurator.createUi,
          sliceId,
          grantTiming,
          options,
        ),
      });
    }
  }
  return modules;
}
