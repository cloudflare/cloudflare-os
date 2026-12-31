import { Autocomplete, Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflareWorkerConfiguratorRpc, CloudflareWorkerConfiguratorValues } from "./cloudflare-configurator-types";

export default {
  initial: { accountId: null, workerName: null },

  isReady({ values }) {
    return !!values.accountId && !!values.workerName;
  },

  resourceUrl({ values }) {
    return `https://dash.cloudflare.com/${values.accountId!}/workers/services/view/${values.workerName!}`;
  },

  render({ values, setValues, clearFields, ui }) {
    return <Section>
      <Field label="Cloudflare account">
        <Autocomplete
          name="accountId"
          value={values.accountId}
          placeholder="Choose an account"
          loadOptions={query => ui.listAccounts(query)}
          onChange={accountId => {
            // Drops the old account's Worker, which the new account may not have.
            clearFields("workerName");
            setValues({ accountId, workerName: null });
          }}
        />
      </Field>
      <Field label="Worker" description="Covers only this Worker.">
        <Autocomplete
          name="workerName"
          value={values.workerName}
          placeholder={values.accountId ? "Choose a Worker" : "Choose an account first"}
          loadOptions={query => values.accountId ? ui.listWorkers(values.accountId, query) : Promise.resolve([])}
          onChange={workerName => setValues({ workerName })}
          disabled={!values.accountId}
        />
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<CloudflareWorkerConfiguratorRpc, CloudflareWorkerConfiguratorValues>;
