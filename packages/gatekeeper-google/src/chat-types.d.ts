import type { RpcStub, RpcTarget } from "cloudflare:workers";

/**
 * A pagination cursor.
 *
 * Call `next()` repeatedly on the same RPC object and dispose it when finished. Drain it until
 * `next()` returns `null`; an empty array means only that this call made no visible progress.
 */
export interface Cursor<T> extends RpcTarget {
  /** The next batch, `[]` when more work remains, or `null` once exhausted. */
  next(): Promise<T[] | null>;
}

// ── Users and spaces ────────────────────────────────────────────────

/** A person or Chat app visible to the connected Google account. */
export type ChatUser = {
  /**
   * Stable opaque identity, such as `users/123`. Compare users by this, and pass it wherever a
   * method takes a user.
   */
  id: string;
  /** Display name, when Google Chat supplies one. Fall back to `id` when it is absent. */
  name?: string;
  /** Whether this identity is a person or a Chat app. */
  type: "human" | "app";
};

/** A person in the connected account's Google Workspace organization directory. */
export type ChatPerson = {
  /** Chat identity, such as `users/123`: the same `id` their messages' `sender` carries. */
  id: string;
  /** Display name, when the directory has one. */
  name?: string;
  /** Primary email address. */
  email: string;
};

/** The kind of Google Chat conversation. */
export type ChatSpaceType = "space" | "groupChat" | "directMessage";

/** The bot a Google Chat Bot connection makes of its gadget. */
export type ChatBotInfo = {
  /**
   * Stable opaque ID of this Chat bot connection. It changes whenever the connection is replaced,
   * which is how its conversation, listening mode, bot name, or allowlist changes.
   */
  connectionId: string;
  /** Display name of the deployment's Google Chat app, which people `@mention`, e.g. "Cloudflare OS". */
  appName: string;
  /** Display name this bot signs its reply cards with. */
  botName: string;
  /** The `slug:` prefix, without its colon, that addresses this bot directly in a conversation. Its hook registers the same slug. */
  slug: string;
  /**
   * In a room, whether the connection receives every message (`true`, Always listening) or only
   * `@mention`s (`false`). Omitted in a direct message, where every message goes to the bot.
   */
  listenAll?: boolean;
};

/** Metadata about a Google Chat space, group chat, or direct message. */
export type ChatSpaceInfo = {
  /** Opaque conversation ID, such as `spaces/AAAA1234`. */
  id: string;
  /**
   * Display name. Direct messages and most group chats have no name of their own:
   * `ChatSpace.getMetadata()` names them after their other participants (see `peer`), while
   * listings and lookups leave both absent.
   */
  name?: string;
  /**
   * For a direct message, the other participant. Present only in `ChatSpace.getMetadata()`
   * results, and only when Chat identifies exactly one other participant.
   */
  peer?: ChatUser;
  /** Browser URL for opening the conversation, when Google returns one. */
  url?: string;
  /** Kind of conversation. */
  type: ChatSpaceType;
  /**
   * Whether messages here are grouped into threads, which `listThreads()`, `getThread()`,
   * `ChatMessage.getThread()`, and `ChatMessage.reply()` require. Spaces, group chats, and direct
   * messages normally support threads; the exceptions are conversations Google keeps flat, such
   * as continuous meeting chat and some group chats created before 2022.
   */
  supportsThreads: boolean;
  /** Description of a named space, when one is set. */
  description?: string;
  /** When the space was created, when Google returns it. */
  createdAt?: Date;
  /** Time of the most recent activity, when Google returns it. */
  lastActiveAt?: Date;
  /**
   * Number of people who have directly joined, when Google returns it. `listMembers()` can
   * return more entries than this: it also lists Chat apps, invited members, and Google Groups.
   */
  memberCount?: number;
  /**
   * The bot this connection is. Present only in `ChatSpace.getMetadata()` results on a Google Chat
   * Bot connection, and omitted on ordinary user Chat connections.
   */
  bot?: ChatBotInfo;
};

/** A listing result: space metadata plus a capability for that space. */
export type ChatSpaceEntry = {
  /** Metadata for this result. */
  info: ChatSpaceInfo;
  /** Capability for reading and acting in this conversation. */
  space: ChatSpace;
};

/** Options for listing conversations. */
export type ChatListSpacesOptions = {
  /** Only list conversations of any of these types. Defaults to all of them. */
  spaceTypes?: ChatSpaceType[];
};

/** One membership in a space: a person or Chat app, or a Google Group. */
export type ChatMembership = {
  /** Opaque membership ID. */
  id: string;
  /** Current membership state. */
  state: "joined" | "invited" | "notMember";
  /** The member's role in the space. */
  role: "member" | "assistantManager" | "manager";
} & (
  | {
    kind: "user";
    /** The person or Chat app. */
    user: ChatUser;
  }
  | {
    kind: "group";
    /** The Google Group's resource name, such as `groups/123`. */
    groupId: string;
  }
);

// ── Messages ────────────────────────────────────────────────────────

