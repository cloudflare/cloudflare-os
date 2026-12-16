# Cloudflare Gatekeeper

 Cloudflare Gatekeeper gives AI agents capability-scoped access to individual Cloudflare Workers -- pairing read-only **Workers Observability** with safe, two-step **Workers Deploy** (`uploadVersion` -> `deployVersion` / `rollbackDeployment`, plus secrets, settings, and greenfield Worker creation) without ever exposing account credentials or making unapproved production traffic shifts.

## Capabilities

| Capability | Resource URL | Auth | Operations |
| --- | --- | --- | --- |
| **Account Observability** | `dash.cloudflare.com/:accountId/workers-and-pages/observability` | Dashboard OAuth (`workers-observability.read`, `workers-scripts.metadata_read`; legacy `workers-observability.read`-only grants still accepted) | Read-only logs, invocations, metrics, and traces across an account |
| **Worker Observability** | `dash.cloudflare.com/:accountId/workers/services/view/:workerName/production/observability` | Dashboard OAuth (`workers-observability.read`, `workers-scripts.metadata_read` for per-Worker IAM) | Read-only logs, invocations, metrics, and traces for one Worker |
| **Worker Script (Workers Deploy & Create)** | `dash.cloudflare.com/:accountId/workers/services/view/:scriptName` | Dashboard OAuth (`workers-scripts.metadata_read`, `workers-scripts.edit`; incremental `workers-scripts.admin` for create/delete) | Create a new Worker, inspect settings/subdomain/versions/deployments/secret names, upload immutable versions at 0% traffic, deploy percentage traffic splits or rollbacks, manage secrets, delete Worker |
## Two-Step Workers Deploy & Runtime Safety (`@cloudflare/forge`)

Rather than blindly overwriting live production code, `CloudflareWorkerScriptGatekeeper` enforces Cloudflare's two-step **Versions -> Gradual Deployments** workflow driven directly by `@cloudflare/forge` compile-time metadata (`src/metadata/generated/cf-catalog.ts`) and runtime dynamic evaluation (`src/metadata/evaluators.ts`):
1. **Read immediately (`getScriptContent`, `getSettings`, `getSubdomain`, `listVersions`, `getVersion`, `listDeployments`, `listSecrets`):**
   - Runs immediately after verifying collaborator access (`verifyObserverAccess` fails closed on 5xx/transport errors). Secret values are never returned.
   - `getScriptContent({ versionId })` fetches any historical version (`GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules`), while `getScriptContent()` reads the latest uploaded version even at 0% traffic. Callers inspecting live production code should pass the version UUID from `listDeployments()` explicitly.
   - `getSubdomain()` enriches `{ enabled, previewsEnabled }` with `{ url, previewUrlSuffix }` from Worker metadata without extra OAuth scopes.
   - All read methods read live Cloudflare state directly, and a single-pending-mutation guard prevents staging conflicting mutations while an approval is pending.
2. **Stage immutable code at 0% traffic (`uploadVersion`):**
   - Dispatches `POST /accounts/{account_id}/workers/workers/{worker_id}/versions` (`content_base64`) for newly created 0-version Workers and `POST /accounts/{account_id}/workers/scripts/{script_name}/versions` (`multipart/form-data`) for version uploads.
   - Accepts explicit non-secret `bindings?: WorkerBindingInput[]` (`plain_text`, `json`, `kv_namespace`, `d1`, `r2_bucket`, `service`, `durable_object_namespace`, `ratelimit`, `queue`, `hyperdrive`, `ai`, `vectorize`, `analytics_engine`, `browser`, `images`, `version_metadata`, etc.) while rejecting secret bindings in favor of `putSecret`.
   - Preserves Worker bindings (`keepBindings: true`) and carries live version settings (`compatibility_date`, `compatibility_flags`, `usage_model`, `limits`, `placement`, etc.) from the latest uploaded version.
   - Evaluated at runtime by the `worker-version-upload` dynamic evaluator (`src/metadata/evaluators.ts`):
     - **Code-only upload** preserving bindings and live settings with preview URLs verified disabled -> `worker.version.upload` (low risk, eligible for optional user-configured auto-approval; 0% live traffic).
     - **Config/binding override, preview URLs enabled/unknown, or alias update** (`keepBindings: false`, explicit `bindings`, `compatibilityDate`, `compatibilityFlags`, `usageModel`, `settings` overrides, `alias`/`workers/alias`, or active/unverified `workers.dev` preview URLs) -> escalates monotonically to `worker.version.upload_config` (`autoApprovable: false`, `forbidAutoApprove: true`), forcing human approval.
3. **Shift production traffic (`deployVersion` / `rollbackDeployment`) & `workers.dev` routing (`setSubdomain`):**
   - Supports 100% rollouts, canary percentage splits (e.g. 90% / 10%), and instant rollbacks.
   - `setSubdomain({ enabled, previewsEnabled })` toggles the Worker's `workers.dev` route and preview URLs (`autoApprovable: false`).
   - Always pauses for human approval (`autoApprovable: false`), rendering the exact version split and deployment message in the approval card.
   - Live mutations run a client-side **pre-apply baseline verification** (`verifyLiveBaselineUnchanged`) so out-of-band Worker version/deployment/secret changes abort instead of silently overwriting.
