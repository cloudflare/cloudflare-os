// The page, driven through its DOM against a fake gadget that keeps state as the server does.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { GadgetFocus, GadgetHost } from "@gadgets/bundled-blueprints/libraries/ui/client";
import app from "../files/client.ts";
import { defaultConfig, LIMITS, normalizeConfigPatch, sliceActivityPage, TEMPLATES, TEST_SAMPLES } from "../files/lib/bot.ts";
import type { ActivityEntry, ActivityFilter, ActivityOutcome, BotConfig, BotConfigPatch, GadgetState, GadgetStub, GadgetSubscriber, PreviewInput, PreviewResult, SetupState } from "../files/lib/protocol.ts";

const SPACE = { id: "spaces/A", connectionId: "conn1", name: "Launch room", type: "space" as const, url: "https://chat.google.com/room/A", memberCount: 4 };
const PREVIEW: PreviewResult = { outcome: "replied", reason: "Mentioned the bot", replyText: "Hi", cardOptions: {}, latencyMs: 1234, decisionSteps: [{ label: "Mentioned the bot", passed: true }] };

function fakeGadget(setup: Partial<SetupState> = {}, log: ActivityEntry[] = []) {
  let state: GadgetState = {
    config: defaultConfig(),
    setup: { chatConnected: true, modelConnected: true, hookRegisteredAt: null, lastDeliveryAt: null, space: null, ...setup },
    activityRevision: 0,
    activityCount: log.length,
  };
  let subscriber: GadgetSubscriber & Disposable;
  const change = async (changes: Partial<GadgetState>) => {
    state = { ...state, ...changes };
    await subscriber.stateChanged(structuredClone(state));
  };
  /** Another page's change, stored before this one hears of it. */
  const changeUnheard = (config: BotConfigPatch) => {
    state = { ...state, config: normalizeConfigPatch(state.config, config) };
  };
  const register = async () => {
    // It says where it is before it has registered there.
    if (!state.setup.space) await change({ setup: { ...state.setup, space: SPACE } });
    await change({ setup: { ...state.setup, hookRegisteredAt: Date.now() } });
  };
  return {
    /** Those stored. */
    get instructions() {
      return state.config.instructions;
    },
    change,
    changeUnheard,
    /** Breaks the connection: the RPC layer lets go of the subscriber. */
    drop: () => subscriber[Symbol.dispose](),
    /** The lease each subscribe() gave. */
    leases: [] as Array<{ [Symbol.dispose]: ReturnType<typeof vi.fn<() => void>> }>,
    async subscribe(next: GadgetSubscriber) {
      subscriber = next as GadgetSubscriber & Disposable;
      await subscriber.stateChanged(structuredClone(state));
      const lease = { [Symbol.dispose]: vi.fn<() => void>() };
      this.leases.push(lease);
      return lease;
    },
    updateConfig: vi.fn(async (patch: BotConfigPatch, expectedSpaceId?: string | null, expectedInstructions?: string) => {
      const { chatConnected, space } = state.setup;
      if (patch.knowledge !== undefined && ((chatConnected && expectedSpaceId === null) || (expectedSpaceId !== undefined && expectedSpaceId !== (space?.id ?? null)))) throw new Error("Connected conversation changed");
      if (expectedInstructions === undefined || expectedInstructions === state.config.instructions) await change({ config: normalizeConfigPatch(state.config, patch) });
      return structuredClone(state.config);
    }),
    setupHook: vi.fn(register),
    ensureHook: vi.fn(register),
    refreshSpaceMetadata: vi.fn(() => change({ setup: { ...state.setup, space: SPACE } })),
    testMessage: vi.fn(async (_input: PreviewInput) => PREVIEW),
    getActivityPage: vi.fn(async (page?: number, pageSize?: number, filter?: ActivityFilter) => sliceActivityPage(log, page, pageSize, filter)),
    clearActivity: vi.fn((_expectedSpaceId?: string | null) => {
      log = [];
      return change({ activityRevision: state.activityRevision + 1, activityCount: 0 });
    }),
  };
}

/** A gadget whose hook cannot be registered yet. */
function unregistrable(setup: Partial<SetupState> = {}) {
  const gadget = fakeGadget(setup);
  gadget.ensureHook.mockRejectedValue(new Error("Add the app to the room first"));
  return gadget;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function open(gadget: ReturnType<typeof fakeGadget>, host?: GadgetHost) {
  document.body.replaceChildren();
  await app.main(gadget as unknown as GadgetStub, host);
  return gadget;
}

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
/** The visible button whose name starts with `name`. */
function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find((each) => !each.closest("[hidden]") && (each.getAttribute("aria-label") ?? each.textContent).startsWith(name));
  if (!found) throw new Error(`No "${name}" button`);
  return found;
}
async function click(name: string) {
  button(name).click();
  await settle();
}
function type(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
  field.focus();
  field.value = text;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
const labelled = <T extends HTMLElement>(name: string) => $<T>(`[aria-label="${name}"]`);
const status = () => $(".phase").textContent;
/** Presses a key where the focus is. Returns whether the browser would still act on it. */
const press = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
/** The tabs that show: always one. */
const shownTabs = () => [...document.querySelectorAll<HTMLElement>("[role=tabpanel]")].filter((panel) => !panel.hidden).map(({ id }) => id.replace("panel-", ""));
const setupTab = () => $("#tab-setup").textContent.trim();
const tags = () => [...document.querySelectorAll(".tag")].map((tag) => tag.firstChild!.textContent);
const prompts = () => [...document.querySelectorAll(".event-prompt")].map((each) => each.textContent);
const appStep = () => document.querySelectorAll(".step")[1]!.textContent;
const steps = () => [...document.querySelectorAll<HTMLElement>(".step:not([hidden])")].map((step) => step.dataset.status);
const setupProblem = () => $("#panel-setup .problem").textContent;
const troubleshooting = () => $<HTMLDetailsElement>("#panel-setup details");
const instructions = () => labelled<HTMLTextAreaElement>("Instructions");
/** Writes the instructions, and leaves their field. */
const instruct = (text: string) => {
  type(instructions(), text);
  instructions().blur();
};
const expectNoUndo = () => {
  expect(() => button("Undo")).toThrow("No \"Undo\" button");
  expect($(".undo").textContent).toBe("");
};
const lastPatch = (gadget: ReturnType<typeof fakeGadget>) => gadget.updateConfig.mock.lastCall![0];
const notes = () => labelled<HTMLTextAreaElement>("Team notes");
const saved = () => vi.waitFor(() => expect($(".status").textContent).toBe("Saved"), { timeout: 2000 });
const mode = () => $<HTMLInputElement>("#panel-test .segments input:checked").value;
const whatIf = () => [...document.querySelectorAll<HTMLElement>("#panel-test .fine")].some((each) => !each.hidden && each.textContent === "What-if preview: this connection is in When @mentioned mode.");
const visibleText = (selector: string) => ($(selector).hidden ? null : $(selector).textContent);
const filters = () => [...document.querySelectorAll("#panel-activity .segments label")].map((label) => label.textContent);
/** Picks a filter of the activity log, with the keyboard on it. */
async function chooseFilter(value: ActivityFilter) {
  const input = $<HTMLInputElement>(`#panel-activity input[value=${value}]`);
  input.focus();
  input.click();
  await settle();
  return input;
}

/** Pastes over what is selected in `field`, cut to its limit as the browser does. */
function paste(field: HTMLTextAreaElement, text: string) {
  field.focus();
  field.dispatchEvent(Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => text } }));
  const { value, selectionStart, selectionEnd, maxLength } = field;
  const room = maxLength - value.length + selectionEnd - selectionStart;
  field.value = value.slice(0, selectionStart) + text.slice(0, room) + value.slice(selectionEnd);
  field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
}
const activityTab = () => $("#tab-activity").textContent.trim();
/** Whether the log can be cleared, or waits for the second click that does. */
const clearOffered = () => [...document.querySelectorAll("button")].some((each) => !each.closest("[hidden]") && each.textContent.startsWith("Clear"));
/** Who the previewed reply is from, and whose name its card has. */
const previewNames = () => [$(".chat-from strong").textContent, $(".chat-card header strong").textContent];
const pausedBanner = () => visibleText(".banner");

const DIRECT = { id: "spaces/D", name: "Direct message", type: "directMessage" as const };
/** Set up, with a message that has arrived since. */
const ACTIVE = { chatConnected: true, modelConnected: true, hookRegisteredAt: 1, lastDeliveryAt: 2, space: SPACE };
/** What the server sends once it finds another conversation connected in place of the one set up. */
const STALE: Partial<GadgetState> = { setup: { chatConnected: true, modelConnected: true, hookRegisteredAt: null, lastDeliveryAt: null, space: { ...SPACE, id: "spaces/B", connectionId: "conn2" } } };

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  window.matchMedia = (() => ({ matches: true })) as unknown as typeof window.matchMedia;
});
beforeEach(() => {
  // The page of the test before goes, as it would with its frame.
  window.dispatchEvent(new Event("pagehide"));
  vi.restoreAllMocks();
});

