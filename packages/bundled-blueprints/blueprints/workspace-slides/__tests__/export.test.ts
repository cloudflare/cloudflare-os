// An HTML/PDF export render: main(gadget, host) draws every slide into the print deck and nothing
// else -- no editor, no subscription, no focus. Its own file, because the client's state is the
// module's and the export flag is read once, when main() runs.
import { beforeAll, expect, it, vi } from "vitest";
import type { GadgetHost } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { Deck, GadgetStub } from "../files/lib/protocol.ts";
import type slides from "../files/client.ts";

const deck: Deck = {
  rev: 1, logo: null,
  slides: [
    { id: "s1", background: { color: "#FFFFFF" }, blocks: [{ id: "h1", type: "title", x: 36, y: 80, w: 700, props: { text: "Cover" } }] },
    { id: "s2", background: { color: "#FFFFFF" }, blocks: [{ id: "a1", type: "arrow", x: 0, y: 0, props: { x1: 100, y1: 600, x2: 500, y2: 600, label: "next" } }] },
  ],
};
const gadget = {
  subscribe: vi.fn(async () => {}),
  getDeck: vi.fn(async () => structuredClone(deck)),
  getUndoState: vi.fn(async () => ({ canUndo: false, canRedo: false })),
  getBrandAssets: vi.fn(async () => ({ coverOrange: "" })),
  getAsset: vi.fn(async () => null),
  missingSvgRasters: vi.fn(async () => []),
};
// The page's host during an export: nothing to return to, nowhere to report.
const host = { reportFocus: vi.fn(), onNavigate: vi.fn(async () => {}) } satisfies GadgetHost;
// What main() called before it finished (mocks are cleared between tests).
let boot: Record<string, number> = {};

beforeAll(async () => {
  Object.assign(globalThis, {
    gadgetExportFormatId: "pdf",
    matchMedia: (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    CSS: { escape: (v: string) => v, supports: () => false },
  });
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.animate = () => ({ finished: Promise.resolve(), cancel() {} }) as unknown as Animation;
  // Imported only now: the module reads matchMedia as it loads, which jsdom lacks until stubbed above.
  const entry = "../files/client.ts";
  const { default: app } = (await import(/* @vite-ignore */ entry)) as { default: typeof slides };
  await app.main(gadget as unknown as GadgetStub, host);
  boot = { getDeck: gadget.getDeck.mock.calls.length, subscribe: gadget.subscribe.mock.calls.length, reportFocus: host.reportFocus.mock.calls.length };
});

it("draws every slide into the print deck, and only that", () => {
  expect(document.documentElement.classList).toContain("slides-export");
  expect(document.getElementById("root")).toBeNull();
  const pages = document.querySelectorAll("#printDeck > .print-slide > .slide-frame");
  expect(pages).toHaveLength(2);
  expect(pages[0]!.textContent).toContain("Cover");
  expect(pages[1]!.querySelector('[data-block-id="a1"]')).not.toBeNull();
  expect(document.querySelector("#printDeck .focus-pick, #printDeck .pick-hit")).toBeNull();
});

it("neither subscribes to changes nor reports a focus", () => {
  expect(boot).toEqual({ getDeck: 1, subscribe: 0, reportFocus: 0 });
});
