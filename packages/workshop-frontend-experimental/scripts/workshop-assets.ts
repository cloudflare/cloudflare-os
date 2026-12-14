// Puts this app's build beside the old app's, in one directory a backend that serves the Workshop's
// pages itself can serve both from (`build:workshop-assets` in vite.config.ts):
//
//   dist-workshop/            the old app's build (`workshop-frontend/dist`), whole
//   dist-workshop/next.html   this app's page, which the backend sends for the `cfos-ui=next` cookie
//   dist-workshop/next-assets this app's chunks (`build.assetsDir`)
//
// What else this app's build holds at its root is the old app's too (`pdfjs/`, and what the app is
// installed as, `manifest.webmanifest` and `icons/`, all of which must match; `sw.js`) or this
// build's own and not needed (`favicon.svg`, `assets-build-id`, which only the router reads).
// Anything new there fails the build, rather than going missing unnoticed. Source maps are left
// out: they are uploaded apart.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const OLD = '../workshop-frontend/dist'
const NEW = 'dist'
const OUT = 'dist-workshop'
const NEXT_PAGE = 'next.html'
const NEXT_ASSETS = 'next-assets'
// This build's root entries, besides its page and chunks, and why each is left behind.
const LEFT_BEHIND = new Set(['pdfjs', 'manifest.webmanifest', 'icons', 'sw.js', 'favicon.svg', 'assets-build-id'])

const fail = (message: string): never => {
  console.error(`workshop-assets: ${message}`)
  process.exit(1)
}

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((path) => statSync(join(dir, path)).isFile())
    .toSorted()

const notMap = (path: string) => !path.endsWith('.map')

for (const dir of [OLD, NEW]) {
  if (!existsSync(join(dir, 'index.html'))) fail(`${dir} holds no build`)
}

for (const entry of readdirSync(NEW)) {
  if (entry !== 'index.html' && entry !== NEXT_ASSETS && !LEFT_BEHIND.has(entry) && notMap(entry)) {
    fail(`${join(NEW, entry)} is new: carry it into ${OUT} or add it to LEFT_BEHIND`)
  }
}

// The files a build has at `path`, a file or a directory, by where each is under it.
const filesAt = (build: string, path: string): string[] => {
  const at = join(build, path)
  if (!existsSync(at)) return []
  return statSync(at).isFile() ? [''] : filesUnder(at)
}

// Whether the two builds publish the same at `path`, which both pages ask for there: only the old
// app's is served.
const same = (path: string) => {
  const [old, next] = [OLD, NEW].map((build) => filesAt(build, path))
  return old.join('\n') === next.join('\n') &&
    next.every((file) => readFileSync(join(OLD, path, file)).equals(readFileSync(join(NEW, path, file))))
}

// The old app's pdf.js files serve this app's thumbnails and previews too.
if (!same('pdfjs')) fail('the two builds publish different pdf.js files under pdfjs/; align their pdfjs-dist versions')

// Both pages link the manifest and the icons the app is installed with, at the same addresses, as
// the two are one app at one origin: the old app's are the ones served, so this app's copies,
// which its own dev server and build serve, must say the same.
for (const path of ['manifest.webmanifest', 'icons']) {
  if (!same(path)) fail(`the two builds publish different files at ${path}; keep public/${path} the same as workshop-frontend's`)
}

rmSync(OUT, { recursive: true, force: true })
cpSync(OLD, OUT, { recursive: true, filter: notMap })

const carry = (from: string, to: string) => {
  if (existsSync(to)) fail(`${relative(OUT, to)} is already in the old app's build`)
  cpSync(from, to, { recursive: true, filter: notMap })
}
carry(join(NEW, 'index.html'), join(OUT, NEXT_PAGE))
carry(join(NEW, NEXT_ASSETS), join(OUT, NEXT_ASSETS))
