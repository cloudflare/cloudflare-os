// Dev only: the Worker `pnpm dev-server` runs, which is the production Worker (server.ts) but for
// a UsageDurableObject that can fill the admin Usage pages with synthetic history when
// USAGE_DEMO_SEED is set (see usage-demo-seed.ts). No deployment builds from this entrypoint, so
// none bundles the demo.

import { seedUsageDemo, type UsageDemoTarget } from "./usage-demo-seed.js";
import { UsageDurableObject as ProductionUsageDurableObject } from "./usage.js";

export * from "./server.js";
export { default } from "./server.js";

export class UsageDurableObject extends ProductionUsageDurableObject {
  protected override seedDemo(target: UsageDemoTarget): void {
    seedUsageDemo(target, Date.now());
  }
}
