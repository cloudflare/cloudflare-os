/**
 * Where the user is in a deck, as the Workshop's focus chip shows it, and the anchors that lead
 * back there. An anchor names a slide and, optionally, blocks on it by the same ids the server's
 * methods take (`getSlide`, `updateBlock`, `updateBlocks`, `removeBlock`, `reorderBlock`):
 *
 *   s3         the slide
 *   s3#b7      one block on it
 *   s3#b7,b9   several blocks (a multi-selection while editing)
 *
 * Each id is escaped with the library's `escapeAnchorId` (`%`, `#`, `,`, whitespace and the like
 * become `%XX`, a lone surrogate `%uXXXX`; other text stays as written), so any id round-trips at
 * about its own length. Pure functions over the deck: client.ts gathers what is selected and asks
 * here what to report.
 */

import {
  type FocusSpot,
  MAX_FOCUS_ANCHOR_LENGTH,
  cut,
  escapeAnchorId,
  joinLabel,
  quote,
  unescapeAnchorId,
} from "@gadgets/bundled-blueprints/libraries/ui/client";
import { LOGO_DEFAULT_TEXT } from "./logo.ts";
import type { Block, Slide } from "./protocol.ts";

/** A spot an anchor names: a slide, and blocks on it (none: the slide itself). */
export type SlideTarget = { slideId: string; blockIds: string[] };

const ANCHOR = /^([^#\s]+)(?:#([^#\s]+))?$/u;

/** The slide and blocks `anchor` names, or null when it isn't one this gadget writes. */
export function parseAnchor(anchor: string): SlideTarget | null {
  const m = anchor.length <= MAX_FOCUS_ANCHOR_LENGTH ? ANCHOR.exec(anchor) : null;
  if (!m) return null;
  const ids = [m[1]!, ...(m[2]?.split(",") ?? [])].map(unescapeAnchorId);
  return ids.every((id): id is string => !!id) ? { slideId: ids[0]!, blockIds: ids.slice(1) } : null;
}

/**
 * The anchor for blocks on a slide: as many of `blockIds` as fit the host's anchor limit, in
 * order, or the slide alone when none do.
 */
export function formatAnchor(slideId: string, blockIds: readonly string[] = []): string {
  let anchor = escapeAnchorId(slideId, "#,");
  for (const [i, id] of blockIds.entries()) {
    const next = `${anchor}${i ? "," : "#"}${escapeAnchorId(id, "#,")}`;
    if (next.length > MAX_FOCUS_ANCHOR_LENGTH) break;
    anchor = next;
  }
  return anchor;
}

/** What each block type is called when it has no text to quote. */
const BLOCK_NOUNS: Readonly<Record<string, string>> = {
  title: "Title",
  subtitle: "Subtitle",
  text: "Text",
  sectionLabel: "Section label",
  bulletList: "Bullet list",
  card: "Card",
  box: "Box",
  tonePill: "Pill",
  divider: "Divider",
  shape: "Shape",
  arrow: "Arrow",
  image: "Image",
  svg: "Graphic",
  logo: "Logo",
};

/** A block type's noun, or "Block" (only BLOCK_NOUNS' own keys: never `constructor` and kin). */
const blockNoun = (type: string): string => (Object.hasOwn(BLOCK_NOUNS, type) ? BLOCK_NOUNS[type]! : "Block");

const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** A prop as the stage writes it out (`String(raw)`): a number or boolean too, never an object. */
export const propText = (v: unknown): string => (typeof v === "number" || typeof v === "boolean" ? String(v) : str(v));
const lines = (...parts: unknown[]): string => parts.map(propText).filter((s) => s.trim()).join("\n");

/** How many items a `bulletList` block shows; the rest are kept but hidden. */
export const BULLET_LIST_MAX_ITEMS = 6;

/** A list's items, one per line, trimmed and non-blank: the first `maxItems` of them. */
export const listItems = (raw: string, maxItems = Infinity): string[] =>
  raw.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, maxItems);

/** The words a block shows (an image's alt text), or "" for artwork with none. */
export function blockText({ type, props }: Block): string {
  switch (type) {
    case "title":
    case "subtitle":
    case "text":
    case "sectionLabel":
    case "tonePill":
      return propText(props.text);
    case "bulletList":
      return listItems(propText(props.text), BULLET_LIST_MAX_ITEMS).join("\n");
    case "card":
      return lines(props.eyebrow, props.title, props.body);
    case "box":
      return lines(props.title, props.body);
    // Shown only when set (`0` or `false` shows nothing).
    case "arrow":
      return propText(props.label || "");
    case "image":
      // (With no picture, the stage shows "No image", not its alt.)
      return props.src ? propText(props.alt || "") : "";
    case "logo":
      // A logo image's alt is only ever a string (logoAlt); a wordmark saved without a name shows the default one.
      return props.src ? str(props.alt) : props.text == null ? LOGO_DEFAULT_TEXT : propText(props.text);
    default:
      return "";
  }
}

/** A block described by kind and size, for one with no words: never its media or markup. */
export function blockSummary(block: Block): string {
  const size = block.w != null && block.h != null ? ` (${block.w}×${block.h})` : "";
  switch (block.type) {
    case "image":
      return `Image${size}`;
    case "svg":
      return `SVG graphic${size}`;
    case "shape":
      return `Shape (${str(block.props.kind) || "rect"})`;
    case "logo":
      return block.props.src ? "Logo image" : "Logo";
    default:
      return blockNoun(block.type);
  }
}

/** The slide's title: the text of its first `title` block, or "". */
export function slideTitle(slide: Slide): string {
  return propText(slide.blocks.find((b) => b.type === "title")?.props.text).trim();
}

/** A block as one line of a multi-block context: its kind and words, or its summary. */
function blockLine(block: Block): string {
  const text = blockText(block).replace(/\s+/gu, " ").trim();
  return cut(text ? `${blockNoun(block.type)}: ${text}` : blockSummary(block), 200);
}

/** What client.ts knows about the user's spot. */
export type SlideSpot = {
  slide: Slide;
  /** The slide's position in the deck, from 0. */
  index: number;
  slideCount: number;
  /** The blocks selected (editing) or picked (viewing), in slide order. */
  blocks: readonly Block[];
  /** Text selected on the slide, trimmed, or "". */
  selectedText: string;
};

/**
 * The focus to report: the blocks, else the slide -- or null on a deck of one slide with nothing
 * picked, where the deck itself is the spot.
 */
export function slideFocus({ slide, index, slideCount, blocks, selectedText }: SlideSpot): FocusSpot | null {
  const slideNum = `Slide ${index + 1}`;
  if (!blocks.length) {
    if (slideCount <= 1 && !selectedText) return null;
    return {
      anchor: formatAnchor(slide.id),
      label: joinLabel(slideNum, quote(slideTitle(slide), 50)),
      context: selectedText || undefined,
    };
  }
  if (blocks.length === 1) {
    const block = blocks[0]!;
    const text = blockText(block);
    return {
      anchor: formatAnchor(slide.id, [block.id]),
      label: joinLabel(slideNum, quote(text) || blockNoun(block.type)),
      context: selectedText || text || blockSummary(block),
    };
  }
  return {
    anchor: formatAnchor(slide.id, blocks.map((b) => b.id)),
    label: joinLabel(slideNum, `${blocks.length} blocks`),
    context: selectedText || blocks.map(blockLine).join("\n"),
  };
}
