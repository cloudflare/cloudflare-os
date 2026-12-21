/**
 * Pure display helpers shared by the Workshop frontends for extracting short, user-facing labels
 * from agent code-mode calls and thinking traces.
 */

import type { ChatActivitySpan } from "./api.js";

const MAX_CODE_INTENT_CHARS = 72;
const MAX_THOUGHT_SUMMARY_CHARS = 64;

const CODE_PRAGMA_RE =
  /^\/\/\s*(?:@ts-|eslint|oxlint|prettier-ignore|biome-ignore|istanbul|c8\b|v8\b|region\b|endregion\b|#region\b|#endregion\b)/i;
const PLACEHOLDER_COMMENT_RE =
  /^\/\/\s*(?:\.{2,}|todo:?|\.\.\.\s*code to execute\s*\.\.\.)$/i;

// Conservative credential check before promoting freeform comment/thought text into an
// always-visible header. Any line matching one of these patterns falls back to a generic label.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-|glpat-|npm_|AIza|AKIA)[A-Za-z0-9_-]{8,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?\b/,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{12,}=*/i,
  /["'`]?\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|secret|password|passwd)\b["'`]?\s*[:=]\s*["'`]?[^\s"'`,;)}\]]{8,}["'`]?/i,
];

/**
 * Returns true when `text` matches a conservative credential or secret assignment pattern.
 * Used to fail closed before promoting freeform text into visible headers or quick-model prompts.
 */
export function containsCredentialPattern(text: string): boolean {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

/**
 * Canonical wire key identifying one work phase or live work stretch by its inclusive message
 * sequence span.
 */
export function activityTitleKey(span: ChatActivitySpan): string {
  return `${span.kind === "live" ? "l" : "p"}:${span.firstSequence}:${span.lastSequence}`;
}

function trimTrailingChars(text: string, chars: string): string {
  let end = text.length;
  while (end > 0 && chars.includes(text[end - 1])) {
    end--;
  }
  return text.slice(0, end);
}

// Linear-time Markdown link stripper (`[label](url)` -> `label`), avoiding backtracking regexes.
function stripMarkdownLinks(text: string): string {
  let out = "";
  let pos = 0;
  while (pos < text.length) {
    const open = text.indexOf("[", pos);
    if (open === -1) {
      out += text.slice(pos);
      break;
    }
    const mid = text.indexOf("](", open + 1);
    if (mid === -1) {
      out += text.slice(pos);
      break;
    }
    const label = text.slice(open + 1, mid);
    // If another `[` appears before `](`, advance to it so nested brackets stay linear.
    const nestedOpen = label.lastIndexOf("[");
    if (nestedOpen !== -1) {
      const nextStart = open + 1 + nestedOpen;
      out += text.slice(pos, nextStart);
      pos = nextStart;
      continue;
    }
    // Reject empty labels before scanning ahead for `)` so repeated `[](` runs stay O(n).
    if (label.length === 0) {
      out += text.slice(pos, mid + 2);
      pos = mid + 2;
      continue;
    }
    const close = text.indexOf(")", mid + 2);
    if (close === -1) {
      out += text.slice(pos);
      break;
    }
    if (close === mid + 2) {
      out += text.slice(pos, mid + 2);
      pos = mid + 2;
      continue;
    }
    out += text.slice(pos, open) + label;
    pos = close + 1;
  }
  return out;
}

function clipAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(1, maxChars - 3);
  const slice = text.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${trimTrailingChars(cut, ",;:-").trimEnd()}...`;
}

/** Maximum prefix scanned for a leading `//` intent comment (bounds streaming render work). */
const MAX_CODE_PREFIX_CHARS = 512;

/**
 * Extracts a short, single-line intent from the leading `//` comment of an `executeCode` module.
 *
 * Returns `null` when the code has no usable leading comment within the scanned prefix, when the
 * comment is a directive or placeholder, when the input is malformed, or (with `streaming: true`)
 * before the first non-blank line ends with a newline.
 */
export function extractCodeIntent(
  code: unknown,
  options?: { streaming?: boolean },
): string | null {
  if (typeof code !== "string" || code.length === 0) return null;

  const truncated = code.length > MAX_CODE_PREFIX_CHARS;
  const head = truncated ? code.slice(0, MAX_CODE_PREFIX_CHARS) : code;
  let lineStart = 0;
  let firstLine = "";
  let terminated = false;

  // Recognize all four ECMAScript LineTerminator code units (LF, CR, LS, PS) via charCodeAt so
  // Worker bundles stay strictly Latin-1 and bare CR / U+2028 / U+2029 cannot bleed code into the
  // comment intent.
  while (lineStart < head.length) {
    let nl = -1;
    for (let i = lineStart; i < head.length; i++) {
      const c = head.charCodeAt(i);
      if (c === 0x0a || c === 0x0d || c === 0x2028 || c === 0x2029) {
        nl = i;
        break;
      }
    }
    const rawLine = nl === -1 ? head.slice(lineStart) : head.slice(lineStart, nl);
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      // If the buffer was clipped before this line ended, fall back rather than parsing a partial
      // line (which could also split a credential token across the prefix boundary).
      if (nl === -1 && truncated) return null;
      firstLine = trimmed;
      terminated = nl !== -1;
      break;
    }
    if (nl === -1) return null;
    lineStart = head.charCodeAt(nl) === 0x0d && head.charCodeAt(nl + 1) === 0x0a ? nl + 2 : nl + 1;
  }

  if (!firstLine) return null;
  if (options?.streaming && !terminated) return null;
  if (!firstLine.startsWith("//") || firstLine.startsWith("///")) return null;
  if (CODE_PRAGMA_RE.test(firstLine) || PLACEHOLDER_COMMENT_RE.test(firstLine)) return null;

  const rawComment = firstLine.slice(2);
  if (containsCredentialPattern(rawComment)) return null;

  const cleaned = trimTrailingChars(rawComment.replace(/\s+/g, " ").trim(), ".;:").trim();
  if (cleaned.length < 2 || containsCredentialPattern(cleaned)) return null;
  return clipAtWordBoundary(cleaned, MAX_CODE_INTENT_CHARS);
}

