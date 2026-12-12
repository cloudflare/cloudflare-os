// The Google Slides preview (GooglePresentationGatekeeperImpl.getGadgetUi()): gadget-format client
// code that runs in the gadget UI frame, whose page starts it with main(gadget, host), at the end of
// this file. There `gadget` is a GooglePresentationSession rather than a gadget server.
// The gatekeeper imports it as text through client.txt, a symlink to this file, and returns it
// with slide.js and shapes.js, which draw one slide, and ui/chrome.js, which the previews of this
// gatekeeper share.
//
// Everything the presentation says is set as text or built node by node. Nothing from it is parsed
// as HTML into this document. A link is followed only from a slide drawn as Google Slides has it
// saved: text of a pending change is not yet approved.

import {
  dataUrl, flash, fontReader, leaveOutline, lift, lineIcon, linkOriginal, loadOnRefresh, make, markChanges, miss, motion, onReaderMove,
  outline, outlineList, outOfView, page, partNavigator, picking, press, quote, reportSpot, segmented, setOutline,
  showError, showLoading, showPage, showStale, status, takesIn, SYSTEM_FONT,
} from './ui/chrome.js';
import { boxOf, drawSlide, slideStyles, LINE_HEIGHT } from './slide.js';

// The session main() is handed, which every read below goes through.
let gadget;
// Tells the host where the reader is, once main() has one to tell.
let saySpot = () => {};
// The element the reader picked on a slide, and the one the host sent this to on a slide still
// being read, as `{ slide, id }`.
let picker = { node: () => undefined };
let sent;
const drawnAs = id => `[data-id="${CSS.escape(id)}"]`;
// The element `node` draws, of its slide as that is drawn large.
const elementOf = node => cards.get(node.closest('[data-slide]').dataset.slide)
  ?.stages[0]?.[1].elements.find(found => found.id === node.dataset.id);
// What a click on `target` picks: an element of a slide as it is drawn large. None of a slide
// still to be added, which is no spot a host is told of, and none the slide takes from its layout
// or its master, which is not the slide's to edit.
function pickable(target) {
  const node = target?.closest('.card:not(.added) .sheet [data-id]');
  return node && !elementOf(node)?.from ? node : undefined;
}
// What is drawn of a pending change's own: an element it adds or changes, a slide it adds, and
// the words it adds to the notes or takes from them.
const UNSAVED = '.unsaved, .card.added, ins, .notes del';

// How many slides are read with the deck, the rest as they come near the view; how many are drawn
// at most, those far from the view making room for those near it; and how many are read at once.
const FIRST_READ = 50;
const MAX_DRAWN = 100;
const BATCH = 10;
// How much picture data is held at once, as data: URL text. Most decks fit whole.
const MAX_PICTURE_CHARS = 32 * 2 ** 20;
// How many pictures are read at once: three load a slide's in about half the time one does.
const MAX_CONCURRENT_READS = 3;
// How long the first drawing of a slide waits for its fonts before it is drawn without them.
const FONT_WAIT_MS = 2500;
// How far down the frame a slide stepped to is put, under the buttons that float at its top.
const HEAD = 52;

