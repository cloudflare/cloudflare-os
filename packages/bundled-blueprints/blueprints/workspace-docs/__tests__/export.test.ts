// client.ts as browser export loads it: imported, then started with main() while
// `gadgetExportFormatId` names the format. Its own file, since the module starts once per page.
import { expect, it, vi } from "vitest";
import type { GadgetHost } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { GadgetStub, SubscribeSnapshot } from "../files/lib/protocol.ts";

it("does nothing until main(), then renders the document alone and reports no focus", async () => {
  Object.assign(globalThis, { matchMedia: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) });
  Element.prototype.scrollIntoView = vi.fn();
  const snapshot: SubscribeSnapshot = {
    revision: 1, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false },
    blocks: [{ id: "h", html: "<h1>Report</h1>", version: 1 }, { id: "p", html: "<p>Body</p>", version: 1 }, { id: "e", html: "<p><br></p>", version: 1 }],
  };
  const gadget = { subscribe: vi.fn(async () => snapshot), getSettings: vi.fn(async () => snapshot.settings), applyOperation: vi.fn() };
  const host = { reportFocus: vi.fn(), onNavigate: vi.fn(async (navigate: (anchor: string) => boolean | Promise<boolean>) => { await navigate("block/p"); }) } satisfies GadgetHost;
  // Not a literal specifier, so this Node-typed program does not type-check the entry under Node's
  // timer types; tsconfig.client.json checks it under the DOM's.
  const entry = "../files/client.ts";
  const client = await import(/* @vite-ignore */ entry) as { default: { main(gadget: GadgetStub, host?: GadgetHost): Promise<void> } };
  expect(document.body.children).toHaveLength(0);
  expect(document.head.querySelector("style")).toBeNull();
  expect(gadget.subscribe).not.toHaveBeenCalled();

  Object.assign(globalThis, { gadgetExportFormatId: "pdf" });
  await client.default.main(gadget as unknown as GadgetStub, host);
  expect(document.documentElement.classList.contains("document-export")).toBe(true);
  expect(document.querySelector(".bar, .outline, .bh, .pause-wrap")).toBeNull();
  const editor = document.querySelector<HTMLElement>(".editor")!;
  expect(editor.hasAttribute("contenteditable")).toBe(false);
  expect(Array.from(editor.children, (n) => (n as HTMLElement).style.display)).toEqual(["", "", "none"]);
  expect(gadget.subscribe).toHaveBeenCalledTimes(1);
  expect(gadget.applyOperation).not.toHaveBeenCalled();
  expect(host.reportFocus).not.toHaveBeenCalled();
});
