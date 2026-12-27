import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

/**
 * The previews' browser suite, `__tests__/browser/*.browser.test.ts`: each preview's client code
 * run in a frame in headless Chromium, which `playwright install chromium` fetches, so its drawing
 * can be read. The Node and workerd projects leave these out.
 */
export default defineConfig({
  test: {
    include: ["__tests__/browser/*.browser.test.ts"],
    // Kept with vitest's other scratch, under node_modules/.vite, out of the source tree and the
    // test task's fingerprint: a failure's screenshot, and the copy of it attached to the report.
    attachmentsDir: "node_modules/.vite/vitest-browser/attachments",
    browser: {
      enabled: true,
      // As in workshop-frontend, where these suites ran first: headless Chromium hides scrollbars
      // by default, but a desktop browser with classic scrollbars gives them layout space, which
      // the previews' narrow-pane drawing measures around.
      provider: playwright({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } }),
      headless: true,
      instances: [{ browser: "chromium" }],
      screenshotDirectory: "node_modules/.vite/vitest-browser/screenshots",
    },
  },
});
