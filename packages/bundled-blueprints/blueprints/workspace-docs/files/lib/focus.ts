// Where the user is in the document, as the Workshop's focus chip shows it and an agent reads it:
// the anchors that name a spot, and the label and context that describe it. Pure DOM reading over
// the editor element -- nothing here changes the page or the document.
//
//   block/<id>                 a top-level block (`<id>` is its data-block-id, as the block API names it)
//   block/<id>#r<row>c<col>    a cell of a table block, 0-based
//   block/<id>#item<n>         a top-level item of a list block, 0-based as setChecked counts them;
//   block/<id>#item<n>-<m>…    and an item nested in it, by its place at each level down
//   block/<id>#img<n>          an image in a block, 0-based in document order
//   block/<start>..<end>       the blocks from <start> through <end>
//
// An id is escaped as the shared escapeAnchorId writes it (`%`, `.`, `#`, whitespace and invisible
// characters as %XX, a lone surrogate as %uXXXX, the rest as it is), so any id the server accepts
// leads back to its block, at about its own length. A run, cell, item or image whose anchor would
// be too long for the host is named by its block.
import { MAX_FOCUS_ANCHOR_LENGTH, MAX_FOCUS_CONTEXT_LENGTH, escapeAnchorId, fitLabel, joinLabel, quote, unescapeAnchorId, type FocusSpot } from "@gadgets/bundled-blueprints/libraries/ui/client";

/** A parsed anchor: the block, and the end of a run, a cell (row, column), a list item or an image in it. */
export interface Anchor {
  block: string;
  end?: string;
  cell?: [row: number, col: number];
  /** The item's place among its list's items, then among each nested item's, down to it. */
  item?: number[];
  image?: number;
}

/** A spot on the page: a top-level block, and the last block of a run, or a cell, item or image in it. */
export interface Target {
  block: HTMLElement;
  end?: HTMLElement;
  cell?: HTMLTableCellElement;
  item?: HTMLLIElement;
  image?: HTMLElement;
}

