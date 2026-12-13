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
// Extra headroom past MAX_FOCUS_CONTEXT_LENGTH so truncation stays detectable after surrogate-safe slicing.
const FOCUS_TEXT_LIMIT = MAX_FOCUS_CONTEXT_LENGTH + 2;
// A heading's text as a label: one line.
const headingLabel = (heading: Element) => textOf(heading, { maxLength: FOCUS_TEXT_LIMIT }).replace(/\s+/g, " ").trim();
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
// A cell's HTML span count: `rowspan="0"` spans the rest of its row group; `colspan` caps at HTML's 1000.
function spanOf(cell: Element, attr: "colspan" | "rowspan"): number {
  const raw = cell.getAttribute(attr);
  if (raw == null) return 1;
  const n = Number.parseInt(raw, 10);
  if (attr === "rowspan" && n === 0) return Infinity;
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : 1;
}
// A carried vertical span covering grid columns [start, end) for `left` subsequent rows.
type CarriedSpan = { start: number; end: number; left: number };
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

// Merges sorted surviving carried spans with sorted spans added by the current row, coalescing
// adjacent ranges that expire on the same row.
function mergeCarried(carried: CarriedSpan[], added: CarriedSpan[]): void {
  const merged: CarriedSpan[] = [];
  const append = (span: CarriedSpan) => {
    const prev = merged[merged.length - 1];
    if (prev && prev.end === span.start && prev.left === span.left) prev.end = span.end;
    else merged.push(span);
  };
  let i = 0, j = 0;
  while (i < carried.length && j < added.length) {
    append(carried[i]!.start <= added[j]!.start ? carried[i++]! : added[j++]!);
  }
  while (i < carried.length) append(carried[i++]!);
  while (j < added.length) append(added[j++]!);
  carried.length = 0;
  for (const span of merged) carried.push(span);
}

// Walks one row's cells at their visual grid columns, advancing carried rowSpans for the next row.
function advanceRow(row: Element, carried: CarriedSpan[], onCell: (cell: Element, col: number) => boolean | void): void {
  let col = 0, ci = 0;
  let added: CarriedSpan[] | null = null;
  for (let c = row.firstElementChild; c; c = c.nextElementSibling) {
    if (!isCell(c)) continue;
    while (ci < carried.length && carried[ci]!.start <= col) {
      if (carried[ci]!.end > col) col = carried[ci]!.end;
      ci++;
    }
    if (onCell(c, col) === true) return;
    const cs = spanOf(c, "colspan"), rs = spanOf(c, "rowspan");
    if (rs > 1) {
      const left = rs - 1;
      const last = added?.[added.length - 1];
      if (last && last.end === col && last.left === left) last.end = col + cs;
      else (added ??= []).push({ start: col, end: col + cs, left });
    }
    col += cs;
  }
  let write = 0;
  for (let i = 0; i < carried.length; i++) {
    const s = carried[i]!;
    if (--s.left > 0) carried[write++] = s;
  }
  carried.length = write;
  if (added) mergeCarried(carried, added);
}
// The 0-based visual grid column `cell` starts in within its row group, accounting for colSpan and carried rowSpan.
function cellColumn(cell: HTMLTableCellElement): number {
  const tr = cell.parentElement, group = tr?.parentElement;
  if (!tr || !group) return cell.cellIndex;
  const carried: CarriedSpan[] = [];
  let found = -1;
  for (let row = group.firstElementChild; row; row = row.nextElementSibling) {
    if (row.tagName !== "TR") { carried.length = 0; continue; }
    advanceRow(row, carried, (c, col) => {
      if (c !== cell) return;
      found = col;
      return true;
    });
    if (found >= 0 || row === tr) break;
  }
  return found >= 0 ? found : cell.cellIndex;
}
// A cell's text on one TSV line: an empty cell's placeholder `<br>` reads as nothing.
const cellText = (cell: Element, maxLength = Infinity) => textOf(cell, { maxLength }).replace(CELL_BREAKS, " ");

/**
 * The text `node` shows, as plain lines: a `<br>` and the start/end of a line or block break the
 * line, and the editor's zero-width spaces are dropped. A table reads as TSV, a row a line and its
 * cells a tab apart, each cell's own breaks and tabs turned to spaces; a cell alone keeps its lines.
 * Pass `maxLength` to stop traversing once `maxLength` characters are accumulated.
 */
