// The Google Slides preview client, run in a same-origin frame with a scripted session so its
// drawing can be read. The Workshop's sandboxDocument.browser.test.tsx holds the real sandbox to
// taking the fonts the client hands it.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cdp } from 'vitest/browser'
import FONT_URL from 'pdfjs-dist/standard_fonts/LiberationSans-Bold.ttf?url'
import { prepareUiPage } from '@gadgets/workshop-shared/ui-page'
import { previewHost } from './preview-bundle'
import { SLIDES_PREVIEW_BUNDLE } from './slides-preview-bundle'

type Run = { fontFamily: string, fontSize: number, fontWeight: number, color: string, text: string, link?: string, italic?: true }
type Piece = Record<string, unknown> & { id: string, changes?: { id: number, op: string }[] }
type Drawn = { background?: object, behind?: number[], elements: Piece[], speakerNotes: string }
type Info = { id: string, index: number, title: string, skipped: boolean, hasSpeakerNotes: boolean }
type Deck = {
  saved: Info[]
  slides?: Info[]
  /** The size of its pages, 720 by 405 unless given here. */
  pageSize?: { width: number, height: number }
  changes?: object[]
  drawings: Record<string, { drawing: Drawn | null, saved?: Drawn | null, outlinesPending?: true }>
  /** What masters and layouts put behind slides, which a drawing names by index in `behind`. */
  shared?: Piece[][]
  /** Its masters, as saved and with the changes alike: each with its theme's colors. */
  masters?: { id: string, themeColors: Record<string, string> }[]
  fonts?: string[]
  /** The bytes of any font asked for, when one is served. */
  font?: Promise<ArrayBuffer>
  broken?: boolean
  /** Why a read of the drawings of `ids` fails, when it does. */
  failDrawings?: (ids: string[]) => string | undefined
  /** Whether a read of a picture fails. */
  noPictures?: boolean
  /** How many bytes each picture read is, a pixel's unless given here. */
  pictureBytes?: number
  /** Held back until it resolves: every read of a picture. */
  pictureHold?: Promise<void>
  /** Held back until it resolves: what the next read of drawings answers, as it was when asked. */
  hold?: Promise<void>
  /** What the next read of the pending changes waits for before it answers. */
  late?: () => Promise<void>
  /** How much each slide's drawing weighs, 1 unless given here: a read of more than 3 is refused. */
  weights?: Record<string, number>
}

// The smallest PNG there is: one transparent pixel.
const PIXEL = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='), c => c.charCodeAt(0))

const run = (text: string, more: Partial<Run> = {}): Run =>
  ({ fontFamily: 'Arial', fontSize: 18, fontWeight: 400, color: '#000000', text, ...more })
const box = (id: string, x: number, y: number, words?: string, more: object = {}): Piece => ({
  id, bounds: { x, y, width: 200, height: 50 }, kind: 'shape', shapeType: 'TEXT_BOX',
  ...(words === undefined ? {} : { text: [{ runs: [run(words)] }] }), ...more,
})
const slide = (elements: Piece[], speakerNotes = ''): Drawn => ({ background: { color: '#ffffff' }, elements, speakerNotes })
const listed = (...titles: string[]): Info[] =>
  titles.map((title, index) => ({ id: `s${index + 1}`, index, title, skipped: false, hasSpeakerNotes: false }))
const edit = (id: number, slideId: string, ...elementIds: string[]) => ({
  id, type: 'updateSlides', slideIds: [slideId], changes: elementIds.map(elementId => ({ op: 'editText', slideId, elementId })),
})
/** A slide whose title change 1 edits, as `edit(1, id, `${id}-title`)` queues it. */
const retitled = (id: string) => ({
  drawing: slide([box(`${id}-title`, 20, 20, 'Edited', { changes: [{ id: 1, op: 'editText' }] })]), saved: slide([box(`${id}-title`, 20, 20, id)]),
})

let frame: HTMLIFrameElement | undefined

afterEach(() => frame?.remove())

/** Draws `deck` and resolves once every slide it is to draw is drawn. `at` is the spot its host sends it to. */
async function draw(deck: Deck, width = 1100, height = 700, at?: string) {
  const { host, said, go } = previewHost(at)
  const calls: [string, ...unknown[]][] = []
  let loads = 0
  const called = (name: string) => calls.filter(([method]) => method === name).map(([, ...args]) => args)
  const outline = (slides: Info[]) => ({ id: 'deck', title: 'Deck', pageSize: deck.pageSize ?? { width: 720, height: 405 }, masters: deck.masters ?? [], slides, layouts: [] })
  const gadget = {
    getPendingChanges: async () => {
      loads++
      const { late } = deck
      deck.late = undefined
      await late?.()
      if (deck.broken) throw new Error('The presentation is gone')
      return { changes: deck.changes ?? [], savedPresentation: outline(deck.saved), presentation: outline(deck.slides ?? deck.saved) }
    },
    readSlideDrawings: async (ids: string[]) => {
      calls.push(['readSlideDrawings', ids])
      // As the session refuses them.
      if (ids.length > 10) throw new Error('Request between 1 and 10 slides at a time.')
      if (deck.weights && ids.reduce((sum, id) => sum + (deck.weights![id] ?? 1), 0) > 3) {
        throw new Error(`These ${ids.length} slides are too large to read at once. Request fewer.`)
      }
      const failure = deck.failDrawings?.(ids)
      if (failure) throw new Error(failure)
      const slides = ids.map(slideId => ({ slideId, ...deck.drawings[slideId] ?? { drawing: slide([box(`${slideId}-title`, 20, 20, slideId)]) } }))
      const read = { slides, shared: deck.shared ?? [] }
      await deck.hold
      return read
    },
    readPicture: async (pictureId: string, slideId: string) => {
      calls.push(['readPicture', pictureId, slideId])
      if (deck.noPictures) throw new Error('Google did not return this picture.')
      await deck.pictureHold
      const bytes = deck.pictureBytes ? new Uint8Array(deck.pictureBytes) : PIXEL
      if (deck.pictureBytes) bytes.set(PIXEL)
      return { mimeType: 'image/png', content: new Blob([bytes]).stream() }
    },
    listFonts: async () => {
      calls.push(['listFonts'])
      return (deck.fonts ?? []).map(family => ({ family, weights: [400], italic: false }))
    },
    readFont: async (family: string, weight: number, italic: boolean) => {
      calls.push(['readFont', family, weight, italic])
      // No font is served unless the deck has one: the slides are drawn in what the browser has.
      if (!deck.font) throw new Error(`Google Fonts does not serve "${family}"`)
      return new Blob([await deck.font]).stream()
    },
    getSlideThumbnail: async (slideId: string, size: string) => {
      calls.push(['getSlideThumbnail', slideId, size])
      return { mimeType: 'image/png', width: 1600, height: 900, content: PIXEL.buffer }
    },
  }
  Object.assign(window, { slidesPreviewGadget: gadget, slidesPreviewHost: host })
  frame = document.body.appendChild(document.createElement('iframe'))
  frame.style.cssText = `width:${width}px;height:${height}px`
  // Started as the gadget UI frame starts it: main(gadget, host) on the module's default export.
  const { entryUrl, importMap } = prepareUiPage(SLIDES_PREVIEW_BUNDLE, '')
  frame.srcdoc = `<body><script type="importmap">${importMap}</script><script type="module">
    import client from ${JSON.stringify(entryUrl)}
    client.main(parent.slidesPreviewGadget, parent.slidesPreviewHost)
  </script>`
  const doc = () => frame!.contentDocument!
  const all = (selector: string) => [...doc().querySelectorAll<HTMLElement>(selector)]
  // Within a screen of the view, where the client reads and draws its slides.
  const near = (node: HTMLElement) => {
    const { top, bottom } = node.getBoundingClientRect()
    return bottom > -frame!.clientHeight && top < 2 * frame!.clientHeight
  }
  const settled = () => !!doc()?.getElementById('error') || !!doc()?.getElementById('page') && !doc().getElementById('page')!.hasAttribute('aria-busy') &&
    all('.card:not(.listed) .sheet.wait').filter(near).length === 0 && doc().querySelector('[role=status]')!.textContent === ''
  await expect.poll(settled, { timeout: 10_000 }).toBe(true)
  /** Asks for a refresh of `next`, and resolves once it is being read. */
  const ask = async (next: Partial<Deck>) => {
    Object.assign(deck, next)
    const before = loads
    frame!.contentWindow!.postMessage({ type: 'refresh' }, '*')
    await expect.poll(() => loads).toBeGreaterThan(before)
  }
  return {
    doc: doc(), all, called, said, go,
    card: (id: string) => doc().querySelector<HTMLElement>(`.card[data-slide="${id}"]`)!,
    film: (id: string) => doc().querySelector<HTMLElement>(`.film[data-slide="${id}"]`)!,
    text: (selector: string) => all(selector).map(node => node.textContent),
    /** Resolves once every <img> naming the picture `id` shows it. */
    async pictured(id: string) {
      await expect.poll(() => all(`img[data-picture="${id}"]`).every(image => image.getAttribute('src')?.startsWith('data:image/png'))).toBe(true)
    },
    /** The names under a slide of what changes on it, as far as the view it is on shows them. */
    named: (id: string) => all(`.card[data-slide="${id}"] .change:not(.off)`)
      .map(chip => `${chip.lastChild!.textContent}${chip.classList.contains('gone') ? ' (gone)' : ''}`),
    ask,
    async refresh(next: Partial<Deck>) {
      await ask(next)
      await expect.poll(settled, { timeout: 10_000 }).toBe(true)
    },
  }
}

it('draws each slide from its drawing: text as text, shapes as paths, and pictures read through the session', async () => {
  const { card, film, all, called, pictured } = await draw({
    saved: listed('Welcome', 'Agenda'),
    drawings: {
      s1: { drawing: slide([
        box('title', 40, 30, '<img src=x onerror=alert(1)> & co', { rotation: 10 }),
        { id: 'blob', bounds: { x: 300, y: 100, width: 120, height: 80 }, kind: 'shape', shapeType: 'ELLIPSE', fill: { color: '#3fcbb1' }, outline: { color: '#000000', weight: 2 } },
        { id: 'photo', bounds: { x: 500, y: 200, width: 100, height: 100 }, kind: 'picture', of: 'image', pictureId: 'photo', crop: { left: .25, top: 0, right: .25, bottom: 0 } },
        { id: 'rule', bounds: { x: 0, y: 0, width: 100, height: 0 }, kind: 'line', start: { x: 20, y: 380 }, end: { x: 220, y: 380 }, stroke: { color: '#e25447', weight: 3 }, endArrow: 'FILL_ARROW' },
      ]) },
    },
  })

  const stage = card('s1').querySelector('.sheet > .stage')!
  const title = stage.querySelector<HTMLElement>('[data-id="title"]')!
  expect(title.textContent).toBe('<img src=x onerror=alert(1)> & co')
  expect(title.querySelector('img')).toBeNull()
  expect(title.style.transform).toBe('rotate(10deg)')
  expect(title.querySelector('span')!.style.fontSize).toBe('18px')
  expect(stage.querySelector('[data-id="blob"] path')!.getAttribute('fill')).toBe('#3fcbb1')
  expect(stage.querySelector('svg[data-id="rule"] path[stroke="#e25447"]')).not.toBeNull()

  // The picture is asked for once, for the slide and the filmstrip alike, and cropped by its box.
  await pictured('photo')
  expect(called('readPicture')).toEqual([['photo', 's1']])
  expect(stage.querySelector<HTMLElement>('img[data-picture="photo"]')!.style.width).toBe('200%')

  // The stage is the slide's own size, scaled to the sheet it lies on.
  const sheet = card('s1').querySelector<HTMLElement>('.sheet')!
  await expect.poll(() => sheet.style.getPropertyValue('--k') === String(sheet.clientWidth / 720)).toBe(true)
  expect(film('s1').querySelector('.mini .stage [data-id="title"]')).not.toBeNull()
  expect(all('.film').map(node => node.querySelector('i')!.textContent)).toEqual(['1', '2'])
  expect(called('readSlideDrawings')).toEqual([[['s1', 's2']]])
})

it('draws the place of a background picture there are no bytes of, and turns a cropped picture about what is kept of it', async () => {
  const { card } = await draw({
    saved: listed('Cover'),
    drawings: { s1: { drawing: { ...slide([
      { id: 'photo', bounds: { x: 500, y: 200, width: 100, height: 100 }, kind: 'picture', of: 'image', pictureId: 'photo', crop: { left: .5, top: 0, right: 0, bottom: 0, angle: 30 } },
      { id: 'glass', bounds: { x: 100, y: 200, width: 100, height: 100 }, kind: 'picture', of: 'image', pictureId: 'glass', crop: { left: .5, top: 0, right: .25, bottom: 0, mirrored: true } },
    ]), background: {} } } },
  })
  const stage = card('s1').querySelector<HTMLElement>('.sheet > .stage')!
  const place = stage.querySelector<HTMLElement>(':scope > .pic.none')!
  expect([place.title, place.offsetWidth, place.offsetHeight]).toEqual(['Picture', 720, 405])
  expect(stage.querySelector<HTMLElement>('img[data-picture="photo"]')!.style.transformOrigin).toBe('75% 50%')
  // One cut by edges that cross is mirrored there too.
  const { transform, transformOrigin } = stage.querySelector<HTMLElement>('img[data-picture="glass"]')!.style
  expect([transform, transformOrigin]).toEqual(['scale(-1, 1)', '62.5% 50%'])
})

it('draws an image Google serves no picture of as no more than its outline, and the place of any other picture there is none of', async () => {
  const picture = (id: string, x: number, y: number, more: object = {}): Piece =>
    ({ id, bounds: { x, y, width: 100, height: 80 }, kind: 'picture', of: 'image', ...more })
  const outline = { color: '#e25447', weight: 2 }
  // On the slide as saved and as it will be alike.
  const others = [picture('film', 20, 200, { of: 'video', flipped: true }), picture('graph', 140, 200, { of: 'chart' }),
    picture('broken', 260, 200, { pictureId: 'broken' }), picture('upturned', 380, 200, { outline: { ...outline, dash: 'DASH' }, flipped: true })]
  const { card, called, named, all } = await draw({
    saved: listed('Pictures'),
    changes: [edit(1, 's1', 'described', 'replaced', 'inserted')],
    noPictures: true,
    drawings: { s1: {
      saved: slide([picture('plain', 20, 20, { outline }), picture('described', 140, 20), picture('replaced', 260, 20), ...others]),
      drawing: slide([
        picture('plain', 20, 20, { outline }),
        picture('described', 140, 20, { changes: [{ id: 1, op: 'setAltText' }] }),
        picture('replaced', 260, 20, { changes: [{ id: 1, op: 'replaceImage' }] }),
        picture('inserted', 380, 20, { changes: [{ id: 1, op: 'insertImage' }] }),
        ...others,
      ]),
    } },
  })
  const at = (id: string) => card('s1').querySelector<HTMLElement>(`.sheet > .stage:last-child [data-id="${id}"]`)!
  const placed = (id: string) => at(id).matches('.none') ? at(id).title : undefined

  // Its outline is drawn as any picture's is, over the place of none.
  expect([placed('plain'), at('plain').title, at('plain').querySelector('img')]).toEqual([undefined, '', null])
  expect([...at('plain').querySelectorAll('svg > rect')].map(frame => frame.getAttribute('stroke'))).toEqual(['#e25447'])
  // So is one a change touches without putting a picture in, which is still ringed and named.
  expect([placed('described'), at('described').querySelector('svg, img')]).toEqual([undefined, null])
  expect([placed('replaced'), placed('inserted'), placed('film'), placed('graph')]).toEqual(['Picture', 'Picture', 'Video', 'Chart'])
  // One turned over is turned over with its outline, and the place of one is not, as its sign would be.
  expect([placed('upturned'), at('upturned').style.transform, at('film').style.transform]).toEqual([undefined, 'scaleY(-1)', ''])
  expect(named('s1')).toEqual(['Description', 'Image replaced', 'Image added'])
  // A picture that could not be read is the place of one, and only that one is asked for.
  await expect.poll(() => at('broken').matches('.none')).toBe(true)
  expect(called('readPicture')).toEqual([['broken', 's1']])

  // As saved too, where the picture a change puts in is not.
  all('.card[data-slide="s1"] .views button')[1].click()
  await expect.poll(() => at('inserted')).toBeNull()
  expect([placed('plain'), placed('described'), placed('replaced')]).toEqual([undefined, undefined, undefined])
  expect(named('s1')).toEqual(['Description', 'Image replaced'])
})