const styleSheet = document.createElement('style');
styleSheet.textContent = `
  :root { --width: 960px; }
  /* The buttons that float at the top have the desk behind them, never a slide. */
  body::before { content: ''; position: fixed; z-index: 1; inset: 0 0 auto; height: 52px;
    background: linear-gradient(var(--desk) 80%, transparent); pointer-events: none; }
  #page { box-sizing: border-box; max-width: var(--width); margin: 0 auto 120px; padding: 46px 16px 0;
    overflow-x: clip; animation: arrive .25s ease-out; }
  #page > .ghost { max-width: 100%; }
  .empty { margin: 96px 0; text-align: center; font-size: 13px; color: var(--dim); }
  .card { margin: 0 0 30px; scroll-margin-top: ${HEAD}px; }
  /* Room under the last slide, so that it too scrolls up to where a slide is the one being read:
     under the sheet of one named by its title alone, which stays as tall as its title. */
  .card:not(.listed):last-child { min-height: 67vh; }
  #page:has(> .card.listed:last-child) { padding-bottom: 67vh; }
  /* Over each slide, in the Workshop's type: its number, its title, what happens to it, and which
     copy of it is shown. */
  .card > header, .changes, .notes > b, .empty { font-family: var(--ui); -webkit-font-smoothing: antialiased; }
  .card > header { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; min-height: 28px;
    margin-bottom: 8px; font-size: 12.5px; color: var(--dim); }
  .no { display: grid; flex: none; place-items: center; box-sizing: border-box; min-width: 22px;
    height: 22px; padding: 0 6px; border-radius: 999px; color: var(--dim);
    font-weight: 500; font-variant-numeric: tabular-nums; }
  .title { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    color: var(--ink); font-size: 13px; font-weight: 600; }
  .tags { display: flex; flex: none; gap: 6px; }
  .tags:empty { display: none; }
  .tag { display: flex; align-items: center; gap: 4px; padding: 0 8px; border-radius: 999px;
    background: var(--chip); color: var(--dim); font-size: 11.5px; font-weight: 500; line-height: 20px; white-space: nowrap; }
  .tag.added { background: var(--mark); color: var(--mark-ink); }
  .tag.changed { background: var(--edit); color: var(--edit-ink); }
  .tag.gone { background: var(--gone); color: var(--gone-ink); }
  /* The slide as it will be, or as it is saved. */
  .card .views { margin-left: auto; }

  /* A slide lies on the desk as a page does, and keeps its own colors on either desk. */
  .frame { position: relative; aspect-ratio: var(--ratio); --ring: var(--mark-ink); --halo: var(--mark); }
  .card.gone .frame { --ring: var(--gone-ink); --halo: var(--gone); }
  .sheet { position: absolute; inset: 0; overflow: hidden; border-radius: 2px; background-color: #fff;
    box-shadow: var(--paper); transition: box-shadow .2s ease-out; }
  .card:is(.added, .gone) .sheet { box-shadow: 0 0 0 2px var(--ring), 0 0 0 6px var(--halo), var(--paper); }
  .wait.far { animation: none; }
  .card.gone .stage, .film.gone .stage { opacity: .45; filter: grayscale(1); }
  .stage.first { animation: arrive .3s ease-out; }
  /* One view of the slide fades in over the other. */
  .stage.over { animation: over .18s ease-out; }
  @keyframes over { from { opacity: 0; } }

  /* What a pending change touches: ringed where it is and numbered, and named under the slide,
     where a name covers nothing. The rings are on the slide, so they keep one color on either
     desk, with a pale edge that shows on a dark slide. */
  .marks { position: absolute; inset: 0; pointer-events: none; --spot: #188038; --lost: #d93025; --edited: #8430ce; }
  .spot { position: absolute; box-sizing: content-box; margin: -5px; padding: 3.5px; min-width: 4px;
    min-height: 4px; border: 1.5px solid var(--spot); border-radius: 6px; color: var(--spot);
    box-shadow: 0 0 0 1px rgb(255 255 255 / .75), 0 0 0 4px color-mix(in srgb, currentColor 16%, transparent);
    transition: left .2s ease-out, top .2s ease-out, width .2s ease-out, height .2s ease-out, box-shadow .2s ease-out;
    animation: arrive .3s ease-out .1s backwards; }
  .spot { --glow: var(--spot); }
  .spot.gone { border-style: dashed; border-color: var(--lost); color: var(--lost); --glow: var(--lost);
    background: color-mix(in srgb, currentColor 6%, transparent); }
  .spot.edit { border-color: var(--edited); color: var(--edited); --glow: var(--edited); }
  .spot.off { visibility: hidden; }
  .spot > i, .change > i { display: grid; flex: none; place-items: center; box-sizing: border-box;
    min-width: 15px; height: 15px; padding: 0 4px; border-radius: 999px; color: #fff; font-size: 9.5px;
    font-style: normal; font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1; }
  /* The number rides the ring's corner, outside what it rings. */
  .spot > i { position: absolute; top: -9px; left: -9px; background: var(--spot);
    box-shadow: 0 0 0 1.5px rgb(255 255 255 / .9); }
  .spot.gone > i { background: var(--lost); }
  .spot.edit > i { background: var(--edited); }
  /* The frame round what the reader picked: a change's ring, dashed and faintly tinted. */
  .spot.pick { --spot: #1a73e8; border-style: dashed; animation: choose .2s ease-out;
    background: color-mix(in srgb, currentColor 5%, transparent); }
  .spot.lit { box-shadow: 0 0 0 1px rgb(255 255 255 / .75), 0 0 0 7px color-mix(in srgb, currentColor 32%, transparent); }
  .changes { display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 0; padding: 0; list-style: none; }
  /* Each named under the slide: a quiet pill, its number in the color of its ring. */
  .change { display: flex; align-items: center; gap: 7px; padding: 3px 10px 3px 4px; border: 0;
    border-radius: 999px; background: var(--page); box-shadow: 0 0 0 1px var(--hair); color: var(--ink);
    font-size: 12px; font-weight: 500; line-height: 16px; white-space: nowrap;
    transition: box-shadow .15s ease-out, background .15s; }
  .change > i { background: var(--mark-ink); color: var(--page); }
  .change.gone > i { background: var(--gone-ink); }
  .change.edit > i { background: var(--edit-ink); }
  .change.off { opacity: .55; }
  .change:hover { background: var(--press); }

  .notes { margin-top: 10px; padding: 10px 14px 12px; border-radius: 12px; background: var(--page);
    box-shadow: var(--paper); font-size: 12px; line-height: 1.5; white-space: pre-wrap;
    overflow-wrap: anywhere; transition: box-shadow .2s ease-out; }
  .notes > b { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; color: var(--dim);
    font-size: 12px; font-weight: 500; }
  .notes.same > div { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical;
    -webkit-line-clamp: 3; color: var(--dim); }
  .notes > .ghost { width: 60%; margin: 8px 0 4px !important; }
  ins { background: var(--mark); color: var(--mark-ink); text-decoration: none; }
  /* Text selected in the notes reads as they will: without the words a change takes away. */
  .notes del { user-select: none; }
  del { background: var(--gone); color: var(--gone-ink);
    text-decoration: line-through color-mix(in srgb, currentColor 55%, transparent); }
  ins, del { border-radius: 2px; padding: 1px 0; }
  del + ins { margin-left: 3px; }

  /* The slides past the ones drawn are a list of their titles, each run of them one sheet. */
  .card.listed { margin: 0; padding: 5px 10px; background: var(--page); box-shadow: var(--paper);
    clip-path: inset(0 -20px); }
  .card.listed > header { margin: 0; }
  .card.listed .title { font-weight: 400; }
  .card.listed + .card.listed { border-top: 1px solid var(--line); }
  :not(.listed) + .card.listed, .card.listed:first-child { padding-top: 8px; border-radius: 8px 8px 0 0;
    clip-path: inset(-20px -20px 0); }
  .card.listed:not(:has(+ .listed)) { margin-bottom: 30px; padding-bottom: 8px; border-radius: 0 0 8px 8px;
    clip-path: inset(0 -20px -20px); }
  :not(.listed) + .card.listed:not(:has(+ .listed)) { border-radius: 8px; clip-path: none; }

  /* The filmstrip: every slide in order, small, with what is to happen to it. */
  #outline .film { display: flex; align-items: flex-start; gap: 8px; box-sizing: border-box;
    width: 100%; margin: 0 0 2px; padding: 6px 6px 6px 0; border: 0; border-radius: 8px;
    background: none; color: var(--dim); text-align: left; scroll-margin: 8px 0;
    transition: background .12s; }
  #outline .film:hover { background: var(--press); }
  .film:focus-visible { outline-offset: -2px; }
  .film > i { flex: none; width: 22px; padding-top: 1px; font-size: 11px; font-style: normal;
    font-variant-numeric: tabular-nums; text-align: right; }
  .film[aria-current="true"] > i { color: var(--ink); font-weight: 600; }
  .mini { position: relative; display: block; flex: 1; min-width: 0; aspect-ratio: var(--ratio);
    overflow: hidden; border-radius: 4px; background-color: #fff; box-shadow: 0 0 0 1px var(--line);
    pointer-events: none; transition: box-shadow .15s ease-out; }
  .film.listed > .mini { display: flex; align-items: center; gap: 6px; padding: 0 8px; aspect-ratio: auto;
    min-height: 28px; background: var(--chip); box-shadow: none; color: var(--ink); font-size: 11px; }
  /* Ringed in the color the other previews' outlines give their dot. The slide being read is
     ringed in ink whatever is to happen to it. */
  .film.added > .mini { box-shadow: 0 0 0 2px var(--mark-ink); }
  .film.gone > .mini { box-shadow: 0 0 0 2px var(--gone-ink); }
  .film.changed > .mini { box-shadow: 0 0 0 2px var(--edit-ink); }
  #outline .film[aria-current="true"] > .mini { box-shadow: 0 0 0 2px var(--ink); }
  .mini > .tags { position: absolute; top: 4px; right: 4px; gap: 3px; }
  .mini .tag { padding: 0 6px; font-size: 9.5px; font-weight: 700; box-shadow: 0 0 0 1.5px #fff; }
  .film.listed .tags { position: static; margin-left: auto; }
  .film.listed .tag { box-shadow: none; }
  .film.listed .mini > span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* Without the changes marked the deck is as it will be: no rings, no names of changes, no tags
     and no copy as saved to pick, notes as they will read, and no slide that is to be deleted. */
  .clean :is(.marks > .spot:not(.pick), .changes, .card .views) { display: none !important; }
  /* A tag that says what a change does goes; one that says what the slide is stays, as plainly
     as any: skipped, or too large to draw. */
  .clean .tag:is(.added, .gone, .changed):not(.stays) { display: none; }
  .clean .tag.stays:not(.plain) { background: var(--chip); color: var(--dim); }
  .clean :is(.card.gone, #outline .film.gone) { display: none; }
  .clean .card.added .sheet { box-shadow: var(--paper); }
  .clean :is(.film.added, .film.changed) > .mini { box-shadow: 0 0 0 1px var(--line); }
  .clean .notes del { display: none; }
  .clean .notes ins { background: none; color: inherit; }
  .clean del + ins { margin-left: 0; }
`;

const pause = time => new Promise(resolve => setTimeout(resolve, time));

// ---------------------------------------------------------------------------------------------
// The deck: every slide of either copy in order, and what the pending changes do to each

const SKIPPED = 'M3 3l14 14M10 5c4.5 0 7 5 7 5a12 12 0 01-2.2 2.8M12.8 14.3A7 7 0 0110 15c-4.5 0-7-5-7-5a12 12 0 013-3.4';
const NOTES = 'M4 5h12M4 9h12M4 13h7';

const tag = (text, kind, short = text) => ({ text, kind, short });

// One row for each slide: `slide` as it will be and `was` as it is saved, either of which a
// pending change can leave out. A deleted slide stays where it was: after the nearest slide before
// it that no change moves from there.
function listSlides({ changes, savedPresentation, presentation }) {
  const before = new Map(savedPresentation.slides.map(slide => [slide.id, slide]));
  const after = new Map(presentation.slides.map(slide => [slide.id, slide]));
  const live = changes.filter(change => !change.stale);
  const moved = new Set(live.filter(change => change.type === 'moveSlides').flatMap(change => change.slideIds));
  const touched = new Set(live.flatMap(change => change.slideIds));
  // A change to a layout or a master counts on every slide made from it.
  const edits = new Map();
  for (const change of live) {
    for (const part of change.type === 'updateSlides' ? change.changes : []) {
      const on = before.has(part.slideId) || after.has(part.slideId) ? [part.slideId] : change.slideIds;
      for (const id of on) edits.set(id, (edits.get(id) ?? 0) + 1);
    }
  }
  const row = (slide, was) => {
    const { id, title } = slide ?? was;
    const count = edits.get(id);
    const tags = [
      !was && tag('New', 'added'),
      !slide && tag('Deleted', 'gone'),
      slide && was && moved.has(id) && slide.index !== was.index && tag(`Moved from ${was.index + 1}`, 'changed', 'Moved'),
      slide && was && slide.skipped !== was.skipped && tag(slide.skipped ? 'Skipped' : 'No longer skipped', 'changed', slide.skipped ? 'Skipped' : 'Shown'),
      slide && was && count && tag(count === 1 ? '1 change' : `${count} changes`, 'changed', 'Changed'),
      slide?.skipped && was?.skipped && tag('Skipped', 'plain'),
    ].filter(Boolean);
    return {
      id, slide, was, tags, title: title || 'Untitled slide',
      touched: touched.has(id) || tags.some(({ kind }) => kind !== 'plain'),
      // What the listing says of the slide, which an edit made elsewhere changes.
      seen: JSON.stringify([slide, was]),
    };
  };
  const rows = presentation.slides.map(slide => row(slide, before.get(slide.id)));
  savedPresentation.slides.forEach((was, n) => {
    if (after.has(was.id)) return;
    const previous = savedPresentation.slides.slice(0, n).findLast(slide => !moved.has(slide.id));
    rows.splice(rows.findIndex(({ id }) => id === previous?.id) + 1, 0, row(undefined, was));
  });
  return rows;
}

