/**
 * Declarative `x-gatekeeper` OpenAPI overlay schema, compiled catalog contract,
 * and monotonic runtime policy escalation / OAuth dual-scope resolver.
 *
 * Pure TypeScript + runtime policy logic with zero Node-only or provider-specific
 * dependencies so both build-time overlay compilers and deployed Gatekeeper
 * Durable Objects share one fail-closed policy contract.
 */

/**
 * Policy action classification mirrored as pure types for build-time compilers
 * and runtime policy tables. Must remain structurally identical to `ActionKind`
 * in `@gadgets/workshop-shared/gatekeeper` (verified at compile time in Worker targets).
 */
export type MetadataActionKind = {
  tag: string;
  label: string;
};

/** Six-axis structured risk profile attached to every compiled Gatekeeper action. */
export type MetadataActionPolicyHints = {
  readonly effect?: "none" | "additive" | "modify" | "destructive";
  readonly reversibility?: "automatic" | "manual" | "irreversible";
  readonly blastRadius?: "item" | "resource" | "zone" | "account" | "organization";
  readonly costImpact?: "none" | "metered" | "purchase" | "dynamic";
  readonly permissionChange?: boolean;
  readonly dataExposure?: "none" | "metadata" | "content" | "public";
};

/** Canonical Layer-2 upstream HTTP/API error categories. */
export type UpstreamErrorKind =
  | "product_not_enabled"
  | "payment_required"
  | "tos_required"
  | "plan_upgrade_required"
  | "quota_exceeded"
  | "missing_permission"
  | "authentication_failed"
  | "resource_not_found"
  | "rate_limited"
  | "invalid_request"
  | "upstream_transient"
  | "unknown";

/** Actionable remediation directive surfaced to agents and human approvers. */
export type RemediationActionKind =
  | "open_dashboard"
  | "reconnect_token"
  | "retry_later"
  | "verify_state"
  | "check_input"
  | "contact_owner"
  | "contact_admin";

/** Provider-specific numeric error code classification rule in a slice overlay. */
export interface UpstreamErrorCodeRule {
  readonly kind: UpstreamErrorKind;
  readonly action: RemediationActionKind;
  readonly summary: string;
  readonly steps: readonly string[];
  readonly dashboardPath?: string;
  readonly retryable?: boolean;
}

/** Per-slice remediation metadata for building safe deep-links and guidance. */
export interface SliceRemediationMetadata {
  readonly dashboardPath: string;
  readonly requiredPermissions: readonly string[];
  readonly enablementSummary: string;
  readonly enablementSteps: readonly string[];
  readonly errorCodes?: Readonly<Record<string, UpstreamErrorCodeRule>>;
}

/** Subresource ID template fragment declared on a slice overlay. */
export interface SubresourceFragmentSpec {
  readonly name: string;
  readonly param: string;
}

/**
 * Dual-scope OAuth / API-token specification declared on a slice.
 * Supports both coarse OAuth scopes and disjunctive alternative scope sets.
 */
export interface DualScopeSpec {
  readonly scopeParam?: string;
  readonly idParam?: string;
  readonly oauthScopes?: readonly string[];
  readonly oauthAnyOf?: readonly (readonly string[])[];
  readonly apiTokenGroups?: readonly string[];
  readonly supportsResourceScopedGrants?: boolean;
}

/** Durable creation state-machine states for a Gatekeeper-managed resource. */
export type ResourceLifecycleState = "pending-creation" | "bound" | "deleted";

/** Validation & normalization specification for a resource URL template parameter. */
export interface ResourceUrlParamSpec {
  readonly name: string;
  readonly pattern: string;
  readonly flags?: string;
  readonly normalize?: "lowercase" | "trim";
  readonly maxLength?: number;
  readonly creatablePattern?: string;
  readonly creatableFlags?: string;
  readonly requiredForCreate?: boolean;
  readonly optionalForBind?: boolean;
}

/** Incremental OAuth scope grant required only for elevated operations (e.g. create/delete). */
export interface ResourceIncrementalGrantSpec {
  readonly id?: string;
  readonly scopes: readonly string[];
  readonly grantPattern: string;
  readonly requiredForCreate?: boolean;
  readonly optionalForBind?: boolean;
  readonly pollMs: number;
  readonly waitMs: number;
}

/** Allowed transition in a resource creation lifecycle state machine. */
export interface ResourceLifecycleTransitionSpec {
  readonly from: ResourceLifecycleState;
  readonly to: ResourceLifecycleState;
  readonly via?: string;
}

/** Create-once idempotency guard, receipt storage, and HTTP conflict/forbidden mapping for creatable slices. */
export interface ResourceCreationLifecycleSpec {
  readonly operationKey: string;
  readonly fenceStorageKey: string;
  readonly receiptStorageKey: string;
  readonly fencePrefix: string;
  readonly conflictHttpStatus: number;
  readonly forbiddenHttpStatus: number;
  readonly parentUrlTemplate: string;
  readonly acceptedParentUrlTemplates?: readonly string[];
  readonly transitions: readonly ResourceLifecycleTransitionSpec[];
}

/** Full resource URL, OAuth scope, and creation lifecycle specification for a slice. */
export interface SliceLifecycleSpec {
  readonly urlOrigin: string;
  readonly urlPattern?: string;
  readonly urlTemplate: string;
  readonly trailingOptionalPath?: boolean;
  readonly urlParams: readonly ResourceUrlParamSpec[];
  readonly baselineOAuthScopes: readonly string[];
  readonly incrementalGrant?: ResourceIncrementalGrantSpec;
  readonly creatable: boolean;
  readonly creation?: ResourceCreationLifecycleSpec;
}

