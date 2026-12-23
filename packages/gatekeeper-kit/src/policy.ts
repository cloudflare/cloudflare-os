/**
 * Declarative `x-gatekeeper` OpenAPI overlay schema, compiled catalog contract,
 * and monotonic runtime policy escalation / OAuth dual-scope resolver.
 */

/** Policy action classification mirrored structurally with `ActionKind` in `@gadgets/workshop-shared/gatekeeper`. */
export type MetadataActionKind = { tag: string; label: string };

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

/** Dual-scope OAuth / API-token specification declared on a slice. */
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

/** Declarative metadata for deriving `SupportedResource` entries from a compiled slice. */
export interface SliceResourceDescriptor {
  readonly title?: string;
  readonly description: string;
  readonly grantable?: boolean;
  readonly creationConfigurator?: boolean;
  readonly creationConfigurationDescription?: string;
}

/** Compiled metadata for a logical capability slice in a Gatekeeper catalog. */
export interface SliceMetadataSpec {
  readonly id: string;
  readonly title: string;
  readonly parent?: string;
  readonly boundParams: readonly string[];
  readonly resourceIdAliases?: readonly string[];
  readonly subresourceFragments?: readonly SubresourceFragmentSpec[];
  readonly observerStrategy: "per-resource-probe" | "account-probe" | "account-or-role-check";
  readonly dualScope?: DualScopeSpec;
  readonly remediation?: SliceRemediationMetadata;
  readonly lifecycle?: SliceLifecycleSpec;
  readonly resourceDescriptor?: SliceResourceDescriptor;
}

/** Authoring input for a logical capability slice in `policy.config.ts` (`id` defaults to map key). */
export interface SliceMetadataInput extends Omit<SliceMetadataSpec, "id"> {
  readonly id?: string;
}

/** Execution delivery semantics for a mutating Gatekeeper action. */
export type ActionDeliveryMode = "await-decision" | "continue-with-simulation";

/** Request/response payload codec category for an overlaid OpenAPI operation. */
export type PayloadCodecKind = "json" | "octet-stream" | "multipart" | "text" | "none";

/** Runtime type check for a single field inside a JSON envelope `result` object. */
export type GatekeeperResponseFieldType =
  | "string"
  | "non-empty-string"
  | "uuid"
  | "boolean"
  | "number"
  | "object"
  | "array";

/** Compiled structural invariant checked on a 2xx JSON envelope `result` payload. */
export type GatekeeperResponseResultShape =
  | { readonly kind: "array" }
  | {
      readonly kind: "object";
      readonly requiredFields?: readonly string[];
      readonly fieldTypes?: Readonly<Record<string, GatekeeperResponseFieldType>>;
      readonly fieldPatterns?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "string" | "boolean" | "number" | "any" };

/** Declarative 2xx response validation specification compiled into `CompiledOperationMetadata.responseShape`. */
export interface GatekeeperResponseShapeSpec {
  readonly bodyKind?: "envelope" | "raw" | "no-body";
  /** When true on an `"envelope"` route, HTTP 204 or an empty 2xx body is accepted without JSON parsing (e.g. Cloudflare DELETE script). */
  readonly allowEmptyBody?: boolean;
  /** Whether envelope `result` must be present (`"required"`, default), may be omitted (`"optional"`), may be null/omitted (`"nullable"`), or must be null/omitted (`"null-or-absent"`). */
  readonly resultPresence?: "required" | "optional" | "nullable" | "null-or-absent";
  /** Structural invariant validated on non-null `result` payloads. */
  readonly resultShape?: GatekeeperResponseResultShape;
  readonly invalidLogMessage?: string;
  readonly invalidEvent?: string;
}

/** Declarative, pure-data OpenAPI schema transform compiled at build time into OpenAPI Overlay 1.0.0 actions. */
export type OpenApiSchemaTransform =
  | {
      readonly kind: "defineSchema";
      readonly name: string;
      readonly schema: Readonly<Record<string, unknown>>;
      readonly description: string;
    }
  | {
      readonly kind: "patchSchema";
      readonly target: string;
      readonly update?: Readonly<Record<string, unknown>>;
      readonly remove?: true;
      readonly description: string;
    }
  | {
      readonly kind: "omitSchemaFields";
      readonly sourceSchema: string;
      readonly targetSchema: string;
      readonly omitFields: readonly string[];
      readonly description: string;
      readonly schemaDescription?: string;
    }
  | {
      readonly kind: "rewriteDiscriminatedUnion";
      readonly sourceSchema: string;
      readonly targetSchema: string;
      readonly replaceVariants: Readonly<Record<string, string>>;
      readonly arrayWrapper?: string;
      readonly arrayDescription?: string;
      readonly description: string;
      readonly schemaDescription?: string;
    }
  | {
      readonly kind: "deriveWriteInputSchema";
      readonly sourceSchema: string;
      readonly targetSchema: string;
      readonly omitFields?: readonly string[];
      readonly stripReadOnlyOnSource?: boolean;
      readonly clearReadOnlyNestedFields?: readonly (readonly string[])[];
      readonly description: string;
      readonly schemaDescription?: string;
    }
  | {
      readonly kind: "retargetRef";
      readonly target: string;
      readonly schemaName: string;
      readonly description: string;
    }
  | {
      readonly kind: "removeOperationParameter";
      readonly path: string;
      readonly method: "get" | "post" | "put" | "patch" | "delete" | "head" | "options" | "trace";
      readonly parameterName: string;
      readonly parameterIn?: "query" | "header" | "path" | "cookie";
      readonly description: string;
    };