// The slides read with the deck: the ones the changes touch and the one its host sends it to
// (`goal`), then the ones beside those, then the rest from the first. The others are read as they
// come near the view (drawNear()).
function pick(rows, goal) {
  const changed = rows.flatMap((row, n) => row.touched || row.id === goal ? [n] : []);
  const order = [...changed, ...changed.flatMap(n => [n - 1, n + 1]), ...rows.keys()];
  return new Set([...new Set(order)].filter(n => rows[n]).slice(0, FIRST_READ).map(n => rows[n].id));
}

// ---------------------------------------------------------------------------------------------
// What a pending change did to a slide: element by element, then word by word in its notes

const OPS = {
  editText: 'Text edited', formatText: 'Text formatted', formatParagraphs: 'Paragraphs formatted',
  createShape: 'Added', updateShape: 'Restyled', setAltText: 'Description', arrange: 'Reordered',
  insertImage: 'Image added', replaceImage: 'Image replaced', createTable: 'Table added',
  insertTableRows: 'Rows added', insertTableColumns: 'Columns added', deleteTableRows: 'Rows deleted',
  deleteTableColumns: 'Columns deleted', formatTableCells: 'Cells formatted',
};

const plain = ({ changes: _, ...element }) => JSON.stringify(element);

function moveOf(element, was) {
  const [now, then] = [element.bounds, was.bounds];
  const resized = Math.abs(now.width - then.width) > .01 || Math.abs(now.height - then.height) > .01;
  const moved = Math.abs(now.x - then.x) > .01 || Math.abs(now.y - then.y) > .01;
  return element.rotation !== was.rotation && !resized ? 'Rotated'
    : resized ? (moved ? 'Moved and resized' : 'Resized') : 'Moved';
}

function nameOf(element, was) {
  if (!was) return element.kind === 'picture' ? 'Image added' : element.kind === 'table' ? 'Table added' : 'Added';
  const names = (element.changes ?? []).map(({ op }) => op === 'setBounds' && element.bounds && was.bounds
    ? moveOf(element, was) : OPS[op] ?? 'Changed');
  const unique = [...new Set(names)];
  return unique.length > 2 ? `${unique[0]} +${unique.length - 1}` : unique.join(' · ') || 'Changed';
}

// Each element the changes touch: where it is in each copy, and what to call the change.
function spotsOf(after, before) {
  const was = new Map(before.elements.map(element => [element.id, element]));
  const spots = [];
  for (const element of after.elements) {
    const old = was.get(element.id);
    was.delete(element.id);
    // What a slide takes from its layout is marked only when the change was made to it there.
    const differs = !element.from && (!old || plain(old) !== plain(element));
    if (!element.changes && !differs) continue;
    spots.push({ id: element.id, name: nameOf(element, old), after: boxOf(element), before: old && boxOf(old) });
  }
  for (const gone of was.values()) spots.push({ id: gone.id, name: 'Deleted', gone: true, before: boxOf(gone) });
  // A background changed is the whole slide, which no element's ring would say.
  const whole = { x: 0, y: 0, ...size };
  if (JSON.stringify(after.background) !== JSON.stringify(before.background)) spots.push({ id: '', name: 'Background', after: whole, before: whole });
  return spots;
}

// Past this many comparisons the notes are shown as replaced whole.
const DIFF_LIMIT = 400_000;

// The words of `after`, each marked 'added' when `before` lacks it, with the words that are gone
// marked 'removed' where they were.
function wordChanges(before, after) {
  const [a, b] = [before, after].map(text => text.match(/\s+|\S+/g) ?? []);
  if (a.length * b.length > DIFF_LIMIT) return [{ text: before, mark: 'removed' }, { text: after, mark: 'added' }];
  const width = b.length + 1;
  // The longest run both share, counted from each position to the end.
  const common = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1] + 1
        : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const words = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) words.push({ text: b[(i++, j++)] });
    else if (j === b.length || (i < a.length && common[(i + 1) * width + j] >= common[i * width + j + 1])) words.push({ text: a[i++], mark: 'removed' });
    else words.push({ text: b[j++], mark: 'added' });
  }
  return words;
}

// ---------------------------------------------------------------------------------------------
// Fonts: the presentation's own, which the session reads from Google Fonts for this frame

// The families listFonts() named, which are the ones readFont() reads.
let listed = new Set();
// The listing, asked for at most once each time the presentation is loaded: a family a pending
// change names is listed once the change is saved.
let listing;

function* looksOf(slide) {
  for (const element of slide?.elements ?? []) {
    const texts = element.kind === 'table' ? element.cells.flat().map(cell => cell?.text) : [element.text];
    for (const paragraph of texts.flatMap(text => text ?? [])) {
      yield* paragraph.runs;
      if (paragraph.bullet) yield paragraph.bullet;
    }
  }
}

// Where Slides puts the baseline in a line, which is not where a browser left to itself would: as
// far down as the font's typographic ascender says, or as far up from the line's foot as its
// descender says where the font is taller than the line. A file that does not say is drawn by the
// measures the browser finds in it.
function measuresOf(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tables = new Map();
  const count = bytes.byteLength >= 12 ? view.getUint16(4) : 0;
  for (let n = 0, at = 12; n < count && at + 16 <= bytes.byteLength; n++, at += 16) {
    tables.set(String.fromCharCode(...bytes.subarray(at, at + 4)), view.getUint32(at + 8));
  }
  const [head, metrics] = [tables.get('head'), tables.get('OS/2')];
  if (head === undefined || metrics === undefined || head + 20 > bytes.byteLength || metrics + 72 > bytes.byteLength) return {};
  const size = view.getUint16(head + 18);
  const [ascender, descender] = [68, 70].map(at => view.getInt16(metrics + at) / size);
  const ascent = Math.min(ascender, LINE_HEIGHT + descender);
  if (!(ascent > .5 && ascent < LINE_HEIGHT)) return {};
  return { ascentOverride: `${ascent * 100}%`, descentOverride: `${(LINE_HEIGHT - ascent) * 100}%`, lineGapOverride: '0%' };
}

const faces = fontReader((...font) => gadget.readFont(...font), measuresOf);

// Reads the fonts these slides are set in that have not been asked for, and says whether any
// arrived, which changes how every slide already drawn is laid out.
async function readFonts(slides) {
  const wanted = slides.flatMap(slide => [...looksOf(slide)].map(({ fontFamily, fontWeight, italic = false }) => [fontFamily, fontWeight, italic]))
    .filter(font => !SYSTEM_FONT.test(font[0]) && !faces.asked(...font));
  if (!wanted.length) return false;
  const families = [...new Set(wanted.map(([family]) => family))];
  if (families.some(family => !listed.has(family))) {
    await (listing ??= gadget.listFonts().then(fonts => { listed = new Set(fonts.map(font => font.family)); }, () => {}));
  }
  return faces.read(wanted.filter(([family]) => listed.has(family)));
}

// Reads the fonts of `slides`, each as drawn and as saved, and draws every slide again once any arrive.
const showFonts = slides => readFonts(slides.flatMap(({ drawing, saved }) => [drawing, saved])).catch(() => false)
  .then(any => {
    if (!any) return;
    for (const card of cards.values()) if (card.stages.length) paint(card);
    showPictures();
  });

// ---------------------------------------------------------------------------------------------
// Pictures: each is an <img> naming its picture, filled once its bytes are read

// Each picture asked for, by its ID, with the slide it was asked for on and its data: URL once
// read. A picture's ID is its own across the presentation, so one a master puts on every slide is
// read once.
const pictures = new Map();
let reads = 0;
// The slides and filmstrip thumbnails in view or within a screen of it, which are drawn and whose
// pictures are read and kept: past MAX_PICTURE_CHARS, those of slides far from the view make room,
// and are read again when the reader comes back to them.
const near = new Set();
let nearby;
// Whether `box`, a slide or its thumbnail, is near the view. A thumbnail in the closed filmstrip
// is not: the filmstrip is still laid out, and where motion is reduced nothing folds it out of the
// observer's sight.
const isNear = box => near.has(box) && !(outline.hidden && outline.contains(box));

// Watches the slides and thumbnails for how near the view they are. The frame's own document is
// the root, as a margin round the viewport of the page it is in does not reach into a sandboxed
// frame; the margin is in pixels, since a percentage of it is of the frame's width.
function watchNear() {
  nearby?.disconnect();
  near.clear();
  nearby = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) near.add(target);
      else near.delete(target);
      // One waiting far from it is not being read, and does not shimmer as one being read does.
      target.classList.toggle('far', !isIntersecting);
    }
    showPictures();
    void drawNear();
  }, { root: document, rootMargin: `${innerHeight}px 0px` });
  for (const { sheet, mini } of cards.values()) [sheet, mini].forEach(box => nearby.observe(box));
}

