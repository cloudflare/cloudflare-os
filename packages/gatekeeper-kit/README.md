# `@gadgets/gatekeeper-kit`

Shared building blocks for gatekeeper connect flows, credentials, actions, observations, cursors,
caching, and simulation. These modules replace security-sensitive plumbing that gatekeepers had
implemented separately.

The kit provides a pragmatic baseline for common gatekeeper behavior. Provider-specific or esoteric
behavior can use the canonical TypeScript interfaces directly while retaining whichever leaf
modules still fit.

## Current scope

Only Layer 1 is shipped: independent leaf modules exposed through package subpaths. Import them à la
carte; none requires a gatekeeper assembly.

Layer 2, including `KitUserAccountBase`, `KitVendorBase`, and `KitGatekeeperBase`, remains a proposal
in [`plans/gatekeeper-kit.md`](../../plans/gatekeeper-kit.md). No gatekeeper consumes it.

The code and tests define the shipped behavior. The plan records the design and the unshipped
proposal.

`./http-gate` is the exception: one assembly of these modules for a provider with an OpenAPI
description. It is optional, and no existing gatekeeper uses it.

## Responsibility boundary

The kit owns provider-independent mechanisms inside each imported module. The gatekeeper owns
provider facts, policy, and the assembly around those modules. Importing a leaf does not transfer
the duties in the right-hand column.
Workshop owns connect completion ticket minting and redemption.

| Concern | Kit owns | Gatekeeper owns |
| --- | --- | --- |
| Assembly and lifetime | Independent leaf contracts; no Layer 2 assembly is shipped. | Worker, account, and resource-facet RPC surfaces; stub disposal; keeping stateful kit objects stable for one Durable Object activation. |
| Connect | Nonce generation and comparison, the two-stage handshake, staged reconnect escrow, the order of OAuth completion and exact-stage commit, hardened handoff HTML, and browser mutation guards. | Provider exchange and validation, extra staged fields, provider cleanup policy, account alarms, and authorization parameters. |
| Preview OAuth | Signed state, stable-to-preview callback relay, return-host validation, and `/oauth` callback dispatch with its expired-link page. | Route registration, result and provider-error pages, deployment configuration, provider callback parameters, issuer checks, and retaining the exact redirect URI for code exchange. |
| Credentials | Atomic credential records, refresh coalescing, identity and connection generations, replay, and rejection adjudication. | Grant shape and projection, the refresh callback (see OAuth token endpoint), and display-safe errors. |
| Credential expiry and simple auth retry | Durable deduplication of expiry notifications and one-refresh/one-replay helpers. | Deciding what proves grant expiry beyond an OAuth `invalid_grant`, provider refresh and revoke calls, and choosing the coordinator flow versus the standalone retry helper. |
| OAuth token endpoint | Token-request hardening, response parsing, PKCE, the default `invalid_grant` death rule, and the canonical refresh merge. | Endpoints and client authentication, provider death evidence beyond `invalid_grant`, non-canonical merges, and non-RFC revocation. |
| Actions | Durable submission and resolution, serialization, journaling, retention mechanics, connection fences, and dependency tracking and refusal. | Approval text, provider calls, idempotency and reconciliation, action-specific simulation, revert semantics, and retention policy. |
| Action files | Bounded chunk storage, whole or streamed, integrity verification, aggregate accounting, deletion, and orphan-pruning mechanics. | Byte limits and key prefixes, keeping references in action records, describing the same bytes that will be applied, and releasing files with their records. |
| Simulation | Ordered pending-action views, pure replay with explicit incomplete results, a fold of pending records over one entity at a time that holds nothing between calls and reports what it refused and where it stopped, and durable provisional-ID allocation and binding. | Target extraction, state transitions, the reducer (what it refuses and why, and the draft it works on), marking refused records and leaving them out, unsupported-effect policy, whatever is kept between two reads, provider ID syntax, and projecting pending effects onto every affected read. |
| Observations | Explicit subresource reporting, `observerAccessVerifier` over a batched ACL oracle, canonical subresource ID encoding, and legacy admission/tracking mechanisms for existing-code migration only. | Authorizing every disclosure through a typed helper requiring `subresources`; reporting all resource, tenant, and membership requirements; implementing their provider ACL checks in `verifyObserverAccess()`; preserving actual historical requirements when migrating existing code. |
| Cursors | Serialized walks, buffering, a per-call provider fetch bound, common page/offset/token continuation, merging injected simulated rows, filtering hooks, and per-page authorization callbacks. | Provider page adapters, page limits and termination semantics, the injected rows and their order, resource lifetime, and the observation description for each returned page. |
| Cache | Authority partitioning, stale-fill fencing, TTL storage, single-flight loads, and invalidation. | Cache families, names and keys, authority dimensions, TTLs, value projection, and deciding which reads are safe to cache. |
| Hook delivery | Each enabled hook's stored registration and stubs, their disposal, deduplication, retry with backoff, and the `startHook()` firing handed to the binding's delivery stub. | The driver Durable Object and its alarm, the provider's webhooks, watches, subscriptions and cursors, which events a hook watches for, the controller, and dropping an account's hooks when it disconnects. |
| HTTP endpoints and responses | Operator-supplied endpoint normalization, dot-segment-safe path-segment encoding, common no-access probes, byte-capped text decoding, and best-effort error-body prefixes. | Host allowlists, redirect and header policy, provider id grammar, response schemas, provider errors, and binary or streaming limits. |