/** Metadata for a file attached to a Chat message. */
export type ChatAttachmentInfo = {
  /** Opaque attachment ID. */
  id: string;
  /** Original filename. */
  filename: string;
  /** MIME media type, such as `application/pdf`. */
  mimeType: string;
  /** Whether the file was uploaded to Chat or linked from Google Drive. */
  source: "uploaded" | "drive";
  /** Google Drive file ID, present only for Drive-linked attachments. */
  driveFileId?: string;
  /** Whether `ChatAttachment.getContent()` can read this file. */
  readable: boolean;
};

/** A file to attach to a message you send. */
export type ChatAttachmentInput = {
  /**
   * The name Google Chat shows, with its extension, such as `report.png`. At most 255
   * characters, with no `/`, `\`, or control characters.
   */
  filename: string;
  /**
   * Media type, such as `image/png` or `application/pdf`, with no parameters. Google Chat shows
   * images inline in the conversation.
   */
  mimeType: string;
  /** Exact file bytes, not text or base64. At most 10 MiB (10,485,760 bytes). */
  content: ArrayBuffer;
};

/** What a message you send carries besides its text. */
export type ChatSendOptions = {
  /**
   * Files to attach: at most 10, totalling at most 20 MiB (20,971,520 bytes). With at least one,
   * the message's text may be empty. Google Chat refuses some file types, such as executables,
   * and then posts nothing.
   */
  attachments?: ChatAttachmentInput[];
};

/**
 * A link a Chat app's card opens, from a button, chip, image, or clickable text, or a link a
 * button under a message opens.
 */
export type ChatCardLink = {
  /** The button's or item's label, when it has one. */
  label?: string;
  /** The `http` or `https` URL it opens. */
  url: string;
};

/** An icon a Chat bot connection's card shows beside a heading, a field or a link. */
export type ChatCardIconName =
  | "open" | "calendar" | "doc" | "mail" | "link" | "code"
  | "issue" | "alert" | "check" | "clock" | "person" | "search";

/** How a link button looks: `outlined` (the default), `filled` in blue, or `borderless`. */
export type ChatPostLinkStyle = "outlined" | "filled" | "borderless";

/** A button under a Chat bot connection's message that opens a web page. */
export type ChatPostLink = {
  /** The button's label: 1 to 60 characters on one line. */
  label: string;
  /** The `https` URL it opens, at most 2,048 characters. */
  url: string;
  /**
   * The button's icon. Left out, an `outlined` button shows `open` and the other styles none;
   * `null` shows none.
   */
  icon?: ChatCardIconName | null;
  /** How the button looks; `outlined` when left out. */
  style?: ChatPostLinkStyle;
};

/** A bold line at the top of a Chat bot connection's message, such as an event's name. */
export type ChatPostHeading = {
  /** 1 to 120 characters on one line. */
  title: string;
  /** A smaller line under it: 1 to 160 characters on one line. */
  subtitle?: string;
  icon?: ChatCardIconName;
};

/** A labelled value in a Chat bot connection's message, such as "When" and "Tue 10:00". */
export type ChatPostField = {
  /**
   * 1 to 60 characters on one line, shown as a short label above `value`. Google Chat may cut a
   * long one short on a narrow card, so keep it brief.
   */
  label: string;
  /** 1 to 500 characters, shown as plain text; line breaks are kept. */
  value: string;
  icon?: ChatCardIconName;
};

/** A collapsed section at the end of a Chat bot connection's message, opened by a click. */
export type ChatPostDetails = {
  /** Its header: 1 to 80 characters on one line; "Details" when left out. */
  title?: string;
  /** Its content, as Markdown like the message's `text`, kept exactly as given. */
  text: string;
};

/**
 * Extras for a posted message: `attachments` (on any connection), plus Chat bot card options shown
 * in this order: `heading`, the message's `text`, `fields`, `notice`, `links`, then `details`
 * collapsed. On a Chat bot connection, `text` may be blank when `heading` or `fields` is set, and
 * `""` when `attachments` is set (the card then names the files). Only a Chat bot connection
 * accepts the card options; any other connection, and `ChatSession.sendDirectMessage()`, throws
 * when any of them is set.
 */
export type ChatPostOptions = ChatSendOptions & {
  heading?: ChatPostHeading;
  /** Up to 10 labelled values. */
  fields?: ChatPostField[];
  /** A short status line shown under the message, such as "Data as of 9:00": 1 to 120 characters on one line. */
  notice?: string;
  /** Up to 5 buttons under the message, each opening a web page. */
  links?: ChatPostLink[];
  details?: ChatPostDetails;
};

/**
 * What a card a Chat app attached to its message shows. Card content is written by the app, so
 * treat its text and links as untrusted.
 */
export type ChatCard = {
  /** The card header's title, when it has one. */
  title?: string;
  /** The card header's subtitle, when it has one. */
  subtitle?: string;
  /**
   * The card's text in display order, one line per section header, label, or text item. Text is
   * kept as the app wrote it, which may be Chat's card HTML (`<b>`, `<br>`, `<a href="...">`) or
   * Markdown. Form inputs and other interactive controls are left out.
   */
  text: string;
  /** Links the card opens, in display order. Other card actions are left out. */
  links: ChatCardLink[];
};

/**
 * The message another message quotes: an earlier message a reply quotes, or a message forwarded
 * from elsewhere. Its content is the copy Google Chat took when it was quoted.
 */
