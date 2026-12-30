import { describe, expect, it } from "vitest";
import { normalizeFocus } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { blockSummary, blockText, formatAnchor, parseAnchor, slideFocus, slideTitle } from "../files/lib/focus.ts";
import type { Block, Slide } from "../files/lib/protocol.ts";

const block = (id: string, type: string, props: Block["props"] = {}, size: Partial<Block> = {}): Block => ({ id, type, x: 0, y: 0, props, ...size });
// A block whose props are as loose as JSON gets.
const looseBlock = (type: string, props: Record<string, unknown>) => block("x", type, props as Block["props"]);
const slide = (id: string, blocks: Block[]): Slide => ({ id, background: {}, blocks });
const title = block("h1", "title", { text: "Revenue  by\nquarter" });
const body = block("t1", "text", { text: "Up 12% on last year" });
const image = block("i1", "image", { src: `data:image/png;base64,${"A".repeat(500)}` }, { w: 320, h: 180 });
const s3 = slide("s3", [title, body, image]);
const spot = (blocks: Block[], extra: Partial<Parameters<typeof slideFocus>[0]> = {}) =>
  normalizeFocus(slideFocus({ slide: s3, index: 2, slideCount: 5, blocks, selectedText: "", ...extra }));

describe("anchors", () => {
  it("reads a slide, a block, and several blocks", () => {
    expect(parseAnchor("s3")).toEqual({ slideId: "s3", blockIds: [] });
    expect(parseAnchor("s3#b7")).toEqual({ slideId: "s3", blockIds: ["b7"] });
    expect(parseAnchor("s3#b7,b9")).toEqual({ slideId: "s3", blockIds: ["b7", "b9"] });
  });

  it.each(["", "#b7", "s3#", "s3##b7", "s3#b7#b9", "s 3", "s3#b7, b9", "s3#b7,", "s3#,b7", "s3#%ZZ", "%E0%A4%A#b7", "s3#b7,%", "s3#%u", `s${"x".repeat(300)}`])(
    "rejects %j",
    (anchor) => expect(parseAnchor(anchor)).toBeNull(),
  );

  it("writes what it reads", () => {
    expect(formatAnchor("s3")).toBe("s3");
    expect(formatAnchor("s3", ["b7", "b9"])).toBe("s3#b7,b9");
    expect(parseAnchor(formatAnchor("s3", ["b7", "b9"]))).toEqual({ slideId: "s3", blockIds: ["b7", "b9"] });
  });

  it("escapes the ids' #, commas, spaces and %, so they round-trip", () => {
    const slideId = "deck #1", blockIds = ["a,b", "c d", "50%", "é#"];
    const anchor = formatAnchor(slideId, blockIds);
    expect(anchor).toBe("deck%20%231#a%2Cb,c%20d,50%25,é%23");
    expect(parseAnchor(anchor)).toEqual({ slideId, blockIds });
    expect(parseAnchor(formatAnchor("s,1"))).toEqual({ slideId: "s,1", blockIds: [] });
  });

  it("keeps non-ASCII ids at their own length", () => {
    const id = "é".repeat(90);
    const anchor = formatAnchor("s3", [id]);
    expect(anchor).toBe(`s3#${id}`);
    expect(parseAnchor(anchor)).toEqual({ slideId: "s3", blockIds: [id] });
  });

  it("round-trips ids with lone surrogates, through a URL too", () => {
    const slideId = "s\uD800", blockIds = ["b\uDFFF", "b7"];
    const anchor = formatAnchor(slideId, blockIds);
    expect(anchor).toBe("s%uD800#b%uDFFF,b7");
    const url = new URLSearchParams(new URLSearchParams({ at: anchor }).toString());
    expect(parseAnchor(url.get("at")!)).toEqual({ slideId, blockIds });
    expect(normalizeFocus(slideFocus({ slide: slide(slideId, [body]), index: 0, slideCount: 2, blocks: [body], selectedText: "" }))?.anchor).toBe("s%uD800#t1");
  });

  it("keeps the ids that fit the host's anchor limit, or just the slide", () => {
    const ids = Array.from({ length: 40 }, (_, i) => `block-${String(i).padStart(3, "0")}`);
    const anchor = formatAnchor("s3", ids);
    expect(anchor.length).toBeLessThanOrEqual(256);
    expect(parseAnchor(anchor)?.blockIds).toEqual(ids.slice(0, parseAnchor(anchor)!.blockIds.length));
    expect(parseAnchor(anchor)!.blockIds.length).toBeGreaterThan(10);
    expect(formatAnchor("s3", ["x".repeat(300)])).toBe("s3");
  });
});