/** Optional group/operation rename overrides applied before `@cloudflare/forge` parsing. */
export interface ForgeNameBridgeSpec {
  readonly groupName?: string;
  readonly operationId?: string;
}

/** Upstream OpenAPI / Forge behavioral quirks declared on an operation. */
export interface GatekeeperOperationQuirks {
  readonly allowHidden?: boolean;
  readonly dynamicEvaluator?: string;
  readonly preflightQuote?: string;
  readonly readOnlyPostReason?: string;
}

/** Structural complexity bounds enforced on caller-supplied query filter trees. */
export interface GatekeeperConfinementFilterBounds {
  readonly maxDepth: number;
  readonly maxNodes: number;
}

/** Field-prefix alias rewritten or matched during confinement filtering. */
export interface GatekeeperConfinementFieldAlias {
  readonly stripPrefix: string;
}

/** Post-response row re-filtering policy for upstream APIs that ignore scope filters. */
export interface GatekeeperConfinementPostFilter {
  readonly rowField: string;
  readonly logEvent: string;
}

/** Operation mode restrictions when a Gatekeeper is bound to a single resource scope. */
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
 * Vendor-agnostic defense-in-depth resource scoping specification for APIs whose
 * upstream token scope is coarser than a bound Gatekeeper resource.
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
  readonly redactFilterErrors?: boolean;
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

/** How a redacted write-only value is displayed. */
export type GatekeeperWriteOnlyRedactionFormat = "length-only" | "constant";
/**
 * Request fields that carry secrets, and how a caller must treat them. This is
 * compile-time metadata: the flags do not hide anything by themselves, so an
 * action that accepts one of these fields has to redact it before staging.
 */
export interface GatekeeperWriteOnlyRedactionSpec {
  /** Dotted payload paths; `[]` matches array items and `*` matches any key. */
  readonly fields: readonly string[];
  readonly redactedFormat: GatekeeperWriteOnlyRedactionFormat;
  readonly redactInApprovalCard: true;
  readonly redactInLogsAndErrors: true;
  readonly neverReadBack: true;
}
/** The only accepted `writeOnlyRedaction` flags, with length-only previews. */
export const WRITE_ONLY_SECRET_DEFAULTS = Object.freeze({
  redactedFormat: "length-only",
  redactInApprovalCard: true,
  redactInLogsAndErrors: true,
  neverReadBack: true,
} as const) satisfies Omit<GatekeeperWriteOnlyRedactionSpec, "fields">;

/**
 * Declarative 3-outcome execution and retry policy for mutating operations under
 * `@gadgets/gatekeeper-kit/actions` (`ActionApplyError` vs retryable `Error` vs
 * `ActionOutcomeUnknownError`).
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
 * Conservative fail-closed `executionOutcome` preset for non-idempotent mutating
 * endpoints (claim before apply, never retry 5xx, classify HTTP 408 and post-dispatch
 * transport failures as `ActionOutcomeUnknownError`).
 */
export const NON_IDEMPOTENT_WRITE_OUTCOME = Object.freeze({
  claimBeforeApply: true,
  retryableHttpStatuses: Object.freeze([401, 429]),
  outcomeUnknownHttpStatuses: Object.freeze([408]),
  retry5xx: false,
  unknownOnPostDispatchTransportError: true,
  preDispatchRetryableStatuses: Object.freeze([401, 408, 429]),
  timeoutMs: 30_000,
}) satisfies GatekeeperExecutionOutcomeSpec;

/**
 * Explicit response projection for a read/dynamic operation whose upstream response
 * includes untyped binding-value or secret-bearing subtrees that must be omitted
 * before surfacing observations or building before/after snapshots.
 */
export interface GatekeeperResponseProjectionSpec {
  /** Dot-separated response field paths (supporting `[]` array wildcards and `*` map wildcards) omitted from decoded 2xx JSON responses. */
  readonly omitFields: readonly string[];
}

/** Provisional handle specification for `continue-with-simulation` staging operations. */
export interface GatekeeperProvisionalIdSpec {
  /** Prefix for minted provisional handles (e.g. `"prov:ver:"`). */
  readonly prefix: string;
}