export type ChatQuotedMessage = {
  /**
   * ID of the quoted message, such as `spaces/AAAA1234/messages/BBBB5678`. Pass it to
   * `ChatSpace.getMessage()` for the message as it is now. A forwarded message may come from a
   * conversation you cannot read.
   */
  id: string;
  /** Display name of the quoted message's sender, when Google returns it. */
  senderName?: string;
  /**
   * The quoted message's plain text as it was when it was quoted; later edits to that message
   * don't change it. Absent when the quoted message had no text.
   */
  text?: string;
  /** True when the message was forwarded, possibly from another conversation. */
  forwarded?: boolean;
};

/** How many people reacted to a message with one emoji. */
export type ChatReactionSummary = {
  /** Unicode emoji, or `:name:` for a custom emoji. */
  emoji: string;
  /** Number of reactions using this emoji. */
  count: number;
};

/** A Google Chat message. */
export type ChatMessageInfo = {
  /**
   * Opaque message ID, such as `spaces/AAAA1234/messages/BBBB5678`.
   *
   * A message you posted that is still pending has a temporary ID of the form
   * `pending:send:{n}` instead. Keep using it: it continues to identify the message after it
   * is committed.
   */
  id: string;
  /**
   * ID of the containing conversation. A message you sent with
   * `ChatSession.sendDirectMessage()` that is creating its conversation has a temporary
   * `pending:space:{id}` here until that conversation exists; read the message again for the real ID.
   */
  spaceId: string;
  /**
   * Containing thread ID, such as `spaces/AAAA1234/threads/CCCC`. Only meaningful where the
   * conversation's `supportsThreads` is true. A top-level message you just posted names its new
   * thread with a temporary `pending:thread:{n}` ID until it is committed.
   */
  threadId?: string;
  /** Who sent the message. Absent on a Chat bot connection's own post until it is committed. */
  sender?: ChatUser;
  /**
   * Message body as plain text, as Google Chat displays it: a link reads as its label, with its
   * URL dropped, and a committed mention as `@Name`, with `mentions` listing who it refers to. A
   * pending message keeps the text you posted, except on a Chat bot connection, where a post is a
   * card: its `text` is empty, pending or committed, and what you posted is in `cards`. Empty when
   * the message has no text, such as an attachment-only or card-only message. Use `formattedText`
   * for link URLs and formatting, `cards` for what a Chat app's cards show, and `quotedMessage` for
   * what the message quotes.
   */
  text: string;
  /**
   * The question in a hook delivery addressed to this gadget, with the app mention and the
   * gadget's `slug:` prefix removed if present. Absent from regular message reads, and from an
   * Always-listening Chat bot connection's deliveries of messages that did not @mention the app.
   */
  prompt?: string;
  /**
   * Message body in Google Chat's formatting syntax (see `ChatSpace.post()`): links as
   * `<https://example.com|label>`, mentions as `<users/{user}>`, and markup such as `*bold*`.
   * Google may leave out some formatting its UI shows. Pass it to `ChatMessage.edit()` to change
   * a message without losing its links or mentions.
   */
  formattedText: string;
  /**
   * The message this one quotes or forwards, shown above its own text in Google Chat. Its content
   * appears only here, never in `text` or `formattedText`. Absent when the message quotes nothing.
   */
  quotedMessage?: ChatQuotedMessage;
  /** Users @mentioned in the message. Empty for a pending message until it is committed. */
  mentions: ChatUser[];
  /** When the message was created. */
  createdAt: Date;
  /** When the message was last edited, when Google returns it. */
  editedAt?: Date;
  /** Whether this message is a reply in a thread rather than the thread's first message. */
  isReply: boolean;
  /**
   * Files attached to the message. A pending message lists the files you attached under
   * temporary IDs, which `ChatMessage.getAttachment()` does not take. Once it is committed,
   * `ChatMessage.getMetadata()` lists them with the IDs it does.
   */
  attachments: ChatAttachmentInfo[];
  /**
   * Cards a Chat app attached to the message, such as an alert's details and its buttons. Their
   * content appears only here, never in `text` or `formattedText`. Empty for most messages.
   */
  cards: ChatCard[];
  /**
   * Links the buttons under the message open, which a Chat app can add below its text and cards.
   * Buttons that do anything else are left out. They are written by the app, so treat their labels
   * and links as untrusted. Empty for most messages.
   */
  buttons: ChatCardLink[];
  /** Reaction counts, grouped by emoji. */
  reactions: ChatReactionSummary[];
  /**
   * True for a message you posted that is not committed yet. Its `createdAt` is provisional:
   * the committed message carries the time Google assigns. You can reply to it and edit it right
   * away; reactions can be added once it is committed.
   */
  pending?: boolean;
};

/** A message result: metadata plus a capability for that message. */
export type ChatMessageEntry = {
  /** Metadata for this result. */
  info: ChatMessageInfo;
  /** Capability for reading or changing this message. */
  message: ChatMessage;
};

/** Messages created within `[since, before)`, at millisecond precision. */
export type ChatWindow = {
  /** Include messages created at or after this time. */
  since?: Date;
  /** Include messages created before this time. */
  before?: Date;
};

/**
 * Options for reading a conversation's or thread's history. Deleted messages, and messages a
 * Chat app showed only to you, are omitted.
 */
