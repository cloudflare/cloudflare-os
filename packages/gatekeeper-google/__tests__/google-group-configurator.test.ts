// The Google Group connect dialog's Allow access step, rendered as plain objects: the real `h` and
// controls are the sandbox runtime's, supplied at load time.

import { afterEach, describe, expect, it, vi } from "vitest";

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

/** The dialog with Mail and Calendar included, on an account that holds neither grant. */
async function dialog(answer: (urls: string[]) => Promise<boolean>) {
  vi.resetModules();
  const spec = (await import("../src/configurator/google-group-configurator-ui")).default;
  const held = new Set<string>();
  const asked: string[][] = [];
  const context = {
    values: { include: "mail,calendar" },
    setValues: vi.fn(),
    ensureResources: (urls: string[]) => {
      asked.push(urls);
      return answer(urls);
    },
    ui: {
      canRead: async (part: string) => held.has(`https://groups.google.com/${part}`),
      listGroups: async () => [],
    },
  };
  const render = () => notices(spec.render(context as never));
  render();
  await vi.advanceTimersByTimeAsync(0);
  return { held, asked, render };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the Google Group connect dialog", () => {
  // Opening a second consent window closes the first, so every part waiting goes in one.
  it("asks for the access every included part lacks in one Google window", async () => {
    vi.useFakeTimers();
    let grant!: () => void;
    const page = await dialog(urls => new Promise(resolve => {
      grant = () => {
        for (const url of urls) page.held.add(url);
        resolve(true);
      };
    }));
    const asks = page.render().filter(notice => notice.action?.label === "Allow access");
    expect(asks).toHaveLength(1);
    expect(asks[0].text).toContain("Mail and Calendar are read from your own Google account");
    asks[0].action!.onClick();
    expect(page.asked).toEqual([["https://groups.google.com/mail", "https://groups.google.com/calendar"]]);
    grant();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.render()).toEqual([]);
  });

  // A host can answer as soon as Google's window opens, before anything is granted.
  it("waits for the grants themselves, not the host's answer", async () => {
    vi.useFakeTimers();
    const page = await dialog(async () => true);
    page.render().find(notice => notice.action?.label === "Allow access")!.action!.onClick();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.render().map(notice => notice.text)).toEqual([JSON.stringify(["Waiting for you to allow access in Google's window."])]);
    page.held.add("https://groups.google.com/mail");
    page.held.add("https://groups.google.com/calendar");
    await vi.advanceTimersByTimeAsync(2000);
    expect(page.render()).toEqual([]);
  });
});
