// Automatic capture: after every few of a person's own messages, their turn asks their quick
// model for lasting facts in those messages and proposes them to the memory's gatekeeper.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding). The fakes are the
// gatekeeper's facet, the owner's account (which names the quick model), and the model
// provider's HTTP endpoint.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createFauxCore, fauxAssistantMessage, fauxText} from "@earendil-works/pi-ai";
import type {AiChatAuthorInfo, AiModelConfig} from "@gadgets/workshop-shared/api";
import type {
  ActionDescription, AgentMemoryEntry, AgentMemoryProposal, ApprovalQueue, Gatekeeper,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type {OverseerDurableObject} from "../src/overseer";
import type {GatekeeperRecord} from "../src/storage-schema/overseer-storage";
import {runAgent} from "../src/agent";
import {
  MEMORY_CAPTURE_EVERY_USER_MESSAGES, formatMemoryCapturePrompt, parseMemoryCapture,
} from "../src/agent-catalog";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];
const OWNER: AiChatAuthorInfo = {type: "user", id: "owner@example.com", name: "Owner"};
const GUEST: AiChatAuthorInfo = {type: "user", id: "guest@example.com", name: "Guest"};
const AGENT: AiChatAuthorInfo = {type: "agent", id: "faux-model", name: "Faux"};
const CHAT = 1;
const CONNECTION = 1;
const PROVIDER = "https://capture-model.test";
const QUICK: AiModelConfig = {
  provider: "anthropic", model: "quick-model", apiToken: "test-key", apiUrl: PROVIDER,
};
const TURN_MODEL = {
  profile: {type: "agent" as const, id: "turn-model", name: "Turn model"},
  config: {provider: "anthropic" as const, model: "turn-model", apiToken: "test-key", apiUrl: PROVIDER},
};
const DOG: AgentMemoryEntry = {key: "dog", text: "Their dog is called Rex.", updated: new Date(0)};
// As the Context gatekeeper describes a save: one a rule of its owner's may apply.
const SAVE: ActionDescription = {
  title: "Save to Memory", description: "Saves what the test proposed.", ownerPrivate: true,
  descriptionIsComplete: true, implementsRevert: false, autoApprovable: true,
  actionKind: {tag: "memory.save", label: "Save to Memory"},
};
const READ: ObservationDescription = {
  title: "Read Memory", description: "Reads what the test's memory holds.", ownerPrivate: true,
};
// What one capture request reports using.
const CAPTURE_INPUT_TOKENS = 7;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// Answers the provider's requests: the quick model's with `capture()`, as text or a failure, and
// any other model's with "Done.". Returns the prompts the quick model was sent.
function provider(capture: () => string | {status: number} | Promise<string>): string[] {
  let prompts: string[] = [];
  let passThrough = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    let url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== PROVIDER) return passThrough(input, init);
    let body = input instanceof Request ? await input.clone().text() : String(init?.body);
    let quick = body.includes(`"${QUICK.model}"`);
    let answer = quick ? await capture() : "Done.";
    if (quick) prompts.push(body);
    if (typeof answer !== "string") return new Response("unavailable", {status: answer.status});
    let events = [
      {type: "message_start", message: {id: "m", type: "message", role: "assistant",
        model: "m", content: [], stop_reason: null, stop_sequence: null,
        usage: {input_tokens: quick ? CAPTURE_INPUT_TOKENS : 1, output_tokens: 1}}},
      {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
      {type: "content_block_delta", index: 0, delta: {type: "text_delta", text: answer}},
      {type: "content_block_stop", index: 0},
      {type: "message_delta", delta: {stop_reason: "end_turn", stop_sequence: null},
        usage: {output_tokens: 1}},
      {type: "message_stop"},
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
        {headers: {"content-type": "text/event-stream"}});
  });
  return prompts;
}

// What the gatekeeper was asked to save and what it does with the queue (by default, as the
// Context gatekeeper does for new keys: one action for everything proposed), whether the memory
// is on, and whether the owner has a quick model.
type Account = {
  proposed: AgentMemoryProposal[][],
  propose: (queue: ApprovalQueue) => Promise<void>,
  on: boolean,
  quickModel: AiModelConfig | undefined,
};

