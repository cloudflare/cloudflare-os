/**
 * Safe, Kumo-tokenized static HTML builders for `Gatekeeper.renderActionCard()`.
 *
 * Approval cards run inside an opaque-origin sandboxed frame where gatekeeper scripts, network
 * requests, popups, and top-level navigation are blocked (and parent CSP makes `<a href>` unusable
 * inside the frame; emit plain text instead). The Workshop host provides these Kumo CSS custom
 * properties on `:root`
 * (switched automatically between light and dark):
 *
 * - Surfaces & borders: `--color-kumo-base`, `--color-kumo-elevated`, `--color-kumo-tint`,
 *   `--color-kumo-fill`, `--color-kumo-line`
 * - Text: `--text-color-kumo-default`, `--text-color-kumo-subtle`
 * - Semantic accents: `--color-kumo-brand`, `--color-kumo-info`, `--color-kumo-success`,
 *   `--color-kumo-warning`, `--color-kumo-danger`
 * - Typography: `--font-sans`, `--font-mono`
 *
 * Always build fragments with the `html` tag (or shared templates like `itemCard`) so untrusted
 * strings are HTML-escaped and invisible or bidirectional control characters are rendered visibly.
 */

import { escapeHtml } from "./html-escape";
import { byteLength, escapeDisplayableText, truncateToBytes } from "./text-budget";

export { escapeDisplayableText };

const SAFE_HTML_TOKEN = Symbol("SafeHtml");

/**
 * Nominal wrapper holding an escaped HTML fragment produced by `html` or a kit card template.
 * Brand-checked via a private field so plain or prototype-forged objects cannot bypass escaping.
 */
export class SafeHtml {
  readonly #html: string;

  /** @internal Construct with the `html` tagged template or a kit template helper. */
  constructor(token: symbol, markup: string) {
    if (token !== SAFE_HTML_TOKEN) {
      throw new TypeError("Construct SafeHtml with the `html` tagged template.");
    }
    this.#html = markup;
  }

  /** Returns the serialized HTML fragment. */
  toHtml(): string {
    return this.#html;
  }

  /** @internal Genuine private-brand check immune to prototype forging. */
  static isBrand(value: unknown): value is SafeHtml {
    return typeof value === "object" && value !== null && #html in value;
  }

  /** @internal Reads the private HTML string directly without invoking a forgeable method. */
  static read(value: SafeHtml): string {
    if (!SafeHtml.isBrand(value)) {
      throw new TypeError("Expected a SafeHtml value built with html`...` or a kit card helper.");
    }
    return value.#html;
  }
}

/** Values accepted inside `html` template interpolations. */
export type HtmlValue =
  | SafeHtml
  | string
  | number
  | false
  | null
  | undefined
  | readonly HtmlValue[];

/** Returns true when `value` is a genuine `SafeHtml` produced by this module. */
export function isSafeHtml(value: unknown): value is SafeHtml {
  return SafeHtml.isBrand(value);
}

/** @internal Reads the private HTML payload after verifying the nominal brand. */
export function readSafeHtml(value: SafeHtml): string {
  return SafeHtml.read(value);
}

function serializeHtmlValue(value: HtmlValue, allowFragment: boolean): string {
  if (value === null || value === undefined || value === false) return "";
  if (SafeHtml.isBrand(value)) {
    if (!allowFragment) {
      throw new TypeError("SafeHtml fragments can only be interpolated in element content, not inside attributes.");
    }
    return SafeHtml.read(value);
  }
  if (typeof value === "string") return escapeHtml(escapeDisplayableText(value));
  if (typeof value === "number") return escapeHtml(String(value));
  if (Array.isArray(value)) return value.map(item => serializeHtmlValue(item, allowFragment)).join("");
  throw new TypeError("Unsupported interpolation in html template.");
}

// Tracks the HTML tokenizer context across static template chunks: comments (`<!-- ... -->`) stay
// outside tag state so apostrophes/quotes in comments cannot skew attribute tracking, and quotes
// only open quoted attribute values immediately after `=` (ignoring stray quotes inside unquoted
// attribute values).
type HtmlParseContext =
  | "text"
  | "lt"
  | "comment"
  | "style"
  | "tag-name"
  | "tag-space"
  | "attr-name"
  | "after-attr-name"
  | "after-eq"
  | "attr-double"
  | "attr-single"
  | "attr-unquoted";

function isAsciiSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function advanceContext(chunk: string, state: HtmlParseContext): HtmlParseContext {
  let ctx = state;
  let i = 0;
  while (i < chunk.length) {
    const ch = chunk[i]!;
    switch (ctx) {
      case "comment": {
        const end = chunk.indexOf("-->", i);
        if (end === -1) return "comment";
        i = end + 3;
        ctx = "text";
        break;
      }
      case "style": {
        const close = chunk.slice(i).search(/<\/style\s*>/i);
        if (close === -1) return "style";
        i += close + chunk.slice(i + close).indexOf(">") + 1;
        ctx = "text";
        break;
      }
      case "text": {
        if (ch === "<") {
          if (i + 1 === chunk.length) {
            ctx = "lt";
            i++;
            break;
          }
          if (chunk.startsWith("<!--", i)) {
            i += 4;
            ctx = "comment";
            break;
          }
          if (/^<style(?=[\s/>])/i.test(chunk.slice(i))) {
            const end = chunk.indexOf(">", i);
            if (end === -1) return "tag-name";
            // `<style>` is not a void element in HTML, so `<style/>` still opens raw-text CSS.
            ctx = "style";
            i = end + 1;
            break;
          }
          if (/^<[a-zA-Z/?!]/.test(chunk.slice(i))) {
            ctx = "tag-name";
          }
        }
        i++;
        break;
      }
      case "lt": {
        if (chunk.startsWith("!--", i)) {
          i += 3;
          ctx = "comment";
        } else if (/^style(?=[\s/>])/i.test(chunk.slice(i))) {
          const end = chunk.indexOf(">", i);
          if (end === -1) return "tag-name";
          ctx = "style";
          i = end + 1;
        } else if (/^[a-zA-Z/?!]/.test(ch)) {
          ctx = "tag-name";
          i++;
        } else {
          ctx = "text";
        }
        break;
      }
      case "tag-name": {
        if (ch === ">") ctx = "text";
        else if (isAsciiSpace(ch) || ch === "/") ctx = "tag-space";
        i++;
        break;
      }
      case "tag-space": {
        if (ch === ">") ctx = "text";
        else if (!isAsciiSpace(ch) && ch !== "/") ctx = "attr-name";
        i++;
        break;
      }
      case "attr-name": {
        if (ch === ">") ctx = "text";
        else if (ch === "=") ctx = "after-eq";
        else if (isAsciiSpace(ch)) ctx = "after-attr-name";
        i++;
        break;
      }
      case "after-attr-name": {
        if (ch === ">") ctx = "text";
        else if (ch === "=") ctx = "after-eq";
        else if (!isAsciiSpace(ch) && ch !== "/") ctx = "attr-name";
        i++;
        break;
      }
      case "after-eq": {
        if (ch === ">") ctx = "text";
        else if (ch === '"') ctx = "attr-double";
        else if (ch === "'") ctx = "attr-single";
        else if (!isAsciiSpace(ch)) ctx = "attr-unquoted";
        i++;
        break;
      }
      case "attr-double": {
        if (ch === '"') ctx = "tag-space";
        i++;
        break;
      }
      case "attr-single": {
        if (ch === "'") ctx = "tag-space";
        i++;
        break;
      }
      case "attr-unquoted": {
        if (ch === ">") ctx = "text";
        else if (isAsciiSpace(ch)) ctx = "tag-space";
        i++;
        break;
      }
    }
  }
  return ctx;
}

/**
 * Tagged template for safe static HTML fragments. Interpolated strings and numbers are HTML-escaped
 * and have invisible or bidirectional control characters rendered as `\uXXXX` escapes (preserving
 * legitimate emoji sequences). Nested `SafeHtml` values and arrays compose in element content
 * without double escaping. Quoted attributes accept escaped text values such as `title` or
 * `aria-label`; do not interpolate untrusted strings into `style`, `src`, or `href` (use
 * `safeCardIconUrl()` for `<img>` icons). Rejects interpolations inside unquoted attributes,
 * comments, `<style>` blocks, or immediately after `<`, and rejects `SafeHtml` fragments inside
 * quoted attributes.
 */
