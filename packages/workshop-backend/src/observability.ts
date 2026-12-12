import { createObservabilityContext, type Logger } from "@gadgets/observability/observability-context";

/** Observability fields emitted by the Workshop backend. */
export type WorkshopObservabilityFields = {
  accountId: number;
  actionId: number | string;
  agentName: string;
  autoProvisioned: boolean;
  blueprintId: string;
  cacheLifetimeMs: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  callbackInitiated: boolean;
  chatId: number;
  changeStage: "buffer" | "persist";
  changeIndex: number;
  changeWorkpieceCount: number;
  changeFileCount: number;
  changeEmptyPathCount: number;
  claimedType: string;
  collaboratorCount: number;
  commitCount: number;
  costUsd: number;
  credentialKind: "workshop" | "cloudflare-access";
  durableObjectId: string;
  durationMs: number;
  eventName: string;
  executionId: string;
  failureCount: number;
  gadgetId: string;
  gatekeeperId: number | string;
  handoffKind: "connect" | "restore";
  hookId: number;
  linkAccess: "join" | "use" | "view" | "off";
  logBytes: number;
  missCostUsd: number;
  modelId: string;
  observerId: string;
  oidCount: number;
  oidPrefix: string;
  operation: string;
  outcome: "ok" | "error" | "stopped" | "usage_limit" | "storage_full" | "no_email" | "signups_disabled";
  path: string;
  pauseEnd: "turn" | "left" | "revert" | "deleted";
  recordedType: string;
  resourceTitle: string;
  resendCostUsd: number;
  sequence: number;
  shareTarget: "workspace" | "gadget";
  size: number;
  status: number;
  statusCode: number;
  statusText: string;
  storageBytes: number;
  toolCallId: string;
  toolName: string;
  vendorId: string;
};

/** A logger restricted to the Workshop backend's field vocabulary. */
export type WorkshopLogger = Logger<WorkshopObservabilityFields>;

/** Ambient observability fields for one Workshop operation. */
export const obsContext = createObservabilityContext<WorkshopObservabilityFields>();

/** Creates a logger restricted to the Workshop backend's field vocabulary. */
export function createWorkshopLogger(component: string): WorkshopLogger {
  return obsContext.createLogger({ component });
}
