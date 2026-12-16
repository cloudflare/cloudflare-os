import { connect, launch, type Browser, type BrowserContext, type Page } from "@cloudflare/puppeteer";
import { RpcSession, RpcStub, RpcTarget, type RpcTransport } from "capnweb";
import { validateRpc } from "capnweb-validate";
import { createLogger } from "@gadgets/observability/logger";
import type { GadgetExportFormat, GadgetFocus, GadgetHost, UiBundle } from "@gadgets/workshop-shared/api";
import { prepareUiPage } from "@gadgets/workshop-shared/ui-page";
import BROWSER_EXPORT_RUNTIME from "./generated/browser-export-runtime.txt";
import CAPNWEB_MODULE from "./generated/capnweb-module.txt";
import HTML_SANITIZER_RUNTIME from "./generated/html-sanitizer-runtime.txt";
import {
  createStaticHtmlSnapshot,
  getValidatedScreenshotClip,
  isThumbnailUnavailable,
  isWebpUniformBlank,
  receiveFromBrowser,
  sendToBrowser,
  setDocumentTitle,
  settleThumbnailFrame,
  waitForClientModule,
  waitForThumbnailClientModule,
  waitForDomSettled,
} from "./generated/browser-export-page.js";
import { createExportDeadline, limitExportStream, MAX_EXPORT_BYTES } from "./export-limits";

type BrowserExportLogFields = {
  event?: string;
  error?: unknown;
};

const logger = createLogger<BrowserExportLogFields>({ component: "workshop.browser-export" });

/** Compatibility fallback for clients that schedule DOM work outside top-level await. */
const DOM_SETTLE_MS = 250;
/** Quiet settle window for thumbnail captures (faster than print exports, still bounded at 2s). */
const THUMBNAIL_DOM_SETTLE_MS = 100;
/** Cap on best-effort DOM settle wait during thumbnail capture so animated apps still render. */
const THUMBNAIL_MAX_SETTLE_MS = 2_000;
/** Overall per-gadget wall-clock budget for thumbnail capture. */
const THUMBNAIL_CAPTURE_TIMEOUT_MS = 15_000;
/** Inlined into thumbnail HTML so animations settle immediately with zero extra addStyleTag RTT. */
const THUMBNAIL_RESET_STYLE =
  `<style id="__workshop-thumbnail-css">*,*::before,*::after{transition-duration:0s!important;transition-delay:0s!important;animation-duration:0s!important;animation-delay:0s!important;scroll-behavior:auto!important}</style>`;
/** Budget for releasing the browser session once an export has settled. */
const BROWSER_CLOSE_TIMEOUT_MS = 10_000;
/** Maximum number of pending Worker-to-browser RPC messages. */
const MAX_PENDING_RPC_SENDS = 1024;
/** Maximum total string length across all pending Worker-to-browser RPC messages. */
const MAX_PENDING_RPC_SEND_CHARS = 32 * 1024 * 1024;
/** Largest full-page screenshot capture, before image compression. */
const MAX_SCREENSHOT_PIXELS = 25_000_000;
/** CSP ignores `sandbox` in a meta tag, so serve the document through interception with a header. */
const EXPORT_DOCUMENT_URL = "https://gadget-export.invalid/";
// TODO: CSP and request interception do not cover WebRTC/STUN. The same gap exists for Gadgets
// running inside an iframe in the user's browser. We should close the gap in both places. For now,
// extending the same gap to remotely-rendered gadgets is acceptable.
// 'unsafe-inline' admits the inline import map, as in the live iframe; `data:` scripts already let
// gadget code run anything.
const EXPORT_DOCUMENT_CSP = "default-src 'none'; frame-src 'none'; " +
  "script-src data: 'unsafe-inline' 'wasm-unsafe-eval'; style-src data: 'unsafe-inline'; " +
  "img-src data: blob:; media-src data: blob:; font-src data:; object-src 'none'; " +
  "base-uri 'none'; form-action 'none'; connect-src 'none'; sandbox allow-scripts;";
const STATIC_HTML_CSP = "default-src 'none'; frame-src 'none'; script-src 'none'; " +
  "style-src data: 'unsafe-inline'; img-src data:; media-src data:; font-src data:; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none';";

// Puppeteer's isolated realm is intentionally absent from its public bundled types, though its
// own security-sensitive DOM helpers use it. Keep this narrow until the method is public.
type FrameWithIsolatedRealm = ReturnType<Page["mainFrame"]> & {
  isolatedRealm(): Pick<Page, "evaluate">;
};