describe("block text", () => {
  it("reads each component's words", () => {
    expect(blockText(block("c", "card", { eyebrow: "Q3", title: "Revenue", body: "" }))).toBe("Q3\nRevenue");
    expect(blockText(block("b", "box", { title: "Risks", body: "Supply" }))).toBe("Risks\nSupply");
    expect(blockText(block("a", "arrow", { label: "then" }))).toBe("then");
    expect(blockText(block("l", "logo", { text: "Acme" }))).toBe("Acme");
    expect(blockText(block("l", "logo"))).toBe("Workspace");
    expect(blockText(block("l", "logo", { text: "" }))).toBe("");
    expect(blockText(block("l", "logo", { src: "asset:abc", alt: "Acme logo", text: "Acme" }))).toBe("Acme logo");
    expect(blockText(block("l", "logo", { src: "asset:abc" }))).toBe("");
    expect(spot([block("l", "logo", { text: "" })])).toEqual({ anchor: "s3#l", label: "Slide 3 › Logo", context: "Logo" });
    expect(blockText(block("p", "tonePill", { text: "New" }))).toBe("New");
    expect(blockText(block("v", "svg", { markup: "<svg><text>hi</text></svg>" }))).toBe("");
  });

  it("describes artwork by kind and size, never by its data", () => {
    expect(blockSummary(image)).toBe("Image (320×180)");
    expect(blockSummary(block("v", "svg", { markup: "<svg/>" }, { w: 100, h: 80 }))).toBe("SVG graphic (100×80)");
    expect(blockSummary(block("sh", "shape", { kind: "ellipse" }))).toBe("Shape (ellipse)");
    expect(blockSummary(block("sh", "shape"))).toBe("Shape (rect)");
    expect(blockSummary(block("d", "divider"))).toBe("Divider");
    expect(blockSummary(block("x", "mystery"))).toBe("Block");
    for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect(blockSummary(block("x", type))).toBe("Block");
  });

  it("never takes a noun from the object prototype", () => {
    expect(spot([block("x", "constructor")])).toEqual({ anchor: "s3#x", label: "Slide 3 › Block", context: "Block" });
  });

  // The deck is JSON an agent writes: a text may come in as a number or flag, which the stage writes out.
  it("reads a number or boolean as the stage writes it out, and never an object", () => {
    expect(blockText(looseBlock("text", { text: 42 }))).toBe("42");
    expect(blockText(looseBlock("text", { text: 0 }))).toBe("0");
    expect(blockText(looseBlock("title", { text: false }))).toBe("false");
    expect(blockText(looseBlock("bulletList", { text: 7 }))).toBe("7");
    expect(blockText(looseBlock("card", { eyebrow: 2026, title: true, body: 0 }))).toBe("2026\ntrue\n0");
    expect(blockText(looseBlock("box", { title: 1, body: false }))).toBe("1\nfalse");
    expect(blockText(looseBlock("logo", { text: 42 }))).toBe("42");
    expect(blockText(looseBlock("text", { text: {} }))).toBe("");
    expect(slideTitle(slide("s", [looseBlock("title", { text: 2026 })]))).toBe("2026");
  });

  it("reads an arrow's label and an image's alt only when shown, and a logo image's alt only as text", () => {
    expect(blockText(looseBlock("arrow", { label: 1 }))).toBe("1");
    expect(blockText(looseBlock("arrow", { label: false }))).toBe("");
    expect(blockText(looseBlock("image", { src: "asset:abc", alt: true }))).toBe("true");
    expect(blockText(looseBlock("image", { src: "asset:abc", alt: 42 }))).toBe("42");
    expect(blockText(looseBlock("image", { src: "asset:abc", alt: 0 }))).toBe("");
    expect(blockText(looseBlock("image", { src: "", alt: 42 }))).toBe("");
    expect(blockText(looseBlock("logo", { src: "asset:abc", alt: 42 }))).toBe("");
  });

  it.each([
    ["1\n2\n3\n4\n5\n6\n7\n8", "1\n2\n3\n4\n5\n6"],
    ["  one  \n\n  \ntwo\n3\n4\n5\n6\n7", "one\ntwo\n3\n4\n5\n6"],
    [" \n\n  ", ""],
  ])("reads bullet list %j as the items it shows: trimmed, non-blank, the first six", (text, shown) => {
    expect(blockText(block("b", "bulletList", { text }))).toBe(shown);
  });
});

