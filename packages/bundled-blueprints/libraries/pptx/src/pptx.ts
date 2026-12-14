import { createZip, crc32, type ZipEntry } from "@gadgets/bundled-blueprints/libraries/zip/server";

type Scalar = string | number | boolean | undefined;
interface PreparedProps {
  text?: string | null;
  size?: string;
  fontSize?: Scalar;
  fontFamily?: string;
  weight?: Scalar;
  color?: string;
  letterSpacing?: string;
  lineHeight?: Scalar;
  highlightMarks?: Uint8Array;
  highlightColor?: string;
  align?: string;
  treatment?: string;
  eyebrow?: string;
  title?: string;
  body?: string;
  dashed?: unknown;
  tone?: string;
  opacity?: Scalar;
  kind?: string;
  fill?: string;
  stroke?: string;
  strokeWidth?: Scalar;
  radius?: Scalar;
  fit?: string;
  objectPosition?: string;
  alt?: string;
  decorative?: boolean;
  emptyText?: string;
  background?: string;
  image?: PreparedImage;
  svgImage?: PreparedSvg | null;
  relationshipId?: string;
  svgRelationshipId?: string;
  variant?: string;
  scale?: Scalar;
  x1?: Scalar;
  y1?: Scalar;
  x2?: Scalar;
  y2?: Scalar;
  label?: string;
  width?: Scalar;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Color {
  rgb: string;
  alpha: number;
}

interface ExportLimits {
  totalText: number;
  totalLineBreaks: number;
  totalHighlightWork: number;
  totalHighlightTransitions: number;
  encodedBytes: number;
  decodedBytes: number;
}

interface MediaDescriptor {
  extension: "png" | "jpeg" | "svg";
  mime: string;
  aspect: number | null;
  pixels: number;
}

interface Media extends MediaDescriptor {
  index: number;
  bytes: Uint8Array;
}

interface PreparedImage {
  media?: Media;
  placeholder?: string;
  omitted?: boolean;
}

/** An SVG picture: its media part and aspect ratio (null when the markup declares no size). */
interface PreparedSvg {
  media: Media;
  aspect: number | null;
}

interface MediaState {
  media: Media[];
  bySource: Map<string, PreparedImage>;
  bySvgSource: Map<string, PreparedSvg | null>;
  totalPixels: number;
}

interface PreparedBlock {
  type: string;
  x: Scalar;
  y: Scalar;
  w: Scalar;
  h: Scalar;
  props: PreparedProps;
}

interface PreparedRelationship {
  id: string;
  media: Media;
}

interface PreparedBackground {
  color: string;
  inset: unknown;
  coverOrange: unknown;
}

interface PreparedSlide {
  background: PreparedBackground | null;
  blocks: PreparedBlock[];
  relationships: PreparedRelationship[];
}

interface PreparedDeck {
  slides: PreparedSlide[];
  media: Media[];
}

interface RenderState {
  nextShapeId: number;
  /** True until the slide's first title block is drawn: that one becomes the slide's title. */
  titlePending: boolean;
}

interface ShapeOptions {
  preset?: string;
  fill?: string;
  line?: string;
  descr?: unknown;
  radius?: number;
}

interface TextStyle {
  fontSize: unknown;
  fontFamily?: string;
  weight: unknown;
  letterSpacing?: unknown;
  lineHeight: unknown;
  color: Color | null;
  align?: string;
}

interface ParagraphOptions {
  bullet?: boolean;
  spacingAfter?: number;
  highlightMarks?: Uint8Array | null;
  highlightColor?: Color | null;
}

interface TextSource {
  text?: string | null;
  items?: string[];
  spacingAfter?: number;
  highlightMarks?: Uint8Array | null;
  highlightColor?: Color | null;
}

interface TextShapeOptions extends ShapeOptions {
  /** The slide's title placeholder: PowerPoint's outline, slide list and screen readers name the slide by it. */
  title?: boolean;
  insets?: Partial<Record<"left" | "right" | "top" | "bottom", number>>;
  anchor?: "top" | "middle" | "bottom";
  wrap?: boolean;
  /** "grow" extends an auto-height box; a number shrinks the text to that font scale (1: none yet). */
  autofit?: "grow" | number | false;
}

interface Crop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const encoder = new TextEncoder();
const PML_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const DML_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CONTENT_TYPE_NS = "http://schemas.openxmlformats.org/package/2006/content-types";

const SLIDE_WIDTH = 12192000;
const SLIDE_HEIGHT = 6858000;
const PX_TO_EMU = 10160;
const PX_TO_LINE_EMU = PX_TO_EMU;
const PX_TO_POINT = PX_TO_EMU / 12700;
const MAX_DRAWING_COORDINATE = 2147483647;
const ARIAL_ASCENT = 0.905; // ascender 1854 / 2048 em
const ARIAL_DESCENT = 0.212; // descender 434 / 2048 em
const ARIAL_LINE_HEIGHT = 1.15; // (ascender 1854 + descender 434 + lineGap 67) / 2048 em
// PowerPoint's single line spacing (spcPct 100%) is 1.2em whatever the font; LibreOffice and
// Quick Look agree. The browser's `line-height` is a plain multiple of the font size.
const PPT_SINGLE_LINE = 1.2;
// The line-height a slide element without its own inherits from the Slides page (`body { font:
// 13px/1.4 }`): the tone pill and the unknown-block badge.
const INHERITED_LINE_HEIGHT = 1.4;
// The share of the leading beyond 1em that PowerPoint sets above a top- or bottom-anchored box's
// first line (fitted in PowerPoint for the web; see firstBaselineShift).
const PPT_EXTRA_LEADING_ABOVE = 0.2;
// The bullet is Arial's U+2022, sized by buSzPct so its disc matches the browser's 6px dot: the
// glyph inks a 0.2476em disc (Arial at 2048upm) whose centre sits 0.35em above the baseline.
// PowerPoint for the web ignores buSzPts and draws the bullet at the text's size, so the size is a
// percentage of the paragraph's font size. U+2022 rather than U+25CF (a 0.43em disc 0.28em above
// the baseline): enlarged to the dot's width, its centre rises to within about a pixel of the
// browser's dot, where U+25CF shrunk to that width sits several pixels low.
const BULLET_DOT = 6;
const ARIAL_BULLET_DISC = 0.2476;
// The smallest stored autofit `fontScale` (60%): below it a card body is unreadable, and overflowing
// text beats that.
const MIN_FONT_SCALE = 0.6;

const MAX_SLIDES = 500;
const MAX_BLOCKS_PER_SLIDE = 1000;
const MAX_TOTAL_BLOCKS = 10000;
const MAX_ADAPTED_BLOCKS_PER_SLIDE = 2000;
const MAX_TOTAL_ADAPTED_BLOCKS = 20000;
const MAX_TEXT_LENGTH = 1000000;
/**
 * Maximum total text length accepted by `deckToPptx`.
 *
 * Exported so adapters that pre-process text can stop before doing unbounded work on a deck the
 * renderer will reject.
 */
export const MAX_TOTAL_TEXT_LENGTH = 8000000;
const MAX_LINE_BREAKS = 10000;
const MAX_TOTAL_LINE_BREAKS = 50000;
const MAX_HIGHLIGHT_TERMS = 128;
const MAX_HIGHLIGHT_WORK = 8000000;
const MAX_TOTAL_HIGHLIGHT_WORK = 32000000;
const MAX_HIGHLIGHT_TRANSITIONS = 4096;
const MAX_TOTAL_HIGHLIGHT_TRANSITIONS = 32768;
const TEXT_CHUNK_SIZE = 64 * 1024;
// The deck's own data-URL strings stay alive alongside the decoded bytes for the whole export, so
// the aggregate budgets are set for both to fit comfortably inside a Worker's 128 MiB heap.
// Each SVG picture is two parts (the SVG and its PNG stand-in); the byte and pixel budgets below
// are what bound memory.
const MAX_MEDIA_COUNT = 1024;
const MAX_MEDIA_ENCODED_BYTES = 24 * 1024 * 1024;
const MAX_TOTAL_MEDIA_ENCODED_BYTES = 48 * 1024 * 1024;
const MAX_MEDIA_DECODED_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_MEDIA_DECODED_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 8192;
const MAX_IMAGE_PIXELS = 16777216;
const MAX_TOTAL_IMAGE_PIXELS = 67108864;

const COLORS = {
  page: "F5F1EB",
  surface: "FFF9EF",
  surfaceSoft: "FFF4E6",
  text: "2B0B05",
  muted: "7B6254",
  subtle: "A89082",
  border: "EAD6C4",
  borderLight: "F2E3D5",
  orange: "FF5F2E",
  ruby: "FF6633",
  tangerine: "F6821F",
  mango: "FBAD41",
};
const HIGHLIGHT_COLOR = {rgb: COLORS.orange, alpha: 1};


// Normalizes CR/CRLF to LF and replaces characters XML 1.0 cannot carry (controls, lone
// surrogates, U+FFFE/U+FFFF) with U+FFFD. Copies clean spans, not characters: per-character
// concatenation builds a rope the size of the deck text, which a Worker heap cannot afford.
function normalizeXml(value: unknown): string {
  const input = String(value ?? "");
  const parts = [];
  let start = 0;
  for (let i = 0; i < input.length; ++i) {
    const code = input.charCodeAt(i);
    if (code === 9 || code === 10 || (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd)) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        ++i;
        continue;
      }
    }
    parts.push(input.slice(start, i));
    if (code === 13) {
      parts.push("\n");
      if (input.charCodeAt(i + 1) === 10) ++i;
    } else {
      parts.push("\ufffd");
    }
    start = i + 1;
  }
  if (start === 0) return input;
  parts.push(input.slice(start));
  return parts.join("");
}

function xmlAttribute(value: unknown): string {
  return normalizeXml(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

// Yields `value` with &, < and > escaped, as the clean spans between them.
function* escapedText(value: string): Generator<string, void, unknown> {
  let start = 0;
  for (let i = 0; i < value.length; ++i) {
    const code = value.charCodeAt(i);
    if (code !== 38 && code !== 60 && code !== 62) continue;
    if (i > start) yield value.slice(start, i);
    yield code === 38 ? "&amp;" : code === 60 ? "&lt;" : "&gt;";
    start = i + 1;
  }
  if (start < value.length) yield value.slice(start);
}

// Encodes a string generator into ~64 KiB byte chunks, so the ZIP's CompressionStream sees a few
// large writes rather than one per run. `highWaterMark: 0` keeps generation lazy until the archive
// reaches this part.
function textStream(generator: Generator<string, void, unknown>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    pull(controller) {
      const parts = [];
      let length = 0;
      while (length < TEXT_CHUNK_SIZE) {
        const result = generator.next();
        if (result.done) {
          if (parts.length) controller.enqueue(encoder.encode(parts.join("")));
          controller.close();
          return;
        }
        parts.push(result.value);
        length += result.value.length;
      }
      controller.enqueue(encoder.encode(parts.join("")));
    },
    cancel(reason) {
      generator.return(reason);
    },
  }, {highWaterMark: 0});
}

function primitiveNumber(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return NaN;
  if (typeof value === "string" && value.trim() === "") return NaN;
  return Number(value);
}

function numberOr(value: unknown, fallback: number, minimum = -Infinity, maximum = Infinity): number {
  const number = primitiveNumber(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, number));
}

function cssNumber(value: unknown, fallback: number, minimum: number, maximum: number): number {
  if (!value) return fallback;
  return numberOr(value, fallback, minimum, maximum);
}

function opacity(value: unknown, fallback = 1): number {
  return numberOr(value, fallback, 0, 1);
}

function positionPixels(value: unknown, fallback = 0): number {
  return numberOr(value, fallback,
    -MAX_DRAWING_COORDINATE / PX_TO_EMU,
    MAX_DRAWING_COORDINATE / PX_TO_EMU);
}

function sizePixels(value: unknown, fallback: number): number {
  return numberOr(value, fallback, 0, MAX_DRAWING_COORDINATE / PX_TO_EMU);
}

function emuPosition(value: number): number {
  return Math.max(-MAX_DRAWING_COORDINATE,
    Math.min(MAX_DRAWING_COORDINATE, Math.round(value * PX_TO_EMU)));
}

function emuSize(value: number): number {
  return Math.max(1, Math.min(MAX_DRAWING_COORDINATE, Math.round(Math.max(0, value) * PX_TO_EMU)));
}

function emuLength(value: number): number {
  return Math.max(0, Math.min(MAX_DRAWING_COORDINATE, Math.round(Math.max(0, value) * PX_TO_EMU)));
}

function boxFromPixels(x: unknown, y: unknown, width: unknown, height: unknown): Box {
  return {
    x: emuPosition(positionPixels(x)),
    y: emuPosition(positionPixels(y)),
    width: emuSize(sizePixels(width, 1)),
    height: emuSize(sizePixels(height, 1)),
  };
}

function blockBox(block: PreparedBlock, defaultWidth: number, defaultHeight: number): Box {
  return boxFromPixels(
    positionPixels(block.x),
    positionPixels(block.y),
    sizePixels(block.w, defaultWidth),
    sizePixels(block.h, defaultHeight),
  );
}

// The basic CSS named colors (CSS Level 1 plus orange). The editor's color fields write hex, so
// other names -- only reachable by authoring props over the GADGET binding -- fall back.
const NAMED_COLORS: Record<string, string> = {
  black: "000000", silver: "C0C0C0", gray: "808080", grey: "808080", white: "FFFFFF",
  maroon: "800000", red: "FF0000", purple: "800080", fuchsia: "FF00FF", magenta: "FF00FF",
  green: "008000", lime: "00FF00", olive: "808000", yellow: "FFFF00", navy: "000080",
  blue: "0000FF", teal: "008080", aqua: "00FFFF", cyan: "00FFFF", orange: "FFA500",
};

