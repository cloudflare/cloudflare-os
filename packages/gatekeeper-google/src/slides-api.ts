import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import { driveErrorReason } from "./drive-api";
import { readGoogleJson } from "./google-response";
import { EXPORT_TIMEOUT_MS, MAX_EXPORT_BYTES, PPTX_MIME_TYPE, type ExportLoss } from "./slides-export";
import {
  FONT_FIELDS, LABEL_FIELDS, LAYOUT_PAGE_FIELDS, OUTLINE_FIELDS, SLIDE_FIELDS, SUMMARY_FIELDS,
  THEME_FIELDS,
} from "./slides-fields";
import BLANK_RECORDING from "./blank-presentation.json";
import { slideLabel } from "./slides-model";

const API_BASE = "https://slides.googleapis.com/v1/presentations";
const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
// 10 MiB matches the Docs bound for a document body.
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
// A slide is read on its own; a live slide of a title, a body and a table is about 30 KiB of
// compact JSON with all its styles.
const MAX_SLIDE_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

// A thumbnail response is a URL and two numbers.
const MAX_THUMBNAIL_RESPONSE_BYTES = 16 * 1024;
// A 1600-pixel PNG of a photo-heavy slide runs to a few MiB; a text slide is about 150 KiB.
const MAX_THUMBNAIL_BYTES = 8 * 1024 * 1024;
const THUMBNAIL_HOST_SUFFIX = ".googleusercontent.com";
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** A `Dimension`; Slides reports sizes in EMU or points. */
export type RestDimension = { magnitude?: number; unit?: "EMU" | "PT" | "UNIT_UNSPECIFIED" };

/** An `AffineTransform`; Google omits each field that is 0. */
export type RestTransform = {
  scaleX?: number; scaleY?: number; shearX?: number; shearY?: number;
  translateX?: number; translateY?: number; unit?: "EMU" | "PT" | "UNIT_UNSPECIFIED";
};

/** An `OpaqueColor`: an RGB colour or a theme colour. */
export type RestOpaqueColor = {
  rgbColor?: { red?: number; green?: number; blue?: number }; themeColor?: string;
};

/** An `OptionalColor`, as text takes it: opaque when it has a colour, transparent when it has none. */
export type RestColor = { opaqueColor?: RestOpaqueColor };

/** A `TextStyle`. A field Google leaves unset is inherited. */
export type RestTextStyle = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  smallCaps?: boolean;
  fontFamily?: string;
  weightedFontFamily?: { fontFamily?: string; weight?: number };
  fontSize?: RestDimension;
  foregroundColor?: RestColor;
  backgroundColor?: RestColor;
  link?: { url?: string; slideIndex?: number; pageObjectId?: string; relativeLink?: string };
  baselineOffset?: string;
};

/** A `ParagraphStyle`. A field Google leaves unset is inherited. */
export type RestParagraphStyle = {
  alignment?: string;
  lineSpacing?: number;
  spaceAbove?: RestDimension;
  spaceBelow?: RestDimension;
  indentStart?: RestDimension;
  indentEnd?: RestDimension;
  indentFirstLine?: RestDimension;
  direction?: string;
  spacingMode?: string;
};

/** A paragraph's `Bullet`, present when the paragraph is in a list. */
export type RestBullet = {
  listId?: string; nestingLevel?: number; glyph?: string; bulletStyle?: RestTextStyle;
};

/** One `TextElement` of a shape's or table cell's `TextContent`. */
export type RestTextElement = {
  startIndex?: number;
  endIndex?: number;
  paragraphMarker?: { style?: RestParagraphStyle; bullet?: RestBullet };
  textRun?: { content?: string; style?: RestTextStyle };
  autoText?: { type?: string; content?: string; style?: RestTextStyle };
};

/** A `TextContent`. `lists` holds the lists its bullets name, which replay carries unread. */
export type RestText = { textElements?: RestTextElement[]; lists?: Record<string, unknown> };

/** A `SolidFill`. */
export type RestSolidFill = { color?: RestOpaqueColor; alpha?: number };

/** A fill or outline Google renders, does not render, or inherits from a placeholder. */
export type RestPropertyState = "RENDERED" | "NOT_RENDERED" | "INHERIT";

/** An `Outline`, of a shape or a picture. */
export type RestOutline = {
  propertyState?: RestPropertyState;
  outlineFill?: { solidFill?: RestSolidFill };
  weight?: RestDimension;
  dashStyle?: string;
};

