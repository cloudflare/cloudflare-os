// The cards the Cloudflare OS Chat app writes (Google Chat `cardsV2`): a gadget's replies, the
// status of a question it is answering, and the app's own messages (connect this space, the help
// list, and the "which gadget is this for?" picker). Pure, so Node tests can load it.
//
// A card's `textParagraph` is HTML unless it says `textSyntax: "MARKDOWN"`, and `decoratedText`'s
// `text` and a section's `header` are always HTML, so anything interpolated into those is escaped
// (escapeCardHtml) unless it is meant as Markdown, as a gadget's reply is. Header titles, the top
// and bottom labels of a `decoratedText`, chip labels and button texts are plain.

import type { Addressable, DenialScope } from "./chat-addressing";
import { MAX_CHAT_MESSAGE_BYTES } from "./chat-api";
import type {
  ChatCardIconName, ChatPostDetails, ChatPostField, ChatPostHeading, ChatPostLink, ChatPostLinkStyle, ChatPostOptions,
} from "./chat-types";

// --- cardsV2 shapes (the parts this app writes) ---

export type ChatCardColor = { red: number; green: number; blue: number; alpha?: number };
export type ChatCardIcon = { materialIcon: { name: string } };
export type ChatCardOnClick =
  | { openLink: { url: string } }
  | { action: { function: string; parameters?: { key: string; value: string }[] } };
export type ChatCardButton = {
  text: string;
  icon?: ChatCardIcon;
  type?: "OUTLINED" | "FILLED" | "FILLED_TONAL" | "BORDERLESS";
  color?: ChatCardColor;
  disabled?: boolean;
  onClick: ChatCardOnClick;
};
export type ChatCardChip = { label: string; icon?: ChatCardIcon; disabled?: boolean; onClick?: ChatCardOnClick };
export type ChatCardWidget =
  | { textParagraph: { text: string; textSyntax?: "HTML" | "MARKDOWN" } }
  | { decoratedText: {
    text: string; startIcon?: ChatCardIcon; topLabel?: string; bottomLabel?: string; wrapText?: boolean;
  } }
  | { buttonList: { buttons: ChatCardButton[] } }
  | { chipList: { chips: ChatCardChip[] } };
export type ChatCardSection = {
  header?: string; collapsible?: boolean; uncollapsibleWidgetsCount?: number; widgets: ChatCardWidget[];
};
export type ChatCardV2 = {
  cardId: string;
  card: { header?: { title: string; subtitle?: string }; sections: ChatCardSection[] };
};
/** A message of cards, with the plain text Chat shows where cards can't be (notifications, previews). */
export type ChatAppCard = { cardsV2: ChatCardV2[]; fallbackText: string };

// --- Limits ---

export const MAX_POST_LINKS = 5;
export const MAX_LINK_LABEL_CHARS = 60;
export const MAX_LINK_URL_CHARS = 2048;
export const MAX_NOTICE_CHARS = 120;
export const MAX_HEADING_TITLE_CHARS = 120;
export const MAX_HEADING_SUBTITLE_CHARS = 160;
export const MAX_POST_FIELDS = 10;
export const MAX_FIELD_LABEL_CHARS = 60;
export const MAX_FIELD_VALUE_CHARS = 500;
export const MAX_DETAILS_TITLE_CHARS = 80;
/** At most this many gadgets are offered as buttons; more are listed by `slug:` instead. */
export const MAX_PICKER_BUTTONS = 10;
/** How much of a reply a card's fallback text repeats. */
const MAX_FALLBACK_CHARS = 200;

// Labels and notices must be one line of visible text; U+2028 and U+2029 end a line too.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
// A field's value may span lines, but only by line feeds.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_BUT_LF = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;
// Runs of white space and control characters, which a question's excerpt shows as one space.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const BLANK_RUNS = /[\s\u0000-\u001f\u007f-\u009f]+/g;
/** How much of a question its picker repeats. */
const MAX_PICKER_EXCERPT_CHARS = 80;
const icon = (name: string): ChatCardIcon => ({ materialIcon: { name } });
/** Google's blue, for a filled button. */
const GOOGLE_BLUE: ChatCardColor = { red: 0.043, green: 0.341, blue: 0.816 };

