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
import { MAX_FOCUS_ANCHOR_LENGTH, MAX_FOCUS_CONTEXT_LENGTH, escapeAnchorId, fitLabel, joinLabel, quote, seen, unescapeAnchorId, type FocusSpot } from "@gadgets/bundled-blueprints/libraries/ui/client";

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
// Leading whitespace other than tab skipped before prose text so spaces/breaks don't exhaust budget.
const LEAD_SPACE = /[^\S\t]/u;
// A heading's text as a label: one line, collapsing whitespace while collecting so leading spaces don't exhaust budget.
const headingLabel = (heading: Element) => textOf(heading, { maxLength: FOCUS_TEXT_LIMIT, collapseWhitespace: true });
/**
 * The spot `anchor` names on the page, or null when its block -- or, for a run, its last block -- is
 * gone. A cell, item or image that is gone leaves the block it was in. Blocks are matched by
 * attribute value, never through a selector built from the anchor.
 */
export function resolveAnchor(editor: Element, { block: id, end: endId, cell, item, image }: Anchor): Target | null {
  const useCheckVis = editor.isConnected && typeof editor.checkVisibility === "function" && editor.checkVisibility();
  const byId = (wanted: string) => Array.from(editor.children).find((n): n is HTMLElement => idOf(n) === wanted) ?? null;
  const block = byId(id);
  if (!block || !hasRenderedTarget(block, useCheckVis)) return null;
  if (endId !== undefined) {
    const end = byId(endId);
    if (!end || !hasRenderedTarget(end, useCheckVis)) return null;
    return block.compareDocumentPosition(end) & Node.DOCUMENT_POSITION_PRECEDING ? { block: end, end: block } : { block, end };
  }
  if (cell && block.tagName === "TABLE") {
    const found = (block as HTMLTableElement).rows[cell[0]]?.cells[cell[1]];
    if (found && canTargetSub(found, block, useCheckVis)) return { block, cell: found };
  }
  if (item && isList(block)) {
    let found: HTMLLIElement | undefined = itemsOf(block)[item[0]!];
    for (const n of item.slice(1)) found = found && subItemsOf(found)[n];
    if (found && canTargetSub(found, block, useCheckVis)) return { block, item: found };
  }
  if (image !== undefined) {
    const found = imagesOf(block)[image];
    if (found && canTargetSub(found, block, useCheckVis)) return { block, image: found };
  }
  return { block };
}

// Elements whose text is a line (or lines) of its own.
const LINE = /^(P|H[1-6]|LI|TR|PRE|BLOCKQUOTE|DIV|UL|OL|TABLE|HR|FIGURE)$/;
// Elements whose own text is only the markup's indentation, never shown.
const TABLE_STRUCT = /^(TABLE|THEAD|TBODY|TFOOT|TR)$/;
const ROW_GROUP = /^(THEAD|TBODY|TFOOT)$/;
// A selection's fragment holding these at its top was cut from inside table structure, so its own
// text is indentation too.
const TABLE_PART = /^(THEAD|TBODY|TFOOT|TR|TD|TH)$/;
const isTableFragment = (n: Node) =>
  n.nodeType === Node.DOCUMENT_FRAGMENT_NODE && Array.from((n as DocumentFragment).children).some((c) => TABLE_PART.test(c.tagName));
const isCell = (n: Element | null) => n?.tagName === "TD" || n?.tagName === "TH";
// CSS `content-visibility: hidden` (and `hidden="until-found"`) skips contents only on elements
// whose display type supports layout containment (not inline, `display: contents`, or table structure).
const CV_NO_CONTAIN_DISPLAY = /^(inline|inline list-item|contents|initial|table|inline-table|table-(row|row-group|header-group|footer-group|column|column-group)|ruby(-base|-text|-base-container|-text-container)?)$/;
const CV_BLOCK_TAG = /^(P|DIV|H[1-6]|BLOCKQUOTE|PRE|UL|OL|LI|SECTION|ARTICLE|ASIDE|HEADER|FOOTER|MAIN|NAV|FIGURE|FIGCAPTION|ADDRESS|DL|DT|DD|DETAILS|SUMMARY|FIELDSET|FORM|TD|TH|CAPTION)$/;
const cvOverride = new WeakMap<Element, boolean>();
const hasCvCandidate = (el: Element): boolean =>
  (el as HTMLElement).style?.getPropertyValue("content-visibility") === "hidden"
  || el.getAttribute("hidden")?.toLowerCase() === "until-found";
const computedDisplay = (el: Element): string =>
  el.isConnected && typeof getComputedStyle === "function" ? getComputedStyle(el).display : "";
const supportsContentVisibility = (el: Element): boolean => {
  const cached = cvOverride.get(el);
  if (cached !== undefined) return cached;
  if (el.tagName === "HR") return false;
  const style = (el as HTMLElement).style;
  const raw = computedDisplay(el) || style?.display;
  const display = raw && !/^(unset|revert(-layer)?)$/.test(raw) ? raw : "";
  if (display) return !CV_NO_CONTAIN_DISPLAY.test(display);
  if ((style?.cssFloat && style.cssFloat !== "none") || style?.position === "absolute" || style?.position === "fixed") return true;
  return CV_BLOCK_TAG.test(el.tagName);
};
// Elements whose box is removed from layout (`display: none`, or `hidden` without `until-found` or a visible computed/inline display).
const isBoxHidden = (el: Element): boolean => {
  const display = (el as HTMLElement).style?.display;
  if (display === "none") return true;
  const hidden = el.getAttribute("hidden");
  if (hidden === null || hidden.toLowerCase() === "until-found") return false;
  const live = computedDisplay(el);
  return live ? live === "none" : !display;
};
/** Whether `el` uses `display: contents` (no CSS box of its own, though its children may render). */
export const isContentsDisplay = (el: Element): boolean =>
  (computedDisplay(el) || (el as HTMLElement).style?.display) === "contents";
const liveInvisible = (el: Element, inherited: boolean): boolean => {
  if (el.isConnected && typeof getComputedStyle === "function") {
    const v = getComputedStyle(el).visibility;
    if (v === "hidden" || v === "collapse") return true;
    if (v === "visible") return false;
  }
  return visibilityHidden(el, inherited);
};
/**
 * Union bounding rect of visible rendered descendants inside a `display: contents` element,
 * skipping hidden subtrees and `visibility: hidden` nodes (while honoring `visibility: visible` resets).
 */
export function visibleContentsRect(el: Element): DOMRect | null {
  const doc = el.ownerDocument;
  const range = typeof doc?.createRange === "function" ? doc.createRange() : null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const addRect = (r: DOMRect | null | undefined) => {
    if (!r || (r.width <= 0 && r.height <= 0)) return;
    if (r.left < left) left = r.left;
    if (r.top < top) top = r.top;
    if (r.right > right) right = r.right;
    if (r.bottom > bottom) bottom = r.bottom;
  };
  const opaque = (c: string | undefined) =>
    !!c && c !== "transparent" && !/(?:(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,|\/)\s*(?:0(?:\.0+)?|\.0+)%?\s*\)$/i.test(c);
  const hasVisibleBox = (node: Element): boolean => {
    if (/^(?:IMG|SVG|HR|BR|CANVAS|VIDEO|IFRAME|INPUT|TEXTAREA|SELECT|OBJECT)$/.test(node.tagName)) return true;
    if (!node.isConnected || typeof getComputedStyle !== "function") return false;
    const cs = getComputedStyle(node);
    return (
      (!!cs.backgroundImage && cs.backgroundImage !== "none") ||
      opaque(cs.backgroundColor) ||
      (!!cs.boxShadow && cs.boxShadow !== "none") ||
      (!!cs.outlineStyle && cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0 && opaque(cs.outlineColor)) ||
      (parseFloat(cs.borderTopWidth) > 0 && opaque(cs.borderTopColor)) ||
      (parseFloat(cs.borderRightWidth) > 0 && opaque(cs.borderRightColor)) ||
      (parseFloat(cs.borderBottomWidth) > 0 && opaque(cs.borderBottomColor)) ||
      (parseFloat(cs.borderLeftWidth) > 0 && opaque(cs.borderLeftColor))
    );
  };
  const walk = (node: Node, invisible: boolean) => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === Node.TEXT_NODE) {
        if (invisible || !range || typeof range.getBoundingClientRect !== "function") continue;
        range.selectNode(c);
        addRect(range.getBoundingClientRect());
      } else if (c.nodeType === Node.ELEMENT_NODE) {
        const child = c as Element;
        if (isHiddenElement(child) || computedDisplay(child) === "none") continue;
        const childInv = liveInvisible(child, invisible);
        if (!childInv && !isContentsDisplay(child) && hasVisibleBox(child)) {
          addRect(child.getBoundingClientRect());
        }
        walk(child, childInv);
      }
    }
  };
  walk(el, liveInvisible(el, hasInvisibleAncestor(el, null)));
  return left <= right && top <= bottom ? new DOMRect(left, top, right - left, bottom - top) : null;
}
const hasContentsTarget = (el: Element, useCheckVis: boolean): boolean =>
  visibleContentsRect(el) !== null
  || (!useCheckVis && Array.from(el.childNodes).some((c) => hasVisibleContent(c, false, true, liveInvisible(el, hasInvisibleAncestor(el, null)))));
