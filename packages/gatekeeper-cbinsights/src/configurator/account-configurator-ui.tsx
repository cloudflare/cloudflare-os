import { Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type {
  CbiAccountConfiguratorRpc,
  CbiAccountConfiguratorValues,
} from "./account-configurator-types";

export default {
  initial: { confirmed: "yes" },

  isReady() {
    return true;
  },

  resourceUrl({ ui }) {
    return ui.resourceUrl();
  },

  render() {
    return <Section>
      <Field
        label="Whole-account access"
        description="This binding grants access to the connected CB Insights API account: free credit checks and organization lookups, plus credit-consuming datasets (firmographics, funding, investments, exits, relationships, leadership, Mosaic scores, strategy maps, scouting reports, ChatCBI, and RAG) subject to your CB Insights contract entitlements.">
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<CbiAccountConfiguratorRpc, CbiAccountConfiguratorValues>;