/** The Material icon each of a gadget's icon names shows. */
const CARD_ICONS: Readonly<Record<ChatCardIconName, string>> = {
  open: "open_in_new",
  calendar: "calendar_today",
  doc: "description",
  mail: "mail",
  link: "link",
  code: "code",
  issue: "bug_report",
  alert: "warning",
  check: "check_circle",
  clock: "schedule",
  person: "person",
  search: "search",
};
const LINK_STYLES: readonly ChatPostLinkStyle[] = ["outlined", "filled", "borderless"];
const BUTTON_TYPES = { outlined: "OUTLINED", filled: "FILLED", borderless: "BORDERLESS" } as const;

/** `text` safe to put in a card's HTML text. */
export function escapeCardHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/**
 * Whether `text` has more than `max` characters, by code point. A code point is at most two UTF-16
 * code units, so a string longer than twice that is not spread to count them.
 */
const tooLong = (text: string, max: number) => text.length > max && (text.length > max * 2 || [...text].length > max);

/** At most `max` characters of `text`, by code point, marked when cut. */
function truncate(text: string, max: number): string {
  // The first `max - 3` code points lie within the first `max * 2` code units.
  return tooLong(text, max) ? `${Array.from(text.slice(0, max * 2)).slice(0, max - 3).join("")}...` : text;
}

/** One line of plain text: trimmed, non-empty, at most `max` characters, else `error`. */
function line(value: unknown, max: number, error: string): string {
  if (typeof value !== "string") throw new Error(error);
  const trimmed = value.trim();
  if (!trimmed || tooLong(trimmed, max) || CONTROL.test(trimmed)) throw new Error(error);
  return trimmed;
}

/** One of `CARD_ICONS`' names, else an error; own keys only, so `constructor` is no icon. */
function cardIcon(value: unknown): ChatCardIconName {
  if (typeof value !== "string" || !Object.hasOwn(CARD_ICONS, value)) {
    throw new Error(`An icon must be one of ${Object.keys(CARD_ICONS).join(", ")}.`);
  }
  return value as ChatCardIconName;
}

/** `value` as an object to read options from, else `error`. */
function object(value: unknown, error: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(error);
  return value as Record<string, unknown>;
}

/** A gadget's card options as validatePostOptions() answers them. */
export type ChatCardPostOptions = Omit<ChatPostOptions, "attachments">;

/**
 * Check a gadget's card options (see `ChatPostOptions`), answering them normalized: trimmed (all
 * but `details.text`, kept as given), a field's line breaks as `\n`, each URL as `URL` writes it,
 * and no empty list. What is far too long is refused before it is normalized.
 */