describe("slideFocus", () => {
  it("names the slide by number and title", () => {
    expect(spot([])).toEqual({ anchor: "s3", label: "Slide 3 › “Revenue by quarter”" });
    expect(normalizeFocus(slideFocus({ slide: slide("s9", [body]), index: 0, slideCount: 2, blocks: [], selectedText: "" })))
      .toEqual({ anchor: "s9", label: "Slide 1" });
  });

  it("reports nothing on a deck of one slide with nothing picked, unless text is selected", () => {
    expect(slideFocus({ slide: s3, index: 0, slideCount: 1, blocks: [], selectedText: "" })).toBeNull();
    expect(normalizeFocus(slideFocus({ slide: s3, index: 0, slideCount: 1, blocks: [], selectedText: "by quarter" })))
      .toEqual({ anchor: "s3", label: "Slide 1 › “Revenue by quarter”", context: "by quarter" });
  });

  it("quotes one block's words and gives them as context", () => {
    expect(spot([title])).toEqual({ anchor: "s3#h1", label: "Slide 3 › “Revenue by quarter”", context: "Revenue  by\nquarter" });
    expect(spot([body], { selectedText: "12%" })).toEqual({ anchor: "s3#t1", label: "Slide 3 › “Up 12% on last year”", context: "12%" });
  });

  it("names wordless blocks by kind, without leaking media", () => {
    const focus = spot([image]);
    expect(focus).toEqual({ anchor: "s3#i1", label: "Slide 3 › Image", context: "Image (320×180)" });
    const svgFocus = spot([block("v1", "svg", { markup: `<svg>${"<path d='M0 0'/>".repeat(50)}</svg>` }, { w: 10, h: 20 })]);
    expect(svgFocus).toEqual({ anchor: "s3#v1", label: "Slide 3 › Graphic", context: "SVG graphic (10×20)" });
  });

  it("sums up several blocks, one line each", () => {
    expect(spot([title, body, image])).toEqual({
      anchor: "s3#h1,t1,i1",
      label: "Slide 3 › 3 blocks",
      context: "Title: Revenue by quarter\nText: Up 12% on last year\nImage (320×180)",
    });
  });

  it("keeps the context within the host's limit", () => {
    const many = Array.from({ length: 30 }, (_, i) => block(`t${i}`, "text", { text: "word ".repeat(100) }));
    const focus = normalizeFocus(slideFocus({ slide: slide("s1", many), index: 0, slideCount: 2, blocks: many, selectedText: "" }));
    expect(focus!.context!.length).toBeLessThanOrEqual(2000);
    expect(focus!.context!.split("\n")[0]!.length).toBeLessThanOrEqual(200);
  });

  it("reports only the bullets a list shows, or names an empty list", () => {
    const list = block("b1", "bulletList", { text: "  one  \n\n  \ntwo\n3\n4\n5\n6\n7" });
    expect(spot([list])).toEqual({ anchor: "s3#b1", label: "Slide 3 › “one two 3 4 5 6”", context: "one\ntwo\n3\n4\n5\n6" });
    expect(spot([title, list])).toEqual({ anchor: "s3#h1,b1", label: "Slide 3 › 2 blocks", context: "Title: Revenue by quarter\nBullet list: one two 3 4 5 6" });
    const empty = block("b2", "bulletList", { text: " \n\n  " });
    expect(spot([empty])).toEqual({ anchor: "s3#b2", label: "Slide 3 › Bullet list", context: "Bullet list" });
    expect(spot([title, empty])!.context).toBe("Title: Revenue by quarter\nBullet list");
  });
});