describe("setup", () => {
  it("says what is missing before anything is connected", async () => {
    const gadget = await open(fakeGadget({ chatConnected: false, modelConnected: false }));
    expect(status()).toBe("Setup needed");
    expect(steps()).toEqual(["current", "todo", "todo"]);
    expect(button("Register hook").disabled).toBe(true);
    expect(troubleshooting().open).toBe(false);
    expect(gadget.ensureHook).not.toHaveBeenCalled();
  });

  it("registers the hook by itself, then says when a message last arrived", async () => {
    const gadget = await open(fakeGadget());
    await settle();
    expect(gadget.ensureHook).toHaveBeenCalledTimes(1);
    expect(gadget.setupHook).not.toHaveBeenCalled();
    expect(shownTabs()).toEqual(["setup"]);
    expect(status()).toBe("Waiting for first message");
    expect(steps()).toEqual(["done", "current", "current"]);
    expect(setupTab()).toBe("Setup 1/3");
    expect(labelled("Upgrade to an agent").hidden).toBe(true);

    await gadget.change({ setup: { ...ACTIVE, lastDeliveryAt: Date.now() } });
    expect(status()).toBe("Last message just now");
    expect(steps()).toEqual(["done", "done", "done"]);
    expect(setupTab()).toBe("Setup");
    expect(labelled("Upgrade to an agent").hidden).toBe(false);
  });

  it("asks for the app only where there may be a room, and has two steps in a direct message", async () => {
    const gadget = await open(unregistrable());
    expect(appStep()).toContain("If connecting a room or group chat");
    await gadget.refreshSpaceMetadata();
    expect(appStep()).not.toContain("1:1");
    await gadget.change({ setup: { ...ACTIVE, lastDeliveryAt: null, space: DIRECT } });
    expect(steps()).toEqual(["done", "current"]);
    expect(setupTab()).toBe("Setup 1/2");
    await gadget.change({ setup: { ...ACTIVE, space: DIRECT } });
    expect(setupTab()).toBe("Setup");
  });

  it.each<[string, SetupState["space"], string]>([
    ["an Always listening room", { ...SPACE, listenAll: true }, "Listen to every message in a Google Chat conversation"],
    ["a room of @mentions", { ...SPACE, listenAll: false }, "Answer in Google Chat as the Cloudflare OS app"],
    ["a direct message", DIRECT, "Answer in Google Chat as the Cloudflare OS app"],
  ])("names the hook to turn on as Automations does in %s", async (_where, space, title) => {
    await open(fakeGadget({ hookRegisteredAt: 1, space }));
    expect($(".turn-on strong").textContent).toBe(title);
    expect($(".turn-on .fine").hidden).toBe(space === DIRECT);
  });

  it.each<[string, string | undefined, string]>([
    ["the name its deployment gives it", "cfos-staging", "cfos-staging"],
    ["its usual name where the connection gives none", undefined, "Cloudflare OS"],
  ])("calls the app by %s", async (_which, appName, name) => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1, space: { ...SPACE, appName, listenAll: false } }));
    expect(document.querySelectorAll(".step h3")[1]!.textContent).toBe(`Add the ${name} app (to do now)`);
    expect(appStep()).toContain(`and add ${name}.`);
    expect($(".turn-on strong").textContent).toBe(`Answer in Google Chat as the ${name} app`);
    expect($(".turn-on .fine strong").textContent).toBe(`@${name}`);
    expect($(".copy-row code").textContent).toBe(`@${name} what can you help me with?`);
    await gadget.change({ setup: { ...ACTIVE, space: { ...SPACE, appName } } });
    expect(document.querySelectorAll(".step h3")[1]!.textContent).toBe(`Add the ${name} app (done)`);
  });

  it.each([false, true])("names no app until the connection says which it is (connected: %j)", async (chatConnected) => {
    const gadget = await open(unregistrable({ chatConnected }));
    const hook = () => $(".turn-on p > span:not([hidden])").textContent;
    expect($("#panel-setup").textContent).not.toContain("Cloudflare OS");
    expect(appStep()).toContain("Add the Google Chat app");
    expect(appStep()).toContain("add your deployment's Google Chat app to it first");
    expect(hook()).toBe("this bot's Google Chat hook");
    expect($(".turn-on .fine strong").textContent).toBe("the app");
    expect($(".copy-row code").textContent).toBe("What can you help me with?");

    await gadget.change({ setup: { ...ACTIVE, lastDeliveryAt: null, space: { ...SPACE, appName: "Acme Bot" } } });
    expect($("#panel-setup").textContent).not.toContain("Cloudflare OS");
    expect(appStep()).toContain("Add the Acme Bot app");
    expect(hook()).toBe("\"Answer in Google Chat as the Acme Bot app\"");
    expect($(".turn-on .fine strong").textContent).toBe("@Acme Bot");
    expect($(".copy-row code").textContent).toBe("@Acme Bot what can you help me with?");
  });

  it.each<[string, NonNullable<SetupState["space"]>, string]>([
    ["a room of @mentions", { ...SPACE, listenAll: false }, "@Cloudflare OS release-bot: what can you help me with?"],
    ["a room whose app has its own name", { ...SPACE, appName: "Acme Bot", listenAll: false }, "@Acme Bot release-bot: what can you help me with?"],
    ["an Always listening room", { ...SPACE, listenAll: true }, "@Cloudflare OS release-bot: what can you help me with?"],
    ["a direct message", DIRECT, "release-bot: what can you help me with?"],
    ["a direct message whose connection gives no slug", { ...DIRECT, slug: undefined }, "What can you help me with?"],
  ])("puts the bot's slug in the message to send, after the mention if it takes one (%s)", async (_where, space, message) => {
    await open(fakeGadget({ hookRegisteredAt: 1, space: { slug: "release-bot", ...space } }));
    expect($(".copy-row code").textContent).toBe(message);
  });

  it("asks for a hook registered again to be turned on, and still says when a message last arrived", async () => {
    await open(fakeGadget(ACTIVE));
    expect(steps()[2]).toBe("done");
    await click("Setup");
    await click("Register again");
    expect(steps()[2]).toBe("current");
    expect(status()).toBe("Waiting for first message");
    expect(document.querySelectorAll(".step")[2]!.textContent).toContain("before this hook was registered");
  });

  it("gives a message to send that suits the conversation, and a safe link to it", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1 }));
    const snippet = () => $(".copy-row code").textContent;
    const link = $<HTMLAnchorElement>(".copy-row a");
    const connect = (space: SetupState["space"]) => gadget.change({ setup: { chatConnected: true, modelConnected: true, hookRegisteredAt: 1, lastDeliveryAt: null, space } });
    expect(snippet()).toBe("What can you help me with?");
    expect(link.hidden).toBe(true);
    await connect(SPACE);
    expect(snippet()).toBe("@Cloudflare OS what can you help me with?");
    expect([link.hidden, link.href, link.target, link.rel]).toEqual([false, SPACE.url, "_blank", "noopener noreferrer"]);

    await connect({ ...DIRECT, url: "javascript:alert(1)" });
    expect(snippet()).toBe("What can you help me with?");
    expect(link.hidden).toBe(true);
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await click("Setup");
    await click("Copy");
    vi.unstubAllGlobals();
    expect(writeText).toHaveBeenCalledExactlyOnceWith("What can you help me with?");
  });

  it.each<[string, string, Partial<SetupState>]>([
    ["the link goes", ".copy-row a", { space: { ...SPACE, url: undefined } }],
    ["the message arrives", ".copy-row a", { lastDeliveryAt: 2 }],
    ["the message arrives, from Copy too", ".copy-row button", { lastDeliveryAt: 2 }],
  ])("keeps the keyboard in the last step when %s", async (_when, control, changes) => {
    const setup = { chatConnected: true, modelConnected: true, hookRegisteredAt: 1, lastDeliveryAt: null, space: SPACE };
    const gadget = await open(fakeGadget(setup));
    await click("Setup");
    $(control).focus();
    await gadget.change({ setup: { ...setup, ...changes } });
    expect(document.activeElement).toBe(document.querySelectorAll(".step h3")[2]);
  });

  it("says how to switch over to a hook registered again, once there is one to replace", async () => {
    await open(unregistrable());
    await settle();
    const note = [...troubleshooting().querySelectorAll("p")].find((each) => each.textContent.startsWith("Replacing a hook?"))!;
    expect(note.hidden).toBe(true);
    await click("Register hook");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("Disable the old hook in Automations, enable the new one, then delete the old one");
  });

  it("opens Troubleshooting once a hook could not be registered, and otherwise leaves it as the user does", async () => {
    const gadget = await open(unregistrable({ space: SPACE }));
    await settle();
    expect(troubleshooting().open).toBe(true);
    await gadget.setupHook();
    expect(troubleshooting().open).toBe(false);
    troubleshooting().open = true;
    await gadget.change({ activityRevision: 1 });
    expect(troubleshooting().open).toBe(true);

    await gadget.change(STALE);
    await click("Setup");
    button("Register hook").focus();
    await click("Register hook");
    expect(troubleshooting().open).toBe(true);
    expect(document.activeElement).toBe(button("Register again"));
  });

  it.each([true, false])("keeps Troubleshooting closed while the page registers the hook by itself, which then works: %j", async (works) => {
    const gadget = fakeGadget();
    const looking = Promise.withResolvers<void>();
    const register = gadget.ensureHook.getMockImplementation()!;
    gadget.ensureHook.mockImplementationOnce(async () => {
      await looking.promise;
      return register();
    });
    await open(gadget);
    // The server finds the conversation out on the way.
    await gadget.refreshSpaceMetadata();
    await settle();
    expect(troubleshooting().open).toBe(false);
    if (works) looking.resolve();
    else looking.reject(new Error("Refused"));
    await settle();
    expect(troubleshooting().open).toBe(!works);
  });

  it("says why registering failed, and leaves another try to the user", async () => {
    const gadget = await open(unregistrable({ space: SPACE }));
    await settle();
    expect(setupProblem()).toBe("Add the app to the room first");
    await gadget.change({ activityRevision: 1 });
    gadget.drop();
    await settle();
    expect(gadget.ensureHook).toHaveBeenCalledTimes(1);

    gadget.setupHook.mockRejectedValueOnce(new Error("Google Chat hooks are not configured"));
    await click("Register hook");
    expect(setupProblem()).toBe("Google Chat hooks are not configured");
    await click("Register hook");
    expect(setupProblem()).toBe("");
    expect(status()).toBe("Waiting for first message");
  });

  it("tries once though the conversation is found out while registering, and once more in another", async () => {
    const gadget = fakeGadget();
    const refused = Promise.withResolvers<void>();
    gadget.ensureHook.mockReturnValueOnce(refused.promise);
    await open(gadget);
    await gadget.refreshSpaceMetadata();
    await settle();
    refused.reject(new Error("Refused"));
    await settle();
    await gadget.change({ activityRevision: 1 });
    await settle();
    expect(gadget.ensureHook).toHaveBeenCalledTimes(1);
    expect(setupProblem()).toBe("Refused");

    await gadget.change(STALE);
    await settle();
    await gadget.change({ activityRevision: 2 });
    await settle();
    expect(gadget.ensureHook).toHaveBeenCalledTimes(2);
    expect(setupProblem()).toBe("");
    expect(status()).toBe("Waiting for first message");
  });

  it.each([true, false])("tries once more for each connection to the same room, whether the last one worked: %j", async (worked) => {
    const gadget = await open(worked ? fakeGadget({ space: SPACE }) : unregistrable({ space: SPACE }));
    await settle();
    expect(gadget.ensureHook).toHaveBeenCalledTimes(1);
    gadget.ensureHook.mockRejectedValue(new Error("Refused"));
    const setup = { ...ACTIVE, hookRegisteredAt: null, lastDeliveryAt: null };
    // The gadget has restarted, and does not say yet what is connected now.
    for (const space of [null, { ...SPACE, connectionId: "conn2" }, null, { ...SPACE, connectionId: "conn2" }]) {
      await gadget.change({ setup: { ...setup, space } });
      await settle();
    }
    expect(gadget.ensureHook).toHaveBeenCalledTimes(worked ? 3 : 2);
    expect(setupProblem()).toBe("Refused");
  });

  it.each<[string, Partial<SetupState>, string]>([
    ["an Always listening room", { space: { ...SPACE, listenAll: true } }, "This connection is Always listening"],
    ["a room of @mentions", { space: { ...SPACE, listenAll: false } }, "This connection hears only @mentions"],
    ["a direct message", { space: DIRECT }, "every message goes straight to the bot"],
    ["a conversation not read yet", {}, "By default the bot hears only @mentions"],
  ])("says what the connection hears in %s", async (_where, setup, text) => {
    await open(fakeGadget({ hookRegisteredAt: 1, ...setup }));
    const card = [...document.querySelectorAll("#panel-setup .card")].find((each) => each.querySelector("h2")!.textContent === "Mentions or Always listening")!;
    expect(card.textContent).toContain(text);
  });
});

