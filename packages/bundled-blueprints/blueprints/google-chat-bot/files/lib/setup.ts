// The Setup tab: the steps that get the bot into Google Chat, beside what to do next.

import { el } from "@gadgets/bundled-blueprints/libraries/ui/client";
import { setupPhase } from "./bot.ts";
import { busy, button, card, columns, copyButton, disclosure, externalLink, icon, isBusy, pageHead, problemLine, setHidden, timeAgo } from "./dom.ts";
import type { GadgetState, SetupState, SpaceSummary } from "./protocol.ts";

/** What the Google Chat app is called where the connection does not say. */
export const DEFAULT_APP_NAME = "Cloudflare OS";

/** The conversation the bot is in, as people know it. */
export function placeName({ space, chatConnected }: SetupState): string {
  if (!space) return chatConnected ? "Conversation connected" : "No conversation connected";
  return space.memberCount && space.type !== "directMessage" ? `${space.name} (${space.memberCount} people)` : space.name;
}

/** Where the conversation opens in Google Chat, if that is somewhere safe to link to. */
export const chatUrl = (space: SpaceSummary | null): string | undefined => (space?.url?.startsWith("https://") ? space.url : undefined);

type StepStatus = "done" | "current" | "todo";

/** A step of the checklist. The stylesheet numbers those that show. */
function step(title: HTMLElement | string, body: Array<HTMLElement | string>) {
  const state = el("span", { class: "sr-only" });
  const element = el("li", { class: "step" }, [
    el("span", { class: "step-mark", "aria-hidden": "true" }, icon("check")),
    el("div", { class: "step-body" }, [el("h3", {}, [title, state]), ...body]),
  ]);
  return {
    element,
    set(status: StepStatus) {
      element.dataset.status = status;
      state.textContent = { done: " (done)", current: " (to do now)", todo: " (to do later)" }[status];
    },
  };
}

export function connectionChip(label: string) {
  const status = el("small");
  const element = el("span", { class: "chip" }, [el("i", { class: "dot" }), label, status]);
  return {
    element,
    set(connected: boolean) {
      element.dataset.ok = String(connected);
      status.textContent = connected ? "Connected" : "Not connected";
    },
  };
}

/** The page knows only what was delivered: nothing tells the gadget that its hook was switched off. */
export const HISTORY_NOTE = "This shows the last message that arrived. If the hook is switched off later, only Automations says so.";

const AGENT_PROMPT = `Upgrade this Google Chat bot from the LLM binding to an agent spawner, so that it can reason in several steps and use tools.
- Add an agentSpawner binding and give its agents the same Google Chat Bot connection, plus the tools I name: [GitHub, Google Docs, Linear, Calendar].
- Everyone who can read this Google Chat conversation can see the answers and prompt the agent. Bind only the resources I name, and only if their data is safe to share with all of those people. Never expose data that only I, or the workspace, can see.
- In server.js, start an agent for each message that gets past the existing checks. Pass it plain data only: the message id, the thread id and the question. Wait until the call is queued before receiveMessage() returns.
- Have the agent answer through the Google Chat Bot connection: reply to that message when it has a thread id, and post to the conversation otherwise.
- Keep the LLM binding for the "is this for the bot?" check, so that overheard messages stay cheap.
- Never call ctx.restore() inside receiveMessage(), and keep the activity log working.`;

/** What the connection lets the bot hear, and how to change it. */
export function describeMode(space: SpaceSummary | null): string {
  if (space?.type === "directMessage") return "In a direct message, every message goes straight to the bot, so there is no mode or rule to choose.";
  switch (space?.listenAll) {
    case true:
      return "This connection is Always listening: the bot also receives messages that don't @mention it. Choose which of them it answers under Listening.";
    case false:
      return "This connection hears only @mentions. To let the bot follow the whole conversation, reconnect Google Chat Bot in Always listening mode, turn on its new hook in Automations, then set its rules under Listening.";
    default:
      return "By default the bot hears only @mentions. To let it follow the whole conversation, choose Always listening when you connect Google Chat Bot, then set its rules under Listening.";
  }
}

