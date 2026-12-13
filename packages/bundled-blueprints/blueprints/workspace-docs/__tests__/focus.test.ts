// The anchors and descriptions of lib/focus.ts, over editor markup built here: what the focus chip
// says, and which spot an anchor leads back to.
import { describe, expect, it } from "vitest";
import { normalizeFocus } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { describeImage, describeRange, describeTarget, describeUnits, headingInView, parseAnchor, resolveAnchor, targetAt, textOf } from "../files/lib/focus.ts";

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
});