/** Field specification for a declarative `@gadgets/configurator-ui` picker module. */
export interface ConfiguratorFieldSpec {
  readonly name: string;
  readonly kind?: "autocomplete" | "text";
  readonly label: string;
  readonly description: string;
  readonly placeholder: string;
  readonly disabledPlaceholder?: string;
  readonly loadMethod?: string;
  readonly dependsOn?: string;
  readonly clearOnParentChange?: readonly string[];
  readonly surfaceLoadErrorNotice?: boolean;
}

/** Incremental OAuth permission notice banner spec for creation configurators. */
export interface ConfiguratorGrantUiSpec {
  readonly checkMethod: string;
  readonly grantPattern: string;
  readonly constantName?: string;
  readonly handlerName?: string;
  readonly blocking: boolean;
  readonly statusField: string;
  readonly errorField: string;
  readonly missingLabel: string;
  readonly retryLabel: string;
  readonly missingMessage: string;
  readonly waitingMessage: string;
  readonly deniedFallbackMessage: string;
  readonly timeoutMessage: string;
}

/**
 * Notice spec shown when a configurator field is prefilled from an agent's
 * resource URL via `initialValuesFromResourceUrl`.
 */
export interface ConfiguratorPrefillNoticeSpec {
  readonly field: string;
  readonly stateField: string;
  readonly message: string;
}

/** Single configurator UI bundle spec (`bindUi` or `createUi`). */
export interface ConfiguratorUiModuleSpec {
  readonly fileName: string;
  readonly rpcTypeName: string;
  readonly valuesTypeName: string;
  readonly fields: readonly ConfiguratorFieldSpec[];
  readonly urlOrigin: string;
  readonly urlTemplate: string;
  readonly acceptedPrefillTemplates?: readonly string[];
  readonly urlParams: readonly ResourceUrlParamSpec[];
  readonly noticeField?: string;
  readonly prefillNotice?: ConfiguratorPrefillNoticeSpec;
  readonly incrementalGrant?: ConfiguratorGrantUiSpec;
}

/** Bind and optional creation configurator specs attached to a slice. */
export interface SliceConfiguratorSpec {
  readonly bindUi: ConfiguratorUiModuleSpec;
  readonly createUi?: ConfiguratorUiModuleSpec;
}

/** Compiled metadata for a logical capability slice in a Gatekeeper catalog. */
export interface SliceMetadataSpec {
  readonly id: string;
  readonly title: string;
  readonly parent?: string;
  readonly boundParams: readonly string[];
  readonly subresourceFragments?: readonly SubresourceFragmentSpec[];
  readonly observerStrategy: "per-resource-probe" | "account-probe" | "account-or-role-check";
  readonly dualScope?: DualScopeSpec;
  readonly remediation: SliceRemediationMetadata;
  readonly lifecycle?: SliceLifecycleSpec;
  readonly configurator?: SliceConfiguratorSpec;
}

/**
 * Execution delivery semantics for a mutating Gatekeeper action:
 * - `"await-decision"`: caller blocks until a human approves or rejects.
 * - `"continue-with-simulation"`: caller receives a staged/provisional result immediately
 *   and read-after-write simulation folds the pending journal patch in memory.
 */
export type ActionDeliveryMode = "await-decision" | "continue-with-simulation";

/** Request/response payload codec category for an overlaid OpenAPI operation. */
export type PayloadCodecKind = "json" | "octet-stream" | "multipart" | "text" | "none";

/** Provisional handle specification for `continue-with-simulation` staging operations. */
export interface GatekeeperProvisionalIdSpec {
  /** Prefix for minted provisional handles (e.g. `"prov:ver:"`). */
  readonly prefix: string;
  /** Result field returned to the agent with the provisional handle (e.g. `"provisionalVersionId"`). */
  readonly resultField: string;
  /** Dot-path into the upstream apply response JSON carrying the real ID (e.g. `"result.id"`). */
  readonly responsePath: string;
}

/**
 * Explicit, documented override for a settings field omitted from a destination
 * endpoint's OpenAPI write schema even though the live API accepts it.
 */
export interface GatekeeperVerifiedSpecOmission {
  /** Human-readable justification for why the live destination endpoint accepts this field despite its OpenAPI omission. */
  readonly reason: string;
  /** Optional write operation in the same OpenAPI spec whose schema supplies the field's normalization rule (`fieldRules`). */
  readonly schemaFromWriteOperation?: string;
  /** Optional dot-path inside `schemaFromWriteOperation`'s request body. */
  readonly schemaPropertyPath?: string;
}

/**
 * Declarative OpenAPI schema-intersection rule on `stateMapping.fullReplace`.
 *
 * At build time, `forge-compiler.ts` intersects the `readOperation` 200 response
 * schema strictly with the destination endpoint's own request-body schema so
 * full-replace endpoints (`PUT` / version-upload `POST`) only auto-carry fields
 * that the destination schema promises to accept, plus any explicit, documented
 * `verifiedSpecOmissions` for confirmed upstream spec omissions.
 */