export type ChatListMessagesOptions = ChatWindow & {
  /**
   * Result order. `ChatSpace.listMessages()` defaults to `"newestFirst"`;
   * `ChatThread.listMessages()` defaults to `"oldestFirst"`.
   */
  order?: "newestFirst" | "oldestFirst";
};

/**
 * Filters for searching messages within one conversation. Every supplied field must match;
 * within a list-valued field, a message matches if it matches any entry.
 *
 * Search covers committed messages only: your pending posts and edits don't appear, and the
 * search index can lag recent edits and deletions by minutes. It never returns messages posted
 * by Chat apps, messages in direct messages with Chat apps, messages from blocked users,
 * messages a Chat app showed only to you, or messages in conversations you have muted. Use
 * `ChatSpace.listMessages()` when you need complete, current history for one conversation.
 *
 * Google rejects a search whose combined filters exceed 1,000 characters.
 */
export type ChatSpaceMessageSearch = ChatWindow & {
  /**
   * Words and "quoted phrases" the message must all contain, such as `budget "Q3 plan"`. Each
   * word or phrase is at most 500 characters; an unmatched `"` is an error.
   */
  text?: string;
  /** Only messages sent by any of these users, each `users/{user}` or an email address. */
  senders?: string[];
  /**
   * Only messages mentioning any of these users, each `users/{user}` or an email address;
   * `users/me` is you. Cannot be combined with `mentionsMe`.
   */
  mentions?: string[];
  /** Only messages that mention you. Cannot be combined with `mentions`. */
  mentionsMe?: boolean;
  /** Only messages with at least one attachment. */
  hasAttachment?: boolean;
  /** Only messages whose text contains at least one link. */
  hasLink?: boolean;
};

/**
 * Filters for searching across conversations, adding conversation selectors. Supply at least one.
 */
export type ChatMessageSearch = ChatSpaceMessageSearch & {
  /**
   * Only messages in any of these conversations, by `ChatSpaceInfo.id`. To search conversations
   * by name, find them with `ChatSession.searchSpaces()` first.
   */
  spaceIds?: string[];
  /**
   * Only messages you have not read. Your read state is yours alone, so only account-wide search
   * offers this; pass `spaceIds` to narrow it to one conversation.
   */
  unreadOnly?: boolean;
  /** Only messages in conversations of any of these types. */
  spaceTypes?: ChatSpaceType[];
};

/** One person's reaction to a message. */
export type ChatReaction = {
  /** Opaque reaction ID. */
  id: string;
  /** Unicode emoji, or `:name:` for a custom emoji. */
  emoji: string;
  /** Who reacted, when Google returns it. */
  user?: ChatUser;
};

/** A thread: a first message together with zero or more replies. */
export type ChatThreadInfo = {
  /**
   * Thread ID, such as `spaces/AAAA1234/threads/CCCC`, or a temporary `pending:thread:{n}` for
   * a thread whose first message is still pending.
   */
  id: string;
  /** ID of the containing conversation. */
  spaceId: string;
  /** The newest message; in `listThreads()` results, the newest within the listing's window. */
  latestMessage: ChatMessageInfo;
  /**
   * The thread's first message. Absent only when that message was deleted or is hidden from
   * you; the replies remain readable.
   */
  rootMessage?: ChatMessageInfo;
};

/** A discovered thread, its newest matching message, and access to the full thread. */
export type ChatThreadEntry = {
  /** Summary for this result. */
  info: ChatThreadInfo;
  /** Access to the whole thread, including messages outside the discovery window. */
  thread: ChatThread;
};

// ── Capability interfaces ───────────────────────────────────────────

/**
 * A session bound to the connected Google Chat account.
 *
 * Use this to find conversations and search across them, then use the `ChatSpace`
 * capabilities it returns to read and act inside one conversation.
 */
export interface ChatSession extends RpcTarget {
  /** Return the connected account's own Chat identity. */
  getCurrentUser(): Promise<ChatUser>;

  /**
   * List conversations the connected user has joined. Group chats and direct messages appear
   * only once they contain a message.
   */
  listSpaces(options?: ChatListSpacesOptions): Promise<Cursor<ChatSpaceEntry>>;

  /**
   * Find joined spaces whose display name matches `name`: at most 100, returned as one page.
   *
   * The text is matched token by token, case-insensitively, against the start of any word in the
   * name, so `proj rev` matches "Project review" but `ject` does not.
   * Only spaces are searched; group chats (even named ones) and direct messages are never
   * returned. Use {@link listSpaces} or {@link findDirectMessage} for those.
   */
  searchSpaces(name: string): Promise<Cursor<ChatSpaceEntry>>;

  /**
   * Open the existing direct message between the connected user and `user`, named
   * `users/{user}` or by email address. Returns `null` when no direct message exists or the
   * user cannot be found.
   */
  findDirectMessage(user: string): Promise<ChatSpaceEntry | null>;

  /**
   * Open a conversation, with its current metadata, by its ID (`spaces/AAAA1234` or bare
   * `AAAA1234`) or by a Google Chat link to it or to a message in it, from chat.google.com or
   * Chat in Gmail. Throws when the connected user cannot access it.
   */
  getSpace(idOrUrl: string): Promise<ChatSpaceEntry>;

  /**
   * Search messages across the conversations available to the connected user, newest first.
   *
   * See {@link ChatMessageSearch} for what search covers.
   */
  searchMessages(query: ChatMessageSearch): Promise<Cursor<ChatMessageEntry>>;