describe("pausing", () => {
  it("is a click in the bar, shown on the status, and keeps the keyboard", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    const saving = Promise.withResolvers<void>();
    const { updateConfig } = gadget;
    const save = updateConfig.getMockImplementation()!;
    updateConfig.mockImplementationOnce(async (patch) => {
      await saving.promise;
      return save(patch);
    });
    const pause = button("Pause");
    pause.focus();
    pause.click();
    pause.click();
    expect(pause.getAttribute("aria-disabled")).toBe("true");
    expect(pause.disabled).toBe(false);
    saving.resolve();
    await settle();
    expect(updateConfig).toHaveBeenCalledExactlyOnceWith({ paused: true });
    expect(status()).toBe("Paused");
    expect($(".phase").dataset.phase).toBe("paused");
    expect($(".phase").title).toContain("until you resume");
    expect(button("Resume")).toBe(pause);
    expect(document.activeElement).toBe(pause);

    await click("Resume");
    expect(updateConfig).toHaveBeenLastCalledWith({ paused: false });
    expect(status()).toContain("Last message");
    expect(document.activeElement).toBe(pause);
  });

  it("is offered once messages arrive, though a paused bot can always be resumed", async () => {
    const gadget = await open(fakeGadget({ ...ACTIVE, lastDeliveryAt: null }));
    expect(() => button("Pause")).toThrow("No \"Pause\" button");
    await gadget.updateConfig({ paused: true });
    const resume = button("Resume");
    resume.focus();
    await click("Resume");
    expect(gadget.updateConfig).toHaveBeenLastCalledWith({ paused: false });
    expect(resume.hidden).toBe(true);
    expect(document.activeElement).toBe($(".phase"));
  });

  it("is said on every tab, with a way to resume that passes the keyboard on to the bar", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    expect(pausedBanner()).toBeNull();
    await click("Pause");
    for (const tab of ["Listening", "Activity", "Test", "Setup", "Studio"]) {
      $(`#tab-${tab.toLowerCase()}`).click();
      expect(pausedBanner()).toContain("Replies are paused in Google Chat - incoming messages are logged and not answered. A reply already being sent may still appear.");
    }
    const resume = $<HTMLButtonElement>(".banner button");
    resume.focus();
    gadget.updateConfig.mockRejectedValueOnce(new Error("offline"));
    resume.click();
    await settle();
    expect($("main > .problem").textContent).toBe("offline");
    expect(document.activeElement).toBe(resume);

    resume.click();
    await settle();
    expect(gadget.updateConfig).toHaveBeenLastCalledWith({ paused: false });
    expect(pausedBanner()).toBeNull();
    expect($("main > .problem").textContent).toBe("");
    expect(document.activeElement).toBe(button("Pause"));
  });

  it("is announced when it changes, here or on another page, and not as the page opens", async () => {
    const gadget = fakeGadget({ hookRegisteredAt: 1, space: SPACE });
    await open(gadget);
    const announcement = $("main > .sr-only[role=status]");
    await gadget.change({ activityRevision: 1 });
    expect(announcement.textContent).toBe("");
    await gadget.updateConfig({ paused: true });
    expect(announcement.textContent).toBe("Replies paused in Google Chat.");
    await gadget.updateConfig({ paused: false });
    expect(announcement.textContent).toBe("Replies resumed in Google Chat.");
    await gadget.updateConfig({ paused: true });
    await open(gadget);
    expect($("main > .sr-only[role=status]").textContent).toBe("");
  });

  it("is not said on every tab without a Google Chat connection, whose loss leaves the keyboard on the bar's Resume", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    await click("Pause");
    $(".banner button").focus();
    await gadget.change({ setup: { chatConnected: false, modelConnected: true, hookRegisteredAt: null, lastDeliveryAt: null, space: null } });
    expect(pausedBanner()).toBeNull();
    expect(document.activeElement).toBe($(".bar .btn"));
    expect(button("Resume")).toBe(document.activeElement);
  });

  it("says why it failed", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    gadget.updateConfig.mockRejectedValueOnce(new Error("offline"));
    await click("Pause");
    expect($("main > .problem").textContent).toBe("offline");
    expect(button("Pause")).toBeDefined();
  });
});

describe("the tabs", () => {
  it.each<[string, Partial<SetupState>, string]>([
    ["Setup while something is not connected", { modelConnected: false, hookRegisteredAt: 1 }, "setup"],
    ["Setup until the hook is registered", { space: SPACE }, "setup"],
    ["Studio once it is", { hookRegisteredAt: 1 }, "studio"],
  ])("open on %s", async (_when, setup, tab) => {
    await open(fakeGadget(setup));
    expect(shownTabs()).toEqual([tab]);
  });

  it.each([
    ["Studio if the bot turns out to be set up", ACTIVE, "studio"],
    ["Setup if it does not", undefined, "setup"],
  ])("open on %s, once the server has found out what is connected", async (_when, found, tab) => {
    const gadget = unregistrable();
    if (found) gadget.ensureHook.mockImplementation(() => gadget.change({ setup: found }));
    await open(gadget);
    await settle();
    expect(shownTabs()).toEqual([tab]);
  });

  it("change only when the user asks, whatever the server sends", async () => {
    const gadget = await open(fakeGadget());
    await click("Listening");
    await gadget.setupHook();
    await gadget.change({ activityRevision: 1 });
    expect(shownTabs()).toEqual(["listening"]);
  });

  it("show Setup from the status, at any time", async () => {
    await open(fakeGadget({ hookRegisteredAt: 1 }));
    $(".phase").click();
    expect(shownTabs()).toEqual(["setup"]);
    expect(document.activeElement).toBe($("#panel-setup"));
  });

  it("are walked with the arrow keys, around the ends", async () => {
    await open(fakeGadget({ hookRegisteredAt: 1 }));
    $("#tab-studio").focus();
    press("ArrowLeft");
    expect(shownTabs()).toEqual(["setup"]);
    expect(document.activeElement).toBe($("#tab-setup"));
    expect(press("ArrowRight")).toBe(false);
    expect(press("Tab")).toBe(true);
    press("ArrowRight");
    expect(shownTabs()).toEqual(["listening"]);
    expect([...document.querySelectorAll<HTMLElement>("[role=tab]")].filter((tab) => tab.tabIndex === 0)).toEqual([$("#tab-listening")]);
    expect([...document.querySelectorAll<HTMLElement>("[role=tabpanel]")].filter((panel) => panel.tabIndex === 0)).toEqual([$("#panel-listening")]);
  });

  it("go to Setup if the server finds the registration stale before the user has settled anywhere", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1, lastDeliveryAt: 2, space: SPACE }));
    expect(shownTabs()).toEqual(["studio"]);
    await gadget.change(STALE);
    expect(shownTabs()).toEqual(["setup"]);
    // Registered again, it stays: only the user leaves Setup.
    await settle();
    expect(status()).toBe("Waiting for first message");
    expect(shownTabs()).toEqual(["setup"]);
  });

  it.each<[string, () => void]>([
    ["chose it", () => $("#tab-studio").click()],
    ["is working in it", () => labelled("Instructions").focus()],
    ["has the keyboard on its tab", () => $("#tab-studio").focus()],
  ])("stay on Studio through the same if the user %s", async (_how, settleThere) => {
    const gadget = await open(unregistrable({ hookRegisteredAt: 1, space: SPACE }));
    settleThere();
    await gadget.change(STALE);
    expect(shownTabs()).toEqual(["studio"]);
    expect(status()).toBe("Setup needed");
  });
});

