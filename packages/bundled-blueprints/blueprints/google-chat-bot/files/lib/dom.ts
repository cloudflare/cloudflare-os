// The controls the UI is assembled from. All of them are built from nodes and text, never from
// markup, as much of what they show was written in the chat or by a model.

import { type ElChild, type ElProps, el, relativeTime } from "@gadgets/bundled-blueprints/libraries/ui/client";

/* ---- Icons ---- */

const ICONS = {
  alert: "M12 8v5M12 16.5h.01M10.3 4.2 2.9 17a2 2 0 0 0 1.7 3h14.8a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z",
  arrow: "M5 12h14M13 6l6 6-6 6",
  bolt: "M13 3 5 13.5h6L10.5 21 19 10.5h-6z",
  check: "m5 12.5 4.5 4.5L19 7.5",
  chevron: "m7 10 5 5 5-5",
  close: "M7 7l10 10M17 7 7 17",
  copy: "M9 9h10.5v10.5H9zM15 9V4.5H4.5V15H9",
  ear: "M7 9.5a5 5 0 0 1 10 0c0 3.5-3.5 4-3.5 7.5a3 3 0 0 1-5.5 1.5M10 10a2 2 0 0 1 4 0c0 1.5-2 1.8-2 3.5",
  external: "M13.5 4.5h6v6M19.5 4.5 11 13M17.5 14v4a1.5 1.5 0 0 1-1.5 1.5H6A1.5 1.5 0 0 1 4.5 18V8A1.5 1.5 0 0 1 6 6.5h4",
  info: "M12 11v5.5M12 7.5h.01M20.5 12a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0z",
  pause: "M8.5 6v12M15.5 6v12",
  play: "M8 5.5v13l10.5-6.5z",
  refresh: "M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4v4h-4",
};
export type IconName = keyof typeof ICONS;

function svg(tag: string, attributes: Record<string, string>, children: SVGElement[] = []): SVGElement {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}

