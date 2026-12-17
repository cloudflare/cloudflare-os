// Shared internal UTF-8 byte-budget and displayability helpers for action-description and action-card.

// Characters a surface cannot show: NUL and the other C0 and C1 controls render as nothing or as a
// replacement glyph, except tab and line feed, which display as themselves. Default-ignorable code
// points (zero-width spaces, word joiners, the byte order mark, the bidirectional formatting
// characters and the like) render as nothing too, so `admin\u200B@x.com` reads as `admin@x.com`,
// and the bidi controls can reorder the text around them so it reads as something else.
const CONTROL_CHARS = "\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F";
const INVISIBLE_CHARS = `${CONTROL_CHARS}\\p{Default_Ignorable_Code_Point}`;

/** Matches any single C0/C1 control or default-ignorable invisible code point. */
export const INVISIBLE = new RegExp(`[${INVISIBLE_CHARS}]`, "u");
/** Global matcher for C0/C1 control and default-ignorable invisible code points. */
export const INVISIBLE_GLOBAL = new RegExp(`[${INVISIBLE_CHARS}]`, "gu");

/**
 * Matches invisible characters that belong to a valid rendered emoji sequence (ZWJ, presentation
 * selectors, keycap selectors, and RGI subdivision flag tags).
 */
export const EMOJI_INVISIBLES = new RegExp([
  "(?<=\\p{Extended_Pictographic}[\\uFE0F\\u{1F3FB}-\\u{1F3FF}]?)\\u200D(?=\\p{Extended_Pictographic})",
  "(?<=\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]",
  "(?<=[0-9#*])\\uFE0F(?=\\u20E3)",
  "(?<=\\u{1F3F4})\\u{E0067}\\u{E0062}" +
    "(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073})" +
    "\\u{E007F}",
].join("|"), "gu");

export const BIDI_CONTROLS = /\p{Bidi_Control}/gu;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function byteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

export function hasUndisplayable(text: string): boolean {
  return INVISIBLE.test(text.replace(EMOJI_INVISIBLES, ""));
}

export function hasInexactLineBreaks(text: string): boolean {
  return text.includes("\r") && /\r(?!\n)|(?<!\r)\n/.test(text);
}

function escapeInvisibleChar(char: string): string {
  return Array.from({ length: char.length }, (_, i) =>
    `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`).join("");
}

/**
 * Replaces invisible, control, and bidirectional formatting characters (other than those belonging
 * to valid emoji sequences) with visible `\uXXXX` escapes so a display preview never conceals
 * hidden characters.
 */
export function escapeDisplayableText(text: string): string {
  if (!hasUndisplayable(text)) return text;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(EMOJI_INVISIBLES)) {
    const start = match.index;
    out += text.slice(cursor, start).replace(INVISIBLE_GLOBAL, escapeInvisibleChar);
    out += match[0];
    cursor = start + match[0].length;
  }
  out += text.slice(cursor).replace(INVISIBLE_GLOBAL, escapeInvisibleChar);
  return out;
}

/**
 * Cuts `text` to at most `maxBytes` of UTF-8, on a code point boundary.
 * @returns The (possibly shortened) text and whether anything was removed.
 */
export function truncateToBytes(text: string, maxBytes: number):
    { text: string; truncated: boolean } {
  const bytes = encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return { text, truncated: false };
  let cut = Math.max(0, maxBytes);
  // A continuation byte is 10xxxxxx; step back to the start of the code point it belongs to.
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
  return { text: decoder.decode(bytes.subarray(0, cut)), truncated: true };
}
