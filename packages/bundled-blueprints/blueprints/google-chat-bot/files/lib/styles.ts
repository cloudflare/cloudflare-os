// The page's stylesheet. Colours are the variables at the top, which dark mode replaces; the Google
// Chat card in the Test tab has its own, so that it looks like Google Chat and not like this page.

export const STYLES = `
:root {
  color-scheme: light;
  --bg: #f7f6f3;
  --surface: #ffffff;
  --sunken: #f0efe9;
  --text: #171717;
  --text-2: #4b4a46;
  --muted: #66645e;
  --line: rgba(23, 23, 23, 0.08);
  --line-strong: rgba(23, 23, 23, 0.15);
  /* Outlines what is selected, and draws the slider: 3:1 against both --surface and --sunken. */
  --track: rgba(23, 23, 23, 0.55);
  --hover: rgba(23, 23, 23, 0.04);
  --accent: #d95f18;
  --accent-fill: #e86a17;
  --accent-soft: #fef3ea;
  --ok: #16803c;
  --ok-soft: #ecfdf3;
  --warn: #9a5b13;
  --warn-soft: #fef3ea;
  --bad: #c4322b;
  --bad-soft: #fef2f2;
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.03);
  --shadow-nav: 0 2px 12px rgba(0, 0, 0, 0.06), 0 1px 2px rgba(0, 0, 0, 0.04);
  --chat-bg: #ffffff;
  --chat-text: #1f1f1f;
  --chat-muted: #5f6368;
  --chat-line: #dadce0;
  --chat-link: #0b57d0;
  --chat-code: #f1f3f4;
  --ease: 150ms cubic-bezier(0.2, 0, 0, 1);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #0f1012;
    --surface: #17181c;
    --sunken: #212329;
    --text: #f3f4f6;
    --text-2: #b5b8c0;
    --muted: #828690;
    --line: rgba(255, 255, 255, 0.08);
    --line-strong: rgba(255, 255, 255, 0.15);
    --track: rgba(255, 255, 255, 0.4);
    --hover: rgba(255, 255, 255, 0.05);
    --accent: #f6821f;
    --accent-soft: rgba(246, 130, 31, 0.14);
    --ok: #4ade80;
    --ok-soft: rgba(74, 222, 128, 0.12);
    --warn: #f6a654;
    --warn-soft: rgba(246, 130, 31, 0.14);
    --bad: #f87171;
    --bad-soft: rgba(248, 113, 113, 0.13);
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    --shadow-nav: 0 4px 20px rgba(0, 0, 0, 0.45);
    --chat-bg: #1e1f20;
    --chat-text: #e3e3e3;
    --chat-muted: #a8abb0;
    --chat-line: #444746;
    --chat-link: #a8c7fa;
    --chat-code: #303134;
  }
}

* { box-sizing: border-box; }
[hidden] { display: none !important; }
/* Keeps what the keyboard reaches clear of the bar. */
html { scroll-padding-top: 80px; }
body {
  margin: 0; min-height: 100vh;
  background: var(--bg); color: var(--text);
  font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Inter, Roboto, sans-serif;
  -webkit-font-smoothing: antialiased;
}
h1, h2, h3, p, ul, ol, pre, fieldset, legend { margin: 0; padding: 0; }
ul, ol { list-style: none; }
fieldset { border: 0; min-width: 0; }
a { color: inherit; }
small { font-size: 12.5px; color: var(--muted); }
button, input, textarea { font: inherit; color: inherit; }
button { cursor: pointer; }
button:disabled, button[aria-disabled="true"] { cursor: default; opacity: 0.5; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.icon { width: 16px; height: 16px; flex: none; }
.fine { font-size: 12.5px; color: var(--muted); }
.sr-only, .offscreen { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.problem { color: var(--bad); font-size: 13px; }
.problem:empty, .undo:empty { display: none; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
.notes { display: grid; gap: 8px; padding-left: 17px; list-style: disc; }
.notes strong { color: var(--text); font-weight: 600; }

/* ---- Controls ---- */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 34px; padding: 6px 13px; border-radius: 9px;
  border: 1px solid var(--line-strong); background: var(--surface); font-weight: 550; font-size: 13.5px; text-decoration: none;
}
.btn:hover:not(:disabled):not([aria-disabled="true"]) { background: color-mix(in srgb, var(--text) 5%, var(--surface)); }
.btn.primary { border-color: transparent; background: var(--text); color: var(--surface); }
.btn.primary:hover:not(:disabled):not([aria-disabled="true"]) { background: color-mix(in srgb, var(--text) 86%, var(--surface)); }
.btn.ghost { border-color: transparent; background: none; color: var(--text-2); }
.btn.ghost:hover:not(:disabled):not([aria-disabled="true"]) { background: var(--hover); color: var(--text); }
.btn.icon-only { min-height: 28px; padding: 6px; border-radius: 50%; }
.btn.compact { min-height: 28px; padding: 3px 9px; border-radius: 99px; font-size: 12.5px; white-space: nowrap; }
kbd { margin-left: 4px; font: 500 11px/1 var(--mono); opacity: 0.75; }
.link { display: inline-flex; align-items: center; gap: 5px; padding: 0; border: 0; background: none; font-weight: 600; font-size: 13.5px; white-space: nowrap; }
.link .icon { color: var(--accent); }
.link:hover .icon { transform: translateX(2px); }
input[type="text"], input[type="number"], textarea {
  width: 100%; padding: 8px 11px; border-radius: 9px;
  border: 1px solid var(--line-strong); background: var(--surface);
}
textarea { resize: vertical; line-height: 1.55; }
input[type="text"]:focus, input[type="number"]:focus, textarea:focus { outline: none; border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
::placeholder { color: var(--muted); opacity: 1; }
input[type="checkbox"] { accent-color: var(--accent-fill); }
/* Drawn here, as browsers darken the native track under an orange accent. */
input[type="range"] { appearance: none; height: 16px; margin: 0; background: linear-gradient(var(--track), var(--track)) center / 100% 4px no-repeat; cursor: pointer; }
input[type="range"]::-webkit-slider-thumb { appearance: none; width: 16px; height: 16px; border-radius: 50%; background: var(--accent-fill); }
input[type="range"]::-moz-range-thumb { width: 16px; height: 16px; border: 0; border-radius: 50%; background: var(--accent-fill); }
.field { display: grid; gap: 6px; min-width: 0; }
.field-label, .segmented legend { font-weight: 600; font-size: 13px; }
.field-label { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
.limit { color: var(--warn); font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; white-space: nowrap; }
.field-notice { color: var(--warn); font-weight: 550; overflow-wrap: anywhere; }
/* Out of the layout, not hidden, so that a screen reader is watching it when it fills. */
.field-notice:empty { position: absolute; }
.range { display: flex; align-items: center; gap: 12px; }
.range input { flex: 1; min-width: 0; }
.range output { min-width: 2ch; font-variant-numeric: tabular-nums; font-weight: 600; text-align: right; }
.segmented legend { margin-bottom: 6px; }
.segments { display: flex; flex-wrap: wrap; gap: 2px; padding: 3px; border-radius: 10px; background: var(--sunken); }
.segments label { flex: 1 1 auto; position: relative; cursor: pointer; }
.segments input { position: absolute; inset: 0; opacity: 0; margin: 0; cursor: pointer; }
.segments input + span { display: block; padding: 5px 10px; border-radius: 8px; text-align: center; color: var(--text-2); font-weight: 550; font-size: 13px; white-space: nowrap; }
.segments label:hover span { color: var(--text); }
.segments input:checked + span { background: var(--surface); color: var(--text); box-shadow: inset 0 0 0 1px var(--track); }
.segments input:focus-visible + span { outline: 2px solid var(--accent); }
.toggle { display: flex; gap: 11px; cursor: pointer; }
.toggle input { appearance: none; width: 34px; height: 20px; margin: 1px 0 0; flex: none; border-radius: 10px; background: var(--line-strong); position: relative; cursor: pointer; }
.toggle input::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3); }
.toggle input:checked { background: var(--accent-fill); }
.toggle input:checked::after { transform: translateX(14px); }
.toggle-text { display: grid; font-weight: 600; font-size: 13px; }
.toggle small { font-weight: 400; }
.badge { padding: 2px 9px; border-radius: 99px; background: var(--sunken); color: var(--text-2); font-size: 12px; font-weight: 550; }
.banner {
  display: flex; align-items: center; justify-content: space-between; gap: 8px 14px; margin-bottom: 16px; padding: 8px 8px 8px 16px;
  border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent); border-radius: 12px; background: var(--warn-soft); font-size: 13.5px;
}
.banner .btn { flex: none; min-height: 30px; padding: 4px 11px; }

/* ---- The bar ---- */
/* As wide as the page, so that what scrolls under the bar fades out below it and never shows beside it. */
.top {
  position: sticky; top: 0; z-index: 10; display: grid; grid-template-columns: minmax(0, 1fr); justify-items: center; padding: 14px 12px 12px;
  background: linear-gradient(var(--bg) calc(100% - 12px), transparent);
}
.bar {
  display: flex; align-items: center; gap: 10px; max-width: 100%; padding: 6px 8px; border-radius: 999px;
  background: var(--surface); border: 1px solid var(--line); box-shadow: var(--shadow-nav);
}
.brand { display: flex; align-items: center; gap: 9px; padding-left: 3px; white-space: nowrap; letter-spacing: -0.01em; }
.brand strong { font-weight: 650; }
.emblem { display: inline-grid; place-items: center; width: 28px; height: 28px; flex: none; border-radius: 8px; background: var(--text); color: var(--surface); }
.emblem svg { width: 70%; height: 70%; }
.emblem.small { width: 34px; height: 34px; border-radius: 50%; }
.emblem.tiny { width: 22px; height: 22px; border-radius: 50%; }
.divider { width: 1px; height: 20px; flex: none; background: var(--line-strong); }
.tabs { display: flex; gap: 2px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.tabs button {
  display: inline-flex; align-items: center; gap: 6px; padding: 6px 13px; border: 0; border-radius: 999px; background: none;
  color: var(--text-2); font-weight: 550; font-size: 13.5px; white-space: nowrap;
}
.tabs button:hover { color: var(--text); background: var(--hover); }
.tabs button[aria-selected="true"] { background: var(--sunken); color: var(--text); box-shadow: inset 0 0 0 1px var(--track); }
.tabs button:focus-visible { outline-offset: -2px; }
.tab-badge { padding: 0 6px; border-radius: 99px; background: var(--warn-soft); color: var(--warn); font-size: 11.5px; line-height: 18px; font-variant-numeric: tabular-nums; }
/* News, where the badge on Setup is something to do. */
#tab-activity .tab-badge { background: var(--sunken); color: var(--text-2); }
.where { display: flex; align-items: center; gap: 4px; }
.phase { display: inline-flex; align-items: center; gap: 7px; padding: 5px 9px; border: 0; border-radius: 99px; background: none; color: var(--text-2); font-size: 12.5px; font-weight: 550; white-space: nowrap; }
.phase:hover { background: var(--hover); color: var(--text); }
.phase .dot { color: var(--accent); }
.phase[data-phase="active"] .dot { color: var(--ok); }
.phase[data-phase="paused"] .dot { color: var(--warn); }
.offline { position: fixed; bottom: 18px; left: 50%; translate: -50%; z-index: 11; padding: 7px 15px; border-radius: 99px; background: var(--surface); border: 1px solid var(--line); box-shadow: var(--shadow-nav); color: var(--bad); font-size: 13px; font-weight: 550; }

/* ---- Tabs' layout ---- */
main { max-width: 1040px; margin: 0 auto; padding: 8px 24px 56px; }
main > .problem { margin-bottom: 16px; padding: 10px 16px; border-radius: 12px; background: var(--bad-soft); overflow-wrap: anywhere; }
.loading { padding: 80px 0; text-align: center; color: var(--muted); }
.panel { display: grid; gap: 18px; }
.panel:focus-visible { outline-offset: 8px; border-radius: 8px; }
.page-head { display: flex; flex-wrap: wrap; align-items: end; justify-content: space-between; gap: 10px; min-height: 60px; margin-bottom: 4px; }
.page-head h1 { font-size: 26px; font-weight: 700; line-height: 1.25; letter-spacing: -0.025em; }
.page-head p { color: var(--text-2); }
.columns { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(290px, 1fr); gap: 16px; align-items: start; }
.stack { display: grid; gap: 16px; min-width: 0; }
.card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; min-width: 0; padding: 20px 22px 22px; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); box-shadow: var(--shadow); }
.card:hover { border-color: var(--line-strong); }
.card > p, .card > .notes { font-size: 13.5px; color: var(--text-2); }
.card > .btn { justify-self: start; }
.card-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; min-height: 24px; }
.card-head h2, .disclosure h2 { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
.disclosure { display: block; padding: 0; }
.disclosure summary { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px; padding: 16px 44px 16px 22px; border-radius: 14px; position: relative; list-style: none; cursor: pointer; }
.disclosure summary::-webkit-details-marker { display: none; }
.disclosure summary:hover { background: var(--hover); }
.disclosure summary small { color: var(--text-2); }
.disclosure summary .icon { position: absolute; top: 20px; right: 20px; color: var(--text-2); }
.disclosure[open] summary .icon { transform: rotate(180deg); }
.disclosure-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; padding: 6px 22px 22px; }
.count { margin-left: 7px; color: var(--muted); font-weight: 500; font-variant-numeric: tabular-nums; }

/* ---- Studio and Listening ---- */
.save { display: flex; align-items: center; gap: 4px; min-height: 34px; }
.status { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--text-2); }
.status .dot { width: 6px; height: 6px; }
.status .saved { background: var(--ok); }
.status .saving { background: var(--accent); }
.status .bad { background: var(--bad); }
.hero { gap: 14px; padding: 22px 24px 24px; }
.hero .card-head h2 { font-size: 20px; font-weight: 650; letter-spacing: -0.02em; }
.hero textarea { min-height: 340px; padding: 14px 16px; border-radius: 11px; font-size: 15px; line-height: 1.65; }
.hero-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.templates { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.undo { display: flex; align-items: center; gap: 4px; margin: -6px 0; }
.undo .btn { color: var(--text); text-decoration: underline; text-underline-offset: 3px; }
.place { min-width: 0; font-weight: 600; font-size: 14px; overflow-wrap: anywhere; }
a.place { text-decoration-color: var(--track); text-underline-offset: 3px; }
a.place:hover { text-decoration-color: currentColor; }
a.place .icon { width: 13px; height: 13px; margin-left: 5px; vertical-align: -1px; color: var(--text-2); }
.upgrade { display: grid; justify-items: start; gap: 7px; padding-top: 14px; border-top: 1px solid var(--line); font-size: 13.5px; color: var(--text-2); }
.upgrade .link { color: var(--text); }
.tag-input { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px; border: 1px solid var(--line-strong); border-radius: 9px; }
.tag-input:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.tag-input input[type="text"] { flex: 1; min-width: 110px; width: auto; padding: 2px 5px; border: 0; background: none; box-shadow: none; }
.tags { display: contents; }
.tag { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; padding: 1px 3px 1px 10px; border-radius: 7px; background: var(--sunken); font-weight: 550; font-size: 13px; overflow-wrap: anywhere; }
.tag .btn { min-height: 22px; padding: 4px; }
.tag .icon { width: 12px; height: 12px; }
.sentence { padding-top: 14px; border-top: 1px solid var(--line); line-height: 2.5; }
.sentence .number { width: 68px; margin: 0 4px; padding: 5px 8px; line-height: 1.5; text-align: center; }

/* ---- Test ---- */
.samples { display: flex; flex-wrap: wrap; gap: 6px; }
.sample { padding: 5px 11px; border: 1px solid var(--line-strong); border-radius: 15px; background: none; color: var(--text-2); font-size: 12.5px; text-align: left; }
.sample:hover { background: var(--hover); color: var(--text); }
.check { justify-self: start; display: inline-flex; align-items: center; gap: 7px; font-size: 13px; cursor: pointer; }
.stage > .link { justify-self: start; }
.stage { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 16px; min-height: 250px; }
.columns:has(.stage) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.stage > .empty, .stage > .thinking { padding: 80px 14px; }
.empty { padding: 28px 14px; text-align: center; color: var(--muted); font-size: 13px; }
.thinking { display: flex; align-items: center; justify-content: center; gap: 5px; color: var(--muted); }
.thinking span:not(.emblem) { margin-left: 5px; }
.thinking > i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; }
.chat-message { display: flex; gap: 10px; font-family: Roboto, "Google Sans", Arial, sans-serif; }
.chat-main { flex: 1; min-width: 0; }
.chat-from { display: flex; align-items: center; gap: 7px; margin-bottom: 6px; font-size: 12px; color: var(--muted); }
.chat-from strong { font-size: 13px; color: var(--text); }
.app-tag { padding: 0 5px; border-radius: 3px; background: var(--sunken); color: var(--text-2); font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; }
.chat-card { overflow: hidden; border: 1px solid var(--chat-line); border-radius: 12px; background: var(--chat-bg); color: var(--chat-text); }
.chat-card > header { display: flex; align-items: center; gap: 9px; padding: 11px 14px; border-bottom: 1px solid var(--chat-line); font-size: 14px; }
.chat-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; min-width: 0; padding: 13px 14px; overflow-wrap: anywhere; }
.chat-heading { font-weight: 700; font-size: 15px; }
.chat-notice { padding-top: 9px; border-top: 1px solid var(--chat-line); font-size: 12px; color: var(--chat-muted); }
.markdown { display: grid; grid-template-columns: minmax(0, 1fr); gap: 9px; min-width: 0; }
.markdown ul, .markdown ol { display: grid; gap: 3px; padding-left: 20px; list-style: disc; }
.markdown ol { list-style: decimal; }
.markdown a { color: var(--chat-link); }
.markdown code, .markdown pre { border-radius: 5px; background: var(--chat-code); font: 12.5px/1.5 var(--mono); }
.markdown code { padding: 1px 5px; }
.markdown pre { padding: 10px 12px; overflow: auto; }
.silent, .silent > div { min-width: 0; overflow-wrap: anywhere; }
.silent { display: flex; gap: 11px; padding: 13px; border-radius: 12px; background: var(--sunken); color: var(--text-2); font-size: 13px; }
.silent strong { color: var(--text); }
.silent.error { background: var(--bad-soft); }
.silent.error .icon { color: var(--bad); }
.silent .icon { width: 20px; height: 20px; }
.trace { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding-top: 14px; border-top: 1px solid var(--line); }
.trace ol { display: grid; gap: 5px; min-width: 0; overflow-wrap: anywhere; font-size: 12.5px; color: var(--text-2); }
.trace li { display: flex; gap: 7px; min-width: 0; }
.trace li .icon { width: 14px; height: 14px; margin-top: 2px; color: var(--ok); }
.trace li[data-passed="false"] .icon { color: var(--warn); }
.trace li[data-passed="info"] .icon { color: var(--muted); }
.latency { padding: 2px 9px; border-radius: 99px; background: var(--sunken); color: var(--text-2); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }

/* ---- Activity ---- */
.events { display: grid; }
.event { display: grid; gap: 5px; padding: 14px 0; border-top: 1px solid var(--line); overflow-wrap: anywhere; }
.event-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.event-head strong { font-weight: 600; font-size: 13.5px; }
.event-head time { margin-left: auto; font-size: 12.5px; color: var(--muted); }
.outcome { padding: 1px 8px; border-radius: 99px; background: var(--sunken); color: var(--text-2); font-size: 11.5px; font-weight: 550; }
.outcome.replied { background: var(--ok-soft); color: var(--ok); }
.outcome.error { background: var(--bad-soft); color: var(--bad); }
.event-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.event-foot p { min-width: 0; }
.event-foot .btn { flex: none; margin-right: -9px; }
.event-reply { padding-left: 11px; border-left: 2px solid var(--line-strong); font-size: 13.5px; color: var(--text-2); white-space: pre-line; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden; }
.pager { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-top: 16px; border-top: 1px solid var(--line); font-size: 13px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.events:empty { display: none; }

/* ---- Setup ---- */
.steps { counter-reset: step; }
.step { counter-increment: step; display: flex; gap: 12px; padding: 16px 0; border-top: 1px solid var(--line); }
.step:last-child { padding-bottom: 0; }
.step-mark { display: grid; place-items: center; width: 24px; height: 24px; flex: none; border-radius: 50%; border: 1px solid var(--line-strong); font-size: 12px; font-weight: 700; color: var(--muted); }
.step-mark::before { content: counter(step); }
.step-mark .icon { display: none; width: 14px; height: 14px; }
.step[data-status="current"] .step-mark { border-color: transparent; background: var(--warn-soft); color: var(--warn); }
.step[data-status="done"] .step-mark { border-color: transparent; background: var(--ok-soft); color: var(--ok); }
.step[data-status="done"] .step-mark .icon { display: block; }
.step[data-status="done"] .step-mark::before { content: none; }
.step[data-status="todo"] h3 { color: var(--muted); }
.step-body, .turn-on { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; justify-items: start; min-width: 0; font-size: 13.5px; color: var(--text-2); }
.step-body { flex: 1; }
.step h3 { font-size: 14px; font-weight: 600; line-height: 24px; color: var(--text); }
.chips, .copy-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.chip { display: inline-flex; align-items: center; gap: 7px; padding: 3px 10px; border-radius: 99px; background: var(--warn-soft); font-weight: 550; font-size: 12.5px; color: var(--text); white-space: nowrap; }
.chip .dot, .chip small { color: var(--warn); }
.chip[data-ok="true"] { background: var(--ok-soft); }
.chip[data-ok="true"] .dot, .chip[data-ok="true"] small { color: var(--ok); }
.copy-row code { padding: 7px 11px; border-radius: 9px; background: var(--sunken); color: var(--text); font: 12.5px/1.4 var(--mono); overflow-wrap: anywhere; }
.snippet { max-height: 190px; overflow-y: auto; padding: 12px 14px; border-radius: 9px; background: var(--sunken); color: var(--text-2); font: 12px/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; }

/* ---- Motion ---- */
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes rise { from { opacity: 0; transform: translateY(4px); } }
@keyframes blink { 0%, 60%, 100% { opacity: 0.25; } 30% { opacity: 1; } }
/* All of it is here, so that nothing moves for those who asked for that. */
@media (prefers-reduced-motion: no-preference) {
  a, button, input, textarea, summary, .card, .tag-input, .segments span, .status .dot {
    transition: background-color var(--ease), border-color var(--ease), box-shadow var(--ease), color var(--ease), opacity var(--ease), outline-offset var(--ease), transform var(--ease);
  }
  .toggle input::after, .link .icon, .disclosure summary .icon { transition: transform var(--ease); }
  .btn:active:not(:disabled):not([aria-disabled="true"]), .sample:active, .tabs button:active { transform: scale(0.98); }
  .panel:not([hidden]), .chat-message, .silent { animation: rise var(--ease); }
  .btn[aria-busy] .icon { animation: spin 0.9s linear infinite; }
  .thinking > i { animation: blink 1.2s infinite; }
  .thinking > i:nth-of-type(2) { animation-delay: 0.15s; }
  .thinking > i:nth-of-type(3) { animation-delay: 0.3s; }
}

/* ---- Small screens ---- */
@media (hover: none) {
  kbd { display: none; }
}
@media (max-width: 860px) {
  .columns, .columns:has(.stage) { grid-template-columns: minmax(0, 1fr); }
  .brand strong { display: none; }
}
@media (max-width: 680px) {
  html { scroll-padding-top: 120px; }
  main { padding: 4px 14px 40px; }
  .bar { flex-wrap: wrap; gap: 4px; border-radius: 20px; width: 100%; }
  .brand, .divider { display: none; }
  .tabs { flex: 1 0 100%; }
  .where { flex: 1; }
  .phase { margin-right: auto; }
  .tabs button { flex: 1 0 auto; justify-content: center; padding: 6px 9px; }
  .card { padding: 18px 16px; }
  .hero textarea { min-height: 280px; }
  .disclosure { padding: 0; }
  .disclosure summary { padding-left: 16px; }
  .disclosure-body { padding: 6px 16px 18px; }
}
`;