it('sets the text of an ellipse in the box inscribed in it, with the gap inside that, as Google Slides does', async () => {
  const shape = (id: string, x: number, y: number, shapeType: string, width: number, height: number, more: object = {}): Piece =>
    ({ ...box(id, x, y, 'Words that wrap sooner', more), shapeType, bounds: { x, y, width, height } })
  const { card } = await draw({ saved: listed('Shapes'), drawings: { s1: { drawing: slide([
    shape('circle', 20, 20, 'ELLIPSE', 120, 120),
    shape('oval', 160, 20, 'ELLIPSE', 240, 120, { contentAlignment: 'bottom' }),
    shape('rectangle', 420, 20, 'RECTANGLE', 240, 120, { contentAlignment: 'bottom' }),
    shape('text', 160, 160, 'TEXT_BOX', 240, 120),
    shape('turned', 420, 160, 'ELLIPSE', 240, 120, { flipped: true, contentAlignment: 'middle' }),
    shape('tiny', 20, 300, 'ELLIPSE', 10, 10, { flipped: true }),
    shape('padded', 160, 300, 'ELLIPSE', 240, 100, { insets: { top: 2, right: 20, bottom: 4, left: 10 } }),
  ]) } } })
  const stage = card('s1').querySelector<HTMLElement>('.sheet > .stage')!
  const k = () => stage.getBoundingClientRect().width / 720
  const words = (id: string) => stage.querySelector<HTMLElement>(`[data-id="${id}"] > .words`)!
  // Where `node` lies in the shape `id`, in points: its left and top, and its right and bottom.
  const within = (id: string, node = words(id)) => {
    const shape = stage.querySelector(`[data-id="${id}"]`)!.getBoundingClientRect()
    const { left, top, right, bottom } = node.getBoundingClientRect()
    return [left - shape.left, top - shape.top, right - shape.left, bottom - shape.top].map(at => at / k())
  }
  const near = (found: number[], expected: number[]) => found.forEach((at, n) => expect(at).toBeCloseTo(expected[n], 0))
  const inset = (1 - Math.SQRT1_2) / 2
  const inscribed = (width: number, height: number) => [inset * width, inset * height, (1 - inset) * width, (1 - inset) * height]

  near(within('circle'), inscribed(120, 120))
  near(within('oval'), inscribed(240, 120))
  expect(getComputedStyle(words('oval')).padding).toBe('7.2px')
  // Its lines are narrower than those of a box of its size, and are set at its foot all the same.
  const [oval, rectangle] = ['oval', 'rectangle'].map(id => words(id).querySelector('p')!)
  expect(oval.offsetHeight).toBeGreaterThan(rectangle.offsetHeight)
  near([within('oval', oval)[3]], [inscribed(240, 120)[3] - 7.2])
  near(within('rectangle'), [0, 0, 240, 120])
  near([within('rectangle', rectangle)[3]], [120 - 7.2])
  near(within('text'), [0, 0, 240, 120])
  // Turned about the middle of the ellipse, which a box too small for its gap is not.
  near(within('turned'), inscribed(240, 120))
  expect(words('turned').classList.contains('middle')).toBe(true)
  const middle = within('turned', words('turned').querySelector('p')!)
  near([(middle[1] + middle[3]) / 2], [60])
  const [, , right, bottom] = within('tiny')
  near([right, bottom], [10 - inset * 10, 10 - inset * 10])
  // Its text spills out of it, as from any shape too small for it.
  const spilt = words('tiny').querySelector('p')!
  expect(within('tiny', spilt).every(Number.isFinite)).toBe(true)
  expect(spilt.offsetHeight).toBeGreaterThan(10)
  // The gap Google's export of the deck gives the shape is inside the box inscribed in it too.
  near(within('padded'), inscribed(240, 100))
  expect(getComputedStyle(words('padded')).padding).toBe('2px 20px 4px 10px')
  const [left, top] = within('padded', words('padded').querySelector('p')!)
  near([left, top], [inset * 240 + 10 - .5, inset * 100 + 2])
})

it('rings what a pending change touches, names it under the slide, and shows the slide as saved on request', async () => {
  const saved = slide([box('title', 40, 30, 'Old title'), box('body', 40, 120, 'Body'), box('gone', 40, 300, 'Going')], 'Say hello to everyone')
  const { card, film, all, text, doc, named } = await draw({
    saved: listed('Old title', 'Agenda'),
    slides: [{ ...listed('New title')[0] }, listed('', 'Agenda')[1]],
    changes: [edit(4, 's1', 'title', 'body'), { id: 5, stale: true, type: 'deleteSlide', slideIds: ['s9'], slideId: 's9' }],
    drawings: {
      s1: { saved, drawing: slide([
        box('title', 40, 30, 'New title', { changes: [{ id: 4, op: 'editText' }] }),
        { ...box('body', 300, 120, 'Body', { changes: [{ id: 4, op: 'setBounds' }] }) },
        box('fresh', 400, 300, 'Brand new', { changes: [{ id: 4, op: 'createShape' }] }),
      ], 'Say goodbye to everyone') },
    },
  })

  // Named from the top of the slide down.
  expect(named('s1')).toEqual(['Text edited', 'Moved', 'Deleted (gone)', 'Added'])
  // A ring carries only the number its name has, so no name lies over the slide.
  expect(text('.card[data-slide="s1"] .marks .spot')).toEqual(['1', '2', '3', '4'])
  expect(text('.card[data-slide="s1"] .change > i')).toEqual(['1', '2', '3', '4'])
  // Each in its change's color: purple for an edit, red for what is deleted, green for what is added.
  for (const mark of ['.marks .spot', '.change']) {
    expect(all(`.card[data-slide="s1"] ${mark}`).map(node => ['edit', 'gone'].find(kind => node.classList.contains(kind)) ?? 'added'))
      .toEqual(['edit', 'edit', 'gone', 'added'])
  }
  const marks = card('s1').querySelector('.marks')!.getBoundingClientRect()
  expect(all('.card[data-slide="s1"] .change').every(chip => chip.getBoundingClientRect().top >= marks.bottom)).toBe(true)
  expect(card('s1').querySelector('.sheet [data-id="title"]')!.textContent).toBe('New title')
  expect(text('.card[data-slide="s1"] .tag')).toEqual(['2 changes'])
  expect(film('s1').classList.contains('changed')).toBe(true)
  expect(film('s2').classList.contains('changed')).toBe(false)

  // The notes are compared as text, word by word.
  const notes = card('s1').querySelector('.notes')!
  expect([...notes.querySelectorAll('del')].map(node => node.textContent)).toEqual(['hello'])
  expect([...notes.querySelectorAll('ins')].map(node => node.textContent)).toEqual(['goodbye'])

  expect(doc.getElementById('stale')!.title).toBe('1 change no longer fits this presentation and is not shown.')
  // The reason is in what it shows, for whoever cannot point at it.
  expect(doc.getElementById('stale')!.textContent).toBe('1 change no longer applies')
  // Each changed element is a stop, and so are the notes.
  expect(doc.getElementById('nav')!.getAttribute('aria-label')).toBe('5 changed places')
  doc.querySelector<HTMLElement>('#nav button[aria-label="Next change"]')!.click()
  expect(doc.querySelector('.change.here')!.lastChild!.textContent).toBe('Text edited')
  expect(doc.querySelector('.spot.here')!.textContent).toBe('1')
  // A name lights its ring while it has the pointer or the focus.
  const [chip] = all('.card[data-slide="s1"] .change')
  chip.focus()
  expect(card('s1').querySelector('.spot')!.classList.contains('lit')).toBe(true)
  chip.blur()
  expect(card('s1').querySelector('.spot')!.classList.contains('lit')).toBe(false)

  const [after, before] = all('.card[data-slide="s1"] .views button')
  expect([after.getAttribute('aria-pressed'), before.getAttribute('aria-pressed')]).toEqual(['true', 'false'])
  before.focus()
  before.click()
  await expect.poll(() => card('s1').querySelector('.sheet > .stage:last-child [data-id="title"]')!.textContent).toBe('Old title')
  // The buttons are the ones that were there, so the one pressed keeps the keyboard's focus.
  expect(all('.card[data-slide="s1"] .views button')).toEqual([after, before])
  expect(doc.activeElement).toBe(before)
  expect([after.getAttribute('aria-pressed'), before.getAttribute('aria-pressed')]).toEqual(['false', 'true'])
  // What is added is not on the saved slide; the rest is ringed where it is saved.
  expect(named('s1')).toEqual(['Text edited', 'Moved', 'Deleted (gone)'])
  expect(card('s2').querySelector('.views')).toBeNull()
})

it('rings nothing for what a change moves off the slide, and says so under the slide it was on', async () => {
  const { card, all } = await draw({
    saved: listed('One', 'Two'),
    changes: [edit(4, 's1', 'body')],
    drawings: { s1: {
      saved: slide([box('body', 40, 120, 'Body')]),
      drawing: slide([box('body', 40, 560, 'Body', { changes: [{ id: 4, op: 'setBounds' }] })]),
    } },
  })
  const [chip] = all('.card[data-slide="s1"] .change')
  const [spot] = all('.card[data-slide="s1"] .spot')
  expect([chip.title, chip.classList.contains('off'), getComputedStyle(spot).visibility]).toEqual(['Off the slide', true, 'hidden'])
  // Where the navigator stops for it is on its own slide, not the next one down.
  expect(spot.getBoundingClientRect().top).toBeLessThan(card('s1').querySelector('.marks')!.getBoundingClientRect().bottom)

  // As saved it is on the slide, and ringed there.
  all('.card[data-slide="s1"] .views button')[1].click()
  await expect.poll(() => [chip.title, getComputedStyle(spot).visibility]).toEqual(['', 'visible'])
})

it('rings the text a change leaves spilling out of a box too small for it, and a drawn box with it', async () => {
  // A year set on its side in a box shorter than its letters, as a timeline has them.
  const year = (id: string, x: number, words: string, more: object = {}): Piece => ({
    ...box(id, x, 180, undefined, more), bounds: { x, y: 180, width: 165, height: 48 }, rotation: 270,
    text: [{ runs: [run(words, { fontSize: 60, fontWeight: 700 })], alignment: 'center' }],
  })
  const changes = [{ id: 1, op: 'editText' }]
  const { card } = await draw({
    saved: listed('Timeline'),
    changes: [edit(1, 's1', 'bare', 'filled')],
    drawings: { s1: {
      saved: slide([year('bare', 100, '2017'), year('filled', 400, '2017', { fill: { color: '#eeeeee' } })]),
      drawing: slide([year('bare', 100, '2026', { changes }), year('filled', 400, '2026', { changes, fill: { color: '#eeeeee' } })]),
    } },
  })

  const rect = (node: Element) => node.getBoundingClientRect()
  const holds = (ring: DOMRect, inner: DOMRect) =>
    ring.left <= inner.left && ring.top <= inner.top && ring.right >= inner.right && ring.bottom >= inner.bottom
  const drawn = (id: string) => card('s1').querySelector(`.sheet [data-id="${id}"]`)!
  // Once the slide is scaled to its sheet.
  await vi.waitFor(() => {
    const [bare, filled] = [...card('s1').querySelectorAll('.marks .spot')].map(rect)
    const text = rect(drawn('bare').querySelector('.words p > *')!)
    // The letters reach past the box, and the ring goes with them: no wider than they are, where the box shows nothing.
    expect(holds(rect(drawn('bare')), text)).toBe(false)
    expect(holds(bare, text)).toBe(true)
    expect(bare.width).toBeLessThan(text.width + 12)
    expect(holds(filled, rect(drawn('filled')))).toBe(true)
    expect(holds(filled, rect(drawn('filled').querySelector('.words p > *')!))).toBe(true)
    expect(filled.width).toBeGreaterThan(bare.width)
  })
})

it('rings a table whole for a change to the text of one of its cells', async () => {
  const cell = (words: string) => ({ text: [{ runs: [run(words)] }] })
  const table = (last: string, more: object = {}): Piece => ({
    id: 'table', bounds: { x: 20, y: 100, width: 400, height: 20 }, kind: 'table', columnWidths: [200, 200], rowHeights: [10, 10],
    cells: [[cell('Heading'), cell('B')], [cell('C'), cell(last)]], horizontalBorders: [], verticalBorders: [], ...more,
  })
  const { card } = await draw({
    saved: listed('Table'),
    changes: [edit(1, 's1', 'table')],
    drawings: { s1: { saved: slide([table('D')]), drawing: slide([table('Changed', { changes: [{ id: 1, op: 'editText' }] })]) } },
  })

  // Once the slide is scaled to its sheet.
  await vi.waitFor(() => {
    const ring = card('s1').querySelector('.marks .spot')!.getBoundingClientRect()
    const drawn = card('s1').querySelector('.sheet [data-id="table"]')!.getBoundingClientRect()
    // Its rows have grown past the box Slides gives for it, and the ring with them, to the last cell.
    expect(drawn.height).toBeGreaterThan(40)
    expect([ring.left - drawn.left, ring.top - drawn.top].every(gap => gap < 1)).toBe(true)
    expect([drawn.right - ring.right, drawn.bottom - ring.bottom].every(gap => gap < 1)).toBe(true)
  })
})

it('rings the whole slide for a change to its background, among the elements changed on it', async () => {
  const { doc, card, named } = await draw({
    saved: listed('Cover'),
    changes: [edit(1, 's1', 's1-title'), { id: 2, type: 'updateSlides', slideIds: ['s1'], changes: [{ op: 'setBackground', slideId: 's1' }] }],
    drawings: { s1: { drawing: { ...retitled('s1').drawing, background: { color: '#20124d' } }, saved: retitled('s1').saved } },
  })

  // The background is the slide's first place to stop at, ringed around the slide.
  expect(named('s1')).toEqual(['Background', 'Text edited'])
  expect(doc.getElementById('nav')!.getAttribute('aria-label')).toBe('2 changed places')
  const [ring, sheet] = ['.spot', '.sheet'].map(found => card('s1').querySelector(found)!.getBoundingClientRect())
  await expect.poll(() => card('s1').querySelector('.spot')!.getBoundingClientRect().width).toBeGreaterThan(sheet.width)
  expect([ring.left < sheet.left, ring.top < sheet.top]).toEqual([true, true])
})

it('keeps a deleted slide where it was when the slide before it is moved away', async () => {
  const [a, b, c] = listed('Alpha', 'Bravo', 'Charlie')
  const { all } = await draw({
    saved: [a, b, c],
    slides: [c, a].map((info, index) => ({ ...info, index })),
    changes: [
      { id: 1, type: 'moveSlides', slideIds: ['s1'], after: 's3' },
      { id: 2, type: 'deleteSlide', slideIds: ['s2'], slideId: 's2' },
    ],
    drawings: { s2: { drawing: null, saved: slide([box('b', 20, 20, 'Bravo')]) } },
  })

  expect(all('.card').map(node => node.dataset.slide)).toEqual(['s2', 's3', 's1'])
})