describe("the settings", () => {
  it("lead on to Test", async () => {
    await open(fakeGadget({ hookRegisteredAt: 1, space: SPACE }));
    await click("Try it");
    expect(shownTabs()).toEqual(["test"]);
  });

  it("lead on to the way to upgrade to an agent once the bot is active, with the keyboard there", async () => {
    const gadget = await open(fakeGadget({ ...ACTIVE, lastDeliveryAt: null }));
    expect(() => button("Upgrade to an agent")).toThrow("No \"Upgrade to an agent\" button");
    await gadget.change({ setup: ACTIVE });
    const upgrade = labelled("Upgrade to an agent");
    const scrolled = vi.fn();
    upgrade.scrollIntoView = scrolled;
    await click("Upgrade to an agent");
    expect(shownTabs()).toEqual(["setup"]);
    expect(document.activeElement).toBe(upgrade);
    expect(scrolled).toHaveBeenCalledExactlyOnceWith({ block: "start", behavior: "smooth" });
  });

  it.each<[string, SetupState["space"], string | null]>([
    ["an Always listening room", { ...SPACE, listenAll: true }, "Always listening"],
    ["a room of @mentions", { ...SPACE, listenAll: false }, "@mention only"],
    ["a direct message", DIRECT, "Direct message"],
    ["a conversation not read yet", null, null],
  ])("say what the bot is connected to in %s", async (_where, space, pill) => {
    await open(fakeGadget({ hookRegisteredAt: 1, modelConnected: space !== null, space }));
    expect(visibleText("#panel-studio .badge")).toBe(pill);
    expect(visibleText("#panel-studio .chip")).toBe(space ? null : "AI ModelNot connected");
  });

  it("link to the conversation, keeping the keyboard there as it changes, unless that is not safe", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1, space: SPACE }));
    const link = $<HTMLAnchorElement>("#panel-studio a.place");
    expect([link.textContent, link.href, link.target, link.rel]).toEqual(["Launch room (4 people)", SPACE.url, "_blank", "noopener noreferrer"]);
    link.focus();
    const setup = { chatConnected: true, modelConnected: true, hookRegisteredAt: 1, lastDeliveryAt: 2 };
    await gadget.change({ setup: { ...setup, space: { ...SPACE, name: "Renamed room" } } });
    expect(document.activeElement).toBe(link);
    expect(link.textContent).toBe("Renamed room (4 people)");
    await gadget.change({ setup: { ...setup, space: { ...SPACE, url: "http://chat.google.com" } } });
    expect(link.hidden).toBe(true);
    expect(visibleText("#panel-studio strong.place")).toBe("Launch room (4 people)");
    expect(document.activeElement).toBe(button("Try it"));
  });

  describe("a text near its limit", () => {
    it.each<[string, string, number]>([
      ["Instructions", "Studio", LIMITS.instructions],
      ["Team notes", "Studio", LIMITS.knowledge],
      ["When should the bot join in?", "Listening", LIMITS.guidance],
    ])("is counted from 85%% on, and says when a paste did not fit: %s", async (name, tab, max) => {
      await open(fakeGadget({ hookRegisteredAt: 1 }));
      await click(tab);
      const input = labelled<HTMLTextAreaElement>(name);
      const count = input.closest(".card")!.querySelector<HTMLElement>(input.closest("label") ? "label .limit" : ".card-head .limit")!;
      const notice = input.parentElement!.querySelector("[role=status]")!;
      const of = (used: number) => `${used.toLocaleString("en-US")} / ${max.toLocaleString("en-US")}`;
      const near = Math.floor(max * 0.85);

      type(input, "x".repeat(near - 1));
      expect(count.hidden).toBe(true);
      type(input, "x".repeat(near));
      expect([count.textContent, count.hidden]).toEqual([of(near), false]);

      input.setSelectionRange(0, near);
      paste(input, "y".repeat(max));
      expect(notice.textContent).toBe("");
      input.setSelectionRange(0, 10);
      paste(input, "z".repeat(11));
      expect(count.textContent).toBe(of(max));
      expect(notice.textContent).toContain(`shortened to fit the ${max.toLocaleString("en-US")} character limit`);
      type(input, "w".repeat(max));
      expect(notice.textContent).toBe("");
    });
  });

  it("says why a keyword was not added, and keeps one there is no room for", async () => {
    const keywords = Array.from({ length: LIMITS.keywords - 1 }, (_, i) => `word${i}`);
    const gadget = fakeGadget({ hookRegisteredAt: 1 });
    await open(gadget);
    await gadget.change({ config: normalizeConfigPatch(defaultConfig(), { listening: { keywords } }) });
    await click("Listening");
    const input = labelled<HTMLInputElement>("Add a keyword");
    const notice = $("#panel-listening .field-notice");
    const count = $("#panel-listening .limit");
    const enter = (text: string) => {
      type(input, text);
      press("Enter");
    };
    enter("WORD3");
    expect(notice.textContent).toBe("\"WORD3\" is already on the list.");
    expect(tags()).toHaveLength(keywords.length);
    enter("deploy");
    expect(notice.textContent).toBe("");
    expect([count.textContent, count.hidden]).toEqual([`${LIMITS.keywords} / ${LIMITS.keywords}`, false]);

    enter("rollback");
    expect(notice.textContent).toContain("The list is full");
    type(input, "rollbac");
    expect(notice.textContent).toBe("");
    enter("rollback");
    expect(tags()).not.toContain("rollback");
    await click("Remove word0");
    expect(notice.textContent).toBe("");
    expect(input.value).toBe("rollback");
    press("Enter");
    expect(tags().at(-1)).toBe("rollback");
    expect(tags()).toHaveLength(LIMITS.keywords);

    // Removed on another page.
    enter("WORD3");
    expect(notice.textContent).not.toBe("");
    await saved();
    await gadget.change({ config: normalizeConfigPatch(defaultConfig(), { listening: { keywords: ["deploy"] } }) });
    expect(notice.textContent).toBe("");
  });

  describe("the templates", () => {
    const [assistant, qa, triage] = TEMPLATES;

    it("fill in only the instructions, and give the user's own back however many are tried", async () => {
      const gadget = await open(fakeGadget(ACTIVE));
      instruct("My own words");
      await click(qa.title);
      expect(instructions().value).toBe(qa.instructions);
      expect($(".undo").textContent).toContain(`${qa.title} replaced your instructions.`);
      await saved();
      expect(gadget.updateConfig.mock.calls.map(([patch]) => patch)).toEqual([{ instructions: "My own words" }, { instructions: qa.instructions }]);
      await click(triage.title);
      expect(instructions().value).toBe(triage.instructions);
      await click(triage.title);

      button("Undo").focus();
      await click("Undo");
      expect(instructions().value).toBe("My own words");
      expectNoUndo();
      expect(document.activeElement).toBe(button(assistant.title));
    });

    it("offer no Undo where nothing would change", async () => {
      await open(fakeGadget(ACTIVE));
      await click(assistant.title);
      expectNoUndo();
      expect($(".status").textContent).toBe("Saved");
      await click(qa.title);
      await click(assistant.title);
      expectNoUndo();
    });

    it.each<[string, (gadget: ReturnType<typeof fakeGadget>) => unknown]>([
      ["typed here", () => instruct("Newer")],
      ["saved on another page", (gadget) => gadget.change({ config: { ...defaultConfig(), instructions: "Newer" } })],
      ["saved on another page while a field here is not", (gadget) => {
        type(labelled("Card heading"), "Mine");
        return gadget.change({ config: { ...defaultConfig(), instructions: "Newer" } });
      }],
    ])("take Undo away once there are newer instructions, %s", async (_where, change) => {
      const gadget = await open(fakeGadget(ACTIVE));
      instruct("My own words");
      await click(qa.title);
      await saved();
      await gadget.change({ activityRevision: 1 });
      expect(button("Undo")).toBeDefined();
      await change(gadget);
      expect(instructions().value).toBe("Newer");
      expectNoUndo();

      await click(triage.title);
      await click("Undo");
      expect(instructions().value).toBe("Newer");
    });

    it("take Undo away for white space typed at the end, though it is not stored", async () => {
      await open(fakeGadget(ACTIVE));
      await click(qa.title);
      type(instructions(), `${qa.instructions}\n`);
      expectNoUndo();
    });

    it("keep the user's own words for Undo while what was chosen before is still being saved", async () => {
      const gadget = await open(fakeGadget(ACTIVE));
      const save = gadget.updateConfig.getMockImplementation()!;
      const sent = Promise.withResolvers<void>();
      gadget.updateConfig.mockImplementationOnce(async (patch) => {
        await sent.promise;
        return save(patch);
      });
      instruct("My own words");
      await click(qa.title);
      await vi.waitFor(() => expect(gadget.updateConfig).toHaveBeenCalled(), { timeout: 2000 });
      await click(triage.title);
      sent.resolve();
      await settle();
      expect(instructions().value).toBe(triage.instructions);
      await click("Undo");
      expect(instructions().value).toBe("My own words");
      await saved();
      expect(gadget.instructions).toBe("My own words");
    });

    describe("on Undo", () => {
      it("spare newer instructions this page has not heard of", async () => {
        const gadget = await open(fakeGadget(ACTIVE));
        await click(qa.title);
        await saved();
        gadget.changeUnheard({ instructions: "Newer" });
        await click("Undo");
        expect(gadget.instructions).toBe("Newer");
        expect(instructions().value).toBe("Newer");
        expectNoUndo();
      });

      it.each<[string, (gadget: ReturnType<typeof fakeGadget>) => Promise<void>]>([
        ["Undo goes as they arrive", async (gadget) => {
          await gadget.change({ config: { ...defaultConfig(), instructions: "Newer" } });
          expect(instructions().value).toBe("Newer");
          expectNoUndo();
        }],
        ["Undo was clicked before they arrive", async (gadget) => {
          gadget.changeUnheard({ instructions: "Newer" });
          await click("Undo");
          await gadget.change({});
          expect(instructions().value).toBe("Newer");
        }],
        ["Undo was clicked, and they are not heard of", async (gadget) => {
          gadget.changeUnheard({ instructions: "Newer" });
          await click("Undo");
        }],
        ["nothing was clicked, and they are not heard of", async (gadget) => gadget.changeUnheard({ instructions: "Newer" })],
      ])("spare newer instructions stored while the template is on its way: %s", async (_how, change) => {
        const gadget = await open(fakeGadget(ACTIVE));
        const save = gadget.updateConfig.getMockImplementation()!;
        const slow = Promise.withResolvers<void>();
        gadget.updateConfig.mockImplementationOnce(async (...args) => {
          await slow.promise;
          return save(...args);
        });
        await click(qa.title);
        type(labelled("Card heading"), "Mine");
        labelled("Card heading").blur();
        await change(gadget);
        slow.resolve();
        await saved();
        expect(gadget.instructions).toBe("Newer");
        expect(instructions().value).toBe("Newer");
        expectNoUndo();
        // What else was being edited is saved all the same.
        expect(lastPatch(gadget)).toEqual({ heading: "Mine" });
        expect(labelled<HTMLInputElement>("Card heading").value).toBe("Mine");
      });

      it("do not let an unrelated save mask another tab restoring the original instructions", async () => {
        const gadget = await open(fakeGadget(ACTIVE));
        const original = gadget.instructions;
        const save = gadget.updateConfig.getMockImplementation()!;
        const slowHeading = Promise.withResolvers<void>();
        gadget.updateConfig.mockImplementationOnce(async (...args) => {
          await slowHeading.promise;
          return save(...args);
        });
        type(labelled("Card heading"), "Mine");
        labelled("Card heading").blur();
        await vi.waitFor(() => expect(gadget.updateConfig).toHaveBeenCalledTimes(1), { timeout: 2000 });
        await gadget.change({ config: { ...defaultConfig(), instructions: "From other tab" } });
        await click(qa.title);
        await gadget.change({ config: { ...defaultConfig(), instructions: original } });
        expectNoUndo();
        expect(instructions().value).toBe(original);
        slowHeading.resolve();
        await saved();
        expect(gadget.instructions).toBe(original);
        expect(instructions().value).toBe(original);
      });

      it("keep a second click of the same template after typing while the first click is still in flight", async () => {
        const gadget = await open(fakeGadget(ACTIVE));
        const save = gadget.updateConfig.getMockImplementation()!;
        const first = Promise.withResolvers<void>();
        gadget.updateConfig.mockImplementationOnce(async (...args) => {
          await first.promise;
          return save(...args);
        });
        await click(qa.title);
        instruct("Handwritten");
        await click(qa.title);
        first.resolve();
        await saved();
        expect(gadget.instructions).toBe(qa.instructions);
        expect(instructions().value).toBe(qa.instructions);
      });

      it("give way to what is typed while the template is on its way, though that fails", async () => {
        const gadget = await open(fakeGadget(ACTIVE));
        const sending = Promise.withResolvers<never>();
        gadget.updateConfig.mockReturnValueOnce(sending.promise);
        await click(qa.title);
        instruct("Typed since");
        sending.reject(new Error("offline"));
        await settle();
        await click("Try again");
        expect(gadget.instructions).toBe("Typed since");
        expect(instructions().value).toBe("Typed since");
      });

      it.each<[string, () => Promise<unknown>]>([
        ["at once", async () => {}],
        ["once the first template is stored", saved],
      ])("bring back the user's own words from the second template: %s", async (_when, wait) => {
        const gadget = await open(fakeGadget(ACTIVE));
        instruct("My own words");
        await click(qa.title);
        await wait();
        await click(triage.title);
        await click("Undo");
        await saved();
        expect(gadget.instructions).toBe("My own words");
        expect(instructions().value).toBe("My own words");
      });

      it("wait for the template on its way, and outlive its failure and their own", async () => {
        const gadget = await open(fakeGadget(ACTIVE));
        instruct("My own words");
        await saved();
        const sending = Promise.withResolvers<never>();
        gadget.updateConfig.mockClear();
        gadget.updateConfig.mockReturnValueOnce(sending.promise);
        await click(qa.title);
        await vi.waitFor(() => expect(gadget.updateConfig).toHaveBeenCalledTimes(1), { timeout: 2000 });
        await click("Undo");
        expect(gadget.updateConfig).toHaveBeenCalledTimes(1);
        expect(instructions().value).toBe("My own words");

        sending.reject(new Error("offline"));
        await settle();
        gadget.updateConfig.mockRejectedValueOnce(new Error("offline"));
        await click("Try again");
        expect(instructions().value).toBe("My own words");
        gadget.changeUnheard({ instructions: "Newer" });
        await click("Try again");
        expect(gadget.instructions).toBe("Newer");
        expect(instructions().value).toBe("Newer");
      });
    });
  });

  it("show what another page saved around an edit that is not saved here yet", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    type(labelled("Card heading"), "Mine");
    await gadget.change({ config: { ...defaultConfig(), heading: "Theirs", notice: "Theirs" } });
    labelled("Card heading").blur();
    await settle();
    expect(["Card heading", "Card footer"].map((name) => labelled<HTMLInputElement>(name).value)).toEqual(["Mine", "Theirs"]);
  });

  describe("team notes being written when another conversation is connected", () => {
    const moved = { config: { ...defaultConfig(), heading: "Theirs" }, setup: { chatConnected: true, modelConnected: true, hookRegisteredAt: 1, lastDeliveryAt: null, space: { ...SPACE, id: "spaces/B" } } };

    it("are dropped before they are saved, even from the field in use, and other edits are kept", async () => {
      const gadget = await open(fakeGadget({ hookRegisteredAt: 1, space: SPACE }));
      type(labelled("Card footer"), "AI");
      type(notes(), "The launch is on Friday.");
      await gadget.change(moved);
      expect(document.activeElement).toBe(notes());
      expect(notes().value).toBe("");
      await saved();
      expect(gadget.updateConfig.mock.calls).toEqual([[{ notice: "AI" }, "spaces/B", undefined]]);

      type(notes(), "Refunds take a week.");
      await saved();
      expect(gadget.updateConfig).toHaveBeenLastCalledWith({ knowledge: "Refunds take a week." }, "spaces/B", undefined);
    });

    it("are not sent again when the server refuses them, whether the page hears of the change before or after", async () => {
      const gadget = await open(fakeGadget({ hookRegisteredAt: 1, space: SPACE }));
      for (const hearsFirst of [true, false]) {
        await gadget.change({ setup: { ...moved.setup, space: SPACE } });
        const refused = Promise.withResolvers<never>();
        gadget.updateConfig.mockClear();
        gadget.updateConfig.mockReturnValueOnce(refused.promise);
        type(labelled("Card footer"), `AI ${hearsFirst}`);
        type(notes(), "The launch is on Friday.");
        await click("Test");
        type(labelled("Message to try"), "hi");
        await click("Run preview");
        const refuse = async () => {
          refused.reject(new Error("Connected conversation changed"));
          await settle();
        };
        if (!hearsFirst) await refuse();
        await gadget.change(moved);
        if (hearsFirst) await refuse();
        await saved();
        expect(gadget.updateConfig.mock.calls).toEqual([
          [{ notice: `AI ${hearsFirst}`, knowledge: "The launch is on Friday." }, "spaces/A", undefined],
          [{ notice: `AI ${hearsFirst}` }, "spaces/B", undefined],
        ]);
        expect(notes().value).toBe("");
      }
    });

    it("take no save of their own when nothing else was edited, refused or not yet sent", async () => {
      const gadget = await open(fakeGadget({ hookRegisteredAt: 1, space: SPACE }));
      type(notes(), "The launch is on Friday.");
      await gadget.change(moved);
      expect($(".status").textContent).toBe("Saved");
      expect(labelled<HTMLInputElement>("Card heading").value).toBe("Theirs");

      await gadget.change({ config: defaultConfig(), setup: { ...moved.setup, space: SPACE } });
      await settle();
      const refused = Promise.withResolvers<never>();
      gadget.updateConfig.mockReturnValueOnce(refused.promise);
      type(notes(), "The launch is on Friday.");
      await vi.waitFor(() => expect(gadget.updateConfig).toHaveBeenCalled(), { timeout: 2000 });
      await gadget.change(moved);
      refused.reject(new Error("Connected conversation changed"));
      await saved();
      expect(gadget.updateConfig).toHaveBeenCalledExactlyOnceWith({ knowledge: "The launch is on Friday." }, "spaces/A", undefined);
      expect(labelled<HTMLInputElement>("Card heading").value).toBe("Theirs");
      expect(notes().value).toBe("");
    });

    it.each([false, true])("give way to its own when none was connected before, and other edits are kept (on their way: %j)", async (sent) => {
      const gadget = await open(unregistrable({ chatConnected: false }));
      const store = gadget.updateConfig.getMockImplementation()!;
      const [arrives, answers] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      if (sent) {
        gadget.updateConfig.mockImplementationOnce(async (...args) => {
          await arrives.promise;
          return store(...args);
        });
      }
      type(labelled("Card footer"), "AI");
      type(notes(), "The launch is on Friday.");
      // A field in use is not redrawn by a save.
      notes().blur();
      if (sent) await vi.waitFor(() => expect(gadget.updateConfig).toHaveBeenCalled(), { timeout: 2000 });
      // Stored while the server checks which conversation it is, so answered without its notes, but late.
      gadget.updateConfig.mockImplementationOnce(async (...args) => {
        const stored = await store(...args);
        await answers.promise;
        return stored;
      });
      await gadget.change({ setup: { chatConnected: true, modelConnected: true, hookRegisteredAt: null, lastDeliveryAt: null, space: null } });
      expect(notes().value).toBe("");
      arrives.resolve();
      const calls = [
        ...(sent ? [[{ notice: "AI", knowledge: "The launch is on Friday." }, null, undefined]] : []),
        [{ notice: "AI" }, undefined, undefined],
      ];
      await vi.waitFor(() => expect(gadget.updateConfig.mock.calls).toEqual(calls), { timeout: 2000 });
      await settle();
      expect($(".status").textContent).toBe("Saving...");

      await gadget.change({ ...moved, config: { ...moved.config, notice: "AI", knowledge: "Ask in #support." } });
      expect(notes().value).toBe("Ask in #support.");
      answers.resolve();
      await saved();
      expect([notes().value, labelled<HTMLInputElement>("Card footer").value]).toEqual(["Ask in #support.", "AI"]);
      expect(gadget.updateConfig.mock.calls).toEqual(calls);
    });
  });

  describe("team notes once the conversation they were for is disconnected", () => {
    const disconnected = {
      config: { ...defaultConfig(), knowledge: "Refunds take a week." },
      setup: { chatConnected: false, modelConnected: true, hookRegisteredAt: null, lastDeliveryAt: null, space: null },
    };

    it.each([false, true])("are dropped, even from the field in use, and other edits are kept (on their way: %j)", async (sent) => {
      const gadget = await open(fakeGadget(ACTIVE));
      const refused = Promise.withResolvers<never>();
      if (sent) gadget.updateConfig.mockReturnValueOnce(refused.promise);
      // Picked by the user, so that the page does not go to Setup.
      await click("Studio");
      type(labelled("Card footer"), "AI");
      type(notes(), "The launch is on Friday.");
      if (sent) await vi.waitFor(() => expect(gadget.updateConfig).toHaveBeenCalled(), { timeout: 2000 });
      await gadget.change(disconnected);
      expect(document.activeElement).toBe(notes());
      expect(notes().value).toBe("Refunds take a week.");
      refused.promise.catch(() => {});
      refused.reject(new Error("Connected conversation changed"));
      await settle();
      await saved();
      expect(gadget.updateConfig.mock.calls).toEqual([
        ...(sent ? [[{ notice: "AI", knowledge: "The launch is on Friday." }, "spaces/A", undefined]] : []),
        [{ notice: "AI" }, null, undefined],
      ]);
      expect(notes().value).toBe("Refunds take a week.");
    });

    it.each([true, false])("do not come back when their save ends late, even once it is connected again (stored: %j)", async (stored) => {
      const gadget = await open(fakeGadget(ACTIVE));
      const late = Promise.withResolvers<BotConfig>();
      gadget.updateConfig.mockReturnValueOnce(late.promise);
      type(labelled("Card footer"), "AI");
      type(notes(), "The launch is on Friday.");
      await vi.waitFor(() => expect(gadget.updateConfig).toHaveBeenCalled(), { timeout: 2000 });
      await gadget.change(disconnected);
      if (stored) late.resolve({ ...defaultConfig(), notice: "AI", knowledge: "The launch is on Friday." });
      else {
        await gadget.change({ setup: ACTIVE });
        late.reject(new Error("offline"));
      }
      await settle();
      await saved();
      expect(gadget.updateConfig.mock.calls).toEqual([
        [{ notice: "AI", knowledge: "The launch is on Friday." }, "spaces/A", undefined],
        ...(stored ? [] : [[{ notice: "AI" }, "spaces/A", undefined]]),
      ]);
      expect([notes().value, labelled<HTMLInputElement>("Card footer").value]).toEqual(["Refunds take a week.", "AI"]);
    });

    it("give way to those of the next one connected, even in the field in use", async () => {
      const gadget = await open(fakeGadget(ACTIVE));
      await click("Studio");
      type(notes(), "The launch is on Friday.");
      await gadget.change(disconnected);
      await gadget.change({ config: { ...defaultConfig(), knowledge: "Ask in #support." }, setup: { ...ACTIVE, space: { ...SPACE, id: "spaces/B" } } });
      expect(document.activeElement).toBe(notes());
      expect(notes().value).toBe("Ask in #support.");
    });

    it("are saved for no conversation when written since", async () => {
      const gadget = await open(fakeGadget(ACTIVE));
      await gadget.change(disconnected);
      type(notes(), "Refunds take a day.");
      await saved();
      expect(gadget.updateConfig.mock.calls).toEqual([[{ knowledge: "Refunds take a day." }, null, undefined]]);
      expect(notes().value).toBe("Refunds take a day.");
    });

    it("are still saved for it while it is only being checked", async () => {
      const gadget = await open(fakeGadget(ACTIVE));
      // The server finds the same conversation connected before it stores them.
      gadget.updateConfig.mockImplementationOnce(async (patch) => normalizeConfigPatch(defaultConfig(), patch));
      type(notes(), "The launch is on Friday.");
      await gadget.change({ setup: { ...ACTIVE, space: null } });
      expect(notes().value).toBe("The launch is on Friday.");
      await saved();
      expect(gadget.updateConfig.mock.calls).toEqual([[{ knowledge: "The launch is on Friday." }, "spaces/A", undefined]]);
      expect(notes().value).toBe("The launch is on Friday.");
    });
  });

  it("keep the team notes from being written over while it is not known whose they are", async () => {
    const gadget = await open(unregistrable());
    expect([notes().disabled, notes().placeholder]).toEqual([true, "Checking connected conversation..."]);
    await gadget.change({ config: { ...defaultConfig(), knowledge: "The launch is on Friday." }, setup: ACTIVE });
    expect([notes().disabled, notes().value]).toEqual([false, "The launch is on Friday."]);
    expect(notes().placeholder).not.toContain("Checking");
    await gadget.change({ setup: { ...ACTIVE, chatConnected: false, space: null } });
    expect(notes().disabled).toBe(false);
  });

  it("tucks the card and thread options away, and sums them up", async () => {
    await open(fakeGadget({ hookRegisteredAt: 1 }));
    const options = $<HTMLDetailsElement>("#panel-studio details");
    const summary = () => options.querySelector("summary small")!.textContent;
    expect(options.open).toBe(false);
    for (const name of ["Card heading", "Card footer", "Messages to read"]) expect(options.contains(labelled(name))).toBe(true);
    expect(summary()).toBe("Reads 10 thread messages");
    type(labelled("Card heading"), "Answer");
    expect(summary()).toBe("Heading \u00b7 reads 10 thread messages");
    const count = labelled<HTMLInputElement>("Messages to read");
    count.value = "1";
    count.dispatchEvent(new Event("input", { bubbles: true }));
    expect(summary()).toBe("Heading \u00b7 reads 1 thread message");
    type(labelled("Card heading"), "");
    options.querySelector<HTMLInputElement>("[role=switch]")!.click();
    expect(summary()).toBe("Thread context off");
  });

  it.each<[string, SetupState["space"]]>([
    ["in an Always listening room", { ...SPACE, listenAll: true }],
    ["before the conversation is read", null],
  ])("show the listening rules %s", async (_when, space) => {
    await open(fakeGadget({ hookRegisteredAt: 1, space }));
    await click("Listening");
    expect($("#panel-listening > .card").hidden).toBe(true);
    await click("Remove help");
    expect(tags()).toEqual([]);
  });

  it.each<[string, NonNullable<SetupState["space"]>, string, string]>([
    ["where only @mentions arrive", { ...SPACE, listenAll: false }, "@mention only", "reconnect Google Chat Bot in Always listening mode, turn on its new hook in Automations"],
    ["in a direct message", DIRECT, "Direct message", "every message goes straight to the bot"],
  ])("say only why there are no listening rules %s, which leaves the keyboard on the tab", async (_when, space, badge, reason) => {
    const gadget = await open(fakeGadget(ACTIVE));
    await click("Listening");
    labelled("Add a keyword").focus();
    await gadget.change({ setup: { ...ACTIVE, space } });
    expect(document.activeElement).toBe($("#panel-listening"));
    expect(visibleText("#panel-listening > .card")).toContain(reason);
    expect($("#panel-listening > .card .badge").textContent).toBe(badge);
    expect(visibleText("#panel-listening .columns")).toBeNull();
    expect(visibleText("#panel-listening .save")).toBeNull();
  });

  it("keeps an edit whose save failed, and saves it when asked again", async () => {
    const gadget = fakeGadget();
    gadget.updateConfig.mockRejectedValueOnce(new Error("offline"));
    await open(gadget);
    await click("Studio");
    type(labelled("Card heading"), "Hello");
    await vi.waitFor(() => expect($(".status").textContent).toBe("Couldn't save"), { timeout: 2000 });
    await click("Try again");
    expect(lastPatch(gadget)).toEqual({ heading: "Hello" });
    expect($(".status").textContent).toBe("Saved");
  });

  it("never replaces what the user is typing with a change from elsewhere", async () => {
    const gadget = await open(fakeGadget());
    type(labelled("Card heading"), "Hel");
    await gadget.change({ config: { ...defaultConfig(), heading: "Theirs", notice: "Theirs" } });
    expect(labelled<HTMLInputElement>("Card heading").value).toBe("Hel");
  });

  it("adds and removes keywords, and shows only the fields the chosen trigger uses", async () => {
    await open(fakeGadget());
    await click("Listening");
    type(labelled("Add a keyword"), "deploy, Help,");
    expect(tags()).toEqual(["help", "deploy"]);
    await click("Remove help");
    expect(tags()).toEqual(["deploy"]);

    $("input[value=ai]").click();
    expect(labelled("Keywords").previousSibling!.textContent).toBe(`Keywords1 / ${LIMITS.keywords}`);
    expect(labelled("Keywords").closest("[hidden]")).not.toBeNull();
    expect(labelled("When should the bot join in?").closest("[hidden]")).toBeNull();
  });
});

