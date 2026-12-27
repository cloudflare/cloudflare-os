// Types for what a gatekeeper has to say about an API itself, because its description does not.

/** Canonical upstream HTTP/API error categories. */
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

/** Provider-specific numeric error code classification rule. */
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

/** Runtime type check for a single field inside a JSON envelope `result` object. */
export type GatekeeperResponseFieldType =
  | "string"
  | "non-empty-string"
  | "uuid"
  | "boolean"
  | "number"
  | "object"
  | "array";

/** Structural invariant checked on a 2xx JSON envelope `result` payload. */
export type GatekeeperResponseResultShape =
  | { readonly kind: "array" }
  | {
      readonly kind: "object";
      readonly requiredFields?: readonly string[];
      readonly fieldTypes?: Readonly<Record<string, GatekeeperResponseFieldType>>;
      readonly fieldPatterns?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "string" | "boolean" | "number" | "any" };

/** What a 2xx reply must look like before its caller sees it. */
export interface GatekeeperResponseShapeSpec {
  /** Whether envelope `result` must be present (`"required"`, default) or may be omitted (`"optional"`). */
  readonly resultPresence?: "required" | "optional";
  /** Structural invariant validated on `result`. */
  readonly resultShape?: GatekeeperResponseResultShape;
}

/** One group of routes and its error advice. */
export interface SliceMetadataSpec {
  readonly id: string;
  readonly title: string;
  readonly remediation?: SliceRemediationMetadata;
}

/** What a client must know about a route, keyed by "METHOD /path". */
export interface OperationRoute {
  readonly slice: string;
  /** Set only where the method misleads. Otherwise a GET reads and anything else writes. */
  readonly access?: "read" | "write" | "dynamic";
  /**
   * Whether an agent's write waits for a person every time, or can follow the Workshop's auto-approval
   * rules. A gadget whose code the user accepted applies its writes either way.
   */
  readonly approval?: "person" | "automatic";
  readonly responseShape?: GatekeeperResponseShapeSpec;
  /** `false` when the call goes through another client. */
  readonly openapiClient?: false;
}

/** A read that belongs to no slice, such as sign-in identity. */
export type PlatformRoute = Pick<OperationRoute, "responseShape">;
