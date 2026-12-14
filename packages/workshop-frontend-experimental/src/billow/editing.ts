import { documentLength, nodesWithPositions, replaceDocumentRange, sliceDocument } from "./model.js";
import type { BillowDocument, ItemRegistry, ModelRange } from "./types.js";

function graphemeBoundaries<Registry extends ItemRegistry>(document: BillowDocument<Registry>): number[] {
  const boundaries = [0];
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const { node, start, end } of nodesWithPositions(document)) {
    if (typeof node !== "string") {
      boundaries.push(end);
      continue;
    }
    for (const segment of segmenter.segment(node)) {
      const segmentEnd = start + segment.index + segment.segment.length;
      if (boundaries.at(-1) !== segmentEnd) boundaries.push(segmentEnd);
    }
  }
  return boundaries;
}

export function moveByGrapheme<Registry extends ItemRegistry>(document: BillowDocument<Registry>, position: number, direction: -1 | 1): number {
  const boundaries = graphemeBoundaries(document);
  if (direction < 0) {
    for (let index = boundaries.length - 1; index >= 0; index -= 1) {
      if (boundaries[index]! < position) return boundaries[index]!;
    }
    return 0;
  }
  return boundaries.find((boundary) => boundary > position) ?? documentLength(document);
}

export function expandEditingRange<Registry extends ItemRegistry>(document: BillowDocument<Registry>, range: ModelRange): ModelRange {
  const start = Math.min(range.anchor, range.focus);
  const end = Math.max(range.anchor, range.focus);
  const boundaries = graphemeBoundaries(document);
  let expandedStart = 0;
  for (const boundary of boundaries) {
    if (boundary > start) break;
    expandedStart = boundary;
  }
  if (range.anchor === range.focus) {
    return expandedStart === range.anchor
      ? range
      : { anchor: expandedStart, focus: expandedStart };
  }
  const expandedEnd = boundaries.find((boundary) => boundary >= end) ?? documentLength(document);
  return range.anchor <= range.focus
    ? { anchor: expandedStart, focus: expandedEnd }
    : { anchor: expandedEnd, focus: expandedStart };
}

export function rangeTouchesItem<Registry extends ItemRegistry>(document: BillowDocument<Registry>, range: ModelRange): boolean {
  const start = Math.min(range.anchor, range.focus);
  const end = Math.max(range.anchor, range.focus);
  for (const { node, start: nodeStart, end: nodeEnd } of nodesWithPositions(document)) {
    if (typeof node !== "string" && start <= nodeStart && end >= nodeEnd) return true;
  }
  return false;
}

// Created lazily and reused: pointer drags call wordBoundaryAt on every move event.
let wordSegmenter: Intl.Segmenter | undefined;
function getWordSegmenter(): Intl.Segmenter {
  return wordSegmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
}

/** The start (direction -1) or end (direction 1) of the word containing `position`. */
export function wordBoundaryAt<Registry extends ItemRegistry>(
  document: BillowDocument<Registry>,
  position: number,
  direction: -1 | 1,
): number {
  for (const { node, start: nodeStart, end: nodeEnd } of nodesWithPositions(document)) {
    if (typeof node !== "string" || position < nodeStart || position > nodeEnd) continue;
    const localPosition = position - nodeStart;
    for (const segment of getWordSegmenter().segment(node)) {
      const segmentEnd = segment.index + segment.segment.length;
      if (localPosition >= segment.index && localPosition < segmentEnd) {
        return nodeStart + (direction < 0 ? segment.index : segmentEnd);
      }
    }
  }
  return position;
}

/** Where Ctrl/Alt+Arrow word movement lands. Items count as words, so it steps over them in one go. */
export function wordMoveTarget<Registry extends ItemRegistry>(
  document: BillowDocument<Registry>,
  position: number,
  direction: -1 | 1,
): number {
  const units: Array<{ start: number; end: number; word: boolean }> = [];
  for (const { node, start: nodeStart, end: nodeEnd } of nodesWithPositions(document)) {
    if (typeof node !== "string") {
      units.push({ start: nodeStart, end: nodeEnd, word: true });
      continue;
    }
    for (const segment of getWordSegmenter().segment(node)) {
      const start = nodeStart + segment.index;
      units.push({ start, end: start + segment.segment.length, word: Boolean(segment.isWordLike) });
    }
  }
  if (direction > 0) {
    const next = units.find((unit) => unit.word && unit.end > position);
    return next ? next.end : documentLength(document);
  }
  const previous = [...units].reverse().find((unit) => unit.word && unit.start < position);
  return previous ? previous.start : 0;
}

/** A line is the run between newlines; `end` is the position of its newline (or the document end). */
export type LogicalLine = { start: number; end: number; hasItem: boolean; hasText: boolean };