describe("the simulator", () => {
  it("saves first, then shows the reply as a Google Chat card, with a model's markup as text", async () => {
    const gadget = await open(fakeGadget());
    gadget.testMessage.mockResolvedValue({ ...PREVIEW, replyText: "**Bold** <img src=x onerror=alert(1)>\n- one\n- [site](https://a.example) [bad](javascript:alert(1))", cardOptions: { heading: { title: "Answer" }, notice: "AI" } });
    type(labelled("Card heading"), "Answer");
    await click("Test");
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    expect(lastPatch(gadget)).toEqual({ heading: "Answer" });
    expect(gadget.updateConfig.mock.invocationCallOrder[0]).toBeLessThan(gadget.testMessage.mock.invocationCallOrder[0]!);
    expect(gadget.testMessage).toHaveBeenCalledWith({ text: "hi", mode: "mention", inThread: false });

    const card = $(".chat-card");
    expect(card.querySelector(".chat-heading")!.textContent).toBe("Answer");
    expect(card.querySelector(".chat-notice")!.textContent).toBe("AI");
    expect(card.querySelector(".markdown strong")!.textContent).toBe("Bold");
    expect(card.querySelectorAll("img")).toHaveLength(0);
    expect(card.textContent).toContain("<img src=x onerror=alert(1)>");
    expect([...card.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["https://a.example"]);
    expect($(".latency").textContent).toBe("1.2 s");
  });

  it("signs the card as Google Chat would, and keeps up with the names while it shows", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    await click("Test");
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    expect(previewNames()).toEqual(["Cloudflare OS", "Your bot"]);
    await gadget.change({ setup: { ...ACTIVE, space: { ...SPACE, appName: "cfos-staging", botName: "Release Bot" } } });
    expect(previewNames()).toEqual(["cfos-staging", "Release Bot"]);
    await click("Run preview");
    expect(previewNames()).toEqual(["cfos-staging", "Release Bot"]);
  });

  it("takes the last result away once another conversation is connected, whose notes and names it does not have", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    await click("Test");
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    button("Edit instructions").focus();
    // As the gadget restarts, and before it has found out.
    await gadget.change({ setup: { ...ACTIVE, space: null } });
    expect(document.querySelector(".chat-card")).not.toBeNull();
    await gadget.change({ setup: { ...ACTIVE, space: { ...SPACE, id: "spaces/B", connectionId: "conn2" } } });
    expect(document.querySelector(".chat-card")).toBeNull();
    expect($(".stage").textContent).toContain("Pick an example or write a message");
    expect(document.activeElement).toBe(labelled("Message to try"));
    expect(labelled<HTMLTextAreaElement>("Message to try").value).toBe("hi");
  });

  it("takes the last result away once the conversation is disconnected, and drops that of a run still going", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    const disconnect = () => gadget.change({ setup: { ...ACTIVE, chatConnected: false, space: null } });
    await click("Test");
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    expect(document.querySelector(".chat-card")).not.toBeNull();
    await disconnect();
    expect($(".stage").textContent).toContain("Pick an example or write a message");

    await gadget.change({ setup: ACTIVE });
    const late = Promise.withResolvers<PreviewResult>();
    gadget.testMessage.mockReturnValueOnce(late.promise);
    await click("Run preview");
    expect($(".stage").textContent).toBe("Thinking");
    await disconnect();
    late.resolve(PREVIEW);
    await settle();
    expect($(".stage").textContent).toContain("Pick an example or write a message");
    expect(button("Run preview").getAttribute("aria-busy")).toBeNull();
    expect(labelled<HTMLTextAreaElement>("Message to try").value).toBe("hi");
  });

  it("shows why an overheard message would be ignored", async () => {
    const gadget = await open(fakeGadget());
    gadget.testMessage.mockResolvedValue({ ...PREVIEW, outcome: "ignored", reason: "No keyword matched", replyText: "", decisionSteps: [{ label: "Not a thread reply", passed: true }, { label: "No keyword matched", passed: false }] });
    await click("Test");
    $("input[value=overheard]").click();
    await click(TEST_SAMPLES.overheard[1]!);
    await click("Run preview");
    expect(gadget.testMessage).toHaveBeenCalledWith({ text: TEST_SAMPLES.overheard[1], mode: "overheard", inThread: false });
    // The reason is the last step, and not said twice.
    expect($(".silent").textContent).toBe("The bot would stay silent");
    expect([...document.querySelectorAll<HTMLElement>(".trace li")].map(({ dataset, textContent }) => [textContent, dataset.passed]))
      .toEqual([["Not a thread reply", "true"], ["No keyword matched", "false"]]);
  });

  it("marks what is only worth knowing as neither passed nor failed", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    gadget.testMessage.mockResolvedValue({ ...PREVIEW, decisionSteps: [{ label: "Bot is paused", passed: "info" }, ...PREVIEW.decisionSteps] });
    await click("Test");
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    const [info, passed] = [...document.querySelectorAll<HTMLElement>(".trace li")];
    expect(info!.dataset.passed).toBe("info");
    expect(info!.querySelector("path")!.getAttribute("d")).not.toBe(passed!.querySelector("path")!.getAttribute("d"));
  });

  describe("when the message changes", () => {
    const changes: Array<[string, () => void]> = [
      ["its text", () => type(labelled("Message to try"), "bye")],
      ["how it is sent", () => $("input[value=overheard]").click()],
      ["an example", () => $(".sample").click()],
      ["being in a thread", () => $(".check input").click()],
      ["the message before it", () => type(labelled("Earlier message in thread (optional)"), "We shipped.")],
    ];

    it.each(changes)("takes the last result away: %s", async (_what, change) => {
      await open(fakeGadget(ACTIVE));
      await click("Test");
      type(labelled("Message to try"), "hi");
      await click("Run preview");
      expect(document.querySelector(".chat-card")).not.toBeNull();
      change();
      expect($(".stage").textContent).toContain("Pick an example or write a message");
    });

    it("drops the result of a run still going, or its failure, and lets another start at once", async () => {
      const gadget = await open(fakeGadget(ACTIVE));
      const runs = [1, 2, 3].map(() => Promise.withResolvers<PreviewResult>());
      for (const { promise } of runs) gadget.testMessage.mockReturnValueOnce(promise);
      await click("Test");
      for (const text of ["one", "two", "three"]) {
        type(labelled("Message to try"), text);
        await click("Run preview");
        await click("Run preview");
      }
      expect(gadget.testMessage.mock.calls.map(([{ text }]) => text)).toEqual(["one", "two", "three"]);
      runs[0]!.resolve({ ...PREVIEW, replyText: "To one" });
      runs[1]!.reject(new Error("offline"));
      await settle();
      expect($(".stage").textContent).toBe("Thinking");
      expect($("#panel-test .problem").textContent).toBe("");
      expect(button("Run preview").getAttribute("aria-busy")).toBe("true");
      runs[2]!.resolve({ ...PREVIEW, replyText: "To three" });
      await settle();
      expect($(".markdown").textContent).toBe("To three");
      expect(button("Run preview").getAttribute("aria-busy")).toBeNull();
    });
  });

  it.each<[string, PreviewInput["mode"], ActivityOutcome, string | null, string]>([
    ["an ignored overheard message", "overheard", "ignored", "Adjust listening rules", "listening"],
    ["a reply", "mention", "replied", "Edit instructions", "studio"],
    ["a failure", "overheard", "error", null, "test"],
  ])("leads from %s to the settings behind it", async (_what, as, outcome, link, tab) => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1 }));
    gadget.testMessage.mockResolvedValue({ ...PREVIEW, outcome });
    await click("Test");
    $(`input[value=${as}]`).click();
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    expect($(".stage .link")?.textContent ?? null).toBe(link);
    if (link) await click(link);
    expect(shownTabs()).toEqual([tab]);
    if (link) expect(document.activeElement).toBe($(`#panel-${tab}`));
  });

  it("sends an earlier message only while the message is inside a thread, and runs on the shortcut it shows", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1 }));
    await click("Test");
    expect(button("Run preview").querySelector("kbd")!.textContent).toBe("Ctrl+Enter");
    const earlier = labelled<HTMLTextAreaElement>("Earlier message in thread (optional)");
    const inThread = $<HTMLInputElement>(".check input");
    type(labelled("Message to try"), "What shipped?");
    const run = async () => {
      labelled("Message to try").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
      await settle();
      return gadget.testMessage.mock.lastCall![0];
    };
    expect(earlier.closest("[hidden]")).not.toBeNull();
    inThread.click();
    expect(earlier.closest("[hidden]")).toBeNull();
    expect(await run()).toStrictEqual({ text: "What shipped?", mode: "mention", inThread: true });
    type(earlier, " We shipped v2.4. ");
    expect(await run()).toStrictEqual({ text: "What shipped?", mode: "mention", inThread: true, threadContext: "We shipped v2.4." });
    inThread.click();
    expect(await run()).toStrictEqual({ text: "What shipped?", mode: "mention", inThread: false });
    inThread.click();
    expect(earlier.value).toBe(" We shipped v2.4. ");
  });
});

