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
export function waitForThumbnailClientModule(): Promise<"ok" | "module_error"> {
  return globalThis.__workshopExportModulePromise.then(
    () => "ok" as const,
    () => "module_error" as const,
  );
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
export function waitForDomSettledBounded(quietMs: number, maxWaitMs: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  let quietTimer: ReturnType<typeof setTimeout>;
  let maxTimer: ReturnType<typeof setTimeout>;
  const observedRoots = new WeakSet<Node>([document.documentElement]);
  const observeOpts = { subtree: true, childList: true, attributes: true, characterData: true };
  // Functions in this file cannot declare or assign nested functions (build-browser-runtime.ts
  // forbids keep_names wrappers). Keep the media-first + open shadow-root check inline and
  // observe newly discovered shadow roots so shadow DOM updates reset the quiet timer.
  const observer = new MutationObserver(() => {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(() => {
      const b = document.body;
      let ready = Boolean(b && (b.innerText ?? "").trim().length > 0);
      if (b) {
        const scanStack: Element[] = Array.from(b.children);
        let newShadowObserved = false;
        let seen = 0;
        while (scanStack.length > 0 && seen < 200) {
          const el = scanStack.pop()!;
          seen++;
          if (el.shadowRoot) {
            if (!observedRoots.has(el.shadowRoot)) {
              observedRoots.add(el.shadowRoot);
              observer.observe(el.shadowRoot, observeOpts);
              newShadowObserved = true;
            }
            for (const child of el.shadowRoot.children) scanStack.push(child);
          }
          for (const child of el.children) scanStack.push(child);
        }
        if (newShadowObserved) {
          quietTimer = setTimeout(() => {
            clearTimeout(maxTimer);
            observer.disconnect();
            resolve();
          }, quietMs);
          return;
        }
      }
      if (!ready && b) {
        for (const el of b.querySelectorAll("svg, canvas, img")) {
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          if (r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.opacity !== "0") {
            ready = true;
            break;
          }
        }
      }
      if (!ready && b) {
        const stack: Element[] = Array.from(b.children);
        let n = 0;
        while (stack.length > 0 && n < 200) {
          const el = stack.pop()!;
          n++;
          const r = el.getBoundingClientRect();
          const s = getComputedStyle(el);
          if (r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.opacity !== "0") {
            const tag = el.tagName.toLowerCase();
            if (tag === "svg" || tag === "canvas" || tag === "img" ||
                (s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent") ||
                s.backgroundImage !== "none" ||
                (Number.parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== "none") ||
                (Number.parseFloat(s.borderLeftWidth) > 0 && s.borderLeftStyle !== "none") ||
                (el.childElementCount === 0 && !el.shadowRoot && (el.textContent ?? "").trim().length > 0)) {
              ready = true;
              break;
            }
          }
          if (el.shadowRoot) {
            for (const child of el.shadowRoot.children) stack.push(child);
          }
          for (const child of el.children) stack.push(child);
        }
        if (!ready && stack.length > 0) ready = true;
      }
      if (!ready) return;
      clearTimeout(maxTimer);
      observer.disconnect();
      resolve();
    }, quietMs);
  });
  observer.observe(document.documentElement, observeOpts);
  quietTimer = setTimeout(() => {
    const b = document.body;
    let ready = Boolean(b && (b.innerText ?? "").trim().length > 0);
    if (b) {
      const scanStack: Element[] = Array.from(b.children);
      let newShadowObserved = false;
      let seen = 0;
      while (scanStack.length > 0 && seen < 200) {
        const el = scanStack.pop()!;
        seen++;
        if (el.shadowRoot) {
          if (!observedRoots.has(el.shadowRoot)) {
            observedRoots.add(el.shadowRoot);
            observer.observe(el.shadowRoot, observeOpts);
            newShadowObserved = true;
          }
          for (const child of el.shadowRoot.children) scanStack.push(child);
        }
        for (const child of el.children) scanStack.push(child);
      }
      if (newShadowObserved) {
        quietTimer = setTimeout(() => {
          clearTimeout(maxTimer);
          observer.disconnect();
          resolve();
        }, quietMs);
        return;
      }
    }
    if (!ready && b) {
      for (const el of b.querySelectorAll("svg, canvas, img")) {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        if (r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.opacity !== "0") {
          ready = true;
          break;
        }
      }
    }
    if (!ready && b) {
      const stack: Element[] = Array.from(b.children);
      let n = 0;
      while (stack.length > 0 && n < 200) {
        const el = stack.pop()!;
        n++;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        if (r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.opacity !== "0") {
          const tag = el.tagName.toLowerCase();
          if (tag === "svg" || tag === "canvas" || tag === "img" ||
              (s.backgroundColor !== "rgba(0, 0, 0, 0)" && s.backgroundColor !== "transparent") ||
              s.backgroundImage !== "none" ||
              (Number.parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== "none") ||
              (Number.parseFloat(s.borderLeftWidth) > 0 && s.borderLeftStyle !== "none") ||
              (el.childElementCount === 0 && !el.shadowRoot && (el.textContent ?? "").trim().length > 0)) {
            ready = true;
            break;
          }
        }
        if (el.shadowRoot) {
          for (const child of el.shadowRoot.children) stack.push(child);
        }
        for (const child of el.children) stack.push(child);
      }
      if (!ready && stack.length > 0) ready = true;
    }
    if (!ready) return;
    clearTimeout(maxTimer);
    observer.disconnect();
    resolve();
  }, quietMs);
  maxTimer = setTimeout(() => {
    clearTimeout(quietTimer);
    observer.disconnect();
    resolve();
  }, maxWaitMs);
  return promise;
}

/** Disables transitions and animations for deterministic capture, and checks for blank output. */
export async function prepareThumbnailCapture(): Promise<boolean> {
  if (!document.getElementById("__workshop-thumbnail-css")) {
    const style = document.createElement("style");
    style.id = "__workshop-thumbnail-css";
    style.textContent =
      "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; " +
      "animation-duration: 0s !important; animation-delay: 0s !important; scroll-behavior: auto !important; }";
    (document.head ?? document.documentElement).appendChild(style);
  }
  if (document.fonts?.ready) {
    const { promise: timeout, resolve: onTimeout } = Promise.withResolvers<void>();
    const timer = setTimeout(onTimeout, 500);
    await Promise.race([document.fonts.ready.catch(() => {}), timeout]);
    clearTimeout(timer);
  }
  const { promise: painted, resolve: onPainted } = Promise.withResolvers<void>();
  requestAnimationFrame(() => requestAnimationFrame(() => onPainted()));
  await painted;

  const body = document.body;
  if (!body) return false;
  if ((body.innerText ?? "").trim().length > 0) return true;
  // Prioritize visible media elements before the bounded generic DOM walk so large subtrees never
  // truncate media detection.
  for (const el of body.querySelectorAll("svg, canvas, img")) {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect.width > 1 && rect.height > 1 && style.visibility !== "hidden" && style.opacity !== "0") {
      return true;
    }
  }
  const stack: Element[] = Array.from(body.children);
  let checked = 0;
  while (stack.length > 0 && checked < 200) {
    const el = stack.pop()!;
    checked++;
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect.width > 1 && rect.height > 1 && style.visibility !== "hidden" && style.opacity !== "0") {
      const tag = el.tagName.toLowerCase();
      if (tag === "svg" || tag === "canvas" || tag === "img") return true;
      const hasBg = style.backgroundColor !== "rgba(0, 0, 0, 0)" && style.backgroundColor !== "transparent";
      const hasBgImg = style.backgroundImage !== "none";
      const hasBorder =
        (Number.parseFloat(style.borderTopWidth) > 0 && style.borderTopStyle !== "none") ||
        (Number.parseFloat(style.borderLeftWidth) > 0 && style.borderLeftStyle !== "none");
      if (hasBg || hasBgImg || hasBorder) return true;
      if (el.childElementCount === 0 && !el.shadowRoot && (el.textContent ?? "").trim().length > 0) {
        return true;
      }
    }
    if (el.shadowRoot) {
      for (const child of el.shadowRoot.children) stack.push(child);
    }
    for (const child of el.children) stack.push(child);
  }
  // Treat a truncated walk (over 200 elements) as inconclusive rather than falsely blank.
  return stack.length > 0;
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