async function closeBrowser(browser: Awaited<ReturnType<typeof launch>>): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([
      browser.close(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Closing the export browser timed out.")),
            BROWSER_CLOSE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    logger.warn("failed to close browser after gadget export", {
      event: "gadget.export.browser.close.failed",
      error,
    });
  } finally {
    clearTimeout(timer!);
  }
}

/** Ordered CDP transport for the RPC session between the Worker and remote browser. */
export class BrowserRpcTransport implements RpcTransport {
  #sendChain = Promise.resolve();
  #pendingSendCount = 0;
  #pendingSendChars = 0;
  #abortReason = Promise.withResolvers<Error>();

  constructor(private page: Page) {}

  send(message: string): Promise<void> {
    if (this.#pendingSendCount >= MAX_PENDING_RPC_SENDS ||
        message.length > MAX_PENDING_RPC_SEND_CHARS - this.#pendingSendChars) {
      let error = new Error("The Gadget export RPC send queue overflowed.");
      this.abort(error);
      return Promise.reject(error);
    }

    ++this.#pendingSendCount;
    this.#pendingSendChars += message.length;
    let delivered = this.#sendChain.then(() =>
      this.#untilAborted(this.page.evaluate(sendToBrowser, message)));
    let settled = delivered.finally(() => {
      --this.#pendingSendCount;
      this.#pendingSendChars -= message.length;
    });
    this.#sendChain = settled.catch(() => {});
    return settled;
  }

  async receive(): Promise<string> {
    let message = await this.#untilAborted(
      this.page.evaluate(receiveFromBrowser),
    );
    if (typeof message !== "string") {
      throw new Error("The Gadget export RPC message from the browser was not a string.");
    }
    return message;
  }

  /**
   * Rejects in-flight and queued operations rather than only marking a flag, so a stalled page
   * cannot keep the RPC session alive after the export has settled.
   */
  abort(reason: unknown): void {
    this.#abortReason.resolve(reason instanceof Error ? reason : new Error(String(reason)));
  }

  #untilAborted<T>(work: Promise<T>): Promise<T> {
    return Promise.race([
      work,
      this.#abortReason.promise.then(reason => { throw reason; }),
    ]);
  }
}

/**
 * A browser-mode export as a Gadget UI's host. There is no Workshop UI around the page, so there is
 * no focus to track and no spot to return to.
 */
@validateRpc()
class ExportGadgetHost extends RpcTarget implements GadgetHost {
  reportFocus(_focus: GadgetFocus | null): void {}

  // Never calls `navigate`, which Cap'n Web disposes when this returns.
  async onNavigate(_navigate: (anchor: string) => boolean | Promise<boolean>): Promise<void> {}

  // No chat sidebar to open it in.
  async openAgentChat(_chatToken: string): Promise<void> {}
}

/**
 * The main object of the export page's RPC session, as in the live iframe: the Gadget's server and
 * its host, on one session. Owns `gadget`.
 */
class ExportFrameRoot extends RpcTarget {
  #gadget: RpcStub<any>;
  #host = new ExportGadgetHost();

  constructor(gadget: RpcStub<any>) {
    super();
    // `gadget` is a Workers-native stub. Cap'n Web gives each copy the page makes of it, by dup()
    // or by resolving the property, its own wrapper, whose disposal would dispose the native stub
    // for every copy. One Cap'n Web stub around it makes the copies share its lifetime instead.
    this.#gadget = new RpcStub(gadget);
  }

  // Reading a property transfers no ownership, so the stub stays this root's to dispose.
  get gadget(): RpcStub<any> {
    return this.#gadget;
  }

  get host(): GadgetHost {
    return this.#host;
  }

  [Symbol.dispose](): void {
    this.#gadget[Symbol.dispose]();
  }
}

function scriptUrl(source: string): string {
  return `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`;
}

const CAPNWEB_URL = scriptUrl(CAPNWEB_MODULE);