// The data: URL each <img> was last given, so one is not given it again.
const given = new WeakMap();

// How much of MAX_PICTURE_CHARS the pictures read take.
const heldChars = () => [...pictures.values()].reduce((held, { url }) => held + (url?.length ?? 0), 0);

function showPictures() {
  const images = [...document.querySelectorAll('img[data-picture]')];
  const wanted = new Set(images.filter(image => isNear(image.closest('.sheet, .mini'))).map(image => image.dataset.picture));
  let held = heldChars();
  // One no longer near is not read, and one read is let go of, the longest held first, for room.
  for (const [id, picture] of pictures) {
    if (wanted.has(id) || (picture.started && !picture.read)) continue;
    if (picture.started && held <= MAX_PICTURE_CHARS) continue;
    pictures.delete(id);
    held -= picture.url?.length ?? 0;
  }
  for (const image of images) {
    const id = image.dataset.picture;
    const slideId = image.closest('[data-slide]')?.dataset.slide;
    let picture = pictures.get(id);
    if (!picture && wanted.has(id) && slideId && held < MAX_PICTURE_CHARS) pictures.set(id, picture = { slideId });
    // A picture far from the view waits to be read; one past the limit, or that could not be
    // read, is a plain box.
    const box = image.closest('.pic');
    box?.classList.toggle('wait', picture ? !picture.read : !wanted.has(id));
    box?.classList.toggle('none', picture ? picture.read && !picture.url : wanted.has(id));
    const url = picture?.url;
    if (given.get(image) === url) continue;
    given.set(image, url);
    if (url) image.src = url;
    else image.removeAttribute('src');
  }
  readPictures();
}

// Reads the pictures asked for that come first in the view, or failing that are nearest it, no
// more than MAX_CONCURRENT_READS at once, so the slide the reader is on does not wait for those
// around it.
function readPictures() {
  while (reads < MAX_CONCURRENT_READS) {
    // Those asked for together may come to more than the limit: once it is reached, the rest are
    // let go of, and are plain boxes till pictures far from the view make room. Those in flight
    // are not counted until read, so the limit may be passed by as many.
    if (heldChars() >= MAX_PICTURE_CHARS) {
      const waiting = [...pictures].filter(([, picture]) => !picture.started);
      for (const [id] of waiting) pictures.delete(id);
      if (waiting.length) showPictures();
      return;
    }
    let next;
    let nearest = Infinity;
    for (const entry of pictures) {
      if (entry[1].started) continue;
      const distance = distanceFromView(entry[0]);
      if (!next || distance < nearest) [next, nearest] = [entry, distance];
    }
    if (!next) return;
    const [id, picture] = next;
    picture.started = true;
    reads++;
    gadget.readPicture(id, picture.slideId)
      .then(({ mimeType, content }) => dataUrl(content, mimeType))
      .then(url => { picture.url = url; }, () => {})
      .then(() => {
        reads--;
        picture.read = true;
        showPictures();
      });
  }
}

// Where `node`, a slide or a filmstrip thumbnail, comes in reading what it shows: one in the view
// by how far down it is, then one out of it by how far, a thumbnail after every slide.
function distanceOf(node) {
  const { top, bottom } = node.getBoundingClientRect();
  const outside = Math.max(top - innerHeight, -bottom, 0);
  return (node.closest('.mini') ? 2e6 : 0) + (outside ? 1e6 + outside : Math.max(top, 0));
}

// Where the nearest shown <img> of picture `id` comes in reading it.
function distanceFromView(id) {
  let nearest = Infinity;
  for (const image of document.querySelectorAll(`img[data-picture="${CSS.escape(id)}"]`)) {
    if (image.checkVisibility()) nearest = Math.min(nearest, distanceOf(image));
  }
  return nearest;
}

// Forgets the pictures that are a slide's own, which a change to the slide may have changed.
function forgetPictures(slideId) {
  const { drawing, saved } = drawings.get(slideId) ?? {};
  for (const slide of [drawing, saved]) {
    if (slide?.background?.pictureId === slideId) pictures.delete(slideId);
    for (const element of slide?.elements ?? []) if (!element.from && element.pictureId) pictures.delete(element.pictureId);
  }
}

// Takes a card's slide away, which waits as a box to be drawn again when it is next near.
function fold(card) {
  card.stages = [];
  card.sheet.replaceChildren();
  card.mini.replaceChildren(...card.mini.querySelectorAll('.tags'));
  for (const node of [card.sheet, card.mini]) node.classList.add('wait');
}

// Lets go of a card's drawing, and with it of the room its slide's own pictures took among those
// read, which the slides still drawn then have, and of what it showed changing on it and its notes.
function letGo(card) {
  forgetPictures(card.id);
  drawings.delete(card.id);
  fold(card);
  Object.assign(card, { after: undefined, before: undefined, differs: false, spots: [], places: [] });
  card.marks.replaceChildren();
  card.changes.replaceChildren();
  card.changes.hidden = true;
  card.node.querySelector('.notes')?.remove();
  showViews(card);
}

// ---------------------------------------------------------------------------------------------
// The cards: one for each slide, holding it drawn, what changes on it, and its speaker notes

// The slide's size in points.
let size = { width: 720, height: 405 };
let rows = [];
const cards = new Map();
// What readSlideDrawings() returned for each slide, or `large` for one whose drawing is more than
// a read returns, and what the listing said of the slide then.
const drawings = new Map();
// As the session says it of slides read together, and of one that Google answers with too much.
const TOO_LARGE = /too large to read/;
// A slide too large to read is not asked for again until the listing says it has changed.
const tooLarge = ({ id, seen }) => drawings.get(id)?.large === true && drawings.get(id).seen === seen;
// How long after a read that said shapes' outlines were still on their way each further read of
// those slides waits: three, after which the shapes are drawn as ones with no outline.
const OUTLINE_WAITS_MS = [2000, 4000, 8000];

// A stage is drawn at the slide's own size and scaled to the box it is in.
const scale = box => box.style.setProperty('--k', box.clientWidth / size.width || 1);
// Watches each card's stages for their size, from main() on.
let sized;
function makeCard(id) {
  const node = make('section', 'card');
  node.dataset.slide = id;
  const header = node.appendChild(make('header'));
  // The header's parts stay as they are made, so that what has the focus keeps it.
  header.append(make('span', 'no'), make('span', 'title'), make('span', 'tags'));
  const frame = node.appendChild(make('div', 'frame'));
  const sheet = frame.appendChild(make('div', 'sheet wait'));
  const mini = make('span', 'mini wait');
  const card = { id, node, header, frame, sheet, marks: frame.appendChild(make('div', 'marks')), mini,
    changes: node.appendChild(make('ul', 'changes')), view: 'after', stages: [], spots: [], places: [] };
  card.changes.hidden = true;
  sized.observe(sheet);
  sized.observe(mini);
  nearby.observe(sheet);
  nearby.observe(mini);
  return card;
}

function tagNode({ text, kind, short }, brief) {
  const node = make('span', `tag ${kind}`, brief ? short : text);
  if (text.startsWith('Skipped') && !brief) node.prepend(lineIcon(SKIPPED, 12));
  // That a slide will be skipped is what it is, whether or not a change makes it so.
  if (text.startsWith('Skipped')) node.classList.add('stays');
  return node;
}

function showHeader(card, row, number) {
  const [place, title, tags] = card.header.children;
  place.textContent = number;
  title.textContent = title.title = row.title;
  tags.replaceChildren(...row.tags.map(found => tagNode(found)));
  card.node.classList.toggle('added', !row.was);
  card.node.classList.toggle('gone', !row.slide);
}

// The slide as it will be, and the slide as saved, between which a card that has both chooses.
// The two buttons are made once, so the one pressed keeps the focus.
function showViews(card) {
  if (!card.differs || !card.after || !card.before) {
    card.views?.remove();
    card.views = undefined;
    return;
  }
  if (card.views?.parentNode !== card.header) {
    card.views = card.header.appendChild(segmented('Which slide to show', [['before', 'Before'], ['after', 'After']], view => {
      if (card.view === view) return;
      card.view = view;
      showViews(card);
      paint(card, true);
      showPictures();
    }));
  }
  press(card.views, card.view);
}

