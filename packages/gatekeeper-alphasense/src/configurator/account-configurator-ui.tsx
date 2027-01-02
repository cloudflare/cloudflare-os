import { Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type {
  AlphaSenseAccountConfiguratorRpc,
  AlphaSenseAccountConfiguratorValues,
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
        description="This binding grants access to the connected AlphaSense account: free document search, company and watchlist lookup, source types, Workflow Agent listing, AI credit usage logs, GenSearch result reading, and SuperAnalyst (Beta) reads — plus credit-gated GenSearch, Workflow Agent executions, and SuperAnalyst turns that require explicit approval before spending AI credits.">
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<AlphaSenseAccountConfiguratorRpc, AlphaSenseAccountConfiguratorValues>;
