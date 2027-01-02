// Project-specific Env/ctx.exports augmentation for Wrangler's generated types.

declare namespace Cloudflare {
  interface Env {
    BASE_URL?: string;
    /** Client name sent in `initialize` and dynamic client registration. */
    MCP_CLIENT_NAME?: string;
  }

  interface GlobalProps {
    mainModule: typeof import("./emdash.js");
    durableNamespaces: "EmDashAccount" | "EmDashGatekeeper";
  }
}

interface Env extends Cloudflare.Env {}