export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = "";
  let ctx: HtmlParseContext = "text";
  for (let i = 0; i < strings.length; i++) {
    const chunk = strings[i]!;
    out += chunk;
    ctx = advanceContext(chunk, ctx);
    if (i < values.length) {
      if (ctx === "style") {
        throw new TypeError("Do not interpolate values inside <style> blocks in html`...` templates.");
      }
      if (ctx === "comment") {
        throw new TypeError("Do not interpolate values inside HTML comments in html`...` templates.");
      }
      if (ctx === "lt") {
        throw new TypeError("Escape literal '<' as '&lt;' before an interpolation in html`...` templates.");
      }
      if (ctx !== "text" && ctx !== "attr-double" && ctx !== "attr-single") {
        throw new TypeError("Quote attribute values in html`...` templates.");
      }
      out += serializeHtmlValue(values[i], ctx === "text");
    }
  }
  return new SafeHtml(SAFE_HTML_TOKEN, out);
}

// Inline data images with explicit MIME delimiters only (never network fetches).
const SAFE_DATA_IMAGE = /^data:image\/(?:svg\+xml|png|jpeg|webp|gif)[;,]/i;
// C0/C1 controls, DEL, and line breaks are disallowed in data URLs.
// oxlint-disable-next-line no-control-regex -- blocking control characters in data URLs
const ICON_CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
const MAX_CARD_ICON_BYTES = 4 * 1024;

/**
 * Returns `url` only when it is a bounded (`<= 4 KiB`) inline `data:image/*` URL without control
 * characters or line breaks; otherwise returns `undefined`.
 */
export function safeCardIconUrl(url: string | undefined): string | undefined {
  if (url === undefined || !SAFE_DATA_IMAGE.test(url) || ICON_CONTROL_CHARS.test(url)) {
    return undefined;
  }
  return byteLength(url) <= MAX_CARD_ICON_BYTES ? url : undefined;
}

/**
 * Bounds untrusted text for a card excerpt on a UTF-8 code-point boundary so long descriptions or
 * email bodies stay concise in an on-demand card preview.
 */
export function cardExcerpt(text: string, maxBytes = 480): string {
  const trimmed = text.trim();
  const { text: shown, truncated } = truncateToBytes(trimmed, maxBytes);
  return truncated ? `${shown.trimEnd()}...` : shown;
}

/** Semantic status tone mapped to Kumo tokens inside `itemCard`. */
export type CardTone = "neutral" | "info" | "success" | "warning" | "danger";

const TONE_CLASS: Readonly<Record<CardTone, string>> = {
  neutral: "t-neutral",
  info: "t-info",
  success: "t-success",
  warning: "t-warning",
  danger: "t-danger",
};

/** One value rendered inside an `itemCard` attribute row or diff side. */
export type ItemCardValue =
  | string
  | { kind: "text"; value: string }
  | { kind: "badge"; label: string; tone?: CardTone }
  | { kind: "tags"; items: readonly string[] };

/** One labeled row in an `itemCard` attribute grid, optionally showing a `before -> after` diff. */
export type ItemCardAttribute = {
  label: string;
  value: ItemCardValue;
  before?: ItemCardValue;
};

/** Fields rendered by the shared `itemCard` template for discrete items (issues, PRs, tickets). */
export type ItemCardOptions = {
  /** Small inline `data:image/*` item-type glyph (`<= 4 KiB`), omitted if invalid. */
  iconUrl?: string;
  /** Short identifier in the top bar (e.g. `ENG-42`, `#123`, `GADGETS / new`). */
  key?: string;
  /** Status lozenge at the end of the top bar. */
  status?: { label: string; tone?: CardTone };
  /** Primary headline of the item. */
  title?: string;
  /** Plain-text summary or comment excerpt; bounded automatically to keep cards compact. */
  body?: string;
  /** Human-facing attributes and optional `before -> after` change rows. */
  attributes?: readonly ItemCardAttribute[];
};

function toneClass(tone: CardTone | undefined): string {
  return (tone !== undefined && Object.hasOwn(TONE_CLASS, tone)) ? TONE_CLASS[tone] : TONE_CLASS.neutral;
}

function renderValue(raw: ItemCardValue, muted = false): SafeHtml {
  const val = typeof raw === "string" ? { kind: "text" as const, value: raw } : raw;
  switch (val.kind) {
    case "text":
      if (val.value === "") return html`<span class="none">(none)</span>`;
      return muted
        ? html`<span class="old">${val.value}</span>`
        : html`<span>${val.value}</span>`;
    case "badge":
      return html`<span class="loz ${muted ? "muted" : toneClass(val.tone)}">${val.label}</span>`;
    case "tags":
      if (val.items.length === 0) return html`<span class="none">(none)</span>`;
      return html`<span class="tags">${val.items.map(item =>
        html`<span class="${muted ? "tag old" : "tag"}">${item}</span>`)}</span>`;
  }
}