4. **Secrets & script lifecycle (`putSecret`, `deleteSecret`, `deleteScript`) & Worker creation:**
   - `createWorker` provisions new Workers with `{ observability: { enabled: true } }` by default (`workers-scripts.admin` incremental scope) so Workers Observability works out of the box.
   - Always pause for human approval (`autoApprovable: false`, `delivery: "await-decision"` for `putSecret`/`deleteSecret`); pending secret values are encrypted at rest with an expiring `UserAccount` wrapping key lease removed from live KV on apply, reject, or expiry (note: Durable Object SQLite PITR retains historical snapshots for Cloudflare's retention window, so key removal provides live lease expiry rather than cryptographic erasure of PITR backups).
   - Secret values are never echoed in read responses, logs, or approval cards. For pre-existing sensitive credentials that should not appear in model transcripts, prefer setting them directly in the Cloudflare Dashboard or via `wrangler secret put`.
   - `deleteSecret` and `deleteScript` carry upstream `x-forge-require-confirmation` from Cloudflare's OpenAPI spec, which `compile-cf-metadata.ts` clamps fail-closed (`autoApprovable: false`, `clampedByForgeConfirmation: true`).

## Build Pipelines

1. **Type-only OpenAPI client (`@gadgets/gatekeeper-kit/http`):**
   - `pnpm --filter @gadgets/cloudflare-gatekeeper run generate:openapi` (optionally passing `<path-to-cloudflare-openapi.json>` or `CF_OPENAPI_PATH`) derives the JSON REST allowlist directly from `policy.config.ts` (`platformClientOperations` + `operations` where `openapiClient` resolves to `true`, skipping `blobTransport` and `openapiClient: false` endpoints), applies `overlays/openapi.overlay.json`, and emits zero-runtime-byte `src/openapi/index.d.ts` via `gatekeeper-openapi-schema` against the SHA-256-pinned `cloudflare/api-schemas` `openapi.json`, with default `mode: "read"` runtime enforcement on read clients.
   - `cfApiFetch` / `cfApiFetchRawBytes` (`src/platform-api.ts`) are kept solely for the `multipart/form-data` upload endpoint (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`) and the multipart/JS script download endpoint (`GET /accounts/{account_id}/workers/scripts/{script_name}`).
2. **Forge runtime safety catalog (`@cloudflare/forge@0.4.0`):**
   - `policy.config.ts` (pure-data TypeScript via `defineGatekeeperPolicy(...)`, mirroring `cloudflare.config.ts`) declares only security & runtime policy invariants OpenAPI lacks: the 3 capability slices (`account-observability`, `worker-observability`, `worker-script`), 23 OpenAPI operations, 16 Gatekeeper actions, and declarative resource lifecycle specs (URL templates, create-once idempotency guards/receipts, state transitions, incremental OAuth scope tiers). Configurator UIs (`src/configurator/*.tsx`) and error remediation copy (`src/metadata/remediation.ts`) are maintained directly in TypeScript outside `policy.config.ts`.
   - `pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata` runs OpenAPI pre-Forge spec prep (`x-sensitive` mirroring, invalid hidden-op skipping, dual-scoped `/{account_or_zone}/{account_or_zone_id}` route repair, and `x-fern-audiences` non-SDK guards) and compiles `@cloudflare/forge` metadata into pure-ASCII `src/metadata/generated/cf-catalog.ts` with fail-closed confirmation, hidden-endpoint, pure-data, `POLICY_TODO`, and lifecycle validation guards. Use `pnpm --filter @gadgets/cloudflare-gatekeeper run scaffold:policy` to scaffold fail-closed blanks for new operations.

## OAuth Client Scope Allowlist & Observer Verification

- **Pre-deploy OAuth client allowlist:** Before deploying, ensure the Cloudflare Dashboard OAuth client's scope allowlist includes `workers-observability.read`, `workers-scripts.metadata_read`, `workers-scripts.edit`, and `workers-scripts.admin` (alongside the base `offline_access`, `aig.read`, `aig.run`, `user-details.read`, and `account-settings.read` scopes). `workers-scripts.metadata_read` includes `com.cloudflare.edge.worker.script.analytics.read` so per-Worker IAM users can read Worker telemetry without granting script source access.
- **Observability collaborator sharing:** Every read through an account or Worker observability binding reports `account/<accountId>`. Both `addObserver` (live, uncached) and `verifyObserverAccess` (cached per account: 15m allow, 15s deny) verify account-wide access via `GET /accounts/<accountId>/workers/domains` followed by `POST /accounts/<accountId>/workers/observability/telemetry/keys` (`limit: 1`). Worker-only collaborator sharing remains deferred until Cloudflare exposes a public, read-only per-Worker telemetry authorization endpoint.
- **Error sanitization:** Raw provider `errors[].message` prose is discarded before logging or throwing; only HTTP status, Cloudflare numeric error codes, and gatekeeper-authored remediation text cross the boundary.