/** A `Shadow`, of a shape or a picture. */
export type RestShadow = {
  propertyState?: RestPropertyState;
  transform?: RestTransform;
  blurRadius?: RestDimension;
  color?: RestOpaqueColor;
  alpha?: number;
};

/** A picture's `ImageProperties`. Offsets are fractions of the picture, the angle in radians. */
export type RestImageProperties = {
  cropProperties?: {
    leftOffset?: number; rightOffset?: number; topOffset?: number; bottomOffset?: number;
    angle?: number;
  };
  transparency?: number;
  brightness?: number;
  contrast?: number;
  outline?: RestOutline;
  shadow?: RestShadow;
};

/** A shape's `ShapeProperties`, as far as the gatekeeper reads them. */
export type RestShapeProperties = {
  shapeBackgroundFill?: { propertyState?: RestPropertyState; solidFill?: RestSolidFill };
  outline?: RestOutline;
  shadow?: RestShadow;
  contentAlignment?: string;
  autofit?: { autofitType?: string; fontScale?: number; lineSpacingReduction?: number };
};

/** A table cell's `TableCellProperties`. */
export type RestTableCellProperties = {
  tableCellBackgroundFill?: { propertyState?: RestPropertyState; solidFill?: RestSolidFill };
  contentAlignment?: string;
};

/** A `TableCellLocation`; Google omits a zero index. */
export type RestCellLocation = { rowIndex?: number; columnIndex?: number };

/** A cell edge's `TableBorderProperties`. */
export type RestBorderProperties = {
  tableBorderFill?: { solidFill?: RestSolidFill }; weight?: RestDimension; dashStyle?: string;
};

/** One row of a table's cell edges: the edges along one line of the grid. */
export type RestBorderRow = {
  tableBorderCells?: { location?: RestCellLocation; tableBorderProperties?: RestBorderProperties }[];
};

/**
 * A table's cell edges line by line: `across` the horizontal ones, a line more than its rows, and
 * `down` the vertical ones, an edge more than its columns in each line. An edge is `{}` where there
 * is none, as inside a merged cell, and null where what it is is unknown.
 */
export type RestTableEdges = Record<"across" | "down", (RestBorderProperties | null)[][]>;

/** The end of a line attached to an element's connection site. */
export type RestLineConnection = { connectedObjectId?: string; connectionSiteIndex?: number };

/** A line's `LineProperties`, as far as the gatekeeper reads them. */
export type RestLineProperties = {
  lineFill?: { solidFill?: RestSolidFill };
  weight?: RestDimension;
  dashStyle?: string;
  startArrow?: string;
  endArrow?: string;
  startConnection?: RestLineConnection;
  endConnection?: RestLineConnection;
};

/** A `PageElement`, as far as the gatekeeper reads one. */
export type RestPageElement = {
  objectId?: string;
  size?: { width?: RestDimension; height?: RestDimension };
  transform?: RestTransform;
  title?: string;
  description?: string;
  shape?: {
    shapeType?: string;
    /** Google omits `index` when it is 0; `parentObjectId` is the layout placeholder it inherits from. */
    placeholder?: { type?: string; index?: number; parentObjectId?: string };
    text?: RestText;
    shapeProperties?: RestShapeProperties;
  };
  table?: {
    rows?: number;
    columns?: number;
    tableColumns?: { columnWidth?: RestDimension }[];
    tableRows?: {
      rowHeight?: RestDimension;
      tableCells?: {
        location?: RestCellLocation;
        rowSpan?: number;
        columnSpan?: number;
        text?: RestText;
        tableCellProperties?: RestTableCellProperties;
      }[];
    }[];
    horizontalBorderRows?: RestBorderRow[];
    verticalBorderRows?: RestBorderRow[];
    /** Not Google's: the edges a queued change to the rows or columns leaves, in place of the two above. */
    edges?: RestTableEdges;
  };
  elementGroup?: { children?: RestPageElement[] };
  /**
   * `contentUrl`, on images and charts, is a bearer URL: it is read only to download the picture
   * for a drawing (see `slides-media.ts`), and never returned or logged.
   */
  image?: { sourceUrl?: string; contentUrl?: string; imageProperties?: RestImageProperties };
  video?: { source?: string; id?: string; url?: string };
  line?: { lineCategory?: string; lineType?: string; lineProperties?: RestLineProperties };
  sheetsChart?: {
    spreadsheetId?: string; chartId?: number; contentUrl?: string;
    sheetsChartProperties?: { chartImageProperties?: RestImageProperties };
  };
  wordArt?: { renderedText?: string };
  speakerSpotlight?: unknown;
};

