// Hand-maintained configurator UI for the worker-script slice.
import { Autocomplete, Field, h, Notice, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflarePlatformConfiguratorRpc, CloudflareWorkerScriptConfiguratorValues } from "./cloudflare-configurator-types";

let loadGeneration = 0;
let activeLoadNotice = false;

export default {
  initial: { accountId: null, scriptName: null, notice: null },

  isReady({ values }) {
    return Boolean(values.accountId && values.scriptName);
  },

  initialValuesFromResourceUrl({ resourceUrl }) {
    try {
      const url = new URL(resourceUrl);
      if (url.origin !== "https://dash.cloudflare.com") return {};
      const segments = url.pathname.split("/").filter(Boolean);
      if (segments.length === 5 && segments[1] === "workers" && segments[2] === "services" && segments[3] === "view") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        const param_scriptName = decodeURIComponent(segments[4]!);
        if (!/^[a-z0-9_][a-z0-9_-]{0,254}$/i.test(param_scriptName)) return {};
        return { accountId: param_accountId.toLowerCase(), scriptName: param_scriptName };
      }
      return {};
    } catch {
      return {};
    }
  },

  resourceUrl({ values }) {
    return `https://dash.cloudflare.com/${encodeURIComponent(values.accountId!)}/workers/services/view/${encodeURIComponent(values.scriptName!)}`;
  },

  render({ values, setValues, clearFields, ui }) {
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
            loadGeneration++; activeLoadNotice = false; setValues({ accountId, scriptName: null, notice: null });
            clearFields("scriptName");
          }
        }}
        />
      </Field>
      <Field label="Worker script" description="Inspect settings, versions, deployments, and source modules for this Worker.">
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
        {values.notice ? <Notice tone="error">{values.notice}</Notice> : null}
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<CloudflarePlatformConfiguratorRpc, CloudflareWorkerScriptConfiguratorValues>;