/** The line containing `position`. A position on a newline belongs to the line that newline ends. */
export function logicalLineAt<Registry extends ItemRegistry>(
  document: BillowDocument<Registry>,
  position: number,
): LogicalLine {
  const lines: LogicalLine[] = [];
  let current: LogicalLine = { start: 0, end: 0, hasItem: false, hasText: false };
  for (const { node, start: nodeStart } of nodesWithPositions(document)) {
    if (typeof node !== "string") {
      current.hasItem = true;
      continue;
    }
    let segmentStart = 0;
    for (let index = node.indexOf("\n"); index !== -1; index = node.indexOf("\n", index + 1)) {
      if (index > segmentStart) current.hasText = true;
      lines.push({ ...current, end: nodeStart + index });
      current = { start: nodeStart + index + 1, end: 0, hasItem: false, hasText: false };
      segmentStart = index + 1;
    }
    if (segmentStart < node.length) current.hasText = true;
  }
  lines.push({ ...current, end: documentLength(document) });
  return lines.find((line) => position <= line.end) ?? lines[lines.length - 1]!;
}

export function documentsEqual<Registry extends ItemRegistry>(left: BillowDocument<Registry>, right: BillowDocument<Registry>): boolean {
  if (left.length !== right.length) return false;
  return left.every((node, index) => {
    const other = right[index];
    if (other === undefined || typeof node !== typeof other) return false;
    if (typeof node === "string") return node === other;
    return typeof other !== "string"
      && node.id === other.id
      && node.itemType === other.itemType
      && Object.is(node.data, other.data);
  });
}

/**
 * A change from one document to another, as one range replaced: positions `from` to `to` of the
 * old document became `length` positions. Items are compared by ID, so an item whose data alone
 * changed has not moved, and the range never splits a surrogate pair.
 */
export type DocumentChange = Readonly<{ from: number; to: number; length: number }>;

/** One entry per position: a code unit as its number, an item as its ID. */
function positionUnits<Registry extends ItemRegistry>(document: BillowDocument<Registry>): (number | string)[] {
  const units: (number | string)[] = [];
  for (const node of document) {
    if (typeof node !== "string") units.push(node.id);
    else for (let index = 0; index < node.length; index += 1) units.push(node.charCodeAt(index));
  }
  return units;
}

/** Whether `unit` is the high (first) or low (second) half of a UTF-16 surrogate pair. */
const isSurrogate = (unit: number | string | undefined, low: boolean): boolean =>
  typeof unit === "number" && unit >= (low ? 0xdc00 : 0xd800) && unit <= (low ? 0xdfff : 0xdbff);

/** The smallest single range replacement that turns `before` into `after`. */
export function documentChange<Registry extends ItemRegistry>(
  before: BillowDocument<Registry>,
  after: BillowDocument<Registry>,
): DocumentChange {
  const old = positionUnits(before);
  const next = positionUnits(after);
  const shorter = Math.min(old.length, next.length);
  let prefix = 0;
  while (prefix < shorter && old[prefix] === next[prefix]) prefix += 1;
  if (prefix > 0 && isSurrogate(old[prefix - 1], false)) prefix -= 1;
  let suffix = 0;
  while (suffix < shorter - prefix && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix += 1;
  if (suffix > 0 && isSurrogate(old[old.length - suffix], true)) suffix -= 1;
  return { from: prefix, to: old.length - suffix, length: next.length - prefix - suffix };
}

/**
 * Where `position` of the old document is once `change` is made. The edges of the replaced range
 * stay with what is outside it; a position inside it, or at an insertion point, goes to the start
 * of what replaced it (`assoc` -1) or to its end (1).
 */
export function mapPosition(position: number, { from, to, length }: DocumentChange, assoc: -1 | 1): number {
  if (position < from || (position === from && from < to)) return position;
  if (position > to || (position === to && from < to)) return position + length - (to - from);
  return assoc < 0 ? from : from + length;
}

export function mapRange(range: ModelRange, change: DocumentChange, assoc: -1 | 1): ModelRange {
  return { anchor: mapPosition(range.anchor, change, assoc), focus: mapPosition(range.focus, change, assoc) };
}

/**
 * Merges what an IME committed on `base` (`composed`) with the edits the editor was asked to make
 * meanwhile: `edits` holds the document after each of them, in order, the first made on `base`.
 * The composed change is mapped through each edit in turn, so text that one edit left alone
 * between others still counts as untouched, then made on the last document; the result says
 * where it landed there. Where an edit changed the positions the composition did, the composed
 * text goes beside its replacement (after it, when it started inside what the edit replaced), so
 * neither is lost.
 */
export function rebaseDocumentChange<Registry extends ItemRegistry>(
  base: BillowDocument<Registry>,
  composed: BillowDocument<Registry>,
  edits: readonly BillowDocument<Registry>[],
): { document: BillowDocument<Registry>; change: DocumentChange } {
  const edited = edits.at(-1) ?? base;
  const composition = documentChange(base, composed);
  if (composition.from === composition.to && composition.length === 0) {
    return { document: edited, change: composition };
  }
  let from = composition.from;
  let to = composition.to;
  let previous = base;
  for (const next of edits) {
    const edit = documentChange(previous, next);
    const start = mapPosition(from, edit, 1);
    to = Math.max(start, mapPosition(to, edit, -1));
    from = start;
    previous = next;
  }
  const inserted = sliceDocument(composed, { anchor: composition.from, focus: composition.from + composition.length });
  return {
    document: replaceDocumentRange(edited, { anchor: from, focus: to }, inserted),
    change: { from, to, length: composition.length },
  };
}
