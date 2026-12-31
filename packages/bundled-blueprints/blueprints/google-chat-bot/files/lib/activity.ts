// The log of what the bot answered, ignored and failed at, a page at a time, all of it or one outcome.

import { el } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { LIMITS, sliceActivityPage } from "./bot.ts";
import { busy, button, card, isBusy, messageOf, pageHead, problemLine, segmented, setHidden, timeAgo } from "./dom.ts";
import type { ActivityEntry, ActivityFilter, ActivityPage, GadgetState, PreviewInput } from "./protocol.ts";

const OUTCOMES = { replied: "Reply queued", ignored: "Ignored", error: "Error" };
const NOTHING: Record<ActivityFilter, string> = {
  all: "Nothing yet. Every message the bot answers or ignores will show up here.",
  replied: "No queued replies logged.",
  ignored: "No ignored messages logged.",
  error: "No errors logged.",
};
/** How long Clear log waits for its second click. */
const CONFIRM_MS = 4000;

function row({ outcome, sender, addressed, inThread, at, prompt, promptClipped, reason, reply }: ActivityEntry, onReplay: (message: PreviewInput) => void): HTMLElement {
  const replay = button(promptClipped ? "Try excerpt in Test" : "Try in Test", () => onReplay({ text: prompt, mode: addressed ? "mention" : "overheard", inThread }), { variant: "ghost" });
  replay.classList.add("compact");
  if (promptClipped) replay.title = `The log shortened this message to ${LIMITS.loggedPrompt} characters.`;
  return el("li", { class: "event" }, [
    el("div", { class: "event-head" }, [
      el("span", { class: `outcome ${outcome}` }, OUTCOMES[outcome]),
      el("strong", {}, sender),
      el("span", { class: "outcome" }, addressed ? "@mention" : "overheard"),
      timeAgo(at),
    ]),
    el("p", { class: "event-prompt" }, prompt || "(no text)"),
    reply ? el("p", { class: "event-reply" }, reply) : null,
    el("div", { class: "event-foot" }, [el("p", { class: "fine" }, reason), replay]),
  ]);
}

/** Moves the keyboard from a button about to be disabled, which would lose it, to one that works. */
function passFocus(from: HTMLButtonElement, to: HTMLButtonElement): void {
  if (document.activeElement !== from) return;
  to.disabled = false;
  to.focus();
}

type View = { page: number; filter: ActivityFilter };
type ActivityActions = {
  load: (page: number, filter: ActivityFilter) => Promise<ActivityPage>;
  onClear: (expectedSpaceId: string | null) => Promise<void>;
  onReplay: (message: PreviewInput) => void;
};