// {rgb, alpha} for #rgb[a]/#rrggbb[aa], rgb()/rgba() with 0-255 or percentage channels, and the
// named colors above; null for `transparent`; undefined for anything else.
function parseCssColor(input: string): Color | null | undefined {
  const lower = input.toLowerCase();
  if (lower === "transparent") return null;
  if (Object.hasOwn(NAMED_COLORS, lower)) return {rgb: NAMED_COLORS[lower], alpha: 1};
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(lower);
  if (hex) {
    const digits = hex[1].length <= 4 ? hex[1].replace(/./g, "$&$&") : hex[1];
    return {
      rgb: digits.slice(0, 6).toUpperCase(),
      alpha: digits.length === 8 ? parseInt(digits.slice(6), 16) / 255 : 1,
    };
  }
  const functional = /^rgba?\(([^()]*)\)$/.exec(lower);
  if (!functional) return undefined;
  const parts = functional[1].trim().split(/\s*[,/]\s*|\s+/);
  if (parts.length !== 3 && parts.length !== 4) return undefined;
  const channels = parts.map((part, index) => {
    const percent = part.endsWith("%");
    const number = Number(percent ? part.slice(0, -1) : part);
    const maximum = index === 3 ? 1 : 255;
    return Math.max(0, Math.min(maximum, percent ? number / 100 * maximum : number));
  });
  if (channels.some(Number.isNaN)) return undefined;
  return {
    rgb: channels.slice(0, 3).map(channel => Math.round(channel).toString(16).padStart(2, "0"))
      .join("").toUpperCase(),
    alpha: channels.length === 4 ? channels[3] : 1,
  };
}

function parseColor(value: unknown, fallback: string | null = null): Color | null {
  let input = typeof value === "string" ? value.trim() : "";
  if (!input && fallback) input = fallback;
  const color = parseCssColor(input);
  if (color !== undefined) return color;
  return fallback && input !== fallback ? parseColor(fallback) : null;
}

function solidFill(color: Color | null, shapeOpacity = 1): string {
  if (!color) return "<a:noFill/>";
  const alpha = Math.round(opacity(shapeOpacity) * color.alpha * 100000);
  const alphaXml = alpha === 100000 ? "" : `<a:alpha val="${alpha}"/>`;
  return `<a:solidFill><a:srgbClr val="${color.rgb}">${alphaXml}</a:srgbClr></a:solidFill>`;
}

// `dashed` reproduces the browser's fixed `stroke-dasharray: 6 6` (or a CSS dashed border): the
// preset dash scales with the stroke width, so the 6px dash is expressed relative to it instead.
function lineXml(color: Color | null, widthPixels = 0, dashed = false, shapeOpacity = 1, arrow = false, join = ""): string {
  const width = Math.max(0, Math.min(MAX_DRAWING_COORDINATE,
    Math.round(numberOr(widthPixels, 0, 0, 1000) * PX_TO_LINE_EMU)));
  if (!color || width === 0) return "<a:ln><a:noFill/></a:ln>";
  let xml = `<a:ln w="${width}" cap="rnd">${solidFill(color, shapeOpacity)}`;
  if (dashed) {
    // Bounded to the schema's integer maximum, which a hairline would otherwise exceed.
    const dash = Math.min(MAX_DRAWING_COORDINATE, Math.round(6 / (width / PX_TO_LINE_EMU) * 100000));
    xml += `<a:custDash><a:ds d="${dash}" sp="${dash}"/></a:custDash>`;
  } else {
    xml += '<a:prstDash val="solid"/>';
  }
  xml += join;
  // The browser's marker is a 9x6 triangle in stroke widths; PowerPoint's largest preset is 5x5.
  if (arrow) xml += '<a:headEnd type="none"/><a:tailEnd type="triangle" w="lg" len="lg"/>';
  return xml + "</a:ln>";
}

function gradientFill(stops: Array<{position: number; color: unknown}>, angle = 0, shapeOpacity = 1): string {
  let xml = '<a:gradFill rotWithShape="1"><a:gsLst>';
  for (const stop of stops) {
    const color = parseColor(stop.color, "#000000")!;
    const alpha = Math.round(opacity(shapeOpacity) * color.alpha * 100000);
    xml += `<a:gs pos="${stop.position}"><a:srgbClr val="${color.rgb}">`;
    if (alpha !== 100000) xml += `<a:alpha val="${alpha}"/>`;
    xml += "</a:srgbClr></a:gs>";
  }
  return xml + `</a:gsLst><a:lin ang="${angle}" scaled="1"/></a:gradFill>`;
}

function presetGeometry(preset: string, radius: number, width: number, height: number): string {
  if (preset !== "roundRect") return `<a:prstGeom prst="${preset}"><a:avLst/></a:prstGeom>`;
  const shortSide = Math.max(1, Math.min(width, height));
  const adjustment = Math.round(Math.max(0, Math.min(50000, radius / shortSide * 100000)));
  return `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val ${adjustment}"/></a:avLst></a:prstGeom>`;
}

function transformXml(box: Box, extra = ""): string {
  return `<a:xfrm${extra}><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.width}" cy="${box.height}"/></a:xfrm>`;
}

function nextShapeId(state: RenderState): number {
  return state.nextShapeId++;
}

function shapeXml(state: RenderState, name: string, box: Box, options: ShapeOptions = {}): string {
  const id = nextShapeId(state);
  const preset = options.preset || "rect";
  const fill = options.fill === undefined ? "<a:noFill/>" : options.fill;
  const line = options.line || "<a:ln><a:noFill/></a:ln>";
  const descr = options.descr == null ? "" : ` descr="${xmlAttribute(options.descr)}"`;
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xmlAttribute(name)}"${descr}/>` +
    `<p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${transformXml(box)}` +
    `${presetGeometry(preset, options.radius || 0, box.width / PX_TO_EMU, box.height / PX_TO_EMU)}` +
    `${fill}${line}</p:spPr></p:sp>`;
}

function* linesOf(text: string): Generator<string, void, unknown> {
  let start = 0;
  while (true) {
    const end = text.indexOf("\n", start);
    if (end < 0) {
      yield text.slice(start);
      return;
    }
    yield text.slice(start, end);
    start = end + 1;
  }
}

function fontSizeHundredths(pixels: unknown): number {
  return Math.max(100, Math.min(400000,
    Math.round(cssNumber(pixels, 12, 1, 1000) * PX_TO_POINT * 100)));
}

function letterSpacingHundredths(value: unknown, fontPixels: number): number {
  if (typeof value === "number") {
    return Math.round(numberOr(value, 0, -50, 50) * PX_TO_POINT * 100);
  }
  if (typeof value !== "string") return 0;
  const match = /^\s*(-?(?:\d+(?:\.\d*)?|\.\d+))\s*(em|px)\s*$/i.exec(value);
  if (!match) return 0;
  const amount = Number(match[1]);
  const points = match[2].toLowerCase() === "em"
    ? amount * fontPixels * PX_TO_POINT
    : amount * PX_TO_POINT;
  return Math.round(Math.max(-40, Math.min(40, points)) * 100);
}

function runProperties(style: TextStyle, colorOverride?: Color | null): string {
  const color = colorOverride || style.color;
  const size = fontSizeHundredths(style.fontSize);
  const bold = isBold(style.weight) ? ' b="1"' : ' b="0"';
  const spacing = letterSpacingHundredths(style.letterSpacing, cssNumber(style.fontSize, 12, 1, 1000));
  const spacingXml = spacing ? ` spc="${spacing}"` : "";
  // An adapter may name the Latin font its format renders in; anything but a plain family name is Arial.
  const latin = /^[A-Za-z0-9 -]{1,64}$/.test(style.fontFamily ?? "") ? style.fontFamily : "Arial";
  return `lang="en-US" sz="${size}"${bold}${spacingXml} dirty="0"` +
    `>${solidFill(color)}<a:latin typeface="${latin}"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/>`;
}

// Comma-delimited, trimmed, deduplicated in order. Bounded by delimited entries while scanning, so
// a persisted flood of separators is rejected before any per-entry allocation.
function parseHighlightTerms(value: string, label: string): string[] {
  const terms = new Set<string>();
  let entries = 0;
  for (let start = 0; start <= value.length; ++entries) {
    if (entries === MAX_HIGHLIGHT_TERMS) {
      throw new Error(`${label} has too many comma-separated title highlight entries (maximum ${MAX_HIGHLIGHT_TERMS}).`);
    }
    let end = value.indexOf(",", start);
    if (end < 0) end = value.length;
    if (end > start) {
      const term = value.slice(start, end).trim();
      if (term) terms.add(term);
    }
    start = end + 1;
  }
  return [...terms];
}

// Marks every code unit covered by a literal, case-sensitive match of a term, spanning line
// breaks like the browser renderer. The browser wraps each term's matches, in order, in the markup
// built so far, so a later term cannot match across an earlier highlight's edge (and one wholly
// inside it changes nothing): a match counts only where nothing is marked yet. Bounds the search
// work and the mark changes between adjacent non-newline characters -- each of which adds a text
// run to the paragraph -- before any XML is produced.
function highlightMarks(text: string, terms: string[], label: string, limits: ExportLimits): Uint8Array {
  const work = text.length * terms.length;
  if (work > MAX_HIGHLIGHT_WORK) {
    throw new Error(`${label} title highlights are too complex for PowerPoint export.`);
  }
  limits.totalHighlightWork += work;
  if (limits.totalHighlightWork > MAX_TOTAL_HIGHLIGHT_WORK) {
    throw new Error("Deck title highlights are too complex for PowerPoint export.");
  }
  const marks = new Uint8Array(text.length);
  for (const term of terms) {
    for (let found = text.indexOf(term); found >= 0; found = text.indexOf(term, found + term.length)) {
      const end = found + term.length;
      let marked = false;
      for (let i = found; i < end && !marked; ++i) marked = marks[i] === 1;
      if (!marked) marks.fill(1, found, end);
    }
  }
  let transitions = 0;
  for (let i = 1; i < text.length; ++i) {
    if (marks[i] !== marks[i - 1] && text.charCodeAt(i) !== 10 && text.charCodeAt(i - 1) !== 10) {
      ++transitions;
    }
  }
  if (transitions > MAX_HIGHLIGHT_TRANSITIONS) {
    throw new Error(`${label} title highlights would create too many PowerPoint text runs (maximum ${MAX_HIGHLIGHT_TRANSITIONS} transitions).`);
  }
  limits.totalHighlightTransitions += transitions;
  if (limits.totalHighlightTransitions > MAX_TOTAL_HIGHLIGHT_TRANSITIONS) {
    throw new Error(`Deck title highlights would create too many PowerPoint text runs (maximum ${MAX_TOTAL_HIGHLIGHT_TRANSITIONS} transitions total).`);
  }
  return marks;
}

// The bullet's size as a percentage of the text's (ST_TextBulletSizePercent: 25% to 400%, in
// thousandths of a percent) whose disc is the browser's dot.
function bulletSizePercent(style: TextStyle): number {
  const fontSize = cssNumber(style.fontSize, 12, 1, 1000);
  return Math.round(Math.max(25, Math.min(400, BULLET_DOT / ARIAL_BULLET_DISC / fontSize * 100))) * 1000;
}

function* paragraphXml(text: string, style: TextStyle, options: ParagraphOptions = {}): Generator<string, void, unknown> {
  const alignment = ({left: "l", center: "ctr", right: "r"} as Record<string, string>)[style.align ?? ""] || "l";
  // CSS line-height is a multiple of the font size; lnSpc percentages are multiples of the
  // consumer's single spacing (1.2em). Exact spcPts would be right in PowerPoint but Google Slides
  // converts it back to a percentage, so the divided percentage is the value consumers agree on.
  const lineSpacing = Math.round(cssNumber(style.lineHeight, 1.2, 0.5, 4) / PPT_SINGLE_LINE * 100000);
  let properties = `<a:pPr algn="${alignment}" fontAlgn="base"`;
  if (options.bullet) properties += ` marL="${Math.round(18 * PX_TO_EMU)}" indent="-${Math.round(18 * PX_TO_EMU)}"`;
  properties += `><a:lnSpc><a:spcPct val="${lineSpacing}"/></a:lnSpc>`;
  if (options.spacingAfter) {
    properties += `<a:spcAft><a:spcPts val="${Math.round(options.spacingAfter * PX_TO_POINT * 100)}"/></a:spcAft>`;
  }
  if (options.bullet) {
    properties += `<a:buClr><a:srgbClr val="${COLORS.tangerine}"/></a:buClr>` +
      `<a:buSzPct val="${bulletSizePercent(style)}"/><a:buFont typeface="Arial"/><a:buChar char="&#x2022;"/>`;
  } else {
    properties += "<a:buNone/>";
  }
  properties += "</a:pPr>";
  yield `<a:p>${properties}`;
  const marks = options.highlightMarks;
  const normalRun = `<a:r><a:rPr ${runProperties(style)}</a:rPr><a:t xml:space="preserve">`;
  const highlightRun = marks
    ? `<a:r><a:rPr ${runProperties(style, options.highlightColor || HIGHLIGHT_COLOR)}</a:rPr><a:t xml:space="preserve">`
    : normalRun;
  const breakXml = `<a:br><a:rPr ${runProperties(style)}</a:rPr></a:br>`;
  // One run per maximal same-mark span within a line; `<a:br>` between lines.
  let start = 0;
  for (let end = 0; end <= text.length; ++end) {
    const lineBreak = end === text.length || text.charCodeAt(end) === 10;
    if (!lineBreak && (!marks || marks[end] === marks[start])) continue;
    if (end > start) {
      yield marks && marks[start] ? highlightRun : normalRun;
      yield* escapedText(text.slice(start, end));
      yield "</a:t></a:r>";
    }
    // The break carries the run's size: a bare <a:br/> takes the master's 18pt, which sets an empty
    // line (a blank line between paragraphs of text) at the wrong height.
    if (lineBreak && end < text.length) yield breakXml;
    start = lineBreak ? end + 1 : end;
  }
  yield `<a:endParaRPr ${runProperties(style)}</a:endParaRPr></a:p>`;
}