  /**
   * Find people in your Google Workspace organization's directory whose name or email address
   * starts with `query`, such as `ada` or `ada.lovelace@`. Contacts and people outside the
   * organization are never returned.
   */
  searchPeople(query: string): Promise<Cursor<ChatPerson>>;

  /**
   * Send a message to one person, in your direct message with them, or to several, in the group
   * chat with exactly them and you. Each person is `users/{user}` or an email address; leave
   * yourself out. At most 49 people. `text` is formatted as for `ChatSpace.post()`.
   *
   * When that conversation already exists the message goes there. Otherwise sending also creates
   * it. An email address must be in your organization's directory (see {@link searchPeople}); a
   * known `users/{user}` ID can also start one because Google accepts IDs only for people in the
   * same Workspace organization. Conversations with people outside your organization cannot be
   * started this way. A group chat that also holds anyone else, Chat apps and Google Groups
   * included, doesn't count, and if anyone joins it before the message is approved, nothing is
   * posted. A direct message isn't checked that way: a Chat app added to your direct message with
   * someone receives what you send there, files included.
   *
   * Until its conversation exists, a message that creates it has a temporary `spaceId`, and until
   * it is committed it can be edited but not replied to. `options.attachments` attaches files, as
   * for `ChatSpace.post()`.
   */
  sendDirectMessage(people: string[], text: string, options?: ChatSendOptions): Promise<ChatMessageEntry>;
}

/**
 * A session bound to one Google Chat space, group chat, or direct message: its messages,
 * threads, and members. Call `post()` to send a new message to it.
 *
 * A Chat bot connection (binding suggested as `GOOGLE_CHAT_BOT`) is also a `ChatSpace`. There,
 * `subscribeNewMessages()` delivers only messages that @mention the Cloudflare OS app (or are sent
 * to it in its direct message) and are addressed to this gadget, from anyone in the conversation
 * the connection allows to prompt it: everyone there, or only the connecting user and the people
 * they chose. Its replies are seen by everyone in the conversation, whoever asked, and who may
 * prompt it limits only hook delivery, not which messages reads return. `post()` and
 * `message.reply()` send as the app, as a card headed by the gadget's name (do not repeat the
 * gadget's name in your text or `heading`), with `text` rendered as Markdown and optional
 * `ChatPostOptions` (a heading, fields, a notice, link buttons and collapsed details).
 * `includeOwnMessages`, `ChatThread.subscribeNewMessages()`, `edit()`, and reactions throw on a
 * Chat bot connection. Answer with `message.reply()` when `info.threadId` is set and
 * `conversation.post()` otherwise (such as in 1:1 app DMs). The gatekeeper automatically shows and
 * updates a "Thinking..." / waiting status card while your gadget works, so do not post your own
 * placeholder reply. Reads use the connecting person's own access.
 *
 * When the user chose **Always listening** on the connect screen, `subscribeNewMessages()` instead
 * delivers every message those same people write in the conversation, not just @mentions, and no
 * status card is shown; see `ChatMessageHook` for how to handle that volume.
 */
export interface ChatSpace extends RpcTarget {
  /**
   * Return current metadata. For a direct message or unnamed group chat this also names the
   * conversation after its other participants, and identifies a direct message's `peer`.
   */
  getMetadata(): Promise<ChatSpaceInfo>;

  /**
   * Return the connected account's own Chat identity. On an ordinary connection this is the sender
   * of anything posted here; on a Chat bot connection this is the connecting owner (posts are sent
   * as the Cloudflare OS app).
   */
  getCurrentUser(): Promise<ChatUser>;

  /**
   * List messages in this conversation, newest first unless `order` says otherwise.
   *
   * Thread replies are interleaved with top-level messages by creation time; group by
   * `threadId`, or use {@link listThreads}, to follow individual threads.
   */
  listMessages(options?: ChatListMessagesOptions): Promise<Cursor<ChatMessageEntry>>;

  /**
   * Search messages in this conversation, newest first.
   *
   * See {@link ChatSpaceMessageSearch} for what search covers.
   */
  searchMessages(query: ChatSpaceMessageSearch): Promise<Cursor<ChatMessageEntry>>;

  /**
   * List threads with messages posted within the window, newest matching message first.
   * Includes zero-reply threads and older threads with new replies; each thread appears once.
   * Your pending posts appear ahead of committed history, with provisional timestamps. Edits
   * and reactions do not count as new messages. Throws when `supportsThreads` is false; use
   * {@link listMessages} there. At most 5,000 threads per cursor; use a narrower window if that
   * limit is reached.
   */
  listThreads(window?: ChatWindow): Promise<Cursor<ChatThreadEntry>>;

  /**
   * Get a thread in this conversation by its ID, including a temporary `pending:thread:{n}`,
   * with its current metadata. Throws if the thread is unavailable, belongs to another
   * conversation, or this conversation does not support threads.
   */
  getThread(id: string): Promise<ChatThreadEntry>;

  /**
   * Get a message by its ID, with its current metadata. Throws if it has been deleted, is
   * unavailable, or is outside this conversation.
   */
  getMessage(id: string): Promise<ChatMessageEntry>;