const BOLD_HEADING_RE = /^\*\*([^\n*]{2,80})\*\*[:.]?$/;
const ATX_HEADING_RE = /^#{1,6}\s+([^\n]{2,80})$/;
const GENERIC_THOUGHT_HEADING_RE = /^(?:thinking|thought|reasoning|plan|notes?)$/i;

function stripMarkdownFormatting(text: string): string {
  // Preserve text inside inline code spans verbatim (e.g. `get_user`, `~/src`), stripping only
  // the backticks, and strip only paired markdown emphasis/strikethrough delimiters outside code.
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      const close = text.indexOf("`", i + 1);
      if (close !== -1) {
        out += text.slice(i + 1, close);
        i = close + 1;
        continue;
      }
    }
    const nextTick = text.indexOf("`", i);
    const segment = nextTick === -1 ? text.slice(i) : text.slice(i, nextTick);
    out += segment
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/~~([^~]+)~~/g, "$1")
      .replace(/\*([^*\s][^*]*?)\*/g, "$1")
      .replace(/(^|[\s(])_([^_\s][^_]*?)_(?=$|[\s).,!?:;])/g, "$1$2");
    if (nextTick === -1) break;
    i = nextTick;
  }
  return out;
}

function cleanHeading(raw: string): { text: string | null; blocked: boolean } {
  // Check both before and after Markdown cleanup so underscore tokens (`ghp_...`), quoted JSON
  // assignments (`"apiKey": "..."`), and formatted keys (`**password**: ...`) all fall back safely.
  if (containsCredentialPattern(raw)) return { text: null, blocked: true };
  const cleaned = trimTrailingChars(
    stripMarkdownFormatting(stripMarkdownLinks(raw)).replace(/\s+/g, " ").trim(),
    ".:",
  ).trim();
  if (containsCredentialPattern(cleaned)) return { text: null, blocked: true };
  if (cleaned.length < 2 || GENERIC_THOUGHT_HEADING_RE.test(cleaned)) {
    return { text: null, blocked: false };
  }
  return { text: clipAtWordBoundary(cleaned, MAX_THOUGHT_SUMMARY_CHARS), blocked: false };
}

/**
 * Extracts a concise single-line label from a completed agent thinking/reasoning trace.
 *
 * Prefers the first explicit standalone Markdown heading (`**Heading**` or `# Heading`), falling
 * back to the first clean clause or sentence. Callers should only run this on completed thoughts
 * rather than re-scanning on every streaming token.
 */
export function extractThoughtSummary(reasoning: unknown): string | null {
  if (typeof reasoning !== "string" || reasoning.trim().length === 0) return null;

  const lines = reasoning.split(/\r?\n/);
  let inFence = false;
  let firstProseLine: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.length === 0 || /^[-*_]{3,}$/.test(trimmed)) continue;

    const boldMatch = BOLD_HEADING_RE.exec(trimmed);
    if (boldMatch) {
      const heading = cleanHeading(boldMatch[1]);
      if (heading.blocked) return null;
      if (heading.text) return heading.text;
      continue;
    }

    const atxMatch = ATX_HEADING_RE.exec(trimmed);
    if (atxMatch) {
      const heading = cleanHeading(atxMatch[1]);
      if (heading.blocked) return null;
      if (heading.text) return heading.text;
      continue;
    }

    if (firstProseLine === null) {
      firstProseLine = trimmed;
    }
  }

  if (!firstProseLine) return null;
  if (containsCredentialPattern(firstProseLine)) return null;

  const stripped = stripMarkdownFormatting(
    stripMarkdownLinks(firstProseLine.replace(/^(?:>+\s*|[-*+]\s+|\d+\.\s+)/, "")),
  )
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length < 2 || containsCredentialPattern(stripped)) return null;
  const sentenceEnd = stripped.search(/[.!?](?:\s|$)/);
  let clause = stripped;
  if (sentenceEnd >= 12 && sentenceEnd < MAX_THOUGHT_SUMMARY_CHARS) {
    const punct = stripped[sentenceEnd];
    clause = punct === "?" ? stripped.slice(0, sentenceEnd + 1) : stripped.slice(0, sentenceEnd);
  }
  clause = trimTrailingChars(clause, ".:;").trim();
  if (clause.length < 2 || GENERIC_THOUGHT_HEADING_RE.test(clause)) return null;
  return clipAtWordBoundary(clause, MAX_THOUGHT_SUMMARY_CHARS);
}
