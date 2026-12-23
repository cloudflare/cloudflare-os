/**
 * Compiles typed `OpenApiSchemaTransform[]` declarations against an upstream
 * OpenAPI 3.x document into a deterministic OpenAPI Overlay 1.0.0 document
 * suitable for `gatekeeper-openapi-schema --overlay`.
 */

import type { OpenApiSchemaTransform } from "../src/policy.ts";
import { applyOverlayAction, resolveSingularJsonPath } from "./jsonpath.ts";
import {
  defineOwnJsonProperty,
  isPlainRecord,
  resolveOpenApiJsonPointerValue,
  type RawOpenApiDocument,
} from "./openapi-prep.ts";
import {
  cloneJsonRecord,
  formatJsonPathMember,
  normalizeSchemaRef,
  resolveOperationParameterRemovalIndex,
  rewriteUnionDiscriminator,
  stripReadOnlyFromSchemaNode,
} from "./schema-node-helpers.ts";

/** OpenAPI Overlay 1.0.0 action emitted by `compileSchemaTransformsToOverlay`. */
export interface CompiledOpenApiOverlayAction {
  readonly target: string;
  readonly description: string;
  readonly update?: Record<string, unknown>;
  readonly remove?: true;
}

/** Standard OpenAPI Overlay 1.0.0 document emitted by `compileSchemaTransformsToOverlay`. */
export interface CompiledOpenApiOverlayDocument {
  readonly overlay: "1.0.0";
  readonly info: {
    readonly title: string;
    readonly version: string;
  };
  readonly actions: readonly CompiledOpenApiOverlayAction[];
}

export interface CompileSchemaTransformsOptions {
  readonly title?: string;
  readonly version?: string;
}

function getWorkingSchemas(doc: Record<string, unknown>): Record<string, unknown> | undefined {
  const components = isPlainRecord(doc["components"]) ? doc["components"] : undefined;
  return components && isPlainRecord(components["schemas"]) ? components["schemas"] : undefined;
}

function omitTopLevelFields(
  kind: string,
  sourceSchema: string,
  cloned: Record<string, unknown>,
  omitFields: readonly string[],
): void {
  const omitSet = new Set(omitFields);
  if (omitSet.size === 0) return;
  if (!isPlainRecord(cloned["properties"])) {
    throw new Error(`${kind} on "${sourceSchema}" has no top-level properties object.`);
  }
  const props = cloned["properties"];
  for (const field of omitSet) {
    if (!Object.hasOwn(props, field)) {
      throw new Error(`${kind} on "${sourceSchema}" cannot omit missing property "${field}".`);
    }
    delete props[field];
  }
  if (Array.isArray(cloned["required"])) {
    const remaining = cloned["required"].filter((r): r is string => typeof r === "string" && !omitSet.has(r));
    if (remaining.length > 0) cloned["required"] = remaining;
    else delete cloned["required"];
  }
}

/**
 * Compiles typed, pure-data `OpenApiSchemaTransform[]` declarations against an
 * upstream OpenAPI 3.x document into a deterministic OpenAPI Overlay 1.0.0
 * document suitable for `gatekeeper-openapi-schema --overlay`.
 */