export interface GatekeeperFullReplaceProjectionSource {
  /** Overlay operation key (`"METHOD /path"`) whose 200 response defines live settings. */
  readonly readOperation: string;
  /**
   * Destination write operation key (`"METHOD /path"`) receiving the full-replace payload.
   * Defaults to the owning operation key when omitted.
   */
  readonly writeOperation?: string;
  /** Optional dot-path inside the destination write request body holding the settings JSON (e.g. `"metadata"` for multipart uploads). */
  readonly writePropertyPath?: string;
  /** Payload fields explicitly modeled by dedicated action arguments (excluded from generic auto-carry). */
  readonly managedFields: readonly string[];
  /** Explicit overrides for fields verified to be accepted by the live destination endpoint despite omission in its OpenAPI schema. */
  readonly verifiedSpecOmissions?: Readonly<Record<string, GatekeeperVerifiedSpecOmission>>;
  /** Explicit documented exceptions for non-readOnly read fields intentionally excluded from auto-carry because the destination endpoint does not accept or overwrite them. */
  readonly ignoredReadFields?: Readonly<Record<string, string>>;
}

/** Build-time-extracted per-field normalization rule for generic full-replace projection and JSON diffing. */
export interface CompiledFullReplaceFieldRule {
  readonly omitEmptyString?: boolean;
  readonly omitEmptyObject?: boolean;
  readonly isSetArray?: boolean;
  readonly allowedSubkeys?: readonly string[];
  readonly requiredSubkeys?: readonly string[];
}

/** Build-time-compiled OpenAPI schema intersection emitted into `cf-catalog.ts`. */
export interface CompiledFullReplaceProjection {
  readonly autoCarryFields: readonly string[];
  readonly managedFields: readonly string[];
  readonly ignoredReadFields: readonly string[];
  readonly unreadableWriteFields: readonly string[];
  readonly fieldRules: Readonly<Record<string, CompiledFullReplaceFieldRule>>;
  /** Documented reasons for any `verifiedSpecOmissions` included in `autoCarryFields`. */
  readonly verifiedSpecOmissions?: Readonly<Record<string, string>>;
  /** Documented reasons for any non-readOnly `ignoredReadFields` explicitly excluded in the overlay. */
  readonly documentedIgnoredReadFields?: Readonly<Record<string, string>>;
}

/** Structural state-diff, placeholder (provisional) ID, and pre-apply optimistic lock metadata for a mutating operation or variant. */
export interface GatekeeperStateMapping {
  readonly fetch?: readonly string[];
  /** Structural diff patch kind applied against the before-snapshot. */
  readonly patch?: string;
  /** Placeholder (provisional) ID handling for mutations that mint a handle at staging time. */
  readonly provisionalId?: GatekeeperProvisionalIdSpec;
  /** Input field paths that may reference placeholder (provisional) IDs (e.g. `["versions[].versionId"]`). */
  readonly dependsOn?: readonly string[];
  /** Whether `apply()` runs a pre-apply optimistic lock check against `beforeSnapshotDigest`. */
  readonly staleDiffGuard?: boolean;
  /** Declarative source for build-time OpenAPI schema-intersection compilation (`cf-gatekeeper.policy.json`). */
  readonly fullReplace?: GatekeeperFullReplaceProjectionSource;
  /** Build-time-compiled OpenAPI schema intersection (`cf-catalog.ts`). */
  readonly fullReplaceProjection?: CompiledFullReplaceProjection;
}

/** Conditional policy/action variant selected by a `DynamicRiskEvaluator` at runtime. */
export interface GatekeeperActionVariantSpec {
  readonly actionKind: MetadataActionKind;
  readonly delivery: ActionDeliveryMode;
  readonly risk: MetadataActionPolicyHints;
  readonly autoApprovable: boolean;
  readonly description?: string;
  readonly stateMapping?: GatekeeperStateMapping;
}

/** Optional group/operation rename overrides applied before `@cloudflare/forge` parsing. */
export interface ForgeNameBridgeSpec {
  readonly groupName?: string;
  readonly operationId?: string;
}

/** Structural complexity bounds enforced on caller-supplied query filter trees. */
export interface GatekeeperConfinementFilterBounds {
  readonly maxDepth: number;
  readonly maxNodes: number;
}

/** Prefix-stripping alias mapping caller filter field names to provider field names. */
export interface GatekeeperConfinementFieldAlias {
  readonly stripPrefix: string;
}

/** Post-response row re-filtering and unfiltered-total suppression rules for upstream APIs that ignore scope filters. */
export interface GatekeeperConfinementPostFilter {
  readonly rowField: string;
  readonly dropPoisonedCount: boolean;
  readonly logEvent: string;
}

/** Operation-mode restrictions when a Gatekeeper is bound to a single resource scope. */
export interface GatekeeperConfinementModePolicies {
  /**
   * Explicit allowlist of request `view` values permitted when the binding is
   * scoped to a single resource (for example a single Worker). Any view not
   * listed here (including `traces`, `trace-summaries`, `agents`, or future
   * upstream views) is rejected when resource-bound.
   */
  readonly allowedViews?: readonly string[];
  readonly traces?: "reject-when-scoped" | "allowed";
  readonly calculations?: "filter-only-unverifiable" | "recheckable";
}

/**
 * Vendor-agnostic defense-in-depth resource scoping specification:
 * filter complexity bounds, field-alias normalization, fallback routing
 * for endpoints that ignore filters, post-response row/aggregate re-filtering,
 * mode restrictions, and scrubbing echoed caller filter values from upstream errors.
 */
