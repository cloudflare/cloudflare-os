// The preview of an upload waiting for approval (CloudflareWorkersGatekeeper.getGadgetUi()):
// gadget-format client code that runs in the gadget UI frame, whose page starts it with
// main(session, host). The host says which change to draw, by the anchor its card holds.
// Everything drawn is code or names someone else wrote, so it only ever goes in as text.

const STYLE = `
  :root { color-scheme: light dark; --page: #fff; --desk: #f6f6f6; --ink: #1f1f1f; --dim: #6b6b6b;
    --line: rgb(0 0 0 / .12); --add: #e6f6ea; --add-ink: #12652e; --cut: #fdecea; --cut-ink: #a01c13;
    --note: #fff4d6; --note-ink: #6d4a00; }
  @media (prefers-color-scheme: dark) { :root { --page: #1c1c1c; --desk: #131313; --ink: #ededed;
    --dim: #a0a0a0; --line: rgb(255 255 255 / .14); --add: #12331d; --add-ink: #8fdba6;
    --cut: #3d1a17; --cut-ink: #f5a89f; --note: #3a2e0d; --note-ink: #f2d489; } }
  body { margin: 0; padding: 20px; background: var(--desk); color: var(--ink);
    font: 14px/1.5 'Inter Variable', Inter, ui-sans-serif, system-ui, sans-serif; }
  main { max-width: 1000px; margin: 0 auto; }
  h1 { margin: 0; font-size: 16px; line-height: 1.4; overflow-wrap: anywhere; }
  h2 { margin: 20px 0 8px; font-size: 13px; }
  p { margin: 4px 0 0; color: var(--dim); overflow-wrap: anywhere; }
  .note { margin-top: 12px; padding: 8px 12px; border-radius: 8px; background: var(--note); color: var(--note-ink); }
  button { margin-top: 12px; padding: 4px 12px; border: 1px solid var(--line); border-radius: 8px;
    background: var(--page); color: inherit; font: inherit; cursor: pointer; }
  button:focus-visible, summary:focus-visible, pre:focus-visible { outline: 2px solid #2b7fff; outline-offset: 2px; }
  ul { margin: 0; padding: 8px 12px 8px 28px; border: 1px solid var(--line); border-radius: 8px; background: var(--page); }
  li { overflow-wrap: anywhere; }
  .file { margin-top: 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--page); overflow: hidden; }
  .head { padding: 8px 12px; overflow-wrap: anywhere; }
  summary.head { cursor: pointer; }
  .name { font-weight: 600; }
  .about { margin-left: 8px; color: var(--dim); }
  pre { margin: 0; border-top: 1px solid var(--line); overflow-x: auto; font: 12px/1.6 ui-monospace, Menlo, Consolas, monospace; }
  pre > div { width: max-content; min-width: 100%; }
  pre span { display: block; padding: 0 12px; white-space: pre; }
  .added { background: var(--add); color: var(--add-ink); }
  .removed { background: var(--cut); color: var(--cut-ink); }
  .hunk { color: var(--dim); background: var(--desk); }
`;

/** A diff longer than this starts folded, and is only drawn once someone opens it. */
const OPEN_CHARACTERS = 60_000;

const KINDS = { '+': 'added', '-': 'removed', '@': 'hunk', '\\': 'hunk' };

function element(name, properties = {}, ...children) {
  const made = Object.assign(document.createElement(name), properties);
  made.append(...children);
  return made;
}

function drawDiff(diff) {
  // One at a time: a long diff has more lines than a call can take arguments.
  const lines = document.createDocumentFragment();
  for (const line of diff.split('\n')) {
    lines.append(element('span', { className: KINDS[line[0]] ?? '', textContent: line || ' ' }));
  }
  return element('pre', { tabIndex: 0 }, element('div', {}, lines));
}

