/** The page an approval card opens, which shows a waiting change beside what is live. */

import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";

/** For `Gatekeeper.getGadgetUi()`. The session it is given has to offer `previewChange(anchor)`. */
export const PREVIEW_UI: UiModule[] = [{
  path: "client.js",
  code: `// Everything drawn is live data or someone's request, so it only ever goes in as text.
const STYLE = 'body{margin:0;padding:20px;font:14px/1.5 system-ui,sans-serif;color-scheme:light dark}'
  + '.pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}'
  + 'pre{margin:0;padding:8px;border:1px solid #8886;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere}';
const element = (tag, textContent, ...children) => {
  const made = Object.assign(document.createElement(tag), textContent === undefined ? {} : { textContent });
  made.append(...children);
  return made;
};
function draw(preview) {
  if (preview.state === 'settled') return [element('h2', 'No longer waiting for approval')];
  if (preview.state === 'unavailable') return [element('h2', 'Nothing to compare'), element('p', preview.reason)];
  return [
    element('h2', preview.title),
    ...(preview.stale ? [element('p', 'What is live changed since this was asked for, so approving it will not send it.')] : []),
    ...preview.comparison.flatMap(({ label, before, after }) => {
      const pair = element('div', undefined, element('pre', before || '(empty)'), element('pre', after || '(empty)'));
      pair.className = 'pair';
      return [element('h3', label + ': now, and after approval'), pair];
    }),
  ];
}
export default {
  async main(session, host) {
    document.head.append(element('style', STYLE));
    const page = document.body.appendChild(element('main'));
    let turn = 0;
    await host.onNavigate(async anchor => {
      const mine = turn += 1;
      page.replaceChildren(element('p', 'Comparing with what is live...'));
      const preview = await session.previewChange(anchor.split(' ')[0])
        .catch(() => ({ state: 'unavailable', reason: 'The connection could not be reached.' }));
      if (mine === turn) page.replaceChildren(...draw(preview));
      return preview.state !== 'settled';
    });
  },
};
`,
}];