/** A `Page` of any kind, as far as its elements. */
export type RestPage = { objectId?: string; pageElements?: RestPageElement[] };

/**
 * A page's `pageBackgroundFill`. Only a read for a drawing carries `contentUrl`, as a bearer URL of
 * Google's copy of the picture; in a request it is the picture Google downloads.
 */
export type RestPageBackgroundFill = {
  propertyState?: RestPropertyState;
  solidFill?: RestSolidFill;
  stretchedPictureFill?: {
    contentUrl?: string; size?: { width?: RestDimension; height?: RestDimension };
  };
};

/** One of a theme's colours. Google holds it as a bare `RgbColor`, omitting a zero component. */
export type RestThemeColorPair = {
  type?: string; color?: { red?: number; green?: number; blue?: number };
};

/** A page's `PageProperties`. Only a master has a `colorScheme`. */
export type RestPageProperties = {
  pageBackgroundFill?: RestPageBackgroundFill;
  colorScheme?: { colors?: RestThemeColorPair[] };
};

/**
 * A master or layout `Page`. `pageType` is not Google's, which is not requested: it names the
 * list the page came from.
 */
export type RestThemePage = {
  objectId?: string;
  pageType: "MASTER" | "LAYOUT";
  masterProperties?: { displayName?: string };
  layoutProperties?: { displayName?: string; masterObjectId?: string };
  pageProperties?: RestPageProperties;
  pageElements?: RestPageElement[];
};

/** A slide `Page`. */
export type RestSlide = {
  objectId?: string;
  pageProperties?: RestPageProperties;
  pageElements?: RestPageElement[];
  slideProperties?: {
    layoutObjectId?: string;
    masterObjectId?: string;
    isSkipped?: boolean;
    notesPage?: {
      notesProperties?: { speakerNotesObjectId?: string };
      pageElements?: RestPageElement[];
    };
  };
};

/** The fields of a `Presentation` the gatekeeper requests. */
export type RestPresentation = {
  presentationId: string;
  title?: string;
  locale?: string;
  revisionId?: string;
  pageSize?: { width?: RestDimension; height?: RestDimension };
  masters?: Omit<RestThemePage, "pageType">[];
  layouts?: Omit<RestThemePage, "pageType">[];
  slides?: RestSlide[];
};

/** A slide Google answered with more than a page may be: `slideId` is the slide. */
export class SlideTooLargeError extends Error {
  constructor(readonly slideId: string, cause: Error) {
    super(cause.message, { cause });
  }
}

/** A `batchUpdate` Google answered with a 4xx status, so it applied none of the requests. */
export class SlidesWriteRefused extends Error {
  constructor(readonly status: number) {
    super(`Google Slides refused the update [http=${status}]`);
  }
}

/** A thumbnail size, named by Google for the width it renders: 200, 800 or 1600 pixels. */
export type ThumbnailSize = "SMALL" | "MEDIUM" | "LARGE";

/** A rendered page: PNG bytes and their dimensions in pixels. */
export type PageThumbnail = { width: number; height: number; content: ArrayBuffer };

// `contentUrl` is a bearer URL: anyone holding it sees the image as the account that asked, for
// 30 minutes. So it is fetched only from Google's image host, and never returned or logged.
function thumbnailContentUrl(contentUrl: string | undefined): URL {
  let url = URL.parse(contentUrl ?? "");
  if (url?.protocol !== "https:" || !url.hostname.endsWith(THUMBNAIL_HOST_SUFFIX)) {
    throw new Error("Google Slides returned an unexpected thumbnail location");
  }
  return url;
}