export interface GatekeeperConfinementSpec {
  readonly scopeField: string;
  readonly boundParam: string;
  readonly tokenScopeCoarserThanBoundResource: boolean;
  readonly filterUnreliable: boolean;
  readonly fallbackOperation?: string;
  /**
   * Required top-level filter combination operator when the upstream OpenAPI
   * request schema accepts disjunctive filter combinations (such as `"or"`).
   * Setting `"and"` requires callers to combine the injected scope predicate
   * with the entire caller expression using `AND` so `OR` cannot bypass scope.
   */
  readonly requiredFilterCombination?: "and";
  readonly filterBounds?: GatekeeperConfinementFilterBounds;
  readonly fieldAliases?: readonly GatekeeperConfinementFieldAlias[];
  readonly postFilter?: GatekeeperConfinementPostFilter;
  readonly modePolicies?: GatekeeperConfinementModePolicies;
  readonly redactFilterErrors: boolean;
}

/**
 * Explicit response projection for a read operation whose upstream response
 * includes untyped binding-value or content-bearing subtrees that must be
 * omitted before surfacing observations or building before/after snapshots.
 */
export interface GatekeeperResponseProjectionSpec {
  /** Dot-separated response field paths (supporting `[]` array segments) to omit. */
  readonly omitFields: readonly string[];
}

/** Upstream OpenAPI / Forge behavioral quirks declared on an operation. */
export interface GatekeeperOperationQuirks {
  readonly allowHidden?: boolean;
  readonly dynamicEvaluator?: string;
  readonly preflightQuote?: string;
}

/** Storage strategy for staged binary/source blobs awaiting human approval. */
export type GatekeeperBlobStorageStrategy = "action-file-store" | "inline-bounded";

/** Multipart upload part validation, byte caps, and approval preview limits. */
export interface GatekeeperMultipartUploadSpec {
  readonly metadataPartName: string;
  readonly metadataFilename: string;
  readonly reservedPartNames: readonly string[];
  readonly maxParts: number;
  readonly maxPartPreviewBytes: number;
  readonly maxTotalPreviewBytes: number;
  readonly maxStoredTotalBytes: number;
  readonly maxDescriptionBytes: number;
  readonly fileSweepGraceMs: number;
  readonly storageStrategy: GatekeeperBlobStorageStrategy;
}

/** Binary vs text media-type classification rules for blob download endpoints. */
export interface GatekeeperBlobDownloadSpec {
  readonly binaryMediaTypes: readonly string[];
  readonly binaryExtensions: readonly string[];
  readonly omitBinaryContent: boolean;
  readonly allowNotFound: boolean;
}

/** Upload or download blob transport policy attached to an operation. */
export interface GatekeeperBlobTransportSpec {
  readonly direction: "upload" | "download";
  readonly mediaTypes: readonly string[];
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly upload?: GatekeeperMultipartUploadSpec;
  readonly download?: GatekeeperBlobDownloadSpec;
}

/** Formatting mode for write-only secret previews on approval cards. */
export type GatekeeperWriteOnlyRedactionFormat = "length-only" | "constant";

/** Write-only secret redaction policy ensuring secret values never appear in logs or UIs. */
export interface GatekeeperWriteOnlyRedactionSpec {
  readonly fields: readonly string[];
  readonly redactedFormat: GatekeeperWriteOnlyRedactionFormat;
  readonly redactInApprovalCard: boolean;
  readonly redactInLogsAndErrors: boolean;
  readonly neverReadBack: boolean;
}

/**
 * 3-outcome pre-dispatch vs post-dispatch mutation classification specification:
 * distinguishes retryable transient failures, terminal pre-dispatch refusals, and
 * post-dispatch ambiguous outcomes (`ActionOutcomeUnknownError`).
 */
export interface GatekeeperExecutionOutcomeSpec {
  readonly idempotent?: boolean;
  readonly claimBeforeApply: boolean;
  readonly retryableHttpStatuses: readonly number[];
  readonly outcomeUnknownHttpStatuses: readonly number[];
  readonly retry5xx: boolean;
  readonly unknownOnPostDispatchTransportError: boolean;
  readonly preDispatchRetryableStatuses: readonly number[];
  readonly timeoutMs?: number;
}

/**
 * Vendor-agnostic Gatekeeper policy metadata carried as the `x-gatekeeper`
 * OpenAPI extension on each overlaid operation.
 */
export interface GatekeeperOperationExtension {
  readonly family: string;
  readonly slice: string;
  readonly methodName: string;
  readonly semantics: {
    readonly access: "read" | "write" | "dynamic";
    readonly dataExposure: MetadataActionPolicyHints["dataExposure"];
    readonly requestCodec?: PayloadCodecKind;
    readonly responseCodec?: PayloadCodecKind;
  };
  readonly actionKind?: MetadataActionKind;
  readonly delivery?: ActionDeliveryMode;
  readonly risk?: MetadataActionPolicyHints;
  readonly autoApprovable?: boolean;
  readonly variants?: Readonly<Record<string, GatekeeperActionVariantSpec>>;
  readonly forgeBridge?: ForgeNameBridgeSpec;
  readonly quirks?: GatekeeperOperationQuirks;
  readonly stateMapping?: GatekeeperStateMapping;
  readonly confinement?: GatekeeperConfinementSpec;
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
  readonly blobTransport?: GatekeeperBlobTransportSpec;
  readonly writeOnlyRedaction?: GatekeeperWriteOnlyRedactionSpec;
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  /** Additional OAuth scopes required for this operation beyond the slice baseline. */
  readonly requiredOAuthScopes?: readonly string[];
}

/** Root JSON schema of a `*.policy.json` Gatekeeper policy overlay document. */
export interface GatekeeperOverlayDocument {
  readonly overlay: string;
  readonly slices: Readonly<Record<string, SliceMetadataSpec>>;
  readonly operations: Readonly<Record<string, GatekeeperOperationExtension>>;
}