When a provider does not fit a leaf, implement the canonical TypeScript interface directly and keep
the other leaves that still fit. Bypassing a leaf also means owning its guarantees for that concern;
do not call around a stateful module while relying on its journal, fence, or lifetime elsewhere.

## Start here

- For an OAuth-shaped provider, start with [Connect flows](USAGE.md#connect-flows), then read the
  [credentials guide](USAGE.md#credentials). They cover browser handoff sequencing, account-side
  storage, consumer-side RPC, refresh, replay, expiry, and action fences.
- For provider writes, use [`./actions`](#module-inventory) and read
  [Actions and files](USAGE.md#actions-and-files).
- For every new gatekeeper, start with [Observations](USAGE.md#observations): require explicit
  `subresources` on every read and implement `verifyObserverAccess()` with `observerAccessVerifier`,
  or by hand with the same obligations (parse and reject unknown IDs, check every ID per observer,
  throw when access cannot be determined). Choose the [reporting and verification strategies](USAGE.md#choosing-reporting-and-verification-strategies)
  per disclosure, including account-private discovery, individual ACLs, and derived or hierarchical reads.
  Follow the [new-gatekeeper observer contract](USAGE.md#new-gatekeeper-observer-contract),
  including the required empty `getHistoricalSubresources()` export and no-op add/remove methods.
  Legacy admission/tracking strategies are for existing-code migration only.
- For details attached to one class, function, option, or error, read that export's JSDoc.

Import from the narrow subpath:

```ts
import {
  CredentialCoordinator,
  CredentialSource,
} from "@gadgets/gatekeeper-kit/credentials";
```

## Module inventory

| Subpath | Purpose | Use it when |
| --- | --- | --- |
| `./connect-nonce` | Nonce generation, expiry, and constant-time comparison. | A connect flow mints or checks its own nonce. The handshake and credential modules already use it. |
| `./connect-completion` | OAuth callback completion and reconnect commit sequencing (`completeOAuthAttempt`, `commitOAuthReconnect`) over `./connect-handshake`, `./credentials`, and `./credential-stage`. | A `UserAccount` finishes an OAuth callback (first connect with rollback, or fenced reconnect staging and exact-stage commit) without hand-writing the fence and disposal order. |
| `./connect-handshake` | Two-stage `initiation` to `oauth` nonce storage, a check that does not claim (`peekOAuth`), and the once-only `complete()` marker. | A connect link or form redirects through an OAuth provider, or an account must keep `complete()` from running twice. |
| `./credential-stage` | Durable reconnect escrow, exact commit, and exact-stage cleanup. | A reconnect must remain inert until Workshop commits the completed stage. |
| `./connect-pages` | Hardened connect HTML, escaping, browser mutation guards, and a guarded form page (`connectFormHtml`, `formPageResponse`, `readConnectForm`) for a pasted key. | A gatekeeper serves HTML from its own origin. |
| `./credentials` | Account-side `CredentialCoordinator` and consumer-side `CredentialSource`. | An OAuth-shaped provider stores, refreshes, or rejects credentials. |
| `./credential-expiry` | Durable, deduplicated `credentialsExpired()` notification. | An account has a Workshop connect callback to notify. |
| `./auth-retry` | One refresh and replay without account adjudication. | A token flow has no `CredentialSource`; otherwise use `CredentialSource.run()`. |
| `./cache` | Authority-partitioned Durable Object TTL caching, one key at a time or a batch whose misses load together. | Provider reads repeat and reconnects must fence stale fills. |
| `./single-flight` | Keyed coalescing of concurrent work, without caching results. | Concurrent callers must share one in-flight request or write, such as two approvals that would each create the same resource. |
| `./serial-queue` | FIFO serialization of async operations; a failed one never blocks the next. | Operations on shared state must not interleave, such as preparing changes that each check those queued before them. |
| `./cursors` | Array, page-number, offset, and continuation-token cursors, with injected simulated rows (`CursorInjection`); `PageHookCursor`, which runs a hook on each page of a cursor the gatekeeper already built; and `SessionGitCache`, a git session's `GitCache` stub holder that advertises returned commit ids. | A session returns more rows than one RPC reply should carry. |
| `./actions` | Action declaration, approval, application, retention, and journaling; per-session handles scoped to a branch's view (`session()`), applying and staging the Workshop's lists (`applyList()`, `stageList()`), and denials that report what they rejected (`rejectAction()`). | An operation has an externally visible side effect. |
| `./action-files` | Bounded, integrity-checked action-file storage, captured and read whole or as a stream. | A queued action carries file bytes. Store only its `ActionFileReference` in the action. |
| `./action-card` | Safe static HTML card helpers (`html`, `SafeHtml`, `itemCard`, `safeCardIconUrl`, `cardExcerpt`) styled with Kumo tokens for `Gatekeeper.renderActionCard()`. | A gatekeeper renders a service-native approval card on demand. |
| `./action-description` | Approval-text builder: prose plus exact typed fields under one byte budget, and the `descriptionIsComplete` claim. | An action's `describe` renders what it will write or send. |
| `./simulation` | Pending-action replay and provisional-ID mapping. `createSimulationView` is the index a simulation store's records come from. | An action continues with simulation and later reads must include its projected effect. |
| `./simulation-store` | `createSimulationStore`: a fold of pending records over one entity at a time with the gatekeeper's reducer, which may work on a draft; it holds nothing between calls. And `simulatedList`: a cursor's stand-ins, per-row fold and hidden rows over a simulation store; between calls it holds a listing's stand-in rows as last folded, and nothing else. | Reads replay the pending changes of what they read (`createSimulationStore`). See [Replaying pending actions](USAGE.md#replaying-pending-actions). A listing's rows are created, changed or deleted by pending actions (`simulatedList`). See [A listing over a simulation store](USAGE.md#a-listing-over-a-simulation-store). |
| `./observers` | `observerAccessVerifier` for explicit per-observation access dependencies. Legacy admission strategies, trackers and `ObservationGate` remain for existing-code migration only. | A new gatekeeper checks every reported dependency through its observer's verifier, or existing code must preserve historical enforcement during migration. A typed observation helper reports subresources directly, without a gate. |
| `./subresource-ids` | `GLOBAL_SUBRESOURCE_ID` (`"global"`) for [connection-only access](USAGE.md#connection-only-access-global) on a deployment-fixed service instance, plus canonical structured resource IDs. | Report access dependencies and decode them in `verifyObserverAccess()`. Structured IDs use an optional product-family namespace and `name`/`id` fragments, tenant-qualified unless deployment configuration fixes the tenant; bounds are in `ObservationDescription.subresources`. |
| `./hook-registry` | `HookRegistry`: a driver's enabled hooks (`reg:`/`caps:` records and stub disposal) over a `HookDeliveryQueue`, delivering each due message through `HookInitiator.startHook()` to the hook's `HookDelivery` stub. | A hook driver fans each provider push out to the hooks enabled against it, queued per hook, and their bindings decide what they receive. |
| `./hook-delivery-queue` | Per-hook queue of pushed events: deduplication, retry with backoff, and bounded delivery runs from the driver's alarm. | A driver delivers some other way than `HookRegistry`, which already owns one. A driver on the registry still takes `DELIVERED_RETENTION_MS` and `disposeStubs` from here. |
| `./oauth-client` | OAuth 2.0 token-endpoint client, PKCE, and refresh adapter. | A gatekeeper exchanges, refreshes, or revokes OAuth 2.0 tokens. |
| `./preview-oauth` | Signed OAuth state, stable-to-preview callback relay, and `/oauth` callback routing (`handleOAuthCallback`). | A gatekeeper serves an `/oauth` callback, or preview Workers share one callback registered with the OAuth provider. |
| `./endpoint` | User-supplied provider endpoint normalization, and agent-supplied path-segment encoding (`pathSegment`, `pathSegments`). | A user enters a self-hosted provider URL, or an agent-supplied id goes into a request path. |
| `./http` | `createOpenAPIClient`: a typed JSON client over a type-only schema of verbatim OpenAPI paths, with `{name}` placeholders filled from a required `path` object, each a string or a number unless the operation's `pathParams` narrows it. A call resolves to the reply's parsed body with its status and headers. `scopeTo` narrows a client to the paths under given prefixes and fixes each prefix's path parameters, to values its operations take. | A gatekeeper calls a JSON REST API and wants each operation's path, query, headers, body and response checked at compile time. |
| `./http-errors` | HTTP access-error classification and ACL probes. | A verifier distinguishes no access from provider failure. |
| `./response-body` | Strict byte-capped body decoding, and `readTextPrefix` for error excerpts. | A gatekeeper reads any provider response body, or a connect form posted to a route that reads the body before checking the nonce. |
| `./ci` | CI job logs: streaming with bounded memory through a caller-supplied line normaliser (with `stripAnsi` and `applyCarriageReturns` to compose it from), numbered paging with tail and search, and a chunked TTL cache for finished logs (`CiLogCache`). And `AppliedPushLog` with `CI_START_WINDOW_MS`: a pruned, capped record of when this gatekeeper's pushes made each commit a head. | A gatekeeper exposes a CI job's log to agents, supplying only its provider's markup rules as the normaliser, or tells CI that has not started on a commit yet from a commit with no CI. |
| `./git-transport` | Git smart-HTTP framing: protocol-v2 fetch (pkt-line, filter specs, haves and shallow lines, sideband demux into a raw pack stream plus its shallow-info) and send-pack ref updates, plus `simulateBranchHead` for a branch with queued pushes. | A gatekeeper implements `Gatekeeper.gitPull()` or a `push` action against a git host; it supplies only the URL, auth, and timeouts as a fetch callback. |
| `./git-pull-transfer` | `startGitPull`: a one-shot raw PACK stream with a separate RPC-visible terminal status and shallow-info; `gitPullTransferOf` offers an already-open pack stream the same way. | A gatekeeper implements `Gatekeeper.gitPull()` and must preserve provider errors across Workers RPC. |
| `./git-upload-pack` | `serveGitUploadPack`: native Git's read-only smart-HTTP fetch (protocol v2), answered from a `WorktreeReplicator`'s `gitHead()` and `gitPull()`. | A container gatekeeper keeps a replica of a mounted worktree and lets Git in the container fetch it. |
| `./git-objects` | Commit-id validation, raw commit-object parsing, and commit advertising (`advertiseCommits`, and `advertisePages` as a `PageHookCursor` hook). | A session returns commit ids (advertise them) or simulates reads of commits queued for push from their local bytes. |
| `./git-diff` | Tree-to-tree diff over an injected `TreeDiffSource`, and `parseUnifiedPatch` for provider patches, both producing the unified-patch hunk shape agents see. | A pull/merge request's source branch has queued pushes and the provider cannot compute the diff yet, or a provider returns unified patches. |
| `./http-gate` | `createHttpGate`: checks each HTTP request against a policy and an OpenAPI description, holds the only credential, queues changes, redacts and reports. `GateActions` adds changes no single route can express to the same queue. See [HTTP-GATE.md](HTTP-GATE.md). | A new gatekeeper wraps a REST API that has an OpenAPI description. |
| `./http-gate/policy` | `definePolicy`, `addTo` and the rule types. | You write the policy the gate and the generator read. |
| `./http-gate/caller` | Runtime of the generated session classes. | Only generated code imports it. |
| `./http-gate/preview-ui` | `PREVIEW_UI`, the approval card's before-and-after frame. | A policy has a `compare`. |
| `./http-gate/testing` | `createGateSecurityTests`, `FakeQueue` and `memoryStorage`. | Every gatekeeper on the gate runs the generated security cases. |
| `./testing` | Workers-only test helpers: `branchHarnessCases` and `runBranchHarness` (branch conformance harness), `seedCredentials` (a connected account without a connect flow), `GatekeeperTestHost` (Durable Object a test worker subclasses to run scenarios against its gatekeeper as a facet, with `RecordingQueue`), and `Outcome` helpers for results that cross RPC. | A workerd suite needs a connected account, drives sessions/reads/actions as the overseer does, or runs the branch harness against its facet. |

## Gate generation

The `gatekeeper-gate-routes` bin checks a policy against an OpenAPI document and writes the gate's routes, the
typed session class and its types. A policy that leaves something unsafe undecided fails to compile.
The session is written by `forge/plugin/index.ts`, a standard `definePlugin` Forge plugin the bin runs in its
own process through `parse()` from `@cloudflare/forge`, with no plugin build.

```sh
gatekeeper-gate-routes openapi.json --list [filter]
gatekeeper-gate-routes openapi.json --policy src/policy.ts --out src/generated --session TrackerSession [--overlay overlay.json]
```

## Schema generation

The `gatekeeper-openapi-schema` bin generates `./http` schemas from an OpenAPI 3.0, 3.1 or 3.2 document,
JSON or YAML: Forge reads it, and [`forge/emit.ts`](forge/emit.ts) renders what Forge read. It writes one
`index.d.ts`, with the models and an `Api` schema of the operations the client can call.
Operations whose request body or 2xx response is not JSON,
with an object-valued query parameter, or with a parameter declared with `content` or a
style other than its location's default, cannot be in a schema: they are listed at the top of the
file, and one that `--operations` names fails the run. A model with `readOnly` fields also gets an
`<Model>Input` type without them, which request bodies use. A query parameter named `name[]`, the
bracket convention for arrays, takes an array even where the document declares a single value.
An operation's `pathParams` holds each of its path's parameters, with its comment: one the document
limits to listed strings takes only those, and any other takes a string or a number, whatever type
the document gives it, since the path carries either as text.

```sh
gatekeeper-openapi-schema <spec file or https URL> --out src/openapi \
  [--sha256 <hex>] [--group-by tag] [--operations openapi-operations.jsonl] [--omit-header Accept]... \
  [--writable id]... [--overlay openapi-overlay.yaml]... [--scopes-extension x-scopes]...
```

`--sha256` is the document's SHA-256, which a URL needs: a run fails when the document is not the
one the hash names, so regenerating changes only what its author changed. `--operations` keeps only
the operations a JSON Lines file lists, each line an object as `--list` prints one. Only a line's
`operationId` chooses; the run fails for one the document lacks or a schema cannot hold, for a line
whose `method` or `path` is no longer the document's, and for a file that lists none. `--group-by
tag` writes one `.d.ts` and one `<Tag>Api` schema per first tag instead, where one schema of every
operation is too large; an operation the document groups for Forge, with `x-forge-group-name`, is in
that group. `--omit-header` drops a header parameter, by name in any case, from every operation, for
one the client sends itself through its `headers` or `fetch` option, such as a versioning `Accept`
header. `--writable` clears `readOnly` from every property of a name, for a document that marks a
field read-only although requests send it, such as an `id` that references must name.

`--overlay` applies an [OpenAPI Overlay](https://spec.openapis.org/overlay/latest), in JSON or YAML,
to the document first, with `forge openapi overlay`, to correct what it gets wrong; each action
needs a `description` saying why, and several overlays apply in the order given. An overlay that
changes nothing fails the run. One action whose target matches nothing does not: Forge passes over
it, as the Overlay specification has it, so read the regenerated schema's diff after pinning a new
document.

Each operation's comment names the scopes its `security` declares, to read and not to act on: a
description can list alternatives as if each were needed. `--scopes-extension` names an extension to
read them from instead, for a document that keeps them in one; given more than once, the comment
names each extension beside its scopes, for a document that keeps a kind in each, as Cloudflare's
keeps OAuth scopes in `x-forge-oauth-scopes` and API token permissions in `x-api-token-group`. The
comment also says what Forge's extensions do of the operation: that it asks for confirmation
(`x-forge-require-confirmation`), is hidden from listings (`x-forge-hidden`) or is at a stage short
of general availability (`x-forge-availability`); a field's comment says that it is a secret
(`x-forge-sensitive`). These too are to read: an action's approval is its gatekeeper's to decide.

The output directory holds only generated files and is replaced on each run, which fails where it
holds anything else. Commit the output, so that a build needs neither the document nor Forge.

To choose the operations, list the document's with `--list` in place of `--out`. It prints one JSON
object per line, with an operation's `operationId`, `method`, `path`, first `tag` and `summary`, and
writes no files. A line also has `hidden`, the `confirmation` the operation asks for and its
`availability`, where Forge's extensions say so. The lines you keep are the `--operations` file, and
the run fails for a hidden operation whose line no longer says `"hidden":true`, so that one is
chosen knowingly. An operation the document marks `x-forge-skip`, or whose `x-forge-aliases` are all
marked so or name no method, is neither listed nor generated, as Forge does not read it; an
`--overlay` that removes the mark, or names an alias's method, brings it back:

```sh
gatekeeper-openapi-schema <spec file or https URL> --list [--sha256 <hex>] [--overlay <file>]... | grep -i incident
```

## Internal modules

The package does not export `kv`, `positive-int`, `per-storage`, `action-journal`, or
`observer-tracker`. The last two are re-exported through `./actions` and `./observers`.

## More documentation

- [`USAGE.md`](USAGE.md): integration sequencing, storage, bounds, and operational sharp edges.
- Exported-symbol JSDoc: exact API contracts and examples.
- [`plans/gatekeeper-kit.md`](../../plans/gatekeeper-kit.md): design record and Layer 2 proposal.
- [`AGENTS.md`](AGENTS.md): package-specific contributor constraints and verification commands.