// The dimensions come from the image's own header: Google's reported height has been seen to
// differ from the image it serves by a pixel.
function pngDimensions(content: Uint8Array): { width: number; height: number } {
  let view = new DataView(content.buffer, content.byteOffset, content.byteLength);
  let isPng = content.byteLength >= 24 &&
    PNG_SIGNATURE.every((byte, i) => content[i] === byte) &&
    new TextDecoder().decode(content.subarray(12, 16)) === "IHDR";
  if (!isPng) throw new Error("Google Slides returned a thumbnail that is not a PNG");
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

function pagePath(presentationId: string, pageId: string): string {
  return `${encodeURIComponent(presentationId)}/pages/${encodeURIComponent(pageId)}`;
}

export class GoogleSlidesApi {
  constructor(private getAccessToken: AccessTokenProvider) {}

  async #send<T>(url: URL, init: RequestInit, operation: string, maxBytes: number): Promise<T> {
    let response = await fetchWithAuthRetry(
      url.toString(), init, this.getAccessToken, { timeoutMs: REQUEST_TIMEOUT_MS },
    );
    return readGoogleJson<T>(response, { provider: "Google Slides", operation, maxBytes });
  }

  // Every read asks for compact JSON. Google indents an answer otherwise, and the indentation,
  // about two thirds of a slide page's bytes, is fetched, held as text and counted against the
  // read's cap.
  async #get<T>(
    path: string, params: Record<string, string>, operation: string, maxBytes = MAX_RESPONSE_BYTES,
  ): Promise<T> {
    let url = new URL(`${API_BASE}/${path}`);
    for (let [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    url.searchParams.set("prettyPrint", "false");
    return this.#send<T>(url, {}, operation, maxBytes);
  }

  /** Create a presentation titled `title` in the caller's My Drive, returning its ID. */
  async createPresentation(title: string): Promise<string> {
    let url = new URL(API_BASE);
    url.searchParams.set("fields", "presentationId");
    let { presentationId } = await this.#send<{ presentationId?: unknown }>(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }),
    }, "create presentation", MAX_RESPONSE_BYTES);
    if (typeof presentationId !== "string" || presentationId.length === 0) {
      throw new Error("Google Slides returned no presentation ID");
    }
    return presentationId;
  }

  async #presentation(
    presentationId: string, fields: string, operation: string,
  ): Promise<RestPresentation> {
    let result = await this.#get<RestPresentation>(
      encodeURIComponent(presentationId), { fields }, operation);
    if (result.presentationId !== presentationId) {
      throw new Error("Google Slides returned a different presentation");
    }
    return result;
  }

  /** Fetch what summaries need: the masters, the layouts, and each slide's shape and notes text. */
  getPresentation(presentationId: string): Promise<RestPresentation> {
    return this.#presentation(presentationId, SUMMARY_FIELDS, "get presentation");
  }

  /** Fetch only a presentation's title, which also proves the caller can open it. */
  async getPresentationTitle(presentationId: string): Promise<string | undefined> {
    return (await this.#presentation(presentationId, "presentationId,title", "get title")).title;
  }

  /** Fetch a presentation's title, masters, layouts and slide IDs, but no slide content. */
  getOutline(presentationId: string): Promise<RestPresentation> {
    return this.#presentation(presentationId, OUTLINE_FIELDS, "get outline");
  }

  /**
   * Fetch every master and layout whole, with the page size: what a slide is drawn over. A live
   * deck of 20 layouts is some hundreds of KiB.
   */
  getTheme(presentationId: string): Promise<RestPresentation> {
    return this.#presentation(presentationId, THEME_FIELDS, "get theme");
  }

  /** Fetch the font every text style in the presentation names, and its title. */
  getFonts(presentationId: string): Promise<RestPresentation> {
    return this.#presentation(presentationId, FONT_FIELDS, "get fonts");
  }

  /** Fetch one slide's content, whatever the size of the rest of the presentation: `fields` of it. */
  async getSlide(presentationId: string, slideId: string, fields: string = SLIDE_FIELDS): Promise<RestSlide> {
    let slide = await this.#get<RestSlide>(
      pagePath(presentationId, slideId), { fields }, "get slide", MAX_SLIDE_BYTES,
    ).catch((error: unknown) => {
      throw error instanceof Error && error.cause instanceof ResponseTooLargeError ? new SlideTooLargeError(slideId, error) : error;
    });
    if (slide.objectId !== slideId) throw new Error("Google Slides returned a different slide");
    return slide;
  }

  /** Fetch a layout's placeholders, as far as a slide made from it takes them. */
  async getLayout(presentationId: string, layoutId: string): Promise<RestPage> {
    let layout = await this.#get<RestPage>(
      pagePath(presentationId, layoutId), { fields: LAYOUT_PAGE_FIELDS }, "get layout", MAX_SLIDE_BYTES);
    if (layout.objectId !== layoutId) throw new Error("Google Slides returned a different layout");
    return layout;
  }

  /**
   * Fetch the slides among `ids` that `order`, the deck's slide IDs, still has, in the order of
   * `ids`: `fields` of each, a full page unless given, but of each in `labelOnly` only what `slideLabel` keeps of what
   * `LABEL_FIELDS` names, cut as it comes. Every request starts at once, each bounded by a page's
   * 2 MiB; the slides one read or change may name bound what it names, not how many pages it
   * fetches, since queued batches add the other slides they touch. The read fails with the first
   * failure to arrive; the requests still running then finish unawaited, their answers dropped.
   */
  async getSlides(
    presentationId: string, ids: Iterable<string>, order: readonly string[],
    labelOnly: ReadonlySet<string> = new Set(), fields = SLIDE_FIELDS,
  ): Promise<Map<string, RestSlide>> {
    let wanted = [...ids].filter(id => order.includes(id));
    let slides = await Promise.all(wanted.map(id => labelOnly.has(id)
      ? this.getSlide(presentationId, id, LABEL_FIELDS).then(slideLabel)
      : this.getSlide(presentationId, id, fields)));
    return new Map(wanted.map((id, index) => [id, slides[index]]));
  }

  /** Render the latest version of a page as a PNG. Google counts this as an expensive read. */
  async getThumbnail(
    presentationId: string, pageId: string, size: ThumbnailSize,
  ): Promise<PageThumbnail> {
    let { contentUrl } = await this.#get<{ contentUrl?: string }>(
      `${pagePath(presentationId, pageId)}/thumbnail`,
      { "thumbnailProperties.mimeType": "PNG", "thumbnailProperties.thumbnailSize": size },
      "get thumbnail", MAX_THUMBNAIL_RESPONSE_BYTES);
    // No credentials: the URL itself is the authority. A redirect could leave Google's host.
    let image = await fetch(thumbnailContentUrl(contentUrl), {
      redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!image.ok) {
      await image.body?.cancel();
      throw new Error(`Google Slides thumbnail download failed [http=${image.status}]`);
    }
    let content = await readBytesCapped(image, MAX_THUMBNAIL_BYTES).catch((error: unknown) => {
      if (!(error instanceof ResponseTooLargeError)) throw error;
      throw new Error(
        `Google Slides thumbnail exceeded ${MAX_THUMBNAIL_BYTES} bytes; request a smaller size.`);
    });
    // readBytesCapped allocates an array of exactly the body's size, never a shared buffer.
    return { ...pngDimensions(content), content: content.buffer as ArrayBuffer };
  }

  /**
   * Google's PowerPoint export of the presentation, which holds the outlines of shapes the Slides
   * API does not report (see `slides-export.ts`), or why Drive sent none: the account granted no
   * scope that covers Drive's exports, say, or the file is larger than Drive exports. Asked once,
   * and not for long: a drawing does without it.
   */
  async exportPptx(presentationId: string): Promise<Uint8Array | ExportLoss> {
    let url = new URL(`${DRIVE_FILES}/${encodeURIComponent(presentationId)}/export`);
    url.searchParams.set("mimeType", PPTX_MIME_TYPE);
    // A 403 here is a grant with no scope for Drive's files, which stays as it is: the token is
    // not read again for it, as it would be on every drawing of such an account's presentation.
    let token: string | undefined;
    let getToken: AccessTokenProvider = async request =>
      request?.reloadStored && token !== undefined ? token : (token = await this.getAccessToken(request));
    let response = await fetchWithAuthRetry(url.toString(), {}, getToken, { timeoutMs: EXPORT_TIMEOUT_MS, retries: 1 });
    if (!response.ok) {
      // Drive's refusal of a file larger than it exports, which it is until it is edited.
      if (response.status === 403 && await driveErrorReason(response) === "exportSizeLimitExceeded") return "too-large";
      await response.body?.cancel();
      return response.status < 500 ? "http-4xx" : "http-5xx";
    }
    return readBytesCapped(response, MAX_EXPORT_BYTES).catch((error: unknown) => {
      if (error instanceof ResponseTooLargeError) return "too-large" as const;
      throw error;
    });
  }

  /**
   * Apply `requests` together, and only while the presentation is still at `requiredRevisionId`.
   * Throws `SlidesWriteRefused` for a 4xx answer, which applied nothing; any other failure leaves
   * the outcome unknown, since the update may have been committed before the response was lost.
   */
  async batchUpdate(
    presentationId: string, requests: unknown[], requiredRevisionId: string,
  ): Promise<void> {
    let response = await fetchWithAuthRetry(
      `${API_BASE}/${encodeURIComponent(presentationId)}:batchUpdate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requests, writeControl: { requiredRevisionId } }),
      },
      this.getAccessToken, { timeoutMs: REQUEST_TIMEOUT_MS },
    );
    if (response.ok) {
      await response.body?.cancel();
      return;
    }
    // Always rejects, having logged Google's diagnostics.
    let failure = await readGoogleJson(response, {
      provider: "Google Slides", operation: "batch update", maxBytes: MAX_RESPONSE_BYTES,
    }).catch((error: unknown) => error);
    let refused = response.status >= 400 && response.status < 500;
    throw refused ? new SlidesWriteRefused(response.status) : failure;
  }
}

/** The reads a presentation session makes. */
export type PresentationReader = Pick<
  GoogleSlidesApi,
  "getPresentation" | "getOutline" | "getTheme" | "getFonts" | "getSlides" | "getLayout"
  | "getThumbnail" | "exportPptx">;

/**
 * What a presentation session reads of a new presentation, as `scripts/record-blank-presentation.ts`
 * recorded it from Google: each read less the presentation's ID, title and revision, and each page
 * by its ID.
 */
type BlankRecording = {
  presentation: Omit<RestPresentation, "presentationId">;
  outline: Omit<RestPresentation, "presentationId">;
  slides: Record<string, RestSlide>;
  layouts: Record<string, RestPage>;
};

const BLANK = BLANK_RECORDING as BlankRecording;
// A change applies against a fresh read of the created presentation, so this never reaches Google.
const BLANK_REVISION = "blank";

/**
 * A presentation not yet created, read as the recording of a new one: the title slide and default
 * layouts Google gives every new presentation, under the same object IDs, so a change queued against
 * it applies unchanged to the presentation a user's approval creates. Makes no request. Each read
 * is a copy, since one recording serves every session in the isolate.
 */
export class BlankPresentation implements PresentationReader {
  constructor(private title: string) {}

  async getPresentation(presentationId: string): Promise<RestPresentation> {
    return { ...structuredClone(BLANK.presentation), presentationId, title: this.title };
  }

  /** With a revision, as Google reports one to the account that creates, and so can edit, it. */
  async getOutline(presentationId: string): Promise<RestPresentation> {
    return {
      ...structuredClone(BLANK.outline), presentationId, title: this.title, revisionId: BLANK_REVISION,
    };
  }

  /**
   * The masters without their elements and the layouts with their placeholders' geometry, which is
   * all the recording holds: text on a slide made from one is drawn in the default style.
   */
  async getTheme(presentationId: string): Promise<RestPresentation> {
    let { pageSize } = BLANK.presentation;
    let { masters, layouts } = structuredClone(BLANK.outline);
    return {
      presentationId, pageSize, masters,
      layouts: layouts?.map(layout => ({
        ...layout, pageElements: BLANK.layouts[layout.objectId ?? ""]?.pageElements,
      })),
    };
  }

  /** A new presentation's text names no font: it is drawn in the default one. */
  async getFonts(presentationId: string): Promise<RestPresentation> {
    return { presentationId, title: this.title };
  }

  async getSlides(
    _presentationId: string, ids: Iterable<string>, order: readonly string[],
  ): Promise<Map<string, RestSlide>> {
    return new Map([...ids].filter(id => order.includes(id) && Object.hasOwn(BLANK.slides, id))
      .map(id => [id, structuredClone(BLANK.slides[id])]));
  }

  async getLayout(_presentationId: string, layoutId: string): Promise<RestPage> {
    if (!Object.hasOwn(BLANK.layouts, layoutId)) throw new Error("A new presentation has no such layout.");
    return structuredClone(BLANK.layouts[layoutId]);
  }

  async getThumbnail(): Promise<PageThumbnail> {
    throw new Error("This Google Slides presentation doesn't exist yet, so its slides can't be " +
      "rendered until a user approves its creation.");
  }

  /** A presentation Google does not have yet has no export. */
  async exportPptx(): Promise<ExportLoss> {
    return "http-4xx";
  }
}