it('lists slides that are added, deleted, moved and skipped where they belong, each marked as what it is', async () => {
  const [a, b, c, d] = listed('Alpha', 'Bravo', 'Charlie', 'Delta')
  const added = { ...a, id: 'new', title: 'Added' }
  const { text, card, film, all, doc } = await draw({
    saved: [a, b, c, d],
    // Bravo is deleted, Delta moves ahead of Charlie, Charlie is skipped, and a slide is added last.
    slides: [a, d, { ...c, skipped: true }, added].map((info, index) => ({ ...info, index })),
    changes: [
      { id: 1, type: 'deleteSlide', slideIds: ['s2'], slideId: 's2' },
      { id: 2, type: 'moveSlides', slideIds: ['s4'], after: 's1' },
      { id: 3, type: 'setSlidesSkipped', slideIds: ['s3'], skipped: true },
      { id: 4, type: 'createSlide', slideIds: ['new'], layoutId: 'l', newSlideId: 'new' },
    ],
    drawings: {
      s2: { drawing: null, saved: slide([box('b', 20, 20, 'Bravo')], 'Said of Bravo. '.repeat(80)) },
      new: { drawing: slide([box('n', 20, 20, 'Added')]), saved: null },
    },
  })

  expect(all('.card').map(node => node.dataset.slide)).toEqual(['s1', 's2', 's4', 's3', 'new'])
  expect(text('.card .no')).toEqual(['1', '–', '2', '3', '4'])
  expect(all('.card').map(node => [...node.querySelectorAll('header .tag')].map(tag => tag.textContent)))
    .toEqual([[], ['Deleted'], ['Moved from 4'], ['Skipped'], ['New']])
  expect(all('.film').map(node => [...node.querySelectorAll('.tag')].map(tag => tag.textContent)))
    .toEqual([[], ['Deleted'], ['Moved'], ['Skipped'], ['New']])
  expect(card('s2').classList.contains('gone')).toBe(true)
  expect(card('s2').querySelector('.sheet [data-id="b"]')!.textContent).toBe('Bravo')
  // Notes that go with their slide are read whole, where notes nothing changes are cut short.
  const notes = card('s2').querySelector('.notes > div')!
  expect(notes.scrollHeight).toBeGreaterThan(100)
  expect(notes.scrollHeight).toBe(notes.clientHeight)
  expect(card('new').classList.contains('added')).toBe(true)
  expect(film('new').classList.contains('added')).toBe(true)
  // A slide changed as a whole is a stop of its own.
  expect(doc.getElementById('nav')!.getAttribute('aria-label')).toBe('4 changed places')

  // Each thumbnail is ringed in the color of what is to happen to it, and the one being read in
  // blue, with the only glow there is. The outline has no dots.
  doc.scrollingElement!.scrollTo({ top: 0, behavior: 'instant' })
  await expect.poll(() => film('s1').getAttribute('aria-current')).toBe('true')
  const ink = (name: string) => {
    const probe = doc.body.appendChild(doc.createElement('i'))
    probe.style.color = `var(${name})`
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  }
  const ring = (name: string) => `${ink(name)} 0px 0px 0px 2px`
  const rings = () => all('.film').map(node => getComputedStyle(node.querySelector('.mini')!).boxShadow)
  // Once each has eased into its ring.
  await expect.poll(() => rings().slice(1)).toEqual([ring('--gone-ink'), ring('--edit-ink'), ring('--edit-ink'), ring('--mark-ink')])
  await expect.poll(() => rings()[0]).toMatch(/ 0px 0px 0px 2px, .+ 0px 0px 0px 5px$/)
  expect(rings()[0].startsWith(`${ring('--link')}, `)).toBe(true)
  expect(all('#outline [data-touched]')).toEqual([])
})

it('offers the presentation itself in Google Slides, in a tab of its own', async () => {
  const { doc } = await draw({ saved: listed('One'), drawings: {} })
  const original = doc.getElementById('original')!

  expect(original.hidden).toBe(false)
  expect(['href', 'target', 'rel', 'title', 'aria-label'].map(name => original.getAttribute(name))).toEqual([
    'https://docs.google.com/presentation/d/deck/edit', '_blank', 'noopener noreferrer', 'Open in Google Slides', 'Open in Google Slides',
  ])
})

it('steps from slide to slide with a navigator at the foot of the frame, counting the slides there will be', async () => {
  const deck: Deck = { saved: listed('One', 'Two', 'Three', 'Four'), drawings: {} }
  const { doc, film, refresh } = await draw(deck)
  const pager = doc.getElementById('pager')!
  const [previous, next] = [...pager.querySelectorAll('button')]
  const reading = () => pager.getAttribute('aria-label')

  // What the pill shows, and what it is called, as a document's page navigator has them.
  expect(pager.hidden).toBe(false)
  expect(pager.textContent).toBe('Slide1 / 4')
  expect(reading()).toBe('Slide 1 of 4')
  expect([previous.disabled, next.disabled]).toEqual([true, false])
  expect(doc.body.classList.contains('waiting')).toBe(false)

  // Two steps go two slides on, though the first is still under way.
  next.click()
  next.click()
  await expect.poll(reading).toBe('Slide 3 of 4')
  // The filmstrip marks the slide the navigator is on, and names it by its number and title,
  // not by the words drawn in its miniature.
  expect(film('s3').getAttribute('aria-current')).toBe('true')
  expect(film('s3').getAttribute('aria-label')).toBe('3 Three')
  previous.click()
  await expect.poll(reading).toBe('Slide 2 of 4')

  // A slide to be deleted is stepped to where the filmstrip lists it, and is not counted.
  await refresh({
    slides: [deck.saved[0], ...deck.saved.slice(2)].map((info, index) => ({ ...info, index })),
    changes: [{ id: 1, type: 'deleteSlide', slideIds: ['s2'], slideId: 's2' }],
    drawings: { s2: { drawing: null, saved: slide([box('b', 20, 20, 'Two')]) } },
  })
  await expect.poll(reading).toBe('Deleted slide, after slide 1 of 3')
  expect(pager.querySelector('.count')!.textContent).toBe('– / 3')
  // It stands clear of the Workshop's card for the change, where that lies across the foot.
  expect(doc.body.classList.contains('waiting')).toBe(true)
  next.click()
  await expect.poll(reading).toBe('Slide 2 of 3')
})

it('steps to the last slide in a pane tall enough to show several', async () => {
  const { doc } = await draw({ saved: listed('One', 'Two', 'Three', 'Four'), drawings: {} }, 490, 900)
  const pager = doc.getElementById('pager')!
  const next = pager.querySelectorAll('button')[1]
  const reading = () => pager.getAttribute('aria-label')

  for (const slide of ['Slide 2 of 4', 'Slide 3 of 4', 'Slide 4 of 4']) {
    expect(next.disabled).toBe(false)
    next.click()
    await expect.poll(reading).toBe(slide)
  }
  await expect.poll(() => next.disabled).toBe(true)
})

it('steps to the slide before or after the one it was sent or led to, in a deck that fits without scrolling', async () => {
  const { doc, said, film } = await draw({ saved: listed('One', 'Two'), drawings: {} }, 490, 1300, 's2')
  const pager = doc.getElementById('pager')!
  const [previous, next] = [...pager.querySelectorAll<HTMLElement>('button')]
  const on = (n: number) => [`Slide ${n} of 2`, { anchor: `s${n}`, label: `Slide ${n}` }]
  const reading = () => [pager.getAttribute('aria-label'), said.at(-1)]
  const { scrollHeight, clientHeight } = doc.scrollingElement!
  expect(scrollHeight).toBeLessThanOrEqual(clientHeight)
  await expect.poll(reading).toEqual(on(2))

  // Though nothing scrolls, the slide stepped to is the one told, at once and once all is still.
  previous.click()
  expect(reading()).toEqual(on(1))
  next.click()
  expect(reading()).toEqual(on(2))
  // From the slide the filmstrip led to, too.
  film('s1').click()
  expect(reading()).toEqual(on(1))
  next.click()
  expect(reading()).toEqual(on(2))
  await new Promise(done => setTimeout(done, 300))
  expect([...reading(), doc.scrollingElement!.scrollTop]).toEqual([...on(2), 0])
})

it('steps one slide at a time through a deck of three that scrolls too little to bring each to the top, or not at all, until the reader scrolls', async () => {
  for (const [height, fits] of [[1300, false], [2200, true]] as const) {
    frame?.remove()
    const { doc, said, film } = await draw({ saved: listed('One', 'Two', 'Three'), drawings: {} }, 490, height, 's3')
    const pager = doc.getElementById('pager')!
    const [previous, next] = [...pager.querySelectorAll<HTMLElement>('button')]
    const on = (n: number) => [`Slide ${n} of 3`, { anchor: `s${n}`, label: `Slide ${n}` }]
    const reading = () => [pager.getAttribute('aria-label'), said.at(-1)]
    const { scrollHeight, clientHeight } = doc.scrollingElement!
    expect(scrollHeight <= clientHeight).toBe(fits)
    await expect.poll(reading).toEqual(on(3))

    for (const [button, n] of [[previous, 2], [previous, 1], [next, 2], [next, 3]] as const) {
      button.click()
      expect(reading()).toEqual(on(n))
    }
    expect(next.matches(':disabled')).toBe(true)
    // Two steps at once go two slides on, and one on and back at once comes back.
    film('s1').click()
    next.click()
    next.click()
    expect(reading()).toEqual(on(3))
    film('s2').click()
    next.click()
    previous.click()
    await new Promise(done => setTimeout(done, 500))
    expect(reading()).toEqual(on(2))

    // Once the reader scrolls, they are where the view rests.
    doc.defaultView!.dispatchEvent(new WheelEvent('wheel'))
    doc.scrollingElement!.scrollTop = 0
    doc.defaultView!.dispatchEvent(new Event('scroll'))
    await expect.poll(reading).toEqual(on(1))
  }
})

it('steps, and is sent, one slide at a time through a long deck, several slides of which fit at its head', async () => {
  const { doc, said, go } = await draw({ saved: listed(...Array.from({ length: 64 }, (_, n) => `Slide ${n + 1}`)), drawings: {} }, 900, 550)
  const pager = doc.getElementById('pager')!
  const [previous, next] = [...pager.querySelectorAll('button')]
  const reading = () => pager.getAttribute('aria-label')

  // The slide it is sent to is the one it says the reader is on, which its host sends it back to.
  expect(await go('s52')).toBe(true)
  expect(said.at(-1)).toEqual({ anchor: 's52', label: 'Slide 52' })
  // From the last slide read with the deck into those read as they come near, and back.
  expect(await go('s50')).toBe(true)
  for (const [button, slide] of [[next, 51], [next, 52], [previous, 51], [previous, 50]] as const) {
    button.click()
    await expect.poll(reading).toBe(`Slide ${slide} of 64`)
    await new Promise(done => setTimeout(done, 300))
    expect(reading()).toBe(`Slide ${slide} of 64`)
  }
})

it('reads 50 slides with the deck, the changed ones and their neighbours first, and the rest as they come near', async () => {
  const saved = listed(...Array.from({ length: 64 }, (_, n) => `Slide ${n + 1}`))
  const { called, card } = await draw({
    saved,
    changes: [edit(1, 's60', 's60-title')],
    drawings: { s60: retitled('s60') },
  })
  const read = () => called('readSlideDrawings').flatMap(([ids]) => ids as string[])
  const waits = (id: string) => card(id).querySelector('.sheet')!.classList.contains('wait')

  expect(read()[0]).toBe('s60')
  expect(new Set(read().slice(0, 50))).toEqual(new Set([...saved.slice(0, 47).map(({ id }) => id), 's59', 's60', 's61']))
  // Far from the change the deck opens on, a slide not read waits under its title, as large as it will be drawn.
  expect([read().includes('s48'), waits('s48'), card('s48').querySelector('.title')!.textContent]).toEqual([false, true, 'Slide 48'])
  expect(card('s48').querySelector<HTMLElement>('.frame')!.hidden).toBe(false)
  // Scrolled to, it is read and drawn: ten slides a read at most, and none read twice.
  card('s48').scrollIntoView()
  await expect.poll(() => card('s48').querySelector('.sheet [data-id]')?.textContent).toBe('s48')
  expect(called('readSlideDrawings').every(([ids]) => (ids as string[]).length <= 10)).toBe(true)
  expect(new Set(read()).size).toBe(read().length)
})

it('keeps no more than 100 slides drawn, and draws one let go of again from what was read, notes and all', async () => {
  const saved = listed(...Array.from({ length: 130 }, (_, n) => `Slide ${n + 1}`))
  saved[0].hasSpeakerNotes = true
  // Slides this flat come near the view many at a time.
  const { all, card, called } = await draw({ saved, pageSize: { width: 720, height: 30 },
    drawings: { s1: { drawing: slide([box('s1-title', 0, 0, 's1')], 'Mind the gap') } } })
  const waits = (id: string) => card(id).querySelector('.sheet')!.classList.contains('wait')
  for (let n = 60; n <= 130; n += 10) {
    card(`s${n}`).scrollIntoView()
    await expect.poll(() => waits(`s${n}`)).toBe(false)
  }
  await expect.poll(() => all('.sheet:not(.wait)').length).toBeLessThanOrEqual(100)
  expect(waits('s1')).toBe(true)

  const reads = called('readSlideDrawings').length
  card('s1').scrollIntoView()
  await expect.poll(() => card('s1').querySelector('.sheet [data-id]')?.textContent).toBe('s1')
  expect(called('readSlideDrawings')).toHaveLength(reads)
  expect(card('s1').querySelector('.notes')?.textContent).toBe('Speaker notesMind the gap')
})

it('keeps no more than 100 slides drawn when changes touch more than that, and keeps each change a place to step to', async () => {
  const saved = listed(...Array.from({ length: 130 }, (_, n) => `Slide ${n + 1}`))
  const touched = saved.slice(0, 110).map(({ id }) => id)
  const { doc, all, card, called, refresh } = await draw({ saved, pageSize: { width: 720, height: 30 },
    changes: touched.map((id, n) => edit(n + 1, id, `${id}-title`)),
    drawings: Object.fromEntries(touched.map(id => [id, retitled(id)])) })
  const waits = (id: string) => card(id).querySelector('.sheet')!.classList.contains('wait')
  for (let n = 10; n <= 130; n += 10) {
    card(`s${n}`).scrollIntoView()
    await expect.poll(() => waits(`s${n}`)).toBe(false)
  }
  await expect.poll(() => all('.sheet:not(.wait)').length).toBeLessThanOrEqual(100)
  // Every change is a place, whether its slide was read with the deck, read as it came near, or let go of since.
  expect(doc.getElementById('nav')!.getAttribute('aria-label')).toBe('110 changed places')
  expect(waits('s1')).toBe(true)

  // Drawn again from what was read, a change touching it still marked on it.
  const reads = called('readSlideDrawings').length
  card('s1').scrollIntoView()
  await expect.poll(() => waits('s1')).toBe(false)
  expect([called('readSlideDrawings').length, card('s1').querySelectorAll('.spot').length]).toEqual([reads, 1])

  // Back up the deck, the touched slides last read are let go of: those farthest from the view.
  for (let n = 130; n >= 10; n -= 10) {
    card(`s${n}`).scrollIntoView()
    await expect.poll(() => waits(`s${n}`)).toBe(false)
  }
  await expect.poll(() => waits('s110')).toBe(true)

  // A refresh that changes nothing on one takes the reader to no change there.
  const keeping = (ids: string[]) => ({ changes: ids.map(id => edit(Number(id.slice(1)), id, `${id}-title`)),
    drawings: Object.fromEntries(ids.map(id => [id, retitled(id)])) })
  await refresh(keeping(touched.slice(1)))
  await expect.poll(() => doc.getElementById('nav')!.getAttribute('aria-label')).toBe('109 changed places')
  expect([all('.fresh'), waits('s110')]).toEqual([[], true])

  // Its change withdrawn, it is read again as it now is, and is no place to step to.
  await refresh(keeping(touched.slice(1, 109)))
  await expect.poll(() => doc.getElementById('nav')!.getAttribute('aria-label')).toBe('108 changed places')
  card('s110').scrollIntoView()
  await expect.poll(() => waits('s110')).toBe(false)
  expect([card('s110').querySelector('.sheet')!.textContent, card('s110').querySelectorAll('.spot').length]).toEqual(['s110', 0])
})

it('keeps the filmstrip where the reader scrolled it while the view stays on one slide, and brings it to the slide the view comes to or it opens on', async () => {
  const saved = listed(...Array.from({ length: 130 }, (_, n) => `Slide ${n + 1}`))
  // The last slides' notes, drawn as they are read, are taller than the room kept for them.
  const last = saved.slice(119)
  for (const info of last) info.hasSpeakerNotes = true
  const deck: Deck = { saved, drawings: Object.fromEntries(last.map(({ id }) =>
    [id, { drawing: slide([box(`${id}-title`, 20, 20, id)], `Notes on ${id}. `.repeat(60)) }])) }
  const { doc, card, film, called } = await draw(deck)
  const strip = film('s1').parentElement!
  const stripTo = (id: string) => { strip.scrollTop += film(id).getBoundingClientRect().top - strip.getBoundingClientRect().top }

  // On the first slide, the reader scrolls the filmstrip to its last slides, read as they come near.
  const held = Promise.withResolvers<void>()
  deck.hold = held.promise
  stripTo('s125')
  const scrolled = strip.scrollTop
  await expect.poll(() => called('readSlideDrawings').some(([ids]) => (ids as string[]).includes('s125'))).toBe(true)
  held.resolve()
  await expect.poll(() => card('s125').querySelector('.notes')?.textContent).toContain('Notes on s125.')
  await new Promise(done => setTimeout(done, 300))
  expect([doc.scrollingElement!.scrollTop, strip.scrollTop]).toEqual([0, scrolled])

  // At another slide it is brought to that slide, and back at the first to its top.
  card('s2').scrollIntoView()
  await expect.poll(() => strip.scrollTop).toBeLessThan(scrolled / 2)
  doc.scrollingElement!.scrollTop = 0
  await expect.poll(() => strip.scrollTop).toBe(0)
  // Closed and opened again, it is brought to the slide the view is on.
  stripTo('s125')
  const toggle = doc.getElementById('outline-toggle')!
  toggle.click()
  toggle.click()
  await expect.poll(() => [doc.getElementById('outline')!.hidden, strip.scrollTop]).toEqual([false, 0])
})

