/// <reference types="@cloudflare/vitest-plugin/types" />

// Types for the workerd suite's environment. The pool types `env` as `Cloudflare.Env`, and
// `ctx.exports` from `GlobalProps.mainModule`, so both are declared here: the kit ships no
// wrangler.jsonc of its own, so there is no generated `worker-configuration.d.ts` to carry them.

import type { HookHost, StorageHost, TestHostFixture, TrackerHost } from "./workerd/worker.js";
import type { ConformanceAccount, ConformanceResource } from "./workerd/conformance/gatekeeper.js";
import type { BranchGatekeeper } from "./workerd/branch-gatekeeper.js";

// `cloudflare:workers` exports `restore`, which the published workers-types omit.
declare module "cloudflare:workers" {
  export const restore: unique symbol;
}

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./workerd/worker.js");
      durableNamespaces: "TrackerHost" | "HookHost" | "ConformanceAccount" | "ConformanceResource"
        | "BranchGatekeeper" | "TestHostFixture" | "StorageHost";
    }
    interface Env {
      TRACKER_HOST: DurableObjectNamespace<TrackerHost>;
      HOOK_HOST: DurableObjectNamespace<HookHost>;
      CONFORMANCE_ACCOUNT: DurableObjectNamespace<ConformanceAccount>;
      CONFORMANCE_RESOURCE: DurableObjectNamespace<ConformanceResource>;
      BRANCH_GATEKEEPER: DurableObjectNamespace<BranchGatekeeper>;
      TEST_HOST: DurableObjectNamespace<TestHostFixture>;
      STORAGE_HOST: DurableObjectNamespace<StorageHost>;
    }
  }
}
