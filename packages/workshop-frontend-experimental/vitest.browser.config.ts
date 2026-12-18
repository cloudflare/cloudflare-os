import { defineConfig } from 'vitest/config'
import type { BrowserCommand } from 'vitest/node'
import { playwright } from '@vitest/browser-playwright'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import tsconfigPaths from 'vite-tsconfig-paths'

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
  const runtime = await buildConfiguratorRuntime({ frontendReporting: false, sourceUrl: `${sourceBase}/runtime.js` })
  return configuratorHtml(runtime, transpileConfiguratorModule(source, { fileName: 'test-ui.tsx', sourceBase, frontendReporting: false }))
}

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
      commands: { configuratorFrame },
    },
  },
})