it('moves the mark of the change stepped to from a slide still to be read onto what its drawing rings', async () => {
  const touched = Array.from({ length: 55 }, (_, n) => `s${n + 1}`)
  const { doc, all, card } = await draw({ saved: listed(...touched.map(id => `Slide ${id.slice(1)}`)),
    changes: touched.map((id, n) => edit(n + 1, id, `${id}-title`)),
    drawings: Object.fromEntries(touched.map(id => [id, retitled(id)])) })
  const step = (label: string) => doc.querySelector<HTMLElement>(`#nav button[aria-label="${label}"]`)!.click()
  expect(card('s55').querySelector('.sheet')!.classList.contains('wait')).toBe(true)

  // From the start, a step back is to the last change, on a slide not read with the deck.
  step('Previous change')
  expect(all('.here')).toEqual([card('s55')])
  await expect.poll(() => card('s55').querySelector('.spot')).not.toBeNull()
  expect(all('.here')).toContain(card('s55').querySelector('.spot'))
  expect(all('.here')).not.toContain(card('s55'))

  // Only the change stepped to next is marked.
  step('Next change')
  expect(all('.here').length).toBeGreaterThan(0)
  expect(all('.here').every(node => card('s1').contains(node))).toBe(true)
})

it('marks no slide it stepped to once a refresh takes away the change there, though the slide is still drawn', async () => {
  const saved = listed('One', 'Two', 'Three')
  const skip = (id: number, slideId: string) => ({ id, type: 'setSlidesSkipped', slideIds: [slideId], skipped: true })
  const { doc, all, card, refresh } = await draw({
    saved, slides: saved.map((info, n) => ({ ...info, skipped: n < 2 })), changes: [skip(1, 's1'), skip(2, 's2')], drawings: {},
  })
  const step = () => doc.querySelector<HTMLElement>('#nav button[aria-label="Next change"]')!.click()
  step()
  expect(all('.here')).toEqual([card('s1')])

  const node = card('s1')
  await refresh({ slides: saved.map((info, n) => ({ ...info, skipped: n === 1 })), changes: [skip(2, 's2')] })
  expect([card('s1'), doc.getElementById('nav')!.getAttribute('aria-label'), all('.here')]).toEqual([node, '1 changed place', []])
  step()
  expect(all('.here')).toEqual([card('s2')])
  await refresh({ slides: saved, changes: [] })
  expect(all('.here')).toEqual([])
})

it('shows no notes a refresh withdrew the change to on a slide let go of, until the slide is read again', async () => {
  const saved = listed(...Array.from({ length: 130 }, (_, n) => `Slide ${n + 1}`))
  saved[0].hasSpeakerNotes = true
  const title = box('s1-title', 0, 0, 's1')
  // Every slide is touched, so those farthest from the view are the ones let go of.
  const changes = saved.map(({ id }, n) => edit(n + 1, id, `${id}-title`))
  const deck: Deck = { saved, pageSize: { width: 720, height: 30 }, changes,
    drawings: { s1: { drawing: slide([title], 'Mind the gap'), saved: slide([title], 'Mind it') } } }
  const { card, refresh } = await draw(deck)
  const waits = (id: string) => card(id).querySelector('.sheet')!.classList.contains('wait')
  expect(card('s1').querySelector('.notes ins')).not.toBeNull()
  for (let n = 60; n <= 130; n += 10) {
    card(`s${n}`).scrollIntoView()
    await expect.poll(() => waits(`s${n}`)).toBe(false)
  }
  await expect.poll(() => waits('s1')).toBe(true)
  // Folded away far from the view, it keeps its notes.
  expect(card('s1').querySelector('.notes ins')).not.toBeNull()

  // Its change withdrawn, what it wrote in the notes is gone at once.
  await refresh({ changes: changes.slice(1), drawings: { s1: { drawing: slide([title], 'Mind it') } } })
  expect([waits('s1'), card('s1').querySelector('.notes')]).toEqual([true, null])
  // Read again only as it comes near, and not till the read lets it be.
  const read = Promise.withResolvers<void>()
  deck.hold = read.promise
  card('s1').scrollIntoView()
  await new Promise(done => setTimeout(done, 300))
  expect([waits('s1'), card('s1').querySelector('.notes')]).toEqual([true, null])
  read.resolve()
  await expect.poll(() => card('s1').querySelector('.notes')?.textContent).toBe('Speaker notesMind it')
  expect(card('s1').querySelector('.notes ins')).toBeNull()
})

it('reads the pictures of the slides near the view, letting go of those far from it for them', async () => {
  const saved = listed(...Array.from({ length: 40 }, (_, n) => `Slide ${n + 1}`))
  const photo = (id: string): Piece => ({ id, bounds: { x: 0, y: 0, width: 10, height: 10 }, kind: 'picture', of: 'image', pictureId: id })
  // More pictures than the 32 MB held, all on the first slide, and one more far down the deck.
  const deck: Deck = { saved, pictureBytes: 6_000_000, drawings: {
    s1: { drawing: slide(Array.from({ length: 8 }, (_, n) => photo(`p${n}`))) },
    s40: { drawing: slide([photo('far')]) },
  } }
  const { called, card, pictured } = await draw(deck)
  const read = () => called('readPicture').map(([id]) => id)
  const shown = () => [...card('s1').querySelectorAll('img')].filter(image => image.hasAttribute('src')).length
  // Reading stops once the limit is passed, though the last picture is as near as the others:
  // four fit, and the three in flight when the fourth arrives pass it.
  await expect.poll(read, { timeout: 5_000 }).toHaveLength(7)
  await expect.poll(shown).toBe(7)
  await new Promise(done => setTimeout(done, 300))
  expect(read()).not.toContain('p7')

  card('s40').scrollIntoView()
  await pictured('far')
  // Back at the first slide, the pictures let go of to make room are read again, and no more.
  card('s1').scrollIntoView()
  await expect.poll(() => read().filter(id => id === 'p0')).toHaveLength(2)
  await expect.poll(shown).toBe(7)
  expect(read()).not.toContain('p7')
})

/** Has the browser say that its user asks for reduced motion, or no longer does. */
async function reduceMotion(reduce: boolean) {
  const session = cdp()
  // Importing Playwright's CDP augmentation would add Node globals to the browser TS project.
  if (!('send' in session) || typeof session.send !== 'function') throw new Error('Emulating reduced motion requires Chromium CDP.')
  await session.send('Emulation.setEmulatedMedia', { features: reduce ? [{ name: 'prefers-reduced-motion', value: 'reduce' }] : [] })
}

it('reads no picture for a thumbnail in the closed filmstrip, which leaves room for those in view', async () => {
  // Where motion is reduced, the closed filmstrip is not folded away: it is only hidden.
  await reduceMotion(true)
  try {
    const saved = listed(...Array.from({ length: 20 }, (_, n) => `Slide ${n + 1}`))
    const photo = (id: string): Piece => ({ id, bounds: { x: 0, y: 0, width: 10, height: 10 }, kind: 'picture', of: 'image', pictureId: id })
    // More pictures on the first slide than the 32 MB held, and one more far down the deck.
    const deck: Deck = { saved, pictureBytes: 6_000_000, drawings: {
      s1: { drawing: slide(Array.from({ length: 5 }, (_, n) => photo(`p${n}`))) },
      s20: { drawing: slide([photo('far')]) },
    } }
    // Too narrow a frame for the filmstrip beside the slides, where it starts closed.
    const { card, doc, pictured } = await draw(deck, 900)
    expect([frame!.contentWindow!.matchMedia('(prefers-reduced-motion: reduce)').matches, doc.getElementById('outline')!.hidden]).toEqual([true, true])
    for (let n = 0; n < 5; n++) await pictured(`p${n}`)

    // The first slide's thumbnail is still in view, in the closed filmstrip, and holds none of them.
    card('s20').scrollIntoView()
    await pictured('far')
    expect(doc.getElementById('outline')!.hidden).toBe(true)
  } finally {
    await reduceMotion(false)
  }
})

it('reads three pictures at once, the one in view next, not one asked for before it', async () => {
  const saved = listed(...Array.from({ length: 6 }, (_, n) => `Slide ${n + 1}`))
  const photo = (id: string): Piece => ({ id, bounds: { x: 0, y: 0, width: 10, height: 10 }, kind: 'picture', of: 'image', pictureId: id })
  const drawings = Object.fromEntries(saved.map(({ id }) => [id, { drawing: slide([photo(`${id}-photo`)]) }]))
  drawings.s1 = { drawing: slide(Array.from({ length: 4 }, (_, n) => photo(`s1-photo${n}`))) }
  const { promise: pictureHold, resolve: release } = Promise.withResolvers<void>()
  const { called, card, pictured } = await draw({ saved, drawings, pictureHold })
  const read = () => called('readPicture').map(([id]) => id)
  // Three of the first slide's pictures are in flight, and the rest near it wait behind them.
  await expect.poll(read).toEqual(['s1-photo0', 's1-photo1', 's1-photo2'])

  card('s4').querySelector('.sheet img')!.scrollIntoView({ block: 'center' })
  await new Promise(done => setTimeout(done, 300))
  release()
  await pictured('s4-photo')
  expect(read()[3]).toBe('s4-photo')
})

it('asks for the fonts its slides are set in, and draws without one it cannot have', async () => {
  const { called, card } = await draw({
    saved: listed('Fonts'),
    fonts: ['Poppins', 'Lora'],
    drawings: { s1: { drawing: slide([{
      ...box('t', 20, 20), text: [{ runs: [run('Bold', { fontFamily: 'Poppins', fontWeight: 700 }), run('Plain'), run('Unlisted', { fontFamily: 'Oswald' })] }],
    }]) } },
  })

  expect(called('listFonts')).toHaveLength(1)
  // Arial is the browser's own, and a family the session did not list is not asked for. A weight
  // that is not served falls back to the family's regular.
  expect(called('readFont')).toEqual([['Poppins', 700, false], ['Poppins', 400, false]])
  expect(card('s1').querySelector<HTMLElement>('[data-id="t"] span')!.style.fontFamily).toContain('Poppins')
})

it('draws a slide again in a font that arrives, its baseline where the font\'s own measures put it', async () => {
  let arrive!: (bytes: ArrayBuffer) => void
  const { doc, card } = await draw({
    saved: listed('Fonts'), fonts: ['Poppins'], font: new Promise(resolve => { arrive = resolve }),
    drawings: { s1: { drawing: slide([{ ...box('t', 20, 20), text: [{ runs: [run('Words', { fontFamily: 'Poppins', fontWeight: 700 })] }] }]) } },
  })
  // Drawn without it, after the moment it was waited for.
  const stage = card('s1').querySelector('.sheet > .stage')

  arrive(await (await fetch(FONT_URL)).arrayBuffer())

  await expect.poll(() => card('s1').querySelector('.sheet > .stage') !== stage).toBe(true)
  const face = [...doc.fonts].find(found => found.family.includes('Poppins'))!
  // Liberation Sans says its ascender is 1491 of 2048 units: the browser left to itself would put it higher.
  expect([face.weight, face.status, face.lineGapOverride]).toEqual(['700', 'loaded', '0%'])
  expect(parseFloat(face.ascentOverride)).toBeCloseTo(1491 / 2048 * 100, 3)
})

it('asks for a font a pending change names only once the change is saved, when the session lists it', async () => {
  const set = (id: string) => slide([{ ...box('t', 20, 20), text: [{ runs: [run(id, { fontFamily: 'Poppins' })] }] }])
  const { called, refresh } = await draw({
    saved: listed('Fonts'),
    changes: [edit(1, 's1', 't')],
    drawings: { s1: { drawing: set('new'), saved: slide([box('t', 20, 20, 'old')]) } },
  })
  expect(called('readFont')).toEqual([])

  await refresh({ changes: [], fonts: ['Poppins'], drawings: { s1: { drawing: set('new') } } })
  expect(called('readFont')).toContainEqual(['Poppins', 400, false])
})

it('asks again, after a while, for a font that could not be read, on a slide read again or not', async () => {
  const set = slide([{ ...box('t', 20, 20), text: [{ runs: [run('Words', { fontFamily: 'Poppins' })] }] }])
  const { called, refresh } = await draw({
    saved: listed('Fonts'),
    changes: [edit(1, 's1', 't')],
    drawings: { s1: { drawing: set, saved: slide([box('t', 20, 20, 'old')]) } },
  })
  // The frame's wait of a minute is held, to be ended here.
  const later: (() => void)[] = []
  const { setTimeout: wait } = frame!.contentWindow!
  frame!.contentWindow!.setTimeout = ((run: () => void, ms?: number) =>
    ms === 60_000 ? later.push(run) : wait(run, ms)) as typeof setTimeout
  await refresh({ changes: [], fonts: ['Poppins'], drawings: { s1: { drawing: set } } })
  expect(called('readFont')).toEqual([['Poppins', 400, false]])

  // A refresh that finds the deck as it was reads no slide again.
  for (const run of later.splice(0)) run()
  await refresh({})
  await expect.poll(() => called('readFont')).toHaveLength(2)
  expect(called('readSlideDrawings')).toHaveLength(2)
})

it('asks which fonts there are once for a deck read in parts, and counts only fonts that arrive against its limit', async () => {
  const families = Array.from({ length: 30 }, (_, n) => `Family ${'abcdefghijklmnopqrstuvwxyzABCD'[n]}`)
  const { called } = await draw({
    saved: listed(...families),
    fonts: families.slice(0, 28),
    drawings: Object.fromEntries(families.map((fontFamily, n) =>
      [`s${n + 1}`, { drawing: slide([{ ...box('t', 20, 20), text: [{ runs: [run('Text', { fontFamily })] }] }]) }])),
  })

  // Three reads of ten slides, each naming families the others do not, two of them unlisted.
  expect(called('readSlideDrawings')).toHaveLength(3)
  expect(called('listFonts')).toHaveLength(1)
  // None arrives, so the 28th is asked for as the first was: 24 are the most that are held.
  expect(called('readFont').map(([family]) => family)).toEqual(families.slice(0, 28))
})

it('shows a background picture that could not be read as it shows any other that could not', async () => {
  const { card } = await draw({
    saved: listed('Cover'), noPictures: true,
    drawings: { s1: { drawing: { ...slide([box('s1-title', 20, 20, 'Cover')]), background: { pictureId: 'backdrop' } } } },
  })
  await expect.poll(() => card('s1').querySelector('.sheet > .stage > .pic.none > img[data-picture="backdrop"]')).not.toBeNull()
})

it('reads every picture again when a theme color changes, which each slide may be drawn in', async () => {
  const photo: Piece = { id: 'photo', bounds: { x: 500, y: 200, width: 100, height: 100 }, kind: 'picture', of: 'image', pictureId: 'photo' }
  const master = (accent: string) => [{ id: 'm1', themeColors: { ACCENT1: accent } }]
  const { called, refresh, pictured } = await draw({ saved: listed('One'), masters: master('#4285f4'), drawings: { s1: { drawing: slide([photo]) } } })
  await pictured('photo')

  // The deck as it was: the picture read is kept.
  await refresh({})
  expect(called('readPicture')).toHaveLength(1)

  await refresh({ masters: master('#ea4335') })
  await pictured('photo')
  expect(called('readPicture')).toEqual([['photo', 's1'], ['photo', 's1']])
  expect(called('readSlideDrawings')).toHaveLength(2)
})

