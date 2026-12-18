import { useEffect, useState } from "react";
import { useKumoToastManager } from "@cloudflare/kumo";
import { useAuthenticatedApi } from "../../AuthContext";
import { logRpcFailure } from "../../rpcErrors";

/**
 * Whether the user is emailed when a workspace or gadget is shared with them, and a way to change
 * it. `enabled` is undefined until the current connection has confirmed who is signed in and read
 * it for them, and null where the deployment sends no share emails or it could not be read: there
 * is then nothing to show or change.
 */
export const useShareEmails = () => {
  const { authenticatedApi, isCurrentUserConfirmed } = useAuthenticatedApi();
  const toasts = useKumoToastManager();
  // Kept with the connection it was read over: after a reconnect, even as the same user, it may
  // have changed elsewhere meanwhile, and mid-reconnect the API can be another account's. Held in
  // an object, as state must not be a stub.
  const [read, setRead] = useState<{ api: typeof authenticatedApi; enabled: boolean | null }>();
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!isCurrentUserConfirmed) return;
    let cancelled = false;
    const api = authenticatedApi;
    api.getShareEmailsEnabled().then(
      (enabled: boolean | null) => { if (!cancelled) setRead({ api, enabled }); },
      (error: unknown) => {
        logRpcFailure("Failed to read share emails setting:", error);
        if (!cancelled) setRead({ api, enabled: null });
      });
    return () => { cancelled = true; };
  }, [authenticatedApi, isCurrentUserConfirmed]);

  const enabled = isCurrentUserConfirmed && read?.api === authenticatedApi ? read.enabled : undefined;

  const toggle = async () => {
    if (enabled == null) return;
    const api = authenticatedApi;
    setPending(true);
    try {
      await api.setShareEmailsEnabled(!enabled);
      setRead({ api, enabled: !enabled });
    } catch (error) {
      logRpcFailure("Failed to update share emails:", error);
      toasts.add({ title: "Failed to update share emails", variant: "error" });
    } finally {
      setPending(false);
    }
  };

  return { enabled, pending, toggle };
};
