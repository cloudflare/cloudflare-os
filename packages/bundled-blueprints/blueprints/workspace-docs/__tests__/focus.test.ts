// The anchors and descriptions of lib/focus.ts, over editor markup built here: what the focus chip
// says, and which spot an anchor leads back to.
import { describe, expect, it, vi } from "vitest";
import { normalizeFocus } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { describeImage, describeRange, describeTarget, describeUnits, headingInView, kindLabel, parseAnchor, resolveAnchor, targetAt, textOf } from "../files/lib/focus.ts";

function editorWith(html: string) {
  const editor = document.createElement("div");
  editor.innerHTML = html;
  return editor;
}
const at = (editor: Element, id: string) => Array.from(editor.children).find((n) => n.getAttribute("data-block-id") === id) as HTMLElement;

describe("anchors", () => {
  it("parses each form, 0-based, and nothing else", () => {
    expect(parseAnchor("block/b_1")).toEqual({ block: "b_1" });
    expect(parseAnchor("block/t#r2c0")).toEqual({ block: "t", cell: [2, 0] });
    expect(parseAnchor("block/l#item3")).toEqual({ block: "l", item: [3] });
    expect(parseAnchor("block/l#item0-12-1")).toEqual({ block: "l", item: [0, 12, 1] });
    expect(parseAnchor("block/p#img1")).toEqual({ block: "p", image: 1 });
    expect(parseAnchor("block/a..b")).toEqual({ block: "a", end: "b" });
    for (const anchor of ["", "block/", "block/a b", "block/a.b", "block/a#r1", "block/a#rxc1", "block/a#item", "block/a#item0-", "block/a#item-1", "block/a#item0--1", "block/a#img", "block/a#img1#img2", "block/a..", "block/a..b..c", "slide/a", " block/a", "block/a\n"]) {
      expect(parseAnchor(anchor)).toBeNull();
    }
  });

  // The server takes any id of up to 100 characters.
  it("round-trips every id the server accepts, dots, hashes, percents and spaces included", () => {
    const ids = ["intro.v2", "a..b", "a#b", "50%", "with space", "..", "b_1", "é/ü"];
    const editor = document.createElement("div");
    for (const id of ids) editor.append(Object.assign(document.createElement("p"), { textContent: id }));
    Array.from(editor.children).forEach((n, i) => n.setAttribute("data-block-id", ids[i]!));
    const blocks = Array.from(editor.children) as HTMLElement[];
    for (const block of blocks) {
      const { anchor } = describeTarget({ block })!;
      expect(anchor).toMatch(/^block\/[^#\s.]+$/);
      expect(resolveAnchor(editor, parseAnchor(anchor)!)).toEqual({ block });
    }
    const run = describeTarget({ block: blocks[0]!, end: blocks[4]! })!.anchor;
    expect(parseAnchor(run)).toEqual({ block: "intro.v2", end: "with space" });
    expect(parseAnchor("block/a%23b#item2")).toEqual({ block: "a#b", item: [2] });
    for (const malformed of ["block/%", "block/%E0%A4%A", "block/a..%ZZ"]) expect(parseAnchor(malformed)).toBeNull();
  });

  // Text is kept as written: an id costs about its own length of the host's 256 characters.
  it("keeps a non-ASCII id as it is written", () => {
    const id = "é".repeat(90);
    const editor = editorWith(`<p data-block-id="${id}">x</p>`);
    const { anchor } = describeTarget({ block: at(editor, id) })!;
    expect(anchor).toBe(`block/${id}`);
    expect(anchor).toHaveLength(96);
    expect(resolveAnchor(editor, parseAnchor(anchor)!)).toEqual({ block: at(editor, id) });
  });

  it("names a run, cell, item or image too long for the host by its first block", () => {
    const editor = editorWith(`<p data-block-id="${"a".repeat(100)}">x</p><p data-block-id="${".".repeat(100)}">y</p>`);
    const [first, last] = Array.from(editor.children) as HTMLElement[];
    expect(describeTarget({ block: first!, end: last! })).toMatchObject({ anchor: `block/${"a".repeat(100)}`, label: "2 blocks" });
    expect(describeUnits(editor, [first!, last!])).toMatchObject({ anchor: `block/${"a".repeat(100)}`, context: "x\n\ny" });
    // 83 "%"s escape to 249 characters: the block's anchor fits, with a cell, item or image it would not.
    const long = "%25".repeat(83);
    const table = editorWith(`<table data-block-id="${"%".repeat(83)}"><tbody><tr><td>a</td></tr></tbody></table><ul data-block-id="${"%".repeat(83)}"><li>b</li></ul><p data-block-id="${"%".repeat(83)}"><img alt="c"></p>`);
    const [t, l, p] = Array.from(table.children) as HTMLElement[];
    expect(describeTarget({ block: t!, cell: t!.querySelector("td")! })!.anchor).toBe(`block/${long}`);
    expect(describeTarget({ block: l!, item: l!.querySelector("li")! })!.anchor).toBe(`block/${long}`);
    expect(describeImage(table, p!.querySelector("img")!)).toMatchObject({ anchor: `block/${long}`, context: "Image: c" });
  });

  // The server cuts an id at 100 characters, which can leave half an emoji; its anchor still leads
  // back to it, through a link's query string too.
  it("round-trips an id with a lone surrogate", () => {
    const editor = editorWith('<h1>Title</h1><p>x</p>');
    const [heading, broken] = Array.from(editor.children) as HTMLElement[];
    broken!.setAttribute("data-block-id", "a\uD83D");
    heading!.setAttribute("data-block-id", "h\uDE00");
    const { anchor } = describeTarget({ block: broken! })!;
    expect(anchor).toBe("block/a%uD83D");
    const carried = new URLSearchParams(new URLSearchParams({ at: anchor }).toString()).get("at")!;
    expect(resolveAnchor(editor, parseAnchor(carried)!)).toEqual({ block: broken });
    expect(describeTarget({ block: heading!, end: broken! })).toMatchObject({ anchor: "block/h%uDE00..a%uD83D" });
    expect(headingInView(editor, 0, true)).toMatchObject({ anchor: "block/h%uDE00" });
  });

  it("resolves to a block, cell, item, image or run on the page, falling back to the block", () => {
    const editor = editorWith('<p data-block-id="p">x<img alt="one"><b><img alt="two"></b></p><table data-block-id="t"><tbody><tr><td>a</td><td>b</td></tr></tbody></table><ul data-block-id="l"><li>one</li><ul><li>nested</li></ul><li>two</li></ul>');
    const [p, t, l] = Array.from(editor.children) as HTMLElement[];
    expect(resolveAnchor(editor, { block: "t", cell: [0, 1] })).toEqual({ block: t, cell: t!.querySelectorAll("td")[1] });
    expect(resolveAnchor(editor, { block: "t", cell: [5, 0] })).toEqual({ block: t });
    // Images are counted in document order, nested or not.
    expect(resolveAnchor(editor, parseAnchor("block/p#img1")!)).toEqual({ block: p, image: p!.querySelectorAll("img")[1] });
    expect(resolveAnchor(editor, { block: "p", image: 2 })).toEqual({ block: p });
    expect(resolveAnchor(editor, { block: "t", image: 0 })).toEqual({ block: t });
    // Counted as setChecked counts them: top-level items; then, under one, the items nested in it.
    expect(resolveAnchor(editor, { block: "l", item: [1] })).toEqual({ block: l, item: l!.lastElementChild });
    expect(resolveAnchor(editor, { block: "l", item: [0, 0] })).toEqual({ block: l, item: l!.querySelector("ul ul li") });
    expect(resolveAnchor(editor, { block: "l", item: [0, 1] })).toEqual({ block: l });
    expect(resolveAnchor(editor, { block: "l", item: [1, 0] })).toEqual({ block: l });
    expect(resolveAnchor(editor, { block: "p", item: [0] })).toEqual({ block: p });
    expect(resolveAnchor(editor, { block: "l", end: "p" })).toEqual({ block: p, end: l });
    expect(resolveAnchor(editor, { block: "p", end: "gone" })).toBeNull();
    expect(resolveAnchor(editor, { block: "gone" })).toBeNull();
    // A nested element with the id is not a block.
    l!.firstElementChild!.setAttribute("data-block-id", "inner");
    expect(resolveAnchor(editor, { block: "inner" })).toBeNull();
  });

  it("declines box-hidden blocks and falls back past box-hidden cells, items, and images", () => {
    const editor = editorWith([
      '<p data-block-id="vis">Shown</p>',
      '<p data-block-id="hid" hidden>Hidden</p>',
      '<p data-block-id="none" style="display:none">None</p>',
      '<p data-block-id="uf" hidden="until-found">Until found</p>',
      '<p data-block-id="cv" style="content-visibility:hidden">CV hidden</p>',
      '<p data-block-id="dc" style="display:contents">Boxless text</p>',
      '<p data-block-id="dce" style="display:contents"></p>',
      '<p data-block-id="dch" style="display:contents"><span style="display:none">Hidden</span></p>',
      '<p data-block-id="dcv" style="display:contents"><span style="visibility:hidden">Invisible</span></p>',
      '<p data-block-id="dcr" style="display:contents"><span style="visibility:hidden"><b style="visibility:visible">Reset</b></span></p>',
      '<div data-block-id="cvim" style="content-visibility:hidden"><img alt="skipped"></div>',
      '<ul data-block-id="cvl" style="content-visibility:hidden"><li style="display:contents">Skipped</li></ul>',
      '<table data-block-id="t"><tbody><tr hidden><td>r0</td></tr><tr><td style="display:none">r1c0</td><td>r1c1</td></tr></tbody></table>',
      '<ul data-block-id="l"><li hidden>h0</li><li>v1<ul style="display:none"><li>hsub</li></ul></li><li style="display:contents">c2</li><li style="display:contents"></li></ul>',
      '<p data-block-id="im"><img alt="h" hidden><img alt="v"></p>',
    ].join(""));
    const [vis, , , uf, cv, dc, , , , dcr, cvim, cvl, t, l, im] = Array.from(editor.children) as HTMLElement[];
    expect(resolveAnchor(editor, { block: "hid" })).toBeNull();
    expect(resolveAnchor(editor, { block: "none" })).toBeNull();
    expect(resolveAnchor(editor, { block: "vis", end: "hid" })).toBeNull();
    expect(resolveAnchor(editor, { block: "none", end: "vis" })).toBeNull();
    expect(resolveAnchor(editor, { block: "uf" })).toEqual({ block: uf });
    expect(resolveAnchor(editor, { block: "cv" })).toEqual({ block: cv });
    // `display: contents` blocks resolve only when they have visible rendered content.
    expect(resolveAnchor(editor, { block: "dc" })).toEqual({ block: dc });
    expect(resolveAnchor(editor, { block: "dce" })).toBeNull();
    expect(resolveAnchor(editor, { block: "dch" })).toBeNull();
    expect(resolveAnchor(editor, { block: "dcv" })).toBeNull();
    expect(resolveAnchor(editor, { block: "dcr" })).toEqual({ block: dcr });
    // A block with content-visibility:hidden is anchorable, but descendants skipped inside it fall back to the block.
    expect(resolveAnchor(editor, { block: "cvim", image: 0 })).toEqual({ block: cvim });
    expect(resolveAnchor(editor, { block: "cvl", item: [0] })).toEqual({ block: cvl });
    expect(resolveAnchor(editor, { block: "t", cell: [0, 0] })).toEqual({ block: t });
    expect(resolveAnchor(editor, { block: "t", cell: [1, 0] })).toEqual({ block: t });
    expect(resolveAnchor(editor, { block: "t", cell: [1, 1] })).toEqual({ block: t, cell: t!.querySelectorAll("td")[2] });
    expect(resolveAnchor(editor, { block: "l", item: [0] })).toEqual({ block: l });
    expect(resolveAnchor(editor, { block: "l", item: [1, 0] })).toEqual({ block: l });
    expect(resolveAnchor(editor, { block: "l", item: [1] })).toEqual({ block: l, item: l!.children[1] });
    expect(resolveAnchor(editor, { block: "l", item: [2] })).toEqual({ block: l, item: l!.children[2] });
    expect(resolveAnchor(editor, { block: "l", item: [3] })).toEqual({ block: l });
    expect(resolveAnchor(editor, { block: "im", image: 0 })).toEqual({ block: im });
    expect(resolveAnchor(editor, { block: "im", image: 1 })).toEqual({ block: im, image: im!.querySelectorAll("img")[1] });
    expect(resolveAnchor(editor, { block: "vis" })).toEqual({ block: vis });
    // A connected element whose stylesheet overrides `[hidden]` stays targetable.
    const style = document.createElement("style");
    style.textContent = ".shown-override { display: block; }";
    const shownImg = im!.querySelectorAll("img")[0]!;
    shownImg.className = "shown-override";
    document.head.append(style);
    document.body.append(editor);
    try {
      expect(resolveAnchor(editor, { block: "im", image: 0 })).toEqual({ block: im, image: shownImg });
    } finally {
      editor.remove();
      style.remove();
    }
  });
});

describe("descriptions", () => {
  const editor = editorWith([
    '<p data-block-id="intro">Intro\u200B text</p>',
    '<h2 data-block-id="h">Plan<br>ahead</h2>',
    '<pre data-block-id="c">a = 1\nb = 2</pre>',
    '<ol data-block-id="n"><li></li><li>Second</li></ol>',
    '<ul class="checklist" data-block-id="todo"><li></li></ul>',
    '<hr data-block-id="hr">',
    '<p data-block-id="img"><img src="data:image/png;base64,AAAA" alt="Revenue\u200B chart" width="240"></p>',
  ].join(""));

  it("names a block by its text under the heading before it, or by its kind", () => {
    expect(describeTarget({ block: at(editor, "intro") })).toEqual({ anchor: "block/intro", label: "“Intro text”", context: "Intro text" });
    expect(describeTarget({ block: at(editor, "h") })).toEqual({ anchor: "block/h", label: "Plan ahead", context: "Plan\nahead" });
    expect(describeTarget({ block: at(editor, "c") })).toEqual({ anchor: "block/c", label: "Plan ahead › “a = 1 b = 2”", context: "a = 1\nb = 2" });
    expect(describeTarget({ block: at(editor, "hr") })).toMatchObject({ anchor: "block/hr", label: "Plan ahead › Divider" });
    expect(describeTarget({ block: at(editor, "img") })).toMatchObject({ label: "Plan ahead › Image" });
  });

  it("numbers an empty list item from one", () => {
    expect(describeTarget({ block: at(editor, "n"), item: at(editor, "n").firstElementChild as HTMLLIElement })).toEqual({ anchor: "block/n#item0", label: "Plan ahead › List item 1", context: "" });
    expect(describeTarget({ block: at(editor, "todo"), item: at(editor, "todo").firstElementChild as HTMLLIElement })).toEqual({ anchor: "block/todo#item0", label: "Plan ahead › To-do 1", context: "[ ] " });
  });

  // As the editor nests them: in the item, or (Chrome's indent) in a bare list right after it.
  it("names a nested item by its place at each level, its own mark, and leads back to it", () => {
    const nested = editorWith('<h2>Plan</h2><ul class="checklist" data-block-id="t"><li>Parent<ul class="checklist"><li data-checked="true">Child</li><li></li></ul></li></ul><ol data-block-id="o"><li>one</li><li>two</li><ol><li>a</li><li>b<ol><li>deep</li></ol></li></ol></ol>');
    const t = at(nested, "t"), o = at(nested, "o");
    const [child, empty] = Array.from(t.querySelectorAll<HTMLLIElement>("li li"));
    const deep = o.querySelector<HTMLLIElement>("ol ol ol li")!;
    expect(describeTarget({ block: t, item: child! })).toEqual({ anchor: "block/t#item0-0", label: "Plan › “Child”", context: "[x] Child" });
    expect(describeTarget({ block: t, item: empty! })).toEqual({ anchor: "block/t#item0-1", label: "Plan › To-do 1.2", context: "[ ] " });
    expect(describeTarget({ block: o, item: deep })).toEqual({ anchor: "block/o#item1-1-0", label: "Plan › “deep”", context: "deep" });
    // A parent item's label and checked context stay on its own text, separate from subtasks,
    // while the whole list separates parent and child on their own lines.
    const parent = t.querySelector<HTMLLIElement>(":scope > li")!;
    expect(describeTarget({ block: t, item: parent })).toEqual({ anchor: "block/t#item0", label: "Plan › “Parent”", context: "[ ] Parent" });
    expect(textOf(t)).toBe("Parent\nChild");
    const checkedParent = editorWith('<ul class="checklist" data-block-id="cp"><li data-checked="true">Ship it<ul class="checklist"><li>Notify support</li></ul></li></ul>');
    const cp = at(checkedParent, "cp"), ship = cp.querySelector<HTMLLIElement>(":scope > li")!;
    expect(describeTarget({ block: cp, item: ship })).toEqual({ anchor: "block/cp#item0", label: "“Ship it”", context: "[x] Ship it" });
    expect(textOf(cp)).toBe("Ship it\nNotify support");
    for (const [block, item] of [[t, child!], [t, empty!], [o, deep]] as const) {
      expect(resolveAnchor(nested, parseAnchor(describeTarget({ block, item })!.anchor)!)).toEqual({ block, item });
    }
    expect(resolveAnchor(nested, parseAnchor("block/t#item0-5")!)).toEqual({ block: t });
    // The caret in a nested item is in that item.
    const caret = document.createRange();
    caret.setStart(child!.firstChild!, 2);
    expect(describeRange(nested, caret)).toMatchObject({ anchor: "block/t#item0-0", context: "[x] Child" });
  });

  // Markup pasted or written by an agent can wrap the nested list in the item.
  it("names an item of a list wrapped inside its item", () => {
    const wrapped = editorWith('<ul class="checklist" data-block-id="w"><li>Parent<div><ul class="checklist"><li data-checked="true">Wrapped</li></ul></div></li><li>Next</li></ul>');
    const w = at(wrapped, "w"), item = w.querySelector<HTMLLIElement>("li li")!;
    expect(targetAt(w, item.firstChild!)).toEqual({ block: w, item });
    const spot = describeTarget({ block: w, item })!;
    expect(spot).toEqual({ anchor: "block/w#item0-0", label: "“Wrapped”", context: "[x] Wrapped" });
    expect(resolveAnchor(wrapped, parseAnchor(spot.anchor)!)).toEqual({ block: w, item });
    const wrappedParent = w.querySelector<HTMLLIElement>(":scope > li")!;
    expect(describeTarget({ block: w, item: wrappedParent })).toEqual({ anchor: "block/w#item0", label: "“Parent”", context: "[ ] Parent" });
    expect(textOf(w)).toBe("Parent\nWrapped\nNext");
  });

  it("describes an image by its alt text and width, never its data", () => {
    expect(describeImage(editor, at(editor, "img").querySelector("img")!)).toEqual({ anchor: "block/img#img0", label: "Plan ahead › Image: “Revenue chart”", context: "Image: Revenue chart (240px wide)" });
  });

  // Each image of a paragraph is a spot of its own, which its anchor leads back to.
  it("names each image of a block by its place, alt text and width", () => {
    const two = editorWith('<h2 data-block-id="h">Figures</h2><p data-block-id="p">See <img alt="Before" style="width: 50%;"> and <img src="data:image/png;base64,AAAA" alt="After" width="120"></p>');
    const [before, after] = Array.from(at(two, "p").querySelectorAll("img"));
    expect(describeImage(two, before!)).toEqual({ anchor: "block/p#img0", label: "Figures › Image: “Before”", context: "Image: Before (50% wide)" });
    const spot = describeImage(two, after!)!;
    expect(spot).toEqual({ anchor: "block/p#img1", label: "Figures › Image: “After”", context: "Image: After (120px wide)" });
    expect(describeTarget(resolveAnchor(two, parseAnchor(spot.anchor)!)!)).toEqual(spot);
    // An image in a heading is under the heading before it.
    const marked = editorWith('<h1 data-block-id="h1">Intro</h1><h2 data-block-id="h2">Part <img alt="Mark"></h2>');
    const mark = describeImage(marked, at(marked, "h2").querySelector("img")!)!;
    expect(mark).toEqual({ anchor: "block/h2#img0", label: "Intro › Image: “Mark”", context: "Image: Mark" });
    expect(describeTarget(resolveAnchor(marked, parseAnchor(mark.anchor)!)!)).toEqual(mark);
  });

  it("describes a run of selected blocks, or items of one list", () => {
    const list = editorWith('<h1 data-block-id="t">Title</h1><ul data-block-id="l"><li>a</li><li>b</li></ul><p data-block-id="p">c</p>');
    const [, l, p] = Array.from(list.children);
    expect(describeUnits(list, [l!.children[0]!, l!.children[1]!])).toEqual({ anchor: "block/l", label: "Title › 2 items", context: "a\nb" });
    expect(describeUnits(list, [l!.children[1]!])).toEqual({ anchor: "block/l#item1", label: "Title › “b”", context: "b" });
    expect(describeUnits(list, [l!.children[1]!, p!])).toEqual({ anchor: "block/l..p", label: "Title › 2 blocks", context: "b\n\nc" });
    // Selecting a whole list item (or items) includes its nested subtasks on separate lines, in
    // both standard nested DOM and Chrome's sibling-list indent DOM, while keeping caret scope separate.
    const nested = editorWith('<h1 data-block-id="t">Plan</h1><ul class="checklist" data-block-id="c"><li data-checked="true">Ship it<ul class="checklist"><li>Notify support</li></ul></li><li>Publish release notes</li></ul>');
    const c = at(nested, "c");
    const [ship, publish] = Array.from(c.children) as HTMLLIElement[];
    expect(describeTarget({ block: c, item: ship! })).toEqual({ anchor: "block/c#item0", label: "Plan › “Ship it”", context: "[x] Ship it" });
    expect(describeUnits(nested, [ship!])).toEqual({ anchor: "block/c#item0", label: "Plan › “Ship it”", context: "[x] Ship it\n  [ ] Notify support" });
    expect(describeUnits(nested, [ship!, publish!])).toEqual({ anchor: "block/c", label: "Plan › 2 items", context: "[x] Ship it\n  [ ] Notify support\n[ ] Publish release notes" });
    // Indentation distinguishes which parent owns a subtask and keeps multi-line nested items indented.
    const altNested = editorWith('<ul class="checklist" data-block-id="c2"><li data-checked="true">Ship it</li><li>Notify support<ul class="checklist"><li>Publish<br>release notes</li></ul></li></ul>');
    const [aShip, aNotify] = Array.from(at(altNested, "c2").children) as HTMLLIElement[];
    expect(describeUnits(altNested, [aShip!, aNotify!])).toEqual({ anchor: "block/c2", label: "2 items", context: "[x] Ship it\n[ ] Notify support\n  [ ] Publish\n  release notes" });
    const sibling = editorWith('<ul class="checklist" data-block-id="s"><li data-checked="true">Ship it</li><ul><li>Notify support</li></ul><li>Publish release notes</li></ul>');
    const s = at(sibling, "s");
    const [sShip, , sPublish] = Array.from(s.children) as HTMLElement[];
    expect(describeUnits(sibling, [sShip!])).toEqual({ anchor: "block/s#item0", label: "“Ship it”", context: "[x] Ship it\n  [ ] Notify support" });
    expect(describeUnits(sibling, [sShip!, sPublish!])).toEqual({ anchor: "block/s", label: "2 items", context: "[x] Ship it\n  [ ] Notify support\n[ ] Publish release notes" });
    // A huge multi-line nested item is bounded before indenting continuation lines, keeping truncation intact.
    const tallNested = editorWith(`<ul data-block-id="tn"><li>Top<ul><li>${"x<br>".repeat(50_000)}</li></ul></li></ul>`);
    const tnSpot = normalizeFocus(describeUnits(tallNested, [at(tallNested, "tn").children[0]!]))!;
    expect(tnSpot.context!.length).toBe(2000);
    expect(tnSpot.context!.startsWith("Top\n  x\n  x\n")).toBe(true);
    expect(tnSpot.context!.endsWith("…")).toBe(true);
    // A selected table with one huge cell and thousands of short rows stays unpadded (no Markdown
    // padEnd blowup), and a long multi-block selection stops once the context budget is full.
    const skewedRows = `<tr><td>${"w".repeat(72_000)}</td><td>wide</td></tr>` + "<tr><td>a</td><td>b</td></tr>".repeat(7900);
    const big = editorWith(`<table data-block-id="skew"><tbody>${skewedRows}</tbody></table>` + Array.from({ length: 200 }, (_, i) => `<p data-block-id="b${i}">${"z".repeat(40)}</p>`).join(""));
    const [skewTable, ...paras] = Array.from(big.children) as HTMLElement[];
    const tableSpot = normalizeFocus(describeUnits(big, [skewTable!]))!;
    expect(tableSpot.anchor).toBe("block/skew");
    expect(tableSpot.context!.length).toBe(2000);
    expect(tableSpot.context!.startsWith("w".repeat(100))).toBe(true);
    expect(tableSpot.context!.endsWith("…")).toBe(true);
    const multiSpot = describeUnits(big, paras)!;
    expect(multiSpot.context!.length).toBeLessThan(2200);
  });

  it("describes a selection with its line breaks, and a caret at the editor's own level", () => {
    const range = document.createRange();
    range.setStart(at(editor, "intro").firstChild!, 7);
    range.setEnd(at(editor, "h").lastChild!, 2);
    expect(describeRange(editor, range)).toEqual({ anchor: "block/intro..h", label: "“text Plan ah”", context: "text\nPlan\nah" });
    range.setStart(editor, 2);
    range.collapse(true);
    expect(describeRange(editor, range)).toMatchObject({ anchor: "block/c" });
  });

  it("names the cell or item a selection is in, and the table or list one across several is in", () => {
    const doc = editorWith('<h2 data-block-id="h">Plan</h2><table data-block-id="t"><tbody><tr><td>Ada</td><td>Eng</td></tr></tbody></table><ul data-block-id="l"><li>milk</li><li>eggs</li></ul>');
    const [, t, l] = Array.from(doc.children) as HTMLElement[];
    const [ada, eng] = Array.from(t!.querySelectorAll("td"), (td) => td.firstChild!);
    const [milk, eggs] = Array.from(l!.querySelectorAll("li"), (li) => li.firstChild!);
    const range = document.createRange();
    const select = (from: Node, start: number, to: Node, end: number) => {
      range.setStart(from, start);
      range.setEnd(to, end);
      return describeRange(doc, range);
    };
    expect(select(eng!, 0, eng!, 2)).toEqual({ anchor: "block/t#r0c1", label: "Plan › Table › row 1, column 2", context: "En" });
    expect(select(eggs!, 1, eggs!, 3)).toEqual({ anchor: "block/l#item1", label: "Plan › “gg”", context: "gg" });
    expect(select(ada!, 1, eng!, 2)).toEqual({ anchor: "block/t", label: "Plan › “da En”", context: "da\tEn" });
    expect(select(milk!, 2, eggs!, 2)).toEqual({ anchor: "block/l", label: "Plan › “lk eg”", context: "lk\neg" });
  });

  it("reads table cells a tab apart and rows a line apart, and a cell alone as its text", () => {
    const table = editorWith("<table><tbody><tr><td>a</td><td>b<br>c</td></tr><tr><td>d</td><td></td></tr></tbody></table>");
    expect(textOf(table)).toBe("a\tb c\nd\t");
    expect(textOf(table.querySelector("td")!)).toBe("a");
  });

  // An empty cell holds a placeholder <br>, and a cell's own lines or tabs would forge rows and
  // columns: a table reads as the TSV of its cells.
  it("reads a table as TSV, an empty cell as nothing and a cell's lines on one", () => {
    const tsv = (rows: string) => textOf(editorWith(`<table data-block-id="t">${rows}</table>`).firstElementChild!);
    const editor = editorWith('<table data-block-id="t"><tbody><tr><td><br></td><td>Total</td></tr><tr><td>North</td><td>6</td></tr></tbody></table>');
    expect(textOf(at(editor, "t"))).toBe("\tTotal\nNorth\t6");
    expect(normalizeFocus(describeTarget({ block: at(editor, "t") }))?.context).toBe("\tTotal\nNorth\t6");

    const lines = editorWith('<table data-block-id="t"><tbody><tr><td>Line 1<br>Line 2</td><td>Total</td></tr><tr><td>North</td><td>6</td></tr></tbody></table>');
    const cell = lines.querySelector("td")!;
    expect(textOf(at(lines, "t"))).toBe("Line 1 Line 2\tTotal\nNorth\t6");
    expect(textOf(cell)).toBe("Line 1\nLine 2");
    expect(describeTarget({ block: at(lines, "t"), cell })?.context).toBe("Line 1\nLine 2");
    expect(tsv("<tbody><tr><td>a\tb</td><td>c</td></tr></tbody>")).toBe("a b\tc");

    expect(textOf(editorWith("<table><tbody><tr><td><br></td></tr></tbody></table>").querySelector("td")!)).toBe("");
    expect(textOf(editorWith("<table><tbody><tr><td>\u200B<br></td></tr></tbody></table>").querySelector("td")!)).toBe("");
    expect(tsv("<tbody><tr><td>Hi<br></td><td>x</td></tr></tbody>")).toBe("Hi\tx");
    expect(tsv("<tbody><tr><td><br></td></tr><tr><td><br></td></tr><tr><td>North</td></tr></tbody>")).toBe("\n\nNorth");
    expect(tsv("<thead></thead><tbody><tr><td>North</td><td>6</td></tr></tbody>")).toBe("North\t6");

    // Cells selected out of one row, with no row around them.
    const row = editorWith("<table><tbody><tr><td><br></td><td>Total</td></tr></tbody></table>").querySelector("tr")!;
    const range = document.createRange();
    range.selectNodeContents(row);
    expect(textOf(range.cloneContents())).toBe("\tTotal");

    // The markup's indentation between a table's rows is not text; a cell's own spaces are.
    expect(tsv("\n  <tbody>\n    <tr>\n      <td>A</td>\n      <td>B</td>\n    </tr>\n  </tbody>\n")).toBe("A\tB");
    const indented = editorWith('<table data-block-id="t">\n  <tbody>\n    <tr>\n      <td><br></td>\n      <td>Total</td>\n    </tr>\n    <tr>\n      <td>North</td>\n      <td> 6 </td>\n    </tr>\n  </tbody>\n</table>');
    expect(textOf(at(indented, "t"))).toBe("\tTotal\nNorth\t 6 ");
    expect(normalizeFocus(describeTarget({ block: at(indented, "t") }))?.context).toBe("\tTotal\nNorth\t 6");

    // A selection cut from inside table structure has no row or table around its pieces, and its
    // indentation is still not text.
    const people = editorWith('<table data-block-id="t">\n  <tbody>\n    <tr>\n      <td>Ada</td>\n      <td>Engineer</td>\n    </tr>\n    <tr>\n      <td>Bob</td>\n      <td>PM</td>\n    </tr>\n  </tbody>\n</table>');
    const [ada, engineer, , pm] = Array.from(people.querySelectorAll("td"), (td) => td.firstChild!);
    const across = document.createRange();
    across.setStart(ada!, 0);
    across.setEnd(engineer!, 8);
    expect(describeRange(people, across)).toMatchObject({ anchor: "block/t", context: "Ada\tEngineer" });
    across.setEnd(pm!, 2);
    expect(textOf(across.cloneContents())).toBe("Ada\tEngineer\nBob\tPM");
    const blank = editorWith("<table><tbody><tr>\n  <td><br></td>\n  <td>Total</td>\n</tr></tbody></table>").querySelector("tr")!;
    across.selectNodeContents(blank);
    expect(textOf(across.cloneContents())).toBe("\tTotal");
    // Spaces selected within a cell are the cell's own.
    const spaced = editorWith("<table><tbody><tr><td>A  da</td></tr></tbody></table>").querySelector("td")!.firstChild!;
    across.setStart(spaced, 1);
    across.setEnd(spaced, 3);
    expect(textOf(across.cloneContents())).toBe("  ");
  });

  it("trims the breaks ending a long code block, and keeps those inside it", () => {
    const code = editorWith('<pre data-block-id="c"></pre>');
    at(code, "c").textContent = `start${"\n".repeat(50_000)}end\n\n`;
    expect(textOf(at(code, "c"))).toBe(`start${"\n".repeat(50_000)}end`);
  });

  // Large and sparse tables stay linear (no per-row ConsString flattening) while preserving
  // internal blank rows ahead of later content through normalization.
  it("reads large and sparse tables linearly without dropping internal blank rows", () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `<tr><td>Row ${i}</td><td>${"x".repeat(40)}</td></tr>`).join("");
    const table = at(editorWith(`<table data-block-id="big"><tbody>${rows}</tbody></table>`), "big");
    const normalized = normalizeFocus(describeTarget({ block: table }))!;
    expect(normalized.context!.length).toBe(2000);
    expect(normalized.context!.startsWith("Row 0\t")).toBe(true);
    expect(normalized.context!.endsWith("…")).toBe(true);
    expect(textOf(table).endsWith(`Row 4999\t${"x".repeat(40)}`)).toBe(true);

    const sparse = at(editorWith(`<table data-block-id="sp"><tbody><tr><td>Header</td></tr>${"<tr><td><br></td></tr>".repeat(2000)}<tr><td>Total</td></tr></tbody></table>`), "sp");
    const sparseNorm = normalizeFocus(describeTarget({ block: sparse }))!;
    expect(sparseNorm.context).toBe(`Header${"\n".repeat(1993)}…`);
  });

  it("excludes an untouched next paragraph, item, or cell when a selection ends at its start", () => {
    const doc = editorWith(
      '<p data-block-id="one">First paragraph</p>'
      + '<p data-block-id="two">Second paragraph</p>'
      + '<p data-block-id="three">Third paragraph</p>'
      + '<ul data-block-id="list"><li>Item A</li><li>Item B</li></ul>'
      + '<table data-block-id="tbl"><tbody><tr><td>Ada</td><td>Engineer</td><td>PM</td></tr><tr><td>Grace</td><td><br></td><td>Lead</td></tr></tbody></table>'
      + '<p data-block-id="after"><img alt="Pic">Caption</p>',
    );
    const p1 = at(doc, "one"), p2 = at(doc, "two"), p3 = at(doc, "three"), list = at(doc, "list"), tbl = at(doc, "tbl"), after = at(doc, "after");
    const [liA, liB] = Array.from(list.querySelectorAll("li"));
    const [tdAda, tdEng, tdPm, tdGrace, , tdLead] = Array.from(tbl.querySelectorAll("td"));
    const r = document.createRange();
    // Shift+Down / triple-click on p1 ends at offset 0 of p2's first text node: stays on block/one.
    r.setStart(p1.firstChild!, 0);
    r.setEnd(p2.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/one", label: "“First paragraph”", context: "First paragraph" });
    // Ending at element offset 0 of p2 also excludes p2.
    r.setEnd(p2, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/one", label: "“First paragraph”", context: "First paragraph" });
    // Extending 1 character into p2 includes p2.
    r.setEnd(p2.firstChild!, 1);
    expect(describeRange(doc, r)).toMatchObject({ anchor: "block/one..two" });
    // Selecting p1 + p2 ending at start of p3 yields block/one..two (excluding p3).
    r.setEnd(p3.firstChild!, 0);
    expect(describeRange(doc, r)).toMatchObject({ anchor: "block/one..two" });
    // Selecting the first list item ending at offset 0 of the second stays on item0.
    r.setStart(liA!.firstChild!, 0);
    r.setEnd(liB!.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/list#item0", label: "“Item A”", context: "Item A" });
    // Selecting Ada through offset 0 of adjacent Engineer stays on r0c0 with no phantom trailing tab.
    r.setStart(tdAda!.firstChild!, 0);
    r.setEnd(tdEng!.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/tbl#r0c0", label: "Table › row 1, column 1", context: "Ada" });
    // Selecting Ada + Engineer through offset 0 of PM stays on the table and drops PM's phantom trailing tab.
    r.setStart(tdAda!.firstChild!, 0);
    r.setEnd(tdPm!.firstChild!, 0);
    expect(describeRange(doc, r)).toMatchObject({ anchor: "block/tbl", context: "Ada\tEngineer" });
    // A genuinely selected blank cell before untouched Lead keeps its tab.
    r.setStart(tdGrace!.firstChild!, 0);
    r.setEnd(tdLead!.firstChild!, 0);
    expect(describeRange(doc, r)).toMatchObject({ anchor: "block/tbl", context: "Grace\t" });
    // Crossing from a prior block into a table and ending at offset 0 of a later cell also drops the untouched cell's tab.
    r.setStart(liB!.firstChild!, 0);
    r.setEnd(tdPm!.firstChild!, 0);
    expect(describeRange(doc, r)).toMatchObject({ anchor: "block/list..tbl", context: "Item B\nAda\tEngineer" });
    // Selecting the last list item ending at offset 0 of the following table stays on item1.
    r.setStart(liB!.firstChild!, 0);
    r.setEnd(tbl, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/list#item1", label: "“Item B”", context: "Item B" });
    // Ending after an image in the next paragraph includes that paragraph (the image was selected).
    r.setStart(tdLead!.firstChild!, 0);
    r.setEnd(after.lastChild!, 0);
    expect(describeRange(doc, r)).toMatchObject({ anchor: "block/tbl..after" });
  });

  it("excludes an untouched leading paragraph, item, or cell when a selection starts at its end", () => {
    const doc = editorWith(
      '<p data-block-id="one">First paragraph</p>'
      + '<p data-block-id="two">Second paragraph</p>'
      + '<p data-block-id="three">Third paragraph</p>'
      + '<ul data-block-id="list"><li>Item A</li><li>Item B</li><li>Item C</li></ul>'
      + '<table data-block-id="tbl"><tbody><tr><td>Ada</td><td>Engineer</td><td>PM</td></tr></tbody></table>'
      + '<p data-block-id="after">After</p>',
    );
    const p1 = at(doc, "one"), p2 = at(doc, "two"), p3 = at(doc, "three"), list = at(doc, "list"), tbl = at(doc, "tbl"), after = at(doc, "after");
    const [liA, liB, liC] = Array.from(list.querySelectorAll("li"));
    const [tdAda, , tdPm] = Array.from(tbl.querySelectorAll("td"));
    const r = document.createRange();
    // Caret at end of p1 extended down into p2 excludes untouched p1.
    r.setStart(p1.firstChild!, p1.textContent!.length);
    r.setEnd(p2.firstChild!, 6);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/two", label: "“Second”", context: "Second" });
    // Extending from end of p1 to start of p3 isolates p2 alone.
    r.setEnd(p3.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/two", label: "“Second paragraph”", context: "Second paragraph" });
    // Shift+Right at the end of p1 to the start of p2 selects only the paragraph separator: stays on p1 without inverting, and omits the excerpt.
    r.setEnd(p2.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/one", label: "Paragraph" });
    r.setStart(p3.firstChild!, p3.textContent!.length);
    r.setEnd(liA!.firstChild!, 4);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/list#item0", label: "“Item”", context: "Item" });
    // Starting at end of p3 through item0 to start of item1 also isolates item0.
    r.setEnd(liB!.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/list#item0", label: "“Item A”", context: "Item A" });
    // Starting at end of item0 through item1 to start of item2 isolates item1.
    r.setStart(liA!.firstChild!, liA!.textContent!.length);
    r.setEnd(liC!.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/list#item1", label: "“Item B”", context: "Item B" });
    // Starting at end of Ada through Engineer to start of PM isolates r0c1 with no leading/trailing tab.
    r.setStart(tdAda!.firstChild!, tdAda!.textContent!.length);
    r.setEnd(tdPm!.firstChild!, 0);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/tbl#r0c1", label: "Table › row 1, column 2", context: "Engineer" });
    // Starting at end of Ada into following paragraph excludes Ada's leading tab while keeping Engineer + After.
    r.setEnd(after.firstChild!, after.textContent!.length);
    expect(describeRange(doc, r)).toMatchObject({ anchor: "block/tbl..after", context: "Engineer\tPM\nAfter" });
    // Starting at end of PM into following paragraph excludes the untouched table.
    r.setStart(tdPm!.firstChild!, tdPm!.textContent!.length);
    r.setEnd(after.firstChild!, after.textContent!.length);
    expect(describeRange(doc, r)).toEqual({ anchor: "block/after", label: "“After”", context: "After" });
  });

  it("reads a table's sections in visual row order even when tfoot precedes tbody in source", () => {
    const doc = editorWith(
      '<table data-block-id="t"><thead><tr><th>Amount</th></tr></thead><tfoot><tr><td>Total: 30</td></tr></tfoot><tbody><tr><td>10</td></tr><tr><td>20</td></tr></tbody></table>',
    );
    const tbl = at(doc, "t");
    expect(textOf(tbl)).toBe("Amount\n10\n20\nTotal: 30");
    expect(describeTarget({ block: tbl })).toMatchObject({ anchor: "block/t", context: "Amount\n10\n20\nTotal: 30" });
    // Cross-section selection fragment preserves visual order too.
    const r = document.createRange();
    r.selectNodeContents(tbl);
    expect(textOf(r.cloneContents())).toBe("Amount\n10\n20\nTotal: 30");
  });

  it("keeps unit replacement inside the selection, preserves HR/caption selections, and skips colgroup whitespace", () => {
    // 1. Replacement unit must stay inside the DOM Range (tfoot before tbody ending at tfoot tr).
    const earlyFoot = editorWith(
      '<table data-block-id="t"><tfoot><tr><td>F</td></tr></tfoot><tbody><tr><td>B</td></tr></tbody></table>',
    );
    const tdF = earlyFoot.querySelector("tfoot td")!;
    const tfootTr = earlyFoot.querySelector("tfoot tr")!;
    const r = document.createRange();
    r.setStart(tdF.firstChild!, 1);
    r.setEnd(tfootTr, 1);
    expect(describeRange(earlyFoot, r)).toEqual({ anchor: "block/t#r1c0", label: "Table › row 2, column 1", context: "F" });

    // 2. Forward trim skips excluded parent <li>'s nested descendants and lands on the sibling item.
    const nested = editorWith(
      '<ul data-block-id="list"><li>Parent<ul><li>Child 1</li><li>Child 2</li></ul></li><li>Next</li></ul>',
    );
    const [liParent, , , liNext] = Array.from(nested.querySelectorAll("li"));
    r.setStart(liParent!, liParent!.childNodes.length);
    r.setEnd(liNext!.firstChild!, 2);
    expect(describeRange(nested, r)).toEqual({ anchor: "block/list#item1", label: "“Ne”", context: "Ne" });
    // Range from end of Parent to offset 0 of Next selects only the list-item separator: stays on Parent and omits the excerpt.
    r.setEnd(liNext!.firstChild!, 0);
    expect(describeRange(nested, r)).toEqual({ anchor: "block/list#item0", label: "List item 1" });
    // Selecting text belonging to a parent <li> after a nested child <li> (ending at offset 0 of Next) keeps the list anchor instead of mis-anchoring to Child.
    const withTail = editorWith(
      '<ul data-block-id="l"><li>Parent<ul><li>Child<ul><li>Grandchild</li></ul></li></ul>Tail</li><li>Next</li></ul>',
    );
    const [, liChild, , liNext2] = Array.from(withTail.querySelectorAll("li"));
    r.setStart(liChild!, liChild!.childNodes.length);
    r.setEnd(liNext2!.firstChild!, 0);
    expect(describeRange(withTail, r)).toEqual({ anchor: "block/l", label: "“Tail”", context: "Tail" });
    // Extending 1 char into Next selects Tail + N, so the anchor still stays on the list rather than narrowing to Next.
    r.setEnd(liNext2!.firstChild!, 1);
    expect(describeRange(withTail, r)).toMatchObject({ anchor: "block/l", context: "Tail\nN" });
    // Selecting a later nested child plus parent Tail (skipping First) stays on the list rather than narrowing to Parent.
    const laterChild = editorWith(
      '<ul data-block-id="l"><li>Parent<ul><li>First</li><li>Second</li></ul>Tail</li></ul><p data-block-id="p">Next</p>',
    );
    const innerUl = laterChild.querySelector("li ul")!;
    const pNext2 = at(laterChild, "p");
    r.setStart(innerUl, 1);
    r.setEnd(pNext2.firstChild!, 0);
    expect(describeRange(laterChild, r)).toMatchObject({ anchor: "block/l", context: "Second\nTail" });

    // 3. Caption-only selection (from end of prior paragraph to offset 0 of first cell) stays anchored to the table.
    const captioned = editorWith(
      '<p data-block-id="p">A</p><table data-block-id="t"><caption>Cap</caption><tbody><tr><td>B</td></tr></tbody></table>',
    );
    const pA = at(captioned, "p"), tdB = captioned.querySelector("td")!;
    r.setStart(pA.firstChild!, 1);
    r.setEnd(tdB.firstChild!, 0);
    expect(describeRange(captioned, r)).toEqual({ anchor: "block/t", label: "“Cap”", context: "Cap" });
    // Including B alongside Cap also stays on the table rather than narrowing to r0c0.
    r.setEnd(tdB.firstChild!, 1);
    expect(describeRange(captioned, r)).toMatchObject({ anchor: "block/t", context: "Cap\nB" });

    // 4. A selected <hr> at the end of a leading block is visible content, so the leading block is kept.
    const withHr = editorWith('<blockquote data-block-id="q">A<hr></blockquote><p data-block-id="p">Next</p>');
    const q = at(withHr, "q"), pNext = at(withHr, "p");
    r.setStart(q.firstChild!, 1);
    r.setEnd(pNext.firstChild!, 4);
    expect(describeRange(withHr, r)).toMatchObject({ anchor: "block/q..p" });

    // 5. Indentation inside <colgroup> does not create a phantom blank TSV row when reordered before tfoot.
    const withColgroup = editorWith(
      '<table data-block-id="c"><thead><tr><th>H</th></tr></thead><tfoot><tr><td>F</td></tr></tfoot><colgroup>\n<col></colgroup></table>',
    );
    expect(textOf(at(withColgroup, "c"))).toBe("H\nF");

    // 6. Indentation whitespace under table structure (e.g. newline before </tbody>) does not block single-cell narrowing.
    const indentedTable = editorWith(
      '<table data-block-id="t"><tbody><tr><td>A</td><td>B</td></tr>\n</tbody></table><p data-block-id="p">Next</p>',
    );
    const tdB2 = indentedTable.querySelectorAll("td")[1]!;
    const pAfter = at(indentedTable, "p");
    r.setStart(tdB2.firstChild!, 0);
    r.setEnd(pAfter.firstChild!, 0);
    expect(describeRange(indentedTable, r)).toEqual({ anchor: "block/t#r0c1", label: "Table › row 1, column 2", context: "B" });
  });

  it("aligns merged cells by visual grid column for labels and whole-table TSV while keeping cellIndex anchors", () => {
    // 1. colSpan: Total aligns under Q3 (column 3) while keeping anchor #r1c1.
    const spanned = editorWith(
      '<table data-block-id="t"><thead><tr><th>Q1</th><th>Q2</th><th>Q3</th></tr></thead>'
      + '<tbody><tr><td colspan="2">Combined</td><td>Total</td></tr></tbody></table>',
    );
    const tbl = at(spanned, "t");
    const tdTotal = spanned.querySelectorAll("td")[1]!;
    expect(describeTarget({ block: tbl, cell: tdTotal })).toEqual({
      anchor: "block/t#r1c1", label: "Table › row 2, column 3", context: "Total",
    });
    expect(textOf(tbl)).toBe("Q1\tQ2\tQ3\nCombined\t\tTotal");
    expect(describeTarget({ block: tbl })).toMatchObject({ anchor: "block/t", context: "Q1\tQ2\tQ3\nCombined\t\tTotal" });

    // 2. Carried rowSpan and combined rowSpan+colSpan align subsequent rows under their visual columns.
    const rowSpanned = editorWith(
      '<table data-block-id="r"><thead><tr><th>Group</th><th>Q1</th><th>Q2</th></tr></thead>'
      + '<tbody><tr><td rowspan="2">North</td><td>10</td><td>20</td></tr><tr><td>30</td><td>40</td></tr>'
      + '<tr><td rowspan="2" colspan="2">Summary</td><td>50</td></tr><tr><td>60</td></tr></tbody></table>',
    );
    const tblR = at(rowSpanned, "r");
    const cells = rowSpanned.querySelectorAll("td");
    expect(describeTarget({ block: tblR, cell: cells[3]! })).toEqual({
      anchor: "block/r#r2c0", label: "Table › row 3, column 2", context: "30",
    });
    expect(describeTarget({ block: tblR, cell: cells[6]! })).toEqual({
      anchor: "block/r#r3c1", label: "Table › row 4, column 3", context: "50",
    });
    expect(describeTarget({ block: tblR, cell: cells[7]! })).toEqual({
      anchor: "block/r#r4c0", label: "Table › row 5, column 3", context: "60",
    });
    expect(textOf(tblR)).toBe("Group\tQ1\tQ2\nNorth\t10\t20\n\t30\t40\nSummary\t\t50\n\t\t60");

    // 3. rowSpan stops at its row-group boundary and rowspan="0" carries through the rest of its group.
    const groups = editorWith(
      '<table data-block-id="g"><thead><tr><th rowspan="3">H</th><th>Q1</th></tr></thead>'
      + '<tbody><tr><td rowspan="0">Side</td><td>A</td></tr><tr><td>B</td></tr></tbody></table>',
    );
    const tblG = at(groups, "g");
    const gCells = groups.querySelectorAll("td");
    expect(describeTarget({ block: tblG, cell: gCells[0]! })).toEqual({
      anchor: "block/g#r1c0", label: "Table › row 2, column 1", context: "Side",
    });
    expect(describeTarget({ block: tblG, cell: gCells[2]! })).toEqual({
      anchor: "block/g#r2c0", label: "Table › row 3, column 2", context: "B",
    });
    expect(textOf(tblG)).toBe("H\tQ1\nSide\tA\n\tB");

    // 4. Overlapping malformed spans keep the longer carry alive after the shorter expires.
    const overlap = editorWith(
      '<table data-block-id="ov"><tbody>'
      + '<tr><td>A</td><td rowspan="4">B</td></tr>'
      + '<tr><td colspan="3" rowspan="2">C</td></tr>'
      + '<tr><td>D</td></tr>'
      + '<tr><td>E</td><td>F</td></tr>'
      + '</tbody></table>',
    );
    const tblOv = at(overlap, "ov");
    const ovCells = overlap.querySelectorAll("td");
    expect(describeTarget({ block: tblOv, cell: ovCells[3]! })).toEqual({
      anchor: "block/ov#r2c0", label: "Table › row 3, column 4", context: "D",
    });
    expect(describeTarget({ block: tblOv, cell: ovCells[5]! })).toEqual({
      anchor: "block/ov#r3c1", label: "Table › row 4, column 3", context: "F",
    });
    expect(textOf(tblOv)).toBe("A\tB\nC\n\t\t\tD\nE\t\tF");

    // 5. Skewed merged table (10x colspan="1000" rowspan="0" + 10k rows) bounds TSV during generation
    // and tracks carried spans as coalesced ranges instead of expanding 10k slots per row.
    const wideCarry = '<td colspan="1000" rowspan="0">x</td>'.repeat(10);
    const tailRows = "<tr><td>y</td></tr>".repeat(10_000);
    const huge = editorWith(`<table data-block-id="huge"><tbody><tr>${wideCarry}</tr>${tailRows}</tbody></table>`);
    const tblHuge = at(huge, "huge");
    const wholeSpot = normalizeFocus(describeTarget({ block: tblHuge }))!;
    expect(wholeSpot.anchor).toBe("block/huge");
    expect(wholeSpot.context!.length).toBe(2000);
    expect(wholeSpot.context).toBe(`x${"\t".repeat(1000)}x${"\t".repeat(997)}…`);
    const lastRowCell = tblHuge.querySelector("tbody")!.lastElementChild!.firstElementChild as HTMLTableCellElement;
    expect(describeTarget({ block: tblHuge, cell: lastRowCell })).toEqual({
      anchor: "block/huge#r10000c0", label: "Table › row 10001, column 10001", context: "y",
    });

    // 6. rowSpan > 1000 follows HTML's 65534 limit (not colSpan's 1000 cap).
    const tallSpan = editorWith(
      `<table data-block-id="tall"><tbody><tr><td rowspan="1002">Left</td><td>R1</td></tr>${"<tr><td>R</td></tr>".repeat(1001)}</tbody></table>`,
    );
    const tblTall = at(tallSpan, "tall");
    const lastTallCell = tblTall.querySelector("tbody")!.lastElementChild!.firstElementChild as HTMLTableCellElement;
    expect(describeTarget({ block: tblTall, cell: lastTallCell })).toEqual({
      anchor: "block/tall#r1001c0", label: "Table › row 1002, column 2", context: "R",
    });

    // 7. A selection starting below a rowspan preserves visual columns against subsequent rows.
    const selDoc = editorWith(
      '<table data-block-id="sel"><thead><tr><th>Group</th><th>Q1</th><th>Q2</th></tr></thead>'
      + '<tbody><tr><td rowspan="2">North</td><td>10</td><td>20</td></tr>'
      + '<tr><td>30</td><td>40</td></tr>'
      + '<tr><td>West</td><td>50</td><td>60</td></tr></tbody></table>',
    );
    const selCells = selDoc.querySelectorAll("td");
    const sr = document.createRange();
    sr.setStart(selCells[3]!.firstChild!, 0); // 30
    sr.setEnd(selCells[7]!.firstChild!, 2);   // 60
    expect(describeRange(selDoc, sr)).toMatchObject({
      anchor: "block/sel",
      context: "\t30\t40\nWest\t50\t60",
    });
    // Starting mid-row at 40 through 60 aligns 40 over 60 (column 3).
    sr.setStart(selCells[4]!.firstChild!, 0); // 40
    expect(describeRange(selDoc, sr)).toMatchObject({
      anchor: "block/sel",
      context: "\t\t40\nWest\t50\t60",
    });
    // Same-row selection below a leading rowSpan keeps the leading column offset.
    sr.setStart(selCells[3]!.firstChild!, 0); // 30
    sr.setEnd(selCells[4]!.firstChild!, 2);   // 40
    expect(describeRange(selDoc, sr)).toMatchObject({ anchor: "block/sel", context: "\t30\t40" });
    // Same-row selection across an interior carried rowSpan preserves the column gap (with or without skipped leading cells).
    const gapDoc = editorWith(
      '<table data-block-id="gap"><tbody>'
      + '<tr><td>10</td><td rowspan="2">Span</td><td>20</td></tr>'
      + '<tr><td>30</td><!-- note --><td>40</td></tr>'
      + '</tbody></table>'
      + '<table data-block-id="gap2"><tbody>'
      + '<tr><td>A</td><td>B0</td><td rowspan="2">Span</td><td>D0</td></tr>'
      + '<tr><td>X</td><td>B</td><td>D</td></tr>'
      + '</tbody></table>',
    );
    const gapCells = at(gapDoc, "gap").querySelectorAll("td");
    gapCells[4]!.before(document.createTextNode("\u200B\u200E"));
    const gr = document.createRange();
    gr.setStart(gapCells[3]!.firstChild!, 0); // 30 (col 1)
    gr.setEnd(gapCells[4]!.firstChild!, 2);   // 40 (col 3, col 2 spanned)
    expect(describeRange(gapDoc, gr)).toMatchObject({ anchor: "block/gap", context: "30\t\t40" });
    const gap2Cells = at(gapDoc, "gap2").querySelectorAll("td");
    gr.setStart(gap2Cells[5]!.firstChild!, 0); // B (col 2; X unselected in col 1)
    gr.setEnd(gap2Cells[6]!.firstChild!, 1);   // D (col 4; col 3 spanned)
    expect(describeRange(gapDoc, gr)).toMatchObject({ anchor: "block/gap2", context: "B\t\tD" });
    // 8. Discarded leading spaces and collapsed cell breaks do not exhaust the focus budget.
    const spacedHeading = editorWith(`<h1 data-block-id="hd">${" ".repeat(2200)}Quarterly revenue</h1>`);
    expect(normalizeFocus(describeTarget({ block: at(spacedHeading, "hd") }))).toEqual({
      anchor: "block/hd", label: "Quarterly revenue", context: "Quarterly revenue",
    });
    const tallBreaks = editorWith(
      `<table data-block-id="tb"><tbody><tr><td>A${"<br>".repeat(2500)}Tail</td><td>End</td></tr></tbody></table>`,
    );
    expect(normalizeFocus(describeTarget({ block: at(tallBreaks, "tb") }))).toEqual({
      anchor: "block/tb", label: "“A Tail End”", context: "A Tail\tEnd",
    });
    const leadingBrs = editorWith(`<p data-block-id="brs">${"<br>".repeat(2500)}Tail</p>`);
    expect(normalizeFocus(describeTarget({ block: at(leadingBrs, "brs") }))).toEqual({
      anchor: "block/brs", label: "“Tail”", context: "Tail",
    });
    const crTable = editorWith('<h1 data-block-id="ch">A&#13;B\fC\vD</h1><table data-block-id="cr"><tbody><tr><td>A&#13;B</td><td>C</td></tr></tbody></table>');
    expect(normalizeFocus(describeTarget({ block: at(crTable, "ch") }))).toMatchObject({ anchor: "block/ch", label: "A B C D" });
    expect(normalizeFocus(describeTarget({ block: at(crTable, "cr") }))).toMatchObject({
      anchor: "block/cr", context: "A B\tC",
    });
    const tallTodo = editorWith(`<ul class="checklist" data-block-id="tt"><li>${"<br>".repeat(2500)}Tail</li></ul>`);
    expect(normalizeFocus(describeUnits(tallTodo, [tallTodo.querySelector("li")!]))).toMatchObject({
      anchor: "block/tt#item0", context: "[ ] Tail",
    });

    // 9. Whitespace-, break-, or invisible-only selection does not fall back to the whole block, and emoji+image stays Paragraph.
    const wsDoc = editorWith(
      '<p data-block-id="ws">A  B</p>'
      + '<p data-block-id="inv">A\u200EB</p>'
      + '<p data-block-id="zw">A\u200BB</p>'
      + '<p data-block-id="br">Before break<br>After break</p>'
      + '<h1 data-block-id="hbr">Before<br>After</h1>'
      + '<ul data-block-id="lbr"><li>Before<br>After</li></ul>'
      + '<table data-block-id="tbr"><tbody><tr><td>Before<br>After</td>\n<td>Next</td></tr><tr><td>Before<img alt="Chart"></td>\n<td>After</td></tr><tr><td>A\u200B</td>\n<td>B</td></tr></tbody></table>'
      + '<p data-block-id="pimg">Before<img alt="Chart">After</p>'
      + '<p data-block-id="em">🔥<img src="x" alt="pic"></p><p data-block-id="im"><img src="x" alt="pic"></p>',
    );
    const wsRange = document.createRange();
    wsRange.setStart(at(wsDoc, "ws").firstChild!, 1);
    wsRange.setEnd(at(wsDoc, "ws").firstChild!, 3);
    expect(normalizeFocus(describeRange(wsDoc, wsRange))).toEqual({ anchor: "block/ws", label: "Paragraph" });
    wsRange.setStart(at(wsDoc, "inv").firstChild!, 1);
    wsRange.setEnd(at(wsDoc, "inv").firstChild!, 2);
    expect(normalizeFocus(describeRange(wsDoc, wsRange))).toEqual({ anchor: "block/inv", label: "Paragraph" });
    wsRange.setStart(at(wsDoc, "zw").firstChild!, 1);
    wsRange.setEnd(at(wsDoc, "zw").firstChild!, 2);
    expect(normalizeFocus(describeRange(wsDoc, wsRange))).toEqual({ anchor: "block/zw", label: "Paragraph" });
    // Selecting only a <br> (e.g. Shift+Right across a soft break) keeps the anchor and omits the excerpt.
    const brP = at(wsDoc, "br");
    wsRange.setStart(brP.firstChild!, "Before break".length);
    wsRange.setEnd(brP.lastChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/br", label: "Paragraph" });
    const hbr = at(wsDoc, "hbr");
    wsRange.setStart(hbr.firstChild!, "Before".length);
    wsRange.setEnd(hbr.lastChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/hbr", label: "Before After" });
    const lbrLi = at(wsDoc, "lbr").querySelector("li")!;
    wsRange.setStart(lbrLi.firstChild!, "Before".length);
    wsRange.setEnd(lbrLi.lastChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/lbr#item0", label: "Before After › List item 1" });
    const [tbrCell, tbrNext, tbrImgCell, tbrImgNext, tbrZwCell, tbrZwNext] = Array.from(at(wsDoc, "tbr").querySelectorAll("td"));
    wsRange.setStart(tbrCell!.firstChild!, "Before".length);
    wsRange.setEnd(tbrCell!.lastChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/tbr#r0c0", label: "Before After › Table › row 1, column 1" });
    // Degenerate zero-content range across indented table cells ignores markup whitespace and falls back like a caret.
    wsRange.setStart(tbrCell!.lastChild!, "After".length);
    wsRange.setEnd(tbrNext!.firstChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/tbr#r0c0", label: "Before After › Table › row 1, column 1", context: "Before\nAfter" });
    // Selecting only an inline <img> (in a table cell or paragraph) keeps the anchor and omits surrounding text.
    wsRange.setStart(tbrImgCell!.firstChild!, "Before".length);
    wsRange.setEnd(tbrImgNext!.firstChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/tbr#r1c0", label: "Before After › Table › row 2, column 1" });
    // Selecting only a cell-interior \u200B before an untouched cell omits unselected A (distinct from indentation-only).
    wsRange.setStart(tbrZwCell!.firstChild!, 1);
    wsRange.setEnd(tbrZwNext!.firstChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/tbr#r2c0", label: "Before After › Table › row 3, column 1" });
    const pimg = at(wsDoc, "pimg");
    wsRange.setStart(pimg.firstChild!, "Before".length);
    wsRange.setEnd(pimg.lastChild!, 0);
    expect(describeRange(wsDoc, wsRange)).toEqual({ anchor: "block/pimg", label: "Before After › Paragraph" });
    // Empty non-collapsed inline boundary with no rendered selection still falls back like a caret.
    const inlineBound = editorWith('<p data-block-id="ib"><b>foo</b>bar</p><ul data-block-id="li"><li>One</li><li>Two</li></ul>');
    const ibP = at(inlineBound, "ib");
    wsRange.setStart(ibP.firstElementChild!.firstChild!, 3);
    wsRange.setEnd(ibP, 1);
    expect(describeRange(inlineBound, wsRange)).toEqual({ anchor: "block/ib", label: "“foobar”", context: "foobar" });
    // Shift+Right at the end of a list item to the start of the next selects only the item separator.
    const [li1, li2] = Array.from(at(inlineBound, "li").querySelectorAll("li"));
    wsRange.setStart(li1!.firstChild!, 3);
    wsRange.setEnd(li2!.firstChild!, 0);
    expect(describeRange(inlineBound, wsRange)).toEqual({ anchor: "block/li#item0", label: "List item 1" });
    // Hidden descendants (`hidden` attribute or inline `display: none`) are excluded from focus labels and excerpts.
    const hidDoc = editorWith(
      '<p data-block-id="h1">Visible <span hidden>Draft numbers </span>result</p>'
      + '<p data-block-id="h2">A <span style="display: none">secret </span>B <span hidden style="display: inline">shown</span><span hidden="until-found" style="display: block"> until</span><span hidden="until-found" style="display: block; content-visibility: visible"> visible</span></p>'
      + '<p data-block-id="hvis">First</p><p data-block-id="hhid" hidden>Secret</p><p data-block-id="hnext">Visible</p>'
      + '<table data-block-id="ht"><tbody><tr hidden><td>Hidden row</td></tr><tr><td rowspan="2">Span</td><td>Top</td><td>End</td></tr><tr><td hidden>H</td><td>X</td><td>Y</td></tr></tbody></table>',
    );
    const h1 = at(hidDoc, "h1");
    wsRange.setStart(h1.firstChild!, 0);
    wsRange.setEnd(h1.lastChild!, "result".length);
    expect(describeRange(hidDoc, wsRange)).toEqual({ anchor: "block/h1", label: "“Visible result”", context: "Visible result" });
    expect(describeTarget({ block: h1 })).toEqual({ anchor: "block/h1", label: "“Visible result”", context: "Visible result" });
    expect(describeTarget({ block: at(hidDoc, "h2") })).toEqual({ anchor: "block/h2", label: "“A B shown visible”", context: "A B shown visible" });
    // Range ending at a hidden next block has no rendered separator, so it keeps the caret excerpt.
    wsRange.setStart(at(hidDoc, "hvis").firstChild!, "First".length);
    wsRange.setEnd(at(hidDoc, "hhid").firstChild!, 0);
    expect(describeRange(hidDoc, wsRange)).toEqual({ anchor: "block/hvis", label: "“First”", context: "First" });
    // Extending past a hidden block into a visible next block preserves the visibly selected text.
    wsRange.setEnd(at(hidDoc, "hnext").firstChild!, 3);
    expect(describeRange(hidDoc, wsRange)).toMatchObject({ anchor: "block/hnext", context: "Vis" });
    // A selection inside a hidden row (even ending at the start of a visible cell) omits the excerpt rather than falling back to hidden text.
    const htCells = at(hidDoc, "ht").querySelectorAll("td");
    wsRange.setStart(htCells[0]!.firstChild!, 1);
    wsRange.setEnd(htCells[0]!.firstChild!, 5);
    expect(describeRange(hidDoc, wsRange)).toEqual({ anchor: "block/ht#r0c0", label: "Table › row 1, column 1" });
    wsRange.setEnd(htCells[1]!.firstChild!, 0);
    expect(describeRange(hidDoc, wsRange)).toEqual({ anchor: "block/ht#r0c0", label: "Table › row 1, column 1" });
    // Hidden leading cells do not strip a carried rowSpan's leading tab on same-row selections.
    wsRange.setStart(htCells[5]!.firstChild!, 0); // X
    wsRange.setEnd(htCells[6]!.firstChild!, 1);   // Y
    expect(describeRange(hidDoc, wsRange)).toMatchObject({ anchor: "block/ht", context: "\tX\tY" });
    expect(describeTarget({ block: at(hidDoc, "ht") })).toMatchObject({ anchor: "block/ht", context: "Span\tTop\tEnd\n\tX\tY" });
    // Starting inside a hidden row does not seed visible following rows with unselectedBefore from the hidden row.
    const hidSeed = editorWith(
      '<table data-block-id="hs"><tbody><tr hidden><td colspan="2">Ignored</td><td>Start</td></tr><tr><td>A</td><td>B</td></tr><tr><td>C</td></tr></tbody></table>',
    );
    const hsCells = hidSeed.querySelectorAll("td");
    wsRange.setStart(hsCells[1]!.firstChild!, 0); // Start (in hidden row)
    wsRange.setEnd(hsCells[4]!.firstChild!, 1);   // C
    expect(describeRange(hidSeed, wsRange)).toMatchObject({ anchor: "block/hs", context: "A\tB\nC" });
    // Starting inside a hidden row group does not seed the next visible row group with carried rowSpans.
    const hidGroup = editorWith(
      '<table data-block-id="hg"><tbody style="display: none"><tr><td rowspan="2">Span</td><td>T</td></tr><tr><td>Hidden</td></tr></tbody><tbody><tr><td>A</td><td>B</td></tr></tbody></table>',
    );
    const hgCells = hidGroup.querySelectorAll("td");
    wsRange.setStart(hgCells[2]!.firstChild!, 0); // Hidden (in hidden tbody)
    wsRange.setEnd(hgCells[4]!.firstChild!, 1);   // B (in visible tbody)
    expect(describeRange(hidGroup, wsRange)).toMatchObject({ anchor: "block/hg", context: "A\tB" });
    // Starting inside a hidden table does not seed a following visible table either.
    const hidTable = editorWith(
      '<table data-block-id="ht1" hidden><tbody><tr><td rowspan="2">Span</td><td>T</td></tr><tr><td>Hidden</td></tr></tbody></table>'
      + '<table data-block-id="ht2"><tbody><tr><td>A</td><td>B</td></tr></tbody></table>',
    );
    const ht2Cells = hidTable.querySelectorAll("td");
    wsRange.setStart(ht2Cells[2]!.firstChild!, 0); // Hidden (in hidden table)
    wsRange.setEnd(ht2Cells[4]!.firstChild!, 1);   // B (in visible table)
    expect(describeRange(hidTable, wsRange)).toMatchObject({ anchor: "block/ht2", context: "A\tB" });
    // Inline visibility:hidden / collapse excludes unrendered text while respecting visibility:visible descendants.
    const visDoc = editorWith(
      '<p data-block-id="v1">Visible <span style="visibility:hidden">Draft numbers </span>result</p>'
      + '<p data-block-id="v2">Visible <span style="visibility:hidden">Draft <b style="visibility:visible">final</b> numbers </span>result</p>'
      + '<p data-block-id="v3">Visible <span style="visibility:collapse">Draft <b style="visibility:visible">final</b> </span>result</p>'
      + '<table data-block-id="vt"><tbody><tr style="visibility:hidden"><td>Secret</td><td style="visibility:visible">Shown</td></tr><tr><td>Row2</td></tr></tbody></table>',
    );
    const v1 = at(visDoc, "v1");
    wsRange.selectNodeContents(v1);
    expect(describeRange(visDoc, wsRange)).toEqual({ anchor: "block/v1", label: "“Visible result”", context: "Visible result" });
    expect(describeTarget({ block: v1 })).toEqual({ anchor: "block/v1", label: "“Visible result”", context: "Visible result" });
    const v2 = at(visDoc, "v2");
    wsRange.selectNodeContents(v2);
    expect(describeRange(visDoc, wsRange)).toEqual({ anchor: "block/v2", label: "“Visible finalresult”", context: "Visible finalresult" });
    // Range whose commonAncestorContainer is inside visibility:hidden still keeps visibility:visible descendants,
    // and omits excerpt when only hidden text is selected.
    const v2Span = v2.querySelector("span")!;
    wsRange.selectNodeContents(v2Span);
    expect(describeRange(visDoc, wsRange)).toEqual({ anchor: "block/v2", label: "“final”", context: "final" });
    wsRange.setStart(v2Span.firstChild!, 0);
    wsRange.setEnd(v2Span.firstChild!, 5);
    expect(describeRange(visDoc, wsRange)).toEqual({ anchor: "block/v2", label: "Paragraph" });
    const v3 = at(visDoc, "v3");
    wsRange.selectNodeContents(v3);
    expect(describeRange(visDoc, wsRange)).toEqual({ anchor: "block/v3", label: "“Visible finalresult”", context: "Visible finalresult" });
    // Table row with visibility:hidden preserves column layout while keeping visibility:visible cells.
    const vt = at(visDoc, "vt");
    const vtCells = vt.querySelectorAll("td");
    expect(describeTarget({ block: vt })).toMatchObject({ anchor: "block/vt", context: "\tShown\nRow2" });
    expect(describeTarget({ block: vt, cell: vtCells[0]! })).toEqual({ anchor: "block/vt#r0c0", label: "Table › row 1, column 1", context: "" });
    expect(describeTarget({ block: vt, cell: vtCells[1]! })).toEqual({ anchor: "block/vt#r0c1", label: "Table › row 1, column 2", context: "Shown" });
    // selectNode() on a visibility:hidden wrapper omits excerpt just like selectNodeContents().
    wsRange.selectNode(v1.querySelector("span")!);
    expect(describeRange(visDoc, wsRange)).toEqual({ anchor: "block/v1", label: "Paragraph" });
    // Inherited visibility is respected when trimming untouched selection edges, block line breaks,
    // display:contents + content-visibility:hidden, and Chrome sibling-list subtasks under a hidden <li>.
    const visEdge = editorWith(
      '<table data-block-id="ve"><tbody><tr><td><span style="visibility:hidden"><b style="visibility:visible">A</b>old</span></td><td>B</td></tr></tbody></table>'
      + '<blockquote data-block-id="vb">before<div style="visibility:hidden"><span style="visibility:visible">middle</span></div>after</blockquote>'
      + '<p data-block-id="vc">A<span style="display:contents;content-visibility:hidden">B</span>C</p>'
      + '<ul data-block-id="vl"><li hidden>Parent</li><ul><li>Visible</li></ul></ul>',
    );
    const veB = visEdge.querySelector("b")!;
    const veTd1 = visEdge.querySelectorAll("td")[1]!;
    wsRange.setStart(veB.firstChild!, 1);
    wsRange.setEnd(veTd1.firstChild!, 1);
    expect(describeRange(visEdge, wsRange)).toEqual({ anchor: "block/ve#r0c1", label: "Table › row 1, column 2", context: "B" });
    expect(describeTarget({ block: at(visEdge, "vb") })).toMatchObject({ anchor: "block/vb", context: "before\nmiddle\nafter" });
    expect(describeTarget({ block: at(visEdge, "vc") })).toMatchObject({ anchor: "block/vc", context: "ABC" });
    expect(describeUnits(visEdge, [visEdge.querySelector("li")!])).toMatchObject({ anchor: "block/vl#item0", context: "  Visible" });
    // Range spanning only a `hidden` span between visible text still falls back to caret excerpt;
    // inherited visibility also narrows list range anchors when trailing items are invisible.
    const visNarrow = editorWith(
      '<p data-block-id="vh">A<span hidden>secret</span>B</p>'
      + '<ul data-block-id="vn" style="visibility:hidden"><li style="visibility:visible">A</li><li>Secret</li></ul>',
    );
    const vh = at(visNarrow, "vh");
    wsRange.setStart(vh.firstChild!, 1);
    wsRange.setEnd(vh.lastChild!, 0);
    expect(describeRange(visNarrow, wsRange)).toEqual({ anchor: "block/vh", label: "“AB”", context: "AB" });
    const vn = at(visNarrow, "vn");
    wsRange.setStart(vn.firstElementChild!.firstChild!, 0);
    wsRange.setEnd(vn, vn.childNodes.length);
    expect(describeRange(visNarrow, wsRange)).toEqual({ anchor: "block/vn#item0", label: "“A”", context: "A" });
    // Clipped leading item skips an enclosed invisible middle item to land on the visible item, and
    // comment-node range endpoints do not throw when checking sibling visibility.
    const visSkip = editorWith(
      '<ul data-block-id="vs" style="visibility:hidden"><li style="visibility:visible">A</li><li>Secret</li><li style="visibility:visible">B</li></ul>'
      + '<ul data-block-id="vc2"><li>A</li><!--x--></ul>',
    );
    const vsItems = visSkip.querySelectorAll("[data-block-id='vs'] li");
    wsRange.setStart(vsItems[0]!.firstChild!, 1);
    wsRange.setEnd(vsItems[2]!.firstChild!, 1);
    expect(describeRange(visSkip, wsRange)).toEqual({ anchor: "block/vs#item2", label: "“B”", context: "B" });
    const vc2 = at(visSkip, "vc2");
    wsRange.setStart(vc2.firstElementChild!.firstChild!, 0);
    wsRange.setEnd(vc2.lastChild!, 1); // Comment node endpoint
    expect(describeRange(visSkip, wsRange)).toEqual({ anchor: "block/vc2#item0", label: "“A”", context: "A" });
    // Hidden blocks are skipped when trimming range endpoints so anchors land on visible blocks, and
    // content-visibility:hidden / hidden="until-found" only hides elements whose display supports containment.
    const cvDoc = editorWith(
      '<p data-block-id="c1">First<span hidden>h</span></p>'
      + '<p data-block-id="ch" hidden>Hidden</p>'
      + '<p data-block-id="c2">Visible paragraph</p>'
      + '<p data-block-id="ch2" hidden>Tail</p>'
      + '<p data-block-id="cuf">Balance <span hidden="until-found">$42</span> due</p>'
      + '<div data-block-id="cufb">A <div hidden="until-found">Hidden</div> B</div>'
      + '<p data-block-id="ccv">Balance <span style="display:inline-block;content-visibility:hidden">Draft</span> due</p>'
      + '<p data-block-id="ccvi">A <span style="content-visibility:hidden">Shown</span> B</p>'
      + '<table data-block-id="ct"><tbody><tr><td rowspan="2" style="content-visibility:hidden">Span</td><td>T</td></tr><tr><td>B</td></tr></tbody></table>'
      + '<p data-block-id="cfl">A<span hidden="until-found" style="float:left">Draft</span>B</p>'
      + '<table data-block-id="ct2"><tbody><tr><td rowspan="2">Span</td><td>X</td><td>Y</td></tr><tr><td style="content-visibility:hidden">H</td><td>T</td></tr></tbody></table>'
      + '<p data-block-id="chr1">Before</p><hr data-block-id="chr2" style="content-visibility:hidden">'
      + '<div data-block-id="cbox" style="content-visibility:hidden;height:40px">Draft</div>'
      + '<ul data-block-id="cfr"><li hidden="until-found" style="display:flow-root list-item">Draft</li><li>Shown</li></ul>'
      + '<p data-block-id="cwb">A<span hidden="until-found" style="display:-webkit-inline-box">Draft</span>B</p>',
    );
    const c1 = at(cvDoc, "c1"), c2 = at(cvDoc, "c2"), ch2 = at(cvDoc, "ch2");
    wsRange.setStart(c1.firstChild!, "First".length);
    wsRange.setEnd(c2.firstChild!, "Visible paragraph".length);
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/c2", label: "“Visible paragraph”", context: "Visible paragraph" });
    wsRange.setStart(c1.firstChild!, 0);
    wsRange.setEnd(ch2.firstChild!, 4);
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/c1..c2", label: "“First Visible paragraph”", context: "First\nVisible paragraph" });
    wsRange.selectNodeContents(at(cvDoc, "cuf"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/cuf", label: "“Balance $42 due”", context: "Balance $42 due" });
    wsRange.selectNodeContents(at(cvDoc, "cufb"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/cufb", label: "“A B”", context: "A  B" });
    wsRange.selectNodeContents(at(cvDoc, "ccv"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/ccv", label: "“Balance due”", context: "Balance  due" });
    wsRange.selectNodeContents(at(cvDoc, "ccvi"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/ccvi", label: "“A Shown B”", context: "A Shown B" });
    expect(describeTarget({ block: at(cvDoc, "ct") })).toMatchObject({ anchor: "block/ct", context: "\tT\n\tB" });
    // Floated inline `hidden="until-found"` is blockified and hidden; bare-row content-hidden cells preserve carried rowSpans;
    // rendered `<hr style="content-visibility:hidden">` stays anchored.
    wsRange.selectNodeContents(at(cvDoc, "cfl"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/cfl", label: "“AB”", context: "AB" });
    const ct2Row2 = at(cvDoc, "ct2").querySelectorAll("tr")[1]!;
    wsRange.setStart(ct2Row2, 0);
    wsRange.setEnd(ct2Row2.lastElementChild!.firstChild!, 1);
    expect(describeRange(cvDoc, wsRange)).toMatchObject({ anchor: "block/ct2#r1c1", context: "\t\tT" });
    wsRange.setStart(at(cvDoc, "chr1").firstChild!, "Before".length);
    wsRange.setEndAfter(at(cvDoc, "chr2"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/chr2", label: "Divider" });
    wsRange.setStart(at(cvDoc, "chr1").firstChild!, "Before".length);
    wsRange.setEndAfter(at(cvDoc, "cbox"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/chr2..cbox", label: "2 blocks" });
    wsRange.selectNodeContents(at(cvDoc, "cfr"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/cfr", label: "“Shown”", context: "Shown" });
    wsRange.selectNodeContents(at(cvDoc, "cwb"));
    expect(describeRange(cvDoc, wsRange)).toEqual({ anchor: "block/cwb", label: "“AB”", context: "AB" });
    expect(kindLabel(at(wsDoc, "em"))).toBe("Paragraph");
    expect(kindLabel(at(wsDoc, "im"))).toBe("Image");
    const indentSel = editorWith('<table data-block-id="is"><tbody><tr><td>A</td>\n<td>B</td></tr><tr><td>C</td><td>D</td></tr></tbody></table>');
    const indentTr = indentSel.querySelector("tr")!;
    const ir = document.createRange();
    ir.setStart(indentTr.childNodes[1]!, 0); // newline text node between A and B
    ir.setEnd(indentSel.querySelectorAll("td")[3]!.firstChild!, 1); // D
    expect(describeRange(indentSel, ir)).toMatchObject({ anchor: "block/is", context: "\tB\nC\tD" });
    const nestedCross = editorWith(
      '<table data-block-id="nc"><tbody>'
      + '<tr><td><table><tbody><tr><td>I0</td><td>I1</td></tr></tbody></table></td><td>O1</td></tr>'
      + '<tr><td>O2</td><td>O3</td></tr>'
      + '</tbody></table>',
    );
    const nr = document.createRange();
    nr.setStart(nestedCross.querySelectorAll("table table td")[1]!.firstChild!, 0); // I1
    nr.setEnd(nestedCross.querySelectorAll(":scope > table > tbody > tr")[1]!.children[1]!.firstChild!, 2); // O3
    expect(describeRange(nestedCross, nr)).toMatchObject({ anchor: "block/nc", context: "I1\tO1\nO2\tO3" });

    // 11. Range endpoints stay in the outer table even when a nested table cell precedes an untouched outer cell,
    // and selecting across carried rowSpans inside a nested table preserves inner gaps without outer-span bleed.
    const metrics = editorWith(
      '<table data-block-id="metrics"><tbody>'
      + '<tr><td>Region</td><td>Sales</td></tr>'
      + '<tr><td><table><tbody><tr><td>North</td></tr></tbody></table></td><td>100</td></tr>'
      + '</tbody></table>',
    );
    const outerSales = metrics.querySelectorAll(":scope > table > tbody > tr")[1]!.children[1]!;
    const innerNorth = metrics.querySelector("table table td")!;
    const mr = document.createRange();
    mr.setStart(innerNorth.firstChild!, 0);
    mr.setEnd(outerSales.firstChild!, 0);
    expect(describeRange(metrics, mr)).toEqual({
      anchor: "block/metrics#r1c0", label: "Table › row 2, column 1", context: "North",
    });
    const nestedGap = editorWith(
      '<table data-block-id="ng"><tbody>'
      + '<tr><td rowspan="2">Lead</td><td>Top</td></tr>'
      + '<tr><td>before <table><tbody><tr><td>10</td><td rowspan="2">Span</td><td>20</td></tr><tr><td>30</td><td>40</td></tr></tbody></table> after</td></tr>'
      + '</tbody></table>',
    );
    const ngInner = nestedGap.querySelectorAll("table table td");
    const ngr = document.createRange();
    ngr.setStart(ngInner[3]!.firstChild!, 0); // 30
    ngr.setEnd(ngInner[4]!.firstChild!, 2);   // 40
    expect(describeRange(nestedGap, ngr)).toEqual({
      anchor: "block/ng#r1c0", label: "Table › row 2, column 2", context: "30\t\t40",
    });
    const outerHostCell = nestedGap.querySelectorAll(":scope > table > tbody > tr")[1]!.children[0]!;
    ngr.selectNodeContents(outerHostCell);
    expect(describeRange(nestedGap, ngr)?.context).toBe("before \n10\tSpan\t20\n30\t\t40\n after");
    // Single-cell selection ending at start of next cell below a carried rowSpan keeps unpadded cell context.
    const singleCellDoc = editorWith(
      '<table data-block-id="sc"><tbody>'
      + '<tr><td rowspan="2">Lead</td><td>A</td><td>B</td></tr>'
      + '<tr><td>C</td><td>D</td></tr>'
      + '</tbody></table>',
    );
    const scCells = singleCellDoc.querySelectorAll("td");
    const scr = document.createRange();
    scr.setStart(scCells[3]!.firstChild!, 0); // C
    scr.setEnd(scCells[4]!.firstChild!, 0);   // start of untouched D
    expect(describeRange(singleCellDoc, scr)).toEqual({
      anchor: "block/sc#r1c0", label: "Table › row 2, column 2", context: "C",
    });
    // Sibling nested tables inside one outer cell clip an untouched leading table/cell before seeding.
    const sibNested = editorWith(
      '<table data-block-id="sn"><tbody><tr><td>'
      + '<table><tbody><tr><td rowspan="2" colspan="5">Span</td><td>1</td></tr><tr><td>X</td></tr></tbody></table>'
      + '<table><tbody><tr><td>Y</td></tr></tbody></table>'
      + '</td></tr></tbody></table>',
    );
    const snInner = sibNested.querySelectorAll("table table td");
    const snr = document.createRange();
    snr.setStart(snInner[2]!.firstChild!, 1); // end of untouched X
    snr.setEnd(snInner[3]!.firstChild!, 1);   // Y
    expect(describeRange(sibNested, snr)).toEqual({
      anchor: "block/sn#r0c0", label: "Table › row 1, column 1", context: "Y",
    });
    // Single nested cell below a carried rowSpan stays unpadded when ending on the row or at the next cell's start.
    const nestedSingle = editorWith(
      '<table data-block-id="ns"><tbody><tr><td>'
      + '<table><tbody><tr><td rowspan="2" colspan="5">Lead</td><td>A</td><td>B</td></tr><tr><td>X</td><td>Y</td></tr></tbody></table>'
      + '</td></tr></tbody></table>',
    );
    const nsInnerRow = nestedSingle.querySelectorAll("table table tr")[1]!;
    const nsCells = nsInnerRow.querySelectorAll("td");
    const nsr = document.createRange();
    nsr.setStart(nsCells[0]!.firstChild!, 0);
    nsr.setEnd(nsInnerRow, 1); // immediately after X
    expect(describeRange(nestedSingle, nsr)).toEqual({
      anchor: "block/ns#r0c0", label: "Table › row 1, column 1", context: "X",
    });
    nsr.setEnd(nsCells[1]!.firstChild!, 0); // start of untouched Y
    expect(describeRange(nestedSingle, nsr)).toEqual({
      anchor: "block/ns#r0c0", label: "Table › row 1, column 1", context: "X",
    });
    // Cross-row single-cell selections (X to start of Y in the next row) also stay unpadded (outer and nested).
    const crossRowSingle = editorWith(
      '<table data-block-id="crs"><tbody>'
      + '<tr><td rowspan="2" colspan="5">Lead</td><td>A</td></tr>'
      + '<tr><td>X</td></tr>'
      + '<tr><td>Y</td></tr>'
      + '</tbody></table>',
    );
    const crsCells = crossRowSingle.querySelectorAll("td");
    const crsr = document.createRange();
    crsr.setStart(crsCells[2]!.firstChild!, 0); // X
    crsr.setEnd(crsCells[3]!.firstChild!, 0); // start of untouched Y in next row
    expect(describeRange(crossRowSingle, crsr)).toEqual({
      anchor: "block/crs#r1c0", label: "Table › row 2, column 6", context: "X",
    });
    const nestedCrossRow = editorWith(
      '<table data-block-id="ncrs"><tbody><tr><td>'
      + '<table><tbody><tr><td rowspan="2" colspan="5">Lead</td><td>A</td></tr><tr><td>X</td></tr><tr><td>Y</td></tr></tbody></table>'
      + '</td></tr></tbody></table>',
    );
    const ncrsCells = nestedCrossRow.querySelectorAll("table table td");
    const ncrsr = document.createRange();
    ncrsr.setStart(ncrsCells[2]!.firstChild!, 0); // X
    ncrsr.setEnd(ncrsCells[3]!.firstChild!, 0); // start of untouched Y in next row
    expect(describeRange(nestedCrossRow, ncrsr)).toEqual({
      anchor: "block/ncrs#r0c0", label: "Table › row 1, column 1", context: "X",
    });
    // A single nested cell extending to or into trailing prose in the outer cell also stays unpadded.
    const nestedProse = editorWith(
      '<table data-block-id="np"><tbody><tr><td>'
      + '<table><tbody><tr><td rowspan="2" colspan="5">Lead</td><td>A</td></tr><tr><td>X</td></tr></tbody></table> after'
      + '</td></tr></tbody></table>',
    );
    const npX = nestedProse.querySelectorAll("table table td")[2]!.firstChild!;
    const npAfter = nestedProse.querySelector(":scope > table > tbody > tr > td")!.lastChild!;
    const npr = document.createRange();
    npr.setStart(npX, 0);
    npr.setEnd(npAfter, 0);
    expect(describeRange(nestedProse, npr)).toEqual({
      anchor: "block/np#r0c0", label: "Table › row 1, column 1", context: "X",
    });
    npr.setEnd(npAfter, 6);
    expect(describeRange(nestedProse, npr)).toEqual({
      anchor: "block/np#r0c0", label: "Table › row 1, column 1", context: "X\n after",
    });
  });
});

describe("the heading being read", () => {
  const editor = editorWith('<p data-block-id="p">top</p><h1 data-block-id="a">A</h1><h2>no id</h2><h2 data-block-id="e"> </h2><h3 data-block-id="b">B</h3>');
  const place = (id: string, top: number) => { at(editor, id).getBoundingClientRect = () => new DOMRect(0, top, 100, 20); };

  it("is the last heading at or above the reading line, or none above the first", () => {
    place("a", 10);
    place("b", 300);
    expect(headingInView(editor, 40, false)).toEqual({ anchor: "block/a", label: "A" });
    expect(headingInView(editor, 400, false)).toEqual({ anchor: "block/b", label: "B" });
    expect(headingInView(editor, 40, true)).toEqual({ anchor: "block/b", label: "B" });
    place("a", 60);
    expect(headingInView(editor, 40, false)).toBeNull();
  });

  it("uses rendered bounds for display:contents headings and skips ones with none", () => {
    const dc = editorWith(
      '<h2 data-block-id="mid">Middle section</h2><h2 data-block-id="later" style="display:contents">Later section</h2><h2 data-block-id="after">After out-of-flow</h2><h2 data-block-id="empty" style="display:contents">Empty bounds</h2><h2 data-block-id="hid" style="display:none">Hidden</h2>',
    );
    at(dc, "mid").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(dc, "later").getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    at(dc, "after").getBoundingClientRect = () => new DOMRect(0, 25, 100, 20);
    at(dc, "empty").getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    at(dc, "hid").getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    const origSelect = Range.prototype.selectNode;
    const origRect = Range.prototype.getBoundingClientRect;
    let currentNode: Node | null = null;
    Range.prototype.selectNode = function (node: Node) { currentNode = node; return origSelect.call(this, node); };
    Range.prototype.getBoundingClientRect = () =>
      currentNode?.textContent === "Later section" ? new DOMRect(0, 2277, 120, 20) : new DOMRect(0, 0, 0, 0);
    try {
      // Later section is at y=2277 (below line=40), so the later normal-flow sibling at y=25 wins.
      expect(headingInView(dc, 40, false)).toEqual({ anchor: "block/after", label: "After out-of-flow" });
      expect(headingInView(dc, 20, false)).toEqual({ anchor: "block/mid", label: "Middle section" });
      // At line=2300 both Later section (y=2277) and After (y=25) are above the line; DOM order picks After.
      expect(headingInView(dc, 2300, false)).toEqual({ anchor: "block/after", label: "After out-of-flow" });
      // Move After below line=2300 so Later section is the last heading above line.
      at(dc, "after").getBoundingClientRect = () => new DOMRect(0, 2500, 100, 20);
      expect(headingInView(dc, 2300, false)).toEqual({ anchor: "block/later", label: "Later section" });
      // At bottom, boxless headings with no rendered bounds and display:none headings are skipped.
      expect(headingInView(dc, 40, true)).toEqual({ anchor: "block/after", label: "After out-of-flow" });
    } finally {
      Range.prototype.selectNode = origSelect;
      Range.prototype.getBoundingClientRect = origRect;
    }
  });

  it("stops at the first in-flow heading below the reading line instead of measuring the rest of the document", () => {
    const ed = editorWith(
      '<h2 data-block-id="a">A</h2><h2 data-block-id="b">B</h2><h2 data-block-id="c">C</h2><h2 data-block-id="d">D</h2>',
    );
    let cCalls = 0, dCalls = 0;
    at(ed, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(ed, "b").getBoundingClientRect = () => new DOMRect(0, 120, 100, 20);
    at(ed, "c").getBoundingClientRect = () => { cCalls++; return new DOMRect(0, 240, 100, 20); };
    at(ed, "d").getBoundingClientRect = () => { dCalls++; return new DOMRect(0, 360, 100, 20); };
    expect(headingInView(ed, 40, false)).toEqual({ anchor: "block/a", label: "A" });
    expect(cCalls).toBe(0);
    expect(dCalls).toBe(0);
  });

  it("skips measuring descendants of empty display:contents headings", () => {
    const ed = editorWith(
      '<h2 data-block-id="a">A</h2><h2 data-block-id="blank" style="display:contents">   </h2><h2 data-block-id="b">B</h2>',
    );
    at(ed, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(ed, "blank").getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
    at(ed, "b").getBoundingClientRect = () => new DOMRect(0, 120, 100, 20);
    const origRect = Range.prototype.getBoundingClientRect;
    let rangeReads = 0;
    Range.prototype.getBoundingClientRect = () => { rangeReads++; return new DOMRect(0, 0, 0, 0); };
    try {
      expect(headingInView(ed, 40, false)).toEqual({ anchor: "block/a", label: "A" });
      expect(rangeReads).toBe(0);
    } finally {
      Range.prototype.getBoundingClientRect = origRect;
    }
  });

  it("skips headings shifted past the reading line via individual CSS transforms", () => {
    const ed = editorWith(
      '<h2 data-block-id="a">A</h2><h2 data-block-id="b" style="translate: 0 110px">B</h2><h2 data-block-id="c">C</h2>',
    );
    at(ed, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(ed, "b").getBoundingClientRect = () => new DOMRect(0, 180, 100, 20);
    at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 125, 100, 20);
    expect(headingInView(ed, 140, false)).toEqual({ anchor: "block/c", label: "C" });
  });

  it("finds a later heading pulled above the reading line after an ordinary cutoff heading", () => {
    const ed = editorWith(
      '<h2 data-block-id="intro">Introduction</h2><h2 data-block-id="next">Next chapter</h2><h2 data-block-id="mid">Offscreen</h2><h2 data-block-id="callout" style="position:relative;top:-120px">Visible callout</h2>',
    );
    let midCalls = 0;
    at(ed, "intro").getBoundingClientRect = () => new DOMRect(0, -100, 100, 20);
    at(ed, "next").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
    at(ed, "mid").getBoundingClientRect = () => { midCalls++; return new DOMRect(0, 300, 100, 20); };
    at(ed, "callout").getBoundingClientRect = () => new DOMRect(0, 78, 100, 20);
    expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/callout", label: "Visible callout" });
    // The intervening in-flow heading between the cutoff and the callout is not measured.
    expect(midCalls).toBe(0);
  });

  it("finds an unstyled heading pulled above the reading line by a negative-margin sibling and picks up synchronous DOM edits", () => {
    const ed = editorWith(
      '<h2 data-block-id="a">A</h2><h2 data-block-id="b">B</h2><h2 data-block-id="c">C</h2><h2 data-block-id="d">D</h2>',
    );
    at(ed, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(ed, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
    at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 250, 100, 20);
    at(ed, "d").getBoundingClientRect = () => new DOMRect(0, 400, 100, 20);
    // Populate the layout cache with no breakpoints first.
    expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/a", label: "A" });
    // Synchronously insert a negative-margin paragraph before unstyled C and pull C above the line.
    const pull = document.createElement("p");
    pull.setAttribute("style", "margin-top: -200px");
    ed.insertBefore(pull, at(ed, "c"));
    at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 78, 100, 20);
    expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/c", label: "C" });
  });

  it("classifies parsed CSS declarations (comments, harmless position:static) and skips rescanning on unrelated edits", () => {
    const ed = editorWith(
      '<h2 data-block-id="a" style="position: static; color: red">A</h2><h2 data-block-id="b" style="position: static">B</h2><h2 data-block-id="c" style="position: static">C</h2><h2 data-block-id="d" style="position: static">D</h2>',
    );
    let cCalls = 0, dCalls = 0;
    at(ed, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(ed, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
    at(ed, "c").getBoundingClientRect = () => { cCalls++; return new DOMRect(0, 250, 100, 20); };
    at(ed, "d").getBoundingClientRect = () => { dCalls++; return new DOMRect(0, 400, 100, 20); };
    // Harmless `position: static` must not create breakpoints or defeat early exit.
    expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/a", label: "A" });
    expect(cCalls).toBe(0);
    expect(dCalls).toBe(0);
    // Replacing one heading with another benignly styled heading must not rescan `[style]`.
    const qsa = vi.spyOn(ed, "querySelectorAll");
    const a2 = document.createElement("h2");
    a2.setAttribute("data-block-id", "a");
    a2.setAttribute("style", "color: blue");
    a2.textContent = "A updated";
    a2.getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(ed, "a").replaceWith(a2);
    expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/a", label: "A updated" });
    expect(qsa).not.toHaveBeenCalled();
    // Commented negative-margin declaration is parsed by CSSOM and still creates a breakpoint.
    const pull = document.createElement("p");
    pull.setAttribute("style", "margin-top/**/: -200px");
    ed.insertBefore(pull, at(ed, "c"));
    at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 78, 100, 20);
    expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/c", label: "C" });
    expect(qsa).toHaveBeenCalledTimes(1);
    qsa.mockRestore();
  });

  it("handles inline-level headings sharing a line and keeps unshifted position:relative headings on the fast path", () => {
    const shared = editorWith(
      '<h2 data-block-id="a" style="display:inline-block;vertical-align:bottom">Short</h2><h2 data-block-id="b" style="display:inline-block;vertical-align:top">Tall</h2>',
    );
    at(shared, "a").getBoundingClientRect = () => new DOMRect(0, 100, 80, 30);
    at(shared, "b").getBoundingClientRect = () => new DOMRect(80, 0, 80, 130);
    expect(headingInView(shared, 40, false)).toEqual({ anchor: "block/b", label: "Tall" });

    const rel = editorWith(
      '<h2 data-block-id="a" style="position:relative">A</h2><h2 data-block-id="b" style="position:relative">B</h2><h2 data-block-id="c" style="position:relative">C</h2>',
    );
    let cCalls = 0;
    at(rel, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(rel, "b").getBoundingClientRect = () => new DOMRect(0, 120, 100, 20);
    at(rel, "c").getBoundingClientRect = () => { cCalls++; return new DOMRect(0, 240, 100, 20); };
    expect(headingInView(rel, 40, false)).toEqual({ anchor: "block/a", label: "A" });
    expect(cCalls).toBe(0);
  });

  it("keeps nested inline spans on the fast path while indexing logical inline insets", () => {
    const nested = editorWith(
      '<h2 data-block-id="a"><span style="display:inline">A</span></h2><h2 data-block-id="b"><span style="display:inline">B</span></h2><h2 data-block-id="c"><span style="display:inline">C</span></h2>',
    );
    let cCalls = 0;
    at(nested, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(nested, "b").getBoundingClientRect = () => new DOMRect(0, 120, 100, 20);
    at(nested, "c").getBoundingClientRect = () => { cCalls++; return new DOMRect(0, 240, 100, 20); };
    expect(headingInView(nested, 40, false)).toEqual({ anchor: "block/a", label: "A" });
    expect(cCalls).toBe(0);

    const logical = editorWith(
      '<h2 data-block-id="a">A</h2><h2 data-block-id="b">B</h2><h2 data-block-id="c" style="writing-mode:vertical-rl;position:relative;inset-inline-start:-120px">C</h2>',
    );
    at(logical, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(logical, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
    at(logical, "c").getBoundingClientRect = () => new DOMRect(0, 78, 100, 20);
    expect(headingInView(logical, 88, false)).toEqual({ anchor: "block/c", label: "C" });
  });

  it("tracks stylesheet-driven reordering, CSSOM rule edits, sibling combinators, attribute selectors, and skips inert insets", () => {
    const style = document.createElement("style");
    style.textContent = '.canvas { position: fixed; inset: 0; } .benign { color: blue; } .pin + h2 { position: fixed; top: 0; } .pin\\,now, [data-label="::"] { position: fixed; top: 0; } .dynamic { color: red; } .shift { color: green; }';
    document.head.append(style);
    try {
      const ed = editorWith(
        '<h2 data-block-id="a">Intro</h2><h2 data-block-id="b">Next</h2><h2 data-block-id="c" class="canvas">Pinned</h2>',
      );
      at(ed, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
      at(ed, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
      at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
      expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/c", label: "Pinned" });

      // Sibling combinator (+): benign class edits skip full rebuilds while adding .pin to the preceding sibling indexes the following h2.
      const sib = editorWith(
        '<h2 data-block-id="a">Intro</h2><p data-block-id="p">Trigger</p><h2 data-block-id="b">Next</h2><h2 data-block-id="c">Target</h2>',
      );
      at(sib, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
      at(sib, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
      at(sib, "c").getBoundingClientRect = () => new DOMRect(0, 240, 100, 20);
      expect(headingInView(sib, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
      const sibQsa = vi.spyOn(sib, "querySelectorAll");
      at(sib, "b").classList.add("benign");
      expect(headingInView(sib, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
      expect(sibQsa).toHaveBeenCalledTimes(0);
      at(sib, "b").classList.add("pin");
      at(sib, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
      expect(headingInView(sib, 88, false)).toEqual({ anchor: "block/c", label: "Target" });
      expect(sibQsa).toHaveBeenCalledTimes(1);
      sibQsa.mockRestore();

      // Escaped comma and quoted "::" in attribute selectors are preserved and observed after warmup.
      const esc = editorWith(
        '<h2 data-block-id="a">Intro</h2><h2 data-block-id="b">Next</h2><h2 data-block-id="c">Quoted</h2>',
      );
      at(esc, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
      at(esc, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
      at(esc, "c").getBoundingClientRect = () => new DOMRect(0, 240, 100, 20);
      expect(headingInView(esc, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
      at(esc, "c").setAttribute("data-label", "::");
      at(esc, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
      expect(headingInView(esc, 88, false)).toEqual({ anchor: "block/c", label: "Quoted" });

      // In-place CSSOM rule mutations (fixed position, or position:relative activating an inline inset) invalidate the cache.
      const dyn = editorWith(
        '<h2 data-block-id="a">Intro</h2><h2 data-block-id="b">Next</h2><h2 data-block-id="c" class="dynamic">Late</h2>',
      );
      at(dyn, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
      at(dyn, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
      at(dyn, "c").getBoundingClientRect = () => new DOMRect(0, 240, 100, 20);
      expect(headingInView(dyn, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
      const rules = Array.from(style.sheet!.cssRules) as CSSStyleRule[];
      const dynRule = rules.find((r) => r.selectorText === ".dynamic");
      expect(dynRule).toBeDefined();
      dynRule!.style.position = "fixed";
      dynRule!.style.top = "0";
      at(dyn, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
      expect(headingInView(dyn, 88, false)).toEqual({ anchor: "block/c", label: "Late" });

      const relEd = editorWith(
        '<h2 data-block-id="a">Intro</h2><h2 data-block-id="b">Next</h2><h2 data-block-id="c" class="shift" style="top:-250px">Shifted</h2>',
      );
      document.body.append(relEd);
      try {
        at(relEd, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
        at(relEd, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
        at(relEd, "c").getBoundingClientRect = () => new DOMRect(0, 240, 100, 20);
        expect(headingInView(relEd, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
        const shiftRule = rules.find((r) => r.selectorText === ".shift");
        expect(shiftRule).toBeDefined();
        shiftRule!.style.position = "relative";
        at(relEd, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
        expect(headingInView(relEd, 88, false)).toEqual({ anchor: "block/c", label: "Shifted" });

        // Overriding position:static rule deletion and !important relative override both invalidate/index.
        const idx = style.sheet!.insertRule(".shift { position: static; }", style.sheet!.cssRules.length);
        at(relEd, "c").getBoundingClientRect = () => new DOMRect(0, 240, 100, 20);
        expect(headingInView(relEd, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
        style.sheet!.deleteRule(idx);
        at(relEd, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
        expect(headingInView(relEd, 88, false)).toEqual({ anchor: "block/c", label: "Shifted" });

        const impIdx = style.sheet!.insertRule(".imp { position: relative !important; }", style.sheet!.cssRules.length);
        const impEd = editorWith(
          '<h2 data-block-id="a">Intro</h2><h2 data-block-id="b">Next</h2><h2 data-block-id="c" class="imp" style="position:static;top:-250px">Imp</h2>',
        );
        document.body.append(impEd);
        try {
          at(impEd, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
          at(impEd, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
          at(impEd, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
          expect(headingInView(impEd, 88, false)).toEqual({ anchor: "block/c", label: "Imp" });
        } finally {
          impEd.remove();
          style.sheet!.deleteRule(impIdx);
        }

        // Changing @media match state invalidates cached inset candidates.
        let narrow = false;
        const origMatchMedia = window.matchMedia;
        window.matchMedia = ((q: string) => ({ matches: q.includes("600px") ? narrow : true })) as typeof window.matchMedia;
        const mqStyle = document.createElement("style");
        mqStyle.textContent = "@media (max-width: 600px) { .mq-shift { position: relative; } }";
        document.head.append(mqStyle);
        const mqEd = editorWith(
          '<h2 data-block-id="a">Intro</h2><h2 data-block-id="b">Next</h2><h2 data-block-id="c" class="mq-shift" style="top:-250px">Narrow</h2>',
        );
        document.body.append(mqEd);
        const origGcs = window.getComputedStyle;
        const gcsSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
          if (el === at(mqEd, "c")) return { position: narrow ? "relative" : "static", float: "none", display: "block", transform: "none", translate: "none", rotate: "none", scale: "none", getPropertyValue: () => "" } as unknown as CSSStyleDeclaration;
          return origGcs(el);
        });
        try {
          at(mqEd, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
          at(mqEd, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
          at(mqEd, "c").getBoundingClientRect = () => new DOMRect(0, 240, 100, 20);
          expect(headingInView(mqEd, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
          narrow = true;
          at(mqEd, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
          expect(headingInView(mqEd, 88, false)).toEqual({ anchor: "block/c", label: "Narrow" });
        } finally {
          gcsSpy.mockRestore();
          mqEd.remove();
          mqStyle.remove();
          window.matchMedia = origMatchMedia;
        }
      } finally {
        relEd.remove();
      }
    } finally {
      style.remove();
    }

    // Local-only stylesheet: benign class toggles on both ordinary and breakpoint blocks skip full rebuilds.
    const localStyle = document.createElement("style");
    localStyle.textContent = ".canvas { position: fixed; inset: 0; } .benign { color: blue; }";
    document.head.append(localStyle);
    try {
      const ed = editorWith(
        '<h2 data-block-id="a">Intro</h2><h2 data-block-id="b">Next</h2><h2 data-block-id="c" class="canvas">Pinned</h2>',
      );
      at(ed, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
      at(ed, "b").getBoundingClientRect = () => new DOMRect(0, 136, 100, 20);
      at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
      expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/c", label: "Pinned" });

      const qsa = vi.spyOn(ed, "querySelectorAll");
      // Adding a benign class to the already-indexed breakpoint leaves it unchanged (no rebuild).
      at(ed, "c").classList.add("benign");
      expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/c", label: "Pinned" });
      expect(qsa).toHaveBeenCalledTimes(0);

      // Removing .canvas drops the breakpoint; adding it back re-indexes.
      at(ed, "c").classList.remove("canvas");
      at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 240, 100, 20);
      expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
      expect(qsa).toHaveBeenCalledTimes(1);

      at(ed, "b").classList.add("benign");
      expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/a", label: "Intro" });
      expect(qsa).toHaveBeenCalledTimes(1);

      at(ed, "c").classList.add("canvas");
      at(ed, "c").getBoundingClientRect = () => new DOMRect(0, 40, 100, 20);
      expect(headingInView(ed, 88, false)).toEqual({ anchor: "block/c", label: "Pinned" });
      expect(qsa).toHaveBeenCalledTimes(2);
      qsa.mockRestore();
    } finally {
      localStyle.remove();
    }

    // Inert inset on static positioning stays off the breakpoint list.
    const inert = editorWith(
      '<h2 data-block-id="a" style="position:static;top:1px">A</h2><h2 data-block-id="b" style="position:static;top:1px">B</h2><h2 data-block-id="c" style="position:static;top:1px">C</h2>',
    );
    let cCalls = 0;
    at(inert, "a").getBoundingClientRect = () => new DOMRect(0, 10, 100, 20);
    at(inert, "b").getBoundingClientRect = () => new DOMRect(0, 120, 100, 20);
    at(inert, "c").getBoundingClientRect = () => { cCalls++; return new DOMRect(0, 240, 100, 20); };
    expect(headingInView(inert, 40, false)).toEqual({ anchor: "block/a", label: "A" });
    expect(cCalls).toBe(0);
  });
});