it('asks again on a refresh for a picture that could not be read', async () => {
  const photo: Piece = { id: 'photo', bounds: { x: 500, y: 200, width: 100, height: 100 }, kind: 'picture', of: 'image', pictureId: 'photo' }
  const { called, refresh, pictured } = await draw({ saved: listed('One'), noPictures: true, drawings: { s1: { drawing: slide([photo]) } } })
  await expect.poll(() => called('readPicture')).toHaveLength(1)

  await refresh({ noPictures: false })

  await pictured('photo')
  expect(called('readPicture')).toHaveLength(2)
})

it('reads a picture a master puts behind its slides once, for every slide and copy that shows it', async () => {
  const logo: Piece = { id: 'logo', from: 'master', bounds: { x: 600, y: 10, width: 80, height: 40 }, kind: 'picture', of: 'image', pictureId: 'logo' }
  const own = (id: string, words: string, more: object = {}) => ({ ...slide([box(`${id}-title`, 20, 20, words, more)]), behind: [0] })
  const { called, all, card, refresh, pictured } = await draw({
    saved: listed('One', 'Two', 'Three'),
    shared: [[logo]],
    changes: [edit(1, 's2', 's2-title')],
    drawings: {
      s1: { drawing: own('s1', 'One') },
      s2: { drawing: own('s2', 'Edited', { changes: [{ id: 1, op: 'editText' }] }), saved: own('s2', 'Two') },
      s3: { drawing: own('s3', 'Three') },
    },
  })

  await pictured('logo')
  // Behind the slide's own, on the three slides and in the filmstrip.
  expect(all('img[data-picture="logo"]').length).toBeGreaterThanOrEqual(6)
  expect(card('s2').querySelector('.sheet .stage')!.firstElementChild!.querySelector('img[data-picture="logo"]')).not.toBeNull()
  expect(called('readPicture')).toHaveLength(1)

  // A slide read again keeps the picture it shares with the others.
  await refresh({ changes: [], drawings: { s1: { drawing: own('s1', 'One') }, s2: { drawing: own('s2', 'Two') }, s3: { drawing: own('s3', 'Three') } } })
  await pictured('logo')
  expect(called('readPicture')).toHaveLength(1)
})

it('leaves no mark of a change that was withdrawn while its slide was being read', async () => {
  const deck: Deck = { saved: listed('One', 'Two'), drawings: {} }
  const { ask, refresh, card, film, all, doc } = await draw(deck)
  const held = Promise.withResolvers<void>()

  // The change is queued and its slide asked for, and before that answers the change is rejected.
  await ask({
    hold: held.promise,
    changes: [edit(1, 's2', 's2-title')],
    drawings: { s2: retitled('s2') },
  })
  const rejected = refresh({ hold: undefined, changes: [], drawings: {} })
  held.resolve()
  await rejected

  expect(all('.spot, .change')).toEqual([])
  expect(card('s2').querySelector('.sheet [data-id="s2-title"]')!.textContent).toBe('s2')
  expect(card('s2').querySelector('.views')).toBeNull()
  expect(film('s2').classList.contains('changed')).toBe(false)
  expect(doc.getElementById('nav')!.hidden).toBe(true)
})

it('sets a list\'s numbers in reading order, each ending where the first line of its item starts, in either direction', async () => {
  const look = { fontFamily: 'Arial', fontSize: 18, fontWeight: 400, color: '#000000' }
  const item = (glyph: string, more: object = {}) => ({ runs: [run('Item')], bullet: { ...look, glyph }, indentStart: 40, indentFirstLine: 20, ...more })
  const { card } = await draw({
    saved: listed('List'),
    drawings: { s1: { drawing: slide([box('list', 20, 20, undefined, {
      bounds: { x: 20, y: 20, width: 400, height: 200 }, text: [item('1.'), item('A.'), item('1.', { rightToLeft: true })],
    })]) } },
  })

  const markers = [...card('s1').querySelectorAll<HTMLElement>('.sheet .bullet > span')]
  const range = markers[0].ownerDocument.createRange()
  // Where the marker's number or letter and its point are drawn, and where all of it is.
  const drawn = (marker: HTMLElement) => [[0, 1], [1, 2], [0, 2]].map(([start, end]) => {
    range.setStart(marker.firstChild!, start)
    range.setEnd(marker.firstChild!, end)
    return range.getBoundingClientRect()
  })
  for (const marker of markers.slice(0, 2)) {
    const [sign, point, all] = drawn(marker)
    expect(sign.left).toBeLessThan(point.left)
    expect(all.right).toBeCloseTo(marker.getBoundingClientRect().left, 0)
  }
  // From the right, the point after the number, running into the indent on that side.
  const [sign, point, all] = drawn(markers[2])
  expect(point.left).toBeLessThan(sign.left)
  expect(all.left).toBeCloseTo(markers[2].getBoundingClientRect().right, 0)
})

it('draws a table\'s rows as tall as Slides does, whatever its borders weigh, and a connector through its turns', async () => {
  const edge = { color: '#000000', weight: 6 }
  const cell = (words: string) => ({ text: [{ runs: [run(words)] }] })
  const line = (id: string, category: string, via: object[]): Piece => ({
    id, bounds: { x: 0, y: 0, width: 100, height: 60 }, kind: 'line', category, start: { x: 10, y: 10 }, end: { x: 110, y: 70 }, via, stroke: { color: '#000000', weight: 1 },
  })
  const { card } = await draw({
    saved: listed('Table'),
    drawings: { s1: { drawing: slide([
      { id: 'table', bounds: { x: 20, y: 100, width: 400, height: 20 }, kind: 'table', columnWidths: [200, 200], rowHeights: [10, 10],
        cells: [[cell('A'), cell('B')], [cell('C'), cell('D')]],
        horizontalBorders: [[edge, edge], [edge, edge], [edge, edge]], verticalBorders: [[edge, edge, edge], [edge, edge, edge]] },
      line('corner', 'bent', [{ x: 110, y: 10 }]),
      line('elbow', 'bent', [{ x: 60, y: 10 }, { x: 60, y: 70 }]),
      line('sweep', 'curved', [{ x: 60, y: 10 }, { x: 60, y: 70 }]),
      line('direct', 'bent', []),
      { ...line('clear', 'bent', []), stroke: undefined },
      { id: 'mixed', bounds: { x: 20, y: 300, width: 400, height: 40 }, kind: 'shape', shapeType: 'TEXT_BOX',
        text: [{ runs: [run('slanted', { italic: true }), run('upright')] }] },
      box('pitch', 20, 350, undefined, { text: [{ runs: [run('small', { fontSize: 14 })] }] }),
    ]) } },
  })

  const stage = card('s1').querySelector('.sheet > .stage')!
  // 18pt text is set on lines 21.6pt apart, with 7.2pt above and below it: 36pt, as Slides draws.
  const heights = [...stage.querySelectorAll<HTMLElement>('[data-id="table"] .cell')].map(node => Math.round(node.offsetHeight))
  expect(heights).toEqual([36, 36, 36, 36])
  // To a reader who cannot see it, it is a table still: rows, and the cells of each.
  const table = stage.querySelector('[data-id="table"]')!
  const rows = [...table.querySelectorAll('[role="row"]')].map(row => [...row.querySelectorAll('[role="cell"]')].map(found => found.textContent))
  expect([table.getAttribute('role'), rows]).toEqual(['table', [['A', 'B'], ['C', 'D']]])
  const path = (id: string) => stage.querySelector(`svg[data-id="${id}"] path`)!.getAttribute('d')
  expect(path('corner')).toBe('M10 10L110 10 110 70')
  expect(path('elbow')).toBe('M10 10L60 10 60 70 110 70')
  expect(path('sweep')).toBe('M10 10C60 10 60 70 110 70')
  expect(path('direct')).toBe('M10 10L110 70')
  // A line with no stroke is transparent, and a run is upright in a paragraph that starts italic.
  expect(stage.querySelector('svg[data-id="clear"] path')).toBeNull()
  const upright = [...stage.querySelectorAll<HTMLElement>('[data-id="mixed"] span')].find(node => node.textContent === 'upright')!
  expect(getComputedStyle(upright).fontStyle).toBe('normal')
  // 14pt text is set on lines 16.8pt apart, unrounded, as the Slides editor sets them.
  expect(getComputedStyle(stage.querySelector('[data-id="pitch"] p')!).lineHeight).toBe('16.8px')
})

it('rings a connector as far as its turns go', async () => {
  // Its ends are one above the other, and it runs out to the side between them.
  const jut = { id: 'jut', bounds: { x: 100, y: 50, width: 72, height: 100 }, kind: 'line', category: 'bent',
    start: { x: 100, y: 50 }, end: { x: 100, y: 150 }, via: [{ x: 172, y: 50 }, { x: 172, y: 150 }], stroke: { color: '#000000', weight: 1 } }
  const { card } = await draw({
    saved: listed('Lines'),
    changes: [edit(1, 's1', 'jut')],
    drawings: { s1: { drawing: slide([{ ...jut, changes: [{ id: 1, op: 'updateLine' }] }]), saved: slide([jut]) } },
  })

  const [ring, sheet] = ['.marks .spot', '.sheet'].map(found => card('s1').querySelector(found)!.getBoundingClientRect())
  // In the slide's points, of which it is 720 wide.
  const at = (edge: number) => (edge - sheet.left) * 720 / sheet.width
  expect(at(ring.left)).toBeLessThan(100)
  expect(at(ring.right)).toBeGreaterThan(172)
})

it('keeps its floating buttons off the slides in a narrow pane', async () => {
  const { card, doc } = await draw({
    saved: listed('One', 'Two'),
    changes: [edit(1, 's1', 's1-title')],
    drawings: { s1: retitled('s1') },
  }, 380)

  const sheet = card('s1').querySelector('.sheet')!.getBoundingClientRect()
  for (const id of ['outline-toggle', 'bar']) expect(doc.getElementById(id)!.getBoundingClientRect().bottom).toBeLessThanOrEqual(sheet.top)
  // Scrolled, a slide passes under the strip the buttons float on, not under the buttons bare.
  const strip = frame!.contentWindow!.getComputedStyle(doc.body, '::before')
  expect([strip.position, strip.height]).toEqual(['fixed', '52px'])
  expect(doc.documentElement.scrollWidth).toBeLessThanOrEqual(380)
})

it('follows a link only from a slide no pending change touches', async () => {
  const linked = (more: object = {}) => ({ ...box('t', 20, 20), text: [{ runs: [run('site', { link: 'https://example.com/' }), run('script', { link: 'javascript:alert(1)' })] }], ...more })
  const { card } = await draw({
    saved: listed('Saved', 'Changed'),
    changes: [edit(1, 's2', 'other')],
    drawings: {
      s1: { drawing: slide([linked()]) },
      s2: { drawing: slide([linked(), box('other', 20, 200, 'New', { changes: [{ id: 1, op: 'editText' }] })]), saved: slide([linked(), box('other', 20, 200, 'Old')]) },
    },
  })

  const links = (id: string) => [...card(id).querySelectorAll<HTMLAnchorElement>('.sheet a')].map(link => [link.textContent, link.href, link.target, link.rel])
  expect(links('s1')).toEqual([['site', 'https://example.com/', '_blank', 'noopener noreferrer']])
  expect(links('s2')).toEqual([])
})

it('draws a freeform shape from the path found for it, and hatches the box of one with none', async () => {
  const freeform = (id: string, x: number, more: object = {}): Piece =>
    ({ id, bounds: { x, y: 100, width: 100, height: 50 }, kind: 'shape', shapeType: 'CUSTOM', fill: { color: '#6885cc' }, ...more })
  const path = (more: object = {}) => ({ width: 200, height: 200, ops: 'MLCZ', points: [0, 200, 100, 0, 120, 40, 180, 160, 200, 200], ...more })
  const { card, called } = await draw({
    saved: listed('Freeforms'),
    drawings: { s1: { drawing: slide([
      freeform('drawn', 0, { outline: { color: '#000000', weight: 1 }, paths: [path(), path({ filled: false }), path({ stroked: false })] }),
      freeform('bare', 120),
      // What is no path of numbers is not drawn, whatever else the shape holds.
      freeform('markup', 240, { paths: [path(), path({ ops: 'M"/><script>', points: [0, 0] })] }),
      freeform('words', 360, { paths: [path({ points: [0, 200, 100, 0, 120, 40, 180, '160" onload="x', 200, 200] })] }),
      freeform('short', 480, { paths: [path({ points: [0, 200, 100] })] }),
      freeform('sized', 600, { paths: [path({ width: 0 })] }),
    ]) } },
  })

  const node = (id: string) => card('s1').querySelector<HTMLElement>(`.sheet [data-id="${id}"]`)!
  const drawn = [...node('drawn').querySelectorAll('path')]
  // Scaled from the path's own box of 200 by 200 to the shape's 100 by 50.
  expect(drawn.map(found => found.getAttribute('d'))).toEqual(Array(3).fill('M0 50 L50 0 C60 10 90 40 100 50 Z'))
  expect(drawn.map(found => found.getAttribute('fill'))).toEqual(['#6885cc', 'none', '#6885cc'])
  expect(drawn.map(found => found.getAttribute('stroke') ?? 'none')).toEqual(['#000000', '#000000', 'none'])
  expect(node('drawn').classList.contains('custom')).toBe(false)
  for (const id of ['bare', 'markup', 'words', 'short', 'sized']) {
    expect([id, node(id).classList.contains('custom')]).toEqual([id, true])
    expect(node(id).title).toBe('A freeform shape, which is not drawn here')
    expect([id, node(id).querySelector('path')]).toEqual([id, null])
  }
  expect(card('s1').querySelector('script')).toBeNull()
  // Nothing of Google's own picture of the slide is read for them.
  expect(called('getSlideThumbnail')).toEqual([])
})

it('draws a preset shape with the handles found for it', async () => {
  const arc = (id: string, more: object = {}): Piece =>
    ({ id, bounds: { x: 0, y: 0, width: 100, height: 100 }, kind: 'shape', shapeType: 'BLOCK_ARC', fill: { color: '#6885cc' }, ...more })
  const { card } = await draw({
    saved: listed('Arcs'),
    drawings: { s1: { drawing: slide([arc('moved', { adjust: [10_800_000, 16_200_000, 10_000] }), arc('unmoved'), arc('odd', { adjust: 'M0 0' })]) } },
  })

  const d = (id: string) => card('s1').querySelector(`.sheet [data-id="${id}"] path`)!.getAttribute('d')
  expect(d('moved')).toBe('M0,50 A50,50 0 0 1 50,0 L50,10 A40,40 0 0 0 10,50 Z')
  expect(d('unmoved')).toBe('M0,50 A50,50 0 0 1 50,0 A50,50 0 0 1 100,50 L75,50 A25,25 0 0 0 50,25 A25,25 0 0 0 25,50 Z')
  expect(d('odd')).toBe(d('unmoved'))
})

it('reads slides too large to read together a few at a time, and only names one too large to read at all', async () => {
  const deck: Deck = { saved: listed('One', 'Two', 'Huge', 'Four', 'Five'), drawings: {}, weights: { s3: 4 } }
  const { doc, card, called, text, refresh } = await draw(deck)

  // Halved until each read is small enough: the slide that is too large alone is asked for last by itself.
  expect(called('readSlideDrawings').map(([ids]) => (ids as string[]).join())).toEqual(['s1,s2,s3,s4,s5', 's1,s2', 's3,s4,s5', 's3', 's4,s5'])
  expect(doc.getElementById('error')).toBeNull()
  for (const id of ['s1', 's2', 's4', 's5']) expect(card(id).querySelector('.sheet [data-id]')!.textContent).toBe(id)
  expect(card('s3').classList.contains('listed')).toBe(true)
  expect(card('s3').querySelector<HTMLElement>('.frame')!.hidden).toBe(true)
  expect(card('s3').querySelector('header')!.textContent).toBe('3HugeToo large to draw')
  expect(text('.film.listed')).toEqual(['3Huge'])

  // Not asked for again until the slide changes, and drawn once it can be read.
  await refresh({})
  expect(called('readSlideDrawings')).toHaveLength(5)
  await refresh({ saved: listed('One', 'Two', 'Smaller', 'Four', 'Five'), weights: {} })
  expect(called('readSlideDrawings').slice(5)).toEqual([[['s3']]])
  expect(card('s3').classList.contains('listed')).toBe(false)
  expect(card('s3').querySelector('header')!.textContent).toBe('3Smaller')

  // One that grows too large to read keeps nothing of the drawing it had.
  await refresh({ saved: listed('One', 'Grown', 'Smaller', 'Four', 'Five'), weights: { s2: 4 } })
  expect(card('s2').querySelector('header')!.textContent).toBe('2GrownToo large to draw')
  expect(card('s2').querySelector('.sheet [data-id]')).toBeNull()
})

