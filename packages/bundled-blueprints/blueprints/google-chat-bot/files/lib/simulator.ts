// The Test tab: sends a message through the bot's own rules, prompts and model, and shows the
// Google Chat card it would post, or why it would stay silent. Nothing is posted.

import { el } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { LIMITS, TEST_SAMPLES } from "./bot.ts";
import { button, card, columns, emblem, field, icon, isBusy, linkButton, messageOf, pageHead, problemLine, segmented, setBusy, setHidden } from "./dom.ts";
import type { PreviewInput, PreviewResult, SpaceSummary } from "./protocol.ts";
import { DEFAULT_APP_NAME } from "./setup.ts";

/* ---- The Markdown a card shows ---- */

// A model's answer is untrusted, so it becomes nodes, never markup, and only https links open.
const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\*([^\s*][^*]*)\*|\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/;

function inline(text: string): Node[] {
  const nodes: Node[] = [];
  let rest = text;
  for (let match = INLINE.exec(rest); match; match = INLINE.exec(rest)) {
    const [whole, code, bold, italic, label, url] = match;
    if (match.index > 0) nodes.push(document.createTextNode(rest.slice(0, match.index)));
    if (code !== undefined) nodes.push(el("code", {}, code));
    else if (bold !== undefined) nodes.push(el("strong", {}, inline(bold)));
    else if (italic !== undefined) nodes.push(el("em", {}, inline(italic)));
    else nodes.push(el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label));
    rest = rest.slice(match.index + whole.length);
  }
  if (rest) nodes.push(document.createTextNode(rest));
  return nodes;
}

function renderMarkdown(text: string): Node[] {
  const blocks: HTMLElement[] = [];
  /** The paragraph, list or code block that the next line continues, if it can. */
  let open: HTMLElement | undefined;
  const block = (tag: "p" | "ul" | "ol" | "pre"): HTMLElement => {
    if (open?.localName !== tag) blocks.push((open = el(tag)));
    return open;
  };
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) {
      fenced = !fenced;
      open = undefined;
      if (fenced) block("pre");
      continue;
    }
    if (fenced) {
      block("pre").append(`${line}\n`);
      continue;
    }
    const [, bullet] = /^\s*[-*+]\s+(.*)$/.exec(line) ?? [];
    const [, numbered] = /^\s*\d+[.)]\s+(.*)$/.exec(line) ?? [];
    const [, heading] = /^#{1,6}\s+(.*)$/.exec(line) ?? [];
    if (bullet !== undefined) block("ul").append(el("li", {}, inline(bullet)));
    else if (numbered !== undefined) block("ol").append(el("li", {}, inline(numbered)));
    else if (heading !== undefined) {
      blocks.push(el("p", {}, el("strong", {}, inline(heading))));
      open = undefined;
    } else if (!line.trim()) open = undefined;
    else {
      const paragraph = block("p");
      if (paragraph.hasChildNodes()) paragraph.append(el("br"));
      paragraph.append(...inline(line));
    }
  }
  return blocks;
}

/* ---- The card, or why there is none ---- */

/** The names on a card, which stay up to date while it shows. */
type CardNames = { app: HTMLElement; bot: HTMLElement };

/** A reply as Google Chat draws a Chat app's card (cardsV2). */
function chatCard({ replyText, cardOptions: { heading, notice } }: PreviewResult, names: CardNames): HTMLElement {
  return el("div", { class: "chat-message" }, [
    emblem("small"),
    el("div", { class: "chat-main" }, [
      el("p", { class: "chat-from" }, [names.app, el("span", { class: "app-tag" }, "App"), el("span", {}, "Now")]),
      el("div", { class: "chat-card" }, [
        el("header", {}, [emblem("tiny"), names.bot]),
        el("div", { class: "chat-body" }, [
          heading ? el("p", { class: "chat-heading" }, heading.title) : null,
          el("div", { class: "markdown" }, renderMarkdown(replyText)),
          notice ? el("p", { class: "chat-notice" }, notice) : null,
        ]),
      ]),
    ]),
  ]);
}

