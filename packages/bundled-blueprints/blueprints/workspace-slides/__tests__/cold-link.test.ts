// Opening a one-slide deck at a link to a block that has since been deleted: the editor lands on
// the slide and tells the host so -- a null focus, since a lone slide is the deck itself -- even
// though nothing had been reported yet. Its own file: the client's state is the module's, and
// this is how it boots.
import { beforeAll, expect, it, vi } from "vitest";
import type { GadgetFocus, GadgetHost } from "@gadgets/bundled-blueprints/libraries/ui/client";
import type { Deck, GadgetStub } from "../files/lib/protocol.ts";
import type slides from "../files/client.ts";

const deck: Deck = {
  rev: 1, logo: null,
  slides: [{ id: "s1", background: { color: "#FFFFFF" }, blocks: [{ id: "h1", type: "title", x: 36, y: 80, w: 700, props: { text: "Cover" } }] }],
};
const gadget = {
  subscribe: vi.fn(async () => {}),
  getDeck: vi.fn(async () => structuredClone(deck)),
  getUndoState: vi.fn(async () => ({ canUndo: false, canRedo: false })),
  getBrandAssets: vi.fn(async () => ({ coverOrange: "" })),
  getAsset: vi.fn(async () => null),
  missingSvgRasters: vi.fn(async () => []),
};
const reports: Array<GadgetFocus | null> = [];
let landed: boolean | undefined;
const host: GadgetHost = {
  reportFocus: (focus) => { reports.push(focus); },
  onNavigate: async (navigate) => { landed = await navigate("s1#gone"); },
};

beforeAll(async () => {
  Object.assign(globalThis, {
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
});

it("lands on the slide and reports no focus, once", () => {
  expect(landed).toBe(true);
  expect(reports).toEqual([null]);
  expect(document.querySelector('#stage [data-block-id="h1"]')).not.toBeNull();
});
