// The bot's page: a bar with its tabs and whether the bot is active, over the one tab that shows.
// The settings (lib/studio.ts) are the Studio and Listening tabs; Activity, Test and Setup have a
// module each.
//
// The server holds everything and sends its whole state on every change; each part of the page is
// built once and updated from that state, so that nothing the user is typing in is ever redrawn.

import { RpcTarget } from "capnweb";
import { createFocusReporter, el, type FocusSpot, type GadgetHost } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { createActivity } from "./lib/activity.ts";
import { setupPhase } from "./lib/bot.ts";
import { busy, button, emblem, icon, problemLine, refreshTimes, setHidden, timeAgo } from "./lib/dom.ts";
import { ConfigDraft } from "./lib/draft.ts";
import type { GadgetState, GadgetStub, GadgetSubscriber } from "./lib/protocol.ts";
import { createSetup, HISTORY_NOTE } from "./lib/setup.ts";
import { createSimulator } from "./lib/simulator.ts";
import { createSettings } from "./lib/studio.ts";
import { STYLES } from "./lib/styles.ts";

/** What the server calls. The RPC layer disposes it when the server lets go of it, as when the connection breaks. */
class Subscriber extends RpcTarget implements GadgetSubscriber {
  readonly #onState: (state: GadgetState) => void;
  readonly #onReleased: () => void;

  constructor(onState: (state: GadgetState) => void, onReleased: () => void) {
    super();
    this.#onState = onState;
    this.#onReleased = onReleased;
  }

