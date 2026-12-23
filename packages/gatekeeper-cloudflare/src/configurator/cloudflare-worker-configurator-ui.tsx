// Hand-maintained configurator UI for the worker-observability slice.
import { Autocomplete, Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflareWorkerConfiguratorRpc, CloudflareWorkerConfiguratorValues } from "./cloudflare-configurator-types";

export default {
  initial: { accountId: null, workerName: null },

  isReady({ values }) {
    return Boolean(values.accountId && values.workerName);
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

  render({ values, setValues, clearFields, ui }) {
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
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<CloudflareWorkerConfiguratorRpc, CloudflareWorkerConfiguratorValues>;
