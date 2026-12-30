/// <reference types="@cloudflare/vitest-plugin/types" />

// Declared here because the package ships no wrangler.jsonc to generate the
// types from. The pool types `env` as `Cloudflare.Env`.
import type { StorageHost } from "./workerd/worker.js";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import("./workerd/worker.js");
      durableNamespaces: "StorageHost";
    }
    interface Env {
      STORAGE_HOST: DurableObjectNamespace<StorageHost>;
    }
  }
}
