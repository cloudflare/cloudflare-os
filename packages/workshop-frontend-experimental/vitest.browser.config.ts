import { defineConfig } from 'vitest/config'
import type { BrowserCommand } from 'vitest/node'
import { playwright } from '@vitest/browser-playwright'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import tsconfigPaths from 'vite-tsconfig-paths'

/** The frame's runtime, the same for every module, so built once. */
let configuratorRuntime: Promise<unknown> | undefined

/**
 * A gatekeeper's configurator frame, built from a module's source as a gatekeeper's build builds
 * one (`scripts/build-gatekeeper-configurator.ts`), for a test of the Workshop's side of it. The
 * build is `@gadgets/configurator-ui`'s Node code, outside this app, so it is loaded by path once
 * called rather than imported.
 */
const configuratorFrame: BrowserCommand<[source: string]> = async (_context, source) => {
  const [{ buildConfiguratorRuntime }, { transpileConfiguratorModule }, { configuratorHtml }] = await Promise.all(
    ['runtime', 'module', 'html'].map((name) => import(new URL(`../configurator-ui/build/${name}.ts`, import.meta.url).href)),
  )
  const sourceBase = 'app:///gatekeeper/test/configurator'
  configuratorRuntime ??= buildConfiguratorRuntime({ frontendReporting: false, sourceUrl: `${sourceBase}/runtime.js` })
  return configuratorHtml(await configuratorRuntime, transpileConfiguratorModule(source, { fileName: 'test-ui.tsx', sourceBase, frontendReporting: false }))
}

/**
 * Scrolls the menu open in the configurator's frame to its first or last option, or to the end of the
 * status it shows for want of any, once it has it, and says where the menu, that option or status and
 * its field then are, in the frame, how far it scrolled and how tall the frame is: from here, as a
 * page cannot reach into a frame with no origin.
 */
const scrollConfiguratorMenu: BrowserCommand<[to: 'first' | 'last' | 'status']> = ({ iframe }, to) =>
  iframe
    .frameLocator('iframe[title="Resource configurator"]')
    .locator(`[data-side]:has([role="${to === 'status' ? 'status' : 'option'}"])`)
    .first()
    .evaluate((menu, edge) => {
      const scroller = menu.querySelector(edge === 'status' ? '[role="status"]' : '[role="listbox"]')!
      scroller.scrollTop = edge === 'first' ? 0 : scroller.scrollHeight
      const { top, bottom } = menu.getBoundingClientRect()
      const target = edge === 'status' ? scroller : Array.from(scroller.querySelectorAll('[role="option"]')).at(edge === 'first' ? 0 : -1)!
      const option = target.getBoundingClientRect()
      const active = menu.ownerDocument.activeElement
      const field = active!.getBoundingClientRect()
      const highlighted = menu.ownerDocument.getElementById(active?.getAttribute('aria-activedescendant') ?? '')?.textContent?.trim() ?? null
      return {
        top,
        bottom,
        option: { top: option.top, bottom: option.bottom },
        field: { top: field.top, bottom: field.bottom },
        focused: active?.getAttribute('role') === 'combobox',
        highlighted,
        scrolled: scroller.scrollTop,
        frameHeight: menu.ownerDocument.defaultView!.innerHeight,
      }
    }, to)

/**
 * The browser suite, `src/**\/*.browser.test.tsx`: what only a real browser runs -- a sandboxed
 * frame's page and its ports -- in headless Chromium, which `playwright install chromium` fetches. The
 * rest of the tests run under `vite.config.ts`, which leaves these out.
 */
export default defineConfig({
  plugins: [react(), tailwindcss(), tsconfigPaths()],
  test: {
    include: ['src/**/*.browser.test.tsx'],
    // Kept with vitest's other scratch, under node_modules/.vite, out of the source tree and the
    // test task's fingerprint: a failure's screenshot, and the copy of it attached to the report.
    attachmentsDir: 'node_modules/.vite/vitest-browser/attachments',
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: 'chromium' }],
      screenshotDirectory: 'node_modules/.vite/vitest-browser/screenshots',
      commands: { configuratorFrame, scrollConfiguratorMenu },
    },
  },
})