// PresentationML text cannot be clipped. "grow" lets the consumer extend an auto-height box to
// its own wrapping; a scale shrinks text inside a fixed surface (the card body), the nearest native
// equivalent of the browser's overflow: hidden. The scale is written out because PowerPoint draws
// the stored `fontScale` and only refits when the text is edited. It stops at MIN_FONT_SCALE: text
// that still doesn't fit overflows its surface, as it would in PowerPoint, rather than turning
// unreadably small. The line spacing scales with the font (lnSpc is a percentage), so no
// `lnSpcReduction` is written: the browser's line-height doesn't tighten either.
function autofitXml(autofit: TextShapeOptions["autofit"]): string {
  if (autofit === "grow") return "<a:spAutoFit/>";
  if (typeof autofit !== "number") return "<a:noAutofit/>";
  const scale = Math.round(Math.max(MIN_FONT_SCALE, Math.min(1, autofit)) * 100000);
  return scale === 100000 ? "<a:normAutofit/>" : `<a:normAutofit fontScale="${scale}"/>`;
}

// How far below the browser's first baseline PowerPoint sets it, in CSS pixels. CSS splits a line's
// leading evenly above and below the glyphs. LibreOffice puts all of it above them (its baseline is
// a descent above the line's bottom), so for LibreOffice the difference is the half-leading.
// PowerPoint, the renderer this targets, puts only part of the extra leading above the first line:
// measured in PowerPoint for the web over 86 text boxes, a top- or bottom-anchored box needs the
// half-leading of a single (1em) line plus 0.2em per 1em of line-height above 1 (the half-leading
// would set loose text, line-height 1.5 and up, about 3px too high). The trade-off: LibreOffice now
// draws loose text up to 0.3em per extra 1em of line-height too low. A centred box (anchor "ctr")
// does take the full half-leading in PowerPoint, so it keeps it. Quick Look splits the leading like
// CSS, so it draws the corrected text too high.
function firstBaselineShift(style: TextStyle, anchor: string): number {
  const fontSize = cssNumber(style.fontSize, 12, 1, 1000);
  const lineHeight = cssNumber(style.lineHeight, 1.2, 0.5, 4);
  const singleHalfLeading = (1 - ARIAL_ASCENT - ARIAL_DESCENT) / 2;
  if (anchor === "ctr") return (singleHalfLeading + (lineHeight - 1) / 2) * fontSize;
  return (singleHalfLeading + PPT_EXTRA_LEADING_ABOVE * (lineHeight - 1)) * fontSize;
}

// The browser's first baseline below the top of a line box: half the leading, then the ascent.
function cssBaseline(fontSize: number, lineHeight: number): number {
  return ((lineHeight - ARIAL_ASCENT - ARIAL_DESCENT) / 2 + ARIAL_ASCENT) * fontSize;
}

function* textShapeXml(state: RenderState, name: string, box: Box, style: TextStyle, source: TextSource, options: TextShapeOptions = {}): Generator<string, void, unknown> {
  const id = nextShapeId(state);
  const descr = options.descr == null ? "" : ` descr="${xmlAttribute(options.descr)}"`;
  const preset = options.preset || "rect";
  const fill = options.fill === undefined ? "<a:noFill/>" : options.fill;
  const line = options.line || "<a:ln><a:noFill/></a:ln>";
  const insets = {...options.insets};
  const anchor = options.anchor === "middle" ? "ctr" : options.anchor === "bottom" ? "b" : "t";
  // Raise the text by the baseline shift so it lands where the browser draws it: a bare text box
  // moves; a drawn surface (pill, placeholder) stays put and its insets take the shift instead.
  const shift = firstBaselineShift(style, anchor);
  if (options.fill === undefined && options.line === undefined) {
    box = {...box, y: emuPosition(box.y / PX_TO_EMU - shift)};
  } else if (anchor === "ctr") {
    if (shift > 0) insets.bottom = (insets.bottom || 0) + 2 * shift;
    else insets.top = (insets.top || 0) - 2 * shift;
  } else if (anchor === "t") {
    insets.top = Math.max(0, (insets.top || 0) - shift);
  } else {
    insets.bottom = Math.max(0, (insets.bottom || 0) + shift);
  }
  const wrap = options.wrap === false ? "none" : "square";
  const nonVisual = options.title
    ? '<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="title"/></p:nvPr>'
    : '<p:cNvSpPr txBox="1"/><p:nvPr/>';
  yield `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${xmlAttribute(name)}"${descr}/>` +
    nonVisual + '</p:nvSpPr><p:spPr>' + transformXml(box) +
    presetGeometry(preset, options.radius || 0, box.width / PX_TO_EMU, box.height / PX_TO_EMU) +
    fill + line + '</p:spPr><p:txBody>' +
    `<a:bodyPr wrap="${wrap}" anchor="${anchor}" lIns="${emuLength(insets.left || 0)}" ` +
    `rIns="${emuLength(insets.right || 0)}" tIns="${emuLength(insets.top || 0)}" ` +
    `bIns="${emuLength(insets.bottom || 0)}">` +
    `${autofitXml(options.autofit)}</a:bodyPr><a:lstStyle/>`;
  if (source.items) {
    for (let i = 0; i < source.items.length; ++i) {
      yield* paragraphXml(source.items[i], style, {
        bullet: true,
        spacingAfter: i + 1 < source.items.length ? source.spacingAfter : 0,
      });
    }
    if (!source.items.length) yield* paragraphXml("", style);
  } else {
    yield* paragraphXml(source.text ?? "", style, {highlightMarks: source.highlightMarks, highlightColor: source.highlightColor});
  }
  yield "</p:txBody></p:sp>";
}

function boundedText(value: unknown, label: string, limits: ExportLimits, maximum = MAX_TEXT_LENGTH): string {
  let text = "";
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean") text = String(value);
  if (text.length > maximum) {
    throw new Error(`${label} is too long for PowerPoint export (${text.length} characters; maximum ${maximum}).`);
  }
  limits.totalText += text.length;
  if (limits.totalText > MAX_TOTAL_TEXT_LENGTH) {
    throw new Error(`Deck text is too large for PowerPoint export (maximum ${MAX_TOTAL_TEXT_LENGTH} characters total).`);
  }
  let lineBreaks = 0;
  for (let i = 0; i < text.length; ++i) {
    if (text.charCodeAt(i) === 13) {
      ++lineBreaks;
      if (text.charCodeAt(i + 1) === 10) ++i;
    } else if (text.charCodeAt(i) === 10) {
      ++lineBreaks;
    }
  }
  if (lineBreaks > MAX_LINE_BREAKS) {
    throw new Error(`${label} has too many line breaks for PowerPoint export (maximum ${MAX_LINE_BREAKS}).`);
  }
  limits.totalLineBreaks += lineBreaks;
  if (limits.totalLineBreaks > MAX_TOTAL_LINE_BREAKS) {
    throw new Error(`Deck text has too many line breaks for PowerPoint export (maximum ${MAX_TOTAL_LINE_BREAKS} total).`);
  }
  return normalizeXml(text);
}

function sourceScalar(value: unknown): Scalar {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : undefined;
}

function decodedBase64Length(payload: string): number | null {
  if (!payload || payload.length % 4 !== 0) return null;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return payload.length / 4 * 3 - padding;
}

const BASE64_VALUES = new Int16Array(128).fill(-1);
for (let i = 0; i < 26; ++i) {
  BASE64_VALUES[65 + i] = i;
  BASE64_VALUES[97 + i] = 26 + i;
}
for (let i = 0; i < 10; ++i) BASE64_VALUES[48 + i] = 52 + i;
BASE64_VALUES[43] = 62;
BASE64_VALUES[47] = 63;

function decodeBase64(payload: string, length: number): Uint8Array | null {
  const bytes = new Uint8Array(length);
  let output = 0;
  for (let offset = 0; offset < payload.length; offset += 4) {
    const a = BASE64_VALUES[payload.charCodeAt(offset)];
    const b = BASE64_VALUES[payload.charCodeAt(offset + 1)];
    const thirdPadding = payload[offset + 2] === "=";
    const fourthPadding = payload[offset + 3] === "=";
    const c = thirdPadding ? 0 : BASE64_VALUES[payload.charCodeAt(offset + 2)];
    const d = fourthPadding ? 0 : BASE64_VALUES[payload.charCodeAt(offset + 3)];
    if (a < 0 || b < 0 || c < 0 || d < 0 || (thirdPadding && !fourthPadding) ||
        (offset + 4 !== payload.length && (thirdPadding || fourthPadding)) ||
        (thirdPadding && (b & 15) !== 0) || (fourthPadding && !thirdPadding && (c & 3) !== 0)) {
      return null;
    }
    const value = (a << 18) | (b << 12) | (c << 6) | d;
    if (output < length) bytes[output++] = value >>> 16;
    if (output < length) bytes[output++] = value >>> 8 & 255;
    if (output < length) bytes[output++] = value & 255;
  }
  return output === length ? bytes : null;
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) + bytes[offset + 3]) >>> 0;
}

function pngDimensions(bytes: Uint8Array): {width: number; height: number} | null {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.length < 24 || !signature.every((value, index) => bytes[index] === value)) return null;
  let dimensions = null;
  let sawImageData = false;
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = readUint32(bytes, offset);
    const dataEnd = offset + 8 + length;
    if (dataEnd + 4 > bytes.length) return null;
    if (crc32(bytes.subarray(offset + 4, dataEnd)) !== readUint32(bytes, dataEnd)) return null;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (offset === 8) {
      if (type !== "IHDR" || length !== 13) return null;
      const width = readUint32(bytes, offset + 8);
      const height = readUint32(bytes, offset + 12);
      if (!width || !height) return null;
      dimensions = {width, height};
    } else if (type === "IDAT") {
      sawImageData ||= length > 0;
    } else if (type === "IEND") {
      return length === 0 && sawImageData && dataEnd + 4 === bytes.length ? dimensions : null;
    }
    offset = dataEnd + 4;
  }
  return null;
}

function jpegDimensions(bytes: Uint8Array): {width: number; height: number} | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
      bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return null;
  const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
    0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let dimensions = null;
  let sawScanData = false;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) ++offset;
    if (offset >= bytes.length) return null;
    const marker = bytes[offset++];
    if (marker === 0xd9) {
      return dimensions && sawScanData && offset === bytes.length ? dimensions : null;
    }
    if (marker === 0x00 || marker === 0xd8) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 1 >= bytes.length) return null;
    const segmentLength = bytes[offset] << 8 | bytes[offset + 1];
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;
    if (startOfFrame.has(marker)) {
      // One frame header per image: a second could declare different dimensions from the first,
      // so whichever a consumer trusts, the pixel limits were checked against the other.
      if (dimensions || segmentLength < 8) return null;
      const height = bytes[offset + 3] << 8 | bytes[offset + 4];
      const width = bytes[offset + 5] << 8 | bytes[offset + 6];
      if (!width || !height) return null;
      dimensions = {width, height};
    }
    if (marker === 0xda) {
      offset += segmentLength;
      let scanBytes = 0;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          ++scanBytes;
          ++offset;
          continue;
        }
        const markerOffset = offset;
        while (offset < bytes.length && bytes[offset] === 0xff) ++offset;
        if (offset >= bytes.length) return null;
        const scanMarker = bytes[offset];
        if (scanMarker === 0x00) {
          ++scanBytes;
          ++offset;
          continue;
        }
        if (scanMarker >= 0xd0 && scanMarker <= 0xd7) {
          ++offset;
          continue;
        }
        if (!scanBytes) return null;
        sawScanData = true;
        offset = markerOffset;
        break;
      }
      continue;
    }
    offset += segmentLength;
  }
  return null;
}

// `media` describes the part: {extension, mime, aspect, pixels}. Images are deduplicated by their
// source string (prepareImageSource), not by content: comparing bytes would let colliding
// checksums force quadratic work.
function addMedia(bytes: Uint8Array, media: MediaDescriptor, mediaState: MediaState): Media {
  if (mediaState.media.length >= MAX_MEDIA_COUNT) {
    throw new Error(`Deck contains too many embedded images for PowerPoint export (maximum ${MAX_MEDIA_COUNT}).`);
  }
  const totalPixels = mediaState.totalPixels + media.pixels;
  if (totalPixels > MAX_TOTAL_IMAGE_PIXELS) {
    throw new Error(`Deck images exceed the ${MAX_TOTAL_IMAGE_PIXELS}-pixel aggregate limit.`);
  }
  mediaState.totalPixels = totalPixels;
  const entry = {...media, index: mediaState.media.length + 1, bytes};
  mediaState.media.push(entry);
  return entry;
}

const OMITTED_IMAGE: PreparedImage = {omitted: true};
const IMAGE_DATA_URL = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]*={0,2})$/;