/** How to give the bot tools. The keyboard can be sent to it. */
function upgradeCard(): HTMLElement {
  const title = "Upgrade to an agent";
  const prompt = el("pre", { class: "snippet", tabindex: "0" }, AGENT_PROMPT);
  const upgrade = card(title, [
    el("p", {}, "This bot answers each message with one call to a language model. With an agent spawner it can work in steps and use GitHub, Docs, Linear or Calendar. Paste this into this workspace's chat:"),
    prompt,
    copyButton(prompt, "Copy prompt"),
  ]);
  upgrade.tabIndex = -1;
  upgrade.setAttribute("aria-label", title);
  return upgrade;
}

/** What else to do once the bot is set up. `mode` says what its connection lets it hear. */
const nextSteps = (mode: HTMLElement) => [
  card("Mentions or Always listening", [mode]),
  card("Make it yours", [
    el("p", {}, "This gadget is yours to change. Ask in the workspace's chat for things like:"),
    el("ul", { class: "notes" }, [
      el("li", {}, "\"Post a standup reminder every weekday at 9:00\""),
      el("li", {}, "\"Add a page that charts questions per day\""),
      el("li", {}, "\"Answer from this Google Doc and link to it\""),
    ]),
  ]),
];

export function createSetup(onRegister: () => Promise<void>, onEnsure: () => Promise<void>) {
  const chat = connectionChip("Google Chat Bot");
  const model = connectionChip("AI Model");
  const connectHint = el("p", {}, "Open this gadget's connections in Workshop and connect what is missing.");
  const connections = step("Connect Google Chat and a model", [el("div", { class: "chips" }, [chat.element, model.element]), connectHint]);

  const appHint = el("p");
  const appTitle = el("span");
  const app = step(appTitle, [appHint]);

  const outlook = el("p", { class: "fine" });
  // One of these shows.
  const hookTitle = el("strong");
  const hookNamed = el("span", {}, ["\"", hookTitle, "\""]);
  const hookUnnamed = el("span", {}, "this bot's Google Chat hook");
  const testMessage = el("code");
  const mention = el("strong");
  const chatLink = externalLink("btn", ["Open Google Chat", icon("external")]);
  const mentioning = el("p", { class: "fine" }, [
    "Pick ", mention, " from Google Chat's mention menu, as typing the name out does not mention it. If the room has several bots, add this one's ",
    el("code", {}, "slug:"), " after the mention. Mention the app with \"help\" to list them.",
  ]);
  const turnOn = el("div", { class: "turn-on" }, [
    el("p", {}, ["Open Automations in this workspace and switch on ", hookNamed, hookUnnamed, ". Then send this in Google Chat. This step is done when it arrives."]),
    el("div", { class: "copy-row" }, [testMessage, copyButton(testMessage), chatLink]),
    mentioning,
  ]);
  const enable = step("Turn the hook on in Automations", [turnOn, outlook]);
  // Takes the keyboard when what is under it goes.
  const enableTitle = enable.element.querySelector("h3")!;
  enableTitle.tabIndex = -1;
  const checklist = el("ol", { class: "steps" }, [connections, app, enable].map(({ element }) => element));

  const problem = problemLine();
  const registered = el("small");
  const registering = el("p");
  const register = button("Register hook", () => void busy(register, problem, onRegister), { variant: "primary", glyph: "bolt" });
  const switching = el("p", { class: "fine" }, "Replacing a hook? Disable the old hook in Automations, enable the new one, then delete the old one. A connection you replaced leaves its hook on there until you do.");
  const troubleshooting = disclosure("Troubleshooting", registered, [registering, register, problem, switching]);
  /** Whether a hook was missing as of the last update. */
  let missing = false;

  const count = el("span", { class: "count" });
  const mode = el("p");
  const upgrade = upgradeCard();

  return {
    content: [
      pageHead("Setup", "Get your bot into Google Chat, then make it do more."),
      columns(el("div", { class: "stack" }, [card("Setup checklist", [checklist], { count }), troubleshooting]), [upgrade, ...nextSteps(mode)]),
    ],
    /** Scrolls to how to upgrade to an agent, and moves the keyboard there. The tab has to be showing. */
    focusUpgrade() {
      upgrade.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: no-preference)").matches ? "smooth" : "auto" });
      upgrade.focus({ preventScroll: true });
    },
    /** Registers the hook if there is none, as a click on the button would, and shows that button if this fails. */
    async autoRegister() {
      if (isBusy(register)) return;
      await busy(register, problem, onEnsure);
      if (missing || problem.textContent) troubleshooting.open = true;
    },
    /** Returns how far setup is, or "" once it is done. */
    update({ setup }: GadgetState): string {
      const phase = setupPhase(setup);
      const connected = setup.chatConnected && setup.modelConnected;
      const active = phase === "active";
      const direct = setup.space?.type === "directMessage";
      // Each deployment names its app, so until the connection has said which it is, it goes unnamed.
      const appName = setup.space ? setup.space.appName || DEFAULT_APP_NAME : undefined;
      const hooked = setup.hookRegisteredAt !== null;
      mode.textContent = describeMode(setup.space);

      chat.set(setup.chatConnected);
      model.set(setup.modelConnected);
      connectHint.hidden = connected;
      connections.set(connected ? "done" : "current");

      app.element.hidden = direct;
      appTitle.textContent = appName ? `Add the ${appName} app` : "Add the Google Chat app";
      if (active) appHint.textContent = "The app is there: messages are arriving.";
      else {
        const first = appName ? "" : "If connecting a room or group chat, add your deployment's Google Chat app to it first (not needed for 1:1 DMs). ";
        appHint.textContent = `${first}In Google Chat, open the space's menu, choose Apps & integrations, and add ${appName ?? "the app"}. We can only tell that it worked once a message arrives.`;
      }
      const pending = connected ? "current" : "todo";
      app.set(active ? "done" : pending);

      register.disabled = !setup.chatConnected;
      register.querySelector("span")!.textContent = hooked ? "Register again" : "Register hook";
      register.classList.toggle("primary", !hooked);
      if (setup.hookRegisteredAt === null) registered.replaceChildren("No hook registered");
      else registered.replaceChildren("Hook registered ", timeAgo(setup.hookRegisteredAt));
      registering.textContent = hooked
        ? "Register again only if you have deleted the hook."
        : "This page registers the hook when it opens, switched off until you turn it on. If that couldn't finish, for example because the app wasn't in the room yet, register it here.";
      switching.hidden = !hooked;
      // Only once it is registered, so that it stays as the user leaves it, and never closes on the keyboard.
      if (missing && hooked && !troubleshooting.contains(document.activeElement)) troubleshooting.open = false;
      missing = setup.chatConnected && !hooked;

      // What Automations calls it depends on the connection's mode.
      if (appName) hookTitle.textContent = setup.space?.listenAll ? "Listen to every message in a Google Chat conversation" : `Answer in Google Chat as the ${appName} app`;
      hookNamed.hidden = !appName;
      hookUnnamed.hidden = !!appName;
      if (active) outlook.replaceChildren(HISTORY_NOTE);
      else if (setup.lastDeliveryAt === null) outlook.replaceChildren("The bot's first reply may wait for your approval.");
      else outlook.replaceChildren("The last message arrived ", timeAgo(setup.lastDeliveryAt), ", before this hook was registered.");
      mentioning.hidden = direct;
      mention.textContent = appName ? `@${appName}` : "the app";
      // A conversation may have other bots, which the slug tells this one from.
      const parts = [!direct && appName ? `@${appName}` : "", setup.space?.slug ? `${setup.space.slug}:` : ""].filter(Boolean);
      testMessage.textContent = parts.length > 0 ? `${parts.join(" ")} what can you help me with?` : "What can you help me with?";
      const url = chatUrl(setup.space);
      if (url) chatLink.href = url;
      setHidden(chatLink, !url, enableTitle);
      setHidden(turnOn, active, enableTitle);
      const due = hooked ? "current" : "todo";
      enable.set(active ? "done" : due);
      setHidden(upgrade, !active, enableTitle);

      const shown = checklist.querySelectorAll(".step:not([hidden])").length;
      const done = checklist.querySelectorAll(".step:not([hidden])[data-status=done]").length;
      count.textContent = `${done}/${shown}`;
      return done < shown ? count.textContent : "";
    },
  };
}
