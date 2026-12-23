import { describe, expect, it } from "vitest";
import {
  createPolicyCatalogResolver,
  defineGatekeeperPolicy,
  evaluateOperationPolicy,
  type CompiledOperationMetadata,
  type SliceMetadataSpec,
} from "../../src/policy";
import {
  buildResourceUrlFromSpec,
  deriveSupportedResources,
  resolveLifecycleUrlPattern,
} from "../../src/resource-lifecycle";
import {
  buildOperationRouteMatchers,
  matchOperationRoute,
  sanitizeOperationPath,
  validateCompiledResponseResult,
} from "../../src/policy-l1";
import { NON_IDEMPOTENT_WRITE_OUTCOME } from "../../src/policy";
import { applyPostResponseRowFilter, assertConfinementModeAllowed } from "../../src/confinement";
import { classifyMutationOutcome } from "../../src/transport-policy";

describe("gatekeeper-kit policy runtime in workerd", () => {
  const slice: SliceMetadataSpec = {
    id: "widget",
    title: "Widget",
    boundParams: ["accountId", "widgetId"],
    observerStrategy: "per-resource-probe",
    lifecycle: {
      urlOrigin: "https://dash.example.com",
      urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
      urlTemplate: "/{accountId}/widgets/{widgetId}",
      urlParams: [
        { name: "accountId", pattern: "^[a-f0-9]{32}$" },
        { name: "widgetId", pattern: "^[a-z0-9-]+$" },
      ],
      baselineOAuthScopes: ["widgets.read"],
      creatable: false,
    },
    resourceDescriptor: {
      title: "Example Widget",
      description: "Inspect a widget.",
      grantable: true,
    },
  };

  const operation: CompiledOperationMetadata = {
    key: "GET /accounts/{account_id}/widgets/{widget_id}",
    httpMethod: "get",
    path: "/accounts/{account_id}/widgets/{widget_id}",
    forgeGroup: "widgets",
    forgeMethod: "getWidget",
    summary: "Get a widget",
    deprecated: false,
    hidden: false,
    apiTokenGroups: [],
    requestMediaTypes: [],
    sensitiveFields: [],
    dtsSignature: "(params: { account_id: string; widget_id: string }) => Promise<unknown>",
    family: "Widgets",
    slice: "widget",
    methodName: "getWidget",
    access: "read",
    dataExposure: "metadata",
    actionTags: [],
  };

  it("evaluates policy, resolves catalogs, derives resources, and matches escaped URLPatterns inside workerd", () => {

    const policy = defineGatekeeperPolicy({
      overlay: "workerd-smoke-v1",
      slices: { widget: slice },
      operations: {},
    });
    expect(policy.overlay).toBe("workerd-smoke-v1");

    const resolver = createPolicyCatalogResolver({
      slices: { widget: slice },
      operations: { [operation.key]: operation },
      actions: {},
    });
    expect(resolver.getCompiledOperation(operation.key)?.methodName).toBe("getWidget");

    const verdict = evaluateOperationPolicy({}, operation, {});
    expect(verdict.effectiveAccess).toBe("read");
    expect(verdict.autoApprovable).toBe(true);

    const resources = deriveSupportedResources({ widget: slice });
    expect(resources).toHaveLength(1);
    expect(resources[0]?.id).toBe("widget");

    const url = buildResourceUrlFromSpec(slice.lifecycle!, {
      accountId: "0123456789abcdef0123456789abcdef",
      widgetId: "alpha-1",
    });
    expect(url).toBe("https://dash.example.com/0123456789abcdef0123456789abcdef/widgets/alpha-1");

    const metacharLifecycle = {
      urlOrigin: "https://dash.example.com",
      urlTemplate: "/{accountId}/workers(v2)/v1+beta",
      trailingOptionalPath: true,
      urlParams: [{ name: "accountId", pattern: "[a-f0-9]{32}" }],
      baselineOAuthScopes: ["widgets:read"],
      creatable: false,
    } as const;
    const escapedPattern = resolveLifecycleUrlPattern(metacharLifecycle);
    const builtMetacharUrl = buildResourceUrlFromSpec(metacharLifecycle, {
      accountId: "0123456789abcdef0123456789abcdef",
    });
    const compiledUrlPattern = new URLPattern(escapedPattern);
    expect(compiledUrlPattern.test(builtMetacharUrl)).toBe(true);
    expect(compiledUrlPattern.test(`${builtMetacharUrl}/overview`)).toBe(true);
    expect(
      compiledUrlPattern.test(
        "https://dash.example.com/0123456789abcdef0123456789abcdef/workersv2/v11beta",
      ),
    ).toBe(false);

    const matchers = buildOperationRouteMatchers({
      operations: { [operation.key]: operation },
    });
    expect(
      matchOperationRoute(matchers, "GET", "/accounts/acct-1/widgets/w-1")?.key,
    ).toBe(operation.key);
    expect(
      sanitizeOperationPath(matchers, "https://api.example.com/accounts/secret-acct/widgets/secret-id"),
    ).toBe("/accounts/{account_id}/widgets/{widget_id}");
    expect(
      validateCompiledResponseResult({ resultPresence: "required", resultShape: { kind: "object" } }, true, {
        id: "w-1",
      }),
    ).toEqual({ ok: true });

    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_WRITE_OUTCOME, {
        httpStatus: 504,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }).outcome,
    ).toBe("outcome_unknown");

    const confinement = {
      scopeField: "$metadata.service",
      boundParam: "workerName",
      tokenScopeCoarserThanBoundResource: true,
      filterUnreliable: false,
      postFilter: { rowField: "$metadata.service", logEvent: "scope_ignored" },
      modePolicies: { allowedViews: ["events"], traces: "reject-when-scoped" as const },
    };
    expect(
      applyPostResponseRowFilter(
        [{ $metadata: { service: "alpha" } }, { $metadata: { service: "beta" } }],
        "alpha",
        confinement,
      ).droppedCount,
    ).toBe(1);
    expect(() => assertConfinementModeAllowed("traces", "alpha", confinement)).toThrow(
      /account-scoped/,
    );
  });
});
