import type {
  ConfiguratorUIHierarchyPage,
  ConfiguratorUIHierarchyRequest,
} from "@gadgets/configurator-ui";

export interface PickerApi {
  browse(
    request: ConfiguratorUIHierarchyRequest,
    acceptedPatterns?: string[],
  ): Promise<ConfiguratorUIHierarchyPage>;
  choices(
    query: string,
    acceptedPatterns?: string[],
  ): Promise<{ value: string; title: string; subtitle?: string }[]>;
  selected(value: string): Promise<string>;
}
export type PickerValues = { value: string | null; mode: string };