// Where the element `id` shows on `stage`, in the slide's points: `frame`, its box, reaching as far
// as its text is drawn, which a box too small for it lets spill, and only the text where nothing
// of the box is drawn. `frame` itself for an element with no text, or on a stage not laid out.
function inked(stage, id, frame) {
  const node = stage.querySelector(`.el[data-id="${CSS.escape(id)}"]`);
  const table = node?.classList.contains('grid');
  const words = node?.querySelector(':scope > .words');
  const sheet = stage.getBoundingClientRect();
  // Each run's lines, a paragraph's own box being as wide as the element's whatever it holds. A
  // table is its whole box, as tall as its rows have grown: its cells' text is theirs, not its own.
  const lines = table ? [node.getBoundingClientRect()]
    : [...words?.querySelectorAll('p > *') ?? []].flatMap(run => [...run.getClientRects()]);
  if (!(table || words?.textContent.trim()) || !sheet.width || !lines.length) return frame;
  const scale = size.width / sheet.width;
  const edges = lines.map(line => [line.left, line.top, line.right, line.bottom].map((edge, n) => (edge - (n % 2 ? sheet.top : sheet.left)) * scale));
  if (node.querySelector(':scope > svg')) edges.push([frame.x, frame.y, frame.x + frame.width, frame.y + frame.height]);
  const [x, y, right, bottom] = [Math.min, Math.min, Math.max, Math.max].map((most, n) => most(...edges.map(edge => edge[n])));
  return { x, y, width: right - x, height: bottom - y };
}

// Draws the card's slide, large and in the filmstrip, as the view it is on has it: `over` what was
// drawn before, which it fades in above, when the view is what changed.
function paint(card, over) {
  const { after, before } = card;
  const slide = card.view === 'after' ? after : before;
  if (!slide) return;
  // Nothing on a slide that pending changes touch is approved yet, so none of its links are followed.
  const stage = drawSlide(slide, size, slide === before || !card.differs, card.pending);
  const small = drawSlide(after ?? before, size, false, card.pending);
  card.stages = [[stage, slide], [small, after ?? before]];
  // What a pending change put on the slide, or changed there, is marked as not yet saved.
  for (const [drawn, shown] of card.stages) {
    if (shown !== before) for (const { id } of card.spots) drawn.querySelector(drawnAs(id))?.classList.add('unsaved');
  }
  // The element picked on the drawing this replaces, or the one the host sent this to.
  const held = picker.node();
  const again = sent?.slide === card.id ? sent.id : card.sheet.contains(held) ? held.dataset.id : undefined;
  if (card.sheet.classList.contains('wait')) stage.classList.add('first');
  card.sheet.classList.remove('wait');
  card.mini.classList.remove('wait');
  if (over && motion() === 'smooth') {
    const under = [...card.sheet.children];
    card.sheet.append(stage);
    stage.classList.add('over');
    stage.addEventListener('animationend', () => under.forEach(old => old.remove()), { once: true });
  } else {
    card.sheet.replaceChildren(stage);
  }
  if (again !== undefined) picker.set(pickable(stage.querySelector(drawnAs(again))));
  card.mini.replaceChildren(small, ...card.mini.querySelectorAll('.tags'));
  for (const spot of card.spots) {
    const frame = spot.gone ? spot.before : spot[card.view];
    const box = frame && inked(stage, spot.id, frame);
    // One wholly past the slide's edges shows nothing there to mark.
    const on = box && box.x <= size.width && box.y <= size.height && box.x + box.width >= 0 && box.y + box.height >= 0;
    spot.node.classList.toggle('off', !on);
    spot.chip.classList.toggle('off', !on);
    spot.chip.title = on ? '' : box ? 'Off the slide' : 'Not on the slide as saved';
    if (on) placeMark(spot.node, box);
  }
  framePick();
}

// Puts a mark of a slide over `box`, in the slide's points: no further than the slide's edges,
// past which nothing of it shows.
function placeMark(mark, box) {
  const [left, top] = [Math.max(box.x, 0), Math.max(box.y, 0)];
  const [right, bottom] = [Math.min(box.x + box.width, size.width), Math.min(box.y + box.height, size.height)];
  Object.assign(mark.style, {
    left: `${left / size.width * 100}%`, top: `${top / size.height * 100}%`,
    width: `${Math.max(right - left, 0) / size.width * 100}%`, height: `${Math.max(bottom - top, 0) / size.height * 100}%`,
  });
}

// The frame round the element picked, among the marks of its slide: over what the element draws,
// as a change's ring is, which is not its box where its text spills or it is turned.
let pickFrame;
function framePick() {
  const node = picker.node();
  const card = node && cards.get(node.closest('[data-slide]').dataset.slide);
  const element = node && elementOf(node);
  if (!element) return pickFrame?.remove();
  pickFrame ??= make('div', 'spot pick');
  placeMark(pickFrame, inked(card.stages[0][0], element.id, boxOf(element)));
  // Left where it is on its slide, it moves to the next pick there.
  if (pickFrame.parentNode !== card.marks) card.marks.append(pickFrame);
}

function showNotes(card) {
  card.node.querySelector('.notes')?.remove();
  const [was, now] = [card.before, card.after].map(slide => slide?.speakerNotes ?? '');
  if (!was && !now) return;
  const changed = was !== now;
  const notes = card.node.appendChild(make('div', changed ? 'notes' : 'notes same'));
  const label = notes.appendChild(make('b', '', 'Speaker notes'));
  label.prepend(lineIcon(NOTES, 12));
  const text = notes.appendChild(make('div'));
  // The notes of a slide added or deleted are so with it, and are read whole.
  if (!changed || !card.after || !card.before) return void (text.textContent = now || was);
  for (const { text: word, mark } of wordChanges(was, now)) {
    if (mark) text.appendChild(make(mark === 'added' ? 'ins' : 'del', '', word));
    else text.append(word);
  }
  return notes;
}

// The slide as it will be and as it is saved, which are one where no change touches it.
function take(card, { drawing, saved }) {
  card.after = drawing ?? undefined;
  card.before = (saved === undefined ? drawing : saved) ?? undefined;
}

// Takes what was read for the card's slide: the marks on what changes, the notes, and the places
// it changes, which stay as they are however often the slide is drawn again.
function fill(card, slide) {
  take(card, slide);
  card.differs = slide.saved !== undefined;
  if (!card.after) card.view = 'before';
  if (!card.before || !card.differs) card.view = 'after';
  const both = card.differs && card.after && card.before;
  // Read from the top of the slide down, as the slide is.
  card.spots = (both ? spotsOf(card.after, card.before) : []).toSorted((a, b) => {
    const [first, second] = [a.after ?? a.before, b.after ?? b.before];
    return first.y - second.y || first.x - second.x;
  });
  // What it shows changing, which stays what it last showed while it is let go of and not read.
  card.shows = String(card.spots.map(({ id, name }) => id + name));
  // Each is a ring on the slide and a name under it, which share a number.
  for (const [n, spot] of card.spots.entries()) {
    // Colored as the filmstrip's rings are: what is added, what is deleted, and what is edited.
    const kind = spot.gone ? ' gone' : spot.before ? ' edit' : '';
    spot.node = make('div', `spot${kind}`);
    spot.node.append(make('i', '', String(n + 1)));
    spot.chip = make('button', `change${kind}`, spot.name);
    spot.chip.prepend(make('i', '', String(n + 1)));
    const light = on => () => spot.node.classList.toggle('lit', on);
    for (const [event, on] of [['pointerenter', true], ['focus', true], ['pointerleave', false], ['blur', false]]) spot.chip.addEventListener(event, light(on));
    spot.chip.addEventListener('click', () => {
      lead(card.id);
      spot.node.scrollIntoView({ block: 'center', behavior: motion() });
      flash(spot.node);
    });
  }
  card.marks.replaceChildren(...card.spots.map(spot => spot.node));
  card.changes.replaceChildren(...card.spots.map(spot => {
    const item = make('li');
    item.append(spot.chip);
    return item;
  }));
  card.changes.hidden = card.spots.length === 0;
  showViews(card);
  const notes = showNotes(card);
  paint(card);
  card.places = [...card.spots.map(spot => [spot.node, spot.chip]), ...notes ? [[notes]] : []];
}

// ---------------------------------------------------------------------------------------------
// The filmstrip: every slide in order, as it will be, with what is to happen to it

let films = [];
let current;
// The slide the view is on, by its place among the rows.
let viewed = 0;
// The slide the filmstrip, a change's name, a step or its host led the reader to, by its ID, until
// they next scroll. It is the one the view is on, though a deck too short to bring it to the top
// rests on another.
let led;
// The slide the reader last clicked on, by its ID, which need not be the one the view is on, until
// it leaves the view, the view comes to another or they are led to one.
let clicked;