export function compileSchemaTransformsToOverlay(
  openApiDoc: RawOpenApiDocument,
  transforms: readonly OpenApiSchemaTransform[],
  options?: CompileSchemaTransformsOptions,
): CompiledOpenApiOverlayDocument {
  if (openApiDoc["components"] !== undefined && !isPlainRecord(openApiDoc["components"])) {
    throw new Error("OpenAPI document has non-object components; cannot compile schema transforms.");
  }
  const initComponents = isPlainRecord(openApiDoc["components"]) ? openApiDoc["components"] : undefined;
  if (initComponents && initComponents["schemas"] !== undefined && !isPlainRecord(initComponents["schemas"])) {
    throw new Error("OpenAPI document has non-object components.schemas; cannot compile schema transforms.");
  }

  const actions: CompiledOpenApiOverlayAction[] = [];
  const workingDoc = cloneJsonRecord(openApiDoc as unknown as Record<string, unknown>);

  const pushAction = (action: CompiledOpenApiOverlayAction, requireMatch = false, context = "patchSchema"): void => {
    actions.push(action);
    const result = applyOverlayAction(workingDoc, action);
    if (requireMatch) {
      if (result.matchedCount === 0) {
        throw new Error(`${context} target "${action.target}" matched no nodes in the OpenAPI document.`);
      }
      if (result.modifiedCount === 0) {
        throw new Error(`${context} target "${action.target}" did not modify any node in the OpenAPI document.`);
      }
    }
  };

  const ensureSchemasContainer = (): void => {
    if (!isPlainRecord(workingDoc["components"])) {
      pushAction({
        target: "$",
        description: "Initialize missing components.schemas container before defining schemas",
        update: { components: { schemas: {} } },
      });
    } else if (!isPlainRecord(workingDoc["components"]["schemas"])) {
      pushAction({
        target: "$.components",
        description: "Initialize missing components.schemas container before defining schemas",
        update: { schemas: {} },
      });
    }
  };

  const assertUnusedTarget = (kind: string, targetName: string): void => {
    const schemas = getWorkingSchemas(workingDoc);
    if (schemas && Object.hasOwn(schemas, targetName)) {
      throw new Error(
        `OpenAPI schema transform "${kind}" cannot define "${targetName}" because it already exists in components.schemas.`,
      );
    }
  };

  const lookupSourceSchema = (kind: string, sourceSchema: string): Record<string, unknown> => {
    const schemas = getWorkingSchemas(workingDoc);
    const found = schemas && Object.hasOwn(schemas, sourceSchema) ? schemas[sourceSchema] : undefined;
    if (!isPlainRecord(found)) {
      throw new Error(`${kind} references unknown or non-object sourceSchema "${sourceSchema}".`);
    }
    return cloneJsonRecord(found);
  };

  for (const transform of transforms) {
    const description = transform.description.trim();
    if (description.length === 0) {
      throw new Error(`OpenAPI schema transform "${transform.kind}" must declare a non-empty description.`);
    }

    switch (transform.kind) {
      case "defineSchema": {
        assertUnusedTarget("defineSchema", transform.name);
        const cloned = cloneJsonRecord(transform.schema as Record<string, unknown>);
        ensureSchemasContainer();
        pushAction({ target: "$.components.schemas", description, update: { [transform.name]: cloned } });
        break;
      }

      case "patchSchema": {
        if (transform.remove) {
          pushAction({ target: transform.target, description, remove: true }, true);
        } else {
          if (!transform.update) {
            throw new Error(`patchSchema transform for "${transform.target}" must declare update or remove: true.`);
          }
          pushAction(
            { target: transform.target, description, update: cloneJsonRecord(transform.update as Record<string, unknown>) },
            true,
          );
        }
        break;
      }

      case "omitSchemaFields": {
        assertUnusedTarget("omitSchemaFields", transform.targetSchema);
        const cloned = lookupSourceSchema("omitSchemaFields", transform.sourceSchema);
        omitTopLevelFields("omitSchemaFields", transform.sourceSchema, cloned, transform.omitFields);
        if (transform.schemaDescription !== undefined) cloned["description"] = transform.schemaDescription;
        ensureSchemasContainer();
        pushAction({ target: "$.components.schemas", description, update: { [transform.targetSchema]: cloned } });
        break;
      }

      case "rewriteDiscriminatedUnion": {
        assertUnusedTarget("rewriteDiscriminatedUnion", transform.targetSchema);
        if (transform.arrayWrapper !== undefined) {
          if (transform.arrayWrapper === transform.targetSchema) {
            throw new Error(`rewriteDiscriminatedUnion arrayWrapper "${transform.arrayWrapper}" cannot match targetSchema.`);
          }
          assertUnusedTarget("rewriteDiscriminatedUnion", transform.arrayWrapper);
        }
        const cloned = lookupSourceSchema("rewriteDiscriminatedUnion", transform.sourceSchema);
        const schemas = getWorkingSchemas(workingDoc) ?? {};
        const replacements = new Map<string, string>();
        for (const [fromRef, toRef] of Object.entries(transform.replaceVariants)) {
          const normalizedTo = normalizeSchemaRef(toRef);
          const toName = normalizedTo.slice("#/components/schemas/".length);
          if (!Object.hasOwn(schemas, toName)) {
            throw new Error(`rewriteDiscriminatedUnion replacement schema "${toName}" is not defined in components.schemas.`);
          }
          replacements.set(normalizeSchemaRef(fromRef), normalizedTo);
        }
        if (!Array.isArray(cloned["oneOf"])) {
          throw new Error(`rewriteDiscriminatedUnion on "${transform.sourceSchema}" requires a oneOf array.`);
        }
        const matched = new Set<string>();
        cloned["oneOf"] = cloned["oneOf"].map((branch) => {
          if (isPlainRecord(branch) && typeof branch["$ref"] === "string") {
            const replacement = replacements.get(branch["$ref"]);
            if (replacement) {
              matched.add(branch["$ref"]);
              return { ...branch, $ref: replacement };
            }
          }
          return branch;
        });
        for (const fromRef of replacements.keys()) {
      if (!matched.has(fromRef)) {
        throw new Error(`rewriteDiscriminatedUnion on "${transform.sourceSchema}" did not find variant "${fromRef}" as a direct $ref member of oneOf.`);
      }
        }
        rewriteUnionDiscriminator(transform.sourceSchema, cloned, replacements);
        if (transform.schemaDescription !== undefined) cloned["description"] = transform.schemaDescription;
        const update: Record<string, unknown> = { [transform.targetSchema]: cloned };
        if (transform.arrayWrapper) {
          defineOwnJsonProperty(update, transform.arrayWrapper, {
            type: "array",
            items: { $ref: `#/components/schemas/${transform.targetSchema}` },
            ...(transform.arrayDescription !== undefined ? { description: transform.arrayDescription } : {}),
          });
        }
        ensureSchemasContainer();
        pushAction({ target: "$.components.schemas", description, update });
        break;
      }

      case "deriveWriteInputSchema": {
        assertUnusedTarget("deriveWriteInputSchema", transform.targetSchema);
        const source = lookupSourceSchema("deriveWriteInputSchema", transform.sourceSchema);
        const cloned = stripReadOnlyFromSchemaNode(source) as Record<string, unknown>;
        if (transform.omitFields && transform.omitFields.length > 0) {
          omitTopLevelFields("deriveWriteInputSchema", transform.sourceSchema, cloned, transform.omitFields);
        }
        if (transform.schemaDescription !== undefined) cloned["description"] = transform.schemaDescription;
        ensureSchemasContainer();
        pushAction({ target: "$.components.schemas", description, update: { [transform.targetSchema]: cloned } });
        const sourceSelector = `$.components.schemas${formatJsonPathMember(transform.sourceSchema)}`;
        if (transform.stripReadOnlyOnSource) {
          pushAction(
            {
              target: `${sourceSelector}.properties.*.readOnly`,
              description: `Clear readOnly on ${transform.sourceSchema} properties`,
              remove: true,
            },
            true,
            `deriveWriteInputSchema("${transform.targetSchema}") stripReadOnlyOnSource`,
          );
        }
        for (const segments of transform.clearReadOnlyNestedFields ?? []) {
          if (segments.length === 0 || segments.some((s) => !s.trim())) {
            throw new Error("deriveWriteInputSchema clearReadOnlyNestedFields entries must be non-empty.");
          }
          const propPath = segments
            .map((seg) => (seg === "*" ? "properties.*" : `properties${formatJsonPathMember(seg)}`))
            .join(".");
          pushAction(
            {
              target: `${sourceSelector}.${propPath}.readOnly`,
              description: `Clear nested readOnly on ${transform.sourceSchema}.${propPath}`,
              remove: true,
            },
            true,
            `deriveWriteInputSchema("${transform.targetSchema}") clearReadOnlyNestedFields`,
          );
        }
        break;
      }

      case "retargetRef": {
        const schemas = getWorkingSchemas(workingDoc);
        if (!schemas || !Object.hasOwn(schemas, transform.schemaName)) {
          throw new Error(`retargetRef references unknown schema "${transform.schemaName}".`);
        }
        const match = resolveSingularJsonPath(workingDoc, transform.target);
      if (!match) throw new Error(`retargetRef target "${transform.target}" matched no nodes in the OpenAPI document.`);
      if (!isPlainRecord(match.value) || typeof match.value["$ref"] !== "string") {
        throw new Error(`retargetRef target "${transform.target}" must select a $ref schema object without inline schema keywords.`);
      }
      const inlineKeys = Object.keys(match.value).filter((k) => k !== "$ref" && k !== "description" && k !== "summary");
      if (inlineKeys.length > 0) {
        throw new Error(`retargetRef target "${transform.target}" must select a $ref schema object without inline schema keywords (${inlineKeys.join(", ")}).`);
      }
        pushAction({
          target: transform.target,
          description,
          update: { $ref: `#/components/schemas/${transform.schemaName}` },
        });
        break;
      }

      case "removeOperationParameter": {
        const paramIndex = resolveOperationParameterRemovalIndex(workingDoc, transform, (pointer) =>
          resolveOpenApiJsonPointerValue(workingDoc as unknown as RawOpenApiDocument, pointer),
        );
        const target = `$.paths${formatJsonPathMember(transform.path)}.${transform.method}.parameters[${paramIndex}]`;
        pushAction({ target, description, remove: true }, true, `removeOperationParameter "${transform.parameterName}"`);
        break;
      }
    }
  }

  return {
    overlay: "1.0.0",
    info: {
      title: options?.title ?? "Gatekeeper OpenAPI Schema Overlay",
      version: options?.version ?? "1.0.0",
    },
    actions,
  };
}

/**
 * Compiles and applies declarative `OpenApiSchemaTransform` declarations to a
 * cloned OpenAPI 3.x document so `compileWithForge` sees the transformed schema
 * shapes and sensitivity annotations during catalog compilation.
 */
export function applySchemaTransformsToOpenApiDocument(
  openApiDoc: RawOpenApiDocument,
  transforms: readonly OpenApiSchemaTransform[],
): RawOpenApiDocument {
  if (transforms.length === 0) return openApiDoc;
  const overlay = compileSchemaTransformsToOverlay(openApiDoc, transforms);
  const cloned = cloneJsonRecord(openApiDoc as unknown as Record<string, unknown>);
  for (const action of overlay.actions) {
    applyOverlayAction(cloned, action);
  }
  return cloned as unknown as RawOpenApiDocument;
}
