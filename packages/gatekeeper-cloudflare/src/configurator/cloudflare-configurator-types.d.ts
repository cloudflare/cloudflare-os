import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";

export type AccessGrantStatus = "checking" | "granted" | "waiting" | "verifying" | "missing" | "error" | null;

export type CloudflareAccountConfiguratorValues = {
  accountId: string | null;
};

export type CloudflareWorkerCreationConfiguratorValues = {
  accountId: string | null;
  suggestedAccountId: string | null;
  adminAccess: AccessGrantStatus;
  grantError: string | null;
};

export type CloudflareWorkerConfiguratorValues = {
  accountId: string | null;
  workerName: string | null;
  metadataAccess?: AccessGrantStatus;
  grantError?: string | null;
};

export type CloudflareWorkerScriptConfiguratorValues = {
  accountId: string | null;
  scriptName: string | null;
  notice?: string | null;
  adminAccess?: AccessGrantStatus;
  grantError?: string | null;
};

export interface CloudflareAccountConfiguratorRpc {
  listAccounts(query: string): Promise<ConfiguratorUIOption[]>;
}
export interface CloudflareWorkerCreationConfiguratorRpc extends CloudflareAccountConfiguratorRpc {
  hasWorkerAdminAccess(): Promise<boolean>;
}


export interface CloudflareWorkerConfiguratorRpc extends CloudflareAccountConfiguratorRpc {
  listWorkers(accountId: string, query: string): Promise<ConfiguratorUIOption[]>;
  hasWorkerObservabilityAccess(): Promise<boolean>;
}

 export interface CloudflarePlatformConfiguratorRpc extends CloudflareAccountConfiguratorRpc {
   listWorkerScripts(accountId: string, query: string): Promise<ConfiguratorUIOption[]>;
   hasWorkerAdminAccess(): Promise<boolean>;
 }
