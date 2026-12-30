// Sets the boxes of a Google Doc tab (draw.js) on sheets of paper, as Google Docs does: each
// sheet with its section's margins, header and footer, the body flowing down its columns, and a
// paragraph or a table that a page ends in carried on at the top of the next.
//
// The sheets are measured as they are filled, so they must be laid out at their own size: the
// preview scales them only afterwards.

import { make } from './ui/chrome.js';
import { carry, fitRows, join, joined, settle, PX } from './draw.js';

const styleSheet = document.createElement('style');
styleSheet.textContent = `
  /* Paper is the document's own, in the light and in the dark: its colors were chosen for it. */
  .sheet { position: relative; box-sizing: border-box; margin: 0 auto 16px; background: #fff;
    color: #000; color-scheme: light; border-radius: 2px; box-shadow: var(--paper);
    overflow: hidden; isolation: isolate; animation: arrive .25s ease-out; }
  .sheet > :is(.head, .foot, .body) { position: absolute; top: 0; left: 0; right: 0; box-sizing: border-box; }
  .area { display: flex; box-sizing: border-box; }
  .col { position: relative; flex: none; min-width: 0; }
  .col.ruled::before { content: ''; position: absolute; top: 0; bottom: 0; left: calc(var(--gap) / -2);
    border-left: 1px solid #000; }
  /* A section read from the right fills its columns from the right, whichever way their text reads. */
  .area.rtl { flex-direction: row-reverse; }
  .area.rtl > .ruled::before { left: auto; right: calc(var(--gap) / -2); }
  .notes { position: absolute; bottom: 0; left: 0; right: 0; box-sizing: border-box; }
  .notes::before { content: ''; display: block; width: 144pt; margin: 6pt 0; border-top: 1px solid #000; }
  /* A sheet as long as what is on it: a pageless document, or one read change by change. */
  .sheet.endless > .body { position: static; }
  .pagebreak { display: flex; align-items: center; gap: 8pt; margin: 12pt 0; color: #80868b;
    font: 8pt/1 Arial, sans-serif; letter-spacing: .06em; text-transform: uppercase; white-space: nowrap; }
  .pagebreak::before, .pagebreak::after { content: ''; flex: 1; border-top: 1px dashed #c4c7c5; }
`;
/** This module's styles, which the preview that draws with it puts in its frame. */
export { styleSheet as pageStyles };

/** How far past its room a box may reach and still fit: what laying it out may be out by. */
const SLACK = .1;

const boxOf = element => element.getBoundingClientRect();
/** Where `element` ends down the page, short of the space under a paragraph, which may hang off the foot of a page. */
const footOf = element => boxOf(element).bottom - (parseFloat(element.style.paddingBottom) || 0);

/**
 * The lines of a paragraph as the browser broke them: where the box of each starts and ends down
 * the page, and the first thing on it, a text node from its character `offset` or an element.
 */
function linesOf(element) {
  const lines = [];
  const range = document.createRange();
  const add = (node, top, bottom, start) => {
    if (bottom <= top) return;
    const line = lines.at(-1);
    // Everything on a line is inside the line's box, however small or large it is set.
    if (line && (top + bottom) / 2 < line.bottom) {
      line.top = Math.min(line.top, top);
      line.bottom = Math.max(line.bottom, bottom);
    } else {
      lines.push({ top, bottom, node, start });
    }
  };
  const visit = parent => {
    const style = getComputedStyle(parent);
    // Text is drawn higher than the line keeps it, and the line keeps its line height for it.
    const moved = parseFloat(style.top) || 0;
    const tall = parseFloat(style.lineHeight) || 0;
    for (const node of parent.childNodes) {
      // A soft break is measured as text is: alone on a line, it is where that line starts.
      const soft = node.nodeName === 'BR';
      if (soft || node.nodeType === Node.TEXT_NODE) {
        if (!soft) range.selectNodeContents(node);
        for (const [n, rect] of [...(soft ? node : range).getClientRects()].entries()) {
          const top = rect.top - moved - (tall - rect.height) / 2;
          if (rect.height) add(node, top, top + tall, n === 0);
        }
      } else if (node.nodeType !== Node.ELEMENT_NODE || node.matches('.lift, .row, .tick') ||
          node.style.float || node.style.position === 'absolute') {
        // Set against the paragraph rather than on a line of it.
      } else if (node.matches('.obj, .marker, .chip, .rule')) {
        const rect = boxOf(node);
        const box = getComputedStyle(node);
        const top = rect.top - (parseFloat(box.top) || 0) - parseFloat(box.marginTop);
        add(node, top, top + parseFloat(box.marginTop) + rect.height + parseFloat(box.marginBottom), true);
      } else {
        visit(node);
      }
    }
  };
  visit(element);
  return lines;
}

