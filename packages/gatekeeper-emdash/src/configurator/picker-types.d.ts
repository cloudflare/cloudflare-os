import type {
  ConfiguratorUIHierarchyPage,
  ConfiguratorUIHierarchyRequest,
} from "@gadgets/configurator-ui";

export interface PickerApi {
  browse(
    request: ConfiguratorUIHierarchyRequest,
    acceptedPatterns?: string[],
  ): Promise<ConfiguratorUIHierarchyPage>;
  selected(value: string): Promise<string>;
}
export type PickerValues = { value: string | null; mode: string };
