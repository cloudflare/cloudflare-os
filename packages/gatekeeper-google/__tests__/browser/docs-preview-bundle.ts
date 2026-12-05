// The Google Doc preview as the kernel's buildUiBundle() hands it to the Workshop, for the tests
// that run it: each relative import rewritten to the key the page's import map resolves.

import type { UiBundle } from '@gadgets/workshop-shared/api'
import CLIENT from '../../src/previews/docs/client.js?raw'
import DRAW from '../../src/previews/docs/draw.js?raw'
import MERGE from '../../src/previews/docs/merge.js?raw'
import PAGES from '../../src/previews/docs/pages.js?raw'
import CHROME from '../../src/previews/shared/chrome.js?raw'
import { keyed as keyedFor } from './preview-bundle'

const keyed = (code: string, imports: string[]) => keyedFor('Google Doc', code, imports)

export const DOCS_PREVIEW_BUNDLE: UiBundle = { modules: [
  { path: 'client.js', code: keyed(CLIENT, ['ui/chrome.js', 'draw.js', 'merge.js', 'pages.js']) },
  { path: 'draw.js', code: keyed(DRAW, ['ui/chrome.js']) },
  { path: 'merge.js', code: keyed(MERGE, ['draw.js']) },
  { path: 'pages.js', code: keyed(PAGES, ['ui/chrome.js', 'draw.js']) },
  { path: 'ui/chrome.js', code: CHROME },
] }