function prepareImageSource(value: unknown, label: string, limits: ExportLimits, mediaState: MediaState): PreparedImage {
  if (typeof value !== "string" || value === "") return {placeholder: "No image"};
  if (value.slice(0, 18).toLowerCase() === "data:image/svg+xml") return OMITTED_IMAGE;
  // Before any scan of the value: a deck can reference one large source from thousands of blocks.
  const cached = mediaState.bySource.get(value);
  if (cached) return cached;
  const result = prepareImageData(value, label, limits, mediaState);
  mediaState.bySource.set(value, result);
  return result;
}

function prepareImageData(value: string, label: string, limits: ExportLimits, mediaState: MediaState): PreparedImage {
  if (value.length > MAX_MEDIA_ENCODED_BYTES + 64) {
    throw new Error(`${label} exceeds the ${MAX_MEDIA_ENCODED_BYTES}-byte encoded-image limit.`);
  }
  const match = IMAGE_DATA_URL.exec(value);
  if (!match) {
    boundedText(value, label, limits);
    return {placeholder: value.startsWith("data:") ? "Unsupported or malformed image" : "Remote image not included"};
  }
  const payload = match[2];
  if (payload.length > MAX_MEDIA_ENCODED_BYTES) {
    throw new Error(`${label} exceeds the ${MAX_MEDIA_ENCODED_BYTES}-byte encoded-image limit.`);
  }
  limits.encodedBytes += payload.length;
  if (limits.encodedBytes > MAX_TOTAL_MEDIA_ENCODED_BYTES) {
    throw new Error(`Deck images exceed the ${MAX_TOTAL_MEDIA_ENCODED_BYTES}-byte aggregate encoded-image limit.`);
  }
  const decodedLength = decodedBase64Length(payload);
  if (decodedLength == null) return {placeholder: "Malformed image data"};
  if (decodedLength > MAX_MEDIA_DECODED_BYTES) {
    throw new Error(`${label} expands beyond the ${MAX_MEDIA_DECODED_BYTES}-byte decoded-image limit.`);
  }
  limits.decodedBytes += decodedLength;
  if (limits.decodedBytes > MAX_TOTAL_MEDIA_DECODED_BYTES) {
    throw new Error(`Deck images exceed the ${MAX_TOTAL_MEDIA_DECODED_BYTES}-byte aggregate decoded-image limit.`);
  }
  const bytes = decodeBase64(payload, decodedLength);
  if (!bytes) return {placeholder: "Malformed image data"};
  const mime = `image/${match[1]}`;
  const dimensions = mime === "image/png" ? pngDimensions(bytes) : jpegDimensions(bytes);
  if (!dimensions) return {placeholder: "Malformed image data"};
  if (dimensions.width > MAX_IMAGE_DIMENSION || dimensions.height > MAX_IMAGE_DIMENSION) {
    throw new Error(`${label} is ${dimensions.width} x ${dimensions.height}; each image dimension must be at most ${MAX_IMAGE_DIMENSION}px.`);
  }
  if (dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
    throw new Error(`${label} is ${dimensions.width} x ${dimensions.height}; images may contain at most ${MAX_IMAGE_PIXELS} pixels.`);
  }
  return {media: addMedia(bytes, {
    extension: mime === "image/png" ? "png" : "jpeg", mime,
    aspect: dimensions.width / dimensions.height, pixels: dimensions.width * dimensions.height,
  }, mediaState)};
}

