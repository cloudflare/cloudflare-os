// Which gadget a Chat message is for, when several answer in one conversation. Pure, so Node
// tests can load it: nothing here knows how a message arrived or how a reply is sent.

import type { ChatMessageRaw } from "./chat-api";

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

/** The gadget among `candidates` that `text` names with a leading `slug:`, and the text after it. */
function addressedBySlug<T extends Addressable>(
  text: string, candidates: readonly T[]): { target: T; prompt: string } | undefined {
  const trimmed = text.trim();
  const match = SLUG_PREFIX.exec(trimmed);
  if (!match) return undefined;
  const slug = match[1].toLowerCase();
  const target = candidates.find(candidate => candidate.slug === slug);
  return target && { target, prompt: trimmed.slice(match[0].length) };
}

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
  const named = addressedBySlug(text, permitted);
  if (named) return { kind: "to", ...named, bySlug: true };
  const routed = candidates.find(candidate => candidate.connectionId === threadRoute);
  if (routed && !canAsk(routed)) return { kind: "denied", scope: "gadget" };
  if (routed) return { kind: "to", target: routed, prompt: trimmed, bySlug: false };
  if (threadRoute === undefined && permitted.length === 1) {
    return { kind: "to", target: permitted[0], prompt: trimmed, bySlug: false };
  }
  return { kind: "ambiguous" };
}

/**
 * Whom a message @mentioning the app reaches: as an Addressee, among the gadgets that answer
 * @mentions, or the Always-listening gadgets in `targets`, the one it `named` or every one here.
 */
export type MentionRoute<T> =
  | Addressee<T>
  | { kind: "listeners"; targets: readonly T[]; prompt: string; named: boolean };

/**
 * Route a message @mentioning the app among `candidates`, some of them Always listening
 * (`listenAll`). Naming a listener by its `slug:` routes to it alone, or denies the asker if they
 * may not prompt it, so it never falls through to a gadget answering @mentions. Anything else is
 * for the gadgets that answer @mentions, as resolveAddressee() decides, or, where the asker may
 * prompt none of those, for every listener they may.
 */
export function routeMention<T extends Addressable & { listenAll?: true }>(
  text: string, candidates: readonly T[], threadRoute?: string,
  canAsk: (candidate: T) => boolean = () => true): MentionRoute<T> {
  const allListeners = candidates.filter(candidate => candidate.listenAll);
  const named = addressedBySlug(text, allListeners);
  if (named) {
    return canAsk(named.target)
      ? { kind: "listeners", targets: [named.target], prompt: named.prompt, named: true }
      : { kind: "denied", scope: candidates.some(canAsk) ? "gadget" : "none" };
  }
  const answering = candidates.filter(candidate => !candidate.listenAll);
  const addressee = resolveAddressee(text, answering, threadRoute, canAsk);
  if (addressee.kind === "help" || answering.some(canAsk)) return addressee;
  const listeners = allListeners.filter(canAsk);
  return listeners.length > 0
    ? { kind: "listeners", targets: listeners, prompt: text.trim(), named: false }
    : { kind: "denied", scope: "none" };
}

/** Whether an annotation is an @mention of a Chat app, one that adds it to the conversation included. */
const isBotMention = ({ type, userMention }: NonNullable<ChatMessageRaw["annotations"]>[number]) =>
  type === "USER_MENTION" && userMention?.user?.type === "BOT";

/**
 * Whether `message` @mentions the Chat app, whose user is `appUserName`, or, while that is unknown,
 * any Chat app, as each may be it.
 */
export const mentionsAppOrUnverifiedBot = (message: ChatMessageRaw, appUserName?: string): boolean =>
  message.annotations?.some(annotation => isBotMention(annotation) &&
    (appUserName === undefined || annotation.userMention?.user?.name === appUserName)) ?? false;

/**
 * The user the Chat app is, as told by a room's `message` that Google sent to it, which it does only
 * for those that @mention it: the one app mentioned, if only one is.
 */
export function appMentionedAlone(message: ChatMessageRaw): string | undefined {
  const [mention, ...others] = message.annotations?.filter(isBotMention) ?? [];
  return mention?.userMention?.type === "MENTION" && others.length === 0 ? mention.userMention.user?.name : undefined;
}
