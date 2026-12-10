// The Google Group connect dialog's Allow access steps, rendered as plain objects: the real `h` and
// controls are the sandbox runtime's, supplied at load time.

import { describe, expect, it, vi } from "vitest";

vi.mock("@gadgets/configurator-ui", () => ({
  h: (component: unknown, props: unknown, ...children: unknown[]) => ({ component, props, children }),
  Fragment: "Fragment", Autocomplete: "Autocomplete", CheckboxList: "CheckboxList", Field: "Field",
  Notice: "Notice", RadioCards: "RadioCards", Section: "Section",
}));

type Node = { component?: unknown; props?: Record<string, unknown> | null; children?: unknown[] };

/** Every Notice in `node`, with its text and action. */
function notices(node: unknown): Array<{ text: string; action?: { label: string; onClick(): void } }> {
  if (Array.isArray(node)) return node.flatMap(notices);
  const item = node as Node | null;
  if (!item || typeof item !== "object") return [];
  if (item.component === "Notice") {
    return [{
      text: JSON.stringify(item.children),
      ...(item.props?.action ? { action: item.props.action as { label: string; onClick(): void } } : {}),
    }];
  }
  return (item.children ?? []).flatMap(notices);
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe("the Google Group connect dialog", () => {
  it("keeps one part's Allow access going while another part's is asked for", async () => {
    vi.resetModules();
    const spec = (await import("../src/configurator/google-group-configurator-ui")).default;
    const held = new Set<string>();
    const grants = new Map<string, (granted: boolean) => void>();
    const context = {
      values: { include: "mail,calendar" },
      setValues: vi.fn(),
      ensureResources: (urls: string[]) => new Promise<boolean>(resolve => {
        grants.set(urls[0], granted => {
          if (granted) held.add(urls[0]);
          resolve(granted);
        });
      }),
      ui: {
        canRead: async (part: string) => held.has(`https://groups.google.com/${part}`),
        listGroups: async () => [],
      },
    };
    const render = () => notices(spec.render(context as never));

    render();
    await flush();
    const asks = render().filter(notice => notice.action?.label === "Allow access");
    expect(asks).toHaveLength(2);
    // Mail first, then Calendar before Google's window for Mail is done with.
    for (const notice of asks) notice.action!.onClick();
    grants.get("https://groups.google.com/mail")!(true);
    grants.get("https://groups.google.com/calendar")!(true);
    await flush();
    expect(render()).toEqual([]);
  });
});