function drawFile({ name, status, lines, notes, diff }) {
  const about = [
    status,
    ...(lines && status !== 'unchanged' ? [`+${lines.added} -${lines.removed} lines`] : []),
    ...notes,
  ].join(', ');
  const head = [
    element('span', { className: 'name', textContent: name }),
    element('span', { className: 'about', textContent: about }),
  ];
  if (!diff) return element('div', { className: 'file head' }, ...head);
  const file = element('details', { className: 'file' }, element('summary', { className: 'head' }, ...head));
  const draw = () => { if (file.open && !file.querySelector('pre')) file.append(drawDiff(diff)); };
  file.addEventListener('toggle', draw);
  file.open = diff.length <= OPEN_CHARACTERS;
  draw();
  return file;
}

const drawList = (title, items) => items.length
  ? [element('h2', { textContent: title }),
    element('ul', {}, ...items.map(item => element('li', { textContent: item })))]
  : [];

/** What to show for each state a change can be in. */
function drawChange(preview) {
  const { state } = preview;
  if (state === 'settled') {
    return [
      element('h1', { textContent: 'No longer waiting for approval' }),
      element('p', { textContent: 'This change was already approved or denied, so there is nothing left to compare.' }),
    ];
  }
  if (state === 'failed') {
    return [
      element('h1', { textContent: preview.isUnknown ? 'This change may or may not have happened' : 'This change was not made' }),
      element('p', { textContent: preview.reason }),
      element('p', { textContent: 'It was approved, but its card stays open until you deny it. It will not be sent again, so there is nothing to compare.' }),
    ];
  }
  if (state === 'unavailable') {
    return [
      element('h1', { textContent: 'This change cannot be compared now' }),
      element('p', { textContent: preview.reason }),
    ];
  }
  return [
    element('h1', { textContent: preview.title }),
    element('p', { textContent: preview.live
      ? `Waiting for approval. Compared with what is live now: ${preview.live}.`
      : 'Waiting for approval. Nothing is live yet, so every file is new.' }),
    ...(preview.stale ? [element('div', {
      className: 'note',
      textContent: 'Something else went live after this was asked for, so approving it will not send it. Deny it and ask again.',
    })] : []),
    element('h2', { textContent: 'Files' }),
    ...preview.files.map(drawFile),
    ...drawList('Settings that change', preview.settings),
    ...drawList('Bindings', preview.bindings),
  ];
}

async function main(session, host) {
  document.head.append(element('style', { textContent: STYLE }));
  const page = element('div');
  page.setAttribute('aria-live', 'polite');
  let shown;
  // Stays on the page while what is above it is replaced, or a keyboard user would lose their place.
  const again = element('button', { type: 'button', textContent: 'Check again', hidden: true, onclick: () => show(shown) });
  document.body.replaceChildren(element('main', {}, page, again));
  let turn = 0;

  // Asked again each time, never kept: access can end, and the change can be decided, at any moment.
  async function show(anchor) {
    shown = anchor;
    const mine = turn += 1;
    page.replaceChildren(element('p', { textContent: 'Comparing with what is live...' }));
    let preview;
    try {
      preview = await session.previewChange(anchor);
    } catch {
      preview = { state: 'unavailable', reason: 'The connection could not be reached. Try again.' };
    }
    if (mine !== turn) return true;
    page.replaceChildren(...drawChange(preview));
    again.hidden = preview.state === 'settled';
    if (preview.state === 'settled') return false;
    host.reportFocus({ anchor, label: (preview.title ?? 'A change waiting for approval').slice(0, 120) });
    return true;
  }

  // The anchor can come from a link, so it only ever selects what to show.
  await host.onNavigate(anchor => show(anchor.split(' ')[0]));
  if (shown === undefined) {
    page.replaceChildren(
      element('h1', { textContent: 'No change is selected' }),
      element('p', { textContent: 'Open an upload from its approval card to compare it with the live version.' }),
    );
  }
}

export default { main };