const SVG_SCRIPT_OPEN = /<(?:[\w.-]+:)?script(?=[\s/>]|$)/gi;
const SVG_SCRIPT_CLOSE = /<\/(?:[\w.-]+:)?script\s*>/gi;
// An event-handler attribute after whitespace, a slash or the previous value's closing quote,
// with its value: quoted (an unclosed quote runs to the end) or bare.
const SVG_EVENT_HANDLER = /(?<=[\s/"'])on[a-z]+\s*=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
// A link attribute (`href`, `xlink:href`, `src`), likewise; only a fragment or image data is kept.
const SVG_LINK = /(?<=[\s/"'])(?:[\w.-]+:)?(?:href|src)\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]*))/gi;
const SAFE_SVG_LINK = /^\s*(?:#|data:image\/)/i;

// SVG markup without script elements (an unclosed one runs to the end), event handlers, or links
// to anything outside the file, which a viewer would fetch on opening it -- CSS `@import` and
// `url()` references in `<style>` and in attributes included. A removed script leaves a space, so
// its neighbours can't join into a new tag. Linear in the markup: a lazy
// `<script[\s\S]*?<\/script>` regex rescans to the end from every unclosed tag.
function sanitizeSvg(svg: string): string {
  const kept: string[] = [];
  let at = 0;
  SVG_SCRIPT_OPEN.lastIndex = 0;
  for (let open = SVG_SCRIPT_OPEN.exec(svg); open; open = SVG_SCRIPT_OPEN.exec(svg)) {
    kept.push(svg.slice(at, open.index));
    const tagEnd = svg.indexOf(">", SVG_SCRIPT_OPEN.lastIndex);
    if (tagEnd < 0) {
      at = svg.length;
    } else if (svg[tagEnd - 1] === "/") {
      at = tagEnd + 1;
    } else {
      SVG_SCRIPT_CLOSE.lastIndex = tagEnd;
      at = SVG_SCRIPT_CLOSE.exec(svg) ? SVG_SCRIPT_CLOSE.lastIndex : svg.length;
    }
    SVG_SCRIPT_OPEN.lastIndex = at;
  }
  kept.push(svg.slice(at));
  return mapSvgTags(sanitizeSvgStyleSheets(kept.join(" ")), (tag) => (SVG_HREF_ANIMATION.test(tag) ? tag.replace(SVG_ATTRIBUTE_NAME, "") : tag)
    .replace(SVG_EVENT_HANDLER, "")
    .replace(SVG_LINK, (link: string, ...values: Array<string | undefined>) => SAFE_SVG_LINK.test(values[0] ?? values[1] ?? values[2] ?? "") ? link : "")
    .replace(SVG_QUOTED_ATTRIBUTE, (attribute: string, name: string, double?: string, single?: string) => {
      const decoded = decodeXmlText(double ?? single ?? "");
      const clean = sanitizeSvgCss(decoded);
      return clean === decoded ? attribute : name + '"' + escapeXmlText(clean).replace(/"/g, "&quot;") + '"';
    }));
}

// `svg` with each tag passed through `clean`, and its text, comments and CDATA left as they are:
// attributes exist only inside tags. A tag runs to the first `>` outside quotes (one left open,
// to the end of the markup).
function mapSvgTags(svg: string, clean: (tag: string) => string): string {
  let out = "", at = 0;
  for (let lt = svg.indexOf("<"); lt >= 0; lt = svg.indexOf("<", at)) {
    const opaque = svg.startsWith("<!--", lt) ? "-->" : svg.startsWith("<![CDATA[", lt) ? "]]>" : null;
    if (opaque) {
      const close = svg.indexOf(opaque, lt);
      const end = close < 0 ? svg.length : close + opaque.length;
      out += svg.slice(at, end);
      at = end;
      continue;
    }
    let end = lt + 1, quote = "";
    for (; end < svg.length; end++) {
      const c = svg[end];
      if (quote) { if (c === quote) quote = ""; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    end = Math.min(end + 1, svg.length);
    out += svg.slice(at, lt) + clean(svg.slice(lt, end));
    at = end;
  }
  return out + svg.slice(at);
}

// An animation that writes a link (`<set attributeName="href" to="https://…">`), which would get
// past the link check; without its attributeName it animates nothing.
const SVG_HREF_ANIMATION = /^<\s*(?:[\w.-]+:)?(?:animate|set)(?=[\s/>])[\s\S]*?\sattributeName\s*=\s*["']?\s*(?:[\w.-]+:)?href\b/i;
const SVG_ATTRIBUTE_NAME = /\sattributeName\s*=\s*(?:"[^"]*"|'[^']*'|[^\s/>]+)/gi;
const SVG_STYLE_OPEN = /<(?:[\w.-]+:)?style(?=[\s/>]|$)/gi;
const SVG_STYLE_CLOSE = /<\/(?:[\w.-]+:)?style\s*>/gi;
// A quoted attribute: its name with the `=`, and its value in double or single quotes.
const SVG_QUOTED_ATTRIBUTE = /(?<=[\s/"'])([\w.:-]+\s*=\s*)(?:"([^"]*)"|'([^']*)')/g;

// Each `<style>` element's CSS through sanitizeSvgCss, rewritten only when that removes something.
function sanitizeSvgStyleSheets(svg: string): string {
  let out = "", at = 0;
  SVG_STYLE_OPEN.lastIndex = 0;
  for (let open = SVG_STYLE_OPEN.exec(svg); open; open = SVG_STYLE_OPEN.exec(svg)) {
    const tagEnd = svg.indexOf(">", SVG_STYLE_OPEN.lastIndex);
    if (tagEnd < 0) break;
    if (svg[tagEnd - 1] === "/") { SVG_STYLE_OPEN.lastIndex = tagEnd + 1; continue; }
    SVG_STYLE_CLOSE.lastIndex = tagEnd;
    const close = SVG_STYLE_CLOSE.exec(svg);
    const end = close ? close.index : svg.length;
    const css = decodeXmlText(svg.slice(tagEnd + 1, end));
    const clean = sanitizeSvgCss(css);
    if (clean !== css) {
      out += svg.slice(at, tagEnd + 1) + escapeXmlText(clean);
      at = end;
    }
    SVG_STYLE_OPEN.lastIndex = close ? SVG_STYLE_CLOSE.lastIndex : svg.length;
  }
  return out + svg.slice(at);
}

// Character data as an XML parser reads it: CDATA sections as written, comments and tags left out,
// and character references decoded.
function decodeXmlText(xml: string): string {
  return xml.replace(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<!--[\s\S]*?(?:-->|$)|<[^>]*>?|&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (match: string, cdata: string | undefined, entity: string | undefined) => {
      if (cdata !== undefined) return cdata;
      if (entity === undefined) return "";
      const lower = entity.toLowerCase();
      if (!lower.startsWith("#")) return {amp: "&", lt: "<", gt: ">", quot: '"', apos: "'"}[lower] ?? match;
      const code = lower.startsWith("#x") ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
    });
}

function escapeXmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// CSS a viewer would fetch from outside the file: a CSS escape that spells an ASCII letter
// (`@\69mport`) is read as the letter, `@import` rules are removed, and a `url()` naming anything
// but a fragment or image data becomes `none`. Unchanged when there is nothing to remove.
const CSS_LETTER_ESCAPE = /\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([g-z]))/gi;
const CSS_IMPORT = /@import\b[^;]*;?/gi;
const CSS_URL = /url\(\s*(?:"([^"]*)"\s*\)|'([^']*)'\s*\)|([^)]*)(?:\)|$))/gi;
const SAFE_CSS_URL = /^(#|data:image\/)/i;
function sanitizeSvgCss(css: string): string {
  if (!/@|url|\\/i.test(css)) return css;
  const spelled = css.replace(CSS_LETTER_ESCAPE, (escape: string, hex: string | undefined, letter: string | undefined) => {
    const char = letter ?? String.fromCharCode(Math.min(parseInt(hex ?? "", 16), 0xffff));
    return /^[a-z]$/i.test(char) ? char : escape;
  });
  const clean = spelled.replace(CSS_IMPORT, "").replace(CSS_URL, (token: string, double?: string, single?: string, bare?: string) =>
    SAFE_CSS_URL.test((double ?? single ?? bare ?? "").trim()) ? token : "none");
  return clean === spelled ? css : clean;
}

/**
 * An image block's `svgMarkup` -- SVG artwork an adapter supplies beside a PNG `src` -- ready to
 * embed as the picture's SVG part, with the PNG as the fallback for viewers without SVG support.
 * Scripts, inline event handlers and outside links are stripped, the namespaces a standalone SVG file needs are
 * added, and `fit: "fill"` stretches it as the PNG is. Null when there is no `<svg>` element.
 */
function prepareSvgSource(value: unknown, fit: string | undefined, label: string, limits: ExportLimits, mediaState: MediaState): PreparedSvg | null {
  if (typeof value !== "string" || !value.trim()) return null;
  if (value.length > MAX_MEDIA_ENCODED_BYTES) {
    throw new Error(`${label} exceeds the ${MAX_MEDIA_ENCODED_BYTES}-byte encoded-image limit.`);
  }
  const key = "svg:" + fit + ":" + value;
  const cached = mediaState.bySvgSource.get(key);
  if (cached !== undefined) return cached;
  let result: PreparedSvg | null = null;
  let svg = value.trim();
  const start = svg.search(/<svg[\s>]/i);
  if (start >= 0) {
    svg = sanitizeSvg(svg.slice(start));
    const open = /^<svg\b[^>]*>/i.exec(svg);
    if (open) {
      let tag = open[0];
      if (!/\sxmlns\s*=/.test(tag)) tag = tag.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
      if (/xlink:/.test(svg) && !/\sxmlns:xlink\s*=/.test(tag)) tag = tag.replace(/^<svg/i, '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
      if (fit === "fill") tag = tag.replace(/\spreserveAspectRatio\s*=\s*("[^"]*"|'[^']*')/i, "").replace(/^<svg/i, '<svg preserveAspectRatio="none"');
      svg = tag + svg.slice(open[0].length);
      // The aspect ratio comes from the viewBox, else the width and height attributes.
      const viewBox = /\sviewBox\s*=\s*["']\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)/i.exec(tag);
      const widthAttribute = /\swidth\s*=\s*["']\s*([\d.]+)(px)?\s*["']/i.exec(tag);
      const heightAttribute = /\sheight\s*=\s*["']\s*([\d.]+)(px)?\s*["']/i.exec(tag);
      const width = viewBox ? Number(viewBox[1]) : widthAttribute ? Number(widthAttribute[1]) : 0;
      const height = viewBox ? Number(viewBox[2]) : heightAttribute ? Number(heightAttribute[1]) : 0;
      const bytes = encoder.encode(svg);
      limits.encodedBytes += bytes.length;
      if (limits.encodedBytes > MAX_TOTAL_MEDIA_ENCODED_BYTES) {
        throw new Error(`Deck images exceed the ${MAX_TOTAL_MEDIA_ENCODED_BYTES}-byte aggregate encoded-image limit.`);
      }
      const aspect = width > 0 && height > 0 ? width / height : null;
      result = {media: addMedia(bytes, {extension: "svg", mime: "image/svg+xml", aspect, pixels: 0}, mediaState), aspect};
    }
  }
  mediaState.bySvgSource.set(key, result);
  return result;
}

function prepareBlock(source: unknown, slideIndex: number, blockIndex: number, limits: ExportLimits, mediaState: MediaState): PreparedBlock {
  const blockSource: Record<string, unknown> = source !== null && typeof source === "object" && !Array.isArray(source)
    ? source as Record<string, unknown>
    : {};
  const rawProps = blockSource.props;
  const propsSource: Record<string, unknown> = rawProps !== null && typeof rawProps === "object" && !Array.isArray(rawProps)
    ? rawProps as Record<string, unknown>
    : {};
  const label = `Slide ${slideIndex + 1}, block ${blockIndex + 1}`;
  const type = boundedText(blockSource.type, `${label} type`, limits) || "unknown";
  const text = (key: string, maximum = MAX_TEXT_LENGTH) => boundedText(propsSource[key], `${label} ${key}`, limits, maximum);
  // Props the browser renders with `white-space: normal`/`nowrap`: line breaks collapse to spaces.
  const inlineText = (key: string) => text(key).replace(/[\t\n ]+/g, " ").trim();
  const props: PreparedProps = {};
  switch (type) {
    case "sectionLabel":
      props.text = inlineText("text").toUpperCase();
      break;
    case "title": {
      props.text = text("text");
      props.fontSize = sourceScalar(propsSource.fontSize);
      props.weight = sourceScalar(propsSource.weight);
      props.color = text("color");
      props.letterSpacing = text("letterSpacing");
      props.lineHeight = sourceScalar(propsSource.lineHeight);
      props.fontFamily = text("fontFamily");
      const terms = parseHighlightTerms(text("highlight"), label);
      if (terms.length) props.highlightMarks = highlightMarks(props.text, terms, label, limits);
      // An adapter may pick the highlight's colour (e.g. one legible on the slide's background).
      props.highlightColor = text("highlightColor");
      break;
    }
    case "subtitle":
    case "text":
      props.text = text("text");
      props.fontSize = sourceScalar(propsSource.fontSize);
      props.weight = sourceScalar(propsSource.weight);
      props.color = text("color");
      props.align = text("align");
      props.lineHeight = sourceScalar(propsSource.lineHeight);
      props.fontFamily = text("fontFamily");
      if (type === "text") props.letterSpacing = text("letterSpacing");
      break;
    case "bulletList":
      props.text = text("text");
      props.treatment = text("treatment");
      break;
    case "card":
      props.eyebrow = inlineText("eyebrow").toUpperCase();
      props.title = inlineText("title");
      props.body = text("body");
      break;
    case "box":
      props.title = inlineText("title");
      props.body = inlineText("body");
      props.dashed = propsSource.dashed;
      break;
    case "tonePill":
      props.tone = text("tone");
      props.text = inlineText("text").toUpperCase();
      break;
    case "divider":
      props.color = text("color");
      props.opacity = sourceScalar(propsSource.opacity);
      break;
    case "shape":
      props.kind = text("kind");
      props.fill = text("fill");
      props.stroke = text("stroke");
      props.strokeWidth = sourceScalar(propsSource.strokeWidth);
      props.radius = sourceScalar(propsSource.radius);
      props.opacity = sourceScalar(propsSource.opacity);
      break;
    case "image":
      props.fit = text("fit");
      props.objectPosition = text("objectPosition");
      props.radius = sourceScalar(propsSource.radius);
      props.alt = text("alt");
      props.decorative = propsSource.decorative === true;
      props.emptyText = inlineText("emptyText");
      props.image = prepareImageSource(propsSource.src, `${label} image`, limits, mediaState);
      props.svgImage = prepareSvgSource(propsSource.svgMarkup, props.fit, `${label} SVG`, limits, mediaState);
      break;
    case "svg":
      break;
    case "brandBar":
      break;
    case "logo":
      props.text = propsSource.text == null ? null : inlineText("text");
      props.variant = text("variant");
      props.scale = sourceScalar(propsSource.scale);
      props.align = text("align");
      break;
    case "arrow":
      props.x1 = sourceScalar(propsSource.x1);
      props.y1 = sourceScalar(propsSource.y1);
      props.x2 = sourceScalar(propsSource.x2);
      props.y2 = sourceScalar(propsSource.y2);
      props.color = text("color");
      props.label = inlineText("label");
      props.dashed = propsSource.dashed;
      props.width = sourceScalar(propsSource.width);
      break;
    default:
      break;
  }
  return {
    type,
    x: sourceScalar(blockSource.x),
    y: sourceScalar(blockSource.y),
    w: sourceScalar(blockSource.w),
    h: sourceScalar(blockSource.h),
    props,
  };
}


/**
 * Adapts one authored block after the entire deck passes source quotas.
 * Undefined preserves the block; a returned array replaces it in the same z-order position.
 */
export type PptxBlockAdapter = (block: unknown) => readonly unknown[] | undefined;

function prepareDeck(deck: unknown, adaptBlock?: PptxBlockAdapter): PreparedDeck {
  const limits = {
    totalText: 0, totalLineBreaks: 0, totalHighlightWork: 0, totalHighlightTransitions: 0,
    encodedBytes: 0, decodedBytes: 0,
  };
  const mediaState: MediaState = {media: [], bySource: new Map(), bySvgSource: new Map(), totalPixels: 0};
  const deckSource = deck !== null && typeof deck === "object" && !Array.isArray(deck)
    ? deck as Record<string, unknown>
    : null;
  const sourceSlides: unknown[] = deckSource && Array.isArray(deckSource.slides) && deckSource.slides.length > 0
    ? deckSource.slides
    : [{}];
  if (sourceSlides.length > MAX_SLIDES) {
    throw new Error(`Deck has ${sourceSlides.length} slides; PowerPoint export supports at most ${MAX_SLIDES}.`);
  }
  let totalBlocks = 0;
  const sourceBlocksBySlide = sourceSlides.map(source => {
    const slideSource = source !== null && typeof source === "object" && !Array.isArray(source)
      ? source as Record<string, unknown>
      : {};
    return Array.isArray(slideSource.blocks) ? slideSource.blocks : [];
  });
  for (const [slideIndex, sourceBlocks] of sourceBlocksBySlide.entries()) {
    if (sourceBlocks.length > MAX_BLOCKS_PER_SLIDE) {
      throw new Error(`Slide ${slideIndex + 1} has ${sourceBlocks.length} blocks; the export limit is ${MAX_BLOCKS_PER_SLIDE} per slide.`);
    }
    totalBlocks += sourceBlocks.length;
    if (totalBlocks > MAX_TOTAL_BLOCKS) {
      throw new Error(`Deck has more than ${MAX_TOTAL_BLOCKS} blocks, the PowerPoint export limit.`);
    }
  }
  // Validate the entire authored deck before any adapter or expensive block preparation runs.
  let totalAdaptedBlocks = 0;
  const blocksBySlide = adaptBlock ? sourceBlocksBySlide.map((sourceBlocks, slideIndex) => {
    const blocks: unknown[] = [];
    for (const block of sourceBlocks) {
      const replacement = adaptBlock(block);
      const count = replacement === undefined ? 1 : replacement.length;
      if (blocks.length + count > MAX_ADAPTED_BLOCKS_PER_SLIDE) {
        throw new Error(`Slide ${slideIndex + 1} has more than ${MAX_ADAPTED_BLOCKS_PER_SLIDE} adapted blocks, the PowerPoint export limit.`);
      }
      totalAdaptedBlocks += count;
      if (totalAdaptedBlocks > MAX_TOTAL_ADAPTED_BLOCKS) {
        throw new Error(`Deck has more than ${MAX_TOTAL_ADAPTED_BLOCKS} adapted blocks, the PowerPoint export limit.`);
      }
      if (replacement === undefined) blocks.push(block);
      else for (const adapted of replacement) blocks.push(adapted);
    }
    return blocks;
  }) : sourceBlocksBySlide;
  const slides = Array.from(sourceSlides, (source, slideIndex) => {
    const slideSource: Record<string, unknown> = source !== null && typeof source === "object" && !Array.isArray(source)
      ? source as Record<string, unknown>
      : {};
    const rawBackground = slideSource.background;
    const backgroundSource: Record<string, unknown> | null = rawBackground !== null && typeof rawBackground === "object" && !Array.isArray(rawBackground)
      ? rawBackground as Record<string, unknown>
      : null;
    const background = backgroundSource ? {
      color: boundedText(backgroundSource.color, `Slide ${slideIndex + 1} background color`, limits),
      inset: backgroundSource.inset,
      coverOrange: backgroundSource.coverOrange,
    } : null;
    const blocks = Array.from(blocksBySlide[slideIndex], (block, blockIndex) =>
      prepareBlock(block, slideIndex, blockIndex, limits, mediaState));
    const relationshipByMedia = new Map<number, string>();
    const relationships: PreparedRelationship[] = [];
    for (const block of blocks) {
      // A picture's raster part, and its SVG part when it has one.
      for (const [media, slot] of [
        [block.props.image?.media, "relationshipId"],
        [block.props.svgImage?.media, "svgRelationshipId"],
      ] as const) {
        if (!media) continue;
        let relationshipId = relationshipByMedia.get(media.index);
        if (!relationshipId) {
          relationshipId = `rId${relationships.length + 2}`;
          relationshipByMedia.set(media.index, relationshipId);
          relationships.push({id: relationshipId, media});
        }
        block.props[slot] = relationshipId;
      }
    }
    return {background, blocks, relationships};
  });
  return {slides, media: mediaState.media};
}

function pixelBox(block: PreparedBlock, defaultWidth: number, defaultHeight: number): Box {
  return {
    x: positionPixels(block.x),
    y: positionPixels(block.y),
    width: sizePixels(block.w, defaultWidth),
    height: sizePixels(block.h, defaultHeight),
  };
}

// Arial advance widths for U+0020..U+007E in thousandths of an em (Helvetica-compatible metrics),
// regular and bold. Intrinsic-width boxes are sized from these because consumers that ignore
// wrap="none" (Google Slides) wrap anything wider than its box.
const ARIAL_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const ARIAL_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

function isBold(weight: unknown): boolean {
  return numberOr(weight, 400) >= 600;
}

function letterSpacingPixels(value: unknown, fontPixels: number): number {
  return letterSpacingHundredths(value, fontPixels) / 100 / PX_TO_POINT;
}

// Advance width in CSS pixels of `text[start, end)` (line breaks excluded) set in Arial.
function textWidth(text: string, fontSize: number, weight: unknown, letterSpacing = 0, start = 0, end = text.length): number {
  const widths = isBold(weight) ? ARIAL_BOLD_WIDTHS : ARIAL_WIDTHS;
  let units = 0;
  let count = 0;
  for (let i = start; i < end; ++i) {
    const code = text.codePointAt(i)!;
    if (code > 0xffff) ++i;
    if (code === 10) continue;
    units += code >= 32 && code <= 126 ? widths[code - 32] : code > 0xffff ? 1000 : 600;
    ++count;
  }
  return units / 1000 * fontSize + Math.max(0, count - 1) * letterSpacing;
}

// Greedy word wrap at spaces, breaking a word wider than the line mid-word as browsers and
// PowerPoint do. Auto-height boxes also autofit, but card and box children are laid out from this.
function estimateTextHeight(text: string, width: number, fontSize: number, lineHeight: number, weight: unknown, letterSpacing: unknown = "", slack = 2): number {
  const maxWidth = Math.max(1, width);
  const spacing = letterSpacingPixels(letterSpacing, fontSize);
  const spaceWidth = textWidth(" ", fontSize, weight) + spacing;
  let lines = 0;
  for (const line of linesOf(text)) {
    let lineWidth = 0;
    let count = 1;
    for (let start = 0; start <= line.length;) {
      let end = line.indexOf(" ", start);
      if (end < 0) end = line.length;
      const wordWidth = textWidth(line, fontSize, weight, spacing, start, end);
      if (lineWidth && lineWidth + spaceWidth + wordWidth > maxWidth) {
        ++count;
        lineWidth = 0;
      }
      lineWidth += (lineWidth ? spaceWidth : 0) + wordWidth;
      if (lineWidth > maxWidth) {
        count += Math.ceil(lineWidth / maxWidth) - 1;
        lineWidth %= maxWidth;
      }
      start = end + 1;
    }
    lines += count;
  }
  return Math.max(fontSize * lineHeight, lines * fontSize * lineHeight + slack);
}

// Width for a single-line box: measured text plus 2% slack, so a consumer that wraps at the box
// edge (rather than honouring wrap="none") does not break the last glyph onto a second line.
function naturalTextWidth(text: string, fontSize: number, weight: unknown, letterSpacing = 0): number {
  return Math.max(fontSize * 0.5, textWidth(text, fontSize, weight, letterSpacing) * 1.02);
}

/**
 * Measures single-line text as the renderer sets it: Arial at `fontSize` CSS pixels, bold at
 * `weight` >= 600, with `letterSpacing` pixels between glyphs.
 *
 * `width` is the advance sum. At the renderer's natural spacing, the baseline is `ascent` below
 * the line's top. Adapters use these metrics to lay out blocks around text without copying the
 * font tables.
 */
export function measureText(text: unknown, fontSize: number, weight: unknown = 400, letterSpacing = 0): {width: number; ascent: number; lineHeight: number} {
  return {
    width: textWidth(String(text ?? ""), fontSize, weight, letterSpacing),
    ascent: fontSize * ARIAL_ASCENT,
    lineHeight: fontSize * ARIAL_LINE_HEIGHT,
  };
}

function* coverArtworkXml(state: RenderState): Generator<string, void, unknown> {
  const fullSlide = {x: 0, y: 0, width: SLIDE_WIDTH, height: SLIDE_HEIGHT};
  yield shapeXml(state, "Cover gradient", fullSlide, {
    fill: gradientFill([
      {position: 0, color: "#FF5115"},
      {position: 56000, color: "#FF861F"},
      {position: 100000, color: "#FFC02C"},
    ], 2700000),
  });
}

function* renderSectionLabel(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const width = block.w == null ? Math.max(80, naturalTextWidth(props.text ?? "", 10, 600, 0.5) + 4) : sizePixels(block.w, 200);
  const box = blockBox({...block, w: width}, width, 14);
  const style = {
    fontSize: 10, weight: 600, letterSpacing: "0.05em", lineHeight: 1,
    color: parseColor("#FF6633"), align: "left",
  };
  yield* textShapeXml(state, name, box, style, {text: props.text ?? ""}, {wrap: false});
}

// A block with no `w` is an absolutely positioned `width: auto` wrapper in the browser: it
// shrink-to-fits its content, up to the slide's right edge.
function autoWidth(block: PreparedBlock, contentWidth: number): number {
  if (block.w != null) return sizePixels(block.w, contentWidth);
  return Math.max(1, Math.min(contentWidth, 1200 - positionPixels(block.x)));
}

// The widest line of `text` (max-content width), with the same 2% slack as other measured boxes.
function maxContentWidth(text: string, fontSize: number, weight: unknown, letterSpacing: unknown = ""): number {
  const spacing = letterSpacingPixels(letterSpacing, fontSize);
  let widest = 0;
  for (const line of linesOf(text)) widest = Math.max(widest, textWidth(line, fontSize, weight, spacing));
  return Math.max(fontSize * 0.5, widest * 1.02);
}

// The first title block on a slide is its title (every property it needs is set on the shape, so
// nothing is inherited from the master's title style).
function takeTitle(state: RenderState): boolean {
  const title = state.titlePending;
  state.titlePending = false;
  return title;
}

function* renderTitle(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const text = props.text ?? "";
  const fontSize = cssNumber(props.fontSize, 42, 1, 1000);
  const lineHeight = cssNumber(props.lineHeight, 1.08, 0.5, 4);
  const letterSpacing = props.letterSpacing || "-0.04em";
  const width = autoWidth(block, maxContentWidth(text, fontSize, props.weight || 900, letterSpacing));
  const height = block.h == null
    ? estimateTextHeight(text, width, fontSize, lineHeight, props.weight || 900, letterSpacing)
    : sizePixels(block.h, fontSize * lineHeight);
  yield* textShapeXml(state, name, blockBox({...block, w: width, h: height}, width, height), {
    fontSize,
    fontFamily: props.fontFamily,
    weight: props.weight || 900,
    letterSpacing,
    lineHeight,
    color: parseColor(props.color, "#2B0B05"),
    align: "left",
  }, {text, highlightMarks: props.highlightMarks, highlightColor: parseColor(props.highlightColor)}, {autofit: block.h == null && "grow", title: takeTitle(state)});
}

function* renderSubtitle(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const text = props.text ?? "";
  const fontSize = cssNumber(props.fontSize, 19, 1, 1000);
  const lineHeight = cssNumber(props.lineHeight, 1.5, 0.5, 4);
  const width = autoWidth(block, maxContentWidth(text, fontSize, props.weight || 500));
  const height = block.h == null ? estimateTextHeight(text, width, fontSize, lineHeight, props.weight || 500) : sizePixels(block.h, fontSize * lineHeight);
  yield* textShapeXml(state, name, blockBox({...block, w: width, h: height}, width, height), {
    fontSize,
    fontFamily: props.fontFamily,
    weight: props.weight || 500,
    lineHeight,
    color: parseColor(props.color, "#7B6254"),
    align: "left",
  }, {text}, {autofit: block.h == null && "grow"});
}

function* renderText(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const text = props.text ?? "";
  const fontSize = cssNumber(props.fontSize, 19, 1, 1000);
  const lineHeight = cssNumber(props.lineHeight, 1.6, 0.5, 4);
  const weight = props.weight || 400;
  const width = autoWidth(block, maxContentWidth(text, fontSize, weight, props.letterSpacing));
  const height = block.h == null
    ? estimateTextHeight(text, width, fontSize, lineHeight, weight, props.letterSpacing)
    : sizePixels(block.h, fontSize * lineHeight);
  yield* textShapeXml(state, name, blockBox({...block, w: width, h: height}, width, height), {
    fontSize,
    fontFamily: props.fontFamily,
    weight,
    letterSpacing: props.letterSpacing,
    lineHeight,
    color: parseColor(props.color, "#000000"),
    align: ["left", "center", "right"].includes(props.align ?? "") ? props.align : "left",
  }, {text}, {autofit: block.h == null && "grow"});
}

function* renderBullets(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const compact = block.props.treatment === "compact";
  const fontSize = compact ? 17 : 19;
  const lineHeight = compact ? 1.45 : 1.5;
  const gap = compact ? 8 : 10;
  const items = [];
  for (const line of linesOf(block.props.text ?? "")) {
    // Each item is a `white-space: normal` element in the browser: inner runs collapse to one space.
    const item = line.replace(/[\t ]+/g, " ").trim();
    if (item) items.push(item);
    if (items.length === 6) break;
  }
  // Each row is the 6px marker, the 12px gap and the item's text.
  const width = autoWidth(block, 18 + Math.max(0, ...items.map(item => maxContentWidth(item, fontSize, 400))));
  let height = 1;
  for (const item of items) height += estimateTextHeight(item, Math.max(1, width - 18), fontSize, lineHeight, 400) + gap;
  if (items.length) height -= gap;
  if (block.h != null) height = sizePixels(block.h, height);
  yield* textShapeXml(state, name, blockBox({...block, w: width, h: height}, width, height), {
    fontSize, weight: 400, lineHeight, color: parseColor("#000000"), align: "left",
  }, {items, spacingAfter: gap}, {autofit: block.h == null && "grow"});
}

// Without an authored size the browser's wrapper shrink-to-fits the padded column of eyebrow,
// title and body: the widest line plus the padding, up to the slide's edge, and the stacked heights.
function* renderCard(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const outerWidth = autoWidth(block, 40 + Math.max(
    props.eyebrow ? maxContentWidth(props.eyebrow, 10, 600, "0.05em") : 0,
    props.title ? maxContentWidth(props.title, 18, 600, "-0.02em") : 0,
    props.body ? maxContentWidth(props.body, 15, 400) : 0));
  const width = Math.max(1, outerWidth - 40);
  // The stack's own heights (no slack), so each text starts where the browser's flex column puts it.
  const eyebrowHeight = props.eyebrow ? estimateTextHeight(props.eyebrow, width, 10, 1.2, 600, "0.05em", 0) : 0;
  // An empty title is a zero-height element in the browser; only the flex gap remains.
  const titleHeight = props.title ? estimateTextHeight(props.title, width, 18, 1.3, 600, "-0.02em", 0) : 0;
  const bodyHeight = props.body ? estimateTextHeight(props.body, width, 15, 1.5, 400) : 0;
  const contentHeight = (props.eyebrow ? eyebrowHeight + 12 : 0) + titleHeight + 12 + bodyHeight;
  const outer = pixelBox(block, outerWidth, 40 + contentHeight);
  const padding = Math.min(20, outer.height / 2);
  const surface = strokeInset(outer, 1);
  yield shapeXml(state, `${name} surface`, boxFromPixels(surface.x, surface.y, surface.width, surface.height), {
    preset: "roundRect",
    radius: 1.5,
    fill: solidFill(parseColor("#FFFFFF")),
    line: lineXml(parseColor("#E5E5E5"), 1),
  });
  // The browser lays the eyebrow and title out at full size and clips whatever overflows the card.
  // Text can't be clipped here, so only the body gives way: it shrinks to the space left.
  const x = outer.x + 20;
  let y = outer.y + padding;
  if (props.eyebrow) {
    yield* textShapeXml(state, `${name} eyebrow`, boxFromPixels(x, y, width, eyebrowHeight), {
      fontSize: 10, weight: 600, letterSpacing: "0.05em", lineHeight: 1.2,
      color: parseColor("#FF6633"), align: "left",
    }, {text: props.eyebrow});
    y += eyebrowHeight + 12;
  }
  if (props.title) {
    yield* textShapeXml(state, `${name} title`, boxFromPixels(x, y, width, titleHeight), {
      fontSize: 18, weight: 600, letterSpacing: "-0.02em", lineHeight: 1.3,
      color: parseColor("#000000"), align: "left",
    }, {text: props.title});
  }
  y += titleHeight + 12;
  const bodyRoom = Math.max(0, outer.y + outer.height - padding - y);
  yield* textShapeXml(state, `${name} body`, boxFromPixels(x, y, width, bodyRoom), {
    fontSize: 15, weight: 400, lineHeight: 1.5,
    color: parseColor("#747474"), align: "left",
  }, {text: props.body}, {autofit: shrinkScale(props.body ?? "", width, bodyRoom, 15, 1.5, 400)});
}

// The font scale at which `text` fits `height` (PowerPoint's `normAutofit fontScale`, which it
// stores rather than recomputes on open), in 2.5% steps down to MIN_FONT_SCALE.
function shrinkScale(text: string, width: number, height: number, fontSize: number, lineHeight: number, weight: unknown): number {
  let scale = 1;
  while (scale > MIN_FONT_SCALE && estimateTextHeight(text, width, fontSize * scale, lineHeight, weight, "", 0) > height) scale -= 0.025;
  return Math.max(MIN_FONT_SCALE, Math.round(scale * 1000) / 1000);
}

function* renderBox(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  // As for the card: an unsized box shrink-to-fits its padded title and body.
  const outerWidth = autoWidth(block, 28 + Math.max(
    props.title ? maxContentWidth(props.title, 16, 600, "-0.02em") : 0,
    props.body ? maxContentWidth(props.body, 14, 400) : 0));
  const width = Math.max(1, outerWidth - 28);
  const titleHeight = props.title ? estimateTextHeight(props.title, width, 16, 1.3, 600, "-0.02em", 0) : 0;
  const bodyHeight = props.body ? estimateTextHeight(props.body, width, 14, 1.45, 400, "", 0) : 0;
  const contentHeight = titleHeight + (props.body ? 6 + bodyHeight : 0);
  const outer = pixelBox(block, outerWidth, 28 + contentHeight);
  const surface = strokeInset(outer, 1);
  yield shapeXml(state, `${name} surface`, boxFromPixels(surface.x, surface.y, surface.width, surface.height), {
    preset: "roundRect",
    radius: 1.5,
    fill: solidFill(parseColor("#FFFFFF")),
    line: lineXml(parseColor("#E5E5E5"), 1, Boolean(props.dashed)),
  });
  // The padded flex column centres its content; an overfull stack overflows above and below alike.
  let y = outer.y + (outer.height - contentHeight) / 2;
  if (props.title) {
    yield* textShapeXml(state, `${name} title`, boxFromPixels(outer.x + 14, y, width, titleHeight), {
      fontSize: 16, weight: 600, letterSpacing: "-0.02em", lineHeight: 1.3,
      color: parseColor("#000000"), align: "left",
    }, {text: props.title});
  }
  if (props.body) {
    y += titleHeight + 6;
    yield* textShapeXml(state, `${name} body`, boxFromPixels(outer.x + 14, y, width, bodyHeight), {
      fontSize: 14, weight: 400, lineHeight: 1.45,
      color: parseColor("#747474"), align: "left",
    }, {text: props.body});
  }
}

function* renderTonePill(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const tone = ({
    neutral: "#747474",
    tangerine: "#F6821F",
    ruby: "#FF6633",
  } as Record<string, string>)[String(props.tone)] || "#F6821F";
  // An intrinsic inline-block in the browser: the wrapper's w/h size only the wrapper around it.
  // CSS letter-spacing also follows the last letter. Height: 5px padding around one line at the
  // inherited line-height. The text is centred: a roundRect's text area is inset by its corners,
  // which a top-anchored line would feel and a centred one does not.
  const width = naturalTextWidth(props.text ?? "", 11, 850, 0.06 * 11) + 0.06 * 11 + 24;
  const height = 10 + 11 * INHERITED_LINE_HEIGHT;
  yield* textShapeXml(state, name, blockBox({...block, w: width, h: height}, width, height), {
    fontSize: 11, weight: 850, letterSpacing: "0.06em", lineHeight: INHERITED_LINE_HEIGHT,
    color: parseColor(tone), align: "center",
  }, {text: props.text ?? ""}, {
    preset: "roundRect",
    radius: Math.min(width, height) / 2,
    fill: solidFill(parseColor(tone), 0.12),
    // Centred with no side insets, so a viewer whose text runs a little wider than the estimate
    // still centres it in the pill.
    anchor: "middle",
    insets: {left: 0, right: 0, top: 0, bottom: 0},
    wrap: false,
  });
}

function renderDivider(state: RenderState, block: PreparedBlock, name: string): string {
  return shapeXml(state, name, blockBox(block, 400, 2), {
    fill: solidFill(parseColor(block.props.color, "#EAD6C4"), opacity(block.props.opacity, 1)),
  });
}

// A CSS border is drawn inside the box, a DrawingML line centred on the outline: inset the outline
// by half the stroke so the outer edges agree.
function strokeInset(box: Box, width: number): Box {
  const d = Math.min(width / 2, box.width / 2, box.height / 2);
  return {x: box.x + d, y: box.y + d, width: box.width - 2 * d, height: box.height - 2 * d};
}

function renderShape(state: RenderState, block: PreparedBlock, name: string): string {
  const props = block.props;
  const box = pixelBox(block, 200, 200);
  const radius = cssNumber(props.radius, 0, 0, 100000);
  const preset = props.kind === "ellipse" ? "ellipse" : radius > 0 ? "roundRect" : "rect";
  const shapeOpacity = opacity(props.opacity, 1);
  const stroke = parseColor(props.stroke);
  const width = stroke && props.strokeWidth ? numberOr(props.strokeWidth, 0, 0, 1000) : 0;
  const inset = strokeInset(box, width);
  return shapeXml(state, name, boxFromPixels(inset.x, inset.y, inset.width, inset.height), {
    preset,
    radius: Math.max(0, radius - width / 2),
    fill: solidFill(parseColor(props.fill), shapeOpacity),
    line: lineXml(parseColor(props.stroke), width, false, shapeOpacity),
  });
}

function pictureXml(state: RenderState, name: string, box: Box, relationshipId: string, alt: unknown, radius: number, crop: Crop | null, svgRelationshipId = "", decorative = false): string {
  const id = nextShapeId(state);
  const sourceRectangle = crop
    ? `<a:srcRect l="${crop.left}" t="${crop.top}" r="${crop.right}" b="${crop.bottom}"/>`
    : "";
  const preset = radius > 0 ? "roundRect" : "rect";
  // An SVG picture: the PNG is the fallback for viewers without SVG support.
  const blip = svgRelationshipId
    ? `<a:blip r:embed="${relationshipId}" cstate="print"><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}">` +
      `<asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="${svgRelationshipId}"/>` +
      "</a:ext></a:extLst></a:blip>"
    : `<a:blip r:embed="${relationshipId}" cstate="print"/>`;
  // Artwork that carries no meaning (an adapter's background art) is marked decorative, so
  // accessibility checkers and screen readers skip it rather than report missing alt text.
  const nonVisual = decorative
    ? `<p:cNvPr id="${id}" name="${xmlAttribute(name)}"><a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}">` +
      '<adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></p:cNvPr>'
    : `<p:cNvPr id="${id}" name="${xmlAttribute(name)}" descr="${xmlAttribute(alt)}"/>`;
  return `<p:pic><p:nvPicPr>${nonVisual}` +
    '<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>' +
    `<p:blipFill>${blip}${sourceRectangle}` +
    '<a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr>' + transformXml(box) +
    presetGeometry(preset, radius, box.width / PX_TO_EMU, box.height / PX_TO_EMU) +
    '<a:ln><a:noFill/></a:ln></p:spPr></p:pic>';
}

function imageCrop(imageAspect: number, boxWidth: number, boxHeight: number): Crop {
  const boxAspect = Math.max(1e-9, boxWidth / Math.max(1e-9, boxHeight));
  if (imageAspect > boxAspect) {
    const crop = Math.round((1 - boxAspect / imageAspect) * 50000);
    return {left: crop, top: 0, right: crop, bottom: 0};
  }
  const crop = Math.round((1 - imageAspect / boxAspect) * 50000);
  return {left: 0, top: crop, right: 0, bottom: crop};
}

// The largest box of the given aspect ratio inside `target` (CSS object-fit: contain), placed as
// CSS `object-position` keywords place it: centred, unless `position` names an edge ("right top").
function containBox(target: Box, imageAspect: number, position = ""): Box {
  const targetAspect = target.width / Math.max(1e-9, target.height);
  if (imageAspect === targetAspect) return target;
  const words = position.toLowerCase().split(/\s+/);
  const along = (start: string, end: string) => words.includes(start) ? 0 : words.includes(end) ? 1 : 0.5;
  if (imageAspect > targetAspect) {
    const height = target.width / imageAspect;
    return {x: target.x, y: target.y + (target.height - height) * along("top", "bottom"), width: target.width, height};
  }
  const width = target.height * imageAspect;
  return {x: target.x + (target.width - width) * along("left", "right"), y: target.y, width, height: target.height};
}

function* renderPlaceholder(state: RenderState, name: string, block: PreparedBlock, text: string, background: unknown, defaultWidth = 320, defaultHeight = 180): Generator<string, void, unknown> {
  const box = blockBox(block, defaultWidth, defaultHeight);
  const fill = background
    ? solidFill(parseColor(background))
    : solidFill(parseColor("#7B6254"), 0.06);
  yield* textShapeXml(state, name, box, {
    fontSize: 11, weight: 700, letterSpacing: "0.08em", lineHeight: 1.2,
    color: parseColor("#A89082"), align: "center",
  }, {text: text.toUpperCase()}, {
    preset: "roundRect",
    radius: 2,
    fill,
    line: lineXml(parseColor("#7B6254"), 1, true, 0.35),
    anchor: "middle",
    insets: {left: 8, right: 8, top: 4, bottom: 4},
  });
}

function* renderImage(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const image = props.image ?? {placeholder: "No image"};
  if (image.omitted) return;
  if (!image.media) {
    // An adapter can name what an empty block asks for (`emptyText`), as its editor does.
    const label = !props.image?.media && typeof props.image?.placeholder === "string" && props.image.placeholder !== "No image"
      ? props.image.placeholder
      : props.emptyText || "No image";
    yield* renderPlaceholder(state, name, block, label, null, 600, 675);
    return;
  }
  const media = image.media;
  // An SVG picture is laid out by the artwork's own aspect ratio; its PNG fallback is stretched to it.
  const aspect = props.svgImage ? props.svgImage.aspect : media.aspect;
  const target = pixelBox(block, 600, 675);
  let box = target;
  let crop = null;
  if (aspect != null && props.fit === "cover") {
    crop = imageCrop(aspect, target.width, target.height);
  } else if (aspect != null && props.fit !== "fill") {
    box = containBox(target, aspect, props.objectPosition);
  }
  // The radius clips the block's box in the browser. A letterboxed picture is inset from the box's
  // corners by the letterbox gap, so the clip cuts its corners only when that gap is under the
  // radius: the box's corner arc then crosses the picture's edge `r - sqrt(r² - (r - gap)²)` from
  // its corner, which is the radius the picture gets.
  const boxRadius = cssNumber(props.radius, 0, 0, 100000);
  const gap = Math.max(box.x - target.x, box.y - target.y);
  const radius = gap < boxRadius ? boxRadius - Math.sqrt(boxRadius ** 2 - (boxRadius - gap) ** 2) : 0;
  yield pictureXml(state, name, boxFromPixels(box.x, box.y, box.width, box.height),
    props.relationshipId ?? "", props.alt ?? "", radius, crop, props.svgRelationshipId ?? "", props.decorative);
}


function arrowColor(value: unknown): Color | null {
  return parseColor(({
    muted: "#747474",
    tangerine: "#F6821F",
    ruby: "#FF6633",
  } as Record<string, string>)[String(value)] || "#747474");
}

function connectorXml(state: RenderState, name: string, x1: number, y1: number, x2: number, y2: number, color: Color | null, width: number, dashed: boolean, arrow = true): string {
  const id = nextShapeId(state);
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const box = boxFromPixels(left, top, Math.abs(x2 - x1), Math.abs(y2 - y1));
  const flips = `${x2 < x1 ? ' flipH="1"' : ""}${y2 < y1 ? ' flipV="1"' : ""}`;
  return `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="${xmlAttribute(name)}"/>` +
    '<p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>' + transformXml(box, flips) +
    '<a:prstGeom prst="line"><a:avLst/></a:prstGeom>' +
    lineXml(color, width, dashed, 0.85, arrow) + "</p:spPr></p:cxnSp>";
}

function* renderArrow(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  // An omitted endpoint is an absent SVG attribute in the browser, which defaults to 0.
  const x1 = positionPixels(props.x1);
  const y1 = positionPixels(props.y1);
  const x2 = positionPixels(props.x2);
  const y2 = positionPixels(props.y2);
  const width = props.width ? numberOr(props.width, 2, 0, 1000) : 2;
  const color = arrowColor(props.color || "muted");
  // The head is the browser's SVG marker as a native triangle: 9w long and 6w wide (w = stroke
  // width), its tip 1w past the end point. PowerPoint's own line ends top out at 5w, so they can't
  // match. The line stops at the head's base, so its 85% opacity doesn't double up under the head.
  const length = Math.hypot(x2 - x1, y2 - y1);
  if (length > 0) {
    const ux = (x2 - x1) / length, uy = (y2 - y1) / length;
    const back = 8 * width;
    if (length > back) {
      yield connectorXml(state, name, x1, y1, x2 - ux * back, y2 - uy * back, color, width, Boolean(props.dashed), false);
    }
    const cx = x2 - ux * 3.5 * width, cy = y2 - uy * 3.5 * width;
    const degrees = (Math.atan2(uy, ux) * 180 / Math.PI + 90 + 360) % 360;
    const head = boxFromPixels(cx - 3 * width, cy - 4.5 * width, 6 * width, 9 * width);
    yield `<p:sp><p:nvSpPr><p:cNvPr id="${nextShapeId(state)}" name="${xmlAttribute(name + " head")}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr>${transformXml(head, degrees ? ` rot="${Math.round(degrees * 60000)}"` : "")}` +
      `<a:prstGeom prst="triangle"><a:avLst/></a:prstGeom>${solidFill(color, 0.85)}<a:ln><a:noFill/></a:ln></p:spPr></p:sp>`;
  }
  if (props.label) {
    const fontSize = 12;
    const labelWidth = naturalTextWidth(props.label, fontSize, 800, 0.02 * fontSize) + 16;
    yield* textShapeXml(state, `${name} label`,
      // The browser's SVG text sits on a baseline 8px above the midpoint.
      boxFromPixels((x1 + x2 - labelWidth) / 2, (y1 + y2) / 2 - 8 - cssBaseline(fontSize, 1),
        labelWidth, fontSize * 1.3), {
        fontSize, weight: 800, letterSpacing: "0.02em", lineHeight: 1,
        color, align: "center",
      }, {text: props.label});
  }
}

// The logo wordmark (a logo without an image; an adapter draws one with an image as a picture):
// plain text, as one native text box, so it is exact in every viewer. 24px at scale 1, bold,
// line-height 1, tracked -0.02em, never wraps; with a width and align "right" its right edge is
// pinned. An emptied wordmark draws nothing. (The Slides blueprint's client renders the same
// numbers. Older decks may carry `accentDot`, from when the wordmark ended in a coloured full
// stop; it is ignored.)
const LOGO_FONT_PX = 24;
/** The wordmark a logo block without its own `text` shows. */
export const LOGO_DEFAULT_TEXT = "Workspace";

function* renderLogo(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const props = block.props;
  const scale = Number(props.scale) > 0 ? numberOr(props.scale, 1, 0.01, 20) : 1;
  const fontSize = LOGO_FONT_PX * scale;
  const dark = props.variant === "dark";
  const raw = props.text == null ? LOGO_DEFAULT_TEXT : props.text;
  const text = String(raw).replace(/[\t\n\r ]+/g, " ").trim();
  if (!text) return;
  const right = props.align === "right" && block.w != null;
  // (Slack so no viewer's metrics wrap the last letter onto a second line.)
  const width = block.w != null ? sizePixels(block.w, 1) : naturalTextWidth(text, fontSize, 700, -0.02 * fontSize) + fontSize * 0.25;
  yield* textShapeXml(state, name, blockBox({...block, w: width, h: fontSize}, width, fontSize), {
    fontSize,
    weight: 700,
    letterSpacing: "-0.02em",
    lineHeight: 1,
    color: parseColor(dark ? "#000000" : "#FFFFFF"),
    align: right ? "right" : "left",
  }, {text}, {wrap: false});
}

function* renderUnknown(state: RenderState, block: PreparedBlock, name: string): Generator<string, void, unknown> {
  const text = `?: ${block.type}`;
  // The browser's badge ignores an authored size: padding around one line of its text.
  const width = naturalTextWidth(text, 12, 400) + 20;
  const height = 12 + 12 * INHERITED_LINE_HEIGHT;
  yield* textShapeXml(state, name, blockBox({...block, w: width, h: height}, width, height), {
    fontSize: 12, weight: 400, lineHeight: INHERITED_LINE_HEIGHT, color: parseColor("#FFFFFF"), align: "left",
  }, {text}, {
    preset: "roundRect", radius: 4, fill: solidFill(parseColor("#BB0000")),
    anchor: "middle", insets: {left: 10, right: 10, top: 6, bottom: 6},
  });
}

function* renderBlockXml(state: RenderState, block: PreparedBlock, blockIndex: number): Generator<string, void, unknown> {
  const name = `Block ${blockIndex + 1} ${block.type}`;
  switch (block.type) {
    case "sectionLabel": yield* renderSectionLabel(state, block, name); break;
    case "title": yield* renderTitle(state, block, name); break;
    case "subtitle": yield* renderSubtitle(state, block, name); break;
    case "text": yield* renderText(state, block, name); break;
    case "bulletList": yield* renderBullets(state, block, name); break;
    case "card": yield* renderCard(state, block, name); break;
    case "box": yield* renderBox(state, block, name); break;
    case "tonePill": yield* renderTonePill(state, block, name); break;
    case "divider": yield renderDivider(state, block, name); break;
    case "shape": yield renderShape(state, block, name); break;
    case "image": yield* renderImage(state, block, name); break;
    case "svg": break;
    case "arrow": yield* renderArrow(state, block, name); break;
    // The content-slide brand strip as a native gradient rectangle, which every viewer draws (a
    // stretched tiny PNG did not show up everywhere).
    case "brandBar":
      yield shapeXml(state, name, blockBox(block, 1200, 12), {
        fill: gradientFill([
          {position: 0, color: "#FF6633"},
          {position: 50000, color: "#F6821F"},
          {position: 100000, color: "#FBAD41"},
        ], 0),
      });
      break;
    case "logo": yield* renderLogo(state, block, name); break;
    default: yield* renderUnknown(state, block, name); break;
  }
}

function slideBackgroundXml(background: PreparedBackground | null): string {
  const color = parseColor(background?.color, "#F5F1EB");
  return `<p:bg><p:bgPr>${solidFill(color)}<a:effectLst/></p:bgPr></p:bg>`;
}

function groupShapeXml() {
  return '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>' +
    '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
}

function* slideXml(slide: PreparedSlide): Generator<string, void, unknown> {
  const state = {nextShapeId: 2, titlePending: true};
  yield `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld xmlns:a="${DML_NS}" xmlns:r="${REL_NS}" xmlns:p="${PML_NS}">`;
  yield `<p:cSld>${slideBackgroundXml(slide.background)}<p:spTree>${groupShapeXml()}`;
  if (slide.background?.coverOrange) yield* coverArtworkXml(state);
  if (!slide.background || slide.background.inset !== false) {
    yield shapeXml(state, "Inset surface", boxFromPixels(16, 16, 1168, 643), {
      preset: "roundRect",
      radius: 16,
      fill: solidFill(parseColor("#FFF9EF")),
      line: lineXml(parseColor("#F2E3D5"), 1),
    });
  }
  for (let i = 0; i < slide.blocks.length; ++i) yield* renderBlockXml(state, slide.blocks[i], i);
  yield '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
}

function slideRelationships(slide: PreparedSlide): string {
  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>`;
  for (const relationship of slide.relationships) {
    xml += `<Relationship Id="${relationship.id}" Type="${REL_NS}/image" ` +
      `Target="../media/image${relationship.media.index}.${relationship.media.extension}"/>`;
  }
  return xml + "</Relationships>";
}

function contentTypes(slides: PreparedSlide[], media: Media[]): string {
  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${CONTENT_TYPE_NS}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>';
  const mediaTypes = new Map(media.map(item => [item.extension, item.mime]));
  for (const [extension, mime] of mediaTypes) {
    xml += `<Default Extension="${extension}" ContentType="${mime}"/>`;
  }
  xml += '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>' +
    '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>' +
    '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>' +
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>';
  for (let i = 1; i <= slides.length; ++i) {
    xml += `<Override PartName="/ppt/slides/slide${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`;
  }
  return xml + "</Types>";
}

function rootRelationships() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="ppt/presentation.xml"/>` +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    `<Relationship Id="rId3" Type="${REL_NS}/extended-properties" Target="docProps/app.xml"/>` +
    "</Relationships>";
}

function coreProperties() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    '<dc:title>Workspace Slides</dc:title><dc:creator>Gadgets</dc:creator>' +
    '<cp:lastModifiedBy>Gadgets</cp:lastModifiedBy><cp:revision>1</cp:revision></cp:coreProperties>';
}

function appProperties(slideCount: number): string {
  let titles = `<vt:vector size="${slideCount}" baseType="lpstr">`;
  for (let i = 1; i <= slideCount; ++i) titles += `<vt:lpstr>Slide ${i}</vt:lpstr>`;
  titles += "</vt:vector>";
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
    '<Application>Gadgets</Application><PresentationFormat>Widescreen</PresentationFormat>' +
    `<Slides>${slideCount}</Slides><Notes>0</Notes><HiddenSlides>0</HiddenSlides>` +
    '<MMClips>0</MMClips><ScaleCrop>false</ScaleCrop>' +
    '<HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>Slides</vt:lpstr></vt:variant>' +
    `<vt:variant><vt:i4>${slideCount}</vt:i4></vt:variant></vt:vector></HeadingPairs>` +
    `<TitlesOfParts>${titles}</TitlesOfParts>` +
    '<LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged>' +
    '<AppVersion>16.0000</AppVersion></Properties>';
}

function presentationXml(slideCount: number): string {
  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation xmlns:a="${DML_NS}" xmlns:r="${REL_NS}" xmlns:p="${PML_NS}" saveSubsetFonts="1" autoCompressPictures="0">` +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>';
  for (let i = 0; i < slideCount; ++i) {
    xml += `<p:sldId id="${256 + i}" r:id="rId${5 + i}"/>`;
  }
  return xml + `</p:sldIdLst><p:sldSz cx="${SLIDE_WIDTH}" cy="${SLIDE_HEIGHT}" type="screen16x9"/>` +
    '<p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle><a:defPPr>' +
    '<a:defRPr lang="en-US" sz="1800"><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:defRPr>' +
    '</a:defPPr></p:defaultTextStyle></p:presentation>';
}

function presentationRelationships(slideCount: number): string {
  let xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
    `<Relationship Id="rId2" Type="${REL_NS}/presProps" Target="presProps.xml"/>` +
    `<Relationship Id="rId3" Type="${REL_NS}/viewProps" Target="viewProps.xml"/>` +
    `<Relationship Id="rId4" Type="${REL_NS}/tableStyles" Target="tableStyles.xml"/>`;
  for (let i = 1; i <= slideCount; ++i) {
    xml += `<Relationship Id="rId${i + 4}" Type="${REL_NS}/slide" Target="slides/slide${i}.xml"/>`;
  }
  return xml + "</Relationships>";
}

function presentationProperties() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentationPr xmlns:a="${DML_NS}" xmlns:r="${REL_NS}" xmlns:p="${PML_NS}"/>`;
}

function viewProperties() {
  const scale = '<p:scale><a:sx n="1" d="1"/><a:sy n="1" d="1"/></p:scale><p:origin x="0" y="0"/>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:viewPr xmlns:a="${DML_NS}" xmlns:r="${REL_NS}" xmlns:p="${PML_NS}" lastView="sldView">` +
    '<p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr>' +
    `<p:slideViewPr><p:cSldViewPr><p:cViewPr varScale="1">${scale}</p:cViewPr><p:guideLst/></p:cSldViewPr></p:slideViewPr>` +
    `<p:notesTextViewPr><p:cViewPr>${scale}</p:cViewPr></p:notesTextViewPr>` +
    '<p:gridSpacing cx="76200" cy="76200"/></p:viewPr>';
}

function tableStyles() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:tblStyleLst xmlns:a="${DML_NS}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`;
}

function masterTextStyle(size: number, bold: boolean, color: string): string {
  return `<a:lvl1pPr algn="l"><a:defRPr lang="en-US" sz="${size}" b="${bold ? 1 : 0}">` +
    `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>` +
    '<a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/></a:defRPr></a:lvl1pPr>';
}

function slideMaster() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster xmlns:a="${DML_NS}" xmlns:r="${REL_NS}" xmlns:p="${PML_NS}">` +
    `<p:cSld name="Blank Master"><p:spTree>${groupShapeXml()}</p:spTree></p:cSld>` +
    '<p:clrMap accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" bg1="lt1" bg2="lt2" folHlink="folHlink" hlink="hlink" tx1="dk1" tx2="dk2"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
    `<p:txStyles><p:titleStyle>${masterTextStyle(3200, true, "000000")}</p:titleStyle>` +
    `<p:bodyStyle>${masterTextStyle(1800, false, "000000")}</p:bodyStyle>` +
    `<p:otherStyle>${masterTextStyle(1800, false, "000000")}</p:otherStyle></p:txStyles></p:sldMaster>`;
}

function slideMasterRelationships() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
    `<Relationship Id="rId2" Type="${REL_NS}/theme" Target="../theme/theme1.xml"/>` +
    "</Relationships>";
}

function slideLayout() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout xmlns:a="${DML_NS}" xmlns:r="${REL_NS}" xmlns:p="${PML_NS}" type="blank" preserve="1">` +
    `<p:cSld name="Blank"><p:spTree>${groupShapeXml()}</p:spTree></p:cSld>` +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>';
}

function slideLayoutRelationships() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PACKAGE_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
    "</Relationships>";
}

function themeXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="${DML_NS}" name="Workspace">` +
    '<a:themeElements><a:clrScheme name="Workspace">' +
    '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
    '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    '<a:dk2><a:srgbClr val="2B0B05"/></a:dk2><a:lt2><a:srgbClr val="F5F1EB"/></a:lt2>' +
    '<a:accent1><a:srgbClr val="FF6633"/></a:accent1><a:accent2><a:srgbClr val="F6821F"/></a:accent2>' +
    '<a:accent3><a:srgbClr val="FBAD41"/></a:accent3><a:accent4><a:srgbClr val="747474"/></a:accent4>' +
    '<a:accent5><a:srgbClr val="0A95FF"/></a:accent5><a:accent6><a:srgbClr val="9B3FF6"/></a:accent6>' +
    '<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>' +
    '</a:clrScheme><a:fontScheme name="Arial">' +
    '<a:majorFont><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/>' +
    '<a:font script="Jpan" typeface="Arial"/><a:font script="Hang" typeface="Arial"/>' +
    '<a:font script="Hans" typeface="Arial"/><a:font script="Hant" typeface="Arial"/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="Arial"/><a:ea typeface="Arial"/><a:cs typeface="Arial"/>' +
    '<a:font script="Jpan" typeface="Arial"/><a:font script="Hang" typeface="Arial"/>' +
    '<a:font script="Hans" typeface="Arial"/><a:font script="Hant" typeface="Arial"/></a:minorFont>' +
    '</a:fontScheme><a:fmtScheme name="Workspace">' +
    '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
    '<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="50000"/><a:satMod val="300000"/></a:schemeClr></a:gs>' +
    '<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="50000"/><a:satMod val="200000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="16200000" scaled="1"/></a:gradFill>' +
    '<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:shade val="51000"/><a:satMod val="130000"/></a:schemeClr></a:gs>' +
    '<a:gs pos="80000"><a:schemeClr val="phClr"><a:shade val="93000"/><a:satMod val="130000"/></a:schemeClr></a:gs>' +
    '<a:gs pos="100000"><a:schemeClr val="phClr"><a:shade val="94000"/><a:satMod val="135000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="16200000" scaled="0"/></a:gradFill></a:fillStyleLst>' +
    '<a:lnStyleLst><a:ln w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>' +
    '<a:ln w="12700" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>' +
    '<a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst>' +
    '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
    '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:tint val="95000"/><a:satMod val="170000"/></a:schemeClr></a:solidFill>' +
    '<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr"><a:tint val="93000"/><a:satMod val="150000"/><a:shade val="98000"/></a:schemeClr></a:gs>' +
    '<a:gs pos="100000"><a:schemeClr val="phClr"><a:tint val="98000"/><a:satMod val="130000"/><a:shade val="90000"/></a:schemeClr></a:gs></a:gsLst><a:lin ang="16200000" scaled="0"/></a:gradFill></a:bgFillStyleLst>' +
    '</a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';
}

/**
 * Exports a block deck, optionally adapting blocks without changing authored quota accounting.
 * Authored limits are 500 slides, 1000 blocks per slide and 10000 blocks total. Adapted output
 * is bounded separately at 2000 blocks per slide and 20000 total before block preparation.
 */
export function deckToPptx(deck: unknown, adaptBlock?: PptxBlockAdapter): ReadableStream<Uint8Array> {
  const prepared = prepareDeck(deck, adaptBlock);
  const entries: ZipEntry[] = [
    {name: "[Content_Types].xml", data: contentTypes(prepared.slides, prepared.media)},
    {name: "_rels/.rels", data: rootRelationships()},
    {name: "docProps/core.xml", data: coreProperties()},
    {name: "docProps/app.xml", data: appProperties(prepared.slides.length)},
    {name: "ppt/presentation.xml", data: presentationXml(prepared.slides.length)},
    {name: "ppt/_rels/presentation.xml.rels", data: presentationRelationships(prepared.slides.length)},
    {name: "ppt/presProps.xml", data: presentationProperties()},
    {name: "ppt/viewProps.xml", data: viewProperties()},
    {name: "ppt/tableStyles.xml", data: tableStyles()},
    {name: "ppt/slideMasters/slideMaster1.xml", data: slideMaster()},
    {name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: slideMasterRelationships()},
    {name: "ppt/slideLayouts/slideLayout1.xml", data: slideLayout()},
    {name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: slideLayoutRelationships()},
    {name: "ppt/theme/theme1.xml", data: themeXml()},
  ];
  for (let i = 0; i < prepared.slides.length; ++i) {
    const slide = prepared.slides[i];
    entries.push({
      name: `ppt/slides/slide${i + 1}.xml`,
      data: textStream(slideXml(slide)),
    });
    entries.push({
      name: `ppt/slides/_rels/slide${i + 1}.xml.rels`,
      data: slideRelationships(slide),
    });
  }
  for (const media of prepared.media) {
    entries.push({
      name: `ppt/media/image${media.index}.${media.extension}`,
      data: new Response(media.bytes).body!,
    });
  }
  return createZip(entries);
}
