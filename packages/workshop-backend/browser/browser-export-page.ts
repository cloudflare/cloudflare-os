// These functions run in the remote browser via Puppeteer's page.evaluate().
// While they are imported by the Worker, they never run in the Worker, and are
// typed for the browser environment. Functions that need to interact directly
// with client.js run in the main world. Everything else runs in an isolated
// realm.
//
// Puppeteer sends each function to the browser as its own text, and the
// Worker's bundler (keep_names) wraps every function or class that has a name
// in a helper that only the bundle has. So inside a function here, declare no
// function or class, and assign none to a variable, property or default: pass
// arrows inline. scripts/build-browser-runtime.ts fails the build otherwise.

declare global {
  // Globals set in the main world:

  /** Sends a Cap'n Web RPC message from the Worker to the browser-side session. */
  var __workshopExportSendToBrowser: (message: string) => void;
  /** Receives the next Cap'n Web RPC message from the browser-side session. */
  var __workshopExportReceiveFromBrowser: () => Promise<string>;
  /**
   * Settles when the Gadget client module has finished loading, and for a UI
   * that calls `main()`, when that settles.
   */
  var __workshopExportModulePromise: Promise<unknown>;

  // Globals set in the isolated realm:

  /** Sanitizes a complete HTML document inside Puppeteer's isolated realm. */
  var __workshopExportSanitizeHtml: (html: string) => HTMLHtmlElement;
  /** Main-world opt-out flag set by gadgets that decline thumbnail capture. */
  var __workshopThumbnailUnavailable: boolean | undefined;
}

// Functions that run in the main world:

/** Delivers one Cap'n Web RPC message to the browser-side session. */
export function sendToBrowser(message: string): void {
  globalThis.__workshopExportSendToBrowser(message);
}

/** Receives one Cap'n Web RPC message from the browser-side session. */
export function receiveFromBrowser(): Promise<string> {
  return globalThis.__workshopExportReceiveFromBrowser();
}

/** Waits for the Gadget client module to finish evaluating in the main world. */
export async function waitForClientModule(): Promise<void> {
  await globalThis.__workshopExportModulePromise;
}

/**
 * Waits for the Gadget client module and returns `"module_error"` on page-module rejection so
 * callers can distinguish gadget bootstrap failures from CDP / destroyed-context errors.
 */
export function waitForThumbnailClientModule(): Promise<"ok" | "opted_out" | "module_error"> {
  if (globalThis.__workshopThumbnailUnavailable === true) return Promise.resolve("opted_out");
  const { promise, resolve } = Promise.withResolvers<"ok" | "opted_out" | "module_error">();
  const poll = setInterval(() => {
    if (globalThis.__workshopThumbnailUnavailable === true) {
      clearInterval(poll);
      resolve("opted_out");
    }
  }, 100);
  globalThis.__workshopExportModulePromise.then(
    () => {
      clearInterval(poll);
      resolve(globalThis.__workshopThumbnailUnavailable === true ? "opted_out" : "ok");
    },
    () => {
      clearInterval(poll);
      resolve(globalThis.__workshopThumbnailUnavailable === true ? "opted_out" : "module_error");
    },
  );
  return promise;
}

// Functions that run in the isolated realm:

/** Waits until the rendered DOM has remained unchanged for the requested interval. */
export function waitForDomSettled(quietMs: number): Promise<void> {
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout>;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        observer.disconnect();
        resolve();
      }, quietMs);
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    timer = setTimeout(() => {
      observer.disconnect();
      resolve();
    }, quietMs);
  });
}

/**
 * Waits until the DOM stays quiet for `quietMs`, or resolves at `maxWaitMs` so continuously
 * animated gadgets capture cleanly instead of hitting the hard capture deadline.
 */
