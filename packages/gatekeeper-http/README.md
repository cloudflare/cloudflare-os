# `@gadgets/gatekeeper-http`

The HTTP gate: an assembly of [`@gadgets/gatekeeper-kit`](../gatekeeper-kit/README.md) modules for a
provider with an OpenAPI description. It is optional, and no existing gatekeeper uses it.

It is a library, not a deployable Worker. Do not add a `cloudflare.config.ts` or `wrangler.jsonc`:
release tooling would treat it as a gatekeeper deployment. It depends on the kit, and the kit must
not depend on it. What another gatekeeper could use without a policy belongs in the kit.

## Modules

| Module | Provides | Used when |
| --- | --- | --- |
| `.` | `createHttpGate`: checks each HTTP request against a policy and an OpenAPI description, holds the only credential, queues changes, redacts and reports. `GateActions` adds changes no single route can express to the same queue. | A new gatekeeper wraps a REST API that has an OpenAPI description. |
| `./policy` | `definePolicy`, `addTo` and the rule types. | You write the policy the gate reads. |
| `./caller` | Runtime of the generated session classes. | Only generated code imports it. |
| `./preview-ui` | `PREVIEW_UI`, the approval card's before-and-after frame. | A policy has a `compare`. |
| `./testing` | `TestingRoutes`, `FakeQueue` and `memoryStorage`. | Tests drive an HTTP gate outside a Worker. |
