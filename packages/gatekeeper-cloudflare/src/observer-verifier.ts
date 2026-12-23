/**
 * Shared collaborator observer-verification contract for all new Cloudflare
 * Gatekeeper DOs.
 *
 * Follows the new-gatekeeper observer contract (`agents/skills/write-gatekeeper/SKILL.md`):
 * - Every read explicitly reports canonical `subresources` on `authorizeObservation`
 * - `verifyObserverAccess` probes every reported subresource through `CloudflareVerifierApi`
 *   and fails closed on any 5xx or indeterminate transport error.
 * - `getHistoricalSubresources()` returns `[]`; `addObserver`/`removeObserver` are no-ops.
 */

import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import type { GatekeeperUserVerifier } from "@gadgets/workshop-shared/gatekeeper";

/** Vendor-specific verifier interface implemented by `CloudflareVerifier`. */
export interface CloudflareVerifierApi extends GatekeeperUserVerifier {
  /** Returns the UserAccount Durable Object ID string for this verified Cloudflare account. */
  getUserObjectId(): Promise<string>;
  /** Checks whether this connected Cloudflare account can read observability telemetry. */
  hasObservabilityAccess(accountId: string, workerName?: string): Promise<boolean>;
  /** Checks whether this connected Cloudflare account can read telemetry in each account. */
  checkTelemetryAccess(accountIds: string[]): Promise<boolean[]>;
  /**
   * Probes whether this connected Cloudflare account can access each canonical subresource.
   * Returns a boolean per subresource (`true` = allowed, `false` = denied/401/403/404)
   * and throws on indeterminate 5xx/transport errors.
   */
  checkSubresourceAccess(subresources: string[]): Promise<boolean[]>;
}

/** Shared `verifyObserverAccess` helper for all new Cloudflare capability-scoped DOs. */
export const verifyCloudflareSubresourceAccess = observerAccessVerifier<CloudflareVerifierApi>({
  hasCollectionAccess: (verifier, subresources) =>
    verifier.checkSubresourceAccess([...subresources]),
});