// Live navigation target check: accepts elements with a visible box (`checkVisibility()` when
// available) and `display: contents` elements whose visible descendant content is rendered.
const hasRenderedTarget = (el: Element, useCheckVis: boolean): boolean => {
  const display = computedDisplay(el) || (el as HTMLElement).style?.display;
  if (display === "contents") return hasContentsTarget(el, useCheckVis);
  if (useCheckVis) return el.checkVisibility();
  return display ? display !== "none" : !isBoxHidden(el);
};
const isAncestorSkipping = (el: Element, useCheckVis: boolean): boolean => {
  if (useCheckVis) {
    if (computedDisplay(el) !== "contents" && !el.checkVisibility()) return true;
    return getComputedStyle(el).getPropertyValue("content-visibility") === "hidden" && supportsContentVisibility(el);
  }
  return computedDisplay(el) === "none" || isHiddenElement(el);
};
// A cell, item or image can be targeted only when it renders and no ancestor up through `block` hides or skips it.
const canTargetSub = (found: Element, block: Element, useCheckVis: boolean): boolean => {
  const display = computedDisplay(found) || (found as HTMLElement).style?.display;
  if (display !== "contents") {
    if (useCheckVis) return found.checkVisibility();
    if (display ? display === "none" : isBoxHidden(found)) return false;
  } else if (!hasContentsTarget(found, useCheckVis)) return false;
  for (let el = found.parentElement; el && el !== block.parentElement; el = el.parentElement) {
    if (isAncestorSkipping(el, useCheckVis)) return false;
  }
  return true;
};
const isHiddenElement = (el: Element): boolean => {
  if (isBoxHidden(el)) return true;
  const cv = (el as HTMLElement).style?.getPropertyValue("content-visibility");
  const untilFound = el.getAttribute("hidden")?.toLowerCase() === "until-found";
  return (cv === "hidden" || (untilFound && !cv)) && supportsContentVisibility(el);
};
// Copies live computed-display containment decisions onto cloned `frag` elements before reading it.
function syncLiveCv(selection: Range, frag: DocumentFragment): void {
  const candidates = frag.querySelectorAll("[hidden], [style]");
  if (!candidates.length || !Array.from(candidates).some(hasCvCandidate)) return;
  const root = selection.commonAncestorContainer;
  if (root.nodeType !== Node.ELEMENT_NODE) return;
  const fw = frag.ownerDocument.createTreeWalker(frag, NodeFilter.SHOW_ELEMENT);
  const lw = (root.ownerDocument ?? frag.ownerDocument).createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let startChild: Node | null = selection.startContainer === root
    ? root.childNodes[selection.startOffset] ?? null
    : selection.startContainer;
  while (startChild && startChild.parentNode !== root) startChild = startChild.parentNode;
  if (startChild) lw.currentNode = startChild;
  let live: Element | null = startChild?.nodeType === Node.ELEMENT_NODE ? startChild as Element : lw.nextNode() as Element | null;
  for (let clone = fw.nextNode() as Element | null; clone; clone = fw.nextNode() as Element | null) {
    while (live && !selection.intersectsNode(live)) live = lw.nextNode() as Element | null;
    if (!live || live.tagName !== clone.tagName) break;
    if (hasCvCandidate(clone)) cvOverride.set(clone, supportsContentVisibility(live));
    live = lw.nextNode() as Element | null;
  }
}
const hasHiddenAncestor = (n: Node | null, stop: Element | null): boolean => {
  for (let el = n?.nodeType === Node.ELEMENT_NODE ? n as Element : n?.parentElement ?? null; el && el !== stop; el = el.parentElement) {
    if (isHiddenElement(el)) return true;
  }
  return false;
};
// CSS `visibility` inherits down the tree, and a descendant can reset `visibility: visible`.
const visibilityOf = (el: Element): boolean | null => {
  const v = (el as HTMLElement).style?.visibility;
  return v === "hidden" || v === "collapse" ? true : v === "visible" || v === "initial" ? false : null;
};
const visibilityHidden = (el: Element, inherited: boolean): boolean => visibilityOf(el) ?? inherited;
const hasInvisibleAncestor = (n: Node | null, stop: Element | null): boolean => {
  for (let el = n?.nodeType === Node.ELEMENT_NODE ? n as Element : n?.parentElement ?? null; el && el !== stop; el = el.parentElement) {
    const vis = visibilityOf(el);
    if (vis !== null) return vis;
  }
  return false;
};
// A cell's HTML span count from DOM properties: `rowSpan === 0` spans the rest of its row group,
// `rowSpan` caps at HTML's 65534, and `colSpan` caps at HTML's 1000.
function spanOf(cell: Element, prop: "colSpan" | "rowSpan"): number {
  const n = (cell as HTMLTableCellElement)[prop];
  if (prop === "rowSpan") return n === 0 ? Infinity : Number.isFinite(n) && n >= 1 ? Math.min(n, 65534) : 1;
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 1000) : 1;
}
// A carried vertical span covering grid columns [start, end) for `left` subsequent rows.
type CarriedSpan = { start: number; end: number; left: number };
// Initial grid context for a selection fragment that begins mid-table (below carried rowSpans or mid-row).
type TableStartSeed = { section: string; carried: CarriedSpan[]; unselectedBefore: Element[] };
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
// `unselectedBefore` advances past cells on the original row omitted from a cloned selection fragment.
type RowSource = ParentNode | ((visit: (cell: Element) => boolean) => void);
function advanceRow(
  row: RowSource,
  carried: CarriedSpan[],
  onCell: (cell: Element, col: number) => boolean | void,
  unselectedBefore?: Element[] | null,
): void {
  let col = 0, ci = 0;
  let added: CarriedSpan[] | null = null;
  const place = (c: Element, emit: boolean): boolean => {
    if (isBoxHidden(c)) return false;
    while (ci < carried.length && carried[ci]!.start <= col) {
      if (carried[ci]!.end > col) col = carried[ci]!.end;
      ci++;
    }
    if (emit && onCell(c, col) === true) return true;
    const cs = spanOf(c, "colSpan"), rs = spanOf(c, "rowSpan");
    if (rs > 1) {
      const left = rs - 1;
      const last = added?.[added.length - 1];
      if (last && last.end === col && last.left === left) last.end = col + cs;
      else (added ??= []).push({ start: col, end: col + cs, left });
    }
    col += cs;
    return false;
  };
  if (unselectedBefore) {
    for (const c of unselectedBefore) place(c, false);
  }
  if (typeof row === "function") {
    let stopped = false;
    row((c) => (stopped = place(c, true)));
    if (stopped) return;
  } else {
    for (let c = row.firstElementChild; c; c = c.nextElementSibling) {
      if (isCell(c) && place(c, true)) return;
    }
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
    if (isHiddenElement(row)) continue;
    advanceRow(row, carried, (c, col) => {
      if (c !== cell) return;
      found = col;
      return true;
    });
    if (found >= 0 || row === tr) break;
  }
  return found >= 0 ? found : cell.cellIndex;
}
// First element at or after `(sc, so)` within `parent`, handling both element offsets and direct text-node boundaries.
function nextElementAt(parent: Node, sc: Node, so: number, match?: (el: Element) => boolean): Element | null {
  for (let n: Node | null = sc === parent ? parent.childNodes[so] ?? null : sc.nextSibling; n; n = n.nextSibling) {
    if (n.nodeType !== Node.ELEMENT_NODE) continue;
    if (!match || match(n as Element)) return n as Element;
  }
  return null;
}
// Grid context for the first row of `selection` when it begins inside a table row or row group, so
// `cloneContents()` preserves carried rowSpans from earlier rows and mid-row starting columns.
function tableStartSeed(editor: Element, selection: Range): TableStartSeed | null {
  const sc = selection.startContainer, so = selection.startOffset;
  const startEl = sc.nodeType === Node.ELEMENT_NODE ? sc as Element : sc.parentElement;
  let table: HTMLTableElement | null = startEl?.closest("table") ?? null;
  if (!table || !editor.contains(table)) return null;
  const cac = selection.commonAncestorContainer;
  // If the selection crosses out of a nested table, seed the enclosing table that owns the fragment's rows.
  while (!table.contains(cac)) {
    const outer: HTMLTableElement | null = table.parentElement?.closest("table") ?? null;
    if (!outer || !editor.contains(outer)) break;
    const outerCell: Element | null = table.parentElement?.closest("td, th") ?? null;
    if (outerCell && outerCell.closest("table") === outer && outerCell.contains(cac)) break;
    table = outer;
  }
  let startTr: Element | null = null, startCell: Element | null = null, prev: Element | null = null;
  for (let n: Element | null = startEl; n && n !== table; prev = n, n = n.parentElement) {
    if (n.tagName === "TR") { startTr = n; startCell = isCell(prev) ? prev : null; }
  }
  // A selection wholly inside one cell of `table` clones only that cell's contents, never `table`'s rows.
  if (startCell?.contains(cac)) return null;
  if (startTr && startEl === startTr) {
    startCell = nextElementAt(startTr, sc, so, isCell);
  } else if (!startTr && (startEl === table || ROW_GROUP.test(startEl!.tagName))) {
    const first = nextElementAt(startEl!, sc, so);
    if (first?.tagName === "TR") {
      startTr = first;
      for (let c = startTr.firstElementChild; c; c = c.nextElementSibling) {
        if (isCell(c) && !isBoxHidden(c)) { startCell = c; break; }
      }
    }
  }
  const group = startTr?.parentElement;
  if (!startTr || !group || hasHiddenAncestor(group, editor)) return null;
  const carried: CarriedSpan[] = [];
  for (let row = group.firstElementChild; row && row !== startTr; row = row.nextElementSibling) {
    if (row.tagName !== "TR") { carried.length = 0; continue; }
    if (isHiddenElement(row)) continue;
    advanceRow(row, carried, () => {});
  }
  const unselectedBefore: Element[] = [];
  if (!isHiddenElement(startTr)) {
    for (let c = startTr.firstElementChild; c && c !== startCell; c = c.nextElementSibling) {
      if (isCell(c) && !isBoxHidden(c)) unselectedBefore.push(c);
    }
  }
  if (!carried.length && !unselectedBefore.length) return null;
  return { section: ROW_GROUP.test(group.tagName) ? group.tagName : "TR", carried, unselectedBefore };
}
// Counts cell-bearing rows and cells in a table or cloned partial table fragment (both capped at 2).
function tableGridCounts(root: Node): { rows: number; cells: number } {
  let rows = 0, cells = 0, bareRow = false;
  const scan = (n: Node) => {
    for (let c = n.firstChild; c && (rows < 2 || cells < 2); c = c.nextSibling) {
      if (c.nodeType !== Node.ELEMENT_NODE) continue;
      const el = c as Element, tag = el.tagName;
      if (isBoxHidden(el)) continue;
      if (isCell(el)) {
        cells++;
        if (!bareRow) { bareRow = true; rows++; }
      } else if (tag === "TR") {
        let hasCell = false;
        for (let td = el.firstElementChild; td; td = td.nextElementSibling) {
          if (isCell(td) && !isBoxHidden(td)) { cells++; hasCell = true; if (cells >= 2) break; }
        }
        if (hasCell) rows++;
      } else if (ROW_GROUP.test(tag)) {
        scan(el);
      }
    }
  };
  scan(root);
  return { rows, cells };
}
// A cell's text on one TSV line: breaks collapse to spaces while collecting so long <br> runs don't eat budget.
const cellText = (cell: Element, maxLength = Infinity, trimLeading = false, invisible = false) =>
  textOf(cell, { maxLength, cellBreaks: true, trimLeading, invisible });

