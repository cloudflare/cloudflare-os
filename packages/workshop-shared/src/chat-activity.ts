/**
 * Pure display helpers shared by the Workshop frontends for extracting short, user-facing labels
 * from agent code-mode calls and thinking traces.
 */

/** Options controlling incremental extraction while content is still streaming. */
export type StreamingExtractOptions = {
  /**
   * When true, wait for the relevant line to terminate before returning an intent, and prefer the
   * latest completed heading in a streaming thought trace.
   */
  streaming?: boolean;
};

const MAX_CODE_INTENT_CHARS = 72;
const MAX_THOUGHT_SUMMARY_CHARS = 64;

const CODE_PRAGMA_RE =
  /^\/\/\s*(?:@ts-|eslint|oxlint|prettier-ignore|biome-ignore|istanbul|c8\b|v8\b|region\b|endregion\b|#region\b|#endregion\b)/i;
const PLACEHOLDER_COMMENT_RE =
  /^\/\/\s*(?:\.{2,}|todo:?|\.\.\.\s*code to execute\s*\.\.\.)\s*$/i;

// Conservative redaction before promoting freeform comment/thought text into an always-visible header.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-|glpat-|npm_|AIza|AKIA)[A-Za-z0-9_-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]*)?\b/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password)\s*[:=]\s*["']?[^\s"']{8,}["']?/gi,
];

function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

function clipAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const budget = Math.max(1, maxChars - 3);
  const slice = text.slice(0, budget);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[,;:-]+$/, "").trimEnd()}...`;
}

/**
 * Extracts a short, single-line intent from the leading `//` comment of an `executeCode` module.
 *
 * Returns `null` when the code has no usable leading comment, when the comment is a directive or
 * placeholder, when the input is malformed, or (with `streaming: true`) before the first non-blank
 * line ends with a newline.
 */
export function extractCodeIntent(
  code: unknown,
  options?: StreamingExtractOptions,
): string | null {
  if (typeof code !== "string" || code.length === 0) return null;

  let lineStart = 0;
  let firstLine = "";
  let terminated = false;

  while (lineStart < code.length) {
    const nl = code.indexOf("\n", lineStart);
    const rawLine = nl === -1 ? code.slice(lineStart) : code.slice(lineStart, nl);
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      firstLine = trimmed;
      terminated = nl !== -1;
      break;
    }
    if (nl === -1) return null;
    lineStart = nl + 1;
  }

  if (!firstLine) return null;
  if (options?.streaming && !terminated) return null;
  if (!firstLine.startsWith("//") || firstLine.startsWith("///")) return null;
  if (CODE_PRAGMA_RE.test(firstLine) || PLACEHOLDER_COMMENT_RE.test(firstLine)) return null;

  const cleaned = redactSecrets(
    firstLine
      .slice(2)
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[.;:]+$/, "")
      .trim(),
  );

  if (cleaned.length < 2 || cleaned === "[redacted]") return null;
  return clipAtWordBoundary(cleaned, MAX_CODE_INTENT_CHARS);
}

const BOLD_HEADING_RE = /^\*\*([^\n*]{2,80})\*\*[:.]?\s*$/;
const ATX_HEADING_RE = /^#{1,6}\s+([^\n]{2,80})$/;
const GENERIC_THOUGHT_HEADING_RE = /^(?:thinking|thought|reasoning|plan|notes?)$/i;

function cleanHeading(raw: string): string | null {
  // Redact before and after Markdown cleanup so both underscore tokens (`ghp_...`) and formatted
  // assignments (`**password**: ...`) are caught.
  const cleaned = redactSecrets(
    redactSecrets(raw)
      .replace(/[`*_~]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[.:]+$/, "")
      .trim(),
  );
  if (cleaned.length < 2 || cleaned === "[redacted]" || GENERIC_THOUGHT_HEADING_RE.test(cleaned)) {
    return null;
  }
  return clipAtWordBoundary(cleaned, MAX_THOUGHT_SUMMARY_CHARS);
}

/**
 * Extracts a concise single-line label from an agent thinking/reasoning trace.
 *
 * Prefers explicit standalone Markdown headings (`**Heading**` or `# Heading`), taking the latest
 * completed heading while streaming and the first heading once settled. Falls back to the first
 * clean clause or sentence when no explicit heading is present.
 */
export function extractThoughtSummary(
  reasoning: unknown,
  options?: StreamingExtractOptions,
): string | null {
  if (typeof reasoning !== "string" || reasoning.trim().length === 0) return null;

  const lines = reasoning.split(/\r?\n/);
  const streaming = options?.streaming === true;
  let inFence = false;
  let chosenHeading: string | null = null;
  let firstProseLine: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const isLastUnclosedLine = streaming && i === lines.length - 1 && !reasoning.endsWith("\n");
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || trimmed.length === 0 || /^[-*_]{3,}$/.test(trimmed)) continue;

    const boldMatch = BOLD_HEADING_RE.exec(trimmed);
    if (boldMatch) {
      const heading = cleanHeading(boldMatch[1]);
      if (heading) {
        if (!streaming) return heading;
        chosenHeading = heading;
      }
      continue;
    }

    const atxMatch = !isLastUnclosedLine ? ATX_HEADING_RE.exec(trimmed) : null;
    if (atxMatch) {
      const heading = cleanHeading(atxMatch[1]);
      if (heading) {
        if (!streaming) return heading;
        chosenHeading = heading;
      }
      continue;
    }

    if (firstProseLine === null && !isLastUnclosedLine) {
      firstProseLine = trimmed;
    }
  }

  if (chosenHeading) return chosenHeading;
  if (streaming) return null;
  if (!firstProseLine) return null;

  // Redact before and after Markdown cleanup so both underscore tokens (`ghp_...`) and formatted
  // assignments (`**password**: ...`) are caught.
  const stripped = redactSecrets(
    redactSecrets(firstProseLine)
      .replace(/^(?:>+\s*|[-*+]\s+|\d+\.\s+)/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  );
  if (stripped.length < 2 || stripped === "[redacted]") return null;

  const sentenceEnd = stripped.search(/[.!?](?:\s|$)/);
  let clause = stripped;
  if (sentenceEnd >= 12 && sentenceEnd < MAX_THOUGHT_SUMMARY_CHARS) {
    const punct = stripped[sentenceEnd];
    clause = punct === "?" ? stripped.slice(0, sentenceEnd + 1) : stripped.slice(0, sentenceEnd);
  }
  clause = clause.replace(/[.:;]+$/, "").trim();
  if (clause.length < 2 || GENERIC_THOUGHT_HEADING_RE.test(clause)) return null;
  return clipAtWordBoundary(clause, MAX_THOUGHT_SUMMARY_CHARS);
}
