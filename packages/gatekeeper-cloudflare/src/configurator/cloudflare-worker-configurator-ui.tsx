// Hand-maintained configurator UI for the worker-observability slice.
import { Autocomplete, Field, h, Notice, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflareWorkerConfiguratorRpc, CloudflareWorkerConfiguratorValues } from "./cloudflare-configurator-types";

const WORKER_OBSERVABILITY_GRANT_PATTERN = "https://dash.cloudflare.com/:accountId/workers/services/view/:workerName/production/observability";
const ACCESS_POLL_MS = 1500;
const ACCESS_WAIT_MS = 180000;

let checkingAdminAccess = false;
let openingGrant = false;
let pollGeneration = 0;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export default {
  initial: { accountId: null, workerName: null, metadataAccess: "checking", grantError: null },

  isReady({ values }) {
    return Boolean(values.accountId && values.workerName) && values.metadataAccess === "granted";
  },

  initialValuesFromResourceUrl({ resourceUrl }) {
    try {
      const url = new URL(resourceUrl);
      if (url.origin !== "https://dash.cloudflare.com") return {};
      const segments = url.pathname.split("/").filter(Boolean);
      if (segments.length === 7 && segments[1] === "workers" && segments[2] === "services" && segments[3] === "view" && segments[5] === "production" && segments[6] === "observability") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        const param_workerName = decodeURIComponent(segments[4]!);
        if (!/^.+$/.test(param_workerName)) return {};
        return { accountId: param_accountId.toLowerCase(), workerName: param_workerName };
      }
      return {};
    } catch {
      return {};
    }
  },

  resourceUrl({ values }) {
    return `https://dash.cloudflare.com/${encodeURIComponent(values.accountId!)}/workers/services/view/${encodeURIComponent(values.workerName!)}/production/observability`;
  },

  render({ values, setValues, clearFields, ensureResources, ui }) {
    const status = values.metadataAccess ?? "checking";
    if (status === "checking" && !checkingAdminAccess) {
      if (typeof ui.hasWorkerObservabilityAccess === "function") {
        checkingAdminAccess = true;
        const checkGen = pollGeneration;
        void ui
          .hasWorkerObservabilityAccess()
          .then((granted) => {
            checkingAdminAccess = false;
            if (checkGen !== pollGeneration || openingGrant) return;
            setValues({ metadataAccess: granted ? "granted" : "missing" });
          })
          .catch((err) => {
            checkingAdminAccess = false;
            if (checkGen !== pollGeneration || openingGrant) return;
            setValues({
              metadataAccess: "error",
              grantError: err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.",
            });
          });
      }
    }

    const retryCheck_requestWorkerObservabilityGrant = (): void => {
      if (checkingAdminAccess || openingGrant) return;
      setValues({ metadataAccess: "checking", grantError: null });
    };

    const requestWorkerObservabilityGrant = async (): Promise<void> => {
      if (openingGrant || typeof ui.hasWorkerObservabilityAccess !== "function") return;
      const gen = ++pollGeneration;
      openingGrant = true;
      setValues({ metadataAccess: "waiting", grantError: null });
      try {
        await ensureResources([WORKER_OBSERVABILITY_GRANT_PATTERN]);
      } catch (err) {
        if (gen !== pollGeneration) return;
        setValues({
          metadataAccess: "missing",
          grantError: err instanceof Error && err.message ? err.message : "Workers Metadata Read permission was not granted. Approve access in the Cloudflare pop-up, then try again.",
        });
        return;
      } finally {
        openingGrant = false;
      }
      if (gen !== pollGeneration) return;
      setValues({ metadataAccess: "verifying", grantError: null });
      let lastCheckError: string | null = null;
      const checkGrant = async (): Promise<boolean> => {
        try {
          const granted = await ui.hasWorkerObservabilityAccess();
          if (!granted) lastCheckError = null;
          return granted;
        } catch (err) {
          lastCheckError = err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.";
          return false;
        }
      };
      if (await checkGrant()) {
        if (gen === pollGeneration) { setValues({ metadataAccess: "granted", grantError: null }); }
        return;
      }
      const deadline = Date.now() + ACCESS_WAIT_MS;
      while (Date.now() < deadline) {
        await sleep(ACCESS_POLL_MS);
        if (gen !== pollGeneration) return;
        if (await checkGrant()) {
          if (gen === pollGeneration) { setValues({ metadataAccess: "granted", grantError: null }); }
          return;
        }
      }
      if (gen === pollGeneration) {
        setValues({
          metadataAccess: lastCheckError ? "error" : "missing",
          grantError: lastCheckError ?? "Workers Metadata Read permission was not granted. Approve access in the Cloudflare pop-up, then try again.",
        });
      }
    };

    return (
      <Section>
      <Field label="Cloudflare account" description="Choose the account that owns the Worker.">
        <Autocomplete
          name="accountId"
          value={values.accountId}
          placeholder="Choose an account"
          loadOptions={(query) => ui.listAccounts(query)}
          onChange={(accountId) => {
          if (accountId !== values.accountId) {
            setValues({ accountId, workerName: null });
            clearFields("workerName");
          }
        }}
        />
      </Field>
      <Field label="Worker" description="Queries telemetry only for this Worker.">
        <Autocomplete
          name="workerName"
          value={values.workerName}
          placeholder={values.accountId ? "Choose a Worker" : "Choose an account first"}
        disabled={!values.accountId}
          loadOptions={(query) => (values.accountId ? ui.listWorkers(values.accountId, query) : Promise.resolve([]))}
          onChange={(workerName) => setValues({ workerName })}
        />
      </Field>
        {status === "missing" && (
          <Notice
            tone={values.grantError ? "error" : "info"}
            action={{
              label: values.grantError ? "Retry" : "Grant Workers Metadata Read",
              onClick: () => void requestWorkerObservabilityGrant(),
            }}
          >
            {values.grantError ?? "Worker observability requires Workers Metadata Read permission (workers-scripts.metadata_read) in addition to Workers Observability Read."}
          </Notice>
        )}
        {status === "error" && (
          <Notice
            tone="error"
            action={{
              label: "Retry",
              onClick: () => retryCheck_requestWorkerObservabilityGrant(),
            }}
          >
            {values.grantError ?? "Could not verify permission status. Try again."}
          </Notice>
        )}
        {(status === "waiting" || status === "verifying") && (
          <Notice
            tone="info"
            action={status === "verifying" ? { label: "Retry", onClick: () => void requestWorkerObservabilityGrant() } : undefined}
          >
            {status === "verifying"
              ? "Verifying Workers Metadata Read authorization, or click Retry to open the pop-up again."
              : "Complete Workers Metadata Read authorization in the Cloudflare pop-up window."}
          </Notice>
        )}
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<CloudflareWorkerConfiguratorRpc, CloudflareWorkerConfiguratorValues>;