export function textOf(node: Node, { skipLists = false, maxLength = Infinity }: { skipLists?: boolean; maxLength?: number } = {}): string {
  // Track the trailing newline separately: calling `endsWith` on `out` flattens V8's ConsString on
  // every row/item and turns large tables into O(n^2) copies.
  let out = "", endsNl = false, truncated = false;
  const push = (raw: string) => {
    if (truncated) return;
    const s = raw.includes("\u200B") ? raw.replace(/\u200B/g, "") : raw;
    if (!s) return;
    const room = maxLength - out.length;
    if (s.length > room) {
      if (room > 0) {
        const cutAt = room < s.length && isHighSurrogate(s.charCodeAt(room - 1)) ? room - 1 : room;
        if (cutAt > 0) {
          out += s.slice(0, cutAt);
          endsNl = out.charCodeAt(out.length - 1) === 10;
        }
      }
      truncated = true;
      return;
    }
    out += s;
    endsNl = s.charCodeAt(s.length - 1) === 10;
  };
  const pushTabs = (count: number) => {
    if (count <= 0 || truncated) return;
    const room = maxLength - out.length;
    if (count > room) {
      if (room > 0) push("\t".repeat(room));
      truncated = true;
      return;
    }
    push("\t".repeat(count));
  };
  const breakLine = () => { if (out && !endsNl) push("\n"); };
  // `inTable`: n's parent is table structure, whose whitespace is indentation.
  const walk = (n: Node, inTable: boolean, carried?: CarriedSpan[]) => {
    if (truncated) return;
    if (n.nodeType === Node.TEXT_NODE) {
      const data = (n as Text).data;
      if (data.trim() || !inTable) push(data);
      return;
    }
    if (n.nodeType !== Node.ELEMENT_NODE && n.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    const el = n as Element, tag = el.tagName ?? "";
    if (skipLists && n !== node && isList(el)) return;
    if (tag === "BR") { push("\n"); return; }
    if (tag === "TR") {
      let any = false, lastCol = 0;
      advanceRow(el, carried ?? [], (cell, col) => {
        if (!any) { breakLine(); any = true; }
        if (truncated) return true;
        if (col > lastCol) pushTabs(col - lastCol);
        if (truncated) return true;
        push(cellText(cell, maxLength - out.length + 1));
        lastCol = col;
        return truncated;
      });
      if (any && !truncated) push("\n");
      return;
    }
    // Cells selected out of one row, with no row around them.
    if (n !== node && isCell(el)) {
      push(cellText(el, maxLength - out.length + 1));
      if (!truncated && isCell(el.nextElementSibling)) pushTabs(spanOf(el, "colspan"));
      return;
    }
    const isLine = LINE.test(tag);
    if (isLine) breakLine();
    if (truncated) return;
    const tableFragment = isTableFragment(n);
    const childrenInTable = TABLE_STRUCT.test(tag) || tableFragment;
    if (tag === "TABLE" || tableFragment) {
      // Visual table order: caption, thead, tbody/tr, tfoot — matching HTMLTableElement.rows.
      const head: Node[] = [], body: Node[] = [], foot: Node[] = [];
      for (const child of n.childNodes) {
        const ctag = (child as Element).tagName;
        if (ctag === "COLGROUP" || ctag === "COL") continue;
        if (ctag === "CAPTION") { walk(child, true); if (truncated) return; }
        else if (ctag === "THEAD") head.push(child);
        else if (ctag === "TFOOT") foot.push(child);
        else body.push(child);
      }
      for (const child of head) { walk(child, true); if (truncated) return; }
      let directCarried: CarriedSpan[] = [];
      for (const child of body) {
        if ((child as Element).tagName === "TR") walk(child, true, directCarried);
        else {
          if ((child as Element).nodeType === Node.ELEMENT_NODE) directCarried = [];
          walk(child, true);
        }
        if (truncated) return;
      }
      for (const child of foot) { walk(child, true); if (truncated) return; }
    } else if (tag === "THEAD" || tag === "TBODY" || tag === "TFOOT") {
      const groupCarried: CarriedSpan[] = [];
      for (const child of n.childNodes) { walk(child, true, groupCarried); if (truncated) return; }
    } else {
      for (const child of n.childNodes) { walk(child, childrenInTable); if (truncated) return; }
    }
    if (isLine && !truncated) breakLine();
  };
  walk(node, false);
  if (truncated) return out;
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
    case "P": return block.querySelector("img") && !textOf(block, { maxLength: FOCUS_TEXT_LIMIT }).trim() ? "Image" : "Paragraph";
    default: return "Block";
  }
}

