import { CheckboxList, Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { PickerApi } from "./picker-types";
export default {
  initial: { tools: null },
  initialValuesFromResourceUrl({ resourceUrl }) {
    return {
      tools: new URLSearchParams(new URL(resourceUrl).hash.slice(1))
        .getAll("tool")
        .map(encodeURIComponent)
        .join(","),
    };
  },
  isReady({ values }) {
    return !!values.tools;
  },
  resourceUrl({ values, ui }) {
    return ui.selected(values.tools ?? "");
  },
  render({ values, ui, setValues }) {
    return (
      <Section>
        <Field
          label="Allowed plugin tools"
          description="Each call needs your approval. Newly installed or changed tools require reselection."
        >
          <CheckboxList
            name="tools"
            value={values.tools}
            loadOptions={() => ui.choices("")}
            onChange={(tools) => setValues({ tools })}
          />
        </Field>
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<PickerApi, { tools: string | null }>;
