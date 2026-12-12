// The editor opening a long document, in a page of its own: client.ts is a gadget entry, started
// once, with main(), and client.test.ts's page opens with one block.
import { expect, it, vi } from "vitest";
import type { GadgetStub, StoredBlock, SubscribeSnapshot } from "../files/lib/protocol.ts";

// Spread into one call, each block an argument, a long document overflows the call stack (in
// Chromium, at about 120k blocks): the blocks go in as one fragment, each acknowledged as shown.
it("opens a long document in one insertion, with nothing to save", async () => {
  Object.assign(globalThis, { matchMedia: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }) });
  Element.prototype.scrollIntoView = vi.fn();
  const blocks: StoredBlock[] = Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}`, html: i % 100 ? `<p>Line ${i}</p>` : `<h2>Part ${i}</h2>`, version: 1 }));
  const snapshot: SubscribeSnapshot = { revision: 1, title: "Doc", lastModified: 0, settings: { font: "sans", wide: false }, blocks };
  const gadget: Partial<GadgetStub> = {
    subscribe: vi.fn(async () => snapshot),
    getSettings: vi.fn(async () => snapshot.settings),
    applyOperation: vi.fn(async () => ({ status: "applied" as const, revision: 2, conflicts: [] })),
  };
  const replace = vi.spyOn(Element.prototype, "replaceChildren");
  // Imported here, not statically: the entry runs against the globals set above, and is
  // type-checked by tsconfig.client.json under the DOM's timer types, not this program's (as in client.test.ts).
  const entry = "../files/client.ts";
  const client = await import(/* @vite-ignore */ entry) as { default: { main(gadget: GadgetStub): Promise<void> } };
  await client.default.main(gadget as GadgetStub);
  const editor = document.querySelector(".editor")!;
  expect(editor.children).toHaveLength(1000);
  expect(replace.mock.calls.filter((_, i) => replace.mock.contexts[i] === editor)).toEqual([[expect.any(DocumentFragment)]]);
  // No call took a block, or an outline item, an argument each.
  expect(Math.max(...replace.mock.calls.map((args) => args.length))).toBeLessThanOrEqual(1);
  window.dispatchEvent(new Event("pagehide"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(gadget.applyOperation).not.toHaveBeenCalled();
}, 20_000);
