// The settings, as two tabs: Studio, for who the bot is and how its replies look, and Listening, for
// when it speaks up uninvited.

import { el, statusIndicator } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { type BotTemplate, LIMITS, normalizeKeywords, setupPhase, TEMPLATES } from "./bot.ts";
import { busy, button, card, columns, counter, disclosure, externalLink, field, icon, iconButton, linkButton, longText, pageHead, problemLine, segmented, setHidden, toggle } from "./dom.ts";
import type { ConfigDraft, SaveStatus } from "./draft.ts";
import type { BotConfig, GadgetState, SpaceSummary } from "./protocol.ts";
import { chatUrl, connectionChip, describeMode, placeName } from "./setup.ts";

const STATUS: Record<SaveStatus, string> = { saved: "Saved", saving: "Saving...", failed: "Couldn't save" };

/** Shows `value` in a text field, unless the user is typing in it. */
function show(input: HTMLInputElement, value: string): void {
  if (document.activeElement !== input && input.value !== value) input.value = value;
}

function numberInput(label: string, { min, max }: { min: number; max: number }, onChange: (value: number) => void): HTMLInputElement {
  const input = el("input", { type: "number", class: "number", "aria-label": label, min, max, required: true, onchange: () => {
    if (Number.isFinite(input.valueAsNumber)) onChange(input.valueAsNumber);
  } });
  return input;
}

/** Keywords as chips: Enter or a comma adds what was typed, and Backspace in an empty field takes the last one off. */
function tagInput(onChange: (keywords: string[]) => void) {
  let keywords: string[] = [];
  const list = el("ul", { class: "tags" });
  const notice = el("small", { class: "field-notice", role: "status" });
  const input = el("input", { type: "text", "aria-label": "Add a keyword", placeholder: "Add a keyword", maxlength: LIMITS.keyword });
  const change = (next: string[]) => {
    set(next);
    onChange(next);
  };
  const add = () => {
    const typed = normalizeKeywords(input.value.split(","));
    const known = new Set(keywords.map((keyword) => keyword.toLowerCase()));
    const added = typed.filter((keyword) => !known.has(keyword.toLowerCase()));
    const room = LIMITS.keywords - keywords.length;
    // What does not fit stays, to be added once another is removed.
    input.value = added.slice(room).join(", ");
    if (added.length > 0 && room > 0) change([...keywords, ...added.slice(0, room)]);
    if (added.length > room) notice.textContent = `The list is full at ${LIMITS.keywords} keywords. Remove one to add another.`;
    else if (added.length < typed.length) notice.textContent = `"${typed.find((keyword) => !added.includes(keyword))}" is already on the list.`;
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      add();
    } else if (event.key === "Backspace" && !input.value && keywords.length > 0) change(keywords.slice(0, -1));
  });
  input.addEventListener("input", () => {
    notice.textContent = "";
    if (input.value.includes(",")) add();
  });
  input.addEventListener("change", add);

  const set = (next: string[]) => {
    // Redrawn only when they changed, as that would take the focus from their buttons.
    if (next.join("\n") === keywords.join("\n")) return;
    keywords = next;
    notice.textContent = "";
    list.replaceChildren(...keywords.map((keyword) => el("li", { class: "tag" }, [keyword, iconButton(`Remove ${keyword}`, "close", () => {
      change(keywords.filter((each) => each !== keyword));
      input.focus();
    })])));
  };
  return { element: el("div", { class: "tag-input", role: "group", "aria-label": "Keywords" }, [list, input]), notice, set };
}

/** Whether the settings are saved, and a way to try again if they could not be. */
function saveStatus(onRetry: () => void) {
  const status = statusIndicator({ text: STATUS.saved });
  status.element.setAttribute("role", "status");
  const retry = button("Try again", onRetry, { variant: "ghost" });
  return {
    element: el("div", { class: "save" }, [status.element, retry]),
    set(next: SaveStatus) {
      status.set(next === "failed" ? "bad" : next, STATUS[next]);
      retry.hidden = next !== "failed";
    },
  };
}

