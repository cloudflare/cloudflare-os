import {
  DEFAULT_GATEKEEPER_WRANGLER,
  OBSERVABILITY,
  defineGadgetsWorker,
  type DurableObjectMigration,
} from "@gadgets/scripts/worker-config";

export default defineGadgetsWorker({
  name: "gatekeeper-emdash",
  entrypoint: ".wrangler/validate/src/emdash.ts",
  // The account owner supplies the site origin. Apply address checks after DNS resolution.
  compatibilityFlags: ["allow_irrevocable_stub_storage", "global_fetch_strictly_public"],
  observability: OBSERVABILITY,
});

export const wrangler = DEFAULT_GATEKEEPER_WRANGLER;
export const migrations: DurableObjectMigration[] = [
  { tag: "v0", new_sqlite_classes: ["EmDashAccount", "EmDashGatekeeper"] },
];