describe("the simulator's mode", () => {
  it("follows the connection until the user picks one", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1 }));
    const connect = (listenAll: boolean) => gadget.change({ setup: { chatConnected: true, modelConnected: true, hookRegisteredAt: 1, lastDeliveryAt: null, space: { ...SPACE, listenAll } } });
    expect(mode()).toBe("mention");
    await connect(true);
    expect(mode()).toBe("overheard");
    expect(document.querySelector(".sample")!.textContent).toBe(TEST_SAMPLES.overheard[0]);
    expect(whatIf()).toBe(false);
    await connect(false);
    expect(mode()).toBe("mention");
    $("input[value=mention]").click();
    $("input[value=overheard]").click();
    $("input[value=mention]").click();
    await connect(true);
    expect(mode()).toBe("mention");
  });

  it("says that overhearing is a what-if in a room of @mentions", async () => {
    await open(fakeGadget({ hookRegisteredAt: 1, space: { ...SPACE, listenAll: false } }));
    expect(whatIf()).toBe(false);
    $("input[value=overheard]").click();
    expect(whatIf()).toBe(true);
  });

  it.each([".sample", ".stage .link"])("keeps the keyboard in the message when a direct message takes away what it is on: %s", async (control) => {
    const gadget = await open(fakeGadget({ ...ACTIVE, space: { ...SPACE, listenAll: true } }));
    await click("Test");
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    $(control).focus();
    await gadget.change({ setup: { ...ACTIVE, space: DIRECT } });
    expect(document.activeElement).toBe(labelled("Message to try"));
  });

  it("is not a choice in a direct message, whatever was picked before", async () => {
    const gadget = await open(fakeGadget({ ...ACTIVE, space: { ...SPACE, listenAll: true } }));
    await click("Test");
    $("input[value=overheard]").click();
    $("input[value=overheard]").focus();
    await gadget.change({ setup: { ...ACTIVE, space: DIRECT } });
    expect($("#panel-test .segmented").hidden).toBe(true);
    expect(document.activeElement).toBe(labelled("Message to try"));
    type(labelled("Message to try"), "hi");
    await click("Run preview");
    expect(gadget.testMessage).toHaveBeenCalledWith({ text: "hi", mode: "mention", inThread: false });
  });
});

