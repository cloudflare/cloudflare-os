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
  | { kind: "denied"; scope: DenialScope };

/** Whom an asker was refused: the one gadget their message's thread is routed to, or every gadget here. */
export type DenialScope = "none" | "gadget";

/** A leading `slug:` followed by whitespace or the end, so `https://...` or `12:30` is not one. */
const SLUG_PREFIX = /^([a-z0-9]+(?:-[a-z0-9]+)*):(?:\s+|$)/i;

/**
 * Resolve a message's addressee among `candidates`: `help`, then a leading `slug:`, then the
 * gadget `threadRoute` names (the `connectionId` the thread was last routed to), then the only
 * candidate when the thread has no route. A route whose gadget is gone is `ambiguous` unless the
 * message names an available gadget with `slug:`. A first word that is no such slug is ordinary text.
 *
 * `canAsk` says whether the asker may prompt a candidate. One asking anything but `help` where they
 * may prompt none is denied, as is a message whose thread is routed to one they may not prompt.
 * Only those they may prompt count towards the only candidate or are named by `slug:`, so that
 * naming another reads as any unknown word does, which tells nobody it is there.
 */
export function resolveAddressee<T extends Addressable>(
  text: string, candidates: readonly T[], threadRoute?: string,
  canAsk: (candidate: T) => boolean = () => true): Addressee<T> {
  const trimmed = text.trim();
  if (trimmed.toLowerCase() === "help") return { kind: "help" };
  const permitted = candidates.filter(canAsk);
  if (candidates.length > 0 && permitted.length === 0) return { kind: "denied", scope: "none" };
  const match = SLUG_PREFIX.exec(trimmed);
  if (match) {
    const slug = match[1].toLowerCase();
    const named = permitted.find(candidate => candidate.slug === slug);
    if (named) return { kind: "to", target: named, prompt: trimmed.slice(match[0].length), bySlug: true };
  }
  const routed = candidates.find(candidate => candidate.connectionId === threadRoute);
  if (routed && !canAsk(routed)) return { kind: "denied", scope: "gadget" };
  if (routed) return { kind: "to", target: routed, prompt: trimmed, bySlug: false };
  if (threadRoute === undefined && permitted.length === 1) {
    return { kind: "to", target: permitted[0], prompt: trimmed, bySlug: false };
  }
  return { kind: "ambiguous" };
}