const STROKE = { fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" };

/** An icon in the text's colour. It says nothing to a screen reader: its control has a name. */
export function icon(name: IconName): SVGElement {
  return svg("svg", { viewBox: "0 0 24 24", class: "icon", "aria-hidden": "true", ...STROKE }, [svg("path", { d: ICONS[name] })]);
}

/** The bot itself: a face in a speech bubble. */
export function emblem(className = ""): HTMLElement {
  return el("span", { class: `emblem ${className}`, "aria-hidden": "true" }, svg("svg", { viewBox: "0 0 32 32", ...STROKE, "stroke-width": "2" }, [
    svg("path", { d: "M16 8V5M9.5 8h13A3.5 3.5 0 0 1 26 11.5v8a3.5 3.5 0 0 1-3.5 3.5H16l-5 4v-4H9.5A3.5 3.5 0 0 1 6 19.5v-8A3.5 3.5 0 0 1 9.5 8z" }),
    svg("circle", { cx: "16", cy: "4.3", r: "1.3", fill: "currentColor", stroke: "none" }),
    svg("path", { d: "M12.3 13.5v1.5M19.7 13.5v1.5M13 18.6c1.8 1.2 4.2 1.2 6 0" }),
  ]));
}

/* ---- Text ---- */

/** How long ago `at` was. refreshTimes() keeps every one of these current. */
export function timeAgo(at: number): HTMLElement {
  return el("time", { datetime: new Date(at).toISOString(), title: new Date(at).toLocaleString(), "data-at": at }, relativeTime(at));
}

export function refreshTimes(): void {
  for (const node of document.querySelectorAll<HTMLElement>("time[data-at]")) node.textContent = relativeTime(Number(node.dataset.at));
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/* ---- Controls ---- */

export function button(label: string, onClick: () => void, { variant, glyph }: { variant?: "primary" | "ghost"; glyph?: IconName } = {}): HTMLButtonElement {
  return el("button", { type: "button", class: variant ? `btn ${variant}` : "btn", onclick: onClick }, [glyph ? icon(glyph) : null, el("span", {}, label)]);
}

export function iconButton(label: string, glyph: IconName, onClick: () => void): HTMLButtonElement {
  return el("button", { type: "button", class: "btn ghost icon-only", "aria-label": label, title: label, onclick: onClick }, icon(glyph));
}

/** A button that reads as a link: it leads to another tab of the page. */
export function linkButton(label: string, onClick: () => void): HTMLButtonElement {
  return el("button", { type: "button", class: "link", onclick: onClick }, [label, icon("arrow")]);
}

/** A link that opens in a tab of its own. */
export function externalLink(className: string, children: ElChild | ElChild[] = []): HTMLAnchorElement {
  return el("a", { class: className, target: "_blank", rel: "noopener noreferrer" }, children);
}

/** Hides or shows `part`. Hiding it moves the keyboard from inside it, where it would be lost, to `fallback`. */
export function setHidden(part: HTMLElement, hidden: boolean, fallback: HTMLElement): void {
  if (hidden && part.contains(document.activeElement)) fallback.focus({ preventScroll: true });
  part.hidden = hidden;
}

export const isBusy = (control: HTMLButtonElement): boolean => control.getAttribute("aria-busy") === "true";

/** Marks `control` busy or not: aria-disabled rather than disabled, so that the keyboard stays on it. */
export function setBusy(control: HTMLButtonElement, on: boolean): void {
  for (const name of ["aria-disabled", "aria-busy"]) {
    if (on) control.setAttribute(name, "true");
    else control.removeAttribute(name);
  }
}

/** Runs `action` with `control` marked busy, then says in `problem` what failed. */
export async function busy(control: HTMLButtonElement, problem: HTMLElement, action: () => Promise<void>): Promise<void> {
  if (isBusy(control)) return;
  setBusy(control, true);
  problem.textContent = "";
  try {
    await action();
  } catch (error) {
    problem.textContent = messageOf(error);
    problem.scrollIntoView?.({ block: "nearest" });
  } finally {
    setBusy(control, false);
  }
}

/** Where busy() says what failed. Empty, it takes no space. */
export function problemLine(): HTMLElement {
  return el("p", { class: "problem", role: "alert" });
}

/** A button that copies the text `source` shows, and says whether it did. */
export function copyButton(source: HTMLElement, label = "Copy"): HTMLButtonElement {
  const control = button(label, async () => {
    const name = control.querySelector("span")!;
    name.textContent = (await copyText(source.textContent)) ? "Copied" : "Select and copy it";
    setTimeout(() => (name.textContent = label), 2000);
  }, { glyph: "copy" });
  return control;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // The gadget's frame may not be allowed the clipboard API, where the older command still works.
    const field = el("textarea", { class: "offscreen", readonly: true }, text);
    const focused = document.activeElement as HTMLElement | null;
    document.body.append(field);
    field.select();
    const copied = document.execCommand?.("copy") ?? false;
    field.remove();
    focused?.focus();
    return copied;
  }
}

export type Choice<T extends string> = { element: HTMLElement; set(value: T): void };

/** Numbers the names and ids that tie controls together. */
let names = 0;

/** One of a few options, as radio buttons drawn as one bar. */
export function segmented<T extends string>(legend: string, options: Record<T, ElChild | ElChild[]>, onChange: (value: T) => void): Choice<T> {
  const name = `choice-${++names}`;
  const inputs = (Object.entries(options) as Array<[T, ElChild | ElChild[]]>).map(([value, label]) => {
    const input = el("input", { type: "radio", name, value, onchange: () => onChange(value) });
    return { input, label: el("label", {}, [input, el("span", {}, label)]) };
  });
  return {
    element: el("fieldset", { class: "segmented" }, [el("legend", {}, legend), el("div", { class: "segments" }, inputs.map(({ label }) => label))]),
    set: (value) => inputs.forEach(({ input }) => (input.checked = input.value === value)),
  };
}

/** A switch with its name, and what it does under it. */
export function toggle(label: string, hint: string, onChange: (on: boolean) => void): { element: HTMLElement; input: HTMLInputElement } {
  const input = el("input", { type: "checkbox", role: "switch", onchange: () => onChange(input.checked) });
  return { element: el("label", { class: "toggle" }, [input, el("span", { class: "toggle-text" }, [label, el("small", {}, hint)])]), input };
}

/** A labelled input, with a hint under it that describes it rather than naming it. `around` holds the input and what is beside it. */
export function field(label: string, input: HTMLInputElement | HTMLTextAreaElement, hint: string, around: HTMLElement = input): HTMLElement {
  const id = `hint-${++names}`;
  input.setAttribute("aria-label", label);
  input.setAttribute("aria-describedby", id);
  return el("label", { class: "field" }, [el("span", { class: "field-label" }, label), around, el("small", { id }, hint)]);
}

/** How much of a limit is used, for the row that names the field. It shows from 85% on. */
export function counter(max: number): { element: HTMLElement; set(used: number): void } {
  const element = el("span", { class: "limit", hidden: true });
  return {
    element,
    set(used) {
      element.textContent = `${used.toLocaleString("en-US")} / ${max.toLocaleString("en-US")}`;
      element.hidden = used < Math.floor(max * 0.85);
    },
  };
}

/**
 * A text of several lines held to `max` characters, with a hint under it. `count` is for the row
 * that names it. The browser cuts a paste that does not fit without a word, so this says that it did.
 */
export function longText(label: string, max: number, hint: string, onInput: (value: string) => void, props: ElProps) {
  const id = `hint-${++names}`;
  const count = counter(max);
  const notice = el("small", { class: "field-notice", role: "status" });
  const input = el("textarea", { maxlength: max, spellcheck: "true", "aria-label": label, "aria-describedby": id, ...props });
  input.addEventListener("paste", ({ clipboardData }) => {
    const pasted = clipboardData?.getData("text/plain").replace(/\r\n?/g, "\n") ?? "";
    const kept = input.value.length - (input.selectionEnd - input.selectionStart);
    notice.textContent = kept + pasted.length > max ? `Your paste was shortened to fit the ${max.toLocaleString("en-US")} character limit.` : "";
  });
  input.addEventListener("input", (event) => {
    // What a paste has just said stays until the next edit.
    if (!(event instanceof InputEvent && event.inputType === "insertFromPaste")) notice.textContent = "";
    onInput(input.value);
  });
  return {
    element: el("span", { class: "field" }, [input, notice, el("small", { id }, hint)]),
    input,
    count: count.element,
    /** Shows `value`, unless the user is typing here and it is not `forced`. */
    set(value: string, forced = false) {
      if (input.value !== value && (forced || document.activeElement !== input)) {
        input.value = value;
        notice.textContent = "";
      }
      count.set(input.value.length);
    },
  };
}

/** What a tab starts with: what it is, what it is for, and what stands beside that. */
export function pageHead(title: string, subtitle: string, aside?: ElChild): HTMLElement {
  return el("header", { class: "page-head" }, [el("div", {}, [el("h1", {}, title), el("p", {}, subtitle)]), aside]);
}

/** A card of the page. `count` stands beside its title, and `aside` across from it. */
export function card(title: string, children: ElChild[], { count, aside }: { count?: HTMLElement; aside?: ElChild } = {}): HTMLElement {
  return el("section", { class: "card" }, [el("header", { class: "card-head" }, [el("h2", {}, [title, count]), aside]), ...children]);
}

/** A card that starts closed. `summary` stands beside its title, for what is inside. */
export function disclosure(title: string, summary: HTMLElement, children: ElChild[]): HTMLDetailsElement {
  return el("details", { class: "card disclosure" }, [
    el("summary", {}, [el("h2", {}, title), summary, icon("chevron")]),
    el("div", { class: "disclosure-body" }, children),
  ]);
}

/** A tab's content: what matters most on the left, the rest stacked beside it. */
export function columns(first: HTMLElement, rest: HTMLElement[]): HTMLElement {
  return el("div", { class: "columns" }, [first, el("div", { class: "stack" }, rest)]);
}