export function validatePostOptions(options?: ChatPostOptions): ChatCardPostOptions {
  if (options === undefined || options === null) return {};
  if (typeof options !== "object") throw new Error("Post options must be an object.");
  const { heading, fields, notice, links, details } = options;
  const result: ChatCardPostOptions = {};
  if (heading !== undefined) {
    const { title, subtitle, icon: name } = object(heading, "heading must be an object.");
    result.heading = {
      title: line(title, MAX_HEADING_TITLE_CHARS,
        `A heading's title must be 1 to ${MAX_HEADING_TITLE_CHARS} characters on one line.`),
      ...(subtitle !== undefined ? { subtitle: line(subtitle, MAX_HEADING_SUBTITLE_CHARS,
        `A heading's subtitle must be 1 to ${MAX_HEADING_SUBTITLE_CHARS} characters on one line.`) } : {}),
      ...(name !== undefined ? { icon: cardIcon(name) } : {}),
    };
  }
  if (fields !== undefined) {
    if (!Array.isArray(fields)) throw new Error("fields must be a list.");
    if (fields.length > MAX_POST_FIELDS) throw new Error(`A message can have at most ${MAX_POST_FIELDS} fields.`);
    const checked = fields.map((field: unknown): ChatPostField => {
      const { label, value, icon: name } = object(field, "A field must be an object.");
      // A character is at most two code units, a CRLF line break included.
      const raw = typeof value === "string" ? value.trim() : "";
      const text = raw.length > MAX_FIELD_VALUE_CHARS * 2 ? "" : raw.replace(/\r\n?/g, "\n");
      if (!text || tooLong(text, MAX_FIELD_VALUE_CHARS) || CONTROL_BUT_LF.test(text)) {
        throw new Error(`A field's value must be 1 to ${MAX_FIELD_VALUE_CHARS} characters, ` +
          "with no control characters but line breaks.");
      }
      return {
        label: line(label, MAX_FIELD_LABEL_CHARS, `A field's label must be 1 to ${MAX_FIELD_LABEL_CHARS} characters on one line.`),
        value: text,
        ...(name !== undefined ? { icon: cardIcon(name) } : {}),
      };
    });
    if (checked.length > 0) result.fields = checked;
  }
  if (notice !== undefined) {
    result.notice = line(notice, MAX_NOTICE_CHARS, `A notice must be 1 to ${MAX_NOTICE_CHARS} characters on one line.`);
  }
  if (links !== undefined) {
    if (!Array.isArray(links)) throw new Error("links must be a list.");
    if (links.length > MAX_POST_LINKS) throw new Error(`A message can have at most ${MAX_POST_LINKS} links.`);
    const checked = links.map((link: unknown): ChatPostLink => {
      const { label, url, icon: name, style } = (typeof link === "object" && link !== null ? link : {}) as Partial<ChatPostLink>;
      const text = line(label, MAX_LINK_LABEL_CHARS,
        `A link's label must be 1 to ${MAX_LINK_LABEL_CHARS} characters on one line.`);
      const raw = typeof url === "string" ? url.trim() : "";
      // Measured as sent: the URL as normalized, percent-encoding and all; one far too long as given isn't parsed.
      const href = raw.length <= MAX_LINK_URL_CHARS && URL.canParse(raw) ? new URL(raw) : undefined;
      if (href?.protocol !== "https:" || href.href.length > MAX_LINK_URL_CHARS) {
        throw new Error(`A link must be an https URL of at most ${MAX_LINK_URL_CHARS} characters.`);
      }
      if (style !== undefined && !LINK_STYLES.includes(style)) {
        throw new Error(`A link's style must be "outlined", "filled" or "borderless".`);
      }
      return {
        label: text, url: href.href,
        ...(name !== undefined ? { icon: name === null ? null : cardIcon(name) } : {}),
        ...(style !== undefined ? { style } : {}),
      };
    });
    if (checked.length > 0) result.links = checked;
  }
  if (details !== undefined) {
    const { title, text } = object(details, "details must be an object.");
    // Its text is Markdown kept as given, so that indented code keeps its indentation.
    if (typeof text !== "string" || text.trim().length === 0) throw new Error("Details need some text.");
    // Each code unit is at least a byte as sent, so a longer text can't fit, and is not encoded to tell.
    if (text.length > MAX_CHAT_MESSAGE_BYTES) throw new Error(`A Chat message must be at most ${MAX_CHAT_MESSAGE_BYTES} bytes.`);
    result.details = {
      ...(title !== undefined ? { title: line(title, MAX_DETAILS_TITLE_CHARS,
        `A details title must be 1 to ${MAX_DETAILS_TITLE_CHARS} characters on one line.`) } : {}),
      text,
    };
  }
  return result;
}

/**
 * The Workshop's address, for the "Connect a gadget" button: `override` (`WORKSHOP_URL`), else the
 * origin of `baseUrl` where the instance's router serves this gatekeeper under `/gatekeeper/{name}`,
 * as it serves the Workshop at its root; an `https` URL, else no address (Chat opens an `http`
 * link as `https`, which a local Workshop does not serve).
 */
export function workshopUrlFor(override: string | undefined, baseUrl: string): string | undefined {
  const base = URL.canParse(baseUrl) ? new URL(baseUrl) : undefined;
  const value = override?.trim() ||
    (base && /^\/gatekeeper\/[^/]+\/?$/.test(base.pathname) ? base.origin : undefined);
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" ? url.href : undefined;
}

