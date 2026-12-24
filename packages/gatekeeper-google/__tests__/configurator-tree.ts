// Drives a configurator, and reads the tree it renders through a mocked `@gadgets/configurator-ui`,
// whose `h` returns `{ component, props, children }`.

export type Values = Record<string, unknown>;
/** The Drive configurator, as its frame calls it. */
export type DriveSpec = {
  initial: Values;
  isReady(context: { values: Values; acceptedResourceUrlPatterns?: string[] }): boolean;
  resourceUrl(context: { values: Values; acceptedResourceUrlPatterns?: string[] }): string;
  initialValuesFromResourceUrl(context: {
    resourceUrl: string; resourceUrlPattern: string; ui: unknown; acceptedResourceUrlPatterns?: string[];
  }): Promise<Values>;
  render(context: unknown): unknown;
};

/**
 * Lets everything that waits on a promise already settled run. It uses no timer, so it does the
 * same under fake ones.
 */
export const answered = async () => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
};

export type Node = { component: unknown; props: Record<string, any>; children: unknown[] };

/** Every node in `tree`, depth first. */
export function nodes(tree: unknown): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!tree || typeof tree !== "object" || !("component" in tree)) return [];
  const node = tree as Node;
  return [node, ...nodes(node.children)];
}

/** The text `tree` renders. */
export function text(tree: unknown): string {
  if (typeof tree === "string") return tree;
  if (Array.isArray(tree)) return tree.map(text).join("");
  if (tree && typeof tree === "object" && "children" in tree) return text((tree as Node).children);
  return "";
}