it('only names a slide that Google answers with more than the session takes, and draws the others', async () => {
  // As the session refuses it.
  const failDrawings = (ids: string[]) => ids.includes('s2') ? 'Slide "s2" is too large to read as drawn. Request the others without it.' : undefined
  const { doc, card, called } = await draw({ saved: listed('One', 'Huge', 'Three'), drawings: {}, failDrawings })

  expect(called('readSlideDrawings').map(([ids]) => (ids as string[]).join())).toEqual(['s1,s2,s3', 's1', 's2,s3', 's2', 's3'])
  expect(doc.getElementById('error')).toBeNull()
  for (const id of ['s1', 's3']) expect(card(id).querySelector('.sheet [data-id]')!.textContent).toBe(id)
  expect(card('s2').querySelector('header')!.textContent).toBe('2HugeToo large to draw')
})

// A freeform's outline comes from an export Google may be slow to make: the read says so, and the
// slides it says it of are read again shortly.
describe('shapes whose outlines are still on their way', () => {
  const PATH = { width: 100, height: 50, ops: 'MLLZ', points: [0, 50, 50, 0, 100, 50] }
  const freeform = (paths?: object[]): Piece =>
    ({ id: 'f', bounds: { x: 300, y: 100, width: 100, height: 50 }, kind: 'shape', shapeType: 'CUSTOM', fill: { color: '#6885cc' }, ...(paths ? { paths } : {}) })
  const label = (words: string, more: object = {}) => box('label', 20, 300, words, more)
  const edited = (paths?: object[]) => ({
    drawing: slide([freeform(paths), label('New', { changes: [{ id: 1, op: 'editText' }] })]), saved: slide([freeform(paths), label('Old')]),
  })
  const waiting = (): Deck => ({
    saved: listed('Shapes', 'Other'), changes: [edit(1, 's1', 'label')], drawings: { s1: { ...edited(), outlinesPending: true } },
  })
  const reads = (called: (name: string) => unknown[][]) => called('readSlideDrawings').map(([ids]) => (ids as string[]).join())

  it('shows them as loading, then draws them from a second read of just their slides, with the view and the places as they were', async () => {
    const deck = waiting()
    const { card, called, doc } = await draw(deck)
    const shape = () => card('s1').querySelector<HTMLElement>('.sheet [data-id="f"]')!
    expect([shape().classList.contains('wait'), shape().classList.contains('custom'), shape().title]).toEqual([true, false, 'Loading this shape'])
    card('s1').querySelector<HTMLElement>('.views [data-view="before"]')!.click()
    // Opening scrolls to the first change: where that leaves the page is where it should stay.
    await new Promise(resolve => setTimeout(resolve, 800))
    const [spot, chip, top] = [card('s1').querySelector('.spot'), card('s1').querySelector('.change'), doc.scrollingElement!.scrollTop]
    const stops = doc.getElementById('nav')!.getAttribute('aria-label')

    deck.drawings.s1 = edited([PATH])
    await expect.poll(() => shape().querySelector('path')?.getAttribute('d'), { timeout: 6000 }).toBe('M0 50 L50 0 L100 50 Z')

    expect(reads(called)).toEqual(['s1,s2', 's1'])
    expect(shape().classList.contains('wait')).toBe(false)
    expect(card('s1').querySelector('.views [aria-pressed="true"]')!.textContent).toBe('As saved')
    expect(card('s1').querySelector('.sheet [data-id="label"]')!.textContent).toBe('Old')
    expect([card('s1').querySelector('.spot'), card('s1').querySelector('.change'), doc.scrollingElement!.scrollTop]).toEqual([spot, chip, top])
    expect(doc.getElementById('nav')!.getAttribute('aria-label')).toBe(stops)
    expect(card('s1').querySelector('.sheet .first')).toBeNull()
  })

  it('asks three times more, then draws them as shapes with no outline', async () => {
    const { card, called } = await draw(waiting())
    const shape = () => card('s1').querySelector<HTMLElement>('.sheet [data-id="f"]')!

    await expect.poll(() => shape().classList.contains('custom'), { timeout: 20_000, interval: 250 }).toBe(true)

    expect(reads(called)).toEqual(['s1,s2', 's1', 's1', 's1'])
    expect([shape().classList.contains('wait'), shape().title]).toEqual([false, 'A freeform shape, which is not drawn here'])
  }, 30_000)

  it('reads them again as few at a time as it first read them, however many wait', async () => {
    const ids = Array.from({ length: 12 }, (_slide, n) => `s${n + 1}`)
    const all = (paths?: object[]) => Object.fromEntries(ids.map(id =>
      [id, { drawing: slide([freeform(paths)]), ...(paths ? {} : { outlinesPending: true as const }) }]))
    const deck: Deck = { saved: listed(...ids), drawings: all() }
    const { card, called } = await draw(deck)

    deck.drawings = all([PATH])
    await expect.poll(() => card('s12').querySelector('.sheet [data-id="f"] path'), { timeout: 6000 }).not.toBeNull()

    const [first, rest] = [ids.slice(0, 10).join(), ids.slice(10).join()]
    expect(reads(called)).toEqual([first, rest, first, rest])
    expect(card('s1').querySelector('.sheet [data-id="f"] path')).not.toBeNull()
  })

  it('leaves off asking when the presentation is read afresh, which reads them itself', async () => {
    const deck = waiting()
    const { card, called, refresh } = await draw(deck)

    await refresh({ drawings: { s1: edited([PATH]) } })
    expect(reads(called)).toEqual(['s1,s2', 's1'])
    expect(card('s1').querySelector('.sheet [data-id="f"] path')).not.toBeNull()
    await new Promise(resolve => setTimeout(resolve, 2600))

    expect(reads(called)).toEqual(['s1,s2', 's1'])
  })
})

it('reads again only the slides a change touches, now or before', async () => {
  const deck: Deck = { saved: listed('One', 'Two', 'Three'), drawings: {} }
  const { called, refresh, card, doc } = await draw(deck)
  expect(called('readSlideDrawings')).toEqual([[['s1', 's2', 's3']]])

  await refresh({
    changes: [edit(1, 's2', 's2-title')],
    drawings: { s2: retitled('s2') },
  })
  expect(called('readSlideDrawings').slice(1)).toEqual([[['s2']]])
  expect(card('s2').querySelector('.spot')!.classList.contains('fresh')).toBe(true)
  expect(doc.getElementById('nav')!.getAttribute('aria-label')).toBe('1 changed place')

  // Once the change is gone the slide is read once more, as it now is saved.
  await refresh({ changes: [], drawings: {} })
  expect(called('readSlideDrawings').slice(2)).toEqual([[['s2']]])
  expect(card('s2').querySelector('.spot')).toBeNull()
  expect(doc.getElementById('nav')!.hidden).toBe(true)
})

it('draws every slide again on pages of another size', async () => {
  const deck: Deck = { saved: listed('One', 'Two'), drawings: {} }
  const { refresh, all } = await draw(deck)
  const sizes = () => all('.card .sheet > .stage').map(stage => [stage.style.width, stage.style.height])
  expect(sizes()).toEqual([['720px', '405px'], ['720px', '405px']])

  // Pages of the same shape leave every box the size it was, and the slides still fit theirs.
  await refresh({ pageSize: { width: 1440, height: 810 } })
  expect(sizes()).toEqual([['1440px', '810px'], ['1440px', '810px']])
  const spare = () => all('.card .sheet, .film .mini')
    .map(fitted => Math.round(fitted.getBoundingClientRect().width - fitted.querySelector('.stage')!.getBoundingClientRect().width))
  await expect.poll(spare).toEqual([0, 0, 0, 0])

  await refresh({ pageSize: { width: 540, height: 540 } })
  expect(sizes()).toEqual([['540px', '540px'], ['540px', '540px']])
})

it('keeps the one choice of which slide to show on a slide drawn before a read that failed is tried again', async () => {
  let away = true
  const deck: Deck = {
    saved: listed('One', 'Two'),
    changes: [edit(1, 's1', 's1-title')],
    // The edited slide is read on its own, first, and the read of the other fails.
    weights: { s1: 3 },
    drawings: {
      s1: retitled('s1'),
      get s2() {
        if (away) throw new Error('Google is away')
        return { drawing: slide([box('s2-title', 20, 20, 's2')]) }
      },
    },
  }
  const { doc, card } = await draw(deck)
  expect(card('s1').querySelectorAll('.views')).toHaveLength(1)

  away = false
  doc.querySelector<HTMLElement>('#error button')!.click()
  await expect.poll(() => card('s2')?.querySelector('.sheet [data-id="s2-title"]')?.textContent).toBe('s2')
  expect(card('s1').querySelectorAll('.views')).toHaveLength(1)
})

it('keeps the slides as they are drawn when they cannot be read again, and says so at their foot', async () => {
  const deck: Deck = { saved: listed('One', 'Two'), drawings: {} }
  const { doc, all, ask } = await draw(deck)
  const missed = doc.getElementById('missed')!
  expect(missed.hidden).toBe(true)

  await ask({ broken: true })
  await expect.poll(() => missed.hidden).toBe(false)
  expect(missed.textContent).toBe('This presentation could not be updatedTry again')
  expect([doc.getElementById('error'), doc.getElementById('page')!.hidden, all('.card .sheet > .stage')]).toEqual([null, false, [expect.anything(), expect.anything()]])
  // Beside the slide navigator, which is at the foot too, and above it in a frame too narrow for both.
  const [note, pager] = [missed, doc.getElementById('pager')!].map(element => () => element.getBoundingClientRect())
  await expect.poll(() => [note().bottom - pager().bottom, note().right < pager().left]).toEqual([0, true])
  frame!.style.width = '420px'
  await expect.poll(() => note().bottom < pager().top).toBe(true)

  // Read again when asked, and said no longer once they are.
  deck.broken = false
  missed.querySelector('button')!.click()
  expect(missed.hidden).toBe(true)
  await ask({ broken: true })
  await expect.poll(() => missed.hidden).toBe(false)
  await ask({ broken: false })
  await expect.poll(() => missed.hidden).toBe(true)
})

it('draws the slides it keeps as the reader comes near them after they cannot be read again', async () => {
  const { card, ask, doc } = await draw({ saved: listed(...Array.from({ length: 64 }, (_, n) => `Slide ${n + 1}`)), drawings: {} })
  expect(card('s64').querySelector('.sheet')!.classList.contains('wait')).toBe(true)
  await ask({ broken: true })
  await expect.poll(() => doc.getElementById('missed')!.hidden).toBe(false)

  card('s64').scrollIntoView()
  await expect.poll(() => card('s64').querySelector('.sheet')!.classList.contains('wait')).toBe(false)
})

it('keeps offering to read the deck again when a slide coming near cannot be read either', async () => {
  const deck: Deck = { saved: listed(...Array.from({ length: 64 }, (_, n) => `Slide ${n + 1}`)), drawings: {} }
  const { card, ask, doc, called } = await draw(deck)
  const missed = doc.getElementById('missed')!
  // The refresh after a change to the first slide fails, and so does the read of the last.
  await ask({ broken: true, changes: [edit(1, 's1', 's1-title')], drawings: { s1: retitled('s1') }, failDrawings: () => 'Google Slides did not answer.' })
  await expect.poll(() => missed.hidden).toBe(false)
  card('s64').scrollIntoView()
  await expect.poll(() => called('readSlideDrawings').some(([ids]) => (ids as string[]).includes('s64'))).toBe(true)
  await new Promise(done => setTimeout(done, 100))
  expect(missed.textContent).toBe('This presentation could not be updatedTry again')

  // Tried again, the deck is read again, with the change, and the last slide drawn.
  Object.assign(deck, { broken: false, failDrawings: undefined })
  missed.querySelector('button')!.click()
  await expect.poll(() => card('s1').querySelector('.sheet [data-id="s1-title"]')?.textContent).toBe('Edited')
  await expect.poll(() => card('s64').querySelector('.sheet')!.classList.contains('wait')).toBe(false)
})

it('reads the slides that come near while a read held back fails, and leaves those it failed for till it is asked again', async () => {
  // Slides this flat come near the view many at a time.
  const deck: Deck = { saved: listed(...Array.from({ length: 130 }, (_, n) => `Slide ${n + 1}`)), pageSize: { width: 720, height: 30 }, drawings: {} }
  const { card, doc, called, refresh } = await draw(deck)
  const missed = doc.getElementById('missed')!
  const waits = (id: string) => card(id).querySelector('.sheet')!.classList.contains('wait')
  const asked = (id: string) => called('readSlideDrawings').filter(([ids]) => (ids as string[]).includes(id)).length

  // The read of the slides near the 65th is held back, and fails once the reader has gone on to the 120th.
  const held = Promise.withResolvers<void>()
  deck.hold = held.promise
  card('s65').scrollIntoView()
  await expect.poll(() => asked('s65')).toBe(1)
  deck.hold = undefined
  card('s120').scrollIntoView()
  await new Promise(done => setTimeout(done, 100))
  expect(asked('s120')).toBe(0)
  held.reject(new Error('Google Slides did not answer.'))

  // The 120th is read and drawn with nothing more done by the reader.
  await expect.poll(() => waits('s120')).toBe(false)
  expect(missed.textContent).toBe('Some slides could not be readTry again')
  // Those it failed for are not read again as they come near.
  card('s65').scrollIntoView()
  await new Promise(done => setTimeout(done, 300))
  expect([asked('s65'), waits('s65')]).toEqual([1, true])
  // Asked to, it reads them.
  missed.querySelector('button')!.click()
  await expect.poll(() => waits('s65')).toBe(false)
  expect(asked('s65')).toBe(2)

  // And a refresh reads one it failed for since.
  deck.failDrawings = ids => ids.includes('s90') ? 'Google Slides did not answer.' : undefined
  card('s90').scrollIntoView()
  await expect.poll(() => asked('s90')).toBe(1)
  deck.failDrawings = undefined
  await new Promise(done => setTimeout(done, 300))
  expect([asked('s90'), waits('s90')]).toEqual([1, true])
  await refresh({})
  expect([asked('s90'), waits('s90')]).toEqual([2, false])
})

it('takes the reader to no change a refresh reads for the first time, there since the deck was opened', async () => {
  const touched = Array.from({ length: 60 }, (_, n) => `s${n + 1}`)
  const keeping = (ids: string[]) => ({ changes: ids.map(id => edit(Number(id.slice(1)), id, `${id}-title`)),
    drawings: Object.fromEntries(ids.map(id => [id, retitled(id)])) })
  const { doc, all, card, refresh } = await draw({ saved: listed(...touched.map(id => `Slide ${id.slice(1)}`)), ...keeping(touched) })
  // The 51st slide touched is not read with the deck, far below the view as it is, until the
  // change on the first is withdrawn, which brings it among the 50 read.
  expect(card('s51').querySelector('.sheet')!.classList.contains('wait')).toBe(true)
  const top = doc.scrollingElement!.scrollTop
  await refresh(keeping(touched.slice(1)))
  await expect.poll(() => card('s51').querySelector('.spot')).not.toBeNull()
  expect([all('.fresh'), doc.scrollingElement!.scrollTop]).toEqual([[], top])
})

it('steps through the slides as they are drawn when only some could be read again', async () => {
  // Two slides too large to read together, so each is read by itself.
  const deck: Deck = {
    saved: listed('One', 'Two'), changes: [edit(1, 's1', 's1-title'), edit(1, 's2', 's2-title')],
    drawings: { s1: retitled('s1'), s2: retitled('s2') }, weights: { s1: 2, s2: 2 },
  }
  const { doc, card, ask } = await draw(deck)
  const spot = card('s1').querySelector('.spot')

  // The first is read and drawn again, and the read of the second fails.
  await ask({ failDrawings: ids => ids[0] === 's2' ? 'Google Slides did not answer.' : undefined })
  await expect.poll(() => doc.getElementById('missed')!.hidden).toBe(false)
  expect(card('s1').querySelector('.spot')).not.toBe(spot)

  // The navigator stops at the ring now drawn on the first, not at the one that was.
  doc.querySelector<HTMLElement>('#nav button[aria-label="Next change"]')!.click()
  expect(doc.querySelector('.spot.here')).toBe(card('s1').querySelector('.spot'))
})