/** Documented override for a settings field omitted from a destination OpenAPI write schema even though the live API accepts it. */
export interface GatekeeperVerifiedSpecOmission {
  /** Human-readable justification for why the destination endpoint accepts this field despite its OpenAPI omission. */
  readonly reason: string;
  /** Optional sibling operation in the same OpenAPI spec whose schema supplies the field's normalization rule. */
  readonly schemaFromWriteOperation?: string;
  /** Optional dot-path inside `schemaFromWriteOperation`'s request body. */
  readonly schemaPropertyPath?: string;
}

/** Declarative OpenAPI schema-intersection rule on `stateMapping.fullReplace`. */
export interface GatekeeperFullReplaceProjectionSource {
  /** Overlay operation key (`"METHOD /path"`) whose 200 response defines live settings. */
  readonly readOperation: string;
  /** Destination write operation key (`"METHOD /path"`) receiving the full-replace payload; defaults to the owning operation. */
  readonly writeOperation?: string;
  /** Optional dot-path inside the destination write request body holding the settings JSON (e.g. `"metadata"` for multipart uploads). */
  readonly writePropertyPath?: string;
  /** Payload fields explicitly modeled by dedicated action arguments (excluded from generic auto-carry). */
  readonly managedFields: readonly string[];
  /** Explicit overrides for fields verified to be accepted by the live destination endpoint despite omission in its OpenAPI schema. */
  readonly verifiedSpecOmissions?: Readonly<Record<string, GatekeeperVerifiedSpecOmission>>;
  /** Explicit documented exceptions for non-readonly read fields intentionally excluded from carry-forward. */
  readonly ignoredReadFields?: Readonly<Record<string, string>>;
  /** Explicit documented non-readonly read fields absent from the destination write schema that MUST remain flagged as unmodeled drops at runtime when populated. */
  readonly droppedReadFields?: Readonly<Record<string, string>>;
}

/** Per-branch object key/cardinality constraints compiled from a multi-branch OpenAPI object schema. */
export interface CompiledObjectBranchRule {
  /** Enum values this branch allows, by subkey, checked once an override is merged. */
  readonly subkeyValues?: Readonly<Record<string, readonly unknown[]>>;
  /** Overlapping `oneOf` siblings; a value that also matches one of these is invalid. */
  readonly excludes?: readonly CompiledObjectBranchRule[];
  readonly allowedSubkeys?: readonly string[];
  readonly requiredSubkeys?: readonly string[];
  readonly minProperties?: number;
  readonly maxProperties?: number;
}
/** Per-field JSON normalization rule compiled into `CompiledFullReplaceProjection.fieldRules`. */
export interface CompiledFullReplaceFieldRule {
  readonly required?: boolean;
  readonly omitEmptyString?: boolean;
  readonly omitEmptyObject?: boolean;
  readonly isSetArray?: boolean;
  readonly allowedSubkeys?: readonly string[];
  readonly readonlySubkeys?: readonly string[];
  readonly requiredSubkeys?: readonly string[];
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly objectBranches?: readonly CompiledObjectBranchRule[];
  readonly preserveNull?: boolean;
  readonly overridePreserveNull?: boolean;
  readonly nullableSubkeys?: readonly string[];
  readonly nonNullableSubkeys?: readonly string[];
  readonly preserveNullSubkeys?: boolean;
  readonly overrideNullableSubkeys?: readonly string[];
  readonly overrideNonNullableSubkeys?: readonly string[];
  readonly overridePreserveNullSubkeys?: boolean;
}

/** Build-time-compiled OpenAPI schema intersection emitted into the compiled catalog. */
export interface CompiledFullReplaceProjection {
  readonly autoCarryFields: readonly string[];
  readonly managedFields: readonly string[];
  readonly ignoredReadFields: readonly string[];
  readonly unreadableWriteFields: readonly string[];
  readonly fieldRules: Readonly<Record<string, CompiledFullReplaceFieldRule>>;
  readonly verifiedSpecOmissions?: Readonly<Record<string, string>>;
  readonly documentedIgnoredReadFields?: Readonly<Record<string, string>>;
  readonly droppedReadFields?: readonly string[];
  readonly documentedDroppedReadFields?: Readonly<Record<string, string>>;
}

/** Placeholder (provisional) ID and full-replace projection metadata for a mutating operation or variant. */
export interface GatekeeperStateMapping {
  readonly provisionalId?: GatekeeperProvisionalIdSpec;
  readonly fullReplace?: GatekeeperFullReplaceProjectionSource;
  readonly fallbackFullReplace?: readonly GatekeeperFullReplaceProjectionSource[];
}

/** Compiled state mapping: `fullReplace` sources plus the projections `projectFullReplaceSettings` runs. */
export interface CompiledStateMapping extends GatekeeperStateMapping {
  readonly fullReplaceProjection?: CompiledFullReplaceProjection;
  readonly fallbackFullReplaceProjections?: readonly CompiledFullReplaceProjection[];
}

