/**
 * Focus reporting for a `main(gadget, host)` UI: the shape of `GadgetHost` and `GadgetFocus` as
 * the Workshop defines them (`@gadgets/workshop-shared/gadget-ui`, restated here because a library
 * imports nothing from npm), the text helpers that build a label the host will accept, and a
 * reporter that sends a gadget's current spot to the host only when it changed.
 */

/** The longest `GadgetFocus.anchor` a host accepts, in characters. */
export const MAX_FOCUS_ANCHOR_LENGTH = 256;

/** The longest `GadgetFocus.label` a host accepts, in characters. */
export const MAX_FOCUS_LABEL_LENGTH = 120;

/** The longest `GadgetFocus.context` a host accepts, in characters. */
export const MAX_FOCUS_CONTEXT_LENGTH = 2000;

/**
 * A spot in the gadget's UI: `anchor` identifies it in a form only the gadget reads back (stable
 * ids, not positions), `label` names it for people ("Q3 › cell B7"), `context` is what is there,
 * as text for the agent.
 */
export type GadgetFocus = { anchor: string; label: string; context?: string };

/**
 * What the page offers the UI besides the gadget's server: `main(gadget, host)`'s second argument.
 * `reportFocus` replaces the previous report (null: nothing more specific than the gadget);
 * `onNavigate` registers how the host sends the user back to an anchor -- which may come from
 * outside the gadget, so it selects what to show and never causes an action -- and resolves once
 * any spot to return to has been shown; `openAgentChat` shows a spawned agent's chat.
 */
export type GadgetHost = {
  reportFocus(focus: GadgetFocus | null): void;
  onNavigate(navigate: (anchor: string) => boolean | Promise<boolean>): Promise<void>;
  openAgentChat?(chatToken: string): Promise<void>;
};

/** A spot as a gadget describes it, before {@link normalizeFocus} bounds it for the host. */
export type FocusSpot = { anchor: string; label?: string; context?: string };

/**
 * Sends the spot to the host: `report()` now, `schedule()` after a quiet period (each call restarts
 * it), `cancel()` drops a scheduled report, `forget()` clears the last-reported cache (after a
 * declined navigation left the host without focus). `report(true)` sends even an unchanged spot --
 * after the host navigated, which forgets what was last reported.
 */
export type FocusReporter = {
  report(force?: boolean): void;
  schedule(delayMs?: number): void;
  cancel(): void;
  forget(): void;
};

