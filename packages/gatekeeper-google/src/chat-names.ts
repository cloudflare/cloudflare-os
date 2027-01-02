import type { ChatApi } from "./chat-api";
import type { ChatSpaceInfo, ChatUser } from "./chat-types";
import { obsContext } from "./observability";

const logger = obsContext.createLogger({ component: "gatekeeper.google.chat", vendorId: "google" });

/** How many participants an unnamed group chat's label names. */
const LABELLED_PARTICIPANTS = 3;
/** Membership pages read per conversation; a DM needs one, and a group chat's label only a few names. */
const MEMBER_PAGES = 3;

const LIST_FORMAT = new Intl.ListFormat("en");

/** Whether `describeConversation` has anything to add: a DM or an unnamed group chat. */
export const needsDescription = (info: ChatSpaceInfo): boolean =>
  info.type === "directMessage" || (info.type === "groupChat" && !info.name);

/**
 * Name a direct message or unnamed group chat after its other participants, and identify a DM's
 * `peer`. Spaces and named group chats return unchanged, as does anything whose lookup fails.
 *
 * Chat may omit members' display names, so nameless people are looked up in the People API.
 * Those names need no observer check: anyone who can open the conversation is a participant.
 */
export async function describeConversation(
  api: ChatApi, info: ChatSpaceInfo, selfId: string,
): Promise<ChatSpaceInfo> {
  if (!needsDescription(info)) return info;
  return nameAfterParticipants(api, info, selfId).catch((error: unknown) => {
    logger.warn("failed to name a Google Chat conversation", { event: "chat.describe.failed", error });
    return info;
  });
}

async function nameAfterParticipants(
  api: ChatApi, info: ChatSpaceInfo, selfId: string,
): Promise<ChatSpaceInfo> {
  const dm = info.type === "directMessage";
  const others = await otherParticipants(api, info.id, selfId);
  if (dm && others.length !== 1) return info;
  const shown = others.slice(0, LABELLED_PARTICIPANTS);
  const profiles = await api.profileNames(
    shown.filter(user => !user.name && user.type === "human").map(user => user.id));
  const named = shown.map(user => {
    const name = user.name ?? profiles.get(user.id);
    return name ? { ...user, name } : user;
  });
  if (dm) {
    const [peer] = named;
    return { ...info, peer, ...(peer.name ? { name: peer.name } : {}) };
  }
  const names = named.flatMap(user => user.name ?? []);
  if (names.length === 0) return info;
  // memberCount includes the connected user but not apps, and the listing may be cut short.
  return { ...info, name: participantNames(names, Math.max(others.length, (info.memberCount ?? 0) - 1)) };
}

/** "A, B, and C", or past the first few, "A, B, C, and 2 more", out of `total` people. */
export function participantNames(names: readonly string[], total = names.length): string {
  const shown = names.slice(0, LABELLED_PARTICIPANTS);
  const rest = total - shown.length;
  return LIST_FORMAT.format(rest > 0 ? [...shown, `${rest} more`] : shown);
}

/** Slugs a bot name may not take: the words people type to Cloudflare OS itself. */
const RESERVED_BOT_SLUGS: readonly string[] = ["help", "ask", "approve", "new", "update", "platform"];
const RESERVED_BOT_NAME = `${LIST_FORMAT.format(RESERVED_BOT_SLUGS.map(slug => `"${slug}"`))} are reserved. ` +
  "Choose another name.";

/** The name a gadget answers to in a conversation: `Deploy Status` becomes `deploy-status`. */
export const chatBotSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Check a gadget's "Show in Chat as" name, returning it unchanged. */
export function validateChatBotName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9 -]{0,39}$/.test(name) || name.endsWith(" ")) {
    throw new Error("Show in Chat as must be 1 to 40 letters, digits, spaces or hyphens.");
  }
  if (RESERVED_BOT_SLUGS.includes(chatBotSlug(name))) throw new Error(RESERVED_BOT_NAME);
  return name;
}

/** At most this many people besides its owner may be allowed to prompt one Chat bot connection's gadget. */
export const MAX_CHAT_BOT_ASKERS = 50;

/** A bare Chat user ID (`123` of `users/123`). Never an email: an alias would never match the `users/{id}` a message's sender is named by. */
export const CHAT_ASKER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** Check a bare Chat user ID (see CHAT_ASKER_ID_RE), returning it unchanged. */
export function validateChatAskerId(id: string): string {
  if (!CHAT_ASKER_ID_RE.test(id)) throw new Error("Allowed askers must be Google Chat user IDs.");
  return id;
}

/**
 * The people a Chat bot connection's `askers` parameter allows to prompt its gadget besides its
 * owner, as sorted, distinct `users/{id}` names: none for an empty value. Refused when it names more
 * than MAX_CHAT_BOT_ASKERS, counting repeats, so that an oversized URL fails rather than shrinks.
 */
export function parseChatBotAskers(raw: string): string[] {
  if (raw === "") return [];
  const ids = raw.split(",");
  if (ids.length > MAX_CHAT_BOT_ASKERS) {
    throw new Error(`At most ${MAX_CHAT_BOT_ASKERS} people besides you can be allowed to prompt a Chat bot connection.`);
  }
  return [...new Set(ids.map(validateChatAskerId))].toSorted().map(id => `users/${id}`);
}

/** The conversation's joined people and apps other than the connected user, in Chat's order. */
async function otherParticipants(api: ChatApi, spaceName: string, selfId: string): Promise<ChatUser[]> {
  const others = new Map<string, ChatUser>();
  let pageToken: string | undefined;
  for (let page = 0; page < MEMBER_PAGES; page++) {
    const result = await api.listMembers(spaceName, pageToken ? { pageToken } : {});
    for (const membership of result.items) {
      if (membership.kind === "user" && membership.state === "joined" && membership.user.id !== selfId) {
        others.set(membership.user.id, membership.user);
      }
    }
    pageToken = result.nextPageToken;
    if (!pageToken) break;
  }
  return [...others.values()];
}