// The text of the blocks `from` through `to`, a line apart, read no further than a context can hold.
function runText(from: Element, to: Element): { text: string; count: number } {
  let text = "", count = 0;
  for (let n: Element | null = from; n; n = n.nextElementSibling) {
    count++;
    const room = FOCUS_TEXT_LIMIT - text.length;
    if (room > 0) text += (text ? "\n" : "") + textOf(n, { maxLength: room });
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
    const gridCol = cellColumn(cell);
    return { anchor: anchorOf(block, undefined, `#r${row}c${col}`)!, label: joinLabel(heading, `Table › row ${row + 1}, column ${gridCol + 1}`), context: selected || textOf(cell, { maxLength: FOCUS_TEXT_LIMIT }) };
  }
  if (item) {
    const path = itemPath(block, item) ?? [], text = textOf(item, { skipLists: true, maxLength: FOCUS_TEXT_LIMIT });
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
  const text = textOf(block, { maxLength: FOCUS_TEXT_LIMIT });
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

const hasVisibleText = (text: string, inTable: boolean) => (inTable ? /[^\s\u200B]/ : /[^\u200B]/).test(text);
function hasVisibleContent(node: Node, inTable = false): boolean {
  if (node.nodeType === Node.TEXT_NODE) return hasVisibleText(node.nodeValue ?? "", inTable);
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const tag = (node as Element).tagName;
  if (tag === "COLGROUP" || tag === "COL") return false;
  if (tag === "IMG" || tag === "BR" || tag === "HR") return true;
  const childInTable = TABLE_STRUCT.test(tag);
  for (let c = node.firstChild; c; c = c.nextSibling) if (hasVisibleContent(c, childInTable)) return true;
  return false;
}
// True when `(container, offset)` sits at the very start of `el` (nothing visible before it inside `el`).
function atStartOf(el: Element, container: Node, offset: number): boolean {
  if (container.nodeType === Node.TEXT_NODE) {
    const inTable = TABLE_STRUCT.test(container.parentElement?.tagName ?? "");
    if (hasVisibleText((container.nodeValue ?? "").slice(0, offset), inTable)) return false;
  } else {
    const inTable = TABLE_STRUCT.test((container as Element).tagName ?? "");
    for (let i = 0; i < offset; i++) {
      const child = container.childNodes[i];
      if (child && hasVisibleContent(child, inTable)) return false;
    }
  }
  for (let cur: Node | null = container; cur && cur !== el; cur = cur.parentNode) {
    const inTable = TABLE_STRUCT.test((cur.parentNode as Element | null)?.tagName ?? "");
    for (let prev = cur.previousSibling; prev; prev = prev.previousSibling) {
      if (hasVisibleContent(prev, inTable)) return false;
    }
  }
  return true;
}
// True when `(container, offset)` sits at the very end of `el` (nothing visible after it inside `el`).
function atEndOf(el: Element, container: Node, offset: number): boolean {
  if (container.nodeType === Node.TEXT_NODE) {
    const inTable = TABLE_STRUCT.test(container.parentElement?.tagName ?? "");
    if (hasVisibleText((container.nodeValue ?? "").slice(offset), inTable)) return false;
  } else {
    const inTable = TABLE_STRUCT.test((container as Element).tagName ?? "");
    for (let i = offset; i < container.childNodes.length; i++) {
      const child = container.childNodes[i];
      if (child && hasVisibleContent(child, inTable)) return false;
    }
  }
  for (let cur: Node | null = container; cur && cur !== el; cur = cur.parentNode) {
    const inTable = TABLE_STRUCT.test((cur.parentNode as Element | null)?.tagName ?? "");
    for (let next = cur.nextSibling; next; next = next.nextSibling) {
      if (hasVisibleContent(next, inTable)) return false;
    }
  }
  return true;
}
const isListItem = (el: Element) => el.tagName === "LI";
// First element in `root` strictly after `from`'s subtree (never descending into `from`).
function nextElementOutside(root: Element, from: Element): Element | null {
  for (let cur: Element | null = from; cur && cur !== root; cur = cur.parentElement) {
    if (cur.nextElementSibling) return cur.nextElementSibling;
  }
  return null;
}
// True when `range` overlaps `el` with actual content (not solely at an untouched edge of `el`).
function hasSelectedContent(range: Range, el: Element): boolean {
  const r = el.ownerDocument.createRange();
  r.selectNodeContents(el);
  if (r.compareBoundaryPoints(Range.END_TO_START, range) >= 0) return false;
  if (r.compareBoundaryPoints(Range.START_TO_END, range) <= 0) return false;
  if (el.contains(range.endContainer) && atStartOf(el, range.endContainer, range.endOffset)) return false;
  if (el.contains(range.startContainer) && atEndOf(el, range.startContainer, range.startOffset)) return false;
  return true;
}
// Last matching element before `from` in `root` that holds selected content, stopping once past `range.start`.
function prevSelectedMatching(root: Element, range: Range, from: Element, match: (el: Element) => boolean): HTMLElement | null {
  const w = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  w.currentNode = from;
  const probe = root.ownerDocument.createRange();
  for (let cur = w.previousNode() as Element | null; cur; cur = w.previousNode() as Element | null) {
    probe.selectNodeContents(cur);
    if (probe.compareBoundaryPoints(Range.START_TO_END, range) <= 0) {
      for (let anc = cur.parentElement; anc && anc !== root; anc = anc.parentElement) {
        if (match(anc) && hasSelectedContent(range, anc)) return anc as HTMLElement;
      }
      return null;
    }
    if (match(cur) && hasSelectedContent(range, cur)) return cur as HTMLElement;
  }
  return null;
}
// First matching element after `from`'s subtree in `root` that holds selected content, stopping once past `range.end`.
function nextSelectedMatchingOutside(root: Element, range: Range, from: Element, match: (el: Element) => boolean): HTMLElement | null {
  let cur = nextElementOutside(root, from);
  if (!cur) return null;
  const w = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  w.currentNode = cur;
  const probe = root.ownerDocument.createRange();
  for (; cur; cur = w.nextNode() as Element | null) {
    probe.selectNodeContents(cur);
    if (probe.compareBoundaryPoints(Range.END_TO_START, range) >= 0) return null;
    if (match(cur)) return hasSelectedContent(range, cur) ? cur as HTMLElement : null;
  }
  return null;
}
// True when any visible node lies strictly between `(sc, so)` and `target` inside `root` (no DOM cloning).
function hasVisibleBefore(root: Element, sc: Node, so: number, target: Element): boolean {
  if (target.contains(sc)) return false;
  for (let cur: Node | null = target; cur && cur !== root; cur = cur.parentNode) {
    const parent = cur.parentNode;
    const inTable = TABLE_STRUCT.test((parent as Element | null)?.tagName ?? "");
    if (parent === sc) {
      const stop = so > 0 ? sc.childNodes[so - 1] ?? null : null;
      for (let prev = cur.previousSibling; prev && prev !== stop; prev = prev.previousSibling) {
        if (hasVisibleContent(prev, inTable)) return true;
      }
      return false;
    }
    for (let prev = cur.previousSibling; prev; prev = prev.previousSibling) {
      if (prev === sc) {
        return sc.nodeType === Node.TEXT_NODE ? hasVisibleText((sc.nodeValue ?? "").slice(so), inTable) : !atEndOf(sc as Element, sc, so);
      }
      if (prev.contains(sc)) return !atEndOf(prev as Element, sc, so);
      if (hasVisibleContent(prev, inTable)) return true;
    }
  }
  return false;
}
// True when any visible node lies strictly between `target` and `(ec, eo)` inside `root` (no DOM cloning).
function hasVisibleAfter(root: Element, ec: Node, eo: number, target: Element): boolean {
  if (target.contains(ec)) return false;
  for (let cur: Node | null = target; cur && cur !== root; cur = cur.parentNode) {
    const parent = cur.parentNode;
    const inTable = TABLE_STRUCT.test((parent as Element | null)?.tagName ?? "");
    if (parent === ec) {
      const stop = ec.childNodes[eo] ?? null;
      for (let next = cur.nextSibling; next && next !== stop; next = next.nextSibling) {
        if (hasVisibleContent(next, inTable)) return true;
      }
      return false;
    }
    for (let next = cur.nextSibling; next; next = next.nextSibling) {
      if (next === ec) {
        return ec.nodeType === Node.TEXT_NODE ? hasVisibleText((ec.nodeValue ?? "").slice(0, eo), inTable) : !atStartOf(ec as Element, ec, eo);
      }
      if (next.contains(ec)) return !atStartOf(next as Element, ec, eo);
      if (hasVisibleContent(next, inTable)) return true;
    }
  }
  return false;
}
const childIndex = (el: Element) => Array.prototype.indexOf.call(el.parentNode!.childNodes, el) as number;
type ResolvedRange = { target: Target; excludeStart?: Element; excludeEnd?: Element };

function resolveRange(editor: Element, range: Range): ResolvedRange | null {
  const rawStart = range.startContainer === editor ? editor.children[range.startOffset] ?? editor.lastElementChild : topBlock(editor, range.startContainer);
  if (!(rawStart instanceof HTMLElement)) return null;
  let start: HTMLElement = rawStart;
  if (range.collapsed) return { target: targetAt(start, range.startContainer) };
  const rawEnd = range.endContainer === editor ? editor.children[range.endOffset - 1] : topBlock(editor, range.endContainer);
  if (!(rawEnd instanceof HTMLElement)) return { target: targetAt(start, range.startContainer) };
  let end: HTMLElement = rawEnd;
  let excludeStart: Element | undefined;
  let excludeEnd: Element | undefined;
  // Trim an untouched trailing block, then an untouched leading block (never inverting start past end).
  if (end !== start && range.endContainer !== editor && atStartOf(end, range.endContainer, range.endOffset)) {
    excludeEnd = end;
    end = end.previousElementSibling as HTMLElement;
  }
  if (start !== end && range.startContainer !== editor && atEndOf(start, range.startContainer, range.startOffset)) {
    excludeStart = start;
    start = start.nextElementSibling as HTMLElement;
  }
  if (start !== end) {
    if (!excludeStart && range.startContainer !== editor) {
      const from = targetAt(start, range.startContainer);
      const unit = from.cell ?? from.item;
      if (unit && atEndOf(unit, range.startContainer, range.startOffset)) excludeStart = unit;
    }
    if (!excludeEnd && range.endContainer !== editor) {
      const to = targetAt(end, range.endContainer);
      const unit = to.cell ?? to.item;
      if (unit && atStartOf(unit, range.endContainer, range.endOffset)) excludeEnd = unit;
    }
    return { target: { block: start, end }, excludeStart, excludeEnd };
  }
  if (excludeStart && excludeEnd) return { target: { block: start }, excludeStart, excludeEnd };
  const blockStartClipped = Boolean(excludeStart), blockEndClipped = Boolean(excludeEnd);
  const from = blockStartClipped ? null : targetAt(start, range.startContainer);
  const to = blockEndClipped ? null : targetAt(start, range.endContainer);
  const resolveUnit = (kind: "item" | "cell", match: (el: Element) => boolean): ResolvedRange | null => {
    let first: HTMLElement | null = from?.[kind] ?? null;
    let last: HTMLElement | null = to?.[kind] ?? null;
    if (!first && !last) return null;
    const hasBefore = (el: Element) => blockStartClipped
      ? !atStartOf(start, el, 0)
      : excludeStart ? hasVisibleBefore(start, excludeStart.parentNode!, childIndex(excludeStart) + 1, el)
      : hasVisibleBefore(start, range.startContainer, range.startOffset, el);
    const hasAfter = (el: Element) => blockEndClipped
      ? !atEndOf(start, el, el.childNodes.length)
      : excludeEnd ? hasVisibleAfter(start, excludeEnd.parentNode!, childIndex(excludeEnd), el)
      : hasVisibleAfter(start, range.endContainer, range.endOffset, el);
    if (last && last !== first && !last.contains(range.startContainer) && atStartOf(last, range.endContainer, range.endOffset)) {
      const prevInRange = prevSelectedMatching(start, range, last, match);
      if (prevInRange) { excludeEnd = last; last = prevInRange; }
      else if (first) { excludeEnd = last; last = hasVisibleAfter(start, range.endContainer, range.endOffset, first) ? null : first; }
      else if (hasBefore(last)) { excludeEnd = last; last = null; }
    }
    if (first && first !== last && !first.contains(range.endContainer) && atEndOf(first, range.startContainer, range.startOffset)) {
      const nextInRange = nextSelectedMatchingOutside(start, range, first, match);
      if (nextInRange) { excludeStart = first; first = nextInRange; }
      else if (!last && hasAfter(first)) { excludeStart = first; first = null; }
    }
    const unit = first && last ? (first === last ? first : null) : (first ?? last);
    if (!unit) return { target: { block: start }, excludeStart, excludeEnd };
    // Narrow to `unit` only when nothing outside it (nor a selected nested child item) lies in the trimmed range.
    const hasSelectedInner = (): boolean => {
      if (kind !== "item") return false;
      const w = unit.ownerDocument.createTreeWalker(unit, NodeFilter.SHOW_ELEMENT);
      let cur: Element | null = null;
      if (!blockStartClipped && !excludeStart && unit.contains(range.startContainer)) {
        const sc = range.startContainer, so = range.startOffset;
        if (sc.nodeType === Node.ELEMENT_NODE) {
          const at = sc.childNodes[so] ?? null;
          if (at?.nodeType === Node.ELEMENT_NODE) { cur = at as Element; w.currentNode = cur; }
          else if (at) { w.currentNode = at; cur = w.nextNode() as Element | null; }
          else { cur = nextElementOutside(unit, sc as Element); if (cur) w.currentNode = cur; }
        } else {
          w.currentNode = sc;
          cur = w.nextNode() as Element | null;
        }
      } else {
        cur = w.nextNode() as Element | null;
      }
      const probe = unit.ownerDocument.createRange();
      for (; cur; cur = w.nextNode() as Element | null) {
        if (excludeEnd && !blockEndClipped && (cur === excludeEnd || excludeEnd.contains(cur))) return false;
        probe.selectNodeContents(cur);
        if (probe.compareBoundaryPoints(Range.END_TO_START, range) >= 0) return false;
        if (match(cur) && hasSelectedContent(range, cur)) return true;
      }
      return false;
    };
    if (hasSelectedInner() || hasBefore(unit) || hasAfter(unit)) {
      return { target: { block: start }, excludeStart, excludeEnd };
    }
    return { target: { block: start, [kind]: unit } as Target, excludeStart, excludeEnd };
  };
  return resolveUnit("cell", isCell) ?? resolveUnit("item", isListItem) ?? { target: from ?? to ?? { block: start }, excludeStart, excludeEnd };
}

/**
 * The spot a caret or selection in the editor is on: the cell, item or block it is in, or the run
 * of blocks it spans. A selection across cells of one table, or items of one list, is the block's.
 * A range starting at the very end of a leading block/item/cell or ending at the very start of a
 * trailing one (e.g. Shift+Down or triple-click) excludes those untouched edges.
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
  if (resolved.excludeStart || resolved.excludeEnd) {
    selection = range.cloneRange();
    if (resolved.excludeStart) selection.setStartAfter(resolved.excludeStart);
    if (resolved.excludeEnd) selection.setEndBefore(resolved.excludeEnd);
  }
  return describeTarget(resolved.target, textOf(selection.cloneContents(), { maxLength: FOCUS_TEXT_LIMIT }));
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
    const line = mark + textOf(li, { skipLists: true, maxLength: Math.max(1, budget - out.length + 2) });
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
    const chunk = list && u.tagName === "LI"
      ? itemTreeText(u, MAX_FOCUS_CONTEXT_LENGTH - out.length)
      : textOf(u, { maxLength: Math.max(1, FOCUS_TEXT_LIMIT - out.length) });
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
