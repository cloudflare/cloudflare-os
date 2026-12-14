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

function accepted(value: string | null, patterns?: readonly string[]) {
  const url = value?.trim();
  if (!url) return false;
  if (!patterns) return true;
  try {
    const parsed = new URL(url);
    if (parsed.search || parsed.hash || parsed.username || parsed.password) return false;
    return patterns.some((pattern) => new URLPattern(pattern).test(url.replace(/\/$/, "")));
  } catch {
    return false;
  }
}

export default {
  initial: { mode: "browse", value: null },
  initialValuesFromResourceUrl({ resourceUrl }) {
    return { mode: "url", value: resourceUrl };
  },
  isReady({ values, acceptedResourceUrlPatterns }) {
    return accepted(values.value, acceptedResourceUrlPatterns);
  },
  resourceUrl({ values, ui, acceptedResourceUrlPatterns }) {
    if (!accepted(values.value, acceptedResourceUrlPatterns))
      throw new Error("Choose a resource of the requested type.");
    return ui.selected(values.value?.trim() ?? "");
  },
  render({ values, ui, setValues, acceptedResourceUrlPatterns }) {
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
              loadOptions={(query) => ui.choices(query, acceptedResourceUrlPatterns?.slice())}
              onChange={(value) => setValues({ value })}
            />
          )}
        </Field>
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<PickerApi, PickerValues>;
