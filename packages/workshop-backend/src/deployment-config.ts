// Builds the public ServerConfig the client fetches at boot. Aggregates sign-in (auth/, env-driven),
// AI Gateway billing (ai-gateway-billing/), and the admin-configured branding (admin-config.ts).
// Contains no secrets.

import { AuthVendorInfo, ServerConfig } from "@gadgets/workshop-shared/api";
import { createWorkshopLogger } from "./observability";
import { getAuthGatekeeperAllowlist, isPasswordAuthEnabled } from "./auth/config.js";
import { isCloudflareLimitsEnabled } from "./ai-gateway-billing/config.js";
import { getAuthVendorBinding } from "./auth/auth-vendors.js";
import { adminConnectionEnabled, readAdminConfig } from "./admin-config.js";
import { adminAccessPolicy, feedbackReportsEnabled } from "./admin-access.js";
import { siteLogoImage } from "./site-logo.js";

const logger = createWorkshopLogger("workshop.deployment.config");

/**
 * Resolve the auth-capable, allowlisted gatekeeper vendors offered as sign-in methods, querying
 * each gatekeeper's describe() for display info. Skips vendors with no binding, that don't advertise
 * providesAuth, or that error.
 */
export async function getAuthVendors(env: Cloudflare.Env): Promise<AuthVendorInfo[]> {
  // describe() is a cross-Worker RPC and getServerConfig() runs on every (re)connect, so query the
  // allowlisted vendors in parallel rather than serially. Order is preserved (Promise.all), so the
  // sign-in button order still follows the allowlist.
  const results = await Promise.all(getAuthGatekeeperAllowlist(env).map(
      async (vendorId): Promise<AuthVendorInfo | null> => {
    const binding = getAuthVendorBinding(env, vendorId);
    if (!binding) return null;
    try {
      const desc = await binding.describe();
      if (!desc.providesAuth) return null;
      return { vendorId, displayName: desc.displayName, logo: desc.logo, color: desc.color };
    } catch (err) {
      logger.error("failed to describe auth gatekeeper", {
        event: "auth.gatekeeper.describe.failed", vendorId, error: err,
      });
      return null;
    }
  }));
  return results.filter((v): v is AuthVendorInfo => v !== null);
}

/** This backend version's id, or undefined where it has none; see ServerConfig.backendVersion. */
export function backendVersion(env: Cloudflare.Env): string | undefined {
  return env.CF_VERSION_METADATA?.id || undefined;
}

export async function getServerConfig(env: Cloudflare.Env): Promise<ServerConfig> {
  // The admin-config KV get and the per-vendor describe() RPCs are independent — run them
  // concurrently so the KV get isn't serialized ahead of N cross-Worker calls on every (re)connect.
  // (Branding comes from admin-config; auth config is separate and env-driven.)
  let [config, authVendors] = await Promise.all([
    readAdminConfig(env),
    getAuthVendors(env),
  ]);
  return {
    authVendors,
    passwordAuthEnabled: isPasswordAuthEnabled(env),
    authMode: env.CF_ACCESS_AUD ? "cfAccess" : "token",
    cloudflareLimitsEnabled: isCloudflareLimitsEnabled(env),
    signupsEnabled: config.signupsEnabled,
    userSearchEnabled: config.userSearchEnabled,
    snapshotSharingEnabled: config.snapshotSharingEnabled,
    adminConnectionEnabled: adminConnectionEnabled(config),
    siteName: config.siteName,
    siteLogo: siteLogoImage(config.siteLogoConfigured),
    announcement: config.announcement,
    banner: config.banner.text,
    bannerColor: config.banner.color,
    accentColor: config.accentColor,
    webPushPublicKey: env.NOTIFICATION_WEB_PUSH_PUBLIC_KEY,
    // All a member's client learns of the admin access settings: whether a content grant can be
    // given. The level, its bound and the retention stay with the admins.
    ...(adminAccessPolicy(config, env).access === "content" && { adminContentGrants: true }),
    ...(feedbackReportsEnabled(env) && { feedbackReports: true }),
    backendVersion: backendVersion(env),
  };
}