/** Whether the message fits Chat's size limit. */
const cardFits = (card: ChatAppCard) =>
  new TextEncoder().encode(JSON.stringify(card)).byteLength <= MAX_CHAT_MESSAGE_BYTES;

/** Throw unless the message fits Chat's size limit. */
export function requireCardFits(card: ChatAppCard): void {
  if (!cardFits(card)) {
    throw new Error(`A Chat message must be at most ${MAX_CHAT_MESSAGE_BYTES} bytes.`);
  }
}

// --- Cards ---

/**
 * A gadget's reply: headed by its name and its owner's, then its heading, its `text` as Markdown
 * (none when blank), its fields, notice and links, and its details in a second section, collapsed.
 */
export function botReplyCard({ displayName, ownerName, text, heading, fields, notice, links, details, files }: {
  displayName: string; ownerName?: string; text: string; heading?: ChatPostHeading;
  fields?: readonly ChatPostField[]; notice?: string; links?: readonly ChatPostLink[]; details?: ChatPostDetails;
  /** The names of the files posted with it. */
  files?: readonly string[];
}): ChatAppCard {
  const widgets: ChatCardWidget[] = [];
  if (heading) {
    widgets.push({ decoratedText: {
      ...(heading.icon ? { startIcon: icon(CARD_ICONS[heading.icon]) } : {}),
      text: `<b>${escapeCardHtml(heading.title)}</b>`,
      ...(heading.subtitle ? { bottomLabel: heading.subtitle } : {}),
      wrapText: true,
    } });
  }
  const blank = text.trim().length === 0;
  if (!blank) widgets.push({ textParagraph: { text, textSyntax: "MARKDOWN" } });
  for (const field of fields ?? []) {
    widgets.push({ decoratedText: {
      ...(field.icon ? { startIcon: icon(CARD_ICONS[field.icon]) } : {}),
      topLabel: field.label,
      text: escapeCardHtml(field.value).replaceAll("\n", "<br>"),
      wrapText: true,
    } });
  }
  if (notice) widgets.push({ chipList: { chips: [{ label: notice, icon: icon("schedule"), disabled: true }] } });
  // Files alone still need a widget, since Chat refuses an empty section: one naming them.
  const filesOnly = blank && !heading && !fields?.length && files?.length ? files : undefined;
  if (filesOnly) {
    widgets.unshift({ decoratedText: {
      startIcon: icon("attach_file"),
      topLabel: filesOnly.length === 1 ? "Attached file" : `${filesOnly.length} attached files`,
      text: escapeCardHtml(filesOnly.join(", ")), wrapText: true,
    } });
  }
  if (links?.length) {
    widgets.push({ buttonList: { buttons: links.map(link => {
      const style = link.style ?? "outlined";
      const name = link.icon === undefined ? (style === "outlined" ? "open" : undefined) : link.icon ?? undefined;
      return {
        text: link.label,
        ...(name ? { icon: icon(CARD_ICONS[name]) } : {}),
        type: BUTTON_TYPES[style],
        ...(style === "filled" ? { color: GOOGLE_BLUE } : {}),
        onClick: { openLink: { url: link.url } },
      };
    }) } });
  }
  const sections: ChatCardSection[] = [{ widgets }];
  if (details) {
    sections.push({
      header: escapeCardHtml(details.title ?? "Details"),
      collapsible: true,
      uncollapsibleWidgetsCount: 0,
      widgets: [{ textParagraph: { text: details.text, textSyntax: "MARKDOWN" } }],
    });
  }
  // Chat shows the fallback text as it is, in notifications too, so a blank text, or one with a
  // Markdown link (whose destination, perhaps a signed URL, has no place there), gives way to the
  // heading, else the first field, else the files, else a pointer to the message.
  const replaced = blank || text.includes("](");
  let summary: string;
  if (replaced && heading) summary = heading.subtitle ? `${heading.title} - ${heading.subtitle}` : heading.title;
  else if (replaced && fields?.length) summary = `${fields[0].label}: ${fields[0].value}`;
  else if (filesOnly) summary = filesOnly.join(", ");
  else if (replaced) summary = "Open Google Chat to read this message";
  else summary = text;
  return {
    cardsV2: [{ cardId: "bot-reply", card: {
      header: { title: displayName, ...(ownerName ? { subtitle: `${ownerName}'s gadget` } : {}) },
      sections,
    } }],
    fallbackText: truncate(`${displayName}: ${summary}`, MAX_FALLBACK_CHARS),
  };
}

