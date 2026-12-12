// Which gadget a Chat message is for, when several answer in one conversation. Pure, so Node
// tests can load it: nothing here knows how a message arrived or how a reply is sent.

/** What a gadget is addressed by in one conversation. */
export type Addressable = { connectionId: string; slug: string; displayName: string };

/**
 * Who a message is for: one gadget (`bySlug` when the message named it with `name:`, which a caller
 * with no mention to rely on can require), a request for the list of gadgets, nobody in particular,
 * or a gadget the asker may not prompt (`gadget`), or none here they may (`none`).
 */
export type Addressee<T> =
  | { kind: "to"; target: T; prompt: string; bySlug: boolean }
  | { kind: "help" }
  | { kind: "ambiguous" }
  | { kind: "denied"; scope: "none" | "gadget" };

const SLUG_PREFIX = /^([a-z0-9]+(?:-[a-z0-9]+)*):\s*/i;

/**
 * Resolve a message's addressee among `candidates`: `help`, then a leading `slug:`, then the
 * gadget `threadRoute` names (the `connectionId` the thread was last routed to), then the only
 * candidate. A first word that is no candidate's slug is ordinary text.
 *
 * `canAsk` says whether the asker may prompt a candidate. One asking where they may prompt none is
 * denied outright; a slug or thread route naming one they may not prompt is denied too, rather than
 * falling through to another, and only those they may prompt count towards the only candidate.
 */
export function resolveAddressee<T extends Addressable>(
  text: string, candidates: readonly T[], threadRoute?: string,
  canAsk: (candidate: T) => boolean = () => true): Addressee<T> {
  const permitted = candidates.filter(canAsk);
  if (candidates.length > 0 && permitted.length === 0) return { kind: "denied", scope: "none" };
  const trimmed = text.trim();
  if (trimmed.toLowerCase() === "help") return { kind: "help" };
  const match = SLUG_PREFIX.exec(trimmed);
  if (match) {
    const slug = match[1].toLowerCase();
    const named = candidates.find(candidate => candidate.slug === slug);
    if (named && !canAsk(named)) return { kind: "denied", scope: "gadget" };
    if (named) return { kind: "to", target: named, prompt: trimmed.slice(match[0].length), bySlug: true };
  }
  const routed = threadRoute === undefined
    ? undefined
    : candidates.find(candidate => candidate.connectionId === threadRoute);
  if (routed && !canAsk(routed)) return { kind: "denied", scope: "gadget" };
  if (routed) return { kind: "to", target: routed, prompt: trimmed, bySlug: false };
  if (permitted.length === 1) return { kind: "to", target: permitted[0], prompt: trimmed, bySlug: false };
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