/** Compiled policy entry for a single mutating `ActionKind.tag`. */
export interface CompiledActionPolicy {
  readonly tag: string;
  readonly label: string;
  readonly operationKey: string;
  readonly slice: string;
  readonly delivery: ActionDeliveryMode;
  readonly autoApprovable: boolean;
  readonly policyHints: MetadataActionPolicyHints;
  readonly forgeRequiresConfirmation: boolean;
  readonly forgeConfirmationText?: string;
  /** True when upstream `x-forge-require-confirmation` forced a fail-closed clamp on `autoApprovable`. */
  readonly clampedByForgeConfirmation: boolean;
  readonly dynamicEvaluator?: string;
  readonly stateMapping?: GatekeeperStateMapping;
}

/** Compiled metadata entry for a single overlaid OpenAPI operation (`"METHOD /path"`). */
export interface CompiledOperationMetadata {
  readonly key: string;
  readonly httpMethod: string;
  readonly path: string;
  readonly forgeGroup: string;
  readonly forgeMethod: string;
  readonly summary: string;
  readonly deprecated: boolean;
  readonly availability?: string;
  readonly hidden: boolean;
  readonly confirmation?: string;
  readonly apiTokenGroups: readonly string[];
  readonly requestMediaTypes: readonly string[];
  readonly sensitiveFields: readonly string[];
  /** Compact 1-level TypeScript signature derived from Forge's parsed Method IR. */
  readonly dtsSignature: string;
  readonly family: string;
  readonly slice: string;
  readonly methodName: string;
  readonly access: "read" | "write" | "dynamic";
  readonly dataExposure: MetadataActionPolicyHints["dataExposure"];
  readonly actionTags: readonly string[];
  readonly quirks?: GatekeeperOperationQuirks;
  readonly stateMapping?: GatekeeperStateMapping;
  readonly confinement?: GatekeeperConfinementSpec;
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
  readonly blobTransport?: GatekeeperBlobTransportSpec;
  readonly writeOnlyRedaction?: GatekeeperWriteOnlyRedactionSpec;
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  readonly requiredOAuthScopes?: readonly string[];
}

/** Provenance header recording exact Forge & OpenAPI versions in a compiled catalog. */
export interface ForgeCatalogProvenance {
  readonly forgePackage: string;
  readonly overlayVersion: string;
  readonly openApiVersion: string;
  readonly openApiUrl?: string;
  readonly openApiSha256?: string;
  readonly overlaySha256?: string;
  readonly totalForgeGroups: number;
  readonly totalForgeMethods: number;
  readonly totalHiddenMethods: number;
  readonly totalConfirmationMethods: number;
  readonly overlaidOperations: number;
  readonly compiledActions: number;
  readonly compiledSlices: number;
}

/** Complete output produced by `scripts/forge-compiler.ts`. */
export interface CompiledForgeCatalog {
  readonly provenance: ForgeCatalogProvenance;
  readonly slices: Readonly<Record<string, SliceMetadataSpec>>;
  readonly operations: Readonly<Record<string, CompiledOperationMetadata>>;
  readonly actions: Readonly<Record<string, CompiledActionPolicy>>;
}

/** Maximum-severity fail-closed policy floor applied to unknown or uncompiled actions. */
export const FAIL_CLOSED_POLICY_HINTS: MetadataActionPolicyHints = Object.freeze({
  effect: "destructive",
  reversibility: "irreversible",
  blastRadius: "account",
  costImpact: "dynamic",
  permissionChange: true,
  dataExposure: "public",
});

/**
 * Runtime escalation returned by a `DynamicRiskEvaluator`: fields can only
 * tighten the compiled policy floor, never relax `autoApprovable` or weaken risk hints.
 */
export interface RuntimePolicyEscalation {
  readonly autoApprovable?: false;
  readonly policyHints?: Partial<MetadataActionPolicyHints>;
}

/**
 * Output of a payload-aware `DynamicRiskEvaluator` (for example escalating a
 * dynamic SQL query or escalating an upload that drops bindings / alters runtime flags).
 */
export type DynamicRiskEscalation = {
  /** Resolves a `"dynamic"` endpoint (such as SQL) to an effective access mode. */
  readonly resolvedAccess?: "read" | "write" | undefined;
  /** Selects a secondary compiled `ActionKind` tag on the same operation. */
  readonly actionTagOverride?: string | undefined;
  /** Forces manual review (`autoApprovable: false`). */
  readonly forbidAutoApprove?: boolean | undefined;
  /** Forces the agent turn to block until human `await-decision` approval. */
  readonly forceAwaitDecision?: boolean | undefined;
  /** Monotonic risk hint escalations: these can only raise severity, never lower it. */
  readonly riskOverrides?: Partial<MetadataActionPolicyHints> | undefined;
  /** Human-readable explanation recorded in descriptions/traces. */
  readonly reason?: string | undefined;
};

/** Pure synchronous payload-inspection hook registered by name on an operation's quirks. */
export type DynamicRiskEvaluator = (
  payload: Readonly<Record<string, unknown>>,
  operation?: CompiledOperationMetadata,
) => DynamicRiskEscalation | undefined;
/** Effective runtime policy resolution for a single operation + payload invocation. */
export interface OperationPolicyResolution {
  readonly effectiveAccess: "read" | "write";
  readonly actionKind?: MetadataActionKind;
  readonly autoApprovable: boolean;
  readonly delivery: ActionDeliveryMode;
  readonly policyHints: MetadataActionPolicyHints;
  readonly escalationReason?: string;
}

