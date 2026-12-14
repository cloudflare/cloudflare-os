import {
  Autocomplete,
  Field,
  h,
  RadioCards,
  Section,
  TextInput,
  type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
import type { PickerApi, PickerValues } from "./picker-types";

export default {
  initial: { mode: "browse", value: null },
  initialValuesFromResourceUrl({ resourceUrl }) {
    return { mode: "url", value: resourceUrl };
  },
  isReady({ values }) {
    return !!values.value?.trim();
  },
  resourceUrl({ values, ui }) {
    return ui.selected(values.value?.trim() ?? "");
  },
  render({ values, ui, setValues }) {
    return (
      <Section>
        <RadioCards
          value={values.mode}
          options={[
            {
              value: "browse",
              title: "Choose on this site",
              description: "Find an EmDash resource by name or ID.",
            },
            {
              value: "url",
              title: "Use a link",
              description: "Paste the exact resource URL for this connection.",
            },
          ]}
          onChange={(mode) => setValues({ mode, value: null })}
        />
        <Field label={values.mode === "url" ? "EmDash URL" : "Resource"}>
          {values.mode === "url" ? (
            <TextInput
              name="value"
              value={values.value}
              placeholder="https://example.com/_emdash/admin"
              onChange={(value) => setValues({ value })}
            />
          ) : (
            <Autocomplete
              name="value"
              value={values.value}
              placeholder="Search EmDash"
              loadOptions={(query) => ui.choices(query)}
              onChange={(value) => setValues({ value })}
            />
          )}
        </Field>
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<PickerApi, PickerValues>;