/** Distinct `ActionKind` variant compiled for a single OpenAPI operation selected via `DynamicRiskEscalation.actionTagOverride`. */
export interface GatekeeperActionVariantSpec {
  readonly actionKind: MetadataActionKind;
  readonly delivery: ActionDeliveryMode;
  readonly risk: MetadataActionPolicyHints;
  readonly autoApprovable?: boolean;
  readonly description?: string;
  readonly stateMapping?: GatekeeperStateMapping;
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
    readonly responseCodecs?: readonly PayloadCodecKind[];
  };
  readonly actionKind?: MetadataActionKind;
  readonly delivery?: ActionDeliveryMode;
  readonly risk?: MetadataActionPolicyHints;
  readonly autoApprovable?: boolean;
  readonly variants?: Readonly<Record<string, GatekeeperActionVariantSpec>>;
  readonly forgeBridge?: ForgeNameBridgeSpec;
  readonly quirks?: GatekeeperOperationQuirks;
  /** Structural state-diff, provisional ID, and full-replace carry-forward metadata. */
  readonly stateMapping?: GatekeeperStateMapping;
  /** Defense-in-depth resource confinement policy when upstream token scope is coarser than a bound resource. */
  readonly confinement?: GatekeeperConfinementSpec;
  /** Declarative multipart/raw-bytes blob transport policy for upload/download operations. */
  readonly blobTransport?: GatekeeperBlobTransportSpec;
  /** Declarative 3-outcome execution and retry policy for write/dynamic operations. */
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  /** Secret request fields, declared so none goes unnoticed. The compiler checks this; nothing redacts them at runtime. */
  readonly writeOnlyRedaction?: GatekeeperWriteOnlyRedactionSpec;
  /** Declarative 2xx response validation shape compiled into the catalog. */
  readonly responseShape?: GatekeeperResponseShapeSpec;
  /** Explicit response-field omission policy enforced at L1 before returning decoded 2xx JSON responses. */
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
  readonly requiredOAuthScopes?: readonly string[];
  /**
   * Whether OpenAPI client type generation includes this operation in its client allowlist.
   * Defaults to `true` when `blobTransport` is absent, and `false` for `blobTransport` operations.
   */
  readonly openapiClient?: boolean;
}

/**
 * Read-only internal OpenAPI endpoint (e.g. account/user identity and picker listings)
 * included in generated OpenAPI client types and L1 response-shape validation, but never
 * exposed as an agent-callable Gatekeeper action.
 */
export interface PlatformClientOperationSpec {
  readonly key: string;
  readonly responseShape?: GatekeeperResponseShapeSpec;
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
}

/** Entry in `GatekeeperOverlayDocument.platformClientOperations`. */
export type PlatformClientOperationEntry = string | PlatformClientOperationSpec;

/** Compiled platform/picker operation metadata emitted into a Gatekeeper catalog. */
export interface CompiledPlatformClientOperation {
  readonly key: string;
  readonly httpMethod: string;
  readonly path: string;
  readonly responseShape?: GatekeeperResponseShapeSpec;
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
}

/** Root schema of a Gatekeeper policy config (`policy.config.ts`). */
export interface GatekeeperOverlayDocument {
  readonly overlay: string;
  readonly slices: Readonly<Record<string, SliceMetadataInput>>;
  readonly operations: Readonly<Record<string, GatekeeperOperationExtension>>;
  /**
   * Read-only internal OpenAPI endpoints (e.g. account/user identity and picker listings)
   * included in generated OpenAPI client types (never exposed as agent-callable actions).
   */
  readonly platformClientOperations?: readonly PlatformClientOperationEntry[];
  /**
   * Names of upstream `components.schemas` entries to mark with
   * `x-forge-sensitive: true` before Forge parsing (e.g. open/untyped map
   * schemas that accept secret material without upstream `x-sensitive` tags).
   */
  readonly sensitiveSchemas?: readonly string[];
  readonly schemaTransforms?: readonly OpenApiSchemaTransform[];
}

/** Unfilled policy blank sentinel emitted by `--scaffold`; compilation fails closed if any remain. */
export const POLICY_TODO = "__GATEKEEPER_POLICY_TODO__" as const;
/** Literal type of `POLICY_TODO`. */
export type PolicyTodo = typeof POLICY_TODO;

/** Defines a pure-data Gatekeeper policy config (`policy.config.ts`). */
export function defineGatekeeperPolicy(policy: GatekeeperOverlayDocument): GatekeeperOverlayDocument {
  return policy;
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
  readonly clampedByForgeConfirmation: boolean;
  readonly dynamicEvaluator?: string;
  readonly stateMapping?: CompiledStateMapping;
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
  readonly dtsSignature: string;
  readonly family: string;
  readonly slice: string;
  readonly methodName: string;
  readonly access: "read" | "write" | "dynamic";
  readonly dataExposure: MetadataActionPolicyHints["dataExposure"];
  readonly requestCodec?: PayloadCodecKind;
  readonly responseCodecs?: readonly PayloadCodecKind[];
  readonly actionTags: readonly string[];
  readonly quirks?: GatekeeperOperationQuirks;
  readonly stateMapping?: CompiledStateMapping;
  readonly confinement?: GatekeeperConfinementSpec;
  readonly blobTransport?: GatekeeperBlobTransportSpec;
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  /** Secret request fields, declared so none goes unnoticed. The compiler checks this; nothing redacts them at runtime. */
  readonly writeOnlyRedaction?: GatekeeperWriteOnlyRedactionSpec;
  readonly responseShape?: GatekeeperResponseShapeSpec;
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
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
  readonly compilerSha256?: string;
  readonly totalForgeGroups: number;
  readonly totalForgeMethods: number;
  readonly totalHiddenMethods: number;
  readonly totalConfirmationMethods: number;
  readonly overlaidOperations: number;
  readonly compiledActions: number;
  readonly compiledSlices: number;
}