// Runs `test` in a workspace only its owner can open, with a chat that has been given the
// owner's memory and whose running turn the owner's message started.
async function withCapture(test: (impl: Impl, account: Account) => Promise<void>): Promise<void> {
  await runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), async instance => {
    let impl = instance.impl;
    let account: Account = {
      proposed: [], propose: queue => queue.submitAction(1, SAVE), on: true, quickModel: QUICK,
    };
    let facet = {
      describe: async () => ({
        title: "Context", url: "https://example.com", snippet: "",
        suggestedBindingName: "CONTEXT", tsType: "Context",
      }),
      getAgentCatalog: async () =>
          ({entries: [], memoryRevision: account.on ? "rev-1" : undefined}),
      readAgentMemory: async () =>
          ({revision: "rev-1", entries: [DOG], instructions: "Save with remember()."}),
      proposeAgentMemory: async (queue: ApprovalQueue, proposals: AgentMemoryProposal[]) => {
        account.proposed.push(proposals);
        await account.propose(queue);
      },
    } satisfies Pick<Gatekeeper<never>, "describe" | "getAgentCatalog" | "readAgentMemory"> &
        {proposeAgentMemory: object};
    impl.getGatekeeperFacet = (async () => facet) as unknown as Impl["getGatekeeperFacet"];
    impl.ownerUserDo = (() => ({
      getChatContext: async () => ({profile: OWNER, quickModel: account.quickModel}),
    })) as unknown as Impl["ownerUserDo"];
    impl.storage.gatekeepers.put({
      id: CONNECTION, resourceTitle: "Context", class: {} as unknown as GatekeeperRecord["class"],
      creationSpec: {type: "ambient", vendorId: "context", accountId: 1},
    });
    impl.ownerProfileId = OWNER.id;
    // The owner's account is where the quick model comes from, and the owner starts every turn.
    impl.ownerId = impl.users.newUniqueId().toString();
    impl.storage.chatMeta.put({id: CHAT, title: "Chat", started: new Date(0), lastActive: new Date(0)});
    startTurn(impl, false);

    // The chat's first turn, which gives it the memory.
    say(impl, "I am vegetarian.");
    let faux = createFauxCore({models: [{id: "faux-model"}]});
    faux.setResponses([fauxAssistantMessage(fauxText("ASSISTANT-REPLY"))]);
    await runAgent(impl, {model: faux.getModel(), stream: faux.stream}, CHAT, AGENT,
        new AbortController().signal, OWNER, {provider: "cloudflare", model: "faux-model", apiToken: ""});
    await test(impl, account);
  });
}

const startTurn = (impl: Impl, callbackInitiated: boolean) => impl.storage.activeAgents.put({
  chatId: CHAT, initiatorUserId: String(impl.ownerId), modelId: AGENT.id, initiator: OWNER,
  callbackInitiated,
});
const say = (impl: Impl, message: string, author = OWNER) =>
    impl.addChatMessages(CHAT, author, [{type: "message", message}]);
const capture = (impl: Impl) =>
    impl.captureAgentMemory(CHAT, AGENT, OWNER, undefined, new AbortController().signal);
const actionRows = (impl: Impl) => [...impl.storage.chats.list()].flatMap(row =>
    row.type === "action" ? [impl.storage.actions.get(row.actionId)] : []);
const item = (key: string, quote: string) => ({key, text: `A fact about ${key}.`, quote});