it('watches the size of a slide\'s stages no longer once the slide is gone', async () => {
  const deck: Deck = { saved: listed('One', 'Two'), drawings: {} }
  const { card, refresh } = await draw(deck)
  const stages = [card('s2').querySelector('.sheet'), ...frame!.contentDocument!.querySelectorAll('.film[data-slide="s2"] .mini')]
  const unobserve = vi.spyOn((frame!.contentWindow as Window & typeof globalThis).ResizeObserver.prototype, 'unobserve')

  await refresh({ saved: listed('One') })

  expect(stages).toHaveLength(2)
  expect(unobserve.mock.calls.map(([watched]) => watched)).toEqual(stages)
})

it('says so when a presentation has no slides, and offers to try again when it cannot be read', async () => {
  const { text, doc } = await draw({ saved: [], drawings: {} })
  expect(text('.empty')).toEqual(['This presentation has no slides.'])
  expect(doc.getElementById('outline')!.hidden).toBe(true)
  frame!.remove()

  const deck: Deck = { saved: listed('One'), drawings: {}, broken: true }
  const failed = await draw(deck)
  const error = failed.doc.querySelector<HTMLElement>('#error[role=alert]')!
  expect(error.textContent).toContain('The presentation is gone')
  expect(failed.all('.card')).toHaveLength(0)
  deck.broken = false
  error.querySelector('button')!.click()
  await expect.poll(() => failed.card('s1')?.querySelector('.sheet [data-id="s1-title"]')?.textContent).toBe('s1')
  expect(failed.doc.getElementById('error')).toBeNull()
})

it('goes to the slide its host names once a deck that could not be read is tried again', async () => {
  const deck: Deck = { saved: listed('One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'), drawings: {}, broken: true }
  const { doc, said } = await draw(deck, 1100, 700, 's5')
  deck.broken = false
  // Pressed as a reader presses it: a press on a deck not yet shown goes nowhere in it.
  for (const type of ['pointerdown', 'click']) doc.querySelector('#error button')!.dispatchEvent(new PointerEvent(type, { bubbles: true }))
  await expect.poll(() => said).toEqual([{ anchor: 's5', label: 'Slide 5' }])
})

it('leaves the reader on the slide they have gone to since, when the read its host sent it with answers last', async () => {
  let answer = () => {}
  const deck: Deck = { saved: listed('One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'), drawings: {} }
  // The first read waits, and a refresh starts the one that overtakes it.
  deck.late = () => new Promise<void>(done => {
    answer = done
    frame!.contentWindow!.postMessage({ type: 'refresh' }, '*')
  })
  const { said, go } = await draw(deck, 1100, 700, 's3')
  await expect.poll(() => said).toEqual([{ anchor: 's3', label: 'Slide 3' }])

  const fifth = { anchor: 's5', label: 'Slide 5' }
  expect(await go('s5')).toBe(true)
  expect(said.at(-1)).toEqual(fifth)
  answer()
  await new Promise(done => setTimeout(done, 300))
  expect(said.at(-1)).toEqual(fifth)
})

it.each([
  ['the spot its host sent it to', 's6#s6-title'],
  ['its first change', undefined],
])('leaves the reader where they have gone while a presentation is first read, not at %s', async (_, at) => {
  const held = Promise.withResolvers<void>()
  const drawn = draw({
    saved: listed('One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'),
    changes: [edit(1, 's6', 's6-title')], drawings: { s6: retitled('s6') }, hold: held.promise,
  }, 1100, 700, at)
  // The slides are shown, still to be drawn, and the reader scrolls on to the third.
  const doc = () => frame!.contentDocument
  await expect.poll(() => doc()?.querySelectorAll('.card').length).toBe(8)
  frame!.contentWindow!.dispatchEvent(new WheelEvent('wheel'))
  doc()!.querySelector('.card[data-slide="s3"]')!.scrollIntoView()
  held.resolve()
  const { said } = await drawn
  await new Promise(done => setTimeout(done, 500))
  expect([said.at(-1), doc()!.querySelector('.chosen')]).toEqual([{ anchor: 's3', label: 'Slide 3' }, null])
})

it('starts no scroll to its first change when its host names a slide that is there, which the scroll would carry it from', async () => {
  const scrolls: unknown[] = []
  const deck: Deck = {
    saved: listed('One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'),
    changes: [edit(1, 's5', 's5-title')],
    drawings: { s5: retitled('s5') },
    // Before the deck is read, every scroll the frame asks for is noted.
    late: async () => {
      const { prototype } = (frame!.contentWindow as Window & typeof globalThis).Element
      const scroll = prototype.scrollIntoView
      prototype.scrollIntoView = function (how?: boolean | ScrollIntoViewOptions) {
        scrolls.push(typeof how === 'object' && how.behavior)
        scroll.call(this, how)
      }
    },
  }
  const { doc, said } = await draw(deck, 1100, 700, 's1')
  const first = { anchor: 's1', label: 'Slide 1' }

  await expect.poll(() => said.at(-1)).toEqual(first)
  await new Promise(done => setTimeout(done, 500))
  expect([said.at(-1), doc.scrollingElement!.scrollTop, scrolls.includes('smooth')]).toEqual([first, 0, false])
})

it('tells its host of no slide that only a change adds', async () => {
  const saved = listed('One', 'Two', 'Three', 'Four', 'Five', 'Six')
  const { said, go } = await draw({
    saved,
    slides: [...saved.slice(0, 2), { ...saved[0], id: 'new', title: 'Added' }, ...saved.slice(2)].map((info, index) => ({ ...info, index })),
    changes: [{ id: 1, type: 'createSlide', slideIds: ['new'], layoutId: 'l', newSlideId: 'new' }],
    drawings: { new: { drawing: slide([box('n', 20, 20, 'Added')]), saved: null } },
  }, 1100, 700, 's2')

  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's2', label: 'Slide 2' })
  // It goes there when sent, and has nowhere to tell its host of while there.
  expect(await go('new')).toBe(true)
  await expect.poll(() => said.at(-1)).toBeNull()
})

it('picks nothing a slide takes from its master, and nothing on a slide still to be added', async () => {
  const [a] = listed('Alpha')
  const { card, said, go, doc } = await draw({
    saved: [a],
    slides: [a, { ...a, id: 'new', title: 'Added', index: 1 }],
    shared: [[{ ...box('brand', 420, 300, 'Brand'), from: 'master' }]],
    changes: [{ id: 1, type: 'createSlide', slideIds: ['new'], layoutId: 'l', newSlideId: 'new' }],
    drawings: {
      s1: { drawing: { ...slide([box('own', 20, 20, 'Own')]), behind: [0] } },
      new: { drawing: slide([box('n', 20, 20, 'Added')]), saved: null },
    },
  }, 1100, 700, 's1')
  const drawn = (slide: string, id: string) => card(slide).querySelector<HTMLElement>(`.sheet [data-id="${id}"]`)!
  const first = { anchor: 's1', label: 'Slide 1' }
  await expect.poll(() => said.at(-1)).toEqual(first)

  // What the master draws is not the slide's to edit: a click on it picks none, as one on the
  // slide itself, and its host sends the reader to the slide alone.
  drawn('s1', 'own').click()
  expect(said.at(-1)).toEqual({ anchor: 's1#own', label: 'Slide 1 › “Own”', context: 'Own' })
  drawn('s1', 'brand').click()
  expect([said.at(-1), doc.querySelector('.chosen')]).toEqual([first, null])
  expect(await go('s1#brand')).toBe(true)
  expect([said.at(-1), doc.querySelector('.chosen')]).toEqual([first, null])
  // Nor is anything on a slide a change adds, which is no spot to tell of yet.
  drawn('new', 'n').click()
  expect(await go('new#n')).toBe(true)
  expect(doc.querySelector('.chosen')).toBeNull()
  expect(said.some(focus => focus?.anchor.includes('#n'))).toBe(false)
})

it('tells the slide its host or the filmstrip led to, though the deck is too short to bring it to the top', async () => {
  const { doc, card, said, go } = await draw({
    saved: listed('One', 'Two', 'Three'),
    drawings: { s1: { drawing: slide([box('s1-title', 20, 20, 's1')]) } },
  }, 1100, 2400)
  const second = { anchor: 's2', label: 'Slide 2' }
  const drawn = () => card('s1').querySelector<HTMLElement>('.sheet [data-id="s1-title"]')!
  await expect.poll(() => !!drawn()).toBe(true)

  // Not the last slide, which the foot of the deck would tell of, nor the element picked before.
  drawn().click()
  expect(await go('s2')).toBe(true)
  expect([said.at(-1), doc.querySelector('.chosen')]).toEqual([second, null])
  drawn().click()
  doc.querySelectorAll<HTMLElement>('.film')[1].click()
  expect([said.at(-1), doc.querySelector('.chosen')]).toEqual([second, null])
  // Once the reader scrolls on, they are where the view rests.
  doc.defaultView!.dispatchEvent(new WheelEvent('wheel'))
  doc.scrollingElement!.scrollTop = 0
  doc.defaultView!.dispatchEvent(new Event('scroll'))
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1' })
})

it('tells the slide of a change the reader goes to by its name, though nothing scrolls', async () => {
  const { card, said } = await draw({ saved: listed('One', 'Two', 'Three'), changes: [edit(1, 's3', 's3-title')], drawings: { s3: retitled('s3') } }, 1100, 2400)
  const third = { anchor: 's3', label: 'Slide 3' }
  expect(said.at(-1)).not.toEqual(third)

  card('s3').querySelector<HTMLElement>('.change')!.click()
  expect(said.at(-1)).toEqual(third)
})

it('keeps the slide it led to at the top when a refresh takes away the slides before it', async () => {
  const six = listed('One', 'Two', 'Three', 'Four', 'Five', 'Six')
  const { doc, card, said, go, refresh } = await draw({ saved: six, drawings: {} })
  // Once the filmstrip has opened, which narrows the slides.
  await Promise.all(doc.getAnimations().map(animation => animation.finished))
  const top = () => Math.round(card('s5').getBoundingClientRect().top)
  expect(await go('s5')).toBe(true)
  const led = top()

  await refresh({ saved: six.slice(2) })
  expect([said.at(-1), top()]).toEqual([{ anchor: 's5', label: 'Slide 3' }, led])
})

it('tells its host the slide the reader is on, and goes to one its host names', async () => {
  // Its host sends it to the slide the reader left, which it opens on, not on its first change.
  const { doc, all, card, said, go } = await draw({
    saved: listed('One', 'Two', 'Three', 'Four', 'Five', 'Six'),
    changes: [edit(1, 's1', 's1-title')],
    drawings: { s1: { ...retitled('s1'), saved: slide([box('s1-title', 20, 20, 's1'), box('s1-old', 300, 200, 'Old')]) }, s2: { drawing: slide([
      box('s2-title', 20, 20, 's2'), box('s2-blank', 300, 200),
      box('s2-spill', 420, 20, 'Spilt', { bounds: { x: 420, y: 20, width: 200, height: 4 } }),
    ]) } },
  }, 1100, 700, 's3')
  const top = (slide: number) => Math.round(all('.card')[slide].getBoundingClientRect().top)
  const third = { anchor: 's3', label: 'Slide 3' }

  await expect.poll(() => said.at(-1)).toEqual(third)
  // The scroll to the first change, which a deck opens with, has not carried it off.
  await new Promise(done => setTimeout(done, 500))
  expect([said.at(-1), top(2) < 700 / 3]).toEqual([third, true])

  expect(await go('s2')).toBe(true)
  const second = { anchor: 's2', label: 'Slide 2' }
  expect(said.at(-1)).toEqual(second)
  // An element the reader clicks is told after its slide, by its ID and its text, and is ringed
  // until a click on the slide itself lets it go.
  const title = { anchor: 's2#s2-title', label: 'Slide 2 › “s2”', context: 's2' }
  const drawn = () => card('s2').querySelector<HTMLElement>('.sheet [data-id="s2-title"]')!
  drawn().click()
  expect([said.at(-1), drawn().matches('.chosen')]).toEqual([title, true])
  // One with no text is told by what it is.
  card('s2').querySelector<HTMLElement>('.sheet [data-id="s2-blank"]')!.click()
  expect([said.at(-1), drawn().matches('.chosen')]).toEqual([{ anchor: 's2#s2-blank', label: 'Slide 2 › Shape' }, false])
  // The frame is over what the element draws, as a change's ring is: text that spills from a
  // box too small for it is framed with it.
  const framed = () => card('s2').querySelector('.marks .pick')?.getBoundingClientRect()
  const spilling = card('s2').querySelector<HTMLElement>('.sheet [data-id="s2-spill"]')!
  spilling.click()
  const words = spilling.querySelector('p > *')!.getBoundingClientRect()
  expect([words.bottom > spilling.getBoundingClientRect().bottom, framed()!.bottom >= words.bottom]).toEqual([true, true])
  card('s2').querySelector<HTMLElement>('.sheet .stage')!.click()
  expect([said.at(-1), framed()]).toEqual([second, undefined])
  // Its host sends it back to the element, and to the slide of one that is gone.
  expect(await go('s2#s2-title')).toBe(true)
  expect(said.at(-1)).toEqual(title)
  expect(await go('s2#gone')).toBe(true)
  expect(said.at(-1)).toEqual(second)
  // An element a pending change wrote in is told as not yet approved, and by what it is, not by
  // its words. As saved it is told as Google Slides has it.
  const first = (view: string) => {
    [...card('s1').querySelectorAll<HTMLElement>('.views button')].find(button => button.textContent === view)?.click()
    // The slide as it was drawn fades out under the one that takes its place.
    ;[...card('s1').querySelectorAll<HTMLElement>('.sheet [data-id="s1-title"]')].at(-1)!.click()
    return said.at(-1)
  }
  expect(first('With changes')).toEqual(
    { anchor: 's1#s1-title', label: 'Slide 1 › Shape', context: '(shown with changes not yet approved)\nEdited' })
  expect(first('As saved')).toEqual({ anchor: 's1#s1-title', label: 'Slide 1 › “s1”', context: 's1' })
  // It stays picked through a switch to the other copy of its slide, which draws it too.
  card('s1').querySelector<HTMLElement>('.views button[aria-pressed="false"]')!.click()
  expect(said.at(-1)).toEqual({ anchor: 's1#s1-title', label: 'Slide 1 › Shape', context: '(shown with changes not yet approved)\nEdited' })
  // One a pending change deletes is still there to be asked about, and is told as going.
  ;[...card('s1').querySelectorAll<HTMLElement>('.sheet [data-id="s1-old"]')].at(-1)!.click()
  expect(said.at(-1)).toEqual({ anchor: 's1#s1-old', label: 'Slide 1 › “Old”, being deleted', context: 'Old' })
  // A step to a change leads to its slide, in place of what was picked, though both show.
  doc.querySelector<HTMLElement>('#nav button[aria-label="Next change"]')!.click()
  expect([said.at(-1), doc.querySelector('.chosen')]).toEqual([{ anchor: 's1', label: 'Slide 1' }, null])
  ;[...card('s1').querySelectorAll<HTMLElement>('.sheet .stage')].at(-1)!.click()
  // The reader's own move is told too.
  frame!.contentWindow!.scrollTo(0, 0)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1' })

  // A slide that is not there leaves the reader where they are.
  expect(await go('s9')).toBe(false)
  expect(top(0)).toBeGreaterThanOrEqual(0)
})

it('tells a shape picked by the text it holds: a line for each paragraph, and none of the bullets drawn before them', async () => {
  const look = { fontFamily: 'Arial', fontSize: 18, fontWeight: 400, color: '#000000' }
  // Two paragraphs, the first in runs of two looks, which part none of its words.
  const shape = (id: string, y: number, last: string, more: object = {}) => box(id, 20, y, undefined, {
    bounds: { x: 20, y, width: 400, height: 120 },
    text: [{ runs: [run('Bud'), run('get', { fontWeight: 700 })], ...more }, { runs: [run(last)], ...more }],
  })
  const { card, said } = await draw({
    saved: listed('Plan'),
    drawings: { s1: { drawing: slide([
      shape('listed', 20, 'Forecast', { bullet: { ...look, glyph: '●' }, indentStart: 40, indentFirstLine: 20, spaceBelow: 12 }),
      shape('plain', 200, 'Fore\u000bcast'),
    ]) } },
  })
  const told = (id: string) => {
    card('s1').querySelector<HTMLElement>(`.sheet [data-id="${id}"]`)!.click()
    return said.at(-1)?.context
  }

  expect(card('s1').querySelector('.sheet [data-id="listed"] .bullet')!.textContent).toBe('●')
  // A line its paragraph breaks is a line of it too.
  expect([told('listed'), told('plain')]).toEqual(['Budget\nForecast', 'Budget\nFore\ncast'])
})