/** The character of text node `node` that the line under `edge` starts with. */
function lineStart(node, edge) {
  const range = document.createRange();
  const under = offset => {
    range.setStart(node, offset);
    range.setEnd(node, offset + 1);
    const [rect] = range.getClientRects();
    return !!rect && (rect.top + rect.bottom) / 2 > edge;
  };
  let low = 0;
  let high = node.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (under(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** Takes what `element` holds from `node` on, at `offset` of its text, into a paragraph that carries it on. */
function cut(element, node, offset) {
  const range = document.createRange();
  if (offset > 0) {
    range.setStart(node, offset);
  } else {
    // From before the outermost box that starts here, so no empty copy of it is left behind.
    let start = node;
    while (start.parentNode !== element && !start.previousSibling) start = start.parentNode;
    range.setStartBefore(start);
  }
  range.setEndAfter(element.lastChild);
  const rest = element.cloneNode(false);
  rest.append(range.extractContents());
  element.classList.add('cut');
  rest.classList.add('rest');
  for (const name of ['role', 'aria-level', 'data-heading', 'data-before']) rest.removeAttribute(name);
  carry(element, rest);
  return rest;
}

/**
 * Ends a paragraph at `bottom`: answers with the paragraph that carries it on, with the element
 * itself when none of it may stay, or with nothing when all of it does. `forced` says something
 * must stay, as when the paragraph is the first thing in its column.
 */
function splitParagraph(element, bottom, forced) {
  const lines = linesOf(element);
  const end = footOf(element);
  // Where line `count` ends.
  const edge = count => count < lines.length ? lines[count - 1].bottom : end;
  let fits = 0;
  while (fits < lines.length && edge(fits + 1) <= bottom + SLACK) fits++;
  let keep = fits;
  if ('whole' in element.dataset) keep = 0;
  // Neither a first line nor a last is left on a page alone.
  if ('pairs' in element.dataset && keep === lines.length - 1) keep--;
  if ('pairs' in element.dataset && keep < 2) keep = 0;
  if (keep === 0 && forced) keep = Math.max(1, fits);
  if (keep >= lines.length) return undefined;
  if (keep === 0) return element;
  const { node, start } = lines[keep];
  const offset = node.nodeType === Node.TEXT_NODE && !start ? lineStart(node, edge(keep)) : 0;
  return cut(element, node, offset);
}

/**
 * The seams of `cell` for what is carried on from it to the next page: those at its sides, which
 * go on down it, and the one under it, which leaves it. The one over it stays.
 */
const seamsOn = cell => [...cell.querySelectorAll(':scope > .seam:not(.above)')].map(seam => seam.matches('.below') ? seam : seam.cloneNode(true));

/** What a table cell holds: not its seams, which lie over it and take no room. */
const held = cell => [...cell.children].filter(child => !child.matches('.seam'));

/** What `cell` of a table holds past `bottom`, where the cell's padding ends, taken out of it. */
function takePast(cell, bottom) {
  const edge = bottom - parseFloat(getComputedStyle(cell).paddingBottom);
  const children = held(cell);
  const at = children.findIndex(child => footOf(child) > edge + SLACK);
  if (at < 0) return [];
  const rest = split(children[at], edge, false);
  return [...rest ? [rest] : [], ...children.slice(at + 1)];
}

/** Ends a table's row at `bottom`, if any cell of it has a line that fits: answers with the row that carries it on. */
function splitRow(row, bottom) {
  const cells = [...row.cells];
  const firsts = cells.map(cell => held(cell)[0]);
  const starts = firsts.some(first => {
    const line = first?.matches('.para') ? linesOf(first)[0] : first && boxOf(first);
    return line && line.bottom <= bottom + SLACK;
  });
  if (!starts) return undefined;
  const taken = cells.map(cell => takePast(cell, bottom));
  // A row that would keep nothing is not ended here: one whose paragraph must stay whole, and
  // is taller than a page, would be carried on from every page, never drawn. Nor is one that
  // would carry nothing on, being too tall only by the least height it is set.
  if (taken.every(past => !past.length) || firsts.every((first, n) => taken[n][0] === first)) return undefined;
  const rest = row.cloneNode(false);
  rest.style.height = '';
  delete rest.dataset.least;
  for (const [n, cell] of cells.entries()) rest.appendChild(cell.cloneNode(false)).append(...taken[n], ...seamsOn(cell));
  return rest;
}

/** Ends a table at `bottom`, between two rows or inside one: answers as splitParagraph() does. */
function splitTable(table, bottom, forced) {
  const rows = [...table.tBodies[0].rows];
  let heads = rows.filter(row => 'header' in row.dataset);
  let at = rows.findIndex(row => boxOf(row).bottom > bottom + SLACK);
  if (at < 0) return undefined;
  const whole = 'unbroken' in rows[at].dataset || 'header' in rows[at].dataset;
  const part = whole ? undefined : splitRow(rows[at], bottom);
  if (!part && at <= heads.length) {
    if (!forced) return table;
    // A row taller than its page stays, and the table goes on after it: without the rows it
    // repeats, where it is those that are too tall, as each page would hold nothing else.
    if (at < heads.length) {
      for (const head of heads) delete head.dataset.header;
      heads = [];
    }
    if (++at >= rows.length) return undefined;
  }
  const rest = table.cloneNode(false);
  const group = table.querySelector(':scope > colgroup');
  if (group) rest.append(group.cloneNode(true));
  const body = rest.appendChild(make('tbody'));
  // The rows a table repeats at the top of each page: not the seams over and under them, which
  // say where a row went or came, and that is on the first page.
  if (at >= heads.length) {
    body.append(...heads.map(head => head.cloneNode(true)));
    for (const seam of body.querySelectorAll(':scope > tr > td > .seam:is(.above, .below)')) seam.remove();
  }
  const moved = part ? [part, ...rows.slice(at + 1)] : rows.slice(at);
  // A cell merged down past the break is carried on, with what it holds past there, beside the
  // rows it still spans: with nothing where it would keep nothing, as a row that would is not ended.
  for (const [index, row] of rows.slice(0, at).entries()) {
    for (const cell of row.cells) {
      const left = index + cell.rowSpan - at;
      if (left <= 0) continue;
      const more = cell.cloneNode(false);
      const past = takePast(cell, bottom);
      more.append(...past[0] === held(cell)[0] ? [] : past, ...seamsOn(cell));
      more.rowSpan = left;
      cell.rowSpan = at - index + (part ? 1 : 0);
      const after = [...moved[0].cells].find(other => Number(other.dataset.column) > Number(cell.dataset.column));
      moved[0].insertBefore(more, after ?? null);
    }
  }
  // What stays of a row ended is as tall as what is left in it, and in the cells merged down to it.
  if (part) fitRows([rows[at]]);
  body.append(...moved);
  return rest;
}

function split(element, bottom, forced) {
  if (element.matches('.para')) return splitParagraph(element, bottom, forced);
  if (element.matches('table')) return splitTable(element, bottom, forced);
  return forced ? undefined : element;
}

// A break of `kind` and what a change does with it, which `from`, the break or what it is in, says.
function breakOf(kind, from) {
  const marked = from.closest('.added, .removed');
  return { kind, change: !marked ? '' : marked.matches('.added') ? ' came' : ' gone' };
}

/**
 * Sets `items` on sheets in `root`, in place of what it holds. An item is `{ element }`, a box of
 * draw.js; `{ element, gap: true }`, a mark that takes no room; or `{ section }`, where that
 * section of `drawing` starts. `draw(blocks)` gives the elements of a header, a footer or a
 * footnote. An `endless` drawing is one sheet as long as the items, with neither.
 */
export function paginate(root, drawing, items, draw, endless) {
  const { page } = drawing;
  root.replaceChildren();
  let section = drawing.sections[0];
  // Whether the next sheet is the first of its section.
  let first = true;
  let number = 0;
  let sheet;
  let area;
  let column;
  // What the column being filled holds.
  let placed = [];
  const sheets = [];

  function newArea() {
    const empty = area && !area.element.querySelector('.col > *');
    if (empty) area.element.remove();
    const { margins, columns } = section;
    const element = sheet.body.appendChild(make('div', section.rightToLeft ? 'area rtl' : 'area'));
    element.style.padding = `0 ${margins.right}pt 0 ${margins.left}pt`;
    const room = (section.landscape ? page.height : page.width) - margins.left - margins.right;
    const list = columns ?? [{ width: room, gap: 0 }];
    const gaps = list.slice(0, -1).reduce((sum, { gap }) => sum + gap, 0);
    area = {
      element,
      at: 0,
      // Whether nothing is above it on its sheet, so that its columns are as tall as any get.
      top: !area || empty && area.top,
      columns: list.map(({ width, gap }, n) => {
        const box = element.appendChild(make('div', section.columnRule && n ? 'col ruled' : 'col'));
        box.style.width = `${width || (room - gaps) / list.length}pt`;
        if (n < list.length - 1) box.style[section.rightToLeft ? 'marginLeft' : 'marginRight'] = `${gap}pt`;
        if (n) box.style.setProperty('--gap', `${list[n - 1].gap}pt`);
        return box;
      }),
    };
    column = area.columns[0];
    placed = [];
  }

  function newSheet() {
    const before = number;
    number = first && section.pageNumberStart !== undefined ? section.pageNumberStart : number + 1;
    const { margins } = section;
    const element = root.appendChild(make('section', endless ? 'sheet endless' : 'sheet'));
    element.style.width = `${section.landscape ? page.height : page.width}pt`;
    if (!endless) element.style.height = `${section.landscape ? page.width : page.height}pt`;
    if (page.background) element.style.background = page.background;
    element.setAttribute('aria-label', `Page ${sheets.length + 1}`);
    const body = make('div', 'body');
    if (endless) {
      body.style.padding = `${margins.top}pt 0 ${margins.bottom}pt`;
    } else {
      const even = drawing.evenPages && number % 2 === 0;
      // The header or footer this page takes, set its margin from the page's edge: the body
      // keeps clear of its paragraphs, and not of what is tethered to them.
      const part = (kind, name) => {
        const blocks = drawing[`${kind}s`][section.firstPage && first ? section[`first${name}`]
          : even ? section[`even${name}`] : section[kind]];
        if (!blocks?.length) return 0;
        const box = element.appendChild(make('div', kind === 'header' ? 'head' : 'foot'));
        box.style.padding = `0 ${margins.right}pt 0 ${margins.left}pt`;
        box.append(...joined(draw(blocks)));
        for (const field of box.querySelectorAll('[data-field="pageNumber"]')) field.textContent = number;
        settle(box);
        const height = boxOf(box.lastElementChild).bottom - boxOf(box).top;
        const edge = margins[kind] * PX;
        box.style.top = `${kind === 'header' ? edge : boxOf(element).height - edge - height}px`;
        return edge + height;
      };
      body.style.top = `${Math.max(margins.top * PX, part('header', 'Header') + (section.headerGap ?? 0) * PX)}px`;
      body.style.bottom = `${Math.max(margins.bottom * PX, part('footer', 'Footer'))}px`;
    }
    element.append(body);
    sheets.push(sheet = { element, body, number, before, empty: true });
    first = false;
    area = undefined;
    newArea();
  }

  function nextColumn() {
    if (++area.at < area.columns.length) {
      column = area.columns[area.at];
      placed = [];
    } else {
      newSheet();
    }
  }

  function enter(index) {
    const turned = !!drawing.sections[index].landscape !== !!section.landscape;
    section = drawing.sections[index];
    if (endless || !(section.newPage || turned)) return void newArea();
    first = true;
    // A section that starts where a sheet has only just been taken has that sheet over.
    if (sheet.empty) {
      sheets.pop().element.remove();
      number = sheet.before;
    }
    newSheet();
  }

  // Where the column being filled ends: at the foot of the body, or at the footnotes over it.
  const limit = () => boxOf(sheet.body).bottom - (sheet.notes ? boxOf(sheet.notes).height : 0);

  // Sets under the body the footnotes `element` refers to, and answers with each and its text.
  function footnotes(element) {
    return [...element.querySelectorAll('[data-footnote]')].flatMap(reference => {
      const blocks = drawing.footnotes[reference.dataset.footnote];
      if (!blocks) return [];
      if (!sheet.notes) {
        sheet.notes = sheet.body.appendChild(make('div', 'notes'));
        sheet.notes.style.padding = `0 ${section.margins.right}pt 0 ${section.margins.left}pt`;
      }
      const text = sheet.notes.appendChild(make('div'));
      text.append(...joined(draw(blocks)));
      const mark = reference.cloneNode(true);
      delete mark.dataset.footnote;
      text.querySelector('.para')?.prepend(mark);
      settle(text);
      return [{ reference, text }];
    });
  }

  function leave(notes, element) {
    for (const { reference, text } of notes) if (!element?.contains(reference)) text.remove();
    if (sheet.notes && !sheet.notes.firstElementChild) sheet.notes = void sheet.notes.remove();
  }

  newSheet();
  const queue = items.toReversed();
  // The break the paragraph before this one ended in, once all of that one is placed.
  let broken;
  while (queue.length) {
    const item = queue.pop();
    if (item.section !== undefined) {
      enter(item.section);
      continue;
    }
    const { element } = item;
    const before = item.before ?? broken ?? (element.dataset.before && breakOf(element.dataset.before, element));
    broken = undefined;
    // A paragraph ends at a page or column break in it, and what follows starts the next: the
    // rest of it, or the paragraph after it when the break is the last thing in it.
    const mark = element.querySelector('.brk');
    if (mark) {
      mark.classList.remove('brk');
      const made = breakOf(mark.dataset.break, mark);
      // A mark of what is left out after it takes no line: the paragraph ends at the break still.
      let next = mark.nextSibling;
      while (next.matches?.('.tick')) next = next.nextSibling;
      if (next === element.lastChild) item.after = made;
      else queue.push({ ...item, element: cut(element, mark.nextSibling, 0), before: made });
    }
    if (before && endless) column.appendChild(make('div', `pagebreak${before.change}`, before.kind === 'page' ? 'Page break' : 'Column break'));
    // On its pages a break shows only as where a page or a column ends. One that a change brings
    // or takes away is said there, where the changes are marked, in a line that takes no room.
    else if (before?.change && !sheet.empty && root.classList.contains('redline')) column.appendChild(make('div', `pagebreak paged${before.change}`, before.kind === 'page' ? 'Page break' : 'Column break'));
    if (endless || !before || sheet.empty) { /* Nothing ends here. */ }
    else if (before.kind === 'page') newSheet();
    else nextColumn();
    column.append(element);
    if (!item.gap) join(placed.findLast(other => !other.gap)?.element, element);
    settle(element);
    if (endless || item.gap) {
      placed.push(item);
      broken = item.after;
      continue;
    }
    sheet.empty = false;
    const notes = footnotes(element);
    const bottom = limit();
    const rest = footOf(element) <= bottom + SLACK ? undefined
      : split(element, bottom, placed.length === 0 && area.top);
    if (rest !== element) {
      leave(notes, element);
      placed.push({ ...item, notes });
      if (!rest) {
        broken = item.after;
        continue;
      }
      queue.push({ ...item, element: rest, before: undefined });
      nextColumn();
      continue;
    }
    // None of it may stay, so it goes on to the next column, with what is kept beside it.
    leave(notes);
    element.remove();
    queue.push(item);
    let kept = placed.length;
    while (kept > 0 && 'next' in (placed[kept - 1].element.dataset)) kept--;
    // A column that is all kept beside it stays where it starts a sheet: it would go on for ever.
    if (kept > 0 || !area.top) {
      for (const moved of placed.splice(kept).toReversed()) {
        leave(moved.notes ?? []);
        moved.element.remove();
        queue.push(moved);
      }
    }
    nextColumn();
  }

  for (const { element, number } of sheets) {
    for (const field of element.querySelectorAll('[data-field]')) {
      field.textContent = field.dataset.field === 'pageCount' ? sheets.length : number;
    }
  }
}
