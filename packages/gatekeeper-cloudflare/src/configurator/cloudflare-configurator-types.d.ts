import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";

export type CloudflareAccountConfiguratorValues = {
  accountId: string | null;
};
export type CloudflareWorkerCreationConfiguratorValues = {
  accountId: string | null;
  suggestedAccountId: string | null;
  adminAccess: "checking" | "granted" | "waiting" | "missing" | "error" | null;
  grantError: string | null;
};


export type CloudflareWorkerConfiguratorValues = {
  accountId: string | null;
  workerName: string | null;
};

 export type CloudflareWorkerScriptConfiguratorValues = {
   accountId: string | null;
   scriptName: string | null;
   notice?: string | null;
   adminAccess?: "checking" | "granted" | "waiting" | "missing" | "error" | null;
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
}

 export interface CloudflarePlatformConfiguratorRpc extends CloudflareAccountConfiguratorRpc {
   listWorkerScripts(accountId: string, query: string): Promise<ConfiguratorUIOption[]>;
   hasWorkerAdminAccess(): Promise<boolean>;
 }