/**
 * Shared Kumo-tokenized approval card template for discrete structured items (Linear issues,
 * GitHub issues and pull requests, Jira tickets, GitLab merge requests). Uses no `<a href>` links
 * and no characters above U+00FF.
 */
export function itemCard(options: ItemCardOptions): SafeHtml {
  const icon = safeCardIconUrl(options.iconUrl);
  const body = options.body !== undefined ? cardExcerpt(options.body) : "";
  const attrs = options.attributes ?? [];
  const hasTop = icon !== undefined || (options.key !== undefined && options.key !== "")
    || options.status !== undefined;
  const hasHeaderContent = (options.title !== undefined && options.title !== "") || body !== "";

  return html`<style>.c{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.top{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;font-size:13px;line-height:16px;color:var(--text-color-kumo-subtle,#666)}.ico{width:16px;height:16px;flex:none;border-radius:3px;object-fit:contain}.key{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;font-variant-numeric:tabular-nums}.sp{flex:1 1 auto;min-width:4px}.loz{display:inline-flex;align-items:center;min-width:0;max-width:100%;min-height:18px;padding:2px 6px;border-radius:4px;font-size:11px;line-height:13px;font-weight:600;letter-spacing:.02em;text-transform:uppercase;overflow-wrap:anywhere}.t-neutral{background:var(--color-kumo-fill,rgba(0,0,0,.05));color:var(--text-color-kumo-subtle,#666);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}.t-info{background:color-mix(in srgb,var(--color-kumo-info,#2563eb) 14%,transparent);color:var(--color-kumo-info,#2563eb)}.t-success{background:color-mix(in srgb,var(--color-kumo-success,#16a34a) 14%,transparent);color:var(--color-kumo-success,#16a34a)}.t-warning{background:color-mix(in srgb,var(--color-kumo-warning,#d97706) 16%,transparent);color:var(--color-kumo-warning,#d97706)}.t-danger{background:color-mix(in srgb,var(--color-kumo-danger,#dc2626) 14%,transparent);color:var(--color-kumo-danger,#dc2626)}.muted{background:transparent;color:var(--text-color-kumo-subtle,#666);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}.ttl{margin:0;font-size:15px;line-height:20px;font-weight:600;overflow-wrap:anywhere}.body{margin:0;font-size:14px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.sep{height:1px;margin:2px 0;background:var(--color-kumo-line,rgba(0,0,0,.08))}.attrs{display:grid;grid-template-columns:minmax(0,max-content) minmax(0,1fr);gap:6px 16px;margin:0;font-size:13px;line-height:18px}.attrs dt{color:var(--text-color-kumo-subtle,#666);min-width:0;max-width:180px;overflow-wrap:anywhere}.attrs dd{margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;overflow-wrap:anywhere}@media (max-width:420px){.attrs{grid-template-columns:minmax(0,1fr);gap:2px 0}.attrs dt{max-width:none;margin-top:4px}.attrs dt:first-child{margin-top:0}}.old{color:var(--text-color-kumo-subtle,#666);text-decoration:line-through}.arr{font-size:12px;color:var(--text-color-kumo-subtle,#666)}.none{font-size:12px;font-style:italic;color:var(--text-color-kumo-subtle,#666)}.tags{display:inline-flex;flex-wrap:wrap;gap:4px;min-width:0}.tag{display:inline-flex;align-items:center;max-width:100%;min-height:20px;padding:0 6px;border-radius:4px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08));overflow-wrap:anywhere}</style><div class="c">${hasTop ? html`<div class="top">${icon ? html`<img class="ico" src="${icon}" alt="">` : false}${options.key ? html`<span class="key">${options.key}</span>` : false}<span class="sp"></span>${options.status ? html`<span class="loz ${toneClass(options.status.tone)}">${options.status.label}</span>` : false}</div>` : false}${options.title ? html`<p class="ttl">${options.title}</p>` : false}${body ? html`<p class="body">${body}</p>` : false}${attrs.length > 0 ? html`${hasHeaderContent ? html`<div class="sep"></div>` : false}<dl class="attrs">${attrs.map(attr => html`<dt>${attr.label}</dt><dd>${attr.before !== undefined ? html`${renderValue(attr.before, true)}<span class="arr" aria-hidden="true">&rarr;</span>${renderValue(attr.value)}` : renderValue(attr.value)}</dd>`)}</dl>` : false}</div>`;
}
