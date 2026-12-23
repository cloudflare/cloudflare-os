// Hand-maintained configurator UI for the worker-script slice.
import { Autocomplete, Field, h, Notice, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflarePlatformConfiguratorRpc, CloudflareWorkerScriptConfiguratorValues } from "./cloudflare-configurator-types";

const WORKER_SCRIPT_GRANT_PATTERN = "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName";
const ACCESS_POLL_MS = 1500;
const ACCESS_WAIT_MS = 180000;

let checkingScriptAccess = false;
let openingGrant = false;
let pollGeneration = 0;
let loadGeneration = 0;
let activeLoadNotice = false;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export default {
  initial: { accountId: null, scriptName: null, scriptAccess: "checking", grantError: null, notice: null },

  isReady({ values }) {
    return Boolean(values.accountId && values.scriptName) && values.scriptAccess === "granted";
  },

  initialValuesFromResourceUrl({ resourceUrl }) {
    try {
      const u = new URL(resourceUrl);
      if (u.origin !== "https://dash.cloudflare.com") return {};
      const segments = u.pathname.split("/").filter(Boolean);
      if (segments.length !== 5 || segments[1] !== "workers" || segments[2] !== "services" || segments[3] !== "view") return {};
      const param_accountId = decodeURIComponent(segments[0]!);
      if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
      const param_scriptName = decodeURIComponent(segments[4]!);
      if (!/^[a-z0-9_][a-z0-9_-]{0,254}$/i.test(param_scriptName)) return {};
      return { accountId: param_accountId.toLowerCase(), scriptName: param_scriptName };
    } catch {
      return {};
    }
  },

  resourceUrl({ values }) {
    return `https://dash.cloudflare.com/${encodeURIComponent(values.accountId!)}/workers/services/view/${encodeURIComponent(values.scriptName!)}`;
  },

  render({ values, setValues, clearFields, ensureResources, ui }) {
    const status = values.scriptAccess ?? "checking";
    if (status === "checking" && !checkingScriptAccess) {
      if (typeof ui.hasWorkerScriptAccess === "function") {
        checkingScriptAccess = true;
        const checkGen = pollGeneration;
        void ui
          .hasWorkerScriptAccess()
          .then((granted) => {
            checkingScriptAccess = false;
            if (checkGen !== pollGeneration || openingGrant) return;
            setValues({ scriptAccess: granted ? "granted" : "missing" });
          })
          .catch((err) => {
            checkingScriptAccess = false;
            if (checkGen !== pollGeneration || openingGrant) return;
            setValues({
              scriptAccess: "error",
              grantError: err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.",
            });
          });
      }
    }

    const retryCheck_requestWorkerScriptGrant = (): void => {
      if (checkingScriptAccess || openingGrant) return;
      setValues({ scriptAccess: "checking", grantError: null });
    };

    const requestWorkerScriptGrant = async (): Promise<void> => {
      if (openingGrant || typeof ui.hasWorkerScriptAccess !== "function") return;
      const gen = ++pollGeneration;
      openingGrant = true;
      setValues({ scriptAccess: "waiting", grantError: null });
      try {
        await ensureResources([WORKER_SCRIPT_GRANT_PATTERN]);
      } catch (err) {
        if (gen !== pollGeneration) return;
        setValues({
          scriptAccess: "missing",
          grantError: err instanceof Error && err.message ? err.message : "Workers Read permission was not granted. Approve access in the Cloudflare pop-up, then try again.",
        });
        return;
      } finally {
        openingGrant = false;
      }
      if (gen !== pollGeneration) return;
      setValues({ scriptAccess: "verifying", grantError: null });
      let lastCheckError: string | null = null;
      const checkGrant = async (): Promise<boolean> => {
        try {
          const granted = await ui.hasWorkerScriptAccess();
          if (!granted) lastCheckError = null;
          return granted;
        } catch (err) {
          lastCheckError = err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.";
          return false;
        }
      };
      if (await checkGrant()) {
        if (gen === pollGeneration) { setValues({ scriptAccess: "granted", grantError: null }); }
        return;
      }
      const deadline = Date.now() + ACCESS_WAIT_MS;
      while (Date.now() < deadline) {
        await sleep(ACCESS_POLL_MS);
        if (gen !== pollGeneration) return;
        if (await checkGrant()) {
          if (gen === pollGeneration) { setValues({ scriptAccess: "granted", grantError: null }); }
          return;
        }
      }
      if (gen === pollGeneration) {
        setValues({
          scriptAccess: lastCheckError ? "error" : "missing",
          grantError: lastCheckError ?? "Workers Read permission was not granted. Approve access in the Cloudflare pop-up, then try again.",
        });
      }
    };

    return (
      <Section>
        <Field label="Cloudflare account" description="Choose the account that owns the Worker script.">
          <Autocomplete
            name="accountId"
            value={values.accountId}
            placeholder="Choose an account"
            loadOptions={(query) => ui.listAccounts(query)}
            onChange={(accountId) => {
              if (accountId !== values.accountId) {
                loadGeneration++;
                activeLoadNotice = false;
                setValues({ accountId, scriptName: null, notice: null });
                clearFields("scriptName");
              }
            }}
          />
        </Field>
        <Field label="Worker script" description="Inspects settings, versions, deployments, and source modules for this Worker.">
          <Autocomplete
            name="scriptName"
            value={values.scriptName}
            placeholder={values.accountId ? "Choose a Worker script" : "Choose an account first"}
            disabled={!values.accountId}
            loadOptions={async (query) => {
              if (!values.accountId) return [];
              const gen = ++loadGeneration;
              try {
                const options = await ui.listWorkerScripts(values.accountId, query);
                if (gen === loadGeneration && (activeLoadNotice || values.notice)) {
                  activeLoadNotice = false;
                  setValues({ notice: null });
                }
                return options;
              } catch (err) {
                if (gen === loadGeneration) {
                  activeLoadNotice = true;
                  setValues({ notice: err instanceof Error ? err.message : String(err) });
                }
                throw err;
              }
            }}
            onChange={(scriptName) => setValues({ scriptName })}
          />
        </Field>
        {values.notice && (
          <Notice tone="error">{values.notice}</Notice>
        )}
        {status === "missing" && (
          <Notice
            tone={values.grantError ? "error" : "info"}
            action={{
              label: values.grantError ? "Retry" : "Grant Workers Read",
              onClick: () => void requestWorkerScriptGrant(),
            }}
          >
            {values.grantError ?? "Worker script inspection requires Workers Read permissions (workers-scripts.metadata_read and workers-scripts.content_read)."}
          </Notice>
        )}
        {status === "error" && (
          <Notice
            tone="error"
            action={{
              label: "Retry",
              onClick: () => retryCheck_requestWorkerScriptGrant(),
            }}
          >
            {values.grantError ?? "Could not verify permission status. Try again."}
          </Notice>
        )}
        {(status === "waiting" || status === "verifying") && (
          <Notice
            tone="info"
            action={status === "verifying" ? { label: "Retry", onClick: () => void requestWorkerScriptGrant() } : undefined}
          >
            {status === "verifying"
              ? "Verifying Workers Read authorization, or click Retry to open the pop-up again."
              : "Complete Workers Read authorization in the Cloudflare pop-up window."}
          </Notice>
        )}
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<CloudflarePlatformConfiguratorRpc, CloudflareWorkerScriptConfiguratorValues>;
