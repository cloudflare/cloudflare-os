// How a slide and its blocks read as text, the same to the agent (listSlides()) as in what the
// editor tells the host the user is looking at.

import type { Block, Slide } from "./protocol.ts";

/** The props that hold a block's words; the rest are style (sizes, fonts, colours) or media. */
const TEXT_PROPS = ["eyebrow", "title", "text", "body", "label", "alt"];

/** Readable text of a block: what its text props say, in reading order. */
export function blockTextOf(b: Block): string {
  const p = b.props || {};
  const parts: string[] = [];
  for (const k of TEXT_PROPS) {
    const v = p[k];
    if (typeof v !== "string" || !v.trim() || v.startsWith("data:") || v.startsWith("asset:") || v.length > 4000) continue;
    parts.push(v);
  }
  return parts.join(" · ");
}

/** A slide's name: the text of its title, or failing that its subtitle, body or eyebrow. */
export function slideLabelOf(s: Slide): string {
  for (const type of ["title", "subtitle", "text", "sectionLabel"]) {
    for (const b of s.blocks || []) {
      if (b.type !== type) continue;
      const t = String(b.props?.text || "").trim();
      if (t) return t.replace(/\s+/g, " ");
    }
  }
  return "Untitled";
}