// Takes the reader to the slide by a scroll, to follow, that is not their own. The slide is
// chosen over what was picked or selected, and marked before the pick is let go, so the host hears
// of no slide between.
function lead(id) {
  getSelection().removeAllRanges();
  led = id;
  clicked = undefined;
  markSlide();
  picker.set();
  picker.keep();
}

function renderFilmstrip() {
  let number = 0;
  films = rows.map(row => {
    const card = cards.get(row.id);
    const film = make('button', 'film');
    film.dataset.slide = row.id;
    film.title = [row.title, ...row.tags.map(({ text }) => text)].join(' · ');
    // Named by its slide, not by every word of the miniature drawn in it.
    film.ariaLabel = `${row.slide ? `${number + 1} ` : ''}${film.title}`;
    film.classList.add(...new Set(row.tags.map(({ kind }) => kind)));
    const tags = make('span', 'tags');
    tags.append(...row.tags.filter(({ short }) => short !== 'Changed').slice(0, 2).map(found => tagNode(found, true)));
    const mini = card.listed ? make('span', 'mini') : card.mini;
    if (card.listed) {
      film.classList.add('listed');
      mini.append(make('span', '', row.title));
    }
    mini.querySelector('.tags')?.remove();
    mini.append(tags);
    film.append(make('i', '', row.slide ? String(++number) : '–'), mini);
    film.addEventListener('click', () => {
      lead(row.id);
      card.node.scrollIntoView({ block: 'start', behavior: motion() });
      flash(card.node);
      leaveOutline();
    });
    return film;
  });
  outlineList.replaceChildren(...films);
  current = undefined;
  setOutline('Slides', rows.length > 1);
  markSlide();
}

let pager;
// The switch for whether the changes are marked, once main() has taken it.
let marks;

/**
 * Marks the slide the view is on, in the slide navigator and in the filmstrip, where it keeps it:
 * the one the reader was led to, or else the last that has come a third of the way up the frame,
 * but of several that mostly show under the buttons the first, where stepping to a slide puts it.
 * At the foot of the deck, where a slide may not reach that far up, it is the last all the same.
 */
function markSlide() {
  // A slide to be deleted is not there at all where the changes are not marked.
  const listed = marks.on() ? rows : rows.filter(row => row.slide);
  const nodes = listed.map(({ id }) => cards.get(id).node);
  const boxes = nodes.map(node => node.getBoundingClientRect());
  const { scrollTop, clientHeight, scrollHeight } = document.scrollingElement;
  const far = boxes.findLastIndex(({ top }) => top <= innerHeight / 3);
  const under = boxes.findIndex(({ top, bottom }) => top + bottom > 2 * HEAD);
  const foot = under < 0 || scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 1;
  const at = listed.findIndex(row => row.id === led);
  const on = at < 0 ? Math.max(0, foot ? far : Math.min(under, far)) : at;
  // Numbered as the filmstrip numbers them: a slide to be deleted goes by none.
  const total = listed.filter(row => row.slide).length;
  const before = listed.slice(0, on).filter(row => row.slide).length;
  if (listed[on]?.slide) pager.show(nodes, on, before + 1, total);
  else pager.show(nodes, on, '–', total, `Deleted slide, ${before ? `after slide ${before}` : 'before slide 1'} of ${total}`);
  // Where it is among all the slides, deleted ones too, as the filmstrip lists them.
  const index = rows.indexOf(listed[on]);
  const shown = cards.get(clicked)?.node;
  if (index !== viewed || !shown || outOfView(shown)) clicked = undefined;
  viewed = index;
  saySpot();
  // Closed, it is brought to the slide the view is on when it opens again.
  if (outline.hidden) {
    current = undefined;
    return;
  }
  films.forEach((film, n) => film.setAttribute('aria-current', String(n === index)));
  // It stays where the reader scrolled it until the view comes to another slide.
  if (index !== current) {
    if (index <= 0) outlineList.scrollTop = 0;
    else films[index]?.scrollIntoView({ block: 'nearest' });
  }
  current = index;
}

// ---------------------------------------------------------------------------------------------
// Loading and refreshing

let loaded = false;
let generation = 0;
// What the last drawing showed as changed, by slide, so the next one can tell what is new.
let shown = new Map();
// The theme the last drawing was made over, which every slide and every shared picture hangs on.
let themeDrawn;

// Puts a card on the page for each slide, in order: drawn, waiting to be, or too large and named.
function layOut() {
  let number = 0;
  for (const [id, { sheet, mini }] of cards) {
    if (rows.some(row => row.id === id)) continue;
    for (const box of [sheet, mini]) {
      sized.unobserve(box);
      nearby.unobserve(box);
      near.delete(box);
    }
    cards.delete(id);
    forgetPictures(id);
    drawings.delete(id);
  }
  const nodes = rows.map(row => {
    const card = cards.get(row.id) ?? makeCard(row.id);
    cards.set(row.id, card);
    // Only one too large to read is listed by title: the rest wait, as boxes, to be read.
    card.listed = tooLarge(row);
    card.node.classList.toggle('listed', card.listed);
    card.frame.hidden = card.listed;
    const notes = card.node.querySelector('.notes');
    if (card.listed) notes?.remove();
    if (card.listed) card.changes.hidden = true;
    // Room for the notes the listing says the slide has, so the slides under it stay put.
    else if (!notes && (row.slide ?? row.was).hasSpeakerNotes) card.node.appendChild(make('div', 'notes same')).append(make('div', 'ghost'));
    showHeader(card, row, row.slide ? String(++number) : '–');
    if (tooLarge(row)) card.header.children[2].append(make('span', 'tag large', 'Too large to draw'));
    if (card.listed) card.views?.remove();
    else showViews(card);
    return card.node;
  });
  page.style.setProperty('--ratio', `${size.width} / ${size.height}`);
  outlineList.style.setProperty('--ratio', `${size.width} / ${size.height}`);
  const empty = rows.length === 0 && make('p', 'empty', 'This presentation has no slides.');
  page.replaceChildren(...[empty].filter(Boolean), ...nodes);
}

// What a read returned, each slide with what its master and layout put behind it, which comes
// once for all the slides it is behind, back among its elements.
function wholeSlides({ slides, shared }) {
  const whole = slide => slide && (({ behind = [], ...own }) =>
    ({ ...own, elements: [...behind.flatMap(place => shared[place] ?? []), ...own.elements] }))(slide);
  return slides.map(({ slideId, drawing, saved }) =>
    ({ slideId, drawing: whole(drawing), ...(saved === undefined ? {} : { saved: whole(saved) }) }));
}

// Reads `ids` again, whose shapes' outlines were still being fetched, until they have come or it
// has asked as often as it will, when they are drawn as shapes with no outline. Only the slide is
// drawn again: its marks, the view it is on and the places it changes are as they were. A load
// since `now` ends it.
async function awaitOutlines(now, ids) {
  for (const wait of OUTLINE_WAITS_MS) {
    if (ids.length === 0) return;
    await pause(wait);
    if (now !== generation) return;
    const waiting = new Set(ids);
    try {
      for await (const { answer } of drawingsOf(ids)) {
        if (now !== generation) return;
        if (!answer) continue;
        for (const [n, slide] of wholeSlides(answer).entries()) {
          if (answer.slides[n].outlinesPending) continue;
          waiting.delete(slide.slideId);
          const card = cards.get(slide.slideId);
          if (!card || card.listed) continue;
          drawings.set(slide.slideId, { ...slide, seen: drawings.get(slide.slideId)?.seen });
          card.pending = false;
          // What changes on it is what it was: were it not, the slide is taken as one read afresh.
          // One far from the view since is drawn with its outlines when it next comes near.
          if ((slide.saved !== undefined) !== card.differs) fill(card, slide);
          else {
            take(card, slide);
            if (card.stages.length) paint(card);
          }
        }
      }
    } catch {
      // A read that fails leaves its slides, and those not yet read, waiting for the next.
    }
    ids = [...waiting];
    showPictures();
  }
  for (const id of ids) {
    const card = cards.get(id);
    if (!card) continue;
    card.pending = false;
    if (!card.listed && card.stages.length) paint(card);
  }
  showPictures();
}