/** Control characters other than tab and newline, and the bidi marks and embeddings. */
const UNSEEN = /(?![\t\n])[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** `text` without the characters a reader cannot see: controls (but tab and newline) and bidi marks. */
export const seen = (text: string): string => text.replace(UNSEEN, "");

/**
 * `text` in at most `max` UTF-16 units, ending in `…` if it had to be shortened, with `trim`
 * applied to what is kept before the `…`. Never splits a surrogate pair, so a cut through an emoji
 * drops the whole emoji.
 */
export function cut(
  text: string,
  max: number,
  trim = (kept: string): string => kept.trimEnd(),
): string {
  if (text.length <= max) return text;
  if (max < 1) return "";
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${trim(text.slice(0, end))}…`;
}

/** `label` cleaned with {@link seen}, trimmed, and cut to `max` (a host's label limit by default). */
export const fitLabel = (label: string, max = MAX_FOCUS_LABEL_LENGTH): string =>
  cut(seen(label).trim(), max);

/**
 * `text` on one line, cut to `max` and in curly quotes -- `“Revenue by quarter”` -- or `""` if
 * there is nothing to quote.
 */
export function quote(text: string, max = 40): string {
  const line = seen(text).replace(/\s+/gu, " ").trim();
  return line ? `“${cut(line, max)}”` : "";
}

/**
 * `prefix › suffix` in at most `max` characters. The suffix is the specific part (the cell, the
 * slide) and is fitted first; the prefix gets what room is left, and is dropped when that is a
 * character or less. Either may be absent, which leaves the other.
 */
export function joinLabel(
  prefix: string | false | null | undefined,
  suffix: string | false | null | undefined,
  max = MAX_FOCUS_LABEL_LENGTH,
): string {
  const tail = suffix ? fitLabel(suffix, max) : "";
  const room = tail ? max - tail.length - 3 : max;
  const fitted = prefix && room > 1 ? fitLabel(prefix, room) : "";
  // A prefix cut to nothing but the ellipsis (room 2, a surrogate pair first) says nothing.
  const head = fitted === "…" ? "" : fitted;
  return head && tail ? `${head} › ${tail}` : head || tail;
}

/** A whitespace character but tab and newline, which may be blank cells in a TSV. */
const EDGE_SPACE = /[^\S\t\n]/u;

/** `text` without whitespace at either end, but tabs and newlines; a linear scan, not a regex. */
function trimSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && EDGE_SPACE.test(text.charAt(start))) start++;
  while (end > start && EDGE_SPACE.test(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

/**
 * `spot` as a `GadgetFocus` the host accepts: label and context cleaned and cut to their limits,
 * an empty context left out. The context keeps tabs and newlines at its ends and where it is cut,
 * which in a TSV separate blank cells and rows. Null for no spot, or one whose anchor is empty or
 * too long to send (an anchor is not cut: a shortened one would not lead back) or whose label
 * cleans to nothing.
 */
export function normalizeFocus(spot: FocusSpot | null | undefined): GadgetFocus | null {
  const anchor = spot?.anchor;
  if (!anchor || anchor.length > MAX_FOCUS_ANCHOR_LENGTH) return null;
  const label = fitLabel(spot.label ?? "");
  if (!label) return null;
  const raw = seen(spot.context ?? "");
  if (!raw.trim()) return { anchor, label };
  const context = cut(trimSpaces(raw), MAX_FOCUS_CONTEXT_LENGTH, trimSpaces);
  return { anchor, label, context };
}

/** What an anchor id may not hold as written: whitespace, controls, invisible and bidi formatting. */
const ANCHOR_UNSAFE = /[\s\p{Cc}\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/u;

/** `%uXXXX`, the escape of a lone surrogate, which has no UTF-8 and so no `%XX` form. */
const LONE_SURROGATE_ESCAPE = /%u([\dA-Fa-f]{4})/u;

/**
 * `id` as a segment of an anchor, reversibly (see {@link unescapeAnchorId}): `%`, each character
 * of `delimiters` (the anchor's own separators), whitespace, controls and invisible formatting
 * become `%XX`, and a lone surrogate `%uXXXX`. Everything else -- non-ASCII text, emoji -- stays as
 * written, so an id costs about its own length of the host's anchor limit. Never throws.
 */
export function escapeAnchorId(id: string, delimiters = ""): string {
  let out = "";
  // By code point, so a surrogate pair arrives whole and a lone surrogate alone.
  for (const ch of id) {
    const unit = ch.charCodeAt(0);
    if (ch.length === 1 && unit >= 0xd800 && unit <= 0xdfff) {
      out += `%u${unit.toString(16).toUpperCase()}`;
    } else if (ch === "%" || delimiters.includes(ch) || ANCHOR_UNSAFE.test(ch)) {
      // encodeURIComponent leaves the unreserved ASCII marks (`.`, `!`, `~`...) as they are, and a
      // delimiter has to be escaped whatever it is.
      const encoded = encodeURIComponent(ch);
      out += encoded === ch ? `%${unit.toString(16).toUpperCase().padStart(2, "0")}` : encoded;
    } else {
      out += ch;
    }
  }
  return out;
}

/** The id {@link escapeAnchorId} escaped to `raw`, or null if `raw` holds a malformed escape. */
export function unescapeAnchorId(raw: string): string | null {
  try {
    // Split with a capture: the odd parts are the hex of `%uXXXX` escapes.
    return raw.split(LONE_SURROGATE_ESCAPE)
      .map((part, i) => i % 2 ? String.fromCharCode(Number.parseInt(part, 16)) : decodeURIComponent(part))
      .join("");
  } catch {
    return null;
  }
}

/** The reporter with no host to tell: it reads no spot and sets no timer. */
const NO_REPORTER: FocusReporter = { report() {}, schedule() {}, cancel() {}, forget() {} };

/**
 * A {@link FocusReporter} that asks `spot()` where the user is and reports it to `host` when it
 * differs from the last report, or always when forced. `spot()` returns the spot, nothing for no
 * spot (reported as null), or `false` to leave the last report standing -- while a dialog has the
 * focus, say, forced or not. The stub a call through the host returns is disposed. With no host
 * (a preview, a test) the reporter does nothing at all.
 */
export function createFocusReporter(
  host: GadgetHost | null | undefined,
  spot: () => FocusSpot | null | undefined | false,
  { defaultDelayMs = 150 }: { defaultDelayMs?: number } = {},
): FocusReporter {
  if (!host) return NO_REPORTER;
  let last = "null";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };

  const report = (force = false): void => {
    cancel();
    const current = spot();
    if (current === false) return;
    const focus = normalizeFocus(current);
    const json = JSON.stringify(focus);
    if (!force && json === last) return;
    const res: unknown = host.reportFocus(focus);
    // Only once the call went out: a host that threw has not been told, and the next report retries.
    last = json;
    (res as { [Symbol.dispose]?: () => void } | null | undefined)?.[Symbol.dispose]?.();
  };

  const schedule = (delayMs = defaultDelayMs): void => {
    cancel();
    timer = setTimeout(() => report(), delayMs);
  };

  const forget = (): void => {
    last = "null";
  };

  return { report, schedule, cancel, forget };
}