  /** List the people, Google Groups, and Chat apps in this conversation. */
  listMembers(): Promise<Cursor<ChatMembership>>;

  /**
   * Look up one member by `users/{user}` resource name or email address. Returns `null` when
   * that user is not a member or cannot be found.
   */
  findMember(user: string): Promise<ChatMembership | null>;

  /**
   * Post a top-level message to this conversation. Formatting depends on the connection kind:
   * - **Chat bot connection (`chat-app-space`):** posted as the Cloudflare OS app in a card headed
   *   by the gadget's name (do not repeat the gadget's name in `text` or `options.heading`).
   *   `text` is **Markdown** (`**bold**`, `*italic*`, `` `code` ``, `[label](https://...)`,
   *   lists; do not use `<url|label>`). `options` optionally adds `heading`, `fields`, `notice`,
   *   `links`, and collapsible `details` (see `ChatPostOptions`); `text` may be blank when
   *   `options.heading` or `options.fields` is set.
   * - **Ordinary connection (`chat-space`):** posted as the connected user using Google Chat's
   *   formatting syntax (`*bold*`, `_italic_`, `~strikethrough~`, `` `code` ``, ```` ``` ````,
   *   lines starting with `* ` or `- `, `<https://example.com|label>`, `<users/{user}>`,
   *   `<users/all>`; Markdown such as `**bold**` or `[label](url)` is not rendered). Passing card
   *   options (`heading`, `fields`, `notice`, `links`, `details`) throws on an ordinary connection.
   *
   * At most 32,000 bytes (including card JSON on a Chat bot connection).
   *
   * `options.attachments` attaches files, such as an image Google Chat shows inline; `text` may
   * then be `""` (on a Chat bot connection, the card then names the files).
   *
   * Where `supportsThreads` is true, the message starts a new thread; call
   * `entry.message.getThread()` to continue it. The returned entry describes the new message,
   * with its temporary ID until it is committed. On a Chat bot connection its `info.text` is empty
   * and `info.cards` holds what you posted, as when it is read back once committed.
   */
  post(text: string, options?: ChatPostOptions): Promise<ChatMessageEntry>;

  /**
   * Have `hook.receiveMessage()` called with each new message in this conversation, including
   * thread replies. On an ordinary connection, messages from others are delivered and
   * `options.includeOwnMessages` adds the connected user's own messages. On a Chat bot connection,
   * only messages addressed to this gadget (via @mention of the app or a direct message to it) by
   * people the connection allows to prompt it are delivered (including the connected user's own),
   * or, when it is Always listening, every message those people write, and passing
   * `options.includeOwnMessages` throws. The hook starts disabled, and nothing is
   * delivered until the user enables it. Every call creates a distinct hook, so subscribe once per
   * conversation or thread to watch.
   * `hook` must be a persistent stub that restores through a Gadget's `[restore]()` method: inside
   * an explicit Gadget setup RPC, create it with `await this.ctx.restore(params)`; from
   * `executeCode`, create it with `await env.MY_GADGET.rpc[restore](params)` (after `import {
   * restore } from "cloudflare:workers"`), as "Persistent Stubs and `ctx.restore()`" in your
   * instructions describes. Do not call `this.ctx.restore()` inside `receiveMessage()`, inside
   * `[restore]()`, or in `constructor` / `blockConcurrencyWhile()` (which can run on a hook
   * wake-up after eviction). The Gadget's `[restore]()` receives those `params` for every
   * delivery, so they can tell its subscriptions apart, as can each message's `spaceId` and
   * `threadId`. The restored target is a separate object; pass it what it needs from `[restore]()`,
   * such as `this`, the Gadget, to use its storage and methods.
   *
   * Throws if this deployment has not configured Google Chat hooks.
   *
   * @example
   * // server.js
   * import { DurableObject, RpcTarget, restore } from "cloudflare:workers";
   * export class Gadget extends DurableObject {
   *   async [restore](params) {
   *     if (params.type === "chat") return new StatusHook(params.name);
   *     if (params.type === "report") return new Reporter(params.callback);
   *     if (params.type === "chat-bot") return new BotHook();
   *     throw new TypeError(`Unknown restore type: ${params.type}`);
   *   }
   *   async setupBot() {
   *     // Subscribe once (no `options`; `includeOwnMessages` throws on a Chat bot connection):
   *     await this.env.GOOGLE_CHAT_BOT.subscribeNewMessages(
   *       await this.ctx.restore({ type: "chat-bot" }),
   *     );
   *   }
   * }
   * class StatusHook extends RpcTarget {
   *   constructor(name) {
   *     super();
   *     this.name = name;
   *   }
   *   async receiveMessage({ info, message }) {
   *     if (info.text?.includes("status?")) await message.reply(`${this.name}: all systems normal.`);
   *   }
   * }
   *
   * // Forwards each message to the chat that subscribed it. Pass on only `info`: `message` and
   * // `conversation` are live capabilities, which `self` cannot store.
   * class Reporter extends RpcTarget {
   *   constructor(callback) {
   *     super();
   *     this.callback = callback;
   *   }
   *   async receiveMessage({ info }) {
   *     await this.callback.newMessage(info);
   *   }
   * }
   * // Chat bot connection (`chat-app-space`, suggested binding `GOOGLE_CHAT_BOT`):
   * // - Read the question from `info.prompt ?? info.text ?? ""` (strips `@App` and `slug:`).
   * // - Reply in the thread when `info.threadId` is set, else `conversation.post()` (for 1:1 DMs).
   * // - Do NOT pass `includeOwnMessages` (throws on bot connections; owner @mentions already arrive).
   * // - `text` is Markdown; optionally pass `ChatPostOptions` (`heading`, `fields`, `notice`, `links`, `details`).
   * // - Never call `this.ctx.restore()` inside `receiveMessage()` (see `ChatMessageHook` for spawned-agent handoff).
   * // - Never interpolate raw caught `error.message` or stacks into a Chat reply; post a brief
   * //   generic failure message and log diagnostics with `console.error` (omitting chat text/secrets).
   * class BotHook extends RpcTarget {
   *   async receiveMessage({ info, message, conversation }) {
   *     const question = info.prompt ?? info.text ?? "";
   *     const text = `**Answered:** ${question}`;
   *     const options: ChatPostOptions = {
   *       fields: [{ label: "Status", value: "Healthy", icon: "check" }],
   *       notice: "Updated just now",
   *       links: [{ label: "Open dashboard", url: "https://example.com/status" }],
   *       details: { title: "Query", text: "    SELECT status FROM checks LIMIT 1" },
   *     };
   *     if (info.threadId) await message.reply(text, options);
   *     else await conversation.post(text, options);
   *   }
   * }
   * // Call `setupBot()` once from `executeCode` or the UI; do not call `ctx.restore()` in `constructor`.
   * // Or subscribe directly from `executeCode`:
   * // import { restore } from "cloudflare:workers";
   * // export default async function(self, env) {
   * //   await env.GOOGLE_CHAT_BOT.subscribeNewMessages(
   * //     await env.MY_GADGET.rpc[restore]({ type: "chat-bot" }),
   * //   );
   * // }
   *
   * // executeCode (ordinary `chat-space` connections): one hook per conversation, told apart by
   * // its params, and one that reports each ops message back to this chat through `self`.
   * // `standupHook`, `opsHook` and `reportHook` are persistent stubs for the params
   * // `{ type: "chat", name: "standup" }`, `{ type: "chat", name: "ops" }` and
   * // `{ type: "report", callback: self }`.
   * await env.STANDUP_CHAT.subscribeNewMessages(standupHook);
   * await env.OPS_CHAT.subscribeNewMessages(opsHook);
   * await env.OPS_CHAT.subscribeNewMessages(reportHook);
   */
  subscribeNewMessages(hook: RpcStub<ChatMessageHook>, options?: ChatSubscribeOptions): Promise<void>;
}