function outcome(result: PreviewResult, names: CardNames): HTMLElement {
  if (result.outcome === "replied") return chatCard(result, names);
  const failed = result.outcome === "error";
  // The last of the steps listed under this often says why already.
  const told = result.decisionSteps.at(-1)?.label === result.reason;
  return el("div", { class: `silent ${result.outcome}`, role: failed ? "alert" : false }, [
    icon(failed ? "alert" : "ear"),
    el("div", {}, [el("strong", {}, failed ? "The preview failed" : "The bot would stay silent"), told ? null : el("p", {}, result.reason)]),
  ]);
}

const STEP_ICONS = { true: "check", false: "close", info: "info" } as const;

function trace({ decisionSteps, latencyMs }: PreviewResult): HTMLElement {
  return el("div", { class: "trace" }, [
    el("ol", { "aria-label": "How it was decided" }, decisionSteps.map(({ label, passed }) => el("li", { "data-passed": String(passed) }, [icon(STEP_ICONS[`${passed}` as const]), label]))),
    el("span", { class: "latency", title: "Time to answer" }, `${(latencyMs / 1000).toFixed(1)} s`),
  ]);
}

/* ---- The simulator ---- */

const MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

/** `onTune` shows the tab with the settings that led to a result. */
export function createSimulator(run: (input: PreviewInput) => Promise<PreviewResult>, onTune: (tab: "studio" | "listening") => void) {
  let mode: PreviewInput["mode"] = "mention";
  /** Whether the user picked the mode, which then no longer follows the connection's. */
  let modeChosen = false;
  let space: SpaceSummary | null = null;
  /** The conversation the preview is for, which `space` does not say while the server checks which is connected. */
  let spaceId: string | null | undefined;
  /** Grows with every run and every change to the message, so that a result is only ever shown beside what it is of. */
  let runSeq = 0;

  const names: CardNames = { app: el("strong"), bot: el("strong") };
  const problem = problemLine();
  const input = el("textarea", { rows: 6, "aria-label": "Message to try", placeholder: "Write a message to the bot", oninput: () => discard() });
  const inThread = el("input", { type: "checkbox", onchange: () => {
    discard();
    draw();
  } });
  const earlier = el("textarea", { rows: 2, maxlength: LIMITS.threadContext, placeholder: "e.g. We shipped v2.4 to staging at 2pm.", oninput: () => discard() });
  const earlierField = field("Earlier message in thread (optional)", earlier, "The bot reads it as a teammate's, sent before your message.");
  const samples = el("div", { class: "samples", role: "group", "aria-label": "Example messages" });
  const hint = el("p", { class: "fine" }, "What-if preview: this connection is in When @mentioned mode.");
  const invitation = el("p", { class: "empty" }, "Pick an example or write a message, then run it to see the card your bot would post.");
  const stage = el("div", { class: "stage", "aria-live": "polite" }, invitation);

  /** Takes away the last result, and drops that of a run still going, as the message is another one now. */
  const discard = () => {
    runSeq++;
    setBusy(submit, false);
    problem.textContent = "";
    // Put back once only, as a screen reader says what is.
    if (!invitation.isConnected) stage.replaceChildren(invitation);
  };

  let shownSamples: string[] | undefined;
  const draw = () => {
    modes.set(mode);
    earlierField.hidden = !inThread.checked;
    hint.hidden = mode === "mention" || space?.listenAll !== false;
    const next = TEST_SAMPLES[mode];
    // Redrawn only when they changed, as that would take the focus from them.
    if (next === shownSamples) return;
    shownSamples = next;
    samples.replaceChildren(...next.map((sample) => el("button", { type: "button", class: "sample", onclick: () => {
      input.value = sample;
      discard();
      input.focus();
    } }, sample)));
  };
  const setMode = (value: PreviewInput["mode"]) => {
    // Everything in a direct message is for the bot.
    const next = space?.type === "directMessage" ? "mention" : value;
    if (next !== mode) {
      // The connection may change it, with the keyboard on an example or a result that goes.
      if ([samples, stage].some((part) => part.contains(document.activeElement))) input.focus({ preventScroll: true });
      discard();
    }
    mode = next;
    draw();
  };
  const chooseMode = (value: PreviewInput["mode"]) => {
    modeChosen = true;
    setMode(value);
  };
  const modes = segmented("Try it as", { mention: "@mention", overheard: "Overheard message" }, chooseMode);

  const submit = button("Run preview", async () => {
    if (isBusy(submit)) return;
    const text = input.value.trim();
    if (!text) {
      input.focus();
      problem.textContent = "Write a message first.";
      return;
    }
    const threadContext = inThread.checked && earlier.value.trim();
    const message: PreviewInput = { text, mode, inThread: inThread.checked, ...(threadContext && { threadContext }) };
    const seq = ++runSeq;
    setBusy(submit, true);
    problem.textContent = "";
    stage.replaceChildren(el("div", { class: "thinking" }, [emblem("small"), el("span", {}, "Thinking"), el("i"), el("i"), el("i")]));
    try {
      const result = await run(message);
      if (seq !== runSeq) return;
      stage.replaceChildren(outcome(result, names), trace(result));
      if (result.outcome === "replied") stage.append(linkButton("Edit instructions", () => onTune("studio")));
      else if (result.outcome === "ignored" && message.mode === "overheard") stage.append(linkButton("Adjust listening rules", () => onTune("listening")));
    } catch (error) {
      if (seq !== runSeq) return;
      stage.replaceChildren();
      problem.textContent = messageOf(error);
    }
    setBusy(submit, false);
  }, { variant: "primary", glyph: "play" });
  submit.append(el("kbd", { "aria-hidden": "true" }, MAC ? "Cmd+Enter" : "Ctrl+Enter"));
  submit.setAttribute("aria-keyshortcuts", MAC ? "Meta+Enter" : "Control+Enter");
  for (const each of [input, earlier]) each.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit.click();
  });

  const content = [
    pageHead("Test", "Try your bot with its saved rules, instructions and model."),
    columns(card("Message", [
      modes.element,
      hint,
      samples,
      input,
      el("label", { class: "check" }, [inThread, "Inside a thread"]),
      earlierField,
      submit,
      problem,
    ]), [card("Preview", [stage], { aside: el("span", { class: "badge" }, "Uses your model \u00b7 Does not post to Google Chat") })]),
  ];
  return {
    content,
    prompt: () => input.value,
    update(nextSpace: SpaceSummary | null, activeSpaceId: string | null | undefined) {
      if (spaceId && activeSpaceId !== spaceId) {
        // It was written with the last conversation's notes, and under its names.
        if (stage.contains(document.activeElement)) input.focus({ preventScroll: true });
        discard();
      }
      space = nextSpace;
      spaceId = activeSpaceId;
      for (const [label, name] of [[names.app, space?.appName || DEFAULT_APP_NAME], [names.bot, space?.botName || "Your bot"]] as const) {
        // Only when it changed, as a screen reader says what does on the stage.
        if (label.textContent !== name) label.textContent = name;
      }
      setHidden(modes.element, space?.type === "directMessage", input);
      const usual = space?.listenAll ? "overheard" : "mention";
      setMode(modeChosen ? mode : usual);
    },
    /** Fills in a message, ready to run: running it calls the model, which is for the user to ask for. */
    load(message: PreviewInput) {
      input.value = message.text;
      inThread.checked = message.inThread;
      // What was written there belongs to another message.
      earlier.value = message.threadContext ?? "";
      discard();
      chooseMode(message.mode);
      submit.focus();
    },
  };
}
