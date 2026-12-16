import {
  Button,
  Field,
  HierarchyPicker,
  h,
  Section,
  type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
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
    const tools = values.tools?.split(",") ?? [];
    return (
      tools.length > 0 &&
      tools.length <= 50 &&
      tools.every(Boolean) &&
      new Set(tools).size === tools.length
    );
  },
  resourceUrl({ values, ui }) {
    return ui.selected(values.tools ?? "");
  },
  render({ values, ui, setValues }) {
    const selected = values.tools?.split(",").filter(Boolean) ?? [];
    const full = selected.length >= 50;
    return (
      <Section>
        <Field
          label="Add a plugin tool"
          description={
            full
              ? "You selected 50 tools. Remove one to add another."
              : "Choose up to 50 tools. Each call needs your approval. Newly installed or changed tools require reselection."
          }
        >
          <HierarchyPicker
            name="addTool"
            root={{ id: "root", title: "Plugin tools" }}
            searchPlaceholder="Search names and descriptions"
            disabled={full}
            value={null}
            loadItems={(request) => ui.browse(request)}
            onChange={(id) => {
              if (id && !full && !selected.includes(id))
                setValues({ tools: [...selected, id].join(",") });
            }}
          />
        </Field>
        {selected.length > 0 && (
          <Section title={"Allowed tools (" + selected.length + ")"}>
            {selected.map((name) => (
              <Button
                variant="secondary"
                onClick={() =>
                  setValues({ tools: selected.filter((other) => name !== other).join(",") || null })
                }
              >
                Remove {decodeURIComponent(name)}
              </Button>
            ))}
          </Section>
        )}
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<PickerApi, { tools: string | null }>;
