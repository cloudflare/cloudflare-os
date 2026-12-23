// Hand-maintained configurator UI for the account-observability slice.
import { Autocomplete, Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflareAccountConfiguratorRpc, CloudflareAccountConfiguratorValues } from "./cloudflare-configurator-types";

export default {
  initial: { accountId: null },

  isReady({ values }) {
    return Boolean(values.accountId);
  },

  initialValuesFromResourceUrl({ resourceUrl }) {
    try {
      const url = new URL(resourceUrl);
      if (url.origin !== "https://dash.cloudflare.com") return {};
      const segments = url.pathname.split("/").filter(Boolean);
      if (segments.length === 3 && segments[1] === "workers-and-pages" && segments[2] === "observability") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        return { accountId: param_accountId.toLowerCase() };
      }
      return {};
    } catch {
      return {};
    }
  },

  resourceUrl({ values }) {
    return `https://dash.cloudflare.com/${encodeURIComponent(values.accountId!)}/workers-and-pages/observability`;
  },

  render({ values, setValues, ui }) {
    return (
      <Section>
      <Field label="Cloudflare account" description="Queries telemetry across every Worker in this account.">
        <Autocomplete
          name="accountId"
          value={values.accountId}
          placeholder="Choose an account"
          loadOptions={(query) => ui.listAccounts(query)}
          onChange={(accountId) => setValues({ accountId })}
        />
      </Field>
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<CloudflareAccountConfiguratorRpc, CloudflareAccountConfiguratorValues>;
