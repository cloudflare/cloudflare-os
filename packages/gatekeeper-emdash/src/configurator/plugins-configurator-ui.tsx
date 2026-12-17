import {
  Button,
  Field,
  HierarchyPicker,
  h,
  Section,
  type ConfiguratorUISpec,
} from "@gadgets/configurator-ui";
import type { PickerApi } from "./picker-types";
function prefill(resourceUrl: string) {
  const params = new URLSearchParams(new URL(resourceUrl).hash.slice(1));
  const version = params.get("version");
  const pins = version?.startsWith("v2.") ? version.slice(3).split(".") : [];
  return params
    .getAll("tool")
    .map((name, i) => encodeURIComponent(name) + (pins[i] ? ":" + pins[i] : ""))
    .join(",");
}

function toolName(id: string) {
  return id.split(":")[0];
}

export default {
  initial: { tools: null, original: null },
  initialValuesFromResourceUrl({ resourceUrl }) {
    return { tools: prefill(resourceUrl), original: resourceUrl };
  },
  isReady({ values }) {
    const tools = values.tools?.split(",").map(toolName) ?? [];
    return (
      tools.length > 0 &&
      tools.length <= 50 &&
      tools.every(Boolean) &&
      new Set(tools).size === tools.length
    );
  },
  resourceUrl({ values, ui }) {
    if (values.original && values.tools === prefill(values.original))
      return ui.selected(values.original);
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
            selected.some((id) => !id.includes(":"))
              ? "To edit this older selection, remove all tools and choose them again. Renaming keeps your existing selection."
              : full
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
              if (id && !full && !selected.some((other) => toolName(other) === toolName(id)))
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
                Remove {decodeURIComponent(toolName(name))}
              </Button>
            ))}
          </Section>
        )}
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<PickerApi, { tools: string | null; original?: string | null }>;