/** Where a question to a gadget stands, headed by the gadget's name when known. */
export function botStatusCard({ displayName, text, waitingChip }: {
  displayName?: string; text: string; waitingChip?: boolean;
}): ChatAppCard {
  const widgets: ChatCardWidget[] = [{ textParagraph: { text: escapeCardHtml(text) } }];
  if (waitingChip) {
    widgets.push({ chipList: { chips: [{ label: "Waiting for approval", icon: icon("schedule"), disabled: true }] } });
  }
  return {
    cardsV2: [{ cardId: "bot-status", card: {
      ...(displayName !== undefined ? { header: { title: displayName } } : {}),
      sections: [{ widgets }],
    } }],
    // Not what it says, since a status card's text is changed in place and its fallback can't be.
    fallbackText: displayName !== undefined ? `${displayName}: Open Google Chat for question status` : "Open Google Chat for question status",
  };
}

const HOW_TO_CONNECT = "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";

/**
 * How to connect a gadget here: on the app being added (`greet`) or asked where nothing is
 * connected (`notConnected`), with a button to the Workshop when its address is known.
 */
export function connectSpaceCard({ context, workshopUrl }: {
  context: "greet" | "notConnected"; workshopUrl?: string;
}): ChatAppCard {
  const why = context === "greet"
    ? "Hi, I'm Cloudflare OS. No gadget is connected to this conversation yet."
    : "No gadget is connected to this conversation yet.";
  const label = `${why} ${HOW_TO_CONNECT}`;
  // Not as the heading's bottom label, which Chat cuts to one line.
  const widgets: ChatCardWidget[] = [
    { decoratedText: { startIcon: icon("link"), text: "<b>Connect this space</b>", wrapText: true } },
    { textParagraph: { text: escapeCardHtml(label) } },
  ];
  if (workshopUrl !== undefined) {
    widgets.push({ buttonList: { buttons: [{
      text: "Connect a gadget", type: "FILLED", color: GOOGLE_BLUE, onClick: { openLink: { url: workshopUrl } },
    }] } });
  }
  return {
    cardsV2: [{ cardId: "connect-space", card: { sections: [{ widgets }] } }],
    fallbackText: label,
  };
}

/**
 * Ask which gadget the question `question` is for, under `title`, repeating the start of it so
 * that the asker can tell which of their questions it is, one button per gadget. Each click calls
 * `actionUrl`, the app's endpoint (an HTTP add-on's card actions name the URL to call), with
 * `action: pickBot`, the pick, and the gadget's connection as its parameters.
 */
export function gadgetPickerCard({ pickId, candidates, actionUrl, question, title = "Which gadget is this for?" }: {
  pickId: string; candidates: readonly { connectionId: string; displayName: string }[]; actionUrl: string;
  question: string; title?: string;
}): ChatAppCard {
  const excerpt = truncate(question.replace(BLANK_RUNS, " ").trim(), MAX_PICKER_EXCERPT_CHARS);
  return {
    cardsV2: [{ cardId: "gadget-picker", card: { sections: [{ widgets: [
      { textParagraph: { text: escapeCardHtml(title) } },
      ...(excerpt ? [{ textParagraph: { text: `<i>${escapeCardHtml(excerpt)}</i>` } }] : []),
      { buttonList: { buttons: candidates.map(candidate => ({
        text: candidate.displayName, type: "OUTLINED" as const,
        onClick: { action: { function: actionUrl, parameters: [
          { key: "action", value: "pickBot" },
          { key: "pickId", value: pickId },
          { key: "connectionId", value: candidate.connectionId },
        ] } },
      })) } },
    ] }] } }],
    fallbackText: `${title} ${candidates.map(candidate => candidate.displayName).join(", ")}`,
  };
}