export async function settleThumbnailFrame(
  title: string,
  quietMs: number,
  maxWaitMs: number,
): Promise<void> {
  if (title) document.title = title;
  if (!document.getElementById("__workshop-thumbnail-css")) {
    const style = document.createElement("style");
    style.id = "__workshop-thumbnail-css";
    style.textContent =
      "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; " +
      "animation-duration: 0s !important; animation-delay: 0s !important; scroll-behavior: auto !important; }";
    (document.head ?? document.documentElement).appendChild(style);
  }
  const { promise: settled, resolve: onSettled } = Promise.withResolvers<void>();
  let quietTimer: ReturnType<typeof setTimeout>;
  let maxTimer: ReturnType<typeof setTimeout>;
  const observedRoots = new WeakSet<Node>([document.documentElement]);
  const observeOpts = { subtree: true, childList: true, attributes: true, characterData: true };
  // Functions in this file cannot declare or assign nested functions (build-browser-runtime.ts
  // forbids keep_names wrappers). Observe open shadow roots initially, on mutations, and before
  // declaring quiet so late-attached shadow roots get one quiet interval within maxWaitMs.
  const observer = new MutationObserver(() => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      if (document.body) {
        const scan: Element[] = Array.from(document.body.children);
        let added = false;
        let seen = 0;
        while (scan.length > 0 && seen < 500) {
          const el = scan.pop()!;
          seen++;
          if (el.shadowRoot) {
            if (!observedRoots.has(el.shadowRoot)) {
              observedRoots.add(el.shadowRoot);
              observer.observe(el.shadowRoot, observeOpts);
              added = true;
            }
            for (const child of el.shadowRoot.children) scan.push(child);
          }
          for (const child of el.children) scan.push(child);
        }
        if (added) {
          quietTimer = setTimeout(() => {
            clearTimeout(maxTimer);
            observer.disconnect();
            onSettled();
          }, quietMs);
          return;
        }
      }
      clearTimeout(maxTimer);
      observer.disconnect();
      onSettled();
    }, quietMs);
  });
  observer.observe(document.documentElement, observeOpts);
  if (document.body) {
    const initScan: Element[] = Array.from(document.body.children);
    let initSeen = 0;
    while (initScan.length > 0 && initSeen < 500) {
      const el = initScan.pop()!;
      initSeen++;
      if (el.shadowRoot) {
        if (!observedRoots.has(el.shadowRoot)) {
          observedRoots.add(el.shadowRoot);
          observer.observe(el.shadowRoot, observeOpts);
        }
        for (const child of el.shadowRoot.children) initScan.push(child);
      }
      for (const child of el.children) initScan.push(child);
    }
  }
  quietTimer = setTimeout(() => {
    if (document.body) {
      const scan: Element[] = Array.from(document.body.children);
      let added = false;
      let seen = 0;
      while (scan.length > 0 && seen < 500) {
        const el = scan.pop()!;
        seen++;
        if (el.shadowRoot) {
          if (!observedRoots.has(el.shadowRoot)) {
            observedRoots.add(el.shadowRoot);
            observer.observe(el.shadowRoot, observeOpts);
            added = true;
          }
          for (const child of el.shadowRoot.children) scan.push(child);
        }
        for (const child of el.children) scan.push(child);
      }
      if (added) {
        quietTimer = setTimeout(() => {
          clearTimeout(maxTimer);
          observer.disconnect();
          onSettled();
        }, quietMs);
        return;
      }
    }
    clearTimeout(maxTimer);
    observer.disconnect();
    onSettled();
  }, quietMs);
  maxTimer = setTimeout(() => {
    clearTimeout(quietTimer);
    observer.disconnect();
    onSettled();
  }, maxWaitMs);
  await settled;

  if (document.fonts?.ready) {
    const { promise: timeout, resolve: onTimeout } = Promise.withResolvers<void>();
    const timer = setTimeout(onTimeout, 300);
    await Promise.race([document.fonts.ready.catch(() => {}), timeout]);
    clearTimeout(timer);
  }
  const { promise: painted, resolve: onPainted } = Promise.withResolvers<void>();
  requestAnimationFrame(() => requestAnimationFrame(() => onPainted()));
  await painted;
}

/**
 * Decodes the actual rendered WebP screenshot onto a small OffscreenCanvas to detect uniform
 * blank frames with zero DOM-heuristic edge cases (shadow DOM, text nodes, canvas, gradients).
 */