/**
 * A session bound to one thread: its first message, its replies, and future replies. Call
 * `post()` to reply in it.
 */
export interface ChatThread extends RpcTarget {
  /**
   * Return the thread's ID, first message, and newest message. Throws if no messages you can
   * see remain in the thread.
   */
  getMetadata(): Promise<ChatThreadInfo>;

  /**
   * Return the connected account's own Chat identity (the connecting owner on a Chat bot
   * connection, where posts are sent as the Cloudflare OS app).
   */
  getCurrentUser(): Promise<ChatUser>;

  /** Return the thread's first message, or `null` if it was deleted or is hidden from you. */
  getRootMessage(): Promise<ChatMessageEntry | null>;

  /** List this thread's messages, oldest first unless `order` says otherwise. */
  listMessages(options?: ChatListMessagesOptions): Promise<Cursor<ChatMessageEntry>>;

  /**
   * Reply in this thread (as the connected user, or as the Cloudflare OS app on a Chat bot
   * connection). `text` and `options` are as described on `ChatSpace.post()`. Fails rather than
   * starting a new thread.
   */
  post(text: string, options?: ChatPostOptions): Promise<ChatMessageEntry>;

  /**
   * As `ChatSpace.subscribeNewMessages()`, for replies in this thread only. Throws while the
   * thread's first message is still pending, and throws on a Chat bot connection (subscribe on the
   * `ChatSpace` instead).
   */
  subscribeNewMessages(hook: RpcStub<ChatMessageHook>, options?: ChatSubscribeOptions): Promise<void>;
}

/**
 * Access to one message in a Google Chat conversation and to its thread, but not to the rest
 * of the conversation.
 */
export interface ChatMessage extends RpcTarget {
  /**
   * Return the message's current sender, text, quoted message, mentions, timestamps, attachments,
   * cards, buttons, and reaction counts. Throws if it has been deleted.
   */
  getMetadata(): Promise<ChatMessageInfo>;

  /**
   * Return this message's thread, with its current metadata. Throws where the conversation's
   * `supportsThreads` is false.
   */
  getThread(): Promise<ChatThreadEntry>;

  /**
   * Reply in this message's thread (as the connected user, or as the Cloudflare OS app on a Chat
   * bot connection). `text` and `options` are as described on `ChatSpace.post()`. Throws where the
   * conversation's `supportsThreads` is false (including 1:1 app DMs); use `ChatSpace.post()`
   * there.
   */
  reply(text: string, options?: ChatPostOptions): Promise<ChatMessageEntry>;