it('opens again at the last slide it was on, though that slide has since grown too large to draw', async () => {
  const deck: Deck = { saved: listed('One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight'), drawings: {} }
  const before = await draw(deck, 1100, 700, 's8')
  await expect.poll(() => before.said.at(-1)).toEqual({ anchor: 's8', label: 'Slide 8' })
  frame!.remove()

  // Its host sends it to the spot it told, where the slide is now named by its title alone.
  const { card, said } = await draw({ ...deck, weights: { s8: 4 } }, 1100, 700, 's8')
  expect(card('s8').classList.contains('listed')).toBe(true)
  await new Promise(done => setTimeout(done, 500))
  expect(said.map(focus => focus?.anchor)).toEqual(said.map(() => 's8'))
  expect(said.at(-1)).toEqual({ anchor: 's8', label: 'Slide 8' })
})

it('keeps an element picked through the scroll to a change that arrives, and tells no text selected off the slides', async () => {
  const saved = listed('One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight')
  const { doc, card, said, refresh } = await draw({ saved, drawings: {} }, 1100, 700, 's1')
  const view = frame!.contentWindow!
  const drawn = () => card('s1').querySelector<HTMLElement>('.sheet [data-id="s1-title"]')!
  const title = { anchor: 's1#s1-title', label: 'Slide 1 › “s1”', context: 's1' }
  // Picked as a reader does, with the pointer: the scroll that opened the deck is theirs no longer.
  drawn().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))
  drawn().click()
  expect(said.at(-1)).toEqual(title)

  // A change that arrives on a slide far below is scrolled to, which is not the reader moving on.
  await refresh({
    slides: saved.map(info => info.id === 's8' ? { ...info, title: 'Renamed' } : info),
    changes: [edit(1, 's8', 's8-title')], drawings: { s8: retitled('s8') },
  })
  await expect.poll(() => view.scrollY).toBeGreaterThan(1000)
  await new Promise(done => setTimeout(done, 500))
  expect([said.at(-1), drawn().matches('.chosen')]).toEqual([title, true])
  // Nor is the reader's first move from there, with the element out of view already.
  const below = view.scrollY
  view.dispatchEvent(new WheelEvent('wheel'))
  view.scrollBy(0, -5)
  await new Promise(done => setTimeout(done, 200))
  expect([said.at(-1), drawn().matches('.chosen')]).toEqual([title, true])
  // Their scrolling on from it once it is back in view is.
  view.scrollTo(0, 0)
  await expect.poll(() => view.scrollY).toBe(0)
  await new Promise(done => view.requestAnimationFrame(done))
  expect(drawn().matches('.chosen')).toBe(true)
  view.scrollTo(0, below)
  await expect.poll(() => doc.querySelector('.chosen')).toBeNull()
  const eighth = { anchor: 's8', label: 'Slide 8' }
  await expect.poll(() => said.at(-1)).toEqual(eighth)

  // Over a slide its title is written as the changes leave it, with no mark on it: text
  // selected there is none to tell. Text selected on the slide is, as not yet approved.
  const selection = view.getSelection()!
  selection.selectAllChildren(card('s8').querySelector('header .title')!)
  expect(selection.toString()).toBe('Renamed')
  await new Promise(done => setTimeout(done, 300))
  expect(said.at(-1)).toEqual(eighth)
  selection.selectAllChildren(card('s8').querySelector('.sheet [data-id="s8-title"]')!)
  await expect.poll(() => said.at(-1)).toEqual({ ...eighth, context: '(shown with changes not yet approved)\nEdited' })
})

it('picks an element its host sent it to as its slide is drawn, unless the reader has gone elsewhere since', async () => {
  const saved = listed(...Array.from({ length: 64 }, (_, n) => `Slide ${n + 1}`))
  const { doc, card, film, said, go, refresh } = await draw({ saved, drawings: {} })
  const chosen = () => doc.querySelector<HTMLElement>('.chosen')?.dataset.id
  /** Sends it to each of `spots`, and then does `next`, while the slides a change to `slide` has drawn are being read. */
  const sentTo = async (slide: string, spots: string[] = [], next = () => {}) => {
    const held = Promise.withResolvers<void>()
    const read = refresh({ hold: held.promise, changes: [edit(1, slide, `${slide}-title`)], drawings: { [slide]: retitled(slide) } })
    await expect.poll(() => card(slide).classList.contains('listed')).toBe(false)
    for (const spot of spots) expect(await go(spot)).toBe(true)
    next()
    held.resolve()
    await read
  }
  // One on a slide not read with the deck is picked once the slide is read and drawn.
  expect(await go('s52#s52-title')).toBe(true)
  await expect.poll(chosen).toBe('s52-title')
  // Nor is one on a slide being read, once the host has sent the reader on from it.
  await sentTo('s56', ['s55#s55-title', 's2'])
  expect(chosen()).toBeUndefined()
  // Or once the reader has gone on themselves, as by the slides listed at its side.
  await sentTo('s62', ['s61#s61-title'], () => {
    for (const type of ['pointerdown', 'click']) film('s2').dispatchEvent(new PointerEvent(type, { bubbles: true }))
  })
  expect(chosen()).toBeUndefined()
  await sentTo('s60', ['s59#s59-title'])
  await expect.poll(() => [chosen(), said.at(-1)?.anchor]).toEqual(['s59-title', 's59#s59-title'])
  // Sent to an element no longer on its slide, it lets go of the one picked on another.
  expect(await go('s50#s50-gone')).toBe(true)
  await expect.poll(() => [chosen(), said.at(-1)?.anchor]).toEqual([undefined, 's50'])
})

it('lets a line picked go when the line is scrolled out of view, not when the corner of its slide is', async () => {
  const rule: Piece = { id: 'rule', bounds: { x: 0, y: 0, width: 100, height: 0 }, kind: 'line', start: { x: 20, y: 380 }, end: { x: 220, y: 380 }, stroke: { color: '#e25447', weight: 3 } }
  const { doc, card } = await draw({ saved: listed('One', 'Two', 'Three', 'Four'), drawings: { s1: { drawing: slide([rule]) } } })
  const view = frame!.contentWindow!
  const line = card('s1').querySelector<SVGElement>('.sheet svg[data-id="rule"]')!
  const stroke = () => line.firstElementChild!.getBoundingClientRect()
  const to = async (top: number) => {
    view.scrollTo(0, top)
    await expect.poll(() => view.scrollY).toBe(top)
    await new Promise(done => view.requestAnimationFrame(() => view.requestAnimationFrame(done)))
  }
  // As a reader does, with the pointer.
  const pick = () => {
    for (const type of ['pointerdown', 'click']) line.firstElementChild!.dispatchEvent(new PointerEvent(type, { bubbles: true }))
    expect(line.matches('.chosen')).toBe(true)
  }
  // The line is drawn low on its slide, from a drawing no bigger than a point at the slide's corner.
  const low = Math.round(stroke().top - line.getBoundingClientRect().top)
  expect(low).toBeGreaterThan(200)
  pick()
  // The slide's corner leaves the view, the line still in it: the reader has not moved on.
  const corner = Math.round(view.scrollY + line.getBoundingClientRect().bottom)
  await to(corner + 100)
  expect([line.getBoundingClientRect().bottom < 0, stroke().top > 0, line.matches('.chosen')]).toEqual([true, true, true])
  await to(corner + low + 100)
  expect(doc.querySelector('.chosen')).toBeNull()
  // Picked with the corner out of view already, it is let go in the same way.
  await to(corner + 100)
  pick()
  await to(corner + low + 100)
  expect(doc.querySelector('.chosen')).toBeNull()
})

it('tells text selected in a slide\'s notes with that slide, though the view is on another', async () => {
  const saved = listed('One', 'Two')
  saved[1].hasSpeakerNotes = true
  const { card, said } = await draw({ saved, drawings: { s2: { drawing: slide([box('s2-title', 20, 20, 's2')], 'Mind the gap') } } }, 1100, 700, 's1')
  const first = { anchor: 's1', label: 'Slide 1' }
  await expect.poll(() => said.at(-1)).toEqual(first)

  const selection = frame!.contentWindow!.getSelection()!
  selection.selectAllChildren(card('s2').querySelector('.notes > div')!)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's2', label: 'Slide 2', context: 'Mind the gap' })
  selection.removeAllRanges()
  await expect.poll(() => said.at(-1)).toEqual(first)
})

it('lets go of text selected for a step to a change, the filmstrip or a change\'s name, and tells the slide led to', async () => {
  const saved = listed('One', 'Two', 'Three')
  saved[0].hasSpeakerNotes = true
  const { doc, card, said } = await draw({
    saved, changes: [edit(1, 's2', 's2-title')],
    drawings: { s1: { drawing: slide([box('s1-title', 20, 20, 's1')], 'Old notes') }, s2: retitled('s2') },
  }, 1100, 2400, 's1')
  const selection = frame!.contentWindow!.getSelection()!
  const select = async () => {
    selection.selectAllChildren(card('s1').querySelector('.notes > div')!)
    await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1', context: 'Old notes' })
  }

  await select()
  doc.querySelector<HTMLElement>('#nav button[aria-label="Next change"]')!.click()
  expect([said.at(-1), selection.isCollapsed]).toEqual([{ anchor: 's2', label: 'Slide 2' }, true])
  await select()
  doc.querySelectorAll<HTMLElement>('.film')[2].click()
  expect([said.at(-1), selection.isCollapsed]).toEqual([{ anchor: 's3', label: 'Slide 3' }, true])
  await select()
  card('s2').querySelector<HTMLElement>('.change')!.click()
  expect([said.at(-1), selection.isCollapsed]).toEqual([{ anchor: 's2', label: 'Slide 2' }, true])
})

it('tells the slide clicked, of two in view, when the click picks nothing or lets go of what was picked there', async () => {
  const { card, said } = await draw({
    saved: listed('One', 'Two'), drawings: { s2: { drawing: slide([box('s2-title', 20, 20, 's2')]) } },
  }, 490, 900)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1' })
  const sheet = card('s2').querySelector<HTMLElement>('.sheet')!
  sheet.querySelector<HTMLElement>('[data-id="s2-title"]')!.click()
  expect(said.at(-1)).toEqual({ anchor: 's2#s2-title', label: 'Slide 2 › “s2”', context: 's2' })
  sheet.click()
  expect(said.at(-1)).toEqual({ anchor: 's2', label: 'Slide 2' })
  // And with nothing picked before it.
  card('s1').querySelector<HTMLElement>('.sheet')!.click()
  expect(said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1' })
  sheet.click()
  expect(said.at(-1)).toEqual({ anchor: 's2', label: 'Slide 2' })
})

it('tells the slide the view is on once a slide clicked leaves the view, though the view has stayed on its slide', async () => {
  const { card, said } = await draw({ saved: listed('One', 'Two', 'Three'), drawings: {} }, 490, 300)
  const view = frame!.contentWindow!
  const to = async (top: number) => {
    view.scrollTo(0, top)
    await expect.poll(() => view.scrollY).toBe(top)
    await new Promise(done => view.requestAnimationFrame(() => view.requestAnimationFrame(done)))
  }
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1' })
  // The second slide just shows at the foot of the view, which is still on the first.
  const below = Math.ceil(card('s2').getBoundingClientRect().top - view.innerHeight)
  expect(below).toBeGreaterThan(0)
  await to(below + 20)
  card('s2').querySelector<HTMLElement>('.sheet')!.click()
  expect(said.at(-1)).toEqual({ anchor: 's2', label: 'Slide 2' })
  await to(0)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1' })
})

it('lets go of text selected and of the element picked at a step to another slide, and tells the slide the view comes to', async () => {
  const saved = listed(...Array.from({ length: 10 }, (_, n) => `Slide ${n + 1}`))
  saved[0].hasSpeakerNotes = true
  const { doc, card, said, go } = await draw({ saved, drawings: { s1: { drawing: slide([box('s1-title', 20, 20, 's1')], 'Old notes') } } }, 490, 900, 's1')
  const pager = doc.getElementById('pager')!
  const [previous, next] = [...pager.querySelectorAll<HTMLElement>('button')]
  const on = (n: number) => ({ anchor: `s${n}`, label: `Slide ${n}` })
  const selection = frame!.contentWindow!.getSelection()!
  await expect.poll(() => said.at(-1)).toEqual(on(1))

  // Text selected in the notes of the slide stepped from.
  selection.selectAllChildren(card('s1').querySelector('.notes > div')!)
  await expect.poll(() => said.at(-1)).toEqual({ ...on(1), context: 'Old notes' })
  next.click()
  await expect.poll(() => said.at(-1)).toEqual(on(2))
  expect(selection.isCollapsed).toBe(true)

  // An element picked on the slide after the one stepped to, which is still in view there.
  card('s4').querySelector<HTMLElement>('.sheet [data-id="s4-title"]')!.click()
  expect(said.at(-1)).toEqual({ anchor: 's4#s4-title', label: 'Slide 4 › “s4”', context: 's4' })
  next.click()
  await expect.poll(() => said.at(-1)).toEqual(on(3))
  expect(doc.querySelector('.chosen')).toBeNull()

  // From a slide its host sent it to, two steps on, and one on and back at once.
  expect(await go('s5')).toBe(true)
  expect(said.at(-1)).toEqual(on(5))
  next.click()
  next.click()
  await expect.poll(() => said.at(-1)).toEqual(on(7))
  next.click()
  previous.click()
  await new Promise(done => setTimeout(done, 500))
  expect([pager.getAttribute('aria-label'), said.at(-1)]).toEqual(['Slide 7 of 10', on(7)])
})

it('tells text selected in notes a pending change rewrites as they will read, as not yet approved', async () => {
  const drawn = (id: string, notes: string) => slide([box(`${id}-title`, 40, 30, id)], notes)
  const { card, said } = await draw({
    saved: listed('One', 'Two'),
    changes: [edit(4, 's1', 's1-title'), edit(5, 's2', 's2-title')],
    drawings: {
      s1: { saved: drawn('s1', 'Send to Alice.'), drawing: drawn('s1', 'Send to Carol.') },
      s2: { saved: drawn('s2', 'Do not send.'), drawing: drawn('s2', 'Do send.') },
    },
  })
  const unsaved = '(shown with changes not yet approved)\n'
  const selection = frame!.contentWindow!.getSelection()!
  // Without the words the change takes away, which are none to select.
  selection.selectAllChildren(card('s1').querySelector('.notes > div')!)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1', context: `${unsaved}Send to Carol.` })
  // Also where it only takes words away.
  selection.selectAllChildren(card('s2').querySelector('.notes > div')!)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's2', label: 'Slide 2', context: `${unsaved}Do send.` })
})

it('tells text selected in a slide\'s notes by a triple click, which ends at the start of the slide after it', async () => {
  const saved = listed('One', 'Two')
  saved[0].hasSpeakerNotes = true
  const { card, said } = await draw({ saved, drawings: { s1: { drawing: slide([box('s1-title', 20, 20, 's1')], 'Mind the gap') } } }, 1100, 700, 's1')
  const view = frame!.contentWindow!
  const range = view.document.createRange()
  range.setStart(card('s1').querySelector('.notes > div')!, 0)
  range.setEnd(card('s2'), 0)
  view.getSelection()!.addRange(range)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1', context: 'Mind the gap' })
})

it('lets go of text selected when its host sends it to another slide', async () => {
  const saved = listed('One', 'Two')
  saved[0].hasSpeakerNotes = true
  const { card, said, go } = await draw({ saved, drawings: { s1: { drawing: slide([box('s1-title', 20, 20, 's1')], 'Mind the gap') } } }, 1100, 700, 's1')
  const selection = frame!.contentWindow!.getSelection()!
  selection.selectAllChildren(card('s1').querySelector('.notes > div')!)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's1', label: 'Slide 1', context: 'Mind the gap' })

  expect(await go('s2')).toBe(true)
  await expect.poll(() => said.at(-1)).toEqual({ anchor: 's2', label: 'Slide 2' })
  expect(selection.isCollapsed).toBe(true)
})