export function createActivity({ load, onClear, onReplay }: ActivityActions) {
  /** What is on screen, and what was asked for: the same object unless it has yet to be read. */
  let view: View = { page: 1, filter: "all" };
  let asked = view;
  let visible = false;
  /** The log's revision when the rows on screen were read, and now. */
  let shown: number | undefined;
  let latest = 0;
  let reading = false;
  let spaceId: string | null | undefined;

  const problem = problemLine();
  const list = el("ol", { class: "events" });
  /** The rows on screen, by their entry's id. An entry never changes, so its row is kept while it shows. */
  let rows = new Map<string, HTMLElement>();
  const empty = el("p", { class: "empty", hidden: true });
  const counts = { all: el("span"), replied: el("span"), ignored: el("span"), error: el("span") };
  const filters = segmented<ActivityFilter>("Show", {
    all: ["All ", counts.all],
    replied: ["Queued ", counts.replied],
    ignored: ["Ignored ", counts.ignored],
    error: ["Errors ", counts.error],
  }, (filter) => ask({ page: 1, filter }));
  filters.set(view.filter);
  const position = el("span", { role: "status" });
  const previous = button("Prev", () => ask({ ...asked, page: asked.page - 1 }));
  const next = button("Next", () => ask({ ...asked, page: asked.page + 1 }));
  const pager = el("nav", { class: "pager", "aria-label": "Activity pages", hidden: true }, [previous, position, next]);

  // Clearing cannot be undone, and the sandbox has no confirm(): the second click confirms.
  let confirming: ReturnType<typeof setTimeout> | undefined;
  const relabel = (label: string) => (clear.querySelector("span")!.textContent = label);
  const settle = () => {
    clearTimeout(confirming);
    confirming = undefined;
    relabel("Clear log");
  };
  const clear = button("Clear log", () => {
    if (isBusy(clear)) return;
    if (confirming === undefined) {
      relabel("Clear all events?");
      confirming = setTimeout(settle, CONFIRM_MS);
      return;
    }
    const target = spaceId;
    if (target === undefined) return;
    settle();
    void busy(clear, problem, () => onClear(target));
  }, { variant: "ghost" });
  // Until there is something on screen to clear.
  clear.hidden = true;

  /** Has page `page` read anew, whatever is being read, with nothing to clear until it has been. */
  const invalidate = (page: number) => {
    view = asked = { page, filter: asked.filter };
    shown = undefined;
    settle();
    setHidden(clear, true, list.closest<HTMLElement>("[role=tabpanel]")!);
  };

  const show = (result: ActivityPage) => {
    const { page, total } = result;
    problem.textContent = "";
    const focused = document.activeElement as HTMLElement | null;
    const working = [list, pager, clear].some((part) => part.contains(focused));
    rows = new Map(result.entries.map((entry) => [entry.id, rows.get(entry.id) ?? row(entry, onReplay)]));
    list.replaceChildren(...rows.values());
    for (const [filter, count] of Object.entries(counts)) count.textContent = String(result.counts[filter as ActivityFilter]);
    empty.textContent = NOTHING[view.filter];
    empty.hidden = total > 0;
    pager.hidden = total === 0;
    clear.hidden = result.counts.all === 0 || spaceId === undefined;
    // Moving a row takes the keyboard off it, as hiding or disabling a control does: it goes back, or
    // else to the tab. With a single page, both of the pager's buttons are disabled.
    if (working && focused) {
      const stays = focused.isConnected && !focused.closest("[hidden]") && !(result.totalPages === 1 && pager.contains(focused));
      const target = stays ? focused : list.closest<HTMLElement>("[role=tabpanel]");
      target?.focus({ preventScroll: true });
    }
    const first = page <= 1;
    const last = page >= result.totalPages;
    if (first && !last) passFocus(previous, next);
    if (last && !first) passFocus(next, previous);
    previous.disabled = first;
    next.disabled = last;
    position.textContent = `Page ${page} of ${result.totalPages}`;
  };
  // One read at a time, each shown as it comes: what changed meanwhile, however often, takes one more.
  async function refresh(): Promise<void> {
    if (reading) return;
    reading = true;
    try {
      while (visible && (shown !== latest || asked !== view)) {
        const wanted = asked;
        const revision = latest;
        try {
          const result = await load(wanted.page, wanted.filter);
          if (wanted !== asked) continue;
          view = asked = { page: result.page, filter: wanted.filter };
          show(result);
          shown = revision;
        } catch (error) {
          // Asked for something newer meanwhile: that is read next, whatever became of this.
          if (wanted !== asked || revision !== latest) continue;
          asked = view;
          filters.set(view.filter);
          problem.textContent = `Couldn't load the log: ${messageOf(error)}`;
          return;
        }
      }
    } finally {
      reading = false;
    }
  }
  const ask = (next: View) => {
    asked = next;
    void refresh();
  };

  return {
    content: [
      pageHead("Activity", "The last 100 messages your bot processed, newest first. Replies may wait for approval depending on your workspace."),
      card("Recent messages", [filters.element, problem, list, empty, pager], { aside: clear }),
    ],
    update({ activityRevision }: GadgetState, activeSpaceId: string | null | undefined) {
      latest = activityRevision;
      if (activeSpaceId !== spaceId) {
        // The log was the last conversation's, or nobody's yet: a page of it still being read is dropped, as another is asked for.
        invalidate(1);
        show(sliceActivityPage([]));
      }
      spaceId = activeSpaceId;
      void refresh();
    },
    /** Has the log read again once the server next sends its state. */
    reread: () => invalidate(asked.page),
    setVisible(on: boolean) {
      visible = on;
      void refresh();
    },
  };
}
