# `@gadgets/gatekeeper-http`

The HTTP gate: an assembly of [`@gadgets/gatekeeper-kit`](../gatekeeper-kit/README.md) modules for a
provider with an OpenAPI description. It is optional. The Cloudflare gatekeeper uses it for its
Workers CLI integration.

It is a library, not a deployable Worker. Do not add a `cloudflare.config.ts` or `wrangler.jsonc`:
release tooling would treat it as a gatekeeper deployment. It depends on the kit, and the kit must
not depend on it. What another gatekeeper could use without a policy belongs in the kit.

## Modules

| Module | Provides | Used when |
| --- | --- | --- |
| `.` | `createHttpGate`: checks each HTTP request against a policy and an OpenAPI description, holds the only credential, queues changes, redacts and reports. `GateActions` adds changes no single route can express to the same queue. See [HTTP-GATE.md](HTTP-GATE.md). | A new gatekeeper wraps a REST API that has an OpenAPI description. |
| `./policy` | `definePolicy`, `addTo` and the rule types. | You write the policy the gate and the generator read. |
| `./caller` | Runtime of the generated session classes. | Only generated code imports it. |
| `./preview-ui` | `PREVIEW_UI`, the approval card's before-and-after frame. | A policy has a `compare`. |
| `./testing` | `createGateSecurityTests`, `FakeQueue` and `memoryStorage`. | Every gatekeeper on the gate runs the generated security cases. |

## Gate generation

The `gatekeeper-gate-routes` bin checks a policy against an OpenAPI 3.0 or 3.1 document and writes the gate's routes, the
typed session class and its types. A policy that leaves something unsafe undecided fails to compile.
The session is written by `forge/plugin/index.ts`, a standard `definePlugin` Forge plugin the bin runs in its
own process through `parse()` from `@cloudflare/forge`, with no plugin build.

```sh
gatekeeper-gate-routes openapi.json --list [filter]
gatekeeper-gate-routes openapi.json --policy src/policy.ts --out src/generated --session TrackerSession [--overlay overlay.json]
```
