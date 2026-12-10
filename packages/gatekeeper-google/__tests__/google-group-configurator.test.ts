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

/** The dialog with `values`, on an account that doesn't let this app read its mail yet. */
async function dialog(answer: (urls: string[]) => Promise<boolean>, values: Record<string, string> = {}) {
  vi.resetModules();
  const spec = (await import("../src/configurator/google-group-configurator-ui")).default;
  let held = false;
  const asked: string[][] = [];
  const canReadMail = vi.fn(async () => held);
  const context = {
    values,
    setValues: vi.fn(),
    ensureResources: (urls: string[]) => {
      asked.push(urls);
      return answer(urls);
    },
    ui: { canReadMail, listGroups: async () => [] },
  };
  const render = () => notices(spec.render(context as never));
  render();
  await vi.advanceTimersByTimeAsync(0);
  return { grant: () => { held = true; }, asked, canReadMail, render };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the Google Group connect dialog", () => {
  // A host can answer as soon as Google's window opens, before anything is granted.
  it("waits for the Gmail grant itself, not the host's answer", async () => {
    vi.useFakeTimers();
    const page = await dialog(async () => true);
    page.render().find(notice => notice.action?.label === "Allow access")!.action!.onClick();
    expect(page.asked).toEqual([["https://groups.google.com/mail"]]);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.render().map(notice => notice.text)).toEqual([JSON.stringify(["Waiting for you to allow access in Google's window."])]);
    page.grant();
    await vi.advanceTimersByTimeAsync(2000);
    expect(page.render()).toEqual([]);
  });

  it("asks for no Gmail access for a connection that leaves the group's mail out", async () => {
    vi.useFakeTimers();
    const page = await dialog(async () => true, { mail: "off" });
    expect(page.render()).toEqual([]);
    expect(page.canReadMail).not.toHaveBeenCalled();
  });
});