/** Resolved runtime policy for a compiled `ActionKind` tag. */
export interface ResolvedActionSpec {
  readonly kind: MetadataActionKind;
  readonly autoApprovable: boolean;
  readonly delivery: ActionDeliveryMode;
  readonly policyHints: MetadataActionPolicyHints;
}

const EFFECT_RANK: Record<NonNullable<MetadataActionPolicyHints["effect"]>, number> = {
  none: 0,
  additive: 1,
  modify: 2,
  destructive: 3,
};

const REVERSIBILITY_RANK: Record<NonNullable<MetadataActionPolicyHints["reversibility"]>, number> = {
  automatic: 0,
  manual: 1,
  irreversible: 2,
};

const BLAST_RADIUS_RANK: Record<NonNullable<MetadataActionPolicyHints["blastRadius"]>, number> = {
  item: 0,
  resource: 1,
  zone: 2,
  account: 3,
  organization: 4,
};

const COST_IMPACT_RANK: Record<NonNullable<MetadataActionPolicyHints["costImpact"]>, number> = {
  none: 0,
  metered: 1,
  purchase: 2,
  dynamic: 3,
};

const DATA_EXPOSURE_RANK: Record<NonNullable<MetadataActionPolicyHints["dataExposure"]>, number> = {
  none: 0,
  metadata: 1,
  content: 2,
  public: 3,
};

function maxByRank<T extends string>(
  base: T,
  candidate: T | undefined,
  rank: Record<T, number>,
): T {
  if (!candidate) return base;
  return rank[candidate] > rank[base] ? candidate : base;
}

/**
 * Monotonically merges a runtime policy escalation onto a compiled base policy.
 * Runtime logic can only raise risk across the 6 axes; it can never weaken an
 * upstream safety classification.
 */
export function escalatePolicyHints(
  base: MetadataActionPolicyHints,
  escalation?: Partial<MetadataActionPolicyHints>,
): MetadataActionPolicyHints {
  if (!escalation) return base;
  return {
    effect: maxByRank(base.effect ?? "modify", escalation.effect, EFFECT_RANK),
    reversibility: maxByRank(
      base.reversibility ?? "manual",
      escalation.reversibility,
      REVERSIBILITY_RANK,
    ),
    blastRadius: maxByRank(
      base.blastRadius ?? "resource",
      escalation.blastRadius,
      BLAST_RADIUS_RANK,
    ),
    costImpact: maxByRank(base.costImpact ?? "none", escalation.costImpact, COST_IMPACT_RANK),
    permissionChange: Boolean(base.permissionChange) || Boolean(escalation.permissionChange),
    dataExposure: maxByRank(
      base.dataExposure ?? "none",
      escalation.dataExposure,
      DATA_EXPOSURE_RANK,
    ),
  };
}

/**
 * Checks whether a granted OAuth scope set satisfies a slice's `dualScope`
 * specification (`oauthAnyOf` disjunctive capability sets when declared, or
 * every scope in `oauthScopes` otherwise).
 */
export function satisfiesDualScopeOAuth(
  dualScope: DualScopeSpec | undefined,
  grantedScopes: readonly string[],
): boolean {
  if (!dualScope) return true;
  const scopeSet = new Set(grantedScopes);
  if (dualScope.oauthAnyOf && dualScope.oauthAnyOf.length > 0) {
    return dualScope.oauthAnyOf.some((group) => group.every((scope) => scopeSet.has(scope)));
  }
  return (dualScope.oauthScopes ?? []).every((scope) => scopeSet.has(scope));
}

/** Input catalog tables accepted by `createPolicyCatalogResolver`. */
export interface PolicyCatalogTables {
  readonly slices: Readonly<Record<string, SliceMetadataSpec>>;
  readonly operations: Readonly<Record<string, CompiledOperationMetadata>>;
  readonly actions: Readonly<Record<string, CompiledActionPolicy>>;
  readonly evaluators?: Readonly<Record<string, DynamicRiskEvaluator>>;
}

/** Bound policy resolver helpers over a compiled `x-gatekeeper` catalog. */
export interface PolicyCatalogResolver {
  getCompiledSlice(sliceId: string): SliceMetadataSpec | undefined;
  getCompiledOperation(opKey: string): CompiledOperationMetadata | undefined;
  getCompiledActionPolicy(tag: string): CompiledActionPolicy;
  resolveActionPolicy(tag: string, escalation?: RuntimePolicyEscalation): ResolvedActionSpec;
  resolveActionPolicyHints(
    tag: string,
    escalation?: Partial<MetadataActionPolicyHints>,
  ): MetadataActionPolicyHints;
  evaluateCompiledOperationPolicy(
    operation: CompiledOperationMetadata | undefined,
    payload: Readonly<Record<string, unknown>>,
    evaluators?: Readonly<Record<string, DynamicRiskEvaluator>>,
  ): OperationPolicyResolution;
}

/**
 * Evaluates effective runtime policy for an overlaid OpenAPI operation + payload,
 * applying any registered `DynamicRiskEvaluator` monotonically and failing closed
 * whenever an operation or dynamic write policy is missing.
 */