  stateChanged(state: GadgetState): void {
    // Apart from the call, so that an error in drawing the page does not look to the server like a page that is gone.
    queueMicrotask(() => this.#onState(state));
  }

  [Symbol.dispose](): void {
    this.#onReleased();
  }
}

/** The tabs, which are also the parts of the page the Workshop's chat can name and link to. */
const TABS = { studio: "Studio", listening: "Listening", activity: "Activity", test: "Test", setup: "Setup" };
type TabId = keyof typeof TABS;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/* ---- The bar ---- */

function createTabs(panels: Record<TabId, HTMLElement[]>, onSelect: (id: TabId) => void) {
  /** Whether the user has settled on a tab, which then only they change. */
  let chosen = false;
  const tabs = (Object.entries(TABS) as Array<[TabId, string]>).map(([id, label]) => {
    const badge = el("span", { class: "tab-badge", hidden: true });
    const tab = el("button", { type: "button", role: "tab", id: `tab-${id}`, "aria-controls": `panel-${id}`, onclick: () => choose(id) }, [label, " ", badge]);
    const panel = el("div", { class: "panel", role: "tabpanel", id: `panel-${id}`, "aria-labelledby": `tab-${id}` }, panels[id]);
    return { id, tab, panel, badge };
  });
  const select = (selected: TabId) => {
    for (const { id, tab, panel } of tabs) {
      const on = id === selected;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = panel.tabIndex = on ? 0 : -1;
      panel.hidden = !on;
      // On a narrow screen the tabs scroll.
      if (on) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    document.documentElement.scrollTop = 0;
    onSelect(selected);
  };
  const choose = (id: TabId) => {
    chosen = true;
    select(id);
  };
  const list = el("div", { class: "tabs", role: "tablist", "aria-label": "Chat Bot" }, tabs.map(({ tab }) => tab));
  list.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    // Or the tabs would scroll as well.
    event.preventDefault();
    const current = tabs.findIndex(({ tab }) => tab === document.activeElement);
    const { id, tab } = tabs[(current + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length]!;
    choose(id);
    tab.focus();
  });
  // Whoever has the keyboard on a tab, or in one, has settled on it.
  for (const part of [list, ...tabs.map(({ panel }) => panel)]) part.addEventListener("focusin", () => (chosen = true));
  return {
    list,
    panels: tabs.map(({ panel }) => panel),
    /** Shows a tab, unless the user has settled on one. */
    suggest(id: TabId) {
      if (!chosen) select(id);
    },
    /** Shows a tab the user asked for other than by the tabs, and moves the keyboard there. */
    show(asked: TabId) {
      choose(asked);
      tabs.find(({ id }) => id === asked)!.panel.focus({ preventScroll: true });
    },
    setBadge(on: TabId, text: string) {
      const { badge } = tabs.find(({ id }) => id === on)!;
      badge.textContent = text;
      badge.hidden = !text;
    },
  };
}

/** Where the bot stands: a word or two, and what a pointer resting on them shows. */
function describeStatus({ config, setup }: GadgetState): { phase: string; label: Array<string | HTMLElement>; title: string } {
  if (config.paused && setup.chatConnected) {
    return { phase: "paused", label: ["Paused"], title: "Replies are paused in Google Chat until you resume. New messages are logged and not answered; a reply already being sent may still appear." };
  }
  const phase = setupPhase(setup);
  switch (phase) {
    case "active":
      return { phase, label: ["Last message ", timeAgo(setup.lastDeliveryAt!)], title: HISTORY_NOTE };
    case "registered":
      return { phase, label: ["Waiting for first message"], title: "The hook is registered. Turn it on in Automations." };
    case "needsSetup":
      return { phase, label: ["Setup needed"], title: "" };
  }
}

type BarActions = { onStatus: () => void; onPause: (paused: boolean) => Promise<void> };

function createBar(tabs: HTMLElement, { onStatus, onPause }: BarActions) {
  let paused: boolean | undefined;
  const problem = problemLine();
  const status = el("button", { type: "button", class: "phase", onclick: onStatus });
  // One button, relabelled, so that it keeps the keyboard.
  const pause = button("", () => void busy(pause, problem, () => onPause(!paused)), { variant: "ghost" });
  pause.classList.add("compact");
  const resume = button("Resume", () => void busy(resume, problem, () => onPause(false)), { glyph: "play" });
  const notice = el("div", { class: "banner", hidden: true }, [
    el("p", {}, "Replies are paused in Google Chat - incoming messages are logged and not answered. A reply already being sent may still appear."),
    resume,
  ]);
  // Apart from the banner, as a screen reader may miss what is said in a part that was just shown.
  const announcement = el("p", { class: "sr-only", role: "status" });
  return {
    element: el("header", { class: "top" }, [
      el("div", { class: "bar" }, [
        el("span", { class: "brand" }, [emblem(), el("strong", {}, "Chat Bot")]),
        el("i", { class: "divider" }),
        tabs,
        el("i", { class: "divider" }),
        el("div", { class: "where" }, [status, pause]),
      ]),
    ]),
    /** Says on every tab that the bot is paused, and why pausing or resuming failed. Not part of the bar, which stays as tall as the page scrolls clear of. */
    notices: [announcement, notice, problem],
    update(state: GadgetState) {
      const { phase, label, title } = describeStatus(state);
      status.dataset.phase = phase;
      status.title = title;
      status.replaceChildren(el("i", { class: "dot" }), el("span", {}, label));
      if (paused !== undefined && paused !== state.config.paused) announcement.textContent = `Replies ${paused ? "resumed" : "paused"} in Google Chat.`;
      paused = state.config.paused;
      pause.replaceChildren(icon(paused ? "play" : "pause"), el("span", {}, paused ? "Resume" : "Pause"));
      // There is nothing to pause before messages arrive, but always a way to resume.
      setHidden(pause, !paused && phase !== "active", status);
      setHidden(notice, !paused || !state.setup.chatConnected, pause.hidden ? status : pause);
    },
  };
}

/* ---- The page ---- */

/** Opens the page. `ready` settles once the server's first state is on it. */
function start(gadget: GadgetStub, host: GadgetHost | undefined): { ready: Promise<void>; goTo(anchor: string): boolean } {
  let state: GadgetState;
  /** The connected conversation, or null if there is none. While the server checks which it is, the last one stands, or undefined if there was none. */
  let activeSpaceId: string | null | undefined;
  let draft: ConfigDraft | undefined;
  let closed = false;
  let update = (): void => {};
  /** Has the log read again, as the gadget may have restarted, and its revisions with it. */
  let rereadLog = (): void => {};

  // The one way state reaches the page: every change, this page's own included, comes back here.
  const apply = (next: GadgetState): void => {
    state = next;
    const { chatConnected, space } = state.setup;
    if (!chatConnected) activeSpaceId = null;
    else activeSpaceId = space?.id ?? activeSpaceId ?? undefined;
    if (!draft) build();
    draft!.receive(state.config, activeSpaceId);
    update();
  };

  const offline = el("p", { class: "offline", role: "status", hidden: true }, "Reconnecting...");
  const page = el("div", {}, el("p", { class: "loading", role: "status" }, "Opening your bot..."));
  document.body.append(page, offline);

  let tab: TabId | undefined;
  /** The log's revision when the user last had Activity open, or opened the page. */
  let seenRevision: number | undefined;
  /** The connection the page is registering a hook for by itself, or could not, or "" while it is not known which: each gets one try. */
  let autoRegisteredFor: string | undefined;
  let tabs: ReturnType<typeof createTabs>;
  let simulator: ReturnType<typeof createSimulator>;
  function build(): void {
    draft = new ConfigDraft(state.config, (patch, spaceId, instructions) => gadget.updateConfig(patch, spaceId, instructions), (status) => settings.setStatus(status));
    const edits = draft;
    const settings = createSettings(edits, {
      onTest: () => tabs.show("test"),
      onUpgrade: () => {
        tabs.show("setup");
        setup.focusUpgrade();
      },
      onRefresh: () => gadget.refreshSpaceMetadata(),
    });
    settings.setStatus("saved");
    const setup = createSetup(() => gadget.setupHook(), () => gadget.ensureHook());
    simulator = createSimulator(async (message) => {
      // What is previewed is what is saved, so the last edits are saved first.
      await edits.flush();
      return gadget.testMessage(message);
    }, (id) => tabs.show(id));
    const activity = createActivity({
      load: (number, filter) => gadget.getActivityPage(number, undefined, filter),
      onClear: (expectedSpaceId) => gadget.clearActivity(expectedSpaceId),
      onReplay: (message) => {
        tabs.show("test");
        simulator.load(message);
      },
    });
    rereadLog = activity.reread;
    /** Counts on the Activity tab what was logged since the user last looked. */
    const countUnread = () => {
      const { activityRevision, activityCount, setup: { space } } = state;
      // Counting starts once it is known whose log it is, and starts over if the gadget does.
      if (!space) seenRevision = undefined;
      else if (tab === "activity" || seenRevision === undefined || activityRevision < seenRevision) seenRevision = activityRevision;
      // No more than the log holds, as clearing it is a change too.
      const unread = seenRevision === undefined ? 0 : Math.min(activityCount, activityRevision - seenRevision);
      let badge = "";
      if (unread > 9) badge = "9+";
      else if (unread > 0) badge = String(unread);
      tabs.setBadge("activity", badge);
    };
    tabs = createTabs({
      studio: settings.studio,
      listening: settings.listening,
      activity: activity.content,
      test: simulator.content,
      setup: setup.content,
    }, (id) => {
      tab = id;
      activity.setVisible(id === "activity");
      countUnread();
      focus.schedule();
    });
    const bar = createBar(tabs.list, {
      onStatus: () => tabs.show("setup"),
      onPause: async (paused) => void (await gadget.updateConfig({ paused })),
    });
    page.replaceChildren(bar.element, el("main", {}, [...bar.notices, ...tabs.panels]));
    update = () => {
      bar.update(state);
      tabs.setBadge("setup", setup.update(state));
      settings.update(state, activeSpaceId);
      simulator.update(state.setup.space, activeSpaceId);
      activity.update(state, activeSpaceId);
      countUnread();
      // Where the page opens, and where it goes if the bot turns out to need setting up again, as when
      // the server has just found another conversation connected.
      const { chatConnected, modelConnected, hookRegisteredAt, space } = state.setup;
      // The server tells of a hook only once it knows the conversation, so until then none may be missing.
      const checking = chatConnected && modelConnected && !space;
      if (setupPhase(state.setup) === "needsSetup" && !checking) {
        if (tab !== "setup") tabs.suggest("setup");
      } else if (!tab) tabs.suggest("studio");

      const connection = space?.connectionId ?? autoRegisteredFor ?? "";
      // Once there is a hook, one found missing later is of another connection, which gets a try too.
      if (hookRegisteredAt !== null) autoRegisteredFor = undefined;
      else if (chatConnected && autoRegisteredFor !== connection) {
        autoRegisteredFor = connection;
        void setup.autoRegister().then(() => {
          if (state.setup.hookRegisteredAt === null && tab !== "setup") tabs.suggest("setup");
        });
      }
    };
  }
  const clock = setInterval(refreshTimes, 30_000);

  /* Live updates: subscribed again, waiting longer each time, whenever the connection breaks. */

  let lease: Disposable | undefined;
  async function subscribe(onState: (state: GadgetState) => void): Promise<void> {
    for (let attempt = 0; !closed; attempt++) {
      let released = false;
      let granted: Disposable | undefined;
      try {
        granted = await gadget.subscribe(new Subscriber(onState, () => {
          released = true;
          // Before the lease is granted, the loop below sees to it.
          if (granted === undefined || granted !== lease) return;
          lease = undefined;
          granted[Symbol.dispose]();
          rereadLog();
          void subscribe(onState);
        }));
        if (closed || released) granted[Symbol.dispose]();
        if (closed) return;
        if (released) throw new Error("The bot let go of the page");
        lease = granted;
        offline.hidden = true;
        return;
      } catch (error) {
        if (closed) return;
        console.error("Could not connect to the bot", error);
        offline.hidden = false;
        await sleep(Math.min(10_000, 500 * 2 ** attempt));
      }
    }
  }

  // Before subscribing, as the page may go before the server has answered.
  window.addEventListener("pagehide", async () => {
    closed = true;
    focus.cancel();
    clearInterval(clock);
    lease?.[Symbol.dispose]();
    lease = undefined;
    await draft?.flush().catch(() => {});
    gadget[Symbol.dispose]?.();
  }, { once: true });

  /* Where the user is, for the Workshop's chat to refer to and link back to. */

  const context: Partial<Record<TabId, () => string>> = {
    studio: () => draft!.config.instructions,
    listening: () => JSON.stringify(draft!.config.listening, null, 2),
    test: () => simulator.prompt(),
  };
  const focus = createFocusReporter(host, (): FocusSpot | false => tab !== undefined && { anchor: tab, label: TABS[tab], context: context[tab]?.() });
  document.addEventListener("input", () => focus.schedule());

  /** Shows the tab `anchor` names. Only ever shows: a link may come from anywhere. */
  function goTo(anchor: string): boolean {
    if (!draft || !Object.hasOwn(TABS, anchor)) {
      focus.forget();
      return false;
    }
    tabs.show(anchor as TabId);
    focus.report(true);
    return true;
  }

  const ready = new Promise<void>((resolve) => {
    void subscribe((next) => {
      apply(next);
      resolve();
    });
  });
  return { ready, goTo };
}

export default {
  async main(gadget: GadgetStub, host?: GadgetHost): Promise<void> {
    document.head.append(el("style", {}, STYLES));
    const page = start(gadget, host);
    await page.ready;
    await host?.onNavigate(page.goTo);
  },
};