/** What the card and thread options are set to, in a line. */
function summarizeOptions({ heading, notice, includeThreadContext, maxThreadMessages: count }: BotConfig): string {
  const messages = count === 1 ? "message" : "messages";
  const thread = includeThreadContext ? `reads ${count} thread ${messages}` : "thread context off";
  const summary = [heading && "heading", notice && "footer", thread].filter(Boolean).join(" \u00b7 ");
  return summary.charAt(0).toUpperCase() + summary.slice(1);
}

/** What the connection to `space` hears, in a word or two, or "" while that is not known. */
function modeLabel(space: SpaceSummary | null): string {
  if (space?.type === "directMessage") return "Direct message";
  if (space?.listenAll === undefined) return "";
  return space.listenAll ? "Always listening" : "@mention only";
}

type SettingsActions = { onTest: () => void; onUpgrade: () => void; onRefresh: () => Promise<void> };

export function createSettings(draft: ConfigDraft, { onTest, onUpgrade, onRefresh }: SettingsActions) {
  const edit = (patch: Parameters<ConfigDraft["edit"]>[0]) => {
    draft.edit(patch);
    draw();
  };
  // One for each tab.
  const saves = [1, 2].map(() => saveStatus(() => void draft.flush().catch(() => {})));

  /* Studio */

  // Undo brings back the instructions there were before the first of the templates tried in a row,
  // and only while those of the last one stand: typing here ends it, as does draw() on any other change.
  let undoOrigin: string | undefined;
  let undoTarget: string | undefined;
  const undo = el("p", { class: "undo", role: "status" });
  const clearUndo = () => {
    if (undoOrigin === undefined) return;
    undoOrigin = undoTarget = undefined;
    // The keyboard may be on its button.
    if (undo.contains(document.activeElement)) templates[0]!.focus({ preventScroll: true });
    undo.replaceChildren();
  };
  const undoTemplates = () => {
    draft.replaceInstructions(undoOrigin!);
    clearUndo();
    draw();
  };
  const applyTemplate = ({ title, instructions: template }: BotTemplate) => {
    const previous = draft.config.instructions;
    if (template === previous) return;
    draft.replaceInstructions(template);
    undoOrigin ??= previous;
    undoTarget = draft.config.instructions;
    undo.replaceChildren(`${title} replaced your instructions.`, button("Undo", undoTemplates, { variant: "ghost" }));
    draw();
  };
  const templates = TEMPLATES.map((template) => {
    const apply = button(template.title, () => applyTemplate(template));
    apply.classList.add("compact");
    apply.title = template.summary;
    return apply;
  });

  const instructions = longText(
    "Instructions", LIMITS.instructions,
    "Give the bot a role and a tone, set its boundaries, and say how to use the team notes, or any tools you add later.",
    (value) => {
      // Even for white space at the end, which is not stored and so not seen as a change.
      clearUndo();
      edit({ instructions: value });
    }, { rows: 16 },
  );
  const knowledge = longText(
    "Team notes", LIMITS.knowledge,
    "Facts, links, or policies the bot can cite. Only include information safe to share with everyone who can read the linked conversation. Each conversation you connect keeps its own.",
    (value) => edit({ knowledge: value }), { rows: 7 },
  );
  const heading = el("input", { type: "text", maxlength: LIMITS.cardLine, placeholder: "None", oninput: () => edit({ heading: heading.value }) });
  const notice = el("input", { type: "text", maxlength: LIMITS.cardLine, placeholder: "None", oninput: () => edit({ notice: notice.value }) });
  const thread = toggle("Read the thread first", "Gives the model the earlier messages of a thread it replies in.", (on) => edit({ includeThreadContext: on }));
  const threadCount = el("output");
  const threadMessages = el("input", { type: "range", ...LIMITS.threadMessages, oninput: () => edit({ maxThreadMessages: threadMessages.valueAsNumber }) });
  const threadRange = field("Messages to read", threadMessages, "The most recent ones, whoever wrote them.", el("span", { class: "range" }, [threadMessages, threadCount]));

  const optionsSummary = el("small");
  // One of these shows. Both are kept and updated, so that a link in focus stays so.
  const placeLinkName = el("span");
  const placeLink = externalLink("place", [placeLinkName, icon("external")]);
  const place = el("strong", { class: "place" });
  const placeMode = el("span", { class: "badge" });
  // Shows only while it is missing.
  const model = connectionChip("AI Model");
  model.set(false);
  const refreshProblem = problemLine();
  const refresh = iconButton("Refresh conversation details", "refresh", () => void busy(refresh, refreshProblem, onRefresh));
  const upgrade = el("div", { class: "upgrade" }, [el("p", {}, "Need tools, skills, or knowledge bases?"), linkButton("Upgrade to an agent", onUpgrade)]);
  const testLink = linkButton("Try it", onTest);

  const hero = card("Instructions", [
    el("div", { class: "templates", role: "group", "aria-label": "Starter templates" }, [el("small", {}, "Start from a template:"), ...templates]),
    undo,
    instructions.element,
    el("div", { class: "hero-foot" }, [el("small", {}, "Changes apply automatically"), testLink]),
  ], { aside: instructions.count });
  hero.classList.add("hero");

  const studio = [
    pageHead("Studio", "Who your bot is, what it knows, and how its replies look.", saves[0]!.element),
    columns(hero, [
      card("Team notes", [knowledge.element], { aside: knowledge.count }),
      card("Connection", [
        el("div", { class: "chips" }, [placeLink, place, placeMode, model.element]),
        refreshProblem,
        upgrade,
      ], { aside: refresh }),
      disclosure("Card & thread options", optionsSummary, [
        field("Card heading", heading, "Bold, above every reply."),
        field("Card footer", notice, "Small, below every reply."),
        thread.element,
        threadRange,
      ]),
    ]),
  ];

  /* Listening */

  const mode = segmented("What gets an answer", { keywords: "Keywords", ai: "AI decides", keywords_or_ai: "Keywords or AI", all: "Everything" }, (value) => edit({ listening: { mode: value } }));
  const tags = tagInput((keywords) => edit({ listening: { keywords } }));
  const keywordCount = counter(LIMITS.keywords);
  const keywordField = el("div", { class: "field" }, [
    el("span", { class: "field-label" }, ["Keywords", keywordCount.element]),
    tags.element,
    tags.notice,
    el("small", {}, "Whole words or phrases. Answered right away, with no AI check."),
  ]);
  const joinIn = "When should the bot join in?";
  const guidance = longText(joinIn, LIMITS.guidance, "The AI check reads this. When the model is unsure, the bot stays silent.", (value) => edit({ listening: { guidance: value } }), { rows: 3 });
  const guidanceField = el("label", { class: "field" }, [el("span", { class: "field-label" }, [joinIn, guidance.count]), guidance.element]);
  const threadReplies = toggle("Ignore thread replies", "Leaves conversations inside threads alone unless someone @mentions the bot.", (on) => edit({ listening: { ignoreThreadReplies: on } }));
  const maxReplies = numberInput("Most unprompted replies", LIMITS.repliesPerWindow, (value) => edit({ listening: { maxRepliesPerWindow: value } }));
  const windowMinutes = numberInput("Minutes", LIMITS.windowMinutes, (value) => edit({ listening: { windowMinutes: value } }));

  const rules = columns(card("When to join in", [
    mode.element,
    keywordField,
    guidanceField,
    threadReplies.element,
    el("p", { class: "sentence" }, ["At most ", maxReplies, " unprompted replies every ", windowMinutes, " minutes"]),
  ]), [
    card("How Always listening works", [el("ul", { class: "notes" }, [
      el("li", {}, [el("strong", {}, "@mentions are always answered."), " These rules cover only messages that don't mention the bot."]),
      el("li", {}, [el("strong", {}, "It is chosen on the connection."), " The bot receives other messages only if you picked Always listening when you connected Google Chat Bot."]),
      el("li", {}, "Keyword matches skip the AI check; writing a reply still calls the model."),
      el("li", {}, "The AI check calls the model once per message it judges. Everything calls the model on every reply that passes thread and rate-limit checks."),
    ])]),
  ]);
  // Stands in for the rules where the connection never uses them.
  const unusedMode = el("span", { class: "badge" });
  const unusedReason = el("p");
  const unused = card("Not used on this connection", [unusedReason], { aside: unusedMode });

  const listening = [
    pageHead("Listening", "When your bot joins in without being @mentioned.", saves[1]!.element),
    unused,
    rules,
  ];

  // A field left alone while it was being typed in catches up with what was stored.
  for (const panel of [...studio, ...listening]) panel.addEventListener("focusout", () => queueMicrotask(draw));

  function draw(): void {
    const config: BotConfig = draft.config;
    const { mode: trigger } = config.listening;
    if (config.instructions !== undoTarget || config.instructions === undoOrigin) clearUndo();
    instructions.set(config.instructions);
    knowledge.set(config.knowledge);
    show(heading, config.heading);
    show(notice, config.notice);
    thread.input.checked = config.includeThreadContext;
    threadRange.hidden = !config.includeThreadContext;
    threadMessages.value = String(config.maxThreadMessages);
    threadCount.textContent = String(config.maxThreadMessages);
    optionsSummary.textContent = summarizeOptions(config);
    mode.set(trigger);
    tags.set(config.listening.keywords);
    keywordCount.set(config.listening.keywords.length);
    keywordField.hidden = trigger === "ai" || trigger === "all";
    guidance.set(config.listening.guidance);
    guidanceField.hidden = trigger === "keywords" || trigger === "all";
    threadReplies.input.checked = config.listening.ignoreThreadReplies;
    show(maxReplies, String(config.listening.maxRepliesPerWindow));
    show(windowMinutes, String(config.listening.windowMinutes));
  }

  let spaceId: string | null | undefined;

  return {
    studio,
    listening,
    update({ setup }: GadgetState, activeSpaceId: string | null | undefined) {
      // Even while the user is typing there: what it holds may be the last conversation's.
      if (activeSpaceId !== spaceId) knowledge.set(draft.config.knowledge, true);
      spaceId = activeSpaceId;
      // Until it is known which conversation's they are, they are not shown, and must not be written over.
      const checking = setup.chatConnected && !setup.space;
      knowledge.input.disabled = checking;
      knowledge.input.placeholder = checking ? "Checking connected conversation..." : "Releases go out on Tuesdays. Ask in #deploys for a rollback.";
      placeLinkName.textContent = place.textContent = placeName(setup);
      const url = chatUrl(setup.space);
      if (url) placeLink.href = url;
      setHidden(placeLink, !url, testLink);
      place.hidden = !!url;
      placeMode.textContent = unusedMode.textContent = modeLabel(setup.space);
      placeMode.hidden = !placeMode.textContent;
      model.element.hidden = setup.modelConnected;
      setHidden(refresh, !setup.chatConnected, testLink);
      setHidden(upgrade, setupPhase(setup) !== "active", testLink);

      const inUse = setup.space?.type !== "directMessage" && setup.space?.listenAll !== false;
      const panel = rules.closest<HTMLElement>("[role=tabpanel]")!;
      for (const part of [saves[1]!.element, rules]) setHidden(part, !inUse, panel);
      unused.hidden = inUse;
      unusedReason.textContent = describeMode(setup.space);
      draw();
    },
    setStatus(next: SaveStatus) {
      for (const save of saves) save.set(next);
      // The server's copy, just received, may hold another page's changes too.
      if (next === "saved") draw();
    },
  };
}