// Reads the drawings of the slides `ids`, as many at a time as a read takes, and gives each
// answer. Slides that are more than one read returns are read again in halves, down to the one
// that is too large by itself, which comes with no answer.
async function* drawingsOf(ids) {
  const batches = [];
  for (let at = 0; at < ids.length; at += BATCH) batches.push(ids.slice(at, at + BATCH));
  for (let batch = batches.shift(); batch; batch = batches.shift()) {
    const answer = await gadget.readSlideDrawings(batch).catch(error => {
      if (!TOO_LARGE.test(error?.message)) throw error;
    });
    if (answer || batch.length === 1) yield { batch, answer };
    else batches.unshift(batch.slice(0, batch.length >> 1), batch.slice(batch.length >> 1));
  }
}

// Reads the drawings of `stale`, rows of the listing, and fills their cards: one too large to
// read is then only named. Returns the slides whose shapes' outlines are still on their way, or
// nothing when a load since `now` has taken over.
async function readDrawings(now, stale) {
  const waiting = [];
  const seen = new Map(stale.map(row => [row.id, row.seen]));
  for await (const { batch: [id], answer } of drawingsOf([...seen.keys()])) {
    if (now !== generation) return;
    if (!answer) {
      letGo(cards.get(id));
      drawings.set(id, { large: true, seen: seen.get(id) });
      layOut();
      renderFilmstrip();
      continue;
    }
    const read = wholeSlides(answer);
    waiting.push(...answer.slides.filter(slide => slide.outlinesPending).map(slide => slide.slideId));
    const fonts = showFonts(read);
    await Promise.race([fonts, pause(FONT_WAIT_MS)]);
    if (now !== generation) return;
    for (const slide of read) {
      const before = drawings.get(slide.slideId);
      if (JSON.stringify([before?.drawing, before?.saved]) !== JSON.stringify([slide.drawing, slide.saved])) forgetPictures(slide.slideId);
      drawings.set(slide.slideId, { ...slide, seen: seen.get(slide.slideId) });
      cards.get(slide.slideId).pending = waiting.includes(slide.slideId);
      fill(cards.get(slide.slideId), slide);
    }
    showPictures();
  }
  return waiting;
}

// The load whose slides are read, after which those near the view are; whether drawNear() is
// reading; the last load that could not read the deck again, whose retry is offered until
// another load starts; and the slides a read near the view failed for since the last load, which
// wait till the reader asks again.
let ready;
let reading = false;
let unrefreshed;
const failed = new Set();

// Where the slide `id` comes in reading it: as near as the nearer of it and its thumbnail.
const nearness = id => Math.min(...[cards.get(id).sheet, cards.get(id).mini].filter(isNear).map(distanceOf));

// Draws the slides in view and within a screen of it, in the deck and in the filmstrip: one read
// before from what was read, the rest read, nearest first, BATCH at a time.
async function drawNear() {
  const now = generation;
  if (reading || ready !== now) return;
  const waiting = rows.filter(row => {
    const card = cards.get(row.id);
    return !card.listed && !card.stages.length && (isNear(card.sheet) || isNear(card.mini));
  });
  // One drawn before from what is still kept of it is drawn again as it was, its marks and the
  // places it changes kept.
  for (const row of waiting) if (drawings.has(row.id) && !drawings.get(row.id).large) paint(cards.get(row.id));
  const unread = waiting.filter(row => !drawings.has(row.id) && !failed.has(row.id)).map(row => [row, nearness(row.id)])
    .toSorted((a, b) => a[1] - b[1]).slice(0, BATCH).map(([row]) => row);
  let outlines;
  if (unread.length) {
    reading = true;
    try {
      outlines = await readDrawings(now, unread);
    } catch {
      // Those not read wait, as boxes, till the reader asks again: by the retry of a refresh that
      // failed, if one is offered, which reads the deck and then them.
      if (now === generation) {
        for (const row of unread) if (!drawings.has(row.id)) failed.add(row.id);
        if (unrefreshed !== now) {
          miss('Some slides could not be read', () => {
            failed.clear();
            void drawNear();
          });
        }
      }
    }
    reading = false;
    if (outlines) void awaitOutlines(now, outlines);
  }
  // A slide read has its places as it is now, which may be none: none new to the reader, which the
  // view would be taken to.
  if (now === generation && unread.length) showChanges(true);
  makeRoom();
  showPictures();
  // What has come near while those were read or failed to be, or what a load since has left to read.
  if (unread.length || ready !== now) void drawNear();
}

// Takes away the slides drawn farthest from the view, past MAX_DRAWN, keeping what was read of
// them: those no change touches first. The slide the reader was led to and the one picked on stay.
function makeRoom() {
  const drawn = rows.filter(row => cards.get(row.id).stages.length);
  const far = drawn.flatMap(row => {
    const card = cards.get(row.id);
    const spare = row.id !== led && !isNear(card.sheet) && !isNear(card.mini) && !card.sheet.contains(picker.node());
    return spare ? [[card, row.touched, distanceOf(card.sheet)]] : [];
  }).toSorted((a, b) => a[1] - b[1] || b[2] - a[2]);
  for (const [card] of far.slice(0, Math.max(drawn.length - MAX_DRAWN, 0))) fold(card);
}

// Marks what is new among the places that change: each changed element, and each slide changed as
// a whole. A change the last drawing did not show is what to look at; on opening, so is the first.
// `quiet` when slides are only drawn, not read afresh: what they show is nothing new.
function showChanges(quiet = false) {
  const marked = new Map();
  let firstFresh;
  const changing = rows.flatMap(row => {
    const card = cards.get(row.id);
    const places = card.listed ? [] : card.places;
    const was = shown.get(row.id);
    const tags = String(row.tags.map(({ text }) => text));
    if (row.touched) marked.set(row.id, { tags, shows: card.shows });
    // A slide not read before shows nothing new for being read now.
    const fresh = !was || was.tags !== tags || was.shows !== undefined && was.shows !== card.shows;
    if (loaded && !quiet && row.touched && fresh) {
      for (const [node] of places.length ? places : [[card.node]]) node.classList.add('fresh');
      firstFresh ??= places[0]?.[0] ?? card.node;
    }
    return places.length ? places : row.touched ? [[card.node]] : [];
  });
  shown = marked;
  // On opening, the first change is what to look at, unless the reader is sent to a slide that is
  // there, or has gone to one themselves.
  const opening = !loaded && !moved && !rows.some(row => row.id === owed?.split('#')[0]);
  const first = firstFresh ?? (opening ? changing[0]?.[0] : undefined);
  if (!first) return;
  // Its own scroll, which moves no reader on from what they picked. It is where they then are.
  picker.keep();
  led = undefined;
  first.scrollIntoView({ block: 'center', behavior: motion() });
}

async function load() {
  const now = ++generation;
  // The slides a read near the view failed for are read again as they come near.
  failed.clear();
  listing = undefined;
  if (loaded) status('Updating…');
  else showLoading();
  try {
    // One read: the changes, and the deck's slides as saved and as the changes leave them.
    const pending = await gadget.getPendingChanges();
    if (now !== generation) return;
    const { savedPresentation, presentation } = pending;
    linkOriginal('presentation', presentation.id);
    const { width } = size;
    size = presentation.pageSize ?? size;
    // A stage is scaled by the slide's width, which no box changes size with.
    if (size.width !== width) for (const { sheet, mini } of cards.values()) [sheet, mini].forEach(scale);
    // A theme color changed is every slide changed, as is the size of the page.
    const theme = JSON.stringify([size, savedPresentation.masters, presentation.masters]);
    if (theme !== themeDrawn) pictures.clear();
    themeDrawn = theme;
    rows = listSlides(pending);
    for (const row of rows) row.seen += theme;
    const wanted = pick(rows, owed?.split('#')[0]);
    const scrollTop = document.scrollingElement.scrollTop;
    // The slide the reader was led to, which stays where it is as those before it come and go.
    const held = cards.get(led)?.node;
    const top = held?.getBoundingClientRect().top;
    // The cards move as they are laid out again, which is no reader moving on from a pick.
    picker.keep();
    layOut();
    showStale(pending.changes.filter(change => change.stale).length, 'presentation');
    lift(pending.changes.length > 0);
    marks.offer(pending.changes.length > 0);
    showPage();
    renderFilmstrip();
    document.scrollingElement.scrollTop = scrollTop;
    if (held?.isConnected) scrollBy(0, held.getBoundingClientRect().top - top);
    if (!loaded) moved = false;

    // One read before but drawn no longer is read again when it next comes near, if the listing
    // says it has changed, or the changes touch it or did: as one drawn is read again now.
    for (const row of rows) {
      const card = cards.get(row.id);
      if (card.stages.length || tooLarge(row) || !drawings.has(row.id)) continue;
      if (row.touched || card.differs || card.pending || drawings.get(row.id).seen !== row.seen) letGo(card);
    }
    // Read again, the touched first: what is touched now and what is beside it, what else is read
    // with the deck, and of what is drawn, what has changes on it, which may be gone, and what the
    // listing says has changed.
    const stale = rows.filter(row => !tooLarge(row) && (wanted.has(row.id) || cards.get(row.id).stages.length) &&
      (row.touched || cards.get(row.id).differs || cards.get(row.id).pending || drawings.get(row.id)?.seen !== row.seen));
    const waiting = await readDrawings(now, stale.toSorted((a, b) => b.touched - a.touched)).catch(error => {
      // The slides read before one that could not be are drawn again, so what is new on them is
      // marked as it now is.
      if (loaded && now === generation) showChanges();
      throw error;
    });
    if (!waiting) return;
    // A picture or a font that could not be read is asked for again, on a slide drawn again or not.
    for (const [id, picture] of pictures) if (picture.read && !picture.url) pictures.delete(id);
    showPictures();
    void showFonts([...drawings.values()].filter(slide => !slide.large));
    showChanges();
    status('');
    loaded = true;
    if (owed !== undefined && !moved) showSpot(owed);
    owed = undefined;
    saySpot();
    void awaitOutlines(now, waiting);
    ready = now;
    void drawNear();
  } catch (error) {
    if (now !== generation) return;
    status('');
    if (!loaded) return showError(error, 'presentation', load);
    // Slides already drawn stay, with the failure said under them.
    miss('This presentation could not be updated', load);
    unrefreshed = now;
    // The slides still shown are drawn on as the reader comes near them.
    ready = now;
    void drawNear();
  }
}

