// The Google Slides preview as the kernel's buildUiBundle() hands it to the Workshop, for the
// tests that run it: each relative import rewritten to the key the page's import map resolves.

import type { UiBundle } from '@gadgets/workshop-shared/api'
import CLIENT from '../../src/previews/slides/client.js?raw'
import SLIDE from '../../src/previews/slides/slide.js?raw'
import SHAPES from '../../src/previews/slides/shapes.js?raw'
import CHROME from '../../src/previews/shared/chrome.js?raw'
import { keyed as keyedFor } from './preview-bundle'

const keyed = (code: string, imports: string[]) => keyedFor('Google Slides', code, imports)

export const SLIDES_PREVIEW_BUNDLE: UiBundle = { modules: [
  { path: 'client.js', code: keyed(CLIENT, ['ui/chrome.js', 'slide.js']) },
  { path: 'slide.js', code: keyed(SLIDE, ['ui/chrome.js', 'shapes.js']) },
  { path: 'shapes.js', code: SHAPES },
  { path: 'ui/chrome.js', code: CHROME },
] }