export async function isWebpUniformBlank(base64Webp: string): Promise<boolean> {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") {
    const b = document.body;
    return !b || ((b.innerText ?? "").trim().length === 0 && b.childNodes.length === 0);
  }
  const raw = atob(base64Webp);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/webp" }));
  try {
    // Fast 160x100 downscaled scan clears normal painted frames in <0.5 ms; only confirm uniform
    // results at native capture resolution so fine stripes/patterns are never averaged flat.
    const small = new OffscreenCanvas(160, 100);
    const smallCtx = small.getContext("2d");
    if (!smallCtx) return false;
    smallCtx.drawImage(bitmap, 0, 0, 160, 100);
    const sData = smallCtx.getImageData(0, 0, 160, 100).data;
    const sr0 = sData[0] ?? 0;
    const sg0 = sData[1] ?? 0;
    const sb0 = sData[2] ?? 0;
    const sa0 = sData[3] ?? 255;
    for (let i = 4; i < sData.length; i += 4) {
      if (Math.abs((sData[i] ?? 0) - sr0) > 2 ||
          Math.abs((sData[i + 1] ?? 0) - sg0) > 2 ||
          Math.abs((sData[i + 2] ?? 0) - sb0) > 2 ||
          Math.abs((sData[i + 3] ?? 255) - sa0) > 2) {
        return false;
      }
    }
    const full = new OffscreenCanvas(bitmap.width, bitmap.height);
    const fullCtx = full.getContext("2d");
    if (!fullCtx) return false;
    fullCtx.drawImage(bitmap, 0, 0);
    const fData = fullCtx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    const fr0 = fData[0] ?? 0;
    const fg0 = fData[1] ?? 0;
    const fb0 = fData[2] ?? 0;
    const fa0 = fData[3] ?? 255;
    for (let i = 4; i < fData.length; i += 4) {
      if (Math.abs((fData[i] ?? 0) - fr0) > 2 ||
          Math.abs((fData[i + 1] ?? 0) - fg0) > 2 ||
          Math.abs((fData[i + 2] ?? 0) - fb0) > 2 ||
          Math.abs((fData[i + 3] ?? 255) - fa0) > 2) {
        return false;
      }
    }
    return true;
  } finally {
    bitmap.close();
  }
}

/** Waits two animation frames for style recalculation and paint after theme emulation changes. */
export function waitTwoAnimationFrames(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  return promise;
}

/** Reads the main-world opt-out flag set by gadgets that decline thumbnail capture. */
export function isThumbnailUnavailable(): boolean {
  return Boolean(globalThis.__workshopThumbnailUnavailable);
}

/** Assigns the title used by PDF viewers and the static HTML snapshot. */
export function setDocumentTitle(title: string): void {
  document.title = title;
}

/** Creates an inert, self-contained HTML snapshot unless it exceeds the byte limit. */
export function createStaticHtmlSnapshot(csp: string, maxBytes: number): string {
  const sanitized = globalThis.__workshopExportSanitizeHtml(
    `<!DOCTYPE html>\n${document.documentElement.outerHTML}`,
  );
  const ownerDocument = sanitized.ownerDocument;
  const policy = ownerDocument.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = csp;
  const charset = ownerDocument.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  ownerDocument.head!.prepend(charset, policy);
  const html = `<!DOCTYPE html>\n${sanitized.outerHTML}`;
  if (new TextEncoder().encode(html).byteLength > maxBytes) {
    throw new Error(`Gadget exports may not exceed ${maxBytes} bytes.`);
  }
  return html;
}

/** Returns fixed full-document dimensions after validating their pixel area. */
export function getValidatedScreenshotClip(maxPixels: number) {
  const root = document.documentElement;
  const width = root.scrollWidth;
  const height = root.scrollHeight;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width <= 0 || height <= 0 || width > Math.floor(maxPixels / height)) {
    throw new Error(`Gadget screenshots may not exceed ${maxPixels} pixels.`);
  }
  return {x: 0, y: 0, width, height};
}