/** Complete output produced by `@gadgets/gatekeeper-kit/policy-compiler`. */
export interface CompiledForgeCatalog {
  readonly provenance: ForgeCatalogProvenance;
  readonly slices: Readonly<Record<string, SliceMetadataSpec>>;
  readonly operations: Readonly<Record<string, CompiledOperationMetadata>>;
  readonly actions: Readonly<Record<string, CompiledActionPolicy>>;
  readonly platformOperations?: Readonly<Record<string, CompiledPlatformClientOperation>>;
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

/** Monotonic runtime escalation returned by callers to tighten a compiled action policy. */
export interface RuntimePolicyEscalation {
  readonly autoApprovable?: false;
  readonly policyHints?: Partial<MetadataActionPolicyHints>;
}

/** Output of a payload-aware `DynamicRiskEvaluator`. */
export type DynamicRiskEscalation = {
  readonly resolvedAccess?: "read" | "write" | undefined;
  readonly actionTagOverride?: string | undefined;
  readonly forbidAutoApprove?: boolean | undefined;
  readonly forceAwaitDecision?: boolean | undefined;
  readonly riskOverrides?: Partial<MetadataActionPolicyHints> | undefined;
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
  none: 0, additive: 1, modify: 2, destructive: 3,
};
const REVERSIBILITY_RANK: Record<NonNullable<MetadataActionPolicyHints["reversibility"]>, number> = {
  automatic: 0, manual: 1, irreversible: 2,
};
const BLAST_RADIUS_RANK: Record<NonNullable<MetadataActionPolicyHints["blastRadius"]>, number> = {
  item: 0, resource: 1, zone: 2, account: 3, organization: 4,
};
const COST_IMPACT_RANK: Record<NonNullable<MetadataActionPolicyHints["costImpact"]>, number> = {
  none: 0, metered: 1, purchase: 2, dynamic: 3,
};
const DATA_EXPOSURE_RANK: Record<NonNullable<MetadataActionPolicyHints["dataExposure"]>, number> = {
  none: 0, metadata: 1, content: 2, public: 3,
};

function maxByRank<T extends string>(base: T, candidate: T | undefined, rank: Record<T, number>): T {
  return candidate && rank[candidate] > rank[base] ? candidate : base;
}

/** Monotonically merges a runtime policy escalation onto a compiled base policy. */
export function escalatePolicyHints(
  base: MetadataActionPolicyHints,
  escalation?: Partial<MetadataActionPolicyHints>,
): MetadataActionPolicyHints {
  if (!escalation) return base;
  return {
    effect: maxByRank(base.effect ?? "modify", escalation.effect, EFFECT_RANK),
    reversibility: maxByRank(base.reversibility ?? "manual", escalation.reversibility, REVERSIBILITY_RANK),
    blastRadius: maxByRank(base.blastRadius ?? "resource", escalation.blastRadius, BLAST_RADIUS_RANK),
    costImpact: maxByRank(base.costImpact ?? "none", escalation.costImpact, COST_IMPACT_RANK),
    permissionChange: Boolean(base.permissionChange) || Boolean(escalation.permissionChange),
    dataExposure: maxByRank(base.dataExposure ?? "none", escalation.dataExposure, DATA_EXPOSURE_RANK),
  };
}

/** Returns `true` when structured risk hints cross the manual-approval floor. */
export function policyHintsRequireManualApproval(hints: Readonly<MetadataActionPolicyHints>): boolean {
  return (
    hints.effect === "destructive" ||
    hints.reversibility === "irreversible" ||
    hints.costImpact === "metered" ||
    hints.costImpact === "purchase" ||
    hints.costImpact === "dynamic" ||
    hints.permissionChange === true ||
    hints.dataExposure === "public"
  );
}

/** Checks whether granted OAuth scopes satisfy a slice's `dualScope` specification. */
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

/**
 * Bound policy resolver over a compiled `x-gatekeeper` catalog. Direct tag lookups (`resolveActionPolicy`,
 * `resolveActionPolicyHints`) and `evaluateCompiledOperationPolicy` monotonically combine the owning operation's
 * primary action constraints (`autoApprovable`, `delivery`, `policyHints`, Forge confirmation, `dynamicEvaluator`)
 * with variant actions and fail closed if the operation is missing or does not declare the requested tag.
 */
export interface PolicyCatalogResolver {
  getCompiledSlice(sliceId: string): SliceMetadataSpec | undefined;
  getCompiledOperation(opKey: string): CompiledOperationMetadata | undefined;
  getCompiledActionPolicy(tag: string): CompiledActionPolicy;
  resolveActionPolicy(tag: string, escalation?: RuntimePolicyEscalation): ResolvedActionSpec;
  resolveActionPolicyHints(tag: string, escalation?: Partial<MetadataActionPolicyHints>): MetadataActionPolicyHints;
  evaluateCompiledOperationPolicy(
    operation: CompiledOperationMetadata | undefined,
    payload: Readonly<Record<string, unknown>>,
    evaluators?: Readonly<Record<string, DynamicRiskEvaluator>>,
  ): OperationPolicyResolution;
}

/** Evaluates effective runtime policy for an overlaid OpenAPI operation + payload, monotonically enforcing primary constraints on variants and failing closed on missing policy or evaluator errors. */
export function evaluateOperationPolicy(
  actions: Readonly<Record<string, CompiledActionPolicy>>,
  operation: CompiledOperationMetadata | undefined,
  payload: Readonly<Record<string, unknown>> = {},
  evaluators: Readonly<Record<string, DynamicRiskEvaluator>> = {},
): OperationPolicyResolution {
  const failClosed = (
    reason: string,
    primary?: CompiledActionPolicy,
    overrides?: Partial<MetadataActionPolicyHints>,
  ): OperationPolicyResolution => ({
    effectiveAccess: "write",
    ...(primary ? { actionKind: { tag: primary.tag, label: primary.label } } : {}),
    autoApprovable: false,
    delivery: "await-decision",
    policyHints: escalatePolicyHints(FAIL_CLOSED_POLICY_HINTS, overrides),
    escalationReason: reason,
  });

  if (!operation) {
    return failClosed("Operation is not present in the compiled Gatekeeper catalog; failing closed.");
  }
  const hasForgeConfirmation = operation.confirmation !== undefined;
  const primaryTag = operation.actionTags[0];
  const primaryPolicy = primaryTag && Object.hasOwn(actions, primaryTag) ? actions[primaryTag] : undefined;
  const evaluatorName = operation.quirks?.dynamicEvaluator ?? primaryPolicy?.dynamicEvaluator;
  let escalation: DynamicRiskEscalation | undefined;
  if (evaluatorName !== undefined) {
    if (evaluatorName.trim().length === 0) {
      return failClosed("Operation declares a blank dynamicEvaluator; failing closed.", primaryPolicy);
    }
    const evaluator = Object.hasOwn(evaluators, evaluatorName) ? evaluators[evaluatorName] : undefined;
    if (typeof evaluator !== "function") {
      return failClosed(
        `Required dynamic evaluator "${evaluatorName}" is missing from evaluator registry; failing closed.`,
        primaryPolicy,
      );
    }
    try {
      escalation = evaluator(payload, operation);
    } catch {
      return failClosed(`Dynamic evaluator "${evaluatorName}" threw unexpectedly; failing closed.`, primaryPolicy);
    }
  }

  const baseReadPolicyHints: MetadataActionPolicyHints = {
    effect: "none",
    reversibility: "automatic",
    blastRadius: "item",
    costImpact: "none",
    permissionChange: false,
    dataExposure: operation.dataExposure,
  };
  const httpMethodUpper = operation.httpMethod.toUpperCase();
  const hasReadOnlyPostOptIn =
    httpMethodUpper === "POST" &&
    typeof operation.quirks?.readOnlyPostReason === "string" &&
    operation.quirks.readOnlyPostReason.trim().length > 0;
  const httpMethodPermitsRead = httpMethodUpper === "GET" || hasReadOnlyPostOptIn;

  if (operation.access === "read") {
    if (hasForgeConfirmation) {
      return failClosed("Operation declares upstream confirmation and cannot short-circuit as a read; failing closed.");
    }
    if (evaluatorName !== undefined) {
      return failClosed(
        escalation?.reason ??
          `Operation declares quirks.dynamicEvaluator "${evaluatorName}" and cannot short-circuit as a read; failing closed.`,
        primaryPolicy,
        escalation?.riskOverrides,
      );
    }
    if (!httpMethodPermitsRead) {
      return failClosed(
        httpMethodUpper === "POST"
          ? `Read operation "${operation.key}" uses HTTP POST without quirks.readOnlyPostReason and cannot short-circuit as a read; failing closed.`
          : `Read operation "${operation.key}" uses HTTP ${httpMethodUpper} and cannot short-circuit as a read; failing closed.`,
        primaryPolicy,
        baseReadPolicyHints,
      );
    }
    if (policyHintsRequireManualApproval(baseReadPolicyHints)) {
      return failClosed(
        `Read operation "${operation.key}" crosses the manual-approval risk floor (dataExposure="${operation.dataExposure}") and cannot short-circuit as a read; failing closed.`,
        primaryPolicy,
        baseReadPolicyHints,
      );
    }
    return { effectiveAccess: "read", autoApprovable: true, delivery: "continue-with-simulation", policyHints: baseReadPolicyHints };
  }

  const escalatedReadPolicyHints = escalatePolicyHints(baseReadPolicyHints, escalation?.riskOverrides);
  if (
    escalation?.resolvedAccess === "read" &&
    (policyHintsRequireManualApproval(escalatedReadPolicyHints) ||
      (escalation.riskOverrides?.effect !== undefined && escalation.riskOverrides.effect !== "none") ||
      (escalation.riskOverrides?.reversibility !== undefined && escalation.riskOverrides.reversibility !== "automatic"))
  ) {
    return failClosed(
      escalation.reason
        ? `${escalation.reason} (dynamic evaluator returned contradictory read verdict with write escalation; failing closed)`
        : "Dynamic evaluator returned contradictory read verdict with write escalation; failing closed.",
      primaryPolicy,
      escalation.riskOverrides,
    );
  }

  const dynamicReadBlocked =
    hasForgeConfirmation || escalation?.forbidAutoApprove === true || escalation?.forceAwaitDecision === true;

  if (operation.access === "dynamic") {
    if (escalation?.resolvedAccess === "read" && !httpMethodPermitsRead) {
      const methodReason =
        httpMethodUpper === "POST"
          ? `Dynamic operation "${operation.key}" uses HTTP POST without quirks.readOnlyPostReason and cannot short-circuit as a read; failing closed.`
          : `Dynamic operation "${operation.key}" uses HTTP ${httpMethodUpper} and cannot short-circuit as a read; failing closed.`;
      return failClosed(
        escalation.reason ? `${escalation.reason} (${methodReason})` : methodReason,
        primaryPolicy,
        escalation.riskOverrides,
      );
    }
    if (escalation?.resolvedAccess === "read" && escalation.actionTagOverride !== undefined) {
      return failClosed(
        `Dynamic evaluator returned contradictory resolvedAccess "read" with actionTagOverride "${escalation.actionTagOverride}" on operation "${operation.key}"; failing closed.`,
        primaryPolicy,
        escalation.riskOverrides,
      );
    }
    if (escalation?.resolvedAccess === "read" && !dynamicReadBlocked) {
      return {
        effectiveAccess: "read",
        autoApprovable: true,
        delivery: "continue-with-simulation",
        policyHints: escalatedReadPolicyHints,
        ...(escalation.reason ? { escalationReason: escalation.reason } : {}),
      };
    }
    if (!primaryPolicy) {
      return failClosed(
        escalation?.reason ?? "Dynamic operation lacked a compiled action policy; failing closed.",
        undefined,
        escalation?.riskOverrides,
      );
    }
  }

  if (!primaryPolicy) {
    return failClosed(`Write operation "${operation.key}" has no compiled action policy; failing closed.`);
  }

  let overridePolicy: CompiledActionPolicy | undefined;
  if (escalation?.actionTagOverride !== undefined) {
    if (!operation.actionTags.includes(escalation.actionTagOverride)) {
      return failClosed(
        `Dynamic evaluator returned undeclared actionTagOverride "${escalation.actionTagOverride}" not compiled on operation "${operation.key}"; failing closed.`,
        primaryPolicy,
        escalation.riskOverrides,
      );
    }
    const resolvedOverride = Object.hasOwn(actions, escalation.actionTagOverride)
      ? actions[escalation.actionTagOverride]
      : undefined;
    if (!resolvedOverride) {
      return failClosed(
        `Dynamic evaluator returned missing actionTagOverride "${escalation.actionTagOverride}"; failing closed.`,
        primaryPolicy,
        escalation.riskOverrides,
      );
    }
    overridePolicy = resolvedOverride;
  }

  const activePolicy = overridePolicy ?? primaryPolicy;
  const combinedPolicyHints = overridePolicy
    ? escalatePolicyHints(primaryPolicy.policyHints, overridePolicy.policyHints)
    : primaryPolicy.policyHints;
  const mergedPolicyHints = escalatePolicyHints(combinedPolicyHints, escalation?.riskOverrides);
  const requiresForgeConfirmation =
    hasForgeConfirmation || primaryPolicy.forgeRequiresConfirmation || (overridePolicy?.forgeRequiresConfirmation ?? false);
  const blockedReadShortCircuit =
    operation.access === "dynamic" && dynamicReadBlocked && escalation?.resolvedAccess === "read";
  const unclassifiedEvaluator = evaluatorName !== undefined && escalation?.resolvedAccess !== "write";

  const delivery: ActionDeliveryMode =
    blockedReadShortCircuit ||
    unclassifiedEvaluator ||
    primaryPolicy.delivery === "await-decision" ||
    overridePolicy?.delivery === "await-decision" ||
    escalation?.forceAwaitDecision
      ? "await-decision"
      : "continue-with-simulation";

  const autoApprovable =
    !requiresForgeConfirmation &&
    !policyHintsRequireManualApproval(mergedPolicyHints) &&
    !unclassifiedEvaluator &&
    primaryPolicy.autoApprovable &&
    (overridePolicy ? overridePolicy.autoApprovable : true) &&
    !escalation?.forbidAutoApprove;

  const escalationReason =
    escalation?.reason ??
    (hasForgeConfirmation && operation.access === "dynamic" && escalation?.resolvedAccess === "read"
      ? "Operation declares upstream confirmation and cannot short-circuit as a read."
      : blockedReadShortCircuit
        ? escalation?.forbidAutoApprove === true
          ? "Dynamic evaluator requested manual review and cannot short-circuit as a read."
          : "Dynamic evaluator forced await-decision and cannot short-circuit as a read."
        : unclassifiedEvaluator
          ? operation.access === "dynamic"
            ? "Dynamic evaluator did not classify the operation as read or write; requiring manual approval."
            : escalation?.resolvedAccess === "read"
              ? 'Dynamic evaluator returned non-write verdict ("read") for write operation; requiring manual approval.'
              : 'Dynamic evaluator did not confirm resolvedAccess: "write"; requiring manual approval.'
          : undefined);

  return {
    effectiveAccess: "write",
    actionKind: { tag: activePolicy.tag, label: activePolicy.label },
    autoApprovable,
    delivery,
    policyHints: mergedPolicyHints,
    ...(escalationReason ? { escalationReason } : {}),
  };
}

/**
 * Creates a fail-closed policy resolver bound to compiled `slices`, `operations`, `actions`, and optional `evaluators`.
 * Direct tag lookups (`resolveActionPolicy`, `resolveActionPolicyHints`) and `evaluateCompiledOperationPolicy`
 * enforce any owning operation's stricter primary action constraints monotonically on variant actions.
 */
export function createPolicyCatalogResolver(tables: PolicyCatalogTables): PolicyCatalogResolver {
  const defaultEvaluators = tables.evaluators ?? {};
  function getCompiledActionPolicy(tag: string): CompiledActionPolicy {
    const policy = Object.hasOwn(tables.actions, tag) ? tables.actions[tag] : undefined;
    if (!policy) throw new Error(`ActionKind "${tag}" is missing from the compiled Gatekeeper catalog; failing closed.`);
    return policy;
  }
  function resolveActionContext(tag: string) {
    const base = getCompiledActionPolicy(tag);
    const operation = Object.hasOwn(tables.operations, base.operationKey) ? tables.operations[base.operationKey] : undefined;
    const missingOrUndeclared = !operation || !operation.actionTags.includes(base.tag);
    const primaryTag = operation?.actionTags[0];
    const primary = primaryTag !== undefined && primaryTag !== base.tag ? getCompiledActionPolicy(primaryTag) : undefined;
    const merged = primary ? escalatePolicyHints(primary.policyHints, base.policyHints) : base.policyHints;
    const combinedBaseHints = missingOrUndeclared ? escalatePolicyHints(FAIL_CLOSED_POLICY_HINTS, merged) : merged;
    return { base, operation, primary, missingOrUndeclared, combinedBaseHints };
  }
  return {
    getCompiledSlice: (sliceId) => (Object.hasOwn(tables.slices, sliceId) ? tables.slices[sliceId] : undefined),
    getCompiledOperation: (opKey) => (Object.hasOwn(tables.operations, opKey) ? tables.operations[opKey] : undefined),
    getCompiledActionPolicy,
    resolveActionPolicy(tag, escalation) {
      const { base, operation, primary, missingOrUndeclared, combinedBaseHints } = resolveActionContext(tag);
      const requiresDynamicEval = operation?.access === "dynamic" || (operation?.quirks?.dynamicEvaluator ?? base.dynamicEvaluator ?? primary?.dynamicEvaluator) !== undefined;
      const requiresForgeConfirmation = operation?.confirmation !== undefined || base.forgeRequiresConfirmation || (primary?.forgeRequiresConfirmation ?? false);
      const policyHints = escalatePolicyHints(combinedBaseHints, escalation?.policyHints);
      return {
        kind: { tag: base.tag, label: base.label },
        autoApprovable: !missingOrUndeclared && !requiresDynamicEval && !requiresForgeConfirmation && !policyHintsRequireManualApproval(policyHints) && escalation?.autoApprovable !== false && base.autoApprovable && (primary?.autoApprovable ?? true),
        delivery: missingOrUndeclared || requiresDynamicEval || base.delivery === "await-decision" || primary?.delivery === "await-decision" ? "await-decision" : base.delivery,
        policyHints,
      };
    },
    resolveActionPolicyHints: (tag, escalation) => escalatePolicyHints(resolveActionContext(tag).combinedBaseHints, escalation),
    evaluateCompiledOperationPolicy: (operation, payload = {}, evaluators = defaultEvaluators) => evaluateOperationPolicy(tables.actions, operation, payload, evaluators),
  };
}
