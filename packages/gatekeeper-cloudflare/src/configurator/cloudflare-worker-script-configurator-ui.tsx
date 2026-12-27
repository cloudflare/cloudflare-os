// Picks one Worker, to read or to read and deploy.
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
      if (segments[1] === "workers" && segments[2] === "services" &&
          (segments.length === 5 && segments[3] === "view" ||
           segments.length === 6 && segments[3] === "edit" && segments[5] === "production")) {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        const param_workerName = decodeURIComponent(segments[4]!);
        if (!/^[a-z0-9_][a-z0-9_-]{0,254}$/i.test(param_workerName)) return {};
        return { accountId: param_accountId.toLowerCase(), workerName: param_workerName };
      }
      return {};
    } catch {
      return {};
    }
  },

  resourceUrl({ values, acceptedResourceUrlPatterns }) {
    const services = `https://dash.cloudflare.com/${encodeURIComponent(values.accountId!)}/workers/services`;
    const name = encodeURIComponent(values.workerName!);
    // Each type is chosen on its own card, so the one accepted type says which was picked.
    return acceptedResourceUrlPatterns?.some(pattern => pattern.includes("/services/edit/"))
      ? `${services}/edit/${name}/production`
      : `${services}/view/${name}`;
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
      <Field label="Worker" description="This connection covers only this Worker.">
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