/**
 * The text `node` shows, as plain lines: a `<br>` and the start/end of a line or block break the
 * line, and the editor's zero-width spaces are dropped. A table reads as TSV, a row a line and its
 * cells a tab apart, each cell's own breaks and tabs turned to spaces; a cell alone keeps its lines.
 * Pass `maxLength` to stop traversing once `maxLength` cleaned characters are accumulated.
 */
export function textOf(
  node: Node,
  {
    skipLists = false,
    maxLength = Infinity,
    trimLeading = false,
    cellBreaks = false,
    collapseWhitespace = false,
    tableSeed = null,
    invisible = false,
  }: {
    skipLists?: boolean;
    maxLength?: number;
    trimLeading?: boolean;
    cellBreaks?: boolean;
    collapseWhitespace?: boolean;
    tableSeed?: TableStartSeed | null;
    invisible?: boolean;
  } = {},
): string {
  // Track the trailing newline separately: calling `endsWith` on `out` flattens V8's ConsString on
  // every row/item and turns large tables into O(n^2) copies.
  let out = "", endsNl = false, truncated = false;
  let pendingSpace = false, pendingNonNl = false;
  let seed: TableStartSeed | null = tableSeed;
  const stripUnseen = trimLeading || collapseWhitespace || maxLength < Infinity;
  const append = (s: string) => {
    if (!s || truncated) return;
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
  const push = (raw: string) => {
    if (truncated) return;
    let s = raw.includes("\u200B") ? raw.replace(/\u200B/g, "") : raw;
    // Preserve whitespace control separators before `seen()` strips control characters.
    if (collapseWhitespace) s = s.replace(/[\r\f\v]+/g, " ");
    else if (cellBreaks && s.includes("\r")) s = s.replace(/\r/g, "\t");
    if (stripUnseen) s = seen(s);
    if (!s) return;
    if (collapseWhitespace) {
      let i = 0;
      while (i < s.length && !truncated) {
        while (i < s.length && /\s/.test(s.charAt(i))) {
          if (out) pendingSpace = true;
          i++;
        }
        const start = i;
        while (i < s.length && !/\s/.test(s.charAt(i))) i++;
        if (i > start) {
          if (pendingSpace) { append(" "); pendingSpace = false; }
          append(s.slice(start, i));
        }
      }
      return;
    }
    if (cellBreaks) {
      let i = 0;
      while (i < s.length && !truncated) {
        let sawBreak = false;
        while (i < s.length) {
          const ch = s.charCodeAt(i);
          if (ch === 10) { sawBreak = true; i++; }
          else if (ch === 9) { sawBreak = true; pendingNonNl = true; i++; }
          else break;
        }
        if (sawBreak) pendingSpace = true;
        const start = i;
        while (i < s.length) {
          const ch = s.charCodeAt(i);
          if (ch === 9 || ch === 10) break;
          i++;
        }
        if (i > start) {
          let seg = s.slice(start, i);
          if (trimLeading && !out) {
            let j = 0;
            while (j < seg.length && LEAD_SPACE.test(seg.charAt(j))) j++;
            seg = seg.slice(j);
            if (!seg) continue;
            pendingSpace = pendingNonNl = false;
          } else if (pendingSpace) {
            append(" ");
            pendingSpace = pendingNonNl = false;
          }
          append(seg);
        }
      }
      return;
    }
    if (trimLeading && !out) {
      let i = 0;
      while (i < s.length && LEAD_SPACE.test(s.charAt(i))) i++;
      s = s.slice(i);
      if (!s) return;
    }
    append(s);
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
  const breakLine = () => {
    if (cellBreaks || collapseWhitespace) { if (out) pendingSpace = true; }
    else if (out && !endsNl) push("\n");
  };
  const walkRow = (el: RowSource, rowCarried: CarriedSpan[], unselectedBefore: Element[] | null, multiRow: boolean, rowHidden: boolean) => {
    let any = false, lastCol = 0;
    advanceRow(el, rowCarried, (cell, col) => {
      if (!any) {
        breakLine();
        any = true;
        if (!multiRow && unselectedBefore?.length) lastCol = col;
      }
      if (truncated) return true;
      if (col > lastCol) pushTabs(col - lastCol);
      if (truncated) return true;
      push(cellText(cell, maxLength - out.length + 1, trimLeading && !out, rowHidden));
      lastCol = col;
      return truncated;
    }, unselectedBefore);
    if (any && !truncated) { if (cellBreaks || collapseWhitespace) breakLine(); else append("\n"); }
  };
  // `inTable`: n's parent is table structure, whose whitespace is indentation.
  const walk = (n: Node, inTable: boolean, carried?: CarriedSpan[], multiRow = false, hidden = false) => {
    if (truncated) return;
    if (n.nodeType === Node.TEXT_NODE) {
      if (hidden) return;
      const data = (n as Text).data;
      if (data.trim() || !inTable) push(data);
      return;
    }
    if (n.nodeType !== Node.ELEMENT_NODE && n.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    const el = n as Element, tag = el.tagName ?? "";
    if (n.nodeType === Node.ELEMENT_NODE && isHiddenElement(el)) return;
    const nextHidden = n.nodeType === Node.ELEMENT_NODE ? visibilityHidden(el, hidden) : hidden;
    if (skipLists && n !== node && isList(el)) return;
    if (tag === "BR") { if (!nextHidden) push("\n"); return; }
    if (tag === "TR") {
      walkRow(el, carried ?? [], null, multiRow, nextHidden);
      return;
    }
    const isLine = LINE.test(tag);
    if (isLine) breakLine();
    if (truncated) return;
    const tableFragment = isTableFragment(n);
    const childrenInTable = TABLE_STRUCT.test(tag) || tableFragment;
    if (tag === "TABLE" || tableFragment) {
      let tableMulti = false;
      if (seed) {
        const counts = tableGridCounts(n);
        if (counts.cells < 2) seed = null;
        else tableMulti = !!seed.unselectedBefore.length && counts.rows > 1;
      }
      // Visual table order: caption, thead, tbody/tr, tfoot — matching HTMLTableElement.rows.
      const head: Node[] = [], body: Node[] = [], foot: Node[] = [];
      let hasSections = false;
      for (const child of n.childNodes) {
        const ctag = (child as Element).tagName;
        if (ctag === "COLGROUP" || ctag === "COL") continue;
        if (ctag === "CAPTION") { walk(child, true, undefined, false, nextHidden); if (truncated) return; }
        else if (ctag === "THEAD") { hasSections = true; head.push(child); }
        else if (ctag === "TFOOT") { hasSections = true; foot.push(child); }
        else {
          if (ctag === "TBODY") hasSections = true;
          body.push(child);
        }
      }
      for (const child of head) { walk(child, true, undefined, tableMulti, nextHidden); if (truncated) return; }
      let directCarried: CarriedSpan[] = [];
      for (let i = 0; i < body.length; i++) {
        const child = body[i]!;
        const ctag = (child as Element).tagName;
        if (ctag === "TR" || isCell(child as Element)) {
          if (ctag === "TR" && isHiddenElement(child as Element)) continue;
          let directSkip: Element[] | null = null;
          if (seed && (seed.section === "TR" || !hasSections)) {
            directCarried = seed.carried;
            directSkip = seed.unselectedBefore.length ? seed.unselectedBefore : null;
            seed = null;
          }
          const row: RowSource = ctag === "TR"
            ? child as Element
            : (visit) => {
                for (; i < body.length; i++) {
                  const cur = body[i]!;
                  if (cur.nodeType === Node.ELEMENT_NODE) {
                    if (!isCell(cur as Element)) { i--; break; }
                    if (visit(cur as Element)) break;
                  } else if (cur.nodeType === Node.TEXT_NODE) {
                    const data = stripUnseen ? seen((cur as Text).data) : (cur as Text).data;
                    if (hasVisibleText(data, true)) { i--; break; }
                  }
                }
              };
          walkRow(row, directCarried, directSkip, tableMulti, ctag === "TR" ? visibilityHidden(child as Element, nextHidden) : nextHidden);
        } else {
          if (child.nodeType === Node.ELEMENT_NODE) directCarried = [];
          walk(child, true, undefined, tableMulti, nextHidden);
        }
        if (truncated) return;
      }
      for (const child of foot) { walk(child, true, undefined, tableMulti, nextHidden); if (truncated) return; }
    } else if (ROW_GROUP.test(tag)) {
      const useSeed = seed?.section === tag ? seed : null;
      if (useSeed) seed = null;
      const groupCarried: CarriedSpan[] = useSeed ? useSeed.carried : [];
      let rowSkip = useSeed?.unselectedBefore.length ? useSeed.unselectedBefore : null;
      for (const child of n.childNodes) {
        if ((child as Element).tagName === "TR") {
          if (isHiddenElement(child as Element)) continue;
          walkRow(child as Element, groupCarried, rowSkip, multiRow, visibilityHidden(child as Element, nextHidden));
          rowSkip = null;
        } else {
          walk(child, true, groupCarried, multiRow, nextHidden);
        }
        if (truncated) return;
      }
    } else {
      for (const child of n.childNodes) { walk(child, childrenInTable, undefined, false, nextHidden); if (truncated) return; }
    }
    if (isLine && !truncated) breakLine();
  };
  walk(node, false, undefined, false, invisible);
  if (truncated) return out;
  if (cellBreaks) {
    if (pendingNonNl && !(trimLeading && !out)) append(" ");
    return out;
  }
  if (collapseWhitespace) return out;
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
    case "P": return block.querySelector("img") && !textOf(block, { maxLength: 2, collapseWhitespace: true }) ? "Image" : "Paragraph";
    default: return "Block";
  }
}

// The text of the blocks `from` through `to`, a line apart, read no further than a context can hold.
function runText(from: Element, to: Element): { text: string; count: number } {
  let text = "", count = 0;
  for (let n: Element | null = from; n; n = n.nextElementSibling) {
    count++;
    const room = FOCUS_TEXT_LIMIT - text.length;
    if (room > 0) text += (text ? "\n" : "") + textOf(n, { maxLength: room, trimLeading: !text });
    if (n === to) break;
  }
  return { text, count };
}

/**
 * `target` as a focus spot. `selected` is the text the user selected there, which is then what the
 * context holds and the label quotes; with none, the context is what the spot holds.
 */
export function describeTarget({ block, end, cell, item, image }: Target, selected?: string): FocusSpot | null {
  const anchor = anchorOf(block);
  if (!anchor) return null;
  const heading = isHeading(block) ? "" : headingBefore(block);
  const hasSel = selected !== undefined;
  const spot = (a: string, label: string, fallback: () => string): FocusSpot =>
    hasSel ? (selected ? { anchor: a, label, context: selected } : { anchor: a, label }) : { anchor: a, label, context: fallback() };
  if (end && end !== block) {
    const run = runText(block, end);
    return spot(anchorOf(block, end)!, joinLabel(heading, quote(selected ?? "") || `${run.count} blocks`), () => run.text);
  }
  if (cell) {
    const row = (cell.parentElement as HTMLTableRowElement).rowIndex, col = cell.cellIndex;
    const gridCol = cellColumn(cell);
    return spot(
      anchorOf(block, undefined, `#r${row}c${col}`)!,
      joinLabel(heading, `Table › row ${row + 1}, column ${gridCol + 1}`),
      () => hasHiddenAncestor(cell, block.parentElement)
        ? ""
        : textOf(cell, { maxLength: FOCUS_TEXT_LIMIT, trimLeading: true, invisible: hasInvisibleAncestor(cell.parentElement, block.parentElement) }),
    );
  }
  if (item) {
    const path = itemPath(block, item) ?? [];
    const text = hasSel
      ? selected
      : hasHiddenAncestor(item, block.parentElement)
        ? ""
        : textOf(item, { skipLists: true, maxLength: FOCUS_TEXT_LIMIT, trimLeading: true, invisible: hasInvisibleAncestor(item.parentElement, block.parentElement) });
    // A list nested in a to-do list is one too, as the editor shows it.
    const todo = !!item.closest("ul.checklist");
    const mark = todo ? (item.getAttribute("data-checked") === "true" ? "[x] " : "[ ] ") : "";
    return spot(
      anchorOf(block, undefined, path.length ? `#item${path.join("-")}` : "")!,
      joinLabel(heading, quote(text) || `${todo ? "To-do" : "List item"} ${path.map((n) => n + 1).join(".")}`.trim()),
      () => mark + text,
    );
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
  const text = hasSel ? selected : textOf(block, { maxLength: FOCUS_TEXT_LIMIT, trimLeading: true });
  if (isHeading(block)) return spot(anchor, fitLabel(headingLabel(block)) || "Heading", () => text);
  return spot(anchor, joinLabel(heading, quote(text) || kindLabel(block)), () => text);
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

const hasVisibleText = (text: string, inTable: boolean, countZwsp = false) =>
  inTable ? /[^\s\u200B]/.test(text) : countZwsp ? text.length > 0 : /[^\u200B]/.test(text);
function hasVisibleContent(node: Node, inTable = false, countZwsp = false, hidden: boolean | "ignore" = false): boolean {
  if (node.nodeType === Node.TEXT_NODE) return hidden !== true && hasVisibleText(node.nodeValue ?? "", inTable, countZwsp);
  if (node.nodeType !== Node.ELEMENT_NODE) return false;
  const el = node as Element, tag = el.tagName;
  if (tag === "COLGROUP" || tag === "COL" || isHiddenElement(el)) return false;
  const nextHidden = hidden === "ignore" ? "ignore" : visibilityHidden(el, hidden);
  if (tag === "IMG" || tag === "BR" || tag === "HR") return nextHidden !== true;
  const childInTable = TABLE_STRUCT.test(tag);
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (hasVisibleContent(c, childInTable, countZwsp, nextHidden)) return true;
  }
  return false;
}
// True when `(container, offset)` sits at the very start of `el` (nothing visible before it inside `el`).
function atStartOf(el: Element, container: Node, offset: number): boolean {
  if (!hasHiddenAncestor(container, el)) {
    const hidden = hasInvisibleAncestor(container, null);
    if (container.nodeType === Node.TEXT_NODE) {
      const inTable = TABLE_STRUCT.test(container.parentElement?.tagName ?? "");
      if (!hidden && hasVisibleText((container.nodeValue ?? "").slice(0, offset), inTable)) return false;
    } else {
      const inTable = TABLE_STRUCT.test((container as Element).tagName ?? "");
      for (let i = 0; i < offset; i++) {
        const child = container.childNodes[i];
        if (child && hasVisibleContent(child, inTable, false, hidden)) return false;
      }
    }
  }
  for (let cur: Node | null = container; cur && cur !== el; cur = cur.parentNode) {
    const parent = cur.parentNode as Element | null;
    if (parent && hasHiddenAncestor(parent, el)) continue;
    const inTable = TABLE_STRUCT.test(parent?.tagName ?? "");
    const hidden = hasInvisibleAncestor(parent, null);
    for (let prev = cur.previousSibling; prev; prev = prev.previousSibling) {
      if (hasVisibleContent(prev, inTable, false, hidden)) return false;
    }
  }
  return true;
}
// True when `(container, offset)` sits at the very end of `el` (nothing visible after it inside `el`).
function atEndOf(el: Element, container: Node, offset: number): boolean {
  if (!hasHiddenAncestor(container, el)) {
    const hidden = hasInvisibleAncestor(container, null);
    if (container.nodeType === Node.TEXT_NODE) {
      const inTable = TABLE_STRUCT.test(container.parentElement?.tagName ?? "");
      if (!hidden && hasVisibleText((container.nodeValue ?? "").slice(offset), inTable)) return false;
    } else {
      const inTable = TABLE_STRUCT.test((container as Element).tagName ?? "");
      for (let i = offset; i < container.childNodes.length; i++) {
        const child = container.childNodes[i];
        if (child && hasVisibleContent(child, inTable, false, hidden)) return false;
      }
    }
  }
  for (let cur: Node | null = container; cur && cur !== el; cur = cur.parentNode) {
    const parent = cur.parentNode as Element | null;
    if (parent && hasHiddenAncestor(parent, el)) continue;
    const inTable = TABLE_STRUCT.test(parent?.tagName ?? "");
    const hidden = hasInvisibleAncestor(parent, null);
    for (let next = cur.nextSibling; next; next = next.nextSibling) {
      if (hasVisibleContent(next, inTable, false, hidden)) return false;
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
  if (hasHiddenAncestor(el, null)) return false;
  const parentHidden = hasInvisibleAncestor(el.parentElement, null);
  if (visibilityHidden(el, parentHidden) && !hasVisibleContent(el, false, false, parentHidden)) return false;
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
    if (match(cur) && hasSelectedContent(range, cur)) return cur as HTMLElement;
  }
  return null;
}
// True when any visible node lies strictly between `(sc, so)` and `target` inside `root` (no DOM cloning).
function hasVisibleBefore(root: Element, sc: Node, so: number, target: Element): boolean {
  if (target.contains(sc)) return false;
  for (let cur: Node | null = target; cur && cur !== root; cur = cur.parentNode) {
    const parent = cur.parentNode as Element | null;
    if (parent && hasHiddenAncestor(parent, root)) { if (parent.contains(sc)) return false; continue; }
    const inTable = TABLE_STRUCT.test(parent?.tagName ?? "");
    const hidden = hasInvisibleAncestor(parent, null);
    if (parent === sc) {
      const stop = so > 0 ? sc.childNodes[so - 1] ?? null : null;
      for (let prev = cur.previousSibling; prev && prev !== stop; prev = prev.previousSibling) {
        if (hasVisibleContent(prev, inTable, false, hidden)) return true;
      }
      return false;
    }
    for (let prev = cur.previousSibling; prev; prev = prev.previousSibling) {
      if (prev === sc) {
        if (sc.nodeType === Node.TEXT_NODE) return !hidden && hasVisibleText((sc.nodeValue ?? "").slice(so), inTable);
        return sc.nodeType === Node.ELEMENT_NODE && !isHiddenElement(sc as Element) && !atEndOf(sc as Element, sc, so);
      }
      if (prev.contains(sc)) return !isHiddenElement(prev as Element) && !atEndOf(prev as Element, sc, so);
      if (hasVisibleContent(prev, inTable, false, hidden)) return true;
    }
  }
  return false;
}
// True when any visible node lies strictly between `target` and `(ec, eo)` inside `root` (no DOM cloning).
function hasVisibleAfter(root: Element, ec: Node, eo: number, target: Element): boolean {
  if (target.contains(ec)) return false;
  for (let cur: Node | null = target; cur && cur !== root; cur = cur.parentNode) {
    const parent = cur.parentNode as Element | null;
    if (parent && hasHiddenAncestor(parent, root)) { if (parent.contains(ec)) return false; continue; }
    const inTable = TABLE_STRUCT.test(parent?.tagName ?? "");
    const hidden = hasInvisibleAncestor(parent, null);
    if (parent === ec) {
      const stop = ec.childNodes[eo] ?? null;
      for (let next = cur.nextSibling; next && next !== stop; next = next.nextSibling) {
        if (hasVisibleContent(next, inTable, false, hidden)) return true;
      }
      return false;
    }
    for (let next = cur.nextSibling; next; next = next.nextSibling) {
      if (next === ec) {
        if (ec.nodeType === Node.TEXT_NODE) return !hidden && hasVisibleText((ec.nodeValue ?? "").slice(0, eo), inTable);
        return ec.nodeType === Node.ELEMENT_NODE && !isHiddenElement(ec as Element) && !atStartOf(ec as Element, ec, eo);
      }
      if (next.contains(ec)) return !isHiddenElement(next as Element) && !atStartOf(next as Element, ec, eo);
      if (hasVisibleContent(next, inTable, false, hidden)) return true;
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
  // Trim untouched and hidden trailing/leading blocks (never inverting start past end).
  if (end !== start && range.endContainer !== editor && atStartOf(end, range.endContainer, range.endOffset)) {
    excludeEnd = end;
    end = end.previousElementSibling as HTMLElement;
  }
  while (end !== start && isBoxHidden(end)) {
    if (!excludeEnd || isBoxHidden(excludeEnd)) excludeEnd = end;
    end = end.previousElementSibling as HTMLElement;
  }
  if (start !== end && range.startContainer !== editor && atEndOf(start, range.startContainer, range.startOffset)) {
    excludeStart = start;
    start = start.nextElementSibling as HTMLElement;
  }
  while (start !== end && isBoxHidden(start)) {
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
  const isOwnCell = (el: Element) => isCell(el) && el.closest("table") === start;
  const isOwnItem = (el: Element) => isListItem(el) && !!itemPath(start, el);
  return resolveUnit("cell", isOwnCell) ?? resolveUnit("item", isOwnItem) ?? { target: from ?? to ?? { block: start }, excludeStart, excludeEnd };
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
  // Clip untouched leading/trailing nested table or cell edges (outer edges are clipped by resolveRange).
  for (const side of ["start", "end"] as const) {
    for (;;) {
      if (selection.collapsed) break;
      const container = side === "start" ? selection.startContainer : selection.endContainer;
      const offset = side === "start" ? selection.startOffset : selection.endOffset;
      const other = side === "start" ? selection.endContainer : selection.startContainer;
      const el = container.nodeType === Node.ELEMENT_NODE ? container as Element : container.parentElement;
      const innerTable = el?.closest("table");
      if (!innerTable || innerTable === resolved.target.block || !editor.contains(innerTable)) break;
      const atEdge = side === "start" ? atEndOf : atStartOf;
      const cell = el?.closest("td, th");
      const clip = !innerTable.contains(other) && atEdge(innerTable, container, offset)
        ? innerTable
        : cell && cell.closest("table") === innerTable && !cell.contains(other) && atEdge(cell, container, offset)
          ? cell
          : null;
      if (!clip) break;
      if (selection === range) selection = range.cloneRange();
      if (side === "start") selection.setStartAfter(clip);
      else selection.setEndBefore(clip);
    }
  }
  if (hasHiddenAncestor(selection.commonAncestorContainer, editor)) return describeTarget(resolved.target, "");
  const initialHidden = hasInvisibleAncestor(selection.commonAncestorContainer, editor);
  const frag = selection.cloneContents();
  syncLiveCv(selection, frag);
  const selected = textOf(frag, {
    maxLength: FOCUS_TEXT_LIMIT,
    trimLeading: true,
    tableSeed: tableStartSeed(editor, selection),
    invisible: initialHidden,
  });
  if (selected) return describeTarget(resolved.target, selected);
  // Keep a whitespace/break/media/invisible-only, hidden-target, or visible block/item-separator
  // non-collapsed selection from falling back to full text, while ignoring empty inline/table boundaries.
  const inTable = isTableFragment(frag);
  const targetNode = resolved.target.cell ?? resolved.target.item ?? resolved.target.block;
  const sepEnd = resolved.excludeEnd;
  const hasSelection = initialHidden
    || hasHiddenAncestor(targetNode, editor)
    || (!!sepEnd && (sepEnd.parentNode === editor || sepEnd.tagName === "LI") && !hasHiddenAncestor(sepEnd, editor))
    || Array.from(frag.childNodes).some((c) => hasVisibleContent(c, inTable, true, "ignore"));
  return describeTarget(resolved.target, hasSelection ? "" : undefined);
}

/** A selected image as a focus spot (see describeTarget). */
export function describeImage(editor: Element, image: HTMLElement): FocusSpot | null {
  const block = topBlock(editor, image);
  return block && describeTarget({ block, image });
}

// Plain text of a list item and any items nested under it, each on its own line, stopping once
// `budget` characters are accumulated.
function itemTreeText(item: Element, budget: number, stop: Element | null = null): string {
  let out = "";
  const visit = (li: Element, depth = 0) => {
    if (!hasHiddenAncestor(li, stop)) {
      const parentHidden = hasInvisibleAncestor(li.parentElement, stop);
      const todo = !!li.closest("ul.checklist");
      const mark = todo ? (li.getAttribute("data-checked") === "true" ? "[x] " : "[ ] ") : "";
      const body = textOf(li, { skipLists: true, maxLength: Math.max(1, budget - out.length + 2), trimLeading: true, invisible: parentHidden });
      const line = body || !visibilityHidden(li, parentHidden) ? mark + body : "";
      if (line) {
        const indent = depth ? "  ".repeat(depth) : "";
        const text = indent ? indent + line.slice(0, Math.max(0, budget - out.length + 1)).replaceAll("\n", `\n${indent}`) : line;
        out = out ? `${out}\n${text}` : text;
      }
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
      ? itemTreeText(u, MAX_FOCUS_CONTEXT_LENGTH - out.length, editor)
      : textOf(u, { maxLength: Math.max(1, FOCUS_TEXT_LIMIT - out.length), trimLeading: !out });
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

const ZERO_LEN_RE = /^0+(?:\.0+)?(?:[a-z%]+)?$/;
const INSET_PROPS = new Set([
  "top", "bottom", "inset",
  "inset-block", "inset-block-start", "inset-block-end",
  "inset-inline", "inset-inline-start", "inset-inline-end",
]);
const MARGIN_PROPS = new Set([
  "margin", "margin-top", "margin-bottom",
  "margin-block", "margin-block-start", "margin-block-end",
  "margin-inline", "margin-inline-start", "margin-inline-end",
]);
const ALWAYS_REORDER_PROPS = new Set(["all", "grid-row", "grid-row-start", "grid-row-end", "grid-area", "offset", "offset-path"]);
const NON_NONE_REORDER_PROPS = new Set(["float", "transform", "translate", "rotate", "scale"]);
const BROAD_NON_LOCAL_RE = /~|:(?:has|nth-|first-|last-|only-|empty)\b/i;
const isReorderedDisplay = (v: string) =>
  v === "contents" || v.startsWith("inline") || v === "table-header-group" || v === "table-footer-group" || v === "table-cell";
const hasComputedRelativeInset = (st: CSSStyleDeclaration | undefined): boolean => {
  if (!st) return false;
  for (const p of INSET_PROPS) {
    const v = st.getPropertyValue(p).trim().toLowerCase();
    if (v && v !== "auto" && !ZERO_LEN_RE.test(v)) return true;
  }
  return false;
};
const hasReorderDecl = (
  st: CSSStyleDeclaration | undefined,
  isDirectChild: boolean,
  insetActive?: (inlinePos: string) => boolean,
): boolean => {
  if (!st || !st.length) return false;
  let sawInset = false;
  for (let i = 0; i < st.length; i++) {
    const prop = st[i];
    if (ALWAYS_REORDER_PROPS.has(prop)) return true;
    if (prop === "position") {
      const v = st.getPropertyValue(prop).trim().toLowerCase();
      if (v !== "static" && v !== "relative") return true;
      continue;
    }
    if (INSET_PROPS.has(prop)) {
      const v = st.getPropertyValue(prop).trim().toLowerCase();
      if (!v || (v !== "auto" && !ZERO_LEN_RE.test(v))) sawInset = true;
      continue;
    }
    if (NON_NONE_REORDER_PROPS.has(prop)) {
      if (st.getPropertyValue(prop).trim().toLowerCase() !== "none") return true;
      continue;
    }
    if (prop === "display") {
      const v = st.getPropertyValue(prop).trim().toLowerCase();
      if (!v || (isDirectChild ? isReorderedDisplay(v) : v === "contents")) return true;
      continue;
    }
    if (prop === "order") { if (st.getPropertyValue(prop).trim() !== "0") return true; continue; }
    if (MARGIN_PROPS.has(prop)) {
      const v = st.getPropertyValue(prop);
      if (!v || v.includes("-") || v.includes("(")) return true;
    }
  }
  if (!sawInset) return false;
  if (insetActive) return insetActive(st.getPropertyValue("position").trim().toLowerCase());
  return true;
};
const hasElementReorderStyle = (el: Element, isDirectChild: boolean, hasImportantPos = false): boolean =>
  hasReorderDecl((el as HTMLElement).style, isDirectChild, (inlinePos) => inlinePos !== "static" || hasImportantPos);
const splitSelectorList = (raw: string): string[] => {
  const out: string[] = [];
  let start = 0, depth = 0, quote = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") { i++; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    else if (ch === "," && depth === 0) { out.push(raw.slice(start, i).trim()); start = i + 1; }
  }
  out.push(raw.slice(start).trim());
  return out;
};
type SiblingScope = "none" | "adjacent" | "broad";
const analyzeSelector = (sel: string, attrs: Set<string>): SiblingScope => {
  let quote = "", stripped = "", bracketDepth = 0;
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (ch === "\\") { i++; continue; }
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "[") {
      if (bracketDepth++ === 0) {
        const m = /^\s*([a-zA-Z_][\w-]*)/.exec(sel.slice(i + 1));
        if (m) attrs.add(m[1].toLowerCase());
      }
      continue;
    }
    if (ch === "]" && bracketDepth > 0) { bracketDepth--; continue; }
    if (bracketDepth === 0) stripped += ch;
  }
  if (BROAD_NON_LOCAL_RE.test(stripped)) return "broad";
  const pluses = stripped.match(/\+/g)?.length ?? 0;
  if (pluses > 1) return "broad";
  return pluses === 1 ? "adjacent" : "none";
};
const scanReorderRules = (
  doc: Document | null,
): { rawAny: string[]; rawDirect: string[]; hasImportantPos: boolean; key: string } => {
  const rawAny: string[] = [], rawDirect: string[] = [];
  let hasImportantPos = false;
  if (!doc?.styleSheets?.length) return { rawAny, rawDirect, hasImportantPos, key: "" };
  const visit = (rules: CSSRuleList) => {
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if ("selectorText" in rule && "style" in rule) {
        const sr = rule as CSSStyleRule;
        if (sr.selectorText) {
          if (hasReorderDecl(sr.style, false)) rawAny.push(sr.selectorText);
          else if (hasReorderDecl(sr.style, true)) rawDirect.push(sr.selectorText);
          if (!hasImportantPos && sr.style.getPropertyPriority("position")) {
            const pos = sr.style.getPropertyValue("position").trim().toLowerCase();
            if (pos && pos !== "static") hasImportantPos = true;
          }
        }
      }
      if ("cssRules" in rule) {
        try { visit((rule as CSSGroupingRule).cssRules); } catch {}
      }
    }
  };
  for (let i = 0; i < doc.styleSheets.length; i++) {
    const sheet = doc.styleSheets[i];
    if (sheet.disabled) continue;
    try { visit(sheet.cssRules); } catch {}
  }
  return { rawAny, rawDirect, hasImportantPos, key: `${hasImportantPos ? "1" : "0"}\x01${rawAny.join("\0")}\x02${rawDirect.join("\0")}` };
};
const compileReorderSelectors = (
  editor: Element,
  rawAny: string[],
  rawDirect: string[],
): { anySelector: string; directSelector: string; siblingScope: SiblingScope; attrs: string[] } => {
  const any = new Set<string>(), direct = new Set<string>(), attrs = new Set<string>(["style", "class"]);
  let siblingScope: SiblingScope = "none";
  const bumpScope = (s: SiblingScope) => {
    if (s === "broad" || (s === "adjacent" && siblingScope === "none")) siblingScope = s;
  };
  const addValid = (raw: string, bucket: Set<string>, supersedes?: Set<string>) => {
    for (const part of splitSelectorList(raw)) {
      if (!part || any.has(part) || bucket.has(part)) continue;
      try { editor.matches(part); } catch { continue; }
      supersedes?.delete(part);
      bucket.add(part);
      bumpScope(analyzeSelector(part, attrs));
    }
  };
  for (const sel of rawAny) addValid(sel, any, direct);
  for (const sel of rawDirect) addValid(sel, direct);
  return { anySelector: [...any].join(","), directSelector: [...direct].join(","), siblingScope, attrs: [...attrs].sort() };
};
const matchesReorderRules = (el: Element, isDirectChild: boolean, anySel: string, directSel: string): boolean => {
  if (anySel && (el.matches(anySel) || (el.firstElementChild !== null && el.querySelector(anySel) !== null))) return true;
  if (isDirectChild && directSel && el.matches(directSel)) return true;
  return false;
};
const subtreeHasReorder = (el: Element, isDirectChild: boolean, entry: LayoutIndex): boolean => {
  if (hasElementReorderStyle(el, isDirectChild, entry.hasImportantPos)) return true;
  if (matchesReorderRules(el, isDirectChild, entry.anySelector, entry.directSelector)) return true;
  if (!el.firstElementChild) return false;
  for (const child of el.querySelectorAll("[style]")) {
    if (hasElementReorderStyle(child, false, entry.hasImportantPos)) return true;
  }
  return false;
};
const rootChildOf = (editor: Element, node: Node): Element | null => {
  let cur: Element | null = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (cur && cur.parentElement && cur.parentElement !== editor) cur = cur.parentElement;
  return cur && cur.parentElement === editor ? cur : null;
};
const nextElementFrom = (node: Node | null): Element | null => {
  for (let cur = node; cur; cur = cur.nextSibling) {
    if (cur.nodeType === Node.ELEMENT_NODE) return cur as Element;
  }
  return null;
};
interface LayoutIndex {
  observer: MutationObserver | null;
  attrsKey: string;
  dirty: boolean;
  ruleKey: string;
  anySelector: string;
  directSelector: string;
  siblingScope: SiblingScope;
  hasImportantPos: boolean;
  breakpoints: Element[];
  breakpointSet: Set<Element>;
  allReordered: boolean;
}
const layoutCache = new WeakMap<Element, LayoutIndex>();
const rootStatusChanged = (entry: LayoutIndex, root: Element | null): boolean =>
  root !== null && entry.breakpointSet.has(root) !== subtreeHasReorder(root, true, entry);
function mutationsAffectLayout(editor: Element, entry: LayoutIndex, records: MutationRecord[]): boolean {
  for (const rec of records) {
    if (rec.type === "attributes") {
      if (rec.target === editor || entry.siblingScope === "broad") return true;
      const root = rootChildOf(editor, rec.target);
      if (!root) continue;
      if (rootStatusChanged(entry, root)) return true;
      if (entry.siblingScope === "adjacent" && rootStatusChanged(entry, root.nextElementSibling)) return true;
    } else if (rec.type === "childList") {
      if (entry.siblingScope === "broad" || rec.addedNodes.length > 64) return true;
      if (rec.target !== editor) {
        const root = rootChildOf(editor, rec.target);
        if (rootStatusChanged(entry, root)) return true;
      } else {
        if (entry.breakpointSet.size) {
          for (const n of rec.removedNodes) {
            if (n.nodeType === Node.ELEMENT_NODE && entry.breakpointSet.has(n as Element)) return true;
          }
        }
        for (const n of rec.addedNodes) {
          if (n.nodeType === Node.ELEMENT_NODE && subtreeHasReorder(n as Element, true, entry)) return true;
        }
        if (entry.siblingScope === "adjacent" && rootStatusChanged(entry, nextElementFrom(rec.nextSibling))) return true;
      }
    }
  }
  return false;
}
function layoutIndex(editor: Element): LayoutIndex {
  let entry = layoutCache.get(editor);
  const invalidate = (e: LayoutIndex) => { e.dirty = true; e.breakpoints = []; e.breakpointSet.clear(); };
  if (!entry) {
    const created: LayoutIndex = {
      observer: null, attrsKey: "class,style", dirty: true, ruleKey: "", anySelector: "", directSelector: "",
      siblingScope: "none", hasImportantPos: false, breakpoints: [], breakpointSet: new Set(), allReordered: false,
    };
    if (typeof MutationObserver === "function") {
      const obs = new MutationObserver((records) => {
        if (!created.dirty && mutationsAffectLayout(editor, created, records)) invalidate(created);
      });
      obs.observe(editor, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
      created.observer = obs;
    }
    layoutCache.set(editor, created);
    entry = created;
  } else if (entry.observer) {
    const pending = entry.observer.takeRecords();
    if (!entry.dirty && pending.length && mutationsAffectLayout(editor, entry, pending)) invalidate(entry);
  }
  const edCs = editor.isConnected && typeof getComputedStyle === "function" ? getComputedStyle(editor) : null;
  const edDir = edCs?.flexDirection || (editor as HTMLElement).style?.flexDirection;
  const allReordered = edDir === "column-reverse" || edDir === "row-reverse";
  const rules = allReordered ? { rawAny: [], rawDirect: [], hasImportantPos: false, key: "" } : scanReorderRules(editor.ownerDocument);
  if (!entry.dirty && (allReordered !== entry.allReordered || rules.key !== entry.ruleKey)) invalidate(entry);
  if (!entry.dirty) return entry;
  const breakpoints: Element[] = [];
  const breakpointSet = new Set<Element>();
  const { anySelector, directSelector, siblingScope, attrs } = allReordered
    ? { anySelector: "", directSelector: "", siblingScope: "none" as SiblingScope, attrs: ["class", "style"] }
    : compileReorderSelectors(editor, rules.rawAny, rules.rawDirect);
  const attrsKey = attrs.join(",");
  if (entry.observer && attrsKey !== entry.attrsKey) {
    entry.observer.disconnect();
    entry.observer.observe(editor, { childList: true, subtree: true, attributes: true, attributeFilter: attrs });
    entry.attrsKey = attrsKey;
  }
  if (!allReordered) {
    const combined = ["[style]", anySelector, directSelector].filter(Boolean).join(",");
    for (const el of editor.querySelectorAll(combined)) {
      const direct = el.parentElement === editor;
      const reordered =
        hasElementReorderStyle(el, direct, rules.hasImportantPos) ||
        (anySelector !== "" && el.matches(anySelector)) ||
        (direct && directSelector !== "" && el.matches(directSelector));
      if (!reordered) continue;
      const root = rootChildOf(editor, el);
      if (root && !breakpointSet.has(root)) {
        breakpointSet.add(root);
        breakpoints.push(root);
      }
    }
  }
  entry.ruleKey = rules.key;
  entry.anySelector = anySelector;
  entry.directSelector = directSelector;
  entry.siblingScope = siblingScope;
  entry.hasImportantPos = rules.hasImportantPos;
  entry.breakpoints = breakpoints;
  entry.breakpointSet = breakpointSet;
  entry.allReordered = allReordered;
  entry.dirty = !entry.observer;
  return entry;
}
const isOutOfFlow = (n: Element): boolean => {
  const cs = n.isConnected && typeof getComputedStyle === "function" ? getComputedStyle(n) : null;
  const st = (n as HTMLElement).style;
  const prop = (k: "position" | "cssFloat" | "display" | "transform" | "translate" | "rotate" | "scale") => cs?.[k] || st?.[k];
  const pos = prop("position"), flt = prop("cssFloat"), disp = prop("display");
  const shiftedPos = !!pos && pos !== "static" && (pos !== "relative" || (cs ? hasComputedRelativeInset(cs) : hasElementReorderStyle(n, true)));
  return shiftedPos || (!!flt && flt !== "none") || (!!disp && isReorderedDisplay(disp)) ||
    (["transform", "translate", "rotate", "scale"] as const).some((k) => { const v = prop(k); return !!v && v !== "none"; });
};
const isHeadingHidden = (n: Element): boolean =>
  (n as HTMLElement).style?.display === "none" || (n.hasAttribute("hidden") && isBoxHidden(n));
const headingTop = (n: Element): number | null => {
  if (isHeadingHidden(n)) return null;
  const r = n.getBoundingClientRect();
  if (r.width > 0 || r.height > 0) return r.top;
  if (computedDisplay(n) === "none") return null;
  if (isContentsDisplay(n)) return visibleContentsRect(n)?.top ?? null;
  return r.top;
};
// Searches half-open sibling range `[start, stopBefore)` for the last valid heading with `top <= line`,
// stopping early at the first in-flow non-breakpoint heading past `line`.
function scanHeadingSegment(
  start: Element | null,
  stopBefore: Element | null,
  line: number,
  bpSet: Set<Element>,
  allReordered: boolean,
): FocusSpot | null {
  if (!start || start === stopBefore) return null;
  let last: Element | null = null;
  for (let n: Element | null = start; n && n !== stopBefore; n = n.nextElementSibling) {
    if (!allReordered && !bpSet.has(n) && isHeading(n) && !isHeadingHidden(n)) {
      const r = n.getBoundingClientRect();
      if (r.top > line && !(r.width === 0 && r.height === 0 && (computedDisplay(n) === "none" || isContentsDisplay(n))) && !isOutOfFlow(n)) {
        break;
      }
    }
    last = n;
  }
  for (let n: Element | null = last; n; n = n === start ? null : n.previousElementSibling) {
    if (!isHeading(n)) continue;
    const anchor = anchorOf(n);
    if (!anchor) continue;
    const label = headingLabel(n);
    if (!label) continue;
    const top = headingTop(n);
    if (top === null || top > line) continue;
    return { anchor, label: fitLabel(label) };
  }
  return null;
}
/**
 * The heading the reader is under: the last non-empty H1–H3 whose top is at or above `line` (any,
 * when scrolled to the bottom), named by its text. Null above the first heading.
 */
export function headingInView(editor: Element, line: number, atBottom: boolean): FocusSpot | null {
  if (atBottom) {
    for (let n = editor.lastElementChild; n; n = n.previousElementSibling) {
      if (!isHeading(n)) continue;
      const anchor = anchorOf(n);
      if (!anchor) continue;
      const label = headingLabel(n);
      if (!label) continue;
      if (headingTop(n) === null) continue;
      return { anchor, label: fitLabel(label) };
    }
    return null;
  }
  // Partition `editor`'s children at blocks with layout-reordering inline styles and scan segments
  // from last to first so ordinary documents keep O(1) early exit while out-of-order headings
  // (including unstyled headings pulled up by a negative-margin sibling) are still found.
  const { breakpoints, breakpointSet, allReordered } = layoutIndex(editor);
  for (let i = breakpoints.length - 1; i >= 0; i--) {
    const found = scanHeadingSegment(breakpoints[i], breakpoints[i + 1] ?? null, line, breakpointSet, allReordered);
    if (found) return found;
  }
  return scanHeadingSegment(editor.firstElementChild, breakpoints[0] ?? null, line, breakpointSet, allReordered);
}