  /**
   * Replace the text of one of your own messages, including one that is still pending. `text`
   * uses the formatting described on `ChatSpace.post()`; start from the message's
   * `formattedText`, not its `text`, to keep its links and mentions. Throws for anyone else's
   * message, and throws on a Chat bot connection.
   */
  edit(text: string): Promise<void>;

  /** List the individual reactions to this message. A pending message has none. */
  listReactions(): Promise<Cursor<ChatReaction>>;

  /**
   * React to this message as the connected user with one Unicode emoji. Throws while the
   * message is still pending, and throws on a Chat bot connection.
   */
  addReaction(emoji: string): Promise<void>;

  /** Remove the connected user's own reaction with this Unicode emoji. Throws on a Chat bot connection. */
  removeReaction(emoji: string): Promise<void>;

  /**
   * Get one of this message's attachments by its `ChatAttachmentInfo.id`, for reading its
   * content. Throws if the message has no such attachment.
   */
  getAttachment(id: string): Promise<ChatAttachment>;
}

/** Read access to one file attached to a Chat message. */
export interface ChatAttachment extends RpcTarget {
  /** Return the attachment's filename, media type, source, and readability. */
  getMetadata(): Promise<ChatAttachmentInfo>;

  /**
   * Read the file's content.
   *
   * Check `ChatAttachmentInfo.readable` first: this throws for a Drive-linked attachment,
   * which must be read through a Google Drive connection instead, and for content above the
   * 25 MiB safe-read limit.
   */
  getContent(): Promise<ArrayBuffer>;
}

/** What `subscribeNewMessages()` delivers. */
export type ChatSubscribeOptions = {
  /**
   * Also deliver each message the connected user writes in Google Chat, whose sender is the user
   * `getCurrentUser()` returns, so that they can address the Gadget there. Off by default. Messages
   * sent as the connected account through this API, by you or any Gadget, are never delivered, so a
   * hook never receives its own replies.
   *
   * Not available on a Chat bot connection (setting this throws): on a Chat bot connection, the
   * connected user's own @mentions and app DMs are already delivered.
   */
  includeOwnMessages?: boolean;
};

/** A new message delivered to a `ChatMessageHook`, with what the hook watches. */
export type ChatNewMessageEntry = ChatMessageEntry & {
  /**
   * The `ChatSpace` or `ChatThread` whose `subscribeNewMessages()` created the hook. Use it to
   * read around the message, or to post where the conversation has no threads and
   * `message.reply()` throws.
   */
  conversation: ChatSpace | ChatThread;
};

/** Implemented by a gadget to receive new messages; see `ChatSpace.subscribeNewMessages()`. */
export interface ChatMessageHook {
  /**
   * Called with each new message. `entry.message` can read it in full and reply, and
   * `entry.conversation` reaches the rest of what the hook watches; writes through either are
   * queued for approval, and both are released when this call returns. A message may arrive more
   * than once or out of order, so key any work on `entry.info.id` to keep it idempotent; one this
   * throws for is retried with backoff, eight attempts in all. Disabling the hook ends its retries.
   *
   * On a Chat bot connection, the gatekeeper already posts and updates a "Thinking..." / waiting
   * status card for each question, so post only the real answer (not a placeholder). For slow
   * background work (such as calling a spawned agent), `await` durable queueing of the work (for
   * example, awaiting the callable agent call, which resolves as soon as queued, or scheduling an
   * alarm) before returning from `receiveMessage()` -- do not leave unawaited promises -- and
   * later answer on the same Chat bot connection via
   * `(await env.GOOGLE_CHAT_BOT.getMessage(messageId)).message.reply(...)` when the passed
   * `threadId` is set (required to settle that specific question's status; `ChatThread.post()`
   * does not carry `messageId`), or `env.GOOGLE_CHAT_BOT.post(...)` otherwise (in unthreaded
   * conversations, `post()` settles waiting statuses on that connection). Do not call `this.ctx.restore()` inside
   * `receiveMessage()` to mint per-message callbacks: either configure the spawner with the same
   * Chat bot connection and pass plain `{ messageId: info.id, threadId: info.threadId, question }`,
   * or mint one reusable reply callback stub once during setup (so the callback posts via the
   * gadget's own `GOOGLE_CHAT_BOT` binding) and pass those plain IDs alongside it. Do not expose
   * raw caught `error.message` in Chat replies; send a brief generic failure message and log
   * diagnostics with `console.error` (omitting chat text and secrets).
   *
   * On an **Always listening** Chat bot connection this is called for every message people write in
   * the conversation, and most are not meant for the gadget:
   * - Return without posting to ignore a message. That is the normal outcome, and nobody is told.
   * - Filter cheaply first: check keywords, a pattern, or a small classifier on `info.text` before
   *   any slower or costlier work. A busy room can mean hundreds of calls a day, so never start an
   *   agent or a large model for each one.
   * - `info.prompt` is set only when someone addressed the gadget through an @mention of the app.
   *   Always answer those; treat any other message as overheard, and when unsure, stay silent.
   * - `info.isReply` and `info.threadId` tell a thread's follow-up from a new topic. Answer in the
   *   thread with `message.reply()` when `info.threadId` is set.
   * - No status card is shown, so nobody sees that the gadget is working on an answer. Messages
   *   from Chat apps are never delivered, and one that waited too long to be delivered is dropped.
   */
  receiveMessage(entry: ChatNewMessageEntry): Promise<void>;
}