describe("the activity log's filters", () => {
  const outcomes: ActivityOutcome[] = ["replied", ...Array<ActivityOutcome>(12).fill("ignored"), "replied"];
  const mixed = outcomes.map((outcome, i): ActivityEntry => ({ id: `e${i}`, at: Date.now(), outcome, sender: "Ana", addressed: outcome === "replied", inThread: i === 0, prompt: `question ${i}`, reason: "Because" }));

  it("count the whole log, start from the first page, and keep the keyboard", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1, space: SPACE }, mixed));
    await click("Activity");
    expect($(".event .outcome").textContent).toBe("Reply queued");
    expect(filters()).toEqual(["All 14", "Queued 2", "Ignored 12", "Errors 0"]);
    await click("Next");
    const ignored = await chooseFilter("ignored");
    expect(gadget.getActivityPage).toHaveBeenLastCalledWith(1, undefined, "ignored");
    expect($(".pager").textContent).toContain("Page 1 of 2");
    expect(document.activeElement).toBe(ignored);
    await click("Next");
    expect(prompts()).toEqual(["question 11", "question 12"]);
    expect(filters()).toEqual(["All 14", "Queued 2", "Ignored 12", "Errors 0"]);

    await chooseFilter("error");
    expect($("#panel-activity .empty").textContent).toBe("No errors logged.");
    expect($("#panel-activity .empty").hidden).toBe(false);
    expect(button("Clear log")).toBeDefined();
  });

  it("go back to what is shown when another cannot be read", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1 }, mixed));
    await click("Activity");
    gadget.getActivityPage.mockRejectedValueOnce(new Error("offline"));
    await chooseFilter("replied");
    expect($<HTMLInputElement>("#panel-activity input:checked").value).toBe("all");
    expect(prompts()).toHaveLength(10);
  });

  it("lead on to Test with a message filled in, for the user to run", async () => {
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1, space: { ...SPACE, listenAll: true } }, mixed));
    const slow = Promise.withResolvers<PreviewResult>();
    gadget.testMessage.mockReturnValueOnce(slow.promise);
    await click("Test");
    type(labelled("Message to try"), "Something else");
    type(labelled("Earlier message in thread (optional)"), "Of that message");
    await click("Run preview");
    await click("Activity");
    await click("Try in Test");
    expect(shownTabs()).toEqual(["test"]);
    expect(document.activeElement).toBe(button("Run preview"));
    expect(labelled<HTMLTextAreaElement>("Message to try").value).toBe("question 0");
    expect(mode()).toBe("mention");
    expect($<HTMLInputElement>(".check input").checked).toBe(true);
    expect(labelled<HTMLTextAreaElement>("Earlier message in thread (optional)").value).toBe("");
    // What was still being previewed is not shown as what became of this message.
    slow.resolve(PREVIEW);
    await settle();
    expect(document.querySelector(".chat-card")).toBeNull();
    expect(gadget.testMessage).toHaveBeenCalledTimes(1);

    await click("Activity");
    await chooseFilter("ignored");
    await click("Try in Test");
    await click("Run preview");
    expect(gadget.testMessage).toHaveBeenLastCalledWith({ text: "question 1", mode: "overheard", inThread: false });
  });

  it("keep the keyboard in the tab when what they show shrinks to one page", async () => {
    const log = [...mixed];
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1 }, log));
    await click("Activity");
    await chooseFilter("ignored");
    button("Next").focus();
    await click("Next");
    expect(document.activeElement).toBe(button("Prev"));
    log.splice(1, 5);
    await gadget.change({ activityRevision: 1 });
    await settle();
    expect($(".pager").textContent).toContain("Page 1 of 1");
    expect(document.activeElement).toBe($("#panel-activity"));
  });

  it("say when only an excerpt of a message can be tried", async () => {
    await open(fakeGadget({ hookRegisteredAt: 1 }, [{ ...mixed[0]!, promptClipped: true }, mixed[1]!]));
    await click("Activity");
    expect(button("Try excerpt in Test").title).toContain("300 characters");
    expect(button("Try in Test").title).toBe("");
    await click("Try excerpt in Test");
    expect(labelled<HTMLTextAreaElement>("Message to try").value).toBe("question 0");
  });

  it("keep the keyboard on a message as others arrive, until it leaves the page", async () => {
    const log = mixed.slice(0, 2);
    const gadget = await open(fakeGadget({ hookRegisteredAt: 1 }, log));
    await click("Activity");
    const replay = button("Try in Test");
    replay.focus();
    log.unshift({ ...mixed[2]!, id: "new" });
    await gadget.change({ activityRevision: 1 });
    await settle();
    expect(prompts()).toHaveLength(3);
    expect(document.activeElement).toBe(replay);
    log.splice(1, 1);
    await gadget.change({ activityRevision: 2 });
    await settle();
    expect(document.activeElement).toBe($("#panel-activity"));
  });
});