function makeExportHtml(
  bundle: UiBundle,
  formatId?: string,
  renderMode?: "snapshot",
  thumbnailMode?: boolean,
): string {
  let { entryUrl, callsMain, importMap } = prepareUiPage(bundle, CAPNWEB_URL);
  let runtimeUrl = scriptUrl(
      (formatId !== undefined ? `globalThis.gadgetExportFormatId = ${JSON.stringify(formatId)};\n` : "") +
      (renderMode ? `globalThis.gadgetRenderMode = ${JSON.stringify(renderMode)};\n` : "") +
      (thumbnailMode ? `globalThis.gadgetThumbnailMode = true;\n` : "") +
      `globalThis.__workshopExportClientUrl = ${JSON.stringify(entryUrl)};\n` +
      `globalThis.__workshopExportCallsMain = ${callsMain};\n` +
      BROWSER_EXPORT_RUNTIME);

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">${thumbnailMode ? `\n  ${THUMBNAIL_RESET_STYLE}` : ""}
  <script type="importmap">${importMap}</script>
</head>
<body>
  <script type="module" src="${runtimeUrl}"></script>
</body>
</html>`;
}

/** Raised only when the gadget's own client.js module throws during bootstrap. */
class GadgetClientModuleError extends Error {}
class GadgetThumbnailOptOutError extends Error {}

async function openIsolatedGadgetPage(
  page: Page,
  bundle: UiBundle,
  gadget: RpcStub<any>,
  options: {
    formatId?: string;
    renderMode?: "snapshot";
    thumbnailMode?: boolean;
    mediaType?: "screen" | "print";
    viewport?: { width: number; height: number; deviceScaleFactor: number };
    colorScheme?: "light" | "dark";
  },
  onSessionCloser: (closer: RpcStub<any>) => void,
): Promise<Pick<Page, "evaluate">> {
  // Pipeline independent CDP setup calls in one WAN round-trip before navigation.
  await Promise.all([
    page.emulateMediaType(options.mediaType ?? "screen"),
    page.setRequestInterception(true),
    ...(options.viewport ? [page.setViewport(options.viewport)] : []),
    ...(options.colorScheme
      ? [page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: options.colorScheme }])]
      : []),
  ]);
  page.on("request", (request) => {
    let url = request.url();
    if (request.isNavigationRequest()) {
      if (url === EXPORT_DOCUMENT_URL && request.frame() === page.mainFrame()) {
        void request.respond({
          status: 200,
          contentType: "text/html",
          headers: {"Content-Security-Policy": EXPORT_DOCUMENT_CSP},
          body: makeExportHtml(bundle, options.formatId, options.renderMode, options.thumbnailMode),
        });
      } else {
        void request.abort();
      }
    } else if (url.startsWith("data:") || url.startsWith("blob:")) {
      void request.continue();
    } else {
      void request.abort();
    }
  });
  await page.goto(EXPORT_DOCUMENT_URL, { waitUntil: "load" });
  let transport = new BrowserRpcTransport(page);
  page.on("close", () => transport.abort(new Error("Browser page closed.")));
  let rpcSession = new RpcSession(transport, new ExportFrameRoot(gadget));
  onSessionCloser(rpcSession.getRemoteMain());
  if (options.thumbnailMode) {
    const status = await page.evaluate(waitForThumbnailClientModule);
    if (status === "opted_out") {
      throw new GadgetThumbnailOptOutError("Gadget opted out of thumbnail capture.");
    }
    if (status === "module_error") {
      throw new GadgetClientModuleError("Gadget client module failed to initialize.");
    }
  } else {
    await page.evaluate(waitForClientModule);
  }
  const frame = page.mainFrame() as FrameWithIsolatedRealm;
  return frame.isolatedRealm();
}

/**
 * Renders a Gadget's browser-mode export and streams the bytes back. `renderMode` is set for a
 * snapshot, and the client reads it as `globalThis.gadgetRenderMode`.
 *
 * Takes ownership of `gadget` and disposes it once the export settles. The
 * returned stream must be consumed or cancelled: the browser session stays open
 * until it settles or times out.
 */
export async function renderGadgetInBrowser(
  browserBinding: BrowserRun,
  bundle: UiBundle,
  documentTitle: string,
  gadget: RpcStub<any>,
  format: GadgetExportFormat,
  renderMode?: "snapshot",
): Promise<ReadableStream<Uint8Array>> {
  const deadline = createExportDeadline("Browser export timed out.");

  let launchPromise = launch(browserBinding);
  let browser: Awaited<ReturnType<typeof launch>>;
  try {
    browser = await deadline.race(launchPromise);
  } catch (error) {
    deadline.clear();
    gadget[Symbol.dispose]();
    // A timed-out launch cannot be cancelled. Close it if it eventually produces a browser.
    void launchPromise.then(closeBrowser, () => {});
    logger.warn("failed to launch browser for gadget export", {
      event: "gadget.export.browser.launch.failed",
      error,
    });
    throw error;
  }

  let sessionCloser: RpcStub<any> | undefined;
  let releasePromise: Promise<void> | undefined;
  let release = () => {
    if (!releasePromise) {
      releasePromise = (async () => {
        deadline.clear();
        if (sessionCloser) {
          sessionCloser[Symbol.dispose]();
        } else {
          // RpcSession takes ownership of its local main object. Before it exists, ownership remains
          // here and setup failures must release the stub directly.
          gadget[Symbol.dispose]();
        }
        await closeBrowser(browser);
      })();
    }
    return releasePromise;
  };
  try {
    let source = await deadline.race((async () => {
      let page = await browser.newPage();
      const isolatedRealm = await openIsolatedGadgetPage(
        page,
        bundle,
        gadget,
        {
          formatId: format.id,
          renderMode,
          mediaType: format.contentType === "application/pdf" ? "print" : "screen",
        },
        closer => { sessionCloser = closer; },
      );
      await isolatedRealm.evaluate(waitForDomSettled, DOM_SETTLE_MS);
      await isolatedRealm.evaluate(setDocumentTitle, documentTitle);
      switch (format.contentType) {
        case "application/pdf":
          return page.createPDFStream({
            preferCSSPageSize: true,
            printBackground: true,
            waitForFonts: true,
          });
        case "text/html": {
          await isolatedRealm.evaluate(HTML_SANITIZER_RUNTIME);
          const html = await isolatedRealm.evaluate(
            createStaticHtmlSnapshot,
            STATIC_HTML_CSP,
            MAX_EXPORT_BYTES,
          );
          return streamBytes(new TextEncoder().encode(html));
        }
        case "image/png": {
          const clip = await isolatedRealm.evaluate(
            getValidatedScreenshotClip,
            MAX_SCREENSHOT_PIXELS,
          );
          return streamBytes(await page.screenshot({
            type: "png",
            clip,
            captureBeyondViewport: true,
          }));
        }
        case "image/jpeg": {
          const clip = await isolatedRealm.evaluate(
            getValidatedScreenshotClip,
            MAX_SCREENSHOT_PIXELS,
          );
          return streamBytes(await page.screenshot({
            type: "jpeg",
            clip,
            captureBeyondViewport: true,
          }));
        }
        default:
          throw new Error(`Unsupported browser export content type: ${format.contentType}`);
      }
    })());
    return limitExportStream(source, deadline, release);
  } catch (error) {
    // Deliberately omits the caught value: failures here can carry Gadget-authored exception text,
    // which must not reach logs or the external issue Reporter.
    logger.warn("failed to render gadget export", { event: "gadget.export.render.failed" });
    if (error === deadline.error) {
      void release();
    } else {
      await release();
    }
    throw error;
  }
}

function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Options for capturing a light/dark WebP preview of a Gadget snapshot. */
export interface CaptureGadgetThumbnailOptions {
  browserBinding: BrowserRun;
  /** Existing Browser Run session ID owned by the pool; omit to launch an ephemeral browser. */
  sessionId?: string;
  /** Alternate browser engine when launching an ephemeral session (e.g. `"kitesurf"`). */
  browser?: "kitesurf";
  bundle: UiBundle;
  documentTitle: string;
  /** Snapshot facet stub; ownership transfers here and is always disposed on settlement. */
  gadget: RpcStub<any>;
  /** CSS viewport width (defaults to 1280). */
  width?: number;
  /** CSS viewport height (defaults to 800). */
  height?: number;
  /** Device scale factor (defaults to 1 for normalized cross-engine captures; 0.5 for half-res Chromium). */
  deviceScaleFactor?: number;
}

/** Result of capturing a Gadget thumbnail in a headless browser. */
export type GadgetThumbnailCaptureResult =
  | {
      kind: "captured";
      light: Uint8Array;
      dark?: Uint8Array;
      digest: string;
      width: number;
      height: number;
      connectMs: number;
      renderMs: number;
    }
  | { kind: "non_capturable" }
  | { kind: "opted_out"; browserDead?: true }
  | { kind: "blank_frame" }
  | { kind: "retryable_error" }
  | { kind: "browser_dead" };

const THUMBNAIL_CLEANUP_TIMEOUT_MS = 5_000;

async function sha256Hex(first: Uint8Array, second?: Uint8Array): Promise<string> {
  let input: BufferSource;
  if (!second) {
    input = first as BufferSource;
  } else {
    let combined = new Uint8Array(first.byteLength + second.byteLength);
    combined.set(first, 0);
    combined.set(second, first.byteLength);
    input = combined;
  }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", input)).toHex();
}

async function closeWithTimeout(action: () => Promise<void>, timeoutMs: number): Promise<boolean> {
  const { promise: timeout, resolve: onTimeout } = Promise.withResolvers<false>();
  const timer = setTimeout(() => onTimeout(false), timeoutMs);
  try {
    return await Promise.race([
      action().then(() => true, () => false),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Parses width and height from a WebP container header (VP8, VP8L, or VP8X). */
export function parseWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 30) return null;
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) return null; // RIFF
  if (bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) return null; // WEBP
  let chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === "VP8X") {
    let width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    let height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width, height };
  }
  if (chunk === "VP8 " && bytes.byteLength >= 30 &&
      bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    let width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
    let height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
    return { width, height };
  }
  if (chunk === "VP8L" && bytes.byteLength >= 25 && bytes[20] === 0x2f) {
    let b0 = bytes[21], b1 = bytes[22], b2 = bytes[23], b3 = bytes[24];
    let width = 1 + (b0 | ((b1 & 0x3f) << 8));
    let height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
    return { width, height };
  }
  return null;
}

async function disconnectBrowser(browser: Browser): Promise<void> {
  const { promise: timeout, resolve: onTimeout } = Promise.withResolvers<void>();
  const timer = setTimeout(onTimeout, THUMBNAIL_CLEANUP_TIMEOUT_MS);
  try {
    await Promise.race([Promise.resolve(browser.disconnect()), timeout]);
  } catch {
    // Disconnecting a dead CDP socket is expected during recovery.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Captures a light/dark WebP preview of a Gadget snapshot inside an isolated browser context.
 *
 * When `sessionId` is supplied, connects to the pool-owned session, opens a fresh incognito
 * `BrowserContext`, closes the context with a bounded timeout, and calls `browser.disconnect()`
 * (retiring the session as `browser_dead` if context cleanup stalls or the CDP connection drops).
 * When omitted, launches and closes an ephemeral browser. Takes ownership of `gadget` and always
 * disposes it before returning.
 */
export async function captureGadgetThumbnailInBrowser(
  options: CaptureGadgetThumbnailOptions,
): Promise<GadgetThumbnailCaptureResult> {
  const {
    browserBinding,
    sessionId,
    browser: engine,
    bundle,
    documentTitle,
    gadget,
    width = 1280,
    height = 800,
    deviceScaleFactor = 1,
  } = options;
  const connectStartedAt = Date.now();
  const deadline = createExportDeadline("Thumbnail capture timed out.", THUMBNAIL_CAPTURE_TIMEOUT_MS);

  let connectPromise = sessionId
    ? connect(browserBinding, sessionId)
    : launch(browserBinding, engine ? { browser: engine } : undefined);
  let browser: Browser;
  try {
    browser = await deadline.race(connectPromise);
  } catch (error) {
    deadline.clear();
    gadget[Symbol.dispose]();
    void connectPromise.then(
      b => (sessionId ? disconnectBrowser(b) : closeBrowser(b)),
      () => {},
    );
    // Any failure during CDP connection to an acquired pooled session means the session is unusable.
    if (sessionId) {
      return { kind: "browser_dead" };
    }
    throw error;
  }
  const connectMs = Date.now() - connectStartedAt;
  const renderStartedAt = Date.now();

  let browserDisconnected = false;
  browser.on("disconnected", () => { browserDisconnected = true; });
  const isDisconnected = () => browserDisconnected || browser.connected === false;

  let context: BrowserContext | undefined;
  let contextCreateStarted = false;
  let page: Page | undefined;
  let sessionCloser: RpcStub<any> | undefined;
  let moduleError = false;
  let validatedLightResult: GadgetThumbnailCaptureResult | undefined;
  let outcome: GadgetThumbnailCaptureResult | undefined;
  let thrownError: unknown;
  let hasThrown = false;
  try {
    outcome = await deadline.race((async (): Promise<GadgetThumbnailCaptureResult> => {
      if (sessionId) {
        contextCreateStarted = true;
        context = await browser.createBrowserContext();
        page = await context.newPage();
      } else {
        page = await browser.newPage();
      }
      page.on("pageerror", () => { moduleError = true; });

      let isolatedRealm: Pick<Page, "evaluate">;
      try {
        isolatedRealm = await openIsolatedGadgetPage(
          page,
          bundle,
          gadget,
          {
            renderMode: "snapshot",
            thumbnailMode: true,
            mediaType: "screen",
            viewport: { width, height, deviceScaleFactor },
            colorScheme: "light",
          },
          closer => { sessionCloser = closer; },
        );
      } catch (error) {
        if (error instanceof GadgetThumbnailOptOutError) return { kind: "opted_out" };
        if (sessionId && isDisconnected()) return { kind: "browser_dead" };
        // Only treat confirmed client-module failures as non-capturable; browser/interception/CDP
        // setup failures propagate so the pool retries or rotates the session instead of suppressing
        // the gadget for this generation.
        if (error instanceof GadgetClientModuleError) return { kind: "non_capturable" };
        throw error;
      }

      if (moduleError) {
        if (await page.evaluate(isThumbnailUnavailable)) return { kind: "opted_out" };
        return { kind: "non_capturable" };
      }
      const lightBudgetEnd = Date.now() + THUMBNAIL_MAX_SETTLE_MS;
      await isolatedRealm.evaluate(
        settleThumbnailFrame,
        documentTitle,
        THUMBNAIL_DOM_SETTLE_MS,
        THUMBNAIL_MAX_SETTLE_MS,
      );
      if (await page.evaluate(isThumbnailUnavailable)) return { kind: "opted_out" };
      if (moduleError) return { kind: "non_capturable" };

      let lastLightShotAt = Date.now();
      let light = await page.screenshot({ type: "webp", quality: 80 });
      if (await page.evaluate(isThumbnailUnavailable)) return { kind: "opted_out" };
      let lightBlank = await isolatedRealm.evaluate(isWebpUniformBlank, Buffer.from(light).toString("base64"));
      // Resample blank frames through lightBudgetEnd (including one final sample at the deadline
      // based on the screenshot timestamp, not post-decode time).
      while (lightBlank && lastLightShotAt < lightBudgetEnd) {
        const waitMs = Math.min(300, Math.max(0, lightBudgetEnd - Date.now()));
        if (waitMs > 0) await new Promise<void>(resolve => setTimeout(resolve, waitMs));
        const settleBudget = lightBudgetEnd - Date.now();
        if (settleBudget > THUMBNAIL_DOM_SETTLE_MS) {
          await isolatedRealm.evaluate(settleThumbnailFrame, "", THUMBNAIL_DOM_SETTLE_MS, settleBudget);
        }
        if (await page.evaluate(isThumbnailUnavailable)) return { kind: "opted_out" };
        if (moduleError) return { kind: "non_capturable" };
        lastLightShotAt = Date.now();
        light = await page.screenshot({ type: "webp", quality: 80 });
        if (await page.evaluate(isThumbnailUnavailable)) return { kind: "opted_out" };
        lightBlank = await isolatedRealm.evaluate(isWebpUniformBlank, Buffer.from(light).toString("base64"));
      }
      const lightDims = parseWebpDimensions(light);
      if (!lightDims) {
        throw new Error("Captured light thumbnail WebP header was invalid.");
      }
      if (lightBlank) return { kind: "blank_frame" };

      const lightHash = await sha256Hex(light);
      validatedLightResult = {
        kind: "captured",
        light,
        digest: lightHash,
        width: lightDims.width,
        height: lightDims.height,
        connectMs,
        renderMs: Date.now() - renderStartedAt,
      };
      let darkCandidate: Uint8Array = light;
      let darkHash = lightHash;
      let hasDark = false;
      let darkOptedOut = false;
      try {
        // Optional dark variant: a dark-mode pageerror or transport/deadline failure falls back to
        // the validated light preview, while an explicit isThumbnailUnavailable() opt-out (checked
        // before and after each dark screenshot) withdraws and suppresses capture.
        await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
        const darkBudgetEnd = Date.now() + 800;
        await isolatedRealm.evaluate(settleThumbnailFrame, "", THUMBNAIL_DOM_SETTLE_MS, 800);
        if (await page.evaluate(isThumbnailUnavailable)) {
          darkOptedOut = true;
        } else if (!moduleError) {
          let lastDarkShotAt = Date.now();
          darkCandidate = await page.screenshot({ type: "webp", quality: 80 });
          if (await page.evaluate(isThumbnailUnavailable)) {
            darkOptedOut = true;
          } else if (!moduleError) {
            darkHash = await sha256Hex(darkCandidate);
            hasDark = darkHash !== lightHash;
            let darkBlank = hasDark
              ? await isolatedRealm.evaluate(isWebpUniformBlank, Buffer.from(darkCandidate).toString("base64"))
              : false;
            while ((darkBlank || !hasDark) && lastDarkShotAt < darkBudgetEnd) {
              const waitMs = Math.min(300, Math.max(0, darkBudgetEnd - Date.now()));
              if (waitMs > 0) await new Promise<void>(resolve => setTimeout(resolve, waitMs));
              const settleBudget = darkBudgetEnd - Date.now();
              if (settleBudget > THUMBNAIL_DOM_SETTLE_MS) {
                await isolatedRealm.evaluate(settleThumbnailFrame, "", THUMBNAIL_DOM_SETTLE_MS, settleBudget);
              }
              if (await page.evaluate(isThumbnailUnavailable)) {
                darkOptedOut = true;
                break;
              }
              if (moduleError) {
                hasDark = false;
                break;
              }
              lastDarkShotAt = Date.now();
              darkCandidate = await page.screenshot({ type: "webp", quality: 80 });
              if (await page.evaluate(isThumbnailUnavailable)) {
                darkOptedOut = true;
                break;
              }
              if (moduleError) {
                hasDark = false;
                break;
              }
              darkHash = await sha256Hex(darkCandidate);
              hasDark = darkHash !== lightHash;
              darkBlank = hasDark
                ? await isolatedRealm.evaluate(isWebpUniformBlank, Buffer.from(darkCandidate).toString("base64"))
                : false;
            }
            if (!darkOptedOut && hasDark) {
              const darkDims = parseWebpDimensions(darkCandidate);
              if (!darkDims || lightDims.width !== darkDims.width || lightDims.height !== darkDims.height || darkBlank) {
                hasDark = false;
              }
            }
          }
        }
      } catch {
        hasDark = false;
      }
      if (darkOptedOut) {
        validatedLightResult = undefined;
        return { kind: "opted_out" };
      }
      const digest = hasDark ? await sha256Hex(light, darkCandidate) : lightHash;

      return {
        kind: "captured",
        light,
        ...(hasDark ? { dark: darkCandidate } : {}),
        digest,
        width: lightDims.width,
        height: lightDims.height,
        connectMs,
        renderMs: Date.now() - renderStartedAt,
      };
    })());
  } catch (error) {
    if (sessionId && isDisconnected()) {
      outcome = { kind: "browser_dead" };
    } else if (validatedLightResult) {
      // Dark phase hit the outer deadline after light was validated; return the light preview
      // (still overridden to browser_dead in finally if pooled teardown fails).
      outcome = validatedLightResult;
    } else {
      thrownError = error;
      hasThrown = true;
    }
  } finally {
    deadline.clear();
    if (sessionCloser) {
      sessionCloser[Symbol.dispose]();
    } else {
      gadget[Symbol.dispose]();
    }
    // If deadline fired while createBrowserContext() was in flight, Chromium may have created a
    // context without disposeOnDetach; treat cleanup as unconfirmed so the pool retires the lane.
    let cleanupClean = !(sessionId && contextCreateStarted && !context);
    try {
      if (context) {
        cleanupClean = await closeWithTimeout(() => context!.close(), THUMBNAIL_CLEANUP_TIMEOUT_MS);
      } else if (page) {
        cleanupClean = await closeWithTimeout(() => page!.close(), THUMBNAIL_CLEANUP_TIMEOUT_MS);
      }
    } finally {
      if (sessionId) {
        await disconnectBrowser(browser);
      } else {
        await closeBrowser(browser);
      }
    }
    // Never return an unclean pooled browser session to the pool for another workspace to reuse,
    // while preserving an explicit gadget opt-out so Overseer still withdraws any stored preview.
    if (sessionId && !cleanupClean) {
      hasThrown = false;
      outcome = outcome?.kind === "opted_out"
        ? { kind: "opted_out", browserDead: true }
        : { kind: "browser_dead" };
    }
  }

  if (hasThrown) throw thrownError;
  return outcome!;
}
