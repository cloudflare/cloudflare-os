import {
  DEFAULT_GATEKEEPER_WRANGLER, OBSERVABILITY, bindings, defineGadgetsWorker, type DurableObjectMigration,
} from "@gadgets/scripts/worker-config";

export default defineGadgetsWorker({
  name: "gatekeeper-cloudflare",
  entrypoint: ".wrangler/validate/src/cloudflare.ts",
  compatibilityFlags: ["allow_irrevocable_stub_storage", "nodejs_als"],
  env: {
    LOADER: bindings.workerLoader(),
  },
  observability: OBSERVABILITY,
});

export const wrangler = DEFAULT_GATEKEEPER_WRANGLER;

export const migrations: DurableObjectMigration[] = [
  { tag: "v0", new_sqlite_classes: ["UserAccount"] },
  { tag: "v1", new_sqlite_classes: ["CloudflareObservabilityGatekeeper"] },
  { tag: "v2", new_sqlite_classes: ["CloudflareWorkersGatekeeper"] },
];