describe("the activity log", () => {
  const log = Array.from({ length: 23 }, (_, i): ActivityEntry => ({ id: `e${i}`, at: Date.now(), outcome: "replied", sender: "Ana", addressed: true, inThread: false, prompt: `question ${i}`, reason: "Mentioned the bot", reply: "Sure" }));

  it("is read only once its tab is open, a page at a time", async () => {
    const gadget = await open(fakeGadget({}, log));
    expect(gadget.getActivityPage).not.toHaveBeenCalled();
    await click("Activity");
    expect(prompts()).toHaveLength(10);
    expect($("#panel-activity .segments").textContent).toContain("All 23");
    expect($(".pager").textContent).toContain("Page 1 of 3");
    expect(button("Prev").disabled).toBe(true);
    await click("Next");
    await click("Next");
    expect(prompts()).toEqual(["question 20", "question 21", "question 22"]);
    expect(button("Next").disabled).toBe(true);
  });

  it("keeps the keyboard on the pager at either end", async () => {
    await open(fakeGadget({}, log));
    await click("Activity");
    button("Next").focus();
    await click("Next");
    expect(document.activeElement).toBe(button("Next"));
    await click("Next");
    expect(document.activeElement).toBe(button("Prev"));
    await click("Prev");
    await click("Prev");
    expect(document.activeElement).toBe(button("Next"));
  });

  it("keeps the keyboard in the tab when the log is cleared elsewhere", async () => {
    const gadget = await open(fakeGadget({}, log));
    await click("Activity");
    button("Next").focus();
    await gadget.clearActivity();
    await settle();
    expect($(".pager").hidden).toBe(true);
    expect(document.activeElement).toBe($("#panel-activity"));
  });

  it("shows every read of a busy log, and takes one more for all that changed meanwhile", async () => {
    const gadget = await open(fakeGadget({}, log));
    const reads = [1, 2].map(() => Promise.withResolvers<ReturnType<typeof sliceActivityPage>>());
    for (const { promise } of reads) gadget.getActivityPage.mockReturnValueOnce(promise);
    await click("Activity");
    for (const activityRevision of [1, 2, 3]) await gadget.change({ activityRevision });
    expect(gadget.getActivityPage).toHaveBeenCalledTimes(1);

    reads[0]!.resolve(sliceActivityPage(log.slice(20)));
    await settle();
    expect(prompts()).toEqual(["question 20", "question 21", "question 22"]);
    expect(gadget.getActivityPage).toHaveBeenCalledTimes(2);
    reads[1]!.resolve(sliceActivityPage(log.slice(19)));
    await settle();
    expect(prompts()).toHaveLength(4);

    // What changed elsewhere is no reason to read it again.
    await gadget.change({ config: { ...defaultConfig(), heading: "Theirs" } });
    expect(gadget.getActivityPage).toHaveBeenCalledTimes(2);
  });

  it("goes to the page asked for, though a message arrives while another is read", async () => {
    const gadget = await open(fakeGadget({}, log));
    await click("Activity");
    const slow = Promise.withResolvers<ReturnType<typeof sliceActivityPage>>();
    gadget.getActivityPage.mockReturnValueOnce(slow.promise);
    await gadget.change({ activityRevision: 1 });
    button("Next").click();
    await gadget.change({ activityRevision: 2 });
    slow.resolve(sliceActivityPage(log, 1));
    await settle();
    expect(gadget.getActivityPage.mock.calls.map(([page]) => page)).toEqual([1, 1, 2]);
    expect($(".pager").textContent).toContain("Page 2 of 3");
  });

  it("goes to the page asked for, though the read it waited on fails", async () => {
    const gadget = await open(fakeGadget({}, log));
    await click("Activity");
    const failing = Promise.withResolvers<ReturnType<typeof sliceActivityPage>>();
    gadget.getActivityPage.mockReturnValueOnce(failing.promise);
    await gadget.change({ activityRevision: 1 });
    button("Next").click();
    failing.reject(new Error("offline"));
    await settle();
    expect($(".pager").textContent).toContain("Page 2 of 3");
    expect($("#panel-activity .problem").textContent).toBe("");
  });

  it("stays on the page it shows if another cannot be read, and says so", async () => {
    const gadget = await open(fakeGadget({}, log));
    await click("Activity");
    gadget.getActivityPage.mockRejectedValueOnce(new Error("offline"));
    await click("Next");
    expect($("#panel-activity .problem").textContent).toBe("Couldn't load the log: offline");
    await click("Next");
    expect($(".pager").textContent).toContain("Page 2 of 3");
    expect($("#panel-activity .problem").textContent).toBe("");
  });

  it("shows nothing of the last conversation once another is connected, not even what was still being read", async () => {
    const entries = [...log];
    const gadget = await open(fakeGadget(ACTIVE, entries));
    await click("Activity");
    await click("Clear log");
    const late = Promise.withResolvers<ReturnType<typeof sliceActivityPage>>();
    gadget.getActivityPage.mockReturnValueOnce(late.promise);
    await click("Next");
    entries.splice(0, Infinity, { ...log[0]!, id: "b", prompt: "asked in the second" });
    await gadget.change({ setup: { ...ACTIVE, space: { ...SPACE, id: "spaces/B" } }, activityRevision: 1 });
    expect(prompts()).toEqual([]);

    late.resolve(sliceActivityPage(log, 2));
    await settle();
    expect(prompts()).toEqual(["asked in the second"]);
    expect(gadget.getActivityPage).toHaveBeenLastCalledWith(1, undefined, "all");
    // The first click was for the other log.
    await click("Clear log");
    expect(gadget.clearActivity).not.toHaveBeenCalled();
  });

  it("stays while the conversation is being checked, and goes at once when it is disconnected", async () => {
    const gadget = await open(fakeGadget(ACTIVE, log));
    await click("Activity");
    await gadget.change({ setup: { ...ACTIVE, space: null } });
    expect(prompts()).toHaveLength(10);
    // Not only once the log has been read again.
    gadget.getActivityPage.mockReturnValueOnce(Promise.withResolvers<never>().promise);
    await gadget.change({ setup: { ...ACTIVE, chatConnected: false, space: null } });
    expect(prompts()).toEqual([]);
  });

  it("starts another conversation's from the first page, though the first try to read it fails", async () => {
    const gadget = await open(fakeGadget(ACTIVE, log));
    await click("Activity");
    await click("Next");
    gadget.getActivityPage.mockRejectedValueOnce(new Error("offline"));
    await gadget.change({ setup: { ...ACTIVE, space: { ...SPACE, id: "spaces/B" } }, activityRevision: 1 });
    await settle();
    expect($("#panel-activity .problem").textContent).toBe("Couldn't load the log: offline");
    await gadget.change({ config: defaultConfig() });
    await settle();
    expect($(".pager").textContent).toContain("Page 1 of 3");
    expect($("#panel-activity .problem").textContent).toBe("");
  });

  it("offers to clear only what has been read, and is on screen", async () => {
    const entries = [...log];
    const gadget = fakeGadget(ACTIVE, entries);
    const read = Promise.withResolvers<ReturnType<typeof sliceActivityPage>>();
    gadget.getActivityPage.mockReturnValueOnce(read.promise);
    await open(gadget);
    await click("Activity");
    expect(clearOffered()).toBe(false);
    read.resolve(sliceActivityPage(log));
    await settle();
    expect(clearOffered()).toBe(true);

    // The gadget may restart in another conversation: what is on screen may not be what would be cleared.
    await click("Clear log");
    const again = Promise.withResolvers<ReturnType<typeof sliceActivityPage>>();
    gadget.getActivityPage.mockReturnValueOnce(again.promise);
    gadget.drop();
    await settle();
    expect(clearOffered()).toBe(false);
    again.resolve(sliceActivityPage([]));
    await settle();
    expect(prompts()).toEqual([]);
    expect(clearOffered()).toBe(false);
  });

  it("is not offered for clearing while it is not known whose it is", async () => {
    await open(fakeGadget({ hookRegisteredAt: 1 }, log));
    await click("Activity");
    expect(prompts()).toHaveLength(10);
    expect(clearOffered()).toBe(false);
  });

  it.each<[string, Partial<SetupState>, string | null]>([
    ["the conversation on screen", ACTIVE, "spaces/A"],
    ["no conversation once disconnected", { chatConnected: false }, null],
  ])("is cleared by a second click only, for %s", async (_whose, setup, expectedSpaceId) => {
    const gadget = await open(fakeGadget(setup, log));
    await click("Activity");
    await click("Clear log");
    expect(gadget.clearActivity).not.toHaveBeenCalled();
    await click("Clear all events?");
    expect(gadget.clearActivity).toHaveBeenCalledExactlyOnceWith(expectedSpaceId);
    expect(prompts()).toEqual([]);
    expect($("#panel-activity .empty").hidden).toBe(false);
  });
});

describe("the count on the Activity tab", () => {
  it("is of what was logged since the user last looked", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    expect(activityTab()).toBe("Activity");
    await gadget.change({ activityRevision: 2, activityCount: 2 });
    expect(activityTab()).toBe("Activity 2");
    await gadget.change({ config: { ...defaultConfig(), heading: "Theirs" } });
    expect(activityTab()).toBe("Activity 2");
    await gadget.change({ activityRevision: 12, activityCount: 12 });
    expect(activityTab()).toBe("Activity 9+");

    $("#tab-activity").click();
    expect(activityTab()).toBe("Activity");
    await gadget.change({ activityRevision: 13, activityCount: 13 });
    expect(activityTab()).toBe("Activity");
    await click("Test");
    expect(activityTab()).toBe("Activity");
    await gadget.change({ activityRevision: 14, activityCount: 14 });
    expect(activityTab()).toBe("Activity 1");
  });

  it("starts over with the gadget, once it has found out whose log it is", async () => {
    const gadget = await open(fakeGadget(ACTIVE));
    await gadget.change({ activityRevision: 9, activityCount: 9 });
    expect(activityTab()).toBe("Activity 9");
    await gadget.change({ setup: { ...ACTIVE, space: null }, activityRevision: 0, activityCount: 0 });
    await gadget.change({ setup: ACTIVE, activityRevision: 1, activityCount: 9 });
    expect(activityTab()).toBe("Activity");
    await gadget.change({ activityRevision: 2, activityCount: 10 });
    expect(activityTab()).toBe("Activity 1");
  });

  it("starts at nothing however long the log is, and goes with the log when it is cleared", async () => {
    const gadget = fakeGadget(ACTIVE);
    await open(gadget);
    await gadget.change({ activityRevision: 40, activityCount: 40 });
    await open(gadget);
    expect(activityTab()).toBe("Activity");
    await gadget.change({ activityRevision: 41, activityCount: 41 });
    expect(activityTab()).toBe("Activity 1");
    // On another page.
    await gadget.clearActivity();
    expect(activityTab()).toBe("Activity");
    await gadget.change({ activityRevision: 43, activityCount: 1 });
    expect(activityTab()).toBe("Activity 1");
  });
});

describe("the page and the Workshop", () => {
  it("subscribes again when the connection breaks", async () => {
    const gadget = await open(fakeGadget());
    gadget.drop();
    await settle();
    expect(gadget.leases).toHaveLength(2);
    expect(gadget.leases.map((lease) => lease[Symbol.dispose].mock.calls.length)).toEqual([1, 0]);
  });

  it("ends its subscription and saves the last edits as it goes", async () => {
    const gadget = await open(fakeGadget());
    type(labelled("Card heading"), "Bye");
    window.dispatchEvent(new Event("pagehide"));
    await settle();
    expect(lastPatch(gadget)).toEqual({ heading: "Bye" });
    expect(gadget.leases[0]![Symbol.dispose]).toHaveBeenCalledTimes(1);
    gadget.drop();
    await settle();
    expect(gadget.leases).toHaveLength(1);
  });

  it("ends a subscription that is granted only after the page has gone", async () => {
    const gadget = fakeGadget();
    const lease = { [Symbol.dispose]: vi.fn() };
    const granted = Promise.withResolvers<typeof lease>();
    gadget.subscribe = () => granted.promise as never;
    void open(gadget);
    window.dispatchEvent(new Event("pagehide"));
    granted.resolve(lease);
    await settle();
    expect(lease[Symbol.dispose]).toHaveBeenCalledTimes(1);
  });

  it("says where the user is, and goes where it is sent, refusing what it does not know", async () => {
    const reports: Array<GadgetFocus | null> = [];
    let navigate!: (anchor: string) => boolean | Promise<boolean>;
    await open(fakeGadget(), {
      reportFocus: (focus) => void reports.push(focus),
      onNavigate: async (callback) => { navigate = callback; },
    });
    expect(await navigate("activity")).toBe(true);
    expect($("#panel-activity").hidden).toBe(false);
    expect(reports.at(-1)).toMatchObject({ anchor: "activity", label: "Activity" });
    expect(await navigate("constructor")).toBe(false);
    expect(shownTabs()).toEqual(["activity"]);

    await click("Studio");
    await vi.waitFor(() => expect(reports.at(-1)).toMatchObject({ anchor: "studio", context: TEMPLATES[0].instructions }));
  });

  it("keeps Refresh focusable while pending, ignores repeat clicks, and scrolls a failure into view", async () => {
    const gadget = fakeGadget();
    const pending = Promise.withResolvers<void>();
    gadget.refreshSpaceMetadata = vi.fn(() => pending.promise);
    await open(gadget);
    await click("Studio");
    const refresh = $<HTMLButtonElement>('#panel-studio button[aria-label="Refresh conversation details"]');
    const alert = $("#panel-studio .problem");
    const scrolled = vi.fn();
    alert.scrollIntoView = scrolled;
    refresh.focus();
    refresh.click();
    expect(refresh.disabled).toBe(false);
    expect(refresh.getAttribute("aria-disabled")).toBe("true");
    expect(refresh.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(refresh);
    refresh.click();
    expect(gadget.refreshSpaceMetadata).toHaveBeenCalledTimes(1);
    pending.reject(new Error("Refresh failed"));
    await vi.waitFor(() => expect(alert.textContent).toBe("Refresh failed"));
    expect(refresh.getAttribute("aria-disabled")).toBeNull();
    expect(refresh.getAttribute("aria-busy")).toBeNull();
    expect(scrolled).toHaveBeenCalledWith({ block: "nearest" });
    expect(document.activeElement).toBe(refresh);
  });
});
