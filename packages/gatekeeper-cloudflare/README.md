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
   - `getScriptContent({ versionId })` fetches any historical or provisional staged version (`GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules`), while `getScriptContent()` returns the active (or staged) script source.
   - `getSubdomain()` enriches `{ enabled, previewsEnabled }` with `{ url, previewUrlSuffix }` from Worker metadata without extra OAuth scopes.
   - All read methods fold pending in-session mutations (`continue-with-simulation`) so single-turn Code Mode scripts observe staged versions, promoted settings/bindings, deployments, subdomain toggles, secrets, and script deletions before human approval.
2. **Stage immutable code at 0% traffic (`uploadVersion`):**
   - Calls `POST /accounts/{account_id}/workers/scripts/{script_name}/versions` (`multipart/form-data`), automatically falling back to `POST /accounts/{account_id}/workers/workers/{worker_id}/versions` (`content_base64`) for newly created 0-version Workers.
   - Accepts explicit non-secret `bindings?: WorkerBindingInput[]` (`plain_text`, `json`, `kv_namespace`, `d1`, `r2_bucket`, `service`, `durable_object_namespace`, `ratelimit`, `queue`, `hyperdrive`, `ai`, `vectorize`, `analytics_engine`, `browser`, `images`, `version_metadata`, etc.) while rejecting secret bindings in favor of `putSecret`.
   - Preserves existing Worker bindings (`keepBindings: true`) and auto-carries all OpenAPI-intersected writable version settings (`compatibility_date`, `compatibility_flags`, `usage_model`, `limits`, `placement`, `cache_options`, and any future OpenAPI-writable settings) via `stateMapping.fullReplace` compiled at build time from `GET /settings` & `POST /versions`.
   - Uses `delivery: "continue-with-simulation"` so agents can inspect and chain `uploadVersion` -> `deployVersion(provisionalVersionId)` -> `setSubdomain` in one Code Mode turn.
   - Evaluated at runtime by the `worker-version-upload` dynamic evaluator and `src/state-diff-core.ts` generic `terraform plan`-style JSON diffing:
     - **Code-only upload** preserving bindings and live settings -> `worker.version.upload` (low risk, eligible for optional user-configured auto-approval; 0% live traffic).
     - **Config/binding override or non-round-trippable live field** (`keepBindings: false`, explicit `bindings`, `compatibilityDate`, `compatibilityFlags`, `usageModel`, `settings` overrides/null clears, or non-round-trippable live fields such as `containers`, `assets`, `migrations`, or newly introduced upstream fields) -> escalates monotonically to `worker.version.upload_config` (`autoApprovable: false`, `forbidAutoApprove: true`), forcing human approval with an exact `terraform plan`-style JSON state diff.
3. **Shift production traffic (`deployVersion` / `rollbackDeployment`) & `workers.dev` routing (`setSubdomain`):**
  - Supports 100% rollouts, canary percentage splits (e.g. 90% / 10%), placeholder version IDs (`prov:ver:*`) chained from `uploadVersion`, and instant rollbacks.
   - `setSubdomain({ enabled, previewsEnabled })` toggles the Worker's `workers.dev` route and preview URLs (`autoApprovable: false`, `continue-with-simulation`).
   - Always pauses for human approval (`autoApprovable: false`), rendering the exact version split, state diff, and deployment message in the approval card.
   - Live mutations run a client-side **pre-apply optimistic lock check** (SHA-256 snapshot hash re-verified right before writing) so out-of-band Worker changes abort instead of silently overwriting.
4. **Secrets & script lifecycle (`putSecret`, `deleteSecret`, `deleteScript`) & Worker creation:**
   - `createWorker` provisions new Workers with `{ observability: { enabled: true } }` by default (`workers-scripts.admin` incremental scope) so Workers Observability works out of the box.
   - Always pause for human approval (`autoApprovable: false`); `putSecret` and `deleteSecret` use `continue-with-simulation` so pending secret names are reflected in `listSecrets()` and `getSettings()` before approval.
   - Secret values are never echoed in read responses, logs, or approval cards.
   - `deleteSecret` and `deleteScript` carry upstream `x-forge-require-confirmation` from Cloudflare's OpenAPI spec, which `compile-cf-metadata.ts` clamps fail-closed (`autoApprovable: false`, `clampedByForgeConfirmation: true`).

## Build Pipelines

1. **Type-only OpenAPI client (`@gadgets/gatekeeper-kit/http`):**
   - `openapi-operations.jsonl` lists the 21 allowlisted JSON endpoints; `pnpm --filter @gadgets/cloudflare-gatekeeper run generate:openapi -- <path-to-cloudflare-openapi.json>` applies `overlays/openapi.overlay.json` and emits zero-runtime-byte `src/openapi/index.d.ts` via `gatekeeper-openapi-schema` against the SHA-256-pinned `cloudflare/api-schemas` `openapi.json`, with default `mode: "read"` runtime enforcement on read clients.
   - `cfApiFetch` / `cfApiFetchRawBytes` (`src/platform-api.ts`) are kept solely for the `multipart/form-data` upload endpoint (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`) and the multipart/JS script download endpoint (`GET /accounts/{account_id}/workers/scripts/{script_name}`).
2. **Forge runtime safety catalog & configurator UIs (`@cloudflare/forge@0.4.0`):**
  - `overlays/cf-gatekeeper.policy.json` declares the 3 capability slices (`account-observability`, `worker-observability`, `worker-script`), 22 OpenAPI operations, 11 Gatekeeper actions, declarative resource lifecycle specs (URL templates, create-once idempotency guards/receipts, state transitions, incremental OAuth scope tiers), and all 4 configurator UIs.
   - `pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata -- <path-to-cloudflare-openapi.json>` compiles `@cloudflare/forge` metadata into pure-ASCII `src/metadata/generated/cf-catalog.ts` and all 4 self-contained `src/configurator/*.tsx` pickers with fail-closed confirmation, hidden-endpoint, lifecycle, and configurator validation guards.

## OAuth Client Scope Allowlist & Observer Verification

- **Pre-deploy OAuth client allowlist:** Before deploying, ensure the Cloudflare Dashboard OAuth client's scope allowlist includes `workers-observability.read`, `workers-scripts.metadata_read`, `workers-scripts.edit`, and `workers-scripts.admin` (alongside the base `offline_access`, `aig.read`, `aig.run`, `user-details.read`, and `account-settings.read` scopes). `workers-scripts.metadata_read` includes `com.cloudflare.edge.worker.script.analytics.read` so per-Worker IAM users can read Worker telemetry without granting script source access.
- **Observability collaborator sharing:** Every read through an account or Worker observability binding reports `account/<accountId>`. Both `addObserver` (live, uncached) and `verifyObserverAccess` (cached per account: 15m allow, 15s deny) verify account-wide access via `GET /accounts/<accountId>/workers/observability/queries?perPage=5` followed by `POST /accounts/<accountId>/workers/observability/telemetry/keys` (`limit: 1`). Worker-only collaborator sharing remains deferred until Cloudflare exposes a public, read-only per-Worker telemetry authorization endpoint.