describe("automatic capture", () => {
  it("reads the person's own messages, drops what no quote supports, and submits one action " +
     "into the chat", () => withCapture(async (impl, account) => {
    // A slash command's expansion and another person's message are not the owner's words.
    impl.addChatMessages(CHAT, OWNER, [
      {type: "message", message: "EXPANDED-COMMAND", generatedBySlashCommandSequence: 0}]);
    say(impl, "SOMEONE-ELSE", GUEST);
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let prompts = provider(() => JSON.stringify([
      item("diet", "I am vegetarian."), item("steak", "I love steak"), item("city", "I live in Lisbon."),
    ]));
    let counted = impl.getChatMetaOrThrow(CHAT).promptTokens ?? 0;

    await capture(impl);

    expect(prompts).toHaveLength(1);
    for (let own of ["I am vegetarian.", "I live in Lisbon.", "Plan a week of dinners.", DOG.text]) {
      expect(prompts[0]).toContain(own);
    }
    for (let other of ["EXPANDED-COMMAND", "SOMEONE-ELSE", "ASSISTANT-REPLY"]) {
      expect(prompts[0]).not.toContain(other);
    }
    expect(account.proposed).toEqual([[item("diet", "I am vegetarian."), item("city", "I live in Lisbon.")]]);
    // Submitted as an action no rule applies (see autoApprovalRule), so it waits for the owner.
    expect(actionRows(impl)).toMatchObject([
      {type: "action", state: "pending", caller: {from: "agent", chatId: CHAT},
       description: {ownerPrivate: true, autoApprovable: false}}]);
    // The request is counted with the turn's own.
    expect(impl.getChatMetaOrThrow(CHAT).promptTokens).toBe(counted + CAPTURE_INPUT_TOKENS);

    // Those messages are read: the next pass waits for as many new ones.
    await capture(impl);
    expect(prompts).toHaveLength(1);
  }));

  it("waits for enough of the person's messages", () => withCapture(async impl => {
    let prompts = provider(() => "[]");
    for (let count = 2; count < MEMORY_CAPTURE_EVERY_USER_MESSAGES; count++) say(impl, "More.");
    await capture(impl);
    expect(prompts).toHaveLength(0);

    say(impl, "Enough.");
    await capture(impl);
    expect(prompts).toHaveLength(1);
  }));

  it.each([
    ["a turn a callback started", (impl: Impl) => startTurn(impl, true)],
    ["a /compact turn", (impl: Impl) => impl.addChatMessages(CHAT, OWNER, [{
      type: "slashCommand", request: {id: {builtin: true, commandId: "compact"}, args: ""},
    }])],
    ["an owner with no quick model", (_impl: Impl, account: Account) => {
      account.quickModel = undefined;
    }],
  ])("does not run on %s, and reads the messages on a later turn", (_name, arrange) =>
      withCapture(async (impl, account) => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    arrange(impl, account);
    await capture(impl);
    expect(prompts).toHaveLength(0);
    expect(account.proposed).toEqual([]);

    // A turn the owner's next message starts, with a quick model.
    startTurn(impl, false);
    account.quickModel = QUICK;
    say(impl, "Go on.");
    await capture(impl);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("I live in Lisbon.");
  }));

  it("survives a failed request, logs none of the provider's answer, and reads the same " +
     "messages again next time", () => withCapture(async impl => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let fail = true;
    let prompts = provider(() => fail ? {status: 500} : "[]");
    let logged = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(capture(impl)).resolves.toBeUndefined();
    expect(actionRows(impl)).toEqual([]);
    // A provider can quote the request in its error, and the request holds the person's words.
    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain("unavailable");

    fail = false;
    let failed = prompts.length;
    await capture(impl);
    expect(prompts.length).toBe(failed + 1);
    expect(prompts.at(-1)).toContain("I live in Lisbon.");
  }));

  it("writes what the gatekeeper read for the pass into the chat, before the action",
      () => withCapture(async (impl, account) => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    // As the Context gatekeeper does for a key the memory already holds.
    account.propose = async queue => {
      await queue.authorizeObservation(READ);
      await queue.submitAction(1, SAVE);
    };

    await capture(impl);
    expect(actionRows(impl).map(record => record?.type)).toEqual(["observation", "action"]);
  }));

  // A message is answered with an action through `connection`.
  const answer = async (impl: Impl, connection: number, description: ActionDescription,
                        from: "agent" | "user" = "agent") => {
    impl.storage.gatekeepers.put({id: 2, class: {} as unknown as GatekeeperRecord["class"]});
    let actionId = await impl.submitAction(connection, 1, description, {from, chatId: CHAT});
    impl.addChatMessages(CHAT, AGENT, [{type: "action", actionId}]);
  };
  // A save that shows its approver `text`.
  const saving = (text: string): ActionDescription =>
      ({...SAVE, fields: [{label: "Text", kind: "text", value: text}]});

  it("reads the whole batch, and tells the quick model each change the chat asked the memory for",
      () => withCapture(async (impl, account) => {
    say(impl, "I live in Lisbon.");
    await answer(impl, CONNECTION, saving("AGENT-SAVED"));
    say(impl, "Plan a week of dinners.");
    // A save the person typed a command for is a change too. Another connection's action is
    // not, nor one of the memory's own connection that is not private to the owner.
    await answer(impl, CONNECTION, saving("PERSON-SAVED"), "user");
    await answer(impl, 2, saving("OTHER-CONNECTION"));
    await answer(impl, CONNECTION, {...saving("NOT-PRIVATE"), ownerPrivate: undefined});
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    account.propose = queue => queue.submitAction(1, saving("PASS-PROPOSED"));

    await capture(impl);
    for (let told of ["I am vegetarian.", "I live in Lisbon.", "AGENT-SAVED", "PERSON-SAVED"]) {
      expect(prompts[0]).toContain(told);
    }
    for (let other of ["OTHER-CONNECTION", "NOT-PRIVATE"]) expect(prompts[0]).not.toContain(other);

    // The next pass is told what this one proposed, and what still waits from before it.
    for (let message of ["One.", "Two.", "Three."]) say(impl, message);
    await capture(impl);
    for (let told of ["PASS-PROPOSED", "AGENT-SAVED"]) expect(prompts[1]).toContain(told);
  }));

  it("asks nothing while the gatekeeper cannot be reached, and reads the messages on a later turn",
      () => withCapture(async impl => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    let reach = impl.getGatekeeperFacet;
    impl.getGatekeeperFacet = (async () => {
      throw new Error("The gatekeeper is unreachable.");
    }) as unknown as Impl["getGatekeeperFacet"];
    await expect(capture(impl)).resolves.toBeUndefined();
    expect(prompts).toHaveLength(0);

    impl.getGatekeeperFacet = reach;
    await capture(impl);
    expect(prompts).toHaveLength(1);
    expect(actionRows(impl)).toHaveLength(1);
  }));

  it("does not ask again about messages whose proposal the gatekeeper refused",
      () => withCapture(async (impl, account) => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    account.propose = async () => { throw new Error("Memory is full."); };

    await expect(capture(impl)).resolves.toBeUndefined();
    await capture(impl);
    expect(prompts).toHaveLength(1);
    expect(actionRows(impl)).toEqual([]);
  }));

  it("leaves the messages for a later pass when the turn is stopped as it proposes",
      () => withCapture(async (impl, account) => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    account.propose = async () => {
      impl.storage.activeAgents.delete(CHAT);
      throw new Error("The turn was stopped.");
    };
    await capture(impl);

    startTurn(impl, false);
    await capture(impl);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("I live in Lisbon.");
  }));

  it("reads a message that the person sent before the last pass proposed",
      () => withCapture(async impl => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    // Sent as the turn ran, so it is in the chat before the pass's own action.
    say(impl, "And I have two cats.");
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    await capture(impl);
    expect(actionRows(impl)).toHaveLength(1);

    say(impl, "Five.");
    say(impl, "Six.");
    await capture(impl);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("And I have two cats.");
  }));

  it("asks nothing when Memory turns off mid-turn and skips those messages once turned back on",
      () => withCapture(async (impl, account) => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    account.on = false;
    await capture(impl);
    expect(prompts).toHaveLength(0);
    expect(actionRows(impl)).toEqual([]);

    // Turning Memory back on before the next turn must not replay the pre-reset batch.
    account.on = true;
    say(impl, "One new message.");
    await impl.prepareChatBindings(CHAT, [...impl.storage.chats.list()]);
    await capture(impl);
    expect(prompts).toHaveLength(0);
  }));

  it("skips sending the capture prompt if a gadget is shared while awaiting the catalog",
      () => withCapture(async impl => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    let prompts = provider(() => JSON.stringify([item("city", "I live in Lisbon.")]));
    let origFacet = impl.getGatekeeperFacet;
    impl.getGatekeeperFacet = (async (id: number) => {
      let facet = await origFacet(id);
      let sharing = await impl.getSharingManager();
      sharing.addCollaborator(
          {userId: String(impl.ownerId), profileId: OWNER.id, isOwner: true},
          {userId: "guest-1", profileId: "guest-profile"},
          {role: "use", gadgets: [impl.defaultGadgetId]});
      return facet;
    }) as Impl["getGatekeeperFacet"];
    await capture(impl);
    expect(prompts).toHaveLength(0);
    expect(actionRows(impl)).toEqual([]);
  }));
  it("does not read, once the memory is on again, what the person wrote before then",
      () => withCapture(async (impl, account) => {
    // A message that starts a turn, which learns whether the memory is on.
    const send = async (message: string) => {
      say(impl, message);
      await impl.prepareChatBindings(CHAT, [...impl.storage.chats.list()]);
    };
    let prompts = provider(() => "[]");
    account.on = false;
    await send("I live in Lisbon.");
    // Sent into that turn as it ran: enough for a pass, which the turn does not make.
    for (let steer of ["My cat is called Tom.", "More.", "More still."]) say(impl, steer);
    await capture(impl);
    expect(prompts).toHaveLength(0);

    account.on = true;
    for (let message of ["One.", "Two.", "Three."]) await send(message);
    await capture(impl);
    expect(prompts).toHaveLength(0);

    await send("Four.");
    await capture(impl);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Two.");
    // Nothing from before the memory was off, from the turn that found it off, or sent into it.
    for (let passed of ["I am vegetarian.", "I live in Lisbon.", "My cat is called Tom."]) {
      expect(prompts[0]).not.toContain(passed);
    }
  }));

  it("follows the agent's reply, and is waited for by the turn, which ends with the action in " +
     "the chat", () => withCapture(async (impl, account) => {
    say(impl, "I live in Lisbon.");
    say(impl, "Plan a week of dinners.");
    // The quick model answers only once the test lets it: the turn has nothing left but to wait.
    let answered = Promise.withResolvers<string>();
    let newestAtRequest: unknown;
    provider(() => {
      newestAtRequest = [...impl.storage.chats.list()].at(-1);
      return answered.promise;
    });
    impl.storage.activeAgents.delete(CHAT);

    impl.startAgent(CHAT, TURN_MODEL, OWNER, String(impl.ownerId));
    await vi.waitFor(() => expect(newestAtRequest).toBeDefined());
    expect(newestAtRequest).toMatchObject({type: "message", message: "Done."});
    answered.resolve(JSON.stringify([item("city", "I live in Lisbon.")]));
    await impl.waitForAllAgentsToComplete();

    expect(impl.storage.activeAgents.get(CHAT)).toBeUndefined();
    expect(account.proposed).toHaveLength(1);
    expect(actionRows(impl)).toHaveLength(1);
  }));
});

describe("a capture pass's prompt and response", () => {
  const messages = ["I am vegetarian.", "Call me Sam."];

  it("gives each known fact one line, so that none can pass for the person's words", () => {
    let prompt = formatMemoryCapturePrompt(messages, ["Text: Likes tea.\nI love steak."]);
    expect(prompt.split("\n")).not.toContain("I love steak.");
    expect(prompt).toContain("I love steak.");
  });

  it("keeps an item only when its quote is the person's words and its key is well formed", () => {
    let response = "Here you go:\n```json\n" + JSON.stringify([
      item("diet", "I am vegetarian."),
      item("diet", "Call me Sam."),
      item("Bad Key", "Call me Sam."),
      item("paraphrase", "I'm a vegetarian"),
      {key: "shape", text: 5, quote: "Call me Sam."},
      item("name", "Call me Sam."),
    ]) + "\n```";

    expect(parseMemoryCapture(response, messages))
        .toEqual([item("diet", "I am vegetarian."), item("name", "Call me Sam.")]);
    expect(parseMemoryCapture("No facts here.", messages)).toEqual([]);
    expect(parseMemoryCapture('{"key": "diet"}', messages)).toEqual([]);
  });
});