export function evaluateOperationPolicy(
  actions: Readonly<Record<string, CompiledActionPolicy>>,
  operation: CompiledOperationMetadata | undefined,
  payload: Readonly<Record<string, unknown>> = {},
  evaluators: Readonly<Record<string, DynamicRiskEvaluator>> = {},
): OperationPolicyResolution {
  if (!operation) {
    return {
      effectiveAccess: "write",
      autoApprovable: false,
      delivery: "await-decision",
      policyHints: FAIL_CLOSED_POLICY_HINTS,
      escalationReason: "Operation is not present in the compiled Gatekeeper catalog; failing closed.",
    };
  }
  const hasForgeConfirmation = operation.confirmation !== undefined;
  const primaryTag = operation.actionTags[0];
  const primaryPolicy =
    primaryTag && Object.hasOwn(actions, primaryTag) ? actions[primaryTag] : undefined;
  const evaluatorName = operation.quirks?.dynamicEvaluator;
  let escalation: DynamicRiskEscalation | undefined;
  if (evaluatorName) {
    const evaluator = Object.hasOwn(evaluators, evaluatorName)
      ? evaluators[evaluatorName]
      : undefined;
    if (typeof evaluator !== "function") {
      return {
        effectiveAccess: "write",
        ...(primaryPolicy
          ? { actionKind: { tag: primaryPolicy.tag, label: primaryPolicy.label } }
          : {}),
        autoApprovable: false,
        delivery: "await-decision",
        policyHints: FAIL_CLOSED_POLICY_HINTS,
        escalationReason: `Required dynamic evaluator "${evaluatorName}" is missing from evaluator registry; failing closed.`,
      };
    }
    try {
      escalation = evaluator(payload, operation);
    } catch {
      return {
        effectiveAccess: "write",
        ...(primaryPolicy
          ? { actionKind: { tag: primaryPolicy.tag, label: primaryPolicy.label } }
          : {}),
        autoApprovable: false,
        delivery: "await-decision",
        policyHints: FAIL_CLOSED_POLICY_HINTS,
        escalationReason: `Dynamic evaluator "${evaluatorName}" threw unexpectedly; failing closed.`,
      };
    }
  }

  if (operation.access === "read") {
    if (hasForgeConfirmation) {
      return {
        effectiveAccess: "write",
        autoApprovable: false,
        delivery: "await-decision",
        policyHints: FAIL_CLOSED_POLICY_HINTS,
        escalationReason:
          "Operation declares upstream confirmation and cannot short-circuit as a read; failing closed.",
      };
    }
    return {
      effectiveAccess: "read",
      autoApprovable: true,
      delivery: "continue-with-simulation",
      policyHints: {
        effect: "none",
        reversibility: "automatic",
        blastRadius: "item",
        costImpact: "none",
        permissionChange: false,
        dataExposure: operation.dataExposure,
      },
    };
  }

  if (operation.access === "dynamic") {
    if (escalation?.resolvedAccess === "read" && !hasForgeConfirmation) {
      return {
        effectiveAccess: "read",
        autoApprovable: true,
        delivery: "continue-with-simulation",
        policyHints: {
          effect: "none",
          reversibility: "automatic",
          blastRadius: "item",
          costImpact: "none",
          permissionChange: false,
          dataExposure: operation.dataExposure,
        },
        ...(escalation.reason ? { escalationReason: escalation.reason } : {}),
      };
    }

    if (!primaryPolicy) {
      return {
        effectiveAccess: "write",
        autoApprovable: false,
        delivery: "await-decision",
        policyHints: escalatePolicyHints(FAIL_CLOSED_POLICY_HINTS, escalation?.riskOverrides),
        escalationReason:
          escalation?.reason ?? "Dynamic operation lacked a compiled action policy; failing closed.",
      };
    }
  }

  if (!primaryPolicy) {
    return {
      effectiveAccess: "write",
      autoApprovable: false,
      delivery: "await-decision",
      policyHints: FAIL_CLOSED_POLICY_HINTS,
      escalationReason: `Write operation "${operation.key}" has no compiled action policy; failing closed.`,
    };
  }

  let overridePolicy: CompiledActionPolicy | undefined;
  if (escalation?.actionTagOverride !== undefined) {
    if (!operation.actionTags.includes(escalation.actionTagOverride)) {
      return {
        effectiveAccess: "write",
        autoApprovable: false,
        delivery: "await-decision",
        policyHints: FAIL_CLOSED_POLICY_HINTS,
        escalationReason: `Dynamic evaluator returned actionTagOverride "${escalation.actionTagOverride}" not compiled on operation "${operation.key}"; failing closed.`,
      };
    }
    const resolvedOverride = Object.hasOwn(actions, escalation.actionTagOverride)
      ? actions[escalation.actionTagOverride]
      : undefined;
    if (!resolvedOverride) {
      return {
        effectiveAccess: "write",
        autoApprovable: false,
        delivery: "await-decision",
        policyHints: FAIL_CLOSED_POLICY_HINTS,
        escalationReason: `Dynamic evaluator returned missing actionTagOverride "${escalation.actionTagOverride}"; failing closed.`,
      };
    }
    overridePolicy = resolvedOverride;
  }
  const activePolicy = overridePolicy ?? primaryPolicy;
  // Monotonic invariants:
  // 1. Upstream confirmation requirement ALWAYS forces autoApprovable = false.
  // 2. Runtime evaluator and actionTagOverride can ONLY escalate - they can NEVER weaken primaryPolicy.
  const combinedPolicyHints = overridePolicy
    ? escalatePolicyHints(primaryPolicy.policyHints, overridePolicy.policyHints)
    : primaryPolicy.policyHints;
  const requiresForgeConfirmation =
    hasForgeConfirmation ||
    primaryPolicy.forgeRequiresConfirmation ||
    overridePolicy?.forgeRequiresConfirmation === true;
  const blockedReadShortCircuit = hasForgeConfirmation && escalation?.resolvedAccess === "read";
  const delivery: ActionDeliveryMode =
    blockedReadShortCircuit ||
    primaryPolicy.delivery === "await-decision" ||
    overridePolicy?.delivery === "await-decision" ||
    escalation?.forceAwaitDecision
      ? "await-decision"
      : "continue-with-simulation";


  const autoApprovable =
    !requiresForgeConfirmation &&
    primaryPolicy.autoApprovable &&
    (overridePolicy ? overridePolicy.autoApprovable : true) &&
    delivery !== "await-decision" &&
    !escalation?.forbidAutoApprove &&
    !escalation?.forceAwaitDecision;

  const escalationReason =
    escalation?.reason ??
    (hasForgeConfirmation && escalation?.resolvedAccess === "read"
      ? "Operation declares upstream confirmation and cannot short-circuit as a read."
      : undefined);

  return {
    effectiveAccess: "write",
    actionKind: {
      tag: activePolicy.tag,
      label: activePolicy.label,
    },
    autoApprovable,
    delivery,
    policyHints: escalatePolicyHints(combinedPolicyHints, escalation?.riskOverrides),
    ...(escalationReason ? { escalationReason } : {}),
  };
}

