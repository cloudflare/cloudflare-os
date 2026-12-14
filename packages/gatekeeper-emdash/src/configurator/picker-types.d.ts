export interface PickerApi {
  choices(
    query: string,
    acceptedPatterns?: string[],
  ): Promise<{ value: string; title: string; subtitle?: string }[]>;
  selected(value: string): Promise<string>;
}
export type PickerValues = { value: string | null; mode: string };