/**
 * The picker once it is answered or can no longer be: `text`, as Markdown, in place of its
 * buttons. Only cards, since a click's answer updates only the clicked message's cards.
 */
export function gadgetPickerResolvedCard(text: string): Pick<ChatAppCard, "cardsV2"> {
  return {
    cardsV2: [{ cardId: "gadget-picker", card: { sections: [{ widgets: [
      { textParagraph: { text, textSyntax: "MARKDOWN" } },
    ] }] } }],
  };
}

/**
 * Tell an asker that they may not prompt the gadget their message was for (`gadget`), or any gadget
 * here (`none`), naming none, so that it says nothing of who may.
 */
export function accessDeniedCard(scope: DenialScope): ChatAppCard {
  const text = scope === "none"
    ? "You don't have access to any gadgets in this conversation."
    : "You can't prompt that gadget.";
  return {
    // Fixed text with nothing HTML would read as markup.
    cardsV2: [{ cardId: "access-denied", card: { sections: [{ widgets: [{ textParagraph: { text } }] }] } }],
    fallbackText: text,
  };
}

/**
 * Tell whoever @mentioned the app where every gadget they may prompt is Always listening that
 * those needed no @mention, and how to ask one alone.
 */
export function alwaysListeningCard(): ChatAppCard {
  const text = "No @mention gadgets are available to you here. Always-listening gadgets already see messages automatically, " +
    "without an @mention. To address one directly, mention me and start your message with its `slug:`.";
  return {
    cardsV2: [{ cardId: "always-listening", card: { sections: [{ widgets: [
      { textParagraph: { text, textSyntax: "MARKDOWN" } },
    ] }] } }],
    fallbackText: text,
  };
}

const ADDRESSEE_FOOTER = "Mention me and start your message with one of these.";
const LISTENER_FOOTER = "These see messages here without an @mention, and may not reply. To address one directly, " +
  "mention me and start your message with one of these.";

/**
 * The gadgets answering here, each by the `slug:` that addresses it, under `title`, those that are
 * Always listening, `listeners`, apart: as many as fit in one message, then how many more there are.
 */
export function gadgetHelpCard(candidates: readonly Addressable[], title = "Gadgets in this conversation",
                               listeners: readonly Addressable[] = []): ChatAppCard {
  const groups = [
    { header: listeners.length > 0 ? "When @mentioned" : undefined, gadgets: candidates, footer: ADDRESSEE_FOOTER },
    { header: "Always listening", gadgets: listeners, footer: LISTENER_FOOTER },
  ].filter(({ gadgets }) => gadgets.length > 0).map(({ gadgets, ...group }) =>
    ({ ...group, lines: gadgets.map(gadget => `\`${gadget.slug}:\` ${gadget.displayName}`) }));
  const fallbackText = truncate([`${title}:`, ...groups.flatMap(({ header, lines, footer }) =>
    [...(header ? [`${header}:`] : []), ...lines, footer])].join("\n"), MAX_FALLBACK_CHARS);
  const card = (shown: number): ChatAppCard => {
    let left = shown;
    const sections = groups.map(({ header, lines, footer }): ChatCardSection => {
      const entries = lines.slice(0, left).map(entry => `- ${entry}`);
      left -= entries.length;
      if (entries.length < lines.length) entries.push(`...and ${lines.length - entries.length} more.`);
      return { ...(header ? { header } : {}), widgets: [
        { textParagraph: { text: entries.join("\n"), textSyntax: "MARKDOWN" } },
        { textParagraph: { text: footer } },
      ] };
    });
    return { cardsV2: [{ cardId: "gadget-help", card: { header: { title }, sections } }], fallbackText };
  };
  const total = candidates.length + listeners.length;
  const all = card(total);
  if (cardFits(all)) return all;
  // Otherwise the most lines that fit, found by halving.
  let low = 0;
  let high = total - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (cardFits(card(mid))) low = mid;
    else high = mid - 1;
  }
  return card(low);
}