// ---------------------------------------------------------------------------------------------
// Where the reader is

// What an element with no text is called.
const NOUNS = { shape: 'Shape', line: 'Line', table: 'Table', image: 'Image', video: 'Video', chart: 'Chart' };

// The slide the view is on, by its ID: its number moves with the deck. One of several is labelled.
// An element picked is named after its slide, by its own ID, with its text as what is there.
// A slide only a change adds is no spot yet: a host is told of none that Google does not have.
// With none picked, text selected names the slide it is on, and else the slide last clicked on,
// either of which need not be the one the view is on. A range the deck was drawn again under may
// start in no slide: the view's it is then.
function here(range) {
  const node = picker.node();
  const slide = (node ?? range?.startContainer.parentElement)?.closest('[data-slide]')?.dataset.slide;
  const at = rows.findIndex(row => row.id === (slide ?? clicked));
  const on = slide === undefined && at < 0 ? viewed : at;
  const row = loaded ? rows[on] : undefined;
  if (!row?.was) return undefined;
  const number = rows.slice(0, on + 1).filter(kept => kept.slide).length;
  const label = row.slide ? `Slide ${number}` : `Deleted slide: ${row.title}`;
  if (!node) return { anchor: row.id, label: rows.length > 1 ? label : undefined };
  const element = elementOf(node);
  // A shape's text as it holds it, which is what an edit finds: a line for each paragraph and a
  // line break where one breaks a line, and none of the bullets drawn before them.
  const context = (element?.kind === 'shape' && element.text
    ? element.text.map(paragraph => paragraph.runs.map(run => run.text).join('')).join('\n').replaceAll('\u000b', '\n')
    : node.innerText)?.trim();
  const pending = takesIn(node, UNSAVED);
  const going = cards.get(row.id).spots.some(spot => spot.gone && spot.id === node.dataset.id);
  return {
    anchor: `${row.id}#${node.dataset.id}`,
    // By its text only where that is saved: a label says nothing a pending change wrote. One a
    // change deletes is still Google's to name, and is said to be going.
    label: `${label} › ${context && !pending ? quote(context) : NOUNS[element?.of ?? element?.kind] ?? 'Element'}${going ? ', being deleted' : ''}`,
    context,
    pending,
  };
}

// The spot the host sent this to, until the deck is read.
let owed;
// Whether the reader has scrolled, typed or pressed since the deck was shown and before its first
// read ends, which then leaves them where they are: at neither the spot owed nor the first change.
let moved = false;

// Shows the slide `anchor` names, and picks the element named after it. False for a slide no
// longer there. An element no longer there leaves the reader on its slide.
function showSpot(anchor) {
  const [slide, id] = anchor.split('#');
  const card = rows.some(row => row.id === slide) && cards.get(slide);
  if (!card) return false;
  // Chosen over text the reader had selected, which is no longer where they are.
  getSelection().removeAllRanges();
  // Its own scroll, which moves no reader on from what it picks.
  picker.keep();
  led = slide;
  clicked = undefined;
  card.node.scrollIntoView({ block: 'start' });
  markSlide();
  const stage = card.stages[0]?.[0];
  // First, as a pick that changes forgets the element this was sent to.
  picker.set(stage && id !== undefined ? pickable(stage.querySelector(drawnAs(id))) : undefined);
  // A slide being read has its element picked as it is drawn (paint()), unless this is sent
  // elsewhere or the reader moves first. One listed by title shows none to pick.
  sent = stage || card.listed || id === undefined ? undefined : { slide, id };
  return true;
}

// Sends the reader to the spot `anchor` names (GadgetHost.onNavigate()). It is one here() gave,
// but may come from anywhere, so it only chooses what to show.
async function goTo(anchor) {
  if (loaded) return showSpot(anchor);
  // Kept for the read that reaches the deck: a refresh may start one that overtakes this, and
  // one that fails may be tried again.
  owed = anchor;
  await load();
  // Not read, as when Google could not be reached: the slide may well still be there. The read
  // that reaches the deck has gone there itself, unless the reader went elsewhere first, and they
  // may have moved on since.
  return !loaded || rows.some(row => row.id === anchor.split('#')[0]);
}

export default {
  async main(session, host) {
    gadget = session;
    // Set up here, not on import: this module's own scope builds nothing, and a Drive connection's
    // frame holds the previews of all three kinds of file and starts one. ui/chrome.js builds the
    // chrome the previews share when it is imported.
    document.head.append(slideStyles, styleSheet);
    // Without the changes marked each slide is as it will be: one shown as saved goes back to that.
    marks = markChanges(on => {
      if (!on) {
        for (const card of cards.values()) {
          if (card.view !== 'before' || !card.after) continue;
          card.view = 'after';
          showViews(card);
          paint(card, true);
        }
        showPictures();
      }
      markSlide();
      saySpot();
    });
    // A step to a slide leads the reader there from the text they selected, what they picked and
    // the element they were sent to, though a deck too short to scroll there rests on another.
    pager = partNavigator('slide', target => {
      sent = undefined;
      lead(target.dataset.slide);
    }, true);
    sized = new ResizeObserver(entries => entries.forEach(({ target }) => scale(target)));
    watchNear();
    let height = innerHeight;
    addEventListener('resize', () => {
      if (innerHeight === height) return;
      height = innerHeight;
      watchNear();
    });
    // A slide's title and the names of its changes are written unmarked: only what is drawn of
    // the slide and of its notes is text to tell.
    saySpot = reportSpot(host, here, UNSAVED, '.sheet, .notes > div');
    // A click on a slide is on that slide, of several in view as of one: told before it picks, or
    // lets go of, what it lands on, so the host hears of no other.
    page.addEventListener('click', event => {
      const slide = !event.target.closest('button') && event.target.closest('[data-slide]')?.dataset.slide;
      if (!slide || slide === clicked) return;
      clicked = slide;
      saySpot();
    }, { capture: true });
    // A click on the slide itself picks none.
    picker = picking(pickable, () => {
      sent = undefined;
      framePick();
      saySpot();
    });
    // The reader's own scrolling, typing or pressing forgets the element this was sent to, and
    // leaves them where they are when the deck's first read ends.
    onReaderMove(() => {
      sent = undefined;
      moved = true;
    });
    addEventListener('scroll', () => {
      // A scroll of the reader's own takes them from the slide they were led to.
      if (!picker.kept()) led = undefined;
      requestAnimationFrame(markSlide);
    }, { passive: true });
    // The filmstrip opened or closed brings its thumbnails near the view or takes them from it.
    outline.addEventListener('outlinechange', () => {
      markSlide();
      showPictures();
      void drawNear();
    });
    // Text is copied as the deck has it, without the joiners slide.js sets its lines with.
    addEventListener('copy', event => {
      event.clipboardData.setData('text/plain', String(getSelection()).replaceAll('\u2060', ''));
      event.preventDefault();
    });
    // The slides are drawn after they are laid out, which moves those under them.
    new ResizeObserver(() => markSlide()).observe(page);
    loadOnRefresh(load);
    // The host sends this to the slide the reader left, if there is one, once the deck is read.
    await host.onNavigate(goTo);
    if (!generation) void load();
  },
};
