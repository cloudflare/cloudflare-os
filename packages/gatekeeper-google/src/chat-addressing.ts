// Which gadget a Chat message is for, when several answer in one conversation. Pure, so Node
// tests can load it: nothing here knows how a message arrived or how a reply is sent.

/** What a gadget is addressed by in one conversation. */
export type Addressable = { connectionId: string; slug: string; displayName: string };

/**
 * Who a message is for: one gadget (`bySlug` when the message named it with `name:`, which a caller
 * with no mention to rely on can require), a request for the list of gadgets, or nobody in particular.
 */
export type Addressee<T> =
  | { kind: "to"; target: T; prompt: string; bySlug: boolean }
  | { kind: "help" }
  | { kind: "ambiguous" };

/** A leading `slug:` followed by whitespace or the end, so `https://...` or `12:30` is not one. */
const SLUG_PREFIX = /^([a-z0-9]+(?:-[a-z0-9]+)*):(?:\s+|$)/i;

/**
 * Resolve a message's addressee among `candidates`: `help`, then a leading `slug:`, then the
 * gadget `threadRoute` names (the `connectionId` the thread was last routed to), then the only
 * candidate when the thread has no route. A route whose gadget is gone is `ambiguous` unless the
 * message names an available gadget with `slug:`. A first word that is no candidate's slug is
 * ordinary text.
 */
export function resolveAddressee<T extends Addressable>(
  text: string, candidates: readonly T[], threadRoute?: string): Addressee<T> {
  const trimmed = text.trim();
  if (trimmed.toLowerCase() === "help") return { kind: "help" };
  const match = SLUG_PREFIX.exec(trimmed);
  if (match) {
    const slug = match[1].toLowerCase();
    const target = candidates.find(candidate => candidate.slug === slug);
    if (target) return { kind: "to", target, prompt: trimmed.slice(match[0].length), bySlug: true };
  }
  const routed = candidates.find(candidate => candidate.connectionId === threadRoute);
  if (routed) return { kind: "to", target: routed, prompt: trimmed, bySlug: false };
  if (threadRoute === undefined && candidates.length === 1) return { kind: "to", target: candidates[0], prompt: trimmed, bySlug: false };
  return { kind: "ambiguous" };
}

/** `header`, one `• \`slug:\` Name` line per candidate, then `footer`. */
export function addresseeList(header: string, candidates: readonly Addressable[], footer: string): string {
  return [header, ...candidates.map(({ slug, displayName }) => `• \`${slug}:\` ${displayName}`), footer].join("\n");
}

/** The first line of a gadget's reply: its name in bold, then whose gadget it is when known. */
export function botSignature(displayName: string, ownerName?: string): string {
  return ownerName ? `*${displayName}* · ${ownerName}'s gadget` : `*${displayName}*`;
}