const ANCHOR = /^block\/([^#\s.]+)(?:\.\.([^#\s.]+)|#r(\d+)c(\d+)|#item(\d+(?:-\d+)*)|#img(\d+))?$/;
// An id as an anchor writes it, or null for an empty one.
const encodeId = (id: string) => escapeAnchorId(id, ".#") || null;
// The id an escaped one stands for, or "" for a malformed escape.
const decodeId = (raw: string) => unescapeAnchorId(raw) ?? "";

/** `anchor` as it names a spot, or null when it is not one this gadget wrote. Says nothing of whether the spot still exists. */
export function parseAnchor(anchor: string): Anchor | null {
  const m = ANCHOR.exec(anchor);
  if (!m) return null;
  const [, rawBlock, rawEnd, row, col, item, image] = m;
  const block = decodeId(rawBlock!), end = rawEnd && decodeId(rawEnd);
  if (!block || end === "") return null;
  if (end) return { block, end };
  if (row) return { block, cell: [Number(row), Number(col)] };
  if (item) return { block, item: item.split("-").map(Number) };
  if (image) return { block, image: Number(image) };
  return { block };
}

const idOf = (node: Element) => node.getAttribute("data-block-id") ?? "";
const isHeading = (node: Element) => /^H[1-3]$/.test(node.tagName);
const isList = (n: Element | null | undefined) => n?.tagName === "UL" || n?.tagName === "OL";
const itemsOf = (list: Element) => Array.from(list.children).filter((n): n is HTMLLIElement => n.tagName === "LI");
// The items nested under `li`: of the lists it holds, wrapped or not, and of the bare ones right
// after it (Chrome's indent writes <ul><li/><ul>…</ul></ul>).
function subItemsOf(li: Element) {
  const lists = Array.from(li.querySelectorAll("ul, ol")).filter((list) => ownerOf(list) === li);
  for (let n = li.nextElementSibling; n && isList(n); n = n.nextElementSibling) lists.push(n);
  return lists.flatMap(itemsOf);
}
// The item a nested list is under: the nearest one holding it, or the one before a bare list.
function ownerOf(list: Element) {
  const up = list.parentElement?.closest("li, ul, ol");
  if (up?.tagName === "LI") return up;
  if (!up || up !== list.parentElement) return null;
  let n = list.previousElementSibling;
  while (n && isList(n)) n = n.previousElementSibling;
  return n?.tagName === "LI" ? n : null;
}
// Where `item` is among the items of list block `block` (see Anchor.item), or null when it isn't one.
function itemPath(block: Element, item: Element): number[] | null {
  const path: number[] = [];
  for (let n = item; n.tagName === "LI";) {
    const list = n.parentElement;
    if (list === block) return [itemsOf(block).indexOf(n as HTMLLIElement), ...path.reverse()];
    const owner = list && isList(list) ? ownerOf(list) : null;
    if (!owner) return null;
    path.push(subItemsOf(owner).indexOf(n as HTMLLIElement));
    n = owner;
  }
  return null;
}
const imagesOf = (block: Element) => Array.from(block.querySelectorAll<HTMLElement>("img"));
// The anchor of `block`: of the run from it through `end`, or with `suffix` (a cell, an item or an
// image), when that fits the host's limit, else of the block alone; null when its id can't be written.
function anchorOf(block: Element, end?: Element, suffix = ""): string | null {
  const id = encodeId(idOf(block));
  if (!id) return null;
  const base = `block/${id}`, last = end && encodeId(idOf(end));
  const full = base + (last ? `..${last}` : suffix);
  return full.length <= MAX_FOCUS_ANCHOR_LENGTH ? full : base;
}
// A heading's text as a label: one line.
const headingLabel = (heading: Element) => textOf(heading).replace(/\s+/g, " ").trim();

/**
 * The spot `anchor` names on the page, or null when its block -- or, for a run, its last block -- is
 * gone. A cell, item or image that is gone leaves the block it was in. Blocks are matched by
 * attribute value, never through a selector built from the anchor.
 */
export function resolveAnchor(editor: Element, { block: id, end: endId, cell, item, image }: Anchor): Target | null {
  const byId = (wanted: string) => Array.from(editor.children).find((n): n is HTMLElement => idOf(n) === wanted) ?? null;
  const block = byId(id);
  if (!block) return null;
  if (endId !== undefined) {
    const end = byId(endId);
    if (!end) return null;
    // A run named end first is the same run.
    return block.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_PRECEDING ? { block: end, end: block } : { block, end };
  }
  if (cell && block.tagName === "TABLE") {
    const found = (block as HTMLTableElement).rows[cell[0]]?.cells[cell[1]];
    if (found) return { block, cell: found };
  }
  if (item && isList(block)) {
    let found: HTMLLIElement | undefined = itemsOf(block)[item[0]!];
    for (const n of item.slice(1)) found = found && subItemsOf(found)[n];
    if (found) return { block, item: found };
  }
  if (image !== undefined) {
    const found = imagesOf(block)[image];
    if (found) return { block, image: found };
  }
  return { block };
}

// Elements whose text is a line (or lines) of its own.
const LINE = /^(P|H[1-6]|LI|TR|PRE|BLOCKQUOTE|DIV|UL|OL|TABLE|HR|FIGURE)$/;
// What would split a cell across TSV rows or columns.
const CELL_BREAKS = /[\t\r\n]+/g;
// Elements whose own text is only the markup's indentation, never shown.
const TABLE_STRUCT = /^(TABLE|THEAD|TBODY|TFOOT|TR)$/;
// A selection's fragment holding these at its top was cut from inside table structure, so its own
// text is indentation too.
const TABLE_PART = /^(THEAD|TBODY|TFOOT|TR|TD|TH)$/;
const isTableFragment = (n: Node) =>
  n.nodeType === Node.DOCUMENT_FRAGMENT_NODE && Array.from((n as DocumentFragment).children).some((c) => TABLE_PART.test(c.tagName));
const isCell = (n: Element | null) => n?.tagName === "TD" || n?.tagName === "TH";
// A cell's text on one TSV line: an empty cell's placeholder `<br>` reads as nothing.
const cellText = (cell: Element) => textOf(cell).replace(CELL_BREAKS, " ");

/**
 * The text `node` shows, as plain lines: a `<br>` and the start/end of a line or block break the
 * line, and the editor's zero-width spaces are dropped. A table reads as TSV, a row a line and its
 * cells a tab apart, each cell's own breaks and tabs turned to spaces; a cell alone keeps its lines.
 */
export function textOf(node: Node, { skipLists = false }: { skipLists?: boolean } = {}): string {
  // Track the trailing newline separately: calling `endsWith` on `out` flattens V8's ConsString on
  // every row/item and turns large tables into O(n^2) copies.
  let out = "", endsNl = false;
  const push = (raw: string) => {
    const s = raw.includes("\u200B") ? raw.replace(/\u200B/g, "") : raw;
    if (!s) return;
    out += s;
    endsNl = s.charCodeAt(s.length - 1) === 10;
  };
  const breakLine = () => { if (out && !endsNl) push("\n"); };
  // `inTable`: n's parent is table structure, whose whitespace is indentation.
  const walk = (n: Node, inTable: boolean) => {
    if (n.nodeType === Node.TEXT_NODE) {
      const data = (n as Text).data;
      if (data.trim() || !inTable) push(data);
      return;
    }
    if (n.nodeType !== Node.ELEMENT_NODE && n.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    const el = n as Element, tag = el.tagName ?? "";
    if (skipLists && n !== node && isList(el)) return;
    if (tag === "BR") { push("\n"); return; }
    const cells = tag === "TR" ? Array.from(el.children).filter(isCell) : [];
    if (cells.length) {
      breakLine();
      for (let i = 0; i < cells.length; i++) {
        if (i) push("\t");
        push(cellText(cells[i]!));
      }
      push("\n");
      return;
    }
    // Cells selected out of one row, with no row around them.
    if (n !== node && isCell(el)) {
      push(cellText(el) + (isCell(el.nextElementSibling) ? "\t" : ""));
      return;
    }
    const isLine = LINE.test(tag);
    if (isLine) breakLine();
    const childrenInTable = TABLE_STRUCT.test(tag) || isTableFragment(n);
    for (const child of n.childNodes) walk(child, childrenInTable);
    if (isLine) breakLine();
  };
  walk(node, false);
  // Trailing breaks trimmed by a scan: `/\n+$/` retries from each break of a long run inside.
  let end = out.length;
  while (end && out.charCodeAt(end - 1) === 10) end--;
  return out.slice(0, end);
}

/** The last non-empty H1–H3 before `block`, which the block falls under: its text, or "". */
export function headingBefore(block: Element): string {
  for (let n = block.previousElementSibling; n; n = n.previousElementSibling) {
    if (!isHeading(n)) continue;
    const text = headingLabel(n);
    if (text) return text;
  }
  return "";
}

/** What kind of block `block` is, in words: "Paragraph", "To-do list", "Table"… */
export function kindLabel(block: Element): string {
  switch (block.tagName) {
    case "H1": case "H2": case "H3": return "Heading";
    case "UL": return block.classList.contains("checklist") ? "To-do list" : "Bulleted list";
    case "OL": return "Numbered list";
    case "BLOCKQUOTE": return "Quote";
    case "PRE": return "Code block";
    case "HR": return "Divider";
    case "TABLE": return "Table";
    case "P": return block.querySelector("img") && !textOf(block).trim() ? "Image" : "Paragraph";
    default: return "Block";
  }
}

// The text of the blocks `from` through `to`, a line apart, read no further than a context can hold.
function runText(from: Element, to: Element): { text: string; count: number } {
  let text = "", count = 0;
  for (let n: Element | null = from; n; n = n.nextElementSibling) {
    count++;
    if (text.length < MAX_FOCUS_CONTEXT_LENGTH) text += (text ? "\n" : "") + textOf(n);
    if (n === to) break;
  }
  return { text, count };
}

/**
 * `target` as a focus spot. `selected` is the text the user selected there, which is then what the
 * context holds and the label quotes; with none, the context is what the spot holds.
 */
export function describeTarget({ block, end, cell, item, image }: Target, selected = ""): FocusSpot | null {
  const anchor = anchorOf(block);
  if (!anchor) return null;
  const heading = isHeading(block) ? "" : headingBefore(block);
  if (end && end !== block) {
    const run = runText(block, end);
    return { anchor: anchorOf(block, end)!, label: joinLabel(heading, quote(selected) || `${run.count} blocks`), context: selected || run.text };
  }
  if (cell) {
    const row = (cell.parentElement as HTMLTableRowElement).rowIndex, col = cell.cellIndex;
    return { anchor: anchorOf(block, undefined, `#r${row}c${col}`)!, label: joinLabel(heading, `Table › row ${row + 1}, column ${col + 1}`), context: selected || textOf(cell) };
  }
  if (item) {
    const path = itemPath(block, item) ?? [], text = textOf(item, { skipLists: true });
    // A list nested in a to-do list is one too, as the editor shows it.
    const todo = !!item.closest("ul.checklist");
    const mark = todo ? (item.getAttribute("data-checked") === "true" ? "[x] " : "[ ] ") : "";
    return {
      anchor: anchorOf(block, undefined, path.length ? `#item${path.join("-")}` : "")!,
      label: joinLabel(heading, quote(selected || text) || `${todo ? "To-do" : "List item"} ${path.map((n) => n + 1).join(".")}`.trim()),
      context: selected || mark + text,
    };
  }
  // An image is named by its alt text and described by its width, never its data; under the
  // heading before its block, even when that block is a heading itself.
  if (image) {
    const index = imagesOf(block).indexOf(image);
    const alt = (image.getAttribute("alt") ?? "").replace(/\u200B/g, "").trim();
    const width = image.style.width || image.getAttribute("width");
    return {
      anchor: anchorOf(block, undefined, index >= 0 ? `#img${index}` : "")!,
      label: joinLabel(headingBefore(block), alt ? `Image: ${quote(alt)}` : "Image"),
      context: `Image${alt ? `: ${alt}` : ""}${width ? ` (${/^\d+$/.test(width) ? width + "px" : width} wide)` : ""}`,
    };
  }
  const text = textOf(block);
  if (isHeading(block)) return { anchor, label: fitLabel(headingLabel(block)) || "Heading", context: selected || text };
  return { anchor, label: joinLabel(heading, quote(selected || text) || kindLabel(block)), context: selected || text };
}

/** The top-level block of the editor holding `node`, if any. */
export function topBlock(editor: Element, node: Node | null): HTMLElement | null {
  let n: Node | null = node;
  while (n && n.parentNode !== editor) n = n.parentNode;
  return n?.nodeType === Node.ELEMENT_NODE ? n as HTMLElement : null;
}

/** The cell or list item -- nested or not -- of `block` that holds `node`, or the block itself. */
export function targetAt(block: HTMLElement, node: Node): Target {
  const list = isList(block);
  for (let n = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement; n && n !== block; n = n.parentElement) {
    if ((n.tagName === "TD" || n.tagName === "TH") && n.closest("table") === block) return { block, cell: n as HTMLTableCellElement };
    if (list && n.tagName === "LI" && itemPath(block, n)) return { block, item: n as HTMLLIElement };
  }
  return { block };
}

function hasVisibleContent(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) return /[^\u200B]/.test(node.nodeValue ?? "");
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element;
  if (el.tagName === "IMG" || el.tagName === "BR") return true;
  for (let c = el.firstChild; c; c = c.nextSibling) if (hasVisibleContent(c)) return true;
  return false;
}
// True when `(container, offset)` sits at the very start of `el` (nothing visible before it inside `el`).
function atStartOf(el: Element, container: Node, offset: number): boolean {
  if (container.nodeType === Node.TEXT_NODE) {
    if (/[^\u200B]/.test((container.nodeValue ?? "").slice(0, offset))) return false;
  } else {
    for (let i = 0; i < offset; i++) {
      const child = container.childNodes[i];
      if (child && hasVisibleContent(child)) return false;
    }
  }
  for (let cur: Node | null = container; cur && cur !== el; cur = cur.parentNode) {
    for (let prev = cur.previousSibling; prev; prev = prev.previousSibling) {
      if (hasVisibleContent(prev)) return false;
    }
  }
  return true;
}
const isListItem = (el: Element) => el.tagName === "LI";
function walkMatching(root: Element, from: Element, dir: "previousNode" | "nextNode", match: (el: Element) => boolean): Element | null {
  const w = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  w.currentNode = from;
  for (let cur = w[dir]() as Element | null; cur; cur = w[dir]() as Element | null) {
    if (match(cur)) return cur;
  }
  return null;
}

function resolveRange(editor: Element, range: Range): { target: Target; excludeEnd?: Element } | null {
  const start = range.startContainer === editor ? editor.children[range.startOffset] ?? editor.lastElementChild : topBlock(editor, range.startContainer);
  if (!(start instanceof HTMLElement)) return null;
  const from = targetAt(start, range.startContainer);
  if (range.collapsed) return { target: from };
  let end = range.endContainer === editor ? editor.children[range.endOffset - 1] : topBlock(editor, range.endContainer);
  let excludeEnd: Element | undefined;
  if (end instanceof HTMLElement && end !== start && range.endContainer !== editor && atStartOf(end, range.endContainer, range.endOffset)) {
    excludeEnd = end;
    end = end.previousElementSibling;
  }
  if (end instanceof HTMLElement && end !== start) {
    if (!excludeEnd && range.endContainer !== editor) {
      const to = targetAt(end, range.endContainer);
      const unit = to.cell ?? to.item;
      if (unit && atStartOf(unit, range.endContainer, range.endOffset)) excludeEnd = unit;
    }
    return { target: { block: start, end }, excludeEnd };
  }
  if (excludeEnd) {
    const target = from.item && walkMatching(start, from.item, "nextNode", isListItem) ? { block: start }
      : from.cell && walkMatching(start, from.cell, "nextNode", isCell) ? { block: start }
      : from;
    return { target, excludeEnd };
  }
  const to = targetAt(start, range.endContainer);
  if (from.cell === to.cell && from.item === to.item) return { target: from };
  if (to.item && !to.item.contains(range.startContainer) && atStartOf(to.item, range.endContainer, range.endOffset)) {
    const prev = walkMatching(start, to.item, "previousNode", isListItem);
    return { target: prev && prev === from.item ? from : { block: start }, excludeEnd: to.item };
  }
  if (to.cell && !to.cell.contains(range.startContainer) && atStartOf(to.cell, range.endContainer, range.endOffset)) {
    const prev = walkMatching(start, to.cell, "previousNode", isCell);
    return { target: prev && prev === from.cell ? from : { block: start }, excludeEnd: to.cell };
  }
  return { target: { block: start } };
}

/**
 * The spot a caret or selection in the editor is on: the cell, item or block it is in, or the run
 * of blocks it spans. A selection across cells of one table, or items of one list, is the block's.
 * A range ending at the very start of a following block, item, or cell (e.g. Shift+Down or
 * triple-click) excludes that untouched trailing target.
 */
export function rangeTarget(editor: Element, range: Range): Target | null {
  return resolveRange(editor, range)?.target ?? null;
}

/** A caret or selection in the editor as a focus spot (see rangeTarget), with the text selected. */
export function describeRange(editor: Element, range: Range): FocusSpot | null {
  const resolved = resolveRange(editor, range);
  if (!resolved) return null;
  if (range.collapsed) return describeTarget(resolved.target);
  let selection = range;
  if (resolved.excludeEnd) {
    selection = range.cloneRange();
    selection.setEndBefore(resolved.excludeEnd);
  }
  return describeTarget(resolved.target, textOf(selection.cloneContents()));
}

/** A selected image as a focus spot (see describeTarget). */
export function describeImage(editor: Element, image: HTMLElement): FocusSpot | null {
  const block = topBlock(editor, image);
  return block && describeTarget({ block, image });
}

// Plain text of a list item and any items nested under it, each on its own line, stopping once
// `budget` characters are accumulated.
function itemTreeText(item: Element, budget: number): string {
  let out = "";
  const visit = (li: Element, depth = 0) => {
    const todo = !!li.closest("ul.checklist");
    const mark = todo ? (li.getAttribute("data-checked") === "true" ? "[x] " : "[ ] ") : "";
    const line = mark + textOf(li, { skipLists: true });
    if (line) {
      const indent = depth ? "  ".repeat(depth) : "";
      const text = indent ? indent + line.slice(0, Math.max(0, budget - out.length + 1)).replaceAll("\n", `\n${indent}`) : line;
      out = out ? `${out}\n${text}` : text;
    }
    if (out.length > budget) return;
    for (const sub of subItemsOf(li)) {
      visit(sub, depth + 1);
      if (out.length > budget) return;
    }
  };
  visit(item);
  return out;
}

// Unpadded plain text for a run of selected units, stopping once the host's context budget is full.
function unitsText(editor: Element, units: Element[]): string {
  let out = "", prevList: Element | null = null;
  for (const u of units) {
    const list = u.parentElement !== editor ? u.parentElement : null;
    const chunk = list && u.tagName === "LI" ? itemTreeText(u, MAX_FOCUS_CONTEXT_LENGTH - out.length) : textOf(u);
    if (chunk) {
      if (out) out += list && list === prevList ? "\n" : "\n\n";
      out += chunk;
      if (out.length > MAX_FOCUS_CONTEXT_LENGTH) break;
    }
    prevList = list;
  }
  return out;
}

/**
 * Selected blocks as a focus spot. `units` are what block handles pick up (top-level blocks, or
 * items of a top-level list).
 */
export function describeUnits(editor: Element, units: Element[]): FocusSpot | null {
  const first = units[0], last = units[units.length - 1];
  const block = first && topBlock(editor, first), end = last && topBlock(editor, last);
  if (!block || !end) return null;
  if (units.length === 1) {
    const spot = describeTarget(first === block ? { block } : { block, item: first as HTMLLIElement });
    return spot && first !== block && first.tagName === "LI"
      ? { ...spot, context: itemTreeText(first, MAX_FOCUS_CONTEXT_LENGTH) }
      : spot;
  }
  const anchor = anchorOf(block, block === end ? undefined : end);
  return anchor ? { anchor, label: joinLabel(headingBefore(block), `${units.length} ${block === end ? "items" : "blocks"}`), context: unitsText(editor, units) } : null;
}

/**
 * The heading the reader is under: the last non-empty H1–H3 whose top is at or above `line` (any,
 * when scrolled to the bottom), named by its text. Null above the first heading.
 */
export function headingInView(editor: Element, line: number, atBottom: boolean): FocusSpot | null {
  let found: Element | null = null;
  for (const n of editor.children) {
    if (!isHeading(n) || !anchorOf(n) || !headingLabel(n)) continue;
    if (!atBottom && n.getBoundingClientRect().top > line) break;
    found = n;
  }
  return found && { anchor: anchorOf(found)!, label: fitLabel(headingLabel(found)) };
}