/**
 * Creates a fail-closed policy resolver bound to a Gatekeeper's compiled
 * `slices`, `operations`, `actions`, and optional `evaluators` tables.
 */
export function createPolicyCatalogResolver(tables: PolicyCatalogTables): PolicyCatalogResolver {
  const defaultEvaluators = tables.evaluators ?? {};

  function getCompiledActionPolicy(tag: string): CompiledActionPolicy {
    const policy = Object.hasOwn(tables.actions, tag) ? tables.actions[tag] : undefined;
    if (!policy) {
      throw new Error(
        `ActionKind "${tag}" is missing from the compiled Gatekeeper catalog; failing closed.`,
      );
    }
    return policy;
  }

  return {
    getCompiledSlice(sliceId: string): SliceMetadataSpec | undefined {
      return Object.hasOwn(tables.slices, sliceId) ? tables.slices[sliceId] : undefined;
    },
    getCompiledOperation(opKey: string): CompiledOperationMetadata | undefined {
      return Object.hasOwn(tables.operations, opKey) ? tables.operations[opKey] : undefined;
    },
    getCompiledActionPolicy,
    resolveActionPolicy(tag: string, escalation?: RuntimePolicyEscalation): ResolvedActionSpec {
      const base = getCompiledActionPolicy(tag);
      return {
        kind: { tag: base.tag, label: base.label },
        autoApprovable: escalation?.autoApprovable === false ? false : base.autoApprovable,
        delivery: base.delivery,
        policyHints: escalatePolicyHints(base.policyHints, escalation?.policyHints),
      };
    },
    resolveActionPolicyHints(
      tag: string,
      escalation?: Partial<MetadataActionPolicyHints>,
    ): MetadataActionPolicyHints {
      return escalatePolicyHints(getCompiledActionPolicy(tag).policyHints, escalation);
    },
    evaluateCompiledOperationPolicy(
      operation: CompiledOperationMetadata | undefined,
      payload: Readonly<Record<string, unknown>> = {},
      evaluators: Readonly<Record<string, DynamicRiskEvaluator>> = defaultEvaluators,
    ): OperationPolicyResolution {
      return evaluateOperationPolicy(tables.actions, operation, payload, evaluators);
    },
  };
}

function omitResponsePathSegment(
  node: unknown,
  segments: readonly string[],
  index: number,
): unknown {
  if (node === null || typeof node !== "object" || index >= segments.length) return node;
  const rawSeg = segments[index]!;
  const isArraySeg = rawSeg.endsWith("[]");
  const prop = isArraySeg ? rawSeg.slice(0, -2) : rawSeg;
  const isLast = index === segments.length - 1;

  if (Array.isArray(node)) {
    return node.map((item) => omitResponsePathSegment(item, segments, index));
  }
  const rec = node as Record<string, unknown>;
  if (!(prop in rec)) return node;

  if (isLast && !isArraySeg) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k !== prop) out[k] = v;
    }
    return out;
  }

  const child = rec[prop];
  if (isArraySeg) {
    if (!Array.isArray(child)) return node;
    if (isLast) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (k !== prop) out[k] = v;
      }
      return out;
    }
    const nextChild = child.map((item) => omitResponsePathSegment(item, segments, index + 1));
    return { ...rec, [prop]: nextChild };
  }

  const nextChild = omitResponsePathSegment(child, segments, index + 1);
  if (nextChild === child) return node;
  return { ...rec, [prop]: nextChild };
}

/**
 * Immutably applies a compiled `GatekeeperResponseProjectionSpec`, omitting
 * every declared response path (including `[]` array segments) before a read
 * response is surfaced as an observation or used in before/after snapshots.
 */
export function applyResponseProjection<T>(
  value: T,
  projection: GatekeeperResponseProjectionSpec | undefined,
): T {
  if (!projection || projection.omitFields.length === 0) return value;
  let current: unknown = value;
  for (const fieldPath of projection.omitFields) {
    const segments = fieldPath
      .split(".")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (segments.length === 0) continue;
    current = omitResponsePathSegment(current, segments, 0);
  }
  return current as T;
}
