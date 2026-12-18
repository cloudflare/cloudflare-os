import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer";
import type { UserDurableObject } from "../src/user";
import {
  boundWaitForAgentsOutput, deriveSpawnedAgentOutcome, formatFromAgentMessage,
  hasUnobservedTaskTransition, summarizeQueuedText, validateGrantBindingName,
  type ResolvedGrantDescriptor,
} from "../src/chat-delegation";
import { chatKeyPrefix, chatListingParentKey } from "../src/storage-schema/overseer-storage";
import { openFakeOverseer } from "./fixtures";
function initWorkspace(instance: OverseerDurableObject) {
  const impl = (instance as unknown as { impl: OverseerDurableObject["impl"] }).impl;
  const ownerId = impl.users.idFromName(USER.id).toString();
  impl.ownerId = ownerId;
  impl.storage.ownerId.put(ownerId);
  return { impl, ownerId };
}

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const USER: AiChatAuthorInfo = { type: "user", id: "user-1", name: "User One" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "test-model", name: "Test Model" };

describe("chat-delegation pure helpers", () => {
  it("validates grant binding names and rejects reserved names", () => {
    expect(() => validateGrantBindingName("CONTEXT")).not.toThrow();
    expect(() => validateGrantBindingName("vault_code_1")).not.toThrow();
    expect(() => validateGrantBindingName("GIT")).toThrow(/reserved/i);
    expect(() => validateGrantBindingName("AGENTS")).toThrow(/reserved/i);
    expect(() => validateGrantBindingName("constructor")).toThrow(/collides with a built-in/i);
    expect(() => validateGrantBindingName("prototype")).toThrow(/collides with a built-in/i);
    expect(() => validateGrantBindingName("1bad")).toThrow(/Invalid binding name/i);
    expect(() => validateGrantBindingName("bad-name")).toThrow(/Invalid binding name/i);
  });

  it("bounds waitForAgents output to MAX_TOOL_RESULT_CHARS preserving head and tail of long replies", () => {
    const huge = `HEAD-MARKER-BATCH-0819 ${"x".repeat(25_000)} TAIL-MARKER-NET-4190.50`;
    const { output: bounded, includedTokens } = boundWaitForAgentsOutput({
      reason: "settled",
      agents: [
        { token: "t1", chatId: 10, title: "Billing", outcome: { status: "idle", lastReply: huge } },
        { token: "t2", chatId: 11, title: "Ledger", outcome: { status: "idle", lastReply: huge } },
      ],
    }, 8192);
    expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(8192);
    expect(includedTokens).toEqual(new Set(["t1", "t2"]));
    const billingReply = bounded.agents[0]!.outcome.status === "idle"
        ? bounded.agents[0]!.outcome.lastReply ?? "" : "";
    expect(billingReply).toContain("HEAD-MARKER-BATCH-0819");
    expect(billingReply).toContain("TAIL-MARKER-NET-4190.50");
    expect(billingReply).toContain("truncated");

    // Many lanes with huge replies exceeding even minimal metadata budget must omit replies
    // cleanly, stay strictly inside maxChars, and prioritize waking lanes first so they advance.
    const many = Array.from({ length: 400 }, (_, i) => ({
      token: `tok-${i}`, chatId: 100 + i, title: `Lane #${i}`,
      outcome: { status: "idle" as const, lastReply: `reply-${i}-${"R".repeat(2000)}` },
    }));
    const strict = boundWaitForAgentsOutput(
        { reason: "settled", agents: many }, 4096, new Set(["tok-399"]));
    expect(JSON.stringify(strict.output).length).toBeLessThanOrEqual(4096);
    expect(strict.output.agents.length).toBeGreaterThan(0);
    expect(strict.output.agents.length).toBeLessThan(400);
    expect(strict.output.agents[0]!.token).toBe("tok-399");
    expect(strict.includedTokens.has("tok-399")).toBe(true);
    expect(strict.includedTokens.size).toBe(strict.output.agents.length);
  });


  it("formats peer messages consistently and truncates admin summaries", () => {
    expect(formatFromAgentMessage("Gateway", "corr-9b4e")).toBe("[Message from Gateway]:\ncorr-9b4e");
    expect(summarizeQueuedText("short")).toBe("short");
    const long = "x".repeat(120);
    expect(summarizeQueuedText(long)).toBe(`${"x".repeat(97)}...`);
  });

  it("tracks outcome transitions across awaiting_decision -> idle without dropping tasks", () => {
    const task = {
      chatId: 2,
      token: "tok-2",
      title: "Worker",
      taskStartSeq: 1,
      delegationId: "del-1",
    };
    expect(hasUnobservedTaskTransition(task, { outcome: { status: "running" }, sequence: 2 })).toBe(false);
    expect(hasUnobservedTaskTransition(
        task, { outcome: { status: "awaiting_decision", kind: "webFetch" }, sequence: 2 })).toBe(true);

    const observedPaused = {
      ...task,
      lastObserved: { sequence: 2, disposition: "awaiting_decision" as const },
    };
    expect(hasUnobservedTaskTransition(
        observedPaused, { outcome: { status: "awaiting_decision", kind: "webFetch" }, sequence: 2 })).toBe(false);
    expect(hasUnobservedTaskTransition(
        observedPaused, { outcome: { status: "decision_denied" }, sequence: 2 })).toBe(true);
    expect(hasUnobservedTaskTransition(
        observedPaused, { outcome: { status: "idle", lastReply: "Done" }, sequence: 4 })).toBe(true);
  });
});

describe("chat-delegation Overseer storage and lifecycle invariants", () => {
  it("atomically commits staged spawns, peerSenders, read-only snapshots, and filters listChats", async () => {
    const id = env.TEST_OVERSEER.newUniqueId();
    const stub = env.TEST_OVERSEER.get(id);

    await runInDurableObject(stub, async (instance) => {
      const { impl } = initWorkspace(instance);
      const parentChatId = impl.nextChatId();
      const now = new Date("2026-12-15T10:00:00Z");
      impl.storage.chatMeta.put({
        id: parentChatId,
        title: "Parent Investigation",
        started: now,
        lastActive: now,
        mode: "review",
        activeAgent: AGENT,
      });
      impl.storage.activeAgents.put({
        chatId: parentChatId,
        initiatorUserId: impl.users.idFromName(USER.id).toString(),
        modelId: AGENT.id,
        initiator: USER,
        callbackInitiated: false,
      });

      const gadgetId = impl.allocateWorkpieceId();
      const snapCommit = await impl.gitCache.writeFilesAsCommit(
          new Map([["auth.js", "export const ok = true;\n"]]),
          { parents: [], message: "seed", timestamp: now, author: { name: "Test", email: "t@test" } });
      impl.storage.gadgets.put({
        type: "gadget",
        id: gadgetId,
        title: "Vault API",
        created: now,
        commitId: snapCommit,
        bindings: {},
      });

      const liveGrants = new Map([
        ["tok-snap", {
          kind: "codeSnapshot" as const,
          gadgetId,
          gadgetTitle: "Vault API",
          commitId: snapCommit,
        }],
      ]);

      // Reject self-sender wiring and duplicate provisionalIds before staging.
      expect(() => impl.resolveDelegationBatchFromExecution(parentChatId, liveGrants, true, {
        spawns: [{
          provisionalId: 1,
          title: "Self",
          prompt: "Loop",
          grants: { ME: { kind: "provisionalSender", provisionalId: 1 } },
        }],
        sends: [],
      })).toThrow(/cannot pass its own peer sender/i);

      expect(() => impl.resolveDelegationBatchFromExecution(parentChatId, liveGrants, true, {
        spawns: [
          { provisionalId: 1, title: "A", prompt: "Work A", grants: {} },
          { provisionalId: 1, title: "B", prompt: "Work B", grants: {} },
        ],
        sends: [],
      })).toThrow(/Duplicate provisionalId/i);

      // Stage two mutually wired peers + read-only code snapshot.
      const { batch, summary } = impl.resolveDelegationBatchFromExecution(parentChatId, liveGrants, true, {
        spawns: [
          {
            provisionalId: 1,
            title: "Gateway",
            prompt: "Inspect gateway",
            grants: {
              VAULT_CODE: { kind: "grantToken", token: "tok-snap" },
              billing: { kind: "provisionalSender", provisionalId: 2 },
            },
          },
          {
            provisionalId: 2,
            title: "Billing",
            prompt: "Inspect billing",
            grants: {
              gateway: { kind: "provisionalSender", provisionalId: 1 },
            },
          },
        ],
        sends: [],
      });
      impl.mergeStagedDelegationBatch(parentChatId, batch);
      expect(summary).toContain("Queued 2 spawned agent(s)");
      expect(impl.hasUncommittedDelegationBatch(parentChatId)).toBe(true);

      // Prevent #resumeAgent from trying real network fetches in this unit test by spying out
      // runAgent via cancelling right after storage verification.
      const parentBeforeChildren = [...impl.storage.chatMeta.byListing.get(chatListingParentKey(parentChatId))];
      expect(parentBeforeChildren).toHaveLength(0);

      await impl.commitAgentStep(parentChatId, AGENT, [{ type: "message", message: "Spawning" }], {
        changes: [],
        createdGadgets: [],
        createdWorktrees: [],
        addedBindings: [],
        worktreeCommits: [],
        blueprintMerges: [],
      });

      expect(impl.hasUncommittedDelegationBatch(parentChatId)).toBe(false);

      const children = [...impl.storage.chatMeta.byListing.get(chatListingParentKey(parentChatId))];
      expect(children).toHaveLength(2);
      const gwMeta = children.find(c => c.title === "Gateway")!;
      const bilMeta = children.find(c => c.title === "Billing")!;
      expect(gwMeta.parentChatId).toBe(parentChatId);
      expect(gwMeta.mode).toBe("review");
      expect(gwMeta.notificationsRequireParticipation).toBe(true);
      expect(gwMeta.chatToken).toBeTruthy();

      // Top-level "chats" and "runs" indexes must exclude chat-spawned children.
      expect([...impl.storage.chatMeta.byListing.get("chats")].map(c => c.id)).toEqual([parentChatId]);
      expect([...impl.storage.chatMeta.byListing.get("runs")]).toHaveLength(0);

      // Verify peerSenders and read-only snapshot worktree provenance.
      const gwCtx = impl.getChatAgentContext(gwMeta.id);
      const bilCtx = impl.getChatAgentContext(bilMeta.id);
      expect(gwCtx.peerSenders?.billing?.targetChatId).toBe(bilMeta.id);
      expect(bilCtx.peerSenders?.gateway?.targetChatId).toBe(gwMeta.id);
      const snapWorktreeId = gwCtx.bindings?.VAULT_CODE;
      expect(snapWorktreeId).toBeDefined();
      expect(impl.isReadOnlyWorktree(snapWorktreeId!)).toBe(true);
      const snapRecord = impl.storage.gadgets.get(snapWorktreeId!);
      expect(snapRecord?.type === "worktree" && snapRecord.snapshotOfGadgetId).toBe(gadgetId);
      expect(snapRecord?.type === "worktree" && snapRecord.snapshotBindingName).toBe("VAULT_CODE");

      // Delegated activeAgents record preserves the real human execution principal for reauth.
      expect(impl.storage.activeAgents.get(gwMeta.id)?.initiator.type).toBe("user");

      // Delegated workers cannot edit Gadgets.
      expect(() => impl.assertChatMayChangeGadget(gwMeta.id)).toThrow(/cannot|can't/i);

      // Parent tracked tasks persisted.
      const parentCtx = impl.getChatAgentContext(parentChatId);
      expect(parentCtx.pendingSpawnedTasks).toHaveLength(2);

      // Stopping parent cascades to children, closes them to late peer wakes, and clears activeAgent.
      impl.cancelAgent(parentChatId);
      await impl.waitForAgentIdle(gwMeta.id);
      await impl.waitForAgentIdle(bilMeta.id);
      expect(impl.storage.chatMeta.get(gwMeta.id)?.activeAgent).toBeUndefined();
      expect(impl.storage.chatMeta.get(bilMeta.id)?.activeAgent).toBeUndefined();
      expect(impl.getChatAgentContext(gwMeta.id).delegationClosed).toBe(true);
      expect(() => impl.deliverAgentTextMessage(gwMeta.id, "late peer msg", {
        senderKind: "agent",
        senderChatId: bilMeta.id,
        senderLabel: "Billing",
        initiatorUserId: impl.users.idFromName(USER.id).toString(),
        initiatorModelId: AGENT.id,
      })).toThrow(/stopped/i);
    });
  });

  it("drains kind:text via takeSteers with steered:true + fromAgent while keeping human queuedSteers intact, and freezes outcome on human handoff", async () => {
    const id = env.TEST_OVERSEER.newUniqueId();
    const stub = env.TEST_OVERSEER.get(id);

    await runInDurableObject(stub, async (instance) => {
      const { impl } = initWorkspace(instance);
      const chatId = 2;
      const now = new Date("2026-12-15T10:00:00Z");
      const userDoId = impl.users.idFromName(USER.id).toString();
      impl.storage.chatMeta.put({
        id: chatId,
        title: "Billing",
        started: now,
        lastActive: now,
        mode: "review",
        parentChatId: 1,
        activeAgent: AGENT,
        queuedSteers: [{ text: "Human steer", author: USER }],
      });
      impl.storage.chatContext.put({
        chatId,
        delegation: {
          parentChatId: 1,
          delegationId: "del-1",
          initiatorUserId: userDoId,
          initiatorProfileId: USER.id,
          initiatorModelId: AGENT.id,
        },
        lastAutomatedTaskSeq: 1,
      });
      impl.storage.chats.put({
        chatId,
        sequence: 1,
        timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" },
        type: "message",
        message: "Inspect billing",
      });

      impl.deliverAgentTextMessage(chatId, "corr-9b4e stripped X-Billing-Shard", {
        senderKind: "agent",
        senderChatId: 9,
        senderLabel: "Gateway",
        delegationId: "del-1",
        initiatorUserId: userDoId,
        initiatorModelId: AGENT.id,
      });

      // Queued text must NOT enter human queuedSteers.
      expect(impl.storage.chatMeta.get(chatId)?.queuedSteers).toHaveLength(1);
      expect(impl.hasPendingAgentCalls(chatId)).toBe(true);
      // While active, it is NOT runnable as an idle wake.
      expect(impl.hasRunnablePendingAgentCalls(chatId)).toBe(false);

      // Step-boundary takeSteers logs human steer AND drains kind:text with steered:true + fromAgent.
      const steers = impl.takeSteers(chatId, () => true);
      expect(steers).toHaveLength(2);
      expect(steers[0]).toMatchObject({ text: "Human steer" });
      expect(steers[1]).toMatchObject({
        text: "corr-9b4e stripped X-Billing-Shard",
        fromAgent: { chatId: 9, label: "Gateway" },
      });
      expect(impl.hasPendingAgentCalls(chatId)).toBe(false);

      const msgs = [...impl.storage.chats.list({ prefix: chatKeyPrefix(chatId) })];
      const peerMsg = msgs.find(m => m.type === "message" && m.fromAgent !== undefined);
      expect(peerMsg?.type === "message" && peerMsg.steered).toBe(true);
      expect(peerMsg?.type === "message" && peerMsg.fromAgent).toEqual({
        chatId: 9, label: "Gateway", sentAt: expect.any(Date),
      });

      // Use a fresh spawned chat (without the human steer tested above) to verify automated outcome
      // and permanent freeze on first human takeover.
      const handoffChatId = impl.nextChatId();
      const handoffTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: handoffChatId, title: "Handoff Worker", started: handoffTs, lastActive: handoffTs,
        spawnerId: 1, spawnerName: "Spawner", mode: "review",
      });
      const handoffStartSeq = impl.nextChatSequence(handoffChatId);
      impl.storage.chatContext.put({
        chatId: handoffChatId,
        bindings: {},
        spawnerConfig: { modelId: AGENT.id, env: {}, creatorUserId: "owner-user-do" },
        lastAutomatedTaskSeq: handoffStartSeq,
      });
      impl.storage.chats.put({
        chatId: handoffChatId,
        sequence: handoffStartSeq,
        timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Spawner" },
        type: "message",
        message: "Compute net refund",
      });
      impl.storage.chats.put({
        chatId: handoffChatId,
        sequence: impl.nextChatSequence(handoffChatId),
        timestamp: impl.getChatTimestamp(),
        author: AGENT,
        type: "message",
        message: "Automated task answer: $4,190.50",
      });

      const preHandoff = deriveSpawnedAgentOutcome(impl.storage, handoffChatId, undefined);
      expect(preHandoff.outcome).toEqual({ status: "idle", lastReply: "Automated task answer: $4,190.50" });

      // Verify an earlier error followed by a retry and newer successful reply reports "idle", not "failed".
      const retryChatId = impl.nextChatId();
      const retryTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({ id: retryChatId, title: "Retried", started: retryTs, lastActive: retryTs, mode: "review" });
      impl.storage.chats.put({
        chatId: retryChatId, sequence: impl.nextChatSequence(retryChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "error", message: "Transient 503",
      });
      impl.storage.chats.put({
        chatId: retryChatId, sequence: impl.nextChatSequence(retryChatId), timestamp: impl.getChatTimestamp(),
        author: USER, type: "agentNudge",
      });
      impl.storage.chats.put({
        chatId: retryChatId, sequence: impl.nextChatSequence(retryChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Recovered answer",
      });
      expect(deriveSpawnedAgentOutcome(impl.storage, retryChatId, undefined).outcome)
          .toEqual({ status: "idle", lastReply: "Recovered answer" });

      // Freeze outcome permanently on human takeover before recording a human prompt and secret reply.
      impl.freezeOutcomeForHumanTakeover(handoffChatId);
      impl.storage.chats.put({
        chatId: handoffChatId,
        sequence: impl.nextChatSequence(handoffChatId),
        timestamp: impl.getChatTimestamp(),
        author: USER,
        type: "message",
        message: "Private human follow-up",
      });
      impl.storage.chats.put({
        chatId: handoffChatId,
        sequence: impl.nextChatSequence(handoffChatId),
        timestamp: impl.getChatTimestamp(),
        author: AGENT,
        type: "message",
        message: "Private human reply MUST NOT LEAK",
      });

      const postHandoff = deriveSpawnedAgentOutcome(impl.storage, handoffChatId, undefined);
      expect(postHandoff.outcome).toEqual({ status: "idle", lastReply: "Automated task answer: $4,190.50" });

      // Pre-upgrade spawned chat (no humanTakeoverOutcome or lastAutomatedTaskSeq stored) that
      // already has a human prompt and later secret reply must still return only the pre-human reply.
      const legacyChatId = impl.nextChatId();
      const legacyTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: legacyChatId, title: "Legacy Spawner Run", started: legacyTs, lastActive: legacyTs,
        spawnerId: 1, spawnerName: "Legacy", mode: "review",
      });
      impl.storage.chatContext.put({
        chatId: legacyChatId,
        bindings: {},
        spawnerConfig: { modelId: AGENT.id, env: {}, creatorUserId: "owner-user-do" },
      });
      impl.storage.chats.put({
        chatId: legacyChatId, sequence: impl.nextChatSequence(legacyChatId), timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Legacy" }, type: "message", message: "Automated prompt",
      });
      impl.storage.chats.put({
        chatId: legacyChatId, sequence: impl.nextChatSequence(legacyChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Pre-upgrade automated answer",
      });
      impl.storage.chats.put({
        chatId: legacyChatId, sequence: impl.nextChatSequence(legacyChatId), timestamp: impl.getChatTimestamp(),
        author: USER, type: "message", message: "Pre-upgrade human follow-up",
      });
      impl.storage.chats.put({
        chatId: legacyChatId, sequence: impl.nextChatSequence(legacyChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "PRE_UPGRADE_SECRET_REPLY",
      });
      expect(impl.getSpawnedAgentOutcome(legacyChatId).outcome)
          .toEqual({ status: "idle", lastReply: "Pre-upgrade automated answer" });

      // Legacy takeover after a SECOND automated task started without answering must NOT return
      // Task A's older reply as Task B's outcome.
      const legacyTwoTaskId = impl.nextChatId();
      const legacyTwoTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: legacyTwoTaskId, title: "Legacy Two Tasks", started: legacyTwoTs, lastActive: legacyTwoTs,
        spawnerId: 1, spawnerName: "Legacy", mode: "review",
      });
      impl.storage.chatContext.put({
        chatId: legacyTwoTaskId,
        bindings: {},
        spawnerConfig: { modelId: AGENT.id, env: {}, creatorUserId: "owner-user-do" },
      });
      impl.storage.chats.put({
        chatId: legacyTwoTaskId, sequence: impl.nextChatSequence(legacyTwoTaskId), timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Legacy" }, type: "message", message: "Task A",
      });
      impl.storage.chats.put({
        chatId: legacyTwoTaskId, sequence: impl.nextChatSequence(legacyTwoTaskId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Task A answer",
      });
      impl.storage.chats.put({
        chatId: legacyTwoTaskId, sequence: impl.nextChatSequence(legacyTwoTaskId), timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Legacy" }, type: "agentCallback",
        methodName: "handleItem", bindingName: "handleItem_ARGS", argsSummary: "{ id: 2 }",
      });
      impl.storage.chats.put({
        chatId: legacyTwoTaskId, sequence: impl.nextChatSequence(legacyTwoTaskId), timestamp: impl.getChatTimestamp(),
        author: USER, type: "message", message: "Human interrupts Task B",
      });
      impl.storage.chats.put({
        chatId: legacyTwoTaskId, sequence: impl.nextChatSequence(legacyTwoTaskId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Human secret answer",
      });
      expect(impl.getSpawnedAgentOutcome(legacyTwoTaskId).outcome).toEqual({ status: "stopped" });

      // Post-upgrade callback arriving on a legacy spawner chat that already had a pre-upgrade
      // human follow-up must freeze humanTakeoverOutcome BEFORE setting lastAutomatedTaskSeq so
      // later human-influenced replies never leak through getOutcome().
      impl.storage.pendingAgentCalls.put({
        chatId: legacyChatId,
        callId: impl.storage.nextAgentCallId.get(),
        methodName: "onPostUpgrade",
        args: [],
        argsSummary: "()",
        initiatorUserId: impl.ownerId!,
        initiatorModelId: null,
      });
      impl.storage.nextAgentCallId.put(impl.storage.nextAgentCallId.get() + 1);
      await impl.drainPendingAgentCalls(legacyChatId);
      const afterDrainCtx = impl.getChatAgentContext(legacyChatId);
      expect(afterDrainCtx.lastAutomatedTaskSeq).toBeDefined();
      expect(afterDrainCtx.humanTakeoverOutcome?.outcome)
          .toEqual({ status: "idle", lastReply: "Pre-upgrade automated answer" });
      impl.storage.chats.put({
        chatId: legacyChatId, sequence: impl.nextChatSequence(legacyChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "POST_UPGRADE_REPLY_WITH_HUMAN_CONTEXT",
      });
      expect(impl.getSpawnedAgentOutcome(legacyChatId).outcome)
          .toEqual({ status: "idle", lastReply: "Pre-upgrade automated answer" });

      // Delegated workers preserve earlier findings across approval-resumption agentNudges.
      const approvalChatId = impl.nextChatId();
      const approvalTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: approvalChatId, title: "Approval Lane", started: approvalTs, lastActive: approvalTs,
        parentChatId: 1, mode: "review",
      });
      const approvalStart = impl.nextChatSequence(approvalChatId);
      impl.storage.chatContext.put({
        chatId: approvalChatId,
        bindings: {},
        alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: 1,
          delegationId: "del-approval",
          initiatorUserId: impl.ownerId!,
          initiatorProfileId: USER.id,
          initiatorModelId: "test-model",
          depth: 1,
        },
        lastAutomatedTaskSeq: approvalStart,
      });
      impl.storage.chats.put({
        chatId: approvalChatId, sequence: approvalStart, timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" },
        type: "message", message: "Inspect billing",
      });
      impl.storage.chats.put({
        chatId: approvalChatId, sequence: impl.nextChatSequence(approvalChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Batch BATCH-2026-Q4-0819 gross $4,820.50.",
      });
      impl.storage.chats.put({
        chatId: approvalChatId, sequence: impl.nextChatSequence(approvalChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "agentNudge",
      });
      impl.storage.chats.put({
        chatId: approvalChatId, sequence: impl.nextChatSequence(approvalChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "After approval: revised net $4,190.50.",
      });
      expect(impl.getSpawnedAgentOutcome(approvalChatId).outcome).toEqual({
        status: "idle",
        lastReply: "Batch BATCH-2026-Q4-0819 gross $4,820.50.\n\nAfter approval: revised net $4,190.50.",
      });

      // Pre-upgrade human Retry (`agentNudge` authored by user) must also freeze getOutcome()
      // even after a subsequent post-upgrade automated callback advances lastAutomatedTaskSeq.
      const legacyRetryId = impl.nextChatId();
      const legacyRetryTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: legacyRetryId, title: "Legacy Retry Run", started: legacyRetryTs, lastActive: legacyRetryTs,
        spawnerId: 1, spawnerName: "Triage", mode: "review",
      });
      impl.storage.chatContext.put({
        chatId: legacyRetryId,
        spawnerConfig: {
          spawnerId: 1, spawnerName: "Triage", modelId: null, creatorUserId: impl.ownerId!,
        },
        bindings: {},
        alwaysAvailableCapsuleIds: [],
      });
      impl.storage.chats.put({
        chatId: legacyRetryId, sequence: impl.nextChatSequence(legacyRetryId), timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Triage" }, type: "message", message: "Automated prompt",
      });
      impl.storage.chats.put({
        chatId: legacyRetryId, sequence: impl.nextChatSequence(legacyRetryId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Pre-retry automated reply",
      });
      impl.storage.chats.put({
        chatId: legacyRetryId, sequence: impl.nextChatSequence(legacyRetryId), timestamp: impl.getChatTimestamp(),
        author: USER, type: "agentNudge",
      });
      impl.storage.chats.put({
        chatId: legacyRetryId, sequence: impl.nextChatSequence(legacyRetryId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "HUMAN_RETRIED_REPLY_DO_NOT_LEAK",
      });
      expect(impl.getSpawnedAgentOutcome(legacyRetryId).outcome)
          .toEqual({ status: "idle", lastReply: "Pre-retry automated reply" });
      impl.storage.pendingAgentCalls.put({
        chatId: legacyRetryId,
        callId: impl.storage.nextAgentCallId.get(),
        methodName: "onAfterRetry",
        args: [],
        argsSummary: "()",
        initiatorUserId: impl.ownerId!,
        initiatorModelId: null,
      });
      impl.storage.nextAgentCallId.put(impl.storage.nextAgentCallId.get() + 1);
      await impl.drainPendingAgentCalls(legacyRetryId);
      expect(impl.getSpawnedAgentOutcome(legacyRetryId).outcome)
          .toEqual({ status: "idle", lastReply: "Pre-retry automated reply" });

      // Cancelling an already-settled delegated worker must NOT overwrite its completed outcome
      // with "stopped".
      const settledChildId = impl.nextChatId();
      const settledTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: settledChildId, title: "Already Done Lane", started: settledTs, lastActive: settledTs,
        parentChatId: 1, mode: "review",
      });
      const settledStart = impl.nextChatSequence(settledChildId);
      impl.storage.chatContext.put({
        chatId: settledChildId,
        bindings: {},
        alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: 1, delegationId: "del-settled",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
        lastAutomatedTaskSeq: settledStart,
      });
      impl.storage.chats.put({
        chatId: settledChildId, sequence: settledStart, timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" }, type: "message", message: "Do work",
      });
      impl.storage.chats.put({
        chatId: settledChildId, sequence: impl.nextChatSequence(settledChildId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Finished before parent Stop.",
      });
      impl.cancelAgent(settledChildId);
      expect(impl.getSpawnedAgentOutcome(settledChildId).outcome)
          .toEqual({ status: "idle", lastReply: "Finished before parent Stop." });

      // Idle peer wake on a delegated worker keeps original lastAutomatedTaskSeq fixed so a later
      // human takeover freezes BOTH turn-1 and turn-2 replies.
      const wakeTakeoverId = impl.nextChatId();
      const wakeTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: wakeTakeoverId, title: "Wake Freeze Lane", started: wakeTs, lastActive: wakeTs,
        parentChatId: 1, mode: "review",
      });
      const wakeStart = impl.nextChatSequence(wakeTakeoverId);
      impl.storage.chatContext.put({
        chatId: wakeTakeoverId,
        bindings: {},
        alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: 1, delegationId: "del-wake",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: null, depth: 1,
        },
        lastAutomatedTaskSeq: wakeStart,
      });
      impl.storage.chats.put({
        chatId: wakeTakeoverId, sequence: wakeStart, timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" }, type: "message", message: "Start",
      });
      impl.storage.chats.put({
        chatId: wakeTakeoverId, sequence: impl.nextChatSequence(wakeTakeoverId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Turn 1 batch BATCH-2026-Q4-0819.",
      });
      impl.storage.pendingAgentCalls.put({
        chatId: wakeTakeoverId,
        callId: impl.storage.nextAgentCallId.get(),
        kind: "text",
        text: "CRN-3302 ($630.00)",
        argsSummary: "CRN-3302 ($630.00)",
        senderKind: "agent",
        senderChatId: 99,
        senderLabel: "Ledger",
        initiatorUserId: impl.ownerId!,
        initiatorModelId: null,
      });
      impl.storage.nextAgentCallId.put(impl.storage.nextAgentCallId.get() + 1);
      await impl.drainPendingAgentCalls(wakeTakeoverId);
      expect(impl.getChatAgentContext(wakeTakeoverId).lastAutomatedTaskSeq).toBe(wakeStart);
      impl.storage.chats.put({
        chatId: wakeTakeoverId, sequence: impl.nextChatSequence(wakeTakeoverId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Turn 2 revised net $4,190.50.",
      });
      // Simulate human takeover while the delegated worker is actively running a third turn:
      // must still preserve BOTH Turn 1 and Turn 2 automated replies in the frozen "stopped" snapshot.
      const activeMeta = impl.storage.chatMeta.get(wakeTakeoverId)!;
      impl.storage.chatMeta.put({ ...activeMeta, activeAgent: AGENT });
      impl.freezeOutcomeForHumanTakeover(wakeTakeoverId);
      expect(impl.getSpawnedAgentOutcome(wakeTakeoverId).outcome).toEqual({
        status: "stopped",
        lastReply: "Turn 1 batch BATCH-2026-Q4-0819.\n\nTurn 2 revised net $4,190.50.",
      });

      // Unpinned snapshotGadgetForCodeMode must honor the turn's observeHead() commit rather than
      // a newer mainline commit merged mid-turn.
      const snapChatId = impl.nextChatId();
      const snapTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: snapChatId, title: "Snapshot Parent", started: snapTs, lastActive: snapTs, mode: "review",
      });
      const rootCommit = await impl.gitCache.writeFilesAsCommit(
          new Map([["server.js", "export const v = 0;"]]),
          { parents: [], message: "v0", timestamp: snapTs, author: { name: "Test", email: "t@t" } });
      const oldCommit = await impl.gitCache.writeFilesAsCommit(
          new Map([["server.js", "export const v = 1;"]]),
          { parents: [rootCommit], message: "v1", timestamp: snapTs, author: { name: "Test", email: "t@t" } });
      const newCommit = await impl.gitCache.writeFilesAsCommit(
          new Map([["server.js", "export const v = 2;"]]),
          { parents: [oldCommit], message: "v2", timestamp: snapTs, author: { name: "Test", email: "t@t" } });
      const snapGadgetId = 4242;
      impl.storage.gadgets.put({
        type: "gadget", id: snapGadgetId, title: "Vault API", commitId: newCommit,
        bindings: {}, created: snapTs, updated: snapTs,
      });
      const snap = await impl.snapshotGadgetForCodeMode(
          snapChatId,
          { VAULT_API: { type: "workpiece", id: snapGadgetId } },
          "VAULT_API",
          id => (id === snapGadgetId ? oldCommit : undefined));
      // Unpinned snapshot must be a fresh parentless commit (stripping rootCommit ancestry and
      // excluding newer mainline newCommit) while preserving oldCommit's exact file tree.
      expect(snap.commitId).not.toBe(oldCommit);
      expect(snap.commitId).not.toBe(newCommit);
      const snapLog = await impl.gitCache.readCommitLog(snap.commitId);
      expect(snapLog.length).toBe(1);
      expect(snapLog[0]!.parents).toEqual([]);
      const snapFiles = await impl.gitCache.readFilesAtCommit(snap.commitId, ["server.js"]);
      expect(snapFiles).toEqual([["server.js", { kind: "text", text: "export const v = 1;" }]]);

      // Pinned snapshot must also be parentless (never parented on newer mainline newCommit).
      impl.storage.chatMeta.put({
        ...impl.getChatMetaOrThrow(snapChatId),
        codeBase: { pins: [{ gadgetId: snapGadgetId, baseCommit: oldCommit }], generation: 0, revision: 1 },
      });
      impl.storage.chats.put({
        chatId: snapChatId, sequence: impl.nextChatSequence(snapChatId),
        timestamp: impl.getChatTimestamp(), author: AGENT, type: "changes",
        pins: [{ gadgetId: snapGadgetId, baseCommit: oldCommit }],
        change: { [snapGadgetId]: [["server.js", { set: "export const v = 99;" }]] },
      });
      const pinnedSnap = await impl.snapshotGadgetForCodeMode(
          snapChatId,
          { VAULT_API: { type: "workpiece", id: snapGadgetId } },
          "VAULT_API");
      const pinnedLog = await impl.gitCache.readCommitLog(pinnedSnap.commitId);
      expect(pinnedLog.length).toBe(1);
      expect(pinnedLog[0]!.parents).toEqual([]);
      const pinnedFiles = await impl.gitCache.readFilesAtCommit(pinnedSnap.commitId, ["server.js"]);
      expect(pinnedFiles).toEqual([["server.js", { kind: "text", text: "export const v = 99;" }]]);

      // SpawnedAgent.stop() must NOT cancel a human-owned turn or discard queued human steers
      // after human takeover.
      const takeoverStopChatId = impl.nextChatId();
      const tsStop = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: takeoverStopChatId, title: "Human Takeover Stop", started: tsStop, lastActive: tsStop,
        spawnerName: "Triage", mode: "review",
        activeAgent: AGENT,
        queuedSteers: [{ author: USER, text: "keep this human steer" }],
      });
      impl.storage.chatContext.put({
        chatId: takeoverStopChatId, bindings: {}, alwaysAvailableCapsuleIds: [],
        spawnerConfig: { modelId: null, creatorUserId: impl.ownerId! },
        humanTakeoverOutcome: { frozenAtSeq: 3, outcome: { status: "idle", lastReply: "Automated." } },
      });
      const spawnedHandle = impl.restore({
        type: "spawnedAgent",
        chatId: takeoverStopChatId,
        spawnerId: 1,
        types: "",
        mainType: "Agent",
      });
      if (!("stop" in spawnedHandle)) throw new Error("Expected SpawnedAgentImpl");
      await spawnedHandle.stop();
      const metaAfterRpcStop = impl.storage.chatMeta.get(takeoverStopChatId);
      expect(metaAfterRpcStop?.activeAgent).toBeDefined();
      expect(metaAfterRpcStop?.queuedSteers).toEqual([{ author: USER, text: "keep this human steer" }]);

      // SpawnedAgent.stop() must also refuse cancelling a human-initiated execution (e.g. human
      // `/compact` on a Gadget spawner chat) even before any human message/takeover exists.
      const compactChatId = impl.nextChatId();
      const tsCompact = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: compactChatId, title: "Human Compact Stop", started: tsCompact, lastActive: tsCompact,
        spawnerName: "Triage", mode: "review", activeAgent: AGENT,
      });
      impl.storage.chatContext.put({
        chatId: compactChatId, bindings: {}, alwaysAvailableCapsuleIds: [],
        spawnerConfig: { modelId: null, creatorUserId: impl.ownerId! },
      });
      impl.storage.activeAgents.put({
        chatId: compactChatId, initiator: USER, initiatorUserId: impl.ownerId!,
        modelId: "test-model", mode: "review",
      });
      const compactHandle = impl.restore({
        type: "spawnedAgent",
        chatId: compactChatId,
        spawnerId: 1,
        types: "",
        mainType: "Agent",
      });
      if (!("stop" in compactHandle)) throw new Error("Expected SpawnedAgentImpl");
      await compactHandle.stop();
      expect(impl.storage.chatMeta.get(compactChatId)?.activeAgent).toBeDefined();

      // After human takeover on a persistent Gadget spawner chat, a LATER Gadget-initiated turn
      // (active.initiator.type === "gadget" with no queued human steers) remains stoppable.
      const postTakeoverGadgetChatId = impl.nextChatId();
      const tsPtg = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: postTakeoverGadgetChatId, title: "Spawner Post-Takeover", started: tsPtg,
        lastActive: tsPtg, spawnerId: 7, spawnerName: "SPAWNER", activeAgent: AGENT,
      });
      impl.storage.chatContext.put({
        chatId: postTakeoverGadgetChatId, bindings: {}, alwaysAvailableCapsuleIds: [],
        spawnerConfig: {
          spawnerId: 7, spawnerName: "SPAWNER", creatorUserId: impl.ownerId!,
          modelId: "test-model", env: {},
        },
        humanTakeoverOutcome: { frozenAtSeq: 2, outcome: { status: "idle", lastReply: "pre-human" } },
      });
      impl.storage.activeAgents.put({
        chatId: postTakeoverGadgetChatId, initiator: { type: "gadget", id: USER.id, name: "SPAWNER" },
        initiatorUserId: impl.ownerId!, modelId: "test-model", mode: "auto", callbackInitiated: true,
      });
      const postTakeoverHandle = impl.restore({
        type: "spawnedAgent", chatId: postTakeoverGadgetChatId, spawnerId: 7,
      }) as { stop(): void };
      postTakeoverHandle.stop();
      expect(impl.storage.chatMeta.get(postTakeoverGadgetChatId)?.activeAgent).toBeUndefined();

      // A late human steer promoted into a successor turn inherits the Gadget initiator, so
      // `stop()` must STILL protect it when the latest turn prompt in chat history is from a human.
      const promotedHumanChatId = impl.nextChatId();
      const tsProm = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: promotedHumanChatId, title: "Promoted Steer Turn", started: tsProm,
        lastActive: tsProm, spawnerId: 7, spawnerName: "SPAWNER", activeAgent: AGENT,
      });
      impl.storage.chatContext.put({
        chatId: promotedHumanChatId, bindings: {}, alwaysAvailableCapsuleIds: [],
        spawnerConfig: {
          spawnerId: 7, spawnerName: "SPAWNER", creatorUserId: impl.ownerId!,
          modelId: "test-model", env: {},
        },
        humanTakeoverOutcome: { frozenAtSeq: 1, outcome: { status: "idle", lastReply: "pre-human" } },
      });
      impl.storage.chats.put({
        chatId: promotedHumanChatId, sequence: impl.nextChatSequence(promotedHumanChatId),
        timestamp: impl.getChatTimestamp(), author: USER, type: "message",
        message: "Promoted human steer prompt",
      });
      // Subsequent assistant tool step and automated approval-resumption nudge must NOT drop
      // human ownership of the promoted turn.
      impl.storage.chats.put({
        chatId: promotedHumanChatId, sequence: impl.nextChatSequence(promotedHumanChatId),
        timestamp: impl.getChatTimestamp(), author: AGENT, type: "message",
        message: "", toolCalls: [{ id: "tc-1", toolName: "readFile", input: { filename: "a.js" } }],
      });
      impl.storage.chats.put({
        chatId: promotedHumanChatId, sequence: impl.nextChatSequence(promotedHumanChatId),
        timestamp: impl.getChatTimestamp(), author: { type: "gadget", id: USER.id, name: "SPAWNER" },
        type: "agentNudge",
      });
      impl.storage.activeAgents.put({
        chatId: promotedHumanChatId, initiator: { type: "gadget", id: USER.id, name: "SPAWNER" },
        initiatorUserId: impl.ownerId!, modelId: "test-model", mode: "auto", callbackInitiated: true,
      });

      const promotedHandle = impl.restore({
        type: "spawnedAgent", chatId: promotedHumanChatId, spawnerId: 7,
      }) as { stop(): void };
      promotedHandle.stop();
      expect(impl.storage.chatMeta.get(promotedHumanChatId)?.activeAgent).toBeDefined();

      // Stopping a parent chat must NOT clear queued human steers or cancel a child lane that a
      // person has opened and steered, while still cancelling purely automated sibling lanes.
      const cascadeParentId = impl.nextChatId();
      const tsCas = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: cascadeParentId, title: "Cascade Parent", started: tsCas, lastActive: tsCas,
        mode: "review", activeAgent: AGENT,
      });
      const steeredChildId = impl.nextChatId();
      const tsSteeredChild = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: steeredChildId, title: "Human Steered Child", started: tsSteeredChild,
        lastActive: tsSteeredChild, parentChatId: cascadeParentId, mode: "review",
        activeAgent: AGENT,
        queuedSteers: [{ author: USER, text: "do not lose my child steer" }],
      });
      impl.storage.chatContext.put({
        chatId: steeredChildId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: cascadeParentId, delegationId: "del-cas",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
      });
      const autoChildId = impl.nextChatId();
      const tsAutoChild = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: autoChildId, title: "Automated Child", started: tsAutoChild,
        lastActive: tsAutoChild, parentChatId: cascadeParentId, mode: "review",
        activeAgent: AGENT,
      });
      impl.storage.chatContext.put({
        chatId: autoChildId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: cascadeParentId, delegationId: "del-cas",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
      });
      const compactingChildId = impl.nextChatId();
      const tsCompChild = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: compactingChildId, title: "Human Compacting Child", started: tsCompChild,
        lastActive: tsCompChild, parentChatId: cascadeParentId, mode: "review",
        activeAgent: AGENT,
      });
      impl.storage.chatContext.put({
        chatId: compactingChildId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: cascadeParentId, delegationId: "del-cas",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
      });
      impl.storage.activeAgents.put({
        chatId: compactingChildId, initiator: USER, initiatorUserId: impl.ownerId!,
        modelId: "test-model", mode: "review",
      });
      impl.storage.chats.put({
        chatId: compactingChildId, sequence: impl.nextChatSequence(compactingChildId),
        timestamp: impl.getChatTimestamp(), author: USER, type: "slashCommand",
        request: { id: { builtin: true, commandId: "compact" }, args: "" },
      });
      impl.cancelAgent(cascadeParentId);
      expect(impl.storage.chatMeta.get(steeredChildId)?.activeAgent).toBeDefined();
      expect(impl.storage.chatMeta.get(steeredChildId)?.queuedSteers)
          .toEqual([{ author: USER, text: "do not lose my child steer" }]);
      expect(impl.storage.chatMeta.get(compactingChildId)?.activeAgent).toBeDefined();
      expect(impl.storage.chatMeta.get(autoChildId)?.activeAgent).toBeUndefined();

      // Actions submitted by a delegated lane must advertise autoApprovable: false to clients
      // (matching #autoApprovable) so UIs never offer Always approve on delegated lane actions.
      const actTs = impl.getChatTimestamp();
      const delegatedActionId = 9876;
      const regularActionId = 9877;
      impl.storage.actions.put({
        id: delegatedActionId,
        gatekeeperId: 1,
        caller: { from: "agent", chatId: autoChildId },
        resourceTitle: "External",
        resourceUrl: "https://example.test",
        createdAt: actTs,
        lastChangedAt: actTs,
        state: "pending",
        type: "action",
        action: { kind: "write" },
        description: {
          title: "Post note", description: "Post", implementsRevert: false,
          actionKind: "post", autoApprovable: true,
        },
      });
      impl.storage.actions.put({
        id: regularActionId,
        gatekeeperId: 1,
        caller: { from: "agent", chatId: cascadeParentId },
        resourceTitle: "External",
        resourceUrl: "https://example.test",
        createdAt: actTs,
        lastChangedAt: actTs,
        state: "pending",
        type: "action",
        action: { kind: "write" },
        description: {
          title: "Post note", description: "Post", implementsRevert: false,
          actionKind: "post", autoApprovable: true,
        },
      });
      const overseer = await openFakeOverseer(impl.storage);
      const { entries } = await overseer.listActions();
      const delEntry = entries.find(e => e.id === delegatedActionId);
      const regEntry = entries.find(e => e.id === regularActionId);
      expect(delEntry?.type === "action" && delEntry.description.autoApprovable).toBe(false);
      expect(regEntry?.type === "action" && regEntry.description.autoApprovable).toBe(true);

      // End delegated peer delivery at human takeover on BOTH ends (incoming & outgoing).
      const takenOverLaneId = impl.nextChatId();
      const siblingLaneId = impl.nextChatId();
      const tsPeer = impl.getChatTimestamp();
      const tsSib = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: takenOverLaneId, title: "Taken Over Lane", started: tsPeer, lastActive: tsPeer,
        parentChatId: cascadeParentId, mode: "review", activeAgent: AGENT,
      });
      impl.storage.chatMeta.put({
        id: siblingLaneId, title: "Sibling Lane", started: tsSib, lastActive: tsSib,
        parentChatId: cascadeParentId, mode: "review", activeAgent: AGENT,
      });
      impl.storage.activeAgents.put({
        chatId: takenOverLaneId, initiator: USER, initiatorUserId: impl.ownerId!,
        modelId: "test-model", mode: "review",
      });
      impl.storage.chatContext.put({
        chatId: takenOverLaneId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: cascadeParentId, delegationId: "del-takeover",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
        peerSenders: {
          sibling: {
            targetChatId: siblingLaneId, targetLabel: "Sibling Lane",
            delegationId: "del-takeover",
          },
        },
      });
      impl.storage.chatContext.put({
        chatId: siblingLaneId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: cascadeParentId, delegationId: "del-takeover",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
        peerSenders: {
          taken: {
            targetChatId: takenOverLaneId, targetLabel: "Taken Over Lane",
            delegationId: "del-takeover",
          },
        },
      });
      // Control: before takeover, an outgoing peer send through commitAgentStep queues on sibling.
      impl.mergeStagedDelegationBatch(takenOverLaneId, {
        spawns: [],
        sends: [{
          bindingName: "sibling", targetChatId: siblingLaneId, targetLabel: "Sibling Lane",
          text: "legit pre-takeover peer fact", delegationId: "del-takeover",
        }],
      });
      await impl.commitAgentStep(takenOverLaneId, AGENT, [{ type: "message", message: "step 1" }], {
        changes: [], createdGadgets: [], createdWorktrees: [],
        addedBindings: [], worktreeCommits: [], blueprintMerges: [],
      });
      expect(impl.hasPendingAgentCalls(siblingLaneId)).toBe(true);
      // Clear sibling's pending queue before testing the post-takeover cutoff.
      for (const entry of Array.from(impl.storage.pendingAgentCalls.list({ prefix: chatKeyPrefix(siblingLaneId) }))) {
        impl.storage.pendingAgentCalls.deleteRecord(entry);
      }
      // Queue an automated peer message BEFORE human takeover; freezing takeover must discard it.
      impl.storage.pendingAgentCalls.put({
        kind: "text", chatId: takenOverLaneId, callId: 901, text: "queued before takeover",
        senderKind: "agent", senderChatId: siblingLaneId, senderLabel: "Sibling Lane",
        delegationId: "del-takeover", initiatorUserId: impl.ownerId!, initiatorModelId: "test-model",
      });
      impl.freezeOutcomeForHumanTakeover(takenOverLaneId);
      expect(impl.hasPendingAgentCalls(takenOverLaneId)).toBe(false);
      // Incoming peer delivery to the taken-over lane is dropped.
      impl.deliverAgentTextMessage(takenOverLaneId, "late peer wake", {
        senderKind: "agent", senderChatId: siblingLaneId, senderLabel: "Sibling Lane",
        delegationId: "del-takeover", initiatorUserId: impl.ownerId!, initiatorModelId: "test-model",
      });
      expect(impl.hasPendingAgentCalls(takenOverLaneId)).toBe(false);
      // Outgoing staged peer send FROM the taken-over lane is ignored at commitAgentStep even with
      // an active execution record present.
      impl.mergeStagedDelegationBatch(takenOverLaneId, {
        spawns: [],
        sends: [{
          bindingName: "sibling", targetChatId: siblingLaneId, targetLabel: "Sibling Lane",
          text: "human secret leaked to sibling", delegationId: "del-takeover",
        }],
      });
      await impl.commitAgentStep(takenOverLaneId, AGENT, [{ type: "message", message: "step 2" }], {
        changes: [], createdGadgets: [], createdWorktrees: [],
        addedBindings: [], worktreeCommits: [], blueprintMerges: [],
      });
      expect(impl.hasPendingAgentCalls(siblingLaneId)).toBe(false);

      // Two-phase deleteChat: if child 2's discardBranch() rejects, child 1 and parent stay intact.
      const delParentId = impl.nextChatId();
      const delChild1Id = impl.nextChatId();
      const delChild2Id = impl.nextChatId();
      const tsDP = impl.getChatTimestamp();
      const tsDC1 = impl.getChatTimestamp();
      const tsDC2 = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: delParentId, title: "Delete Parent", started: tsDP, lastActive: tsDP, mode: "review",
      });
      impl.storage.chatMeta.put({
        id: delChild1Id, title: "Delete Child 1", started: tsDC1, lastActive: tsDC1,
        parentChatId: delParentId, mode: "review", activeAgent: AGENT,
        queuedSteers: [{ author: USER, text: "keep child 1 steer if delete fails" }],
      });
      impl.storage.chatMeta.put({
        id: delChild2Id, title: "Delete Child 2", started: tsDC2, lastActive: tsDC2,
        parentChatId: delParentId, mode: "review",
      });
      impl.storage.chats.put({
        chatId: delChild1Id, sequence: impl.nextChatSequence(delChild1Id),
        timestamp: impl.getChatTimestamp(), author: AGENT, type: "message", message: "Keep Child 1",
      });
      const discardSpy = impl.discardBranch.bind(impl);
      const fakeDelClient = await openFakeOverseer(impl.storage, {
        impl: {
          markChatDeleting: (cid: number) => impl.markChatDeleting(cid),
          unmarkChatDeleting: (cid: number) => impl.unmarkChatDeleting(cid),
          cancelAgent: (cid: number, opts?: { preserveQueuedSteers?: boolean; cascade?: boolean }) =>
            impl.cancelAgent(cid, opts),
          notifySubagentWaiters: (cid: number) => impl.notifySubagentWaiters(cid),
          waitForAgentIdle: (cid: number) => impl.waitForAgentIdle(cid),
          discardBranch: async (cid: number, rev: number, who: AiChatAuthorInfo) => {
            if (cid === delChild2Id) throw new Error("Gatekeeper refused child 2 discard");
            return await discardSpy(cid, rev, who);
          },
          disableChatHooks: (cid: number) => impl.disableChatHooks(cid),
          removeChatWorkpieces: (cid: number, opts?: { localOnly?: boolean }) =>
            impl.removeChatWorkpieces(cid, opts),
          proposedChangesChanged: (cid: number) => impl.proposedChangesChanged(cid),
          deleteAllChatChanges: (cid: number) => impl.deleteAllChatChanges(cid),
          destroyLiveChat: (cid: number) => impl.destroyLiveChat(cid),
          ctx: impl.ctx,
          logger: impl.logger,
        },
      });
      await expect(fakeDelClient.deleteChat(delParentId))
          .rejects.toThrow("Gatekeeper refused child 2 discard");
      expect(impl.storage.chatMeta.get(delParentId)).toBeDefined();
      expect(impl.storage.chatMeta.get(delChild1Id)).toBeDefined();
      expect(impl.storage.chatMeta.get(delChild1Id)?.activeAgent).toBeUndefined();
      // Child 1's queued human steer must be preserved in its transcript (not dropped) when
      // deleteChat fails on Child 2, without starting another turn.
      const child1Msgs = [...impl.storage.chats.list({ prefix: chatKeyPrefix(delChild1Id) })];
      expect(child1Msgs.some(m => m.type === "message" && m.message === "Keep Child 1")).toBe(true);
      expect(child1Msgs.some(
          m => m.type === "message" && m.message === "keep child 1 steer if delete fails")).toBe(true);

      // enableHookRecord must reject and send compensating disable() if its provisional gadget's
      // chat is fenced for deletion.
      const deletingHookChatId = impl.nextChatId();
      const tsHk = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: deletingHookChatId, title: "Deleting Hook Chat", started: tsHk, lastActive: tsHk,
        mode: "review",
      });
      const pendingHookGadgetId = 4343;
      impl.storage.gadgets.put({
        type: "gadget", id: pendingHookGadgetId, title: "Pending Hook Gadget",
        commitId: oldCommit, bindings: {}, created: tsHk, updated: tsHk,
        pending: { chatId: deletingHookChatId },
      });
      impl.storage.gatekeepers.put({
        id: 77, vendorId: "test", title: "Test GK", url: "https://gk.test",
        bindingName: "TEST_GK", created: tsHk, updated: tsHk,
        creationSpec: { type: "gatekeeper", vendorId: "test", accountId: "a", resourceId: "r" },
      } as never);
      let compensatedDisable = 0;
      impl.storage.boundHooks.put({
        id: 88, gatekeeperId: 77, gadgetId: pendingHookGadgetId, actionId: 99,
        vendorId: "test", enabled: false, controller: {} as never, callback: {} as never,
        description: { title: "Hook", description: "Delivers events" },
      });
      const fakeHookRecord = {
        id: 88, gatekeeperId: 77, gadgetId: pendingHookGadgetId, actionId: 99,
        vendorId: "test", enabled: false, callback: {} as never,
        description: { title: "Hook", description: "Delivers events" },
        controller: {
          enable: async () => {},
          disable: async () => { compensatedDisable += 1; },
        },
      } as never;
      impl.markChatDeleting(deletingHookChatId);
      try {
        // Overlapping delete must fail without clearing the active cascade's fence.
        await expect(fakeDelClient.deleteChat(deletingHookChatId))
            .rejects.toThrow("Chat is already being deleted.");
        expect(() => impl.assertChatNotActive(deletingHookChatId))
            .toThrow("Chat is being deleted.");
      } finally {
        impl.unmarkChatDeleting(deletingHookChatId);
      }

      // Synchronous subtree fencing: if child 2 is already fenced by an overlapping delete,
      // parent deleteChat must reject BEFORE touching sibling child 1's queued peer call or state.
      const fencedSibParentId = impl.nextChatId();
      const fencedSib1Id = impl.nextChatId();
      const fencedSib2Id = impl.nextChatId();
      const tsFsp = impl.getChatTimestamp();
      const tsFs1 = impl.getChatTimestamp();
      const tsFs2 = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: fencedSibParentId, title: "Fenced Subtree Parent", started: tsFsp, lastActive: tsFsp,
        mode: "review",
      });
      impl.storage.chatMeta.put({
        id: fencedSib1Id, title: "Sibling 1", started: tsFs1, lastActive: tsFs1,
        parentChatId: fencedSibParentId, mode: "review",
      });
      impl.storage.chatMeta.put({
        id: fencedSib2Id, title: "Sibling 2", started: tsFs2, lastActive: tsFs2,
        parentChatId: fencedSibParentId, mode: "review",
      });
      impl.storage.chatContext.put({
        chatId: fencedSibParentId, bindings: {}, alwaysAvailableCapsuleIds: [],
        pendingSpawnedTasks: [
          { chatId: fencedSib1Id, token: "tok-s1", title: "Sibling 1", taskStartSeq: 0 },
          { chatId: fencedSib2Id, token: "tok-s2", title: "Sibling 2", taskStartSeq: 0 },
        ],
      });
      impl.storage.chatContext.put({
        chatId: fencedSib1Id, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: fencedSibParentId, delegationId: "del-fs",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
      });
      impl.storage.pendingAgentCalls.put({
        kind: "text", chatId: fencedSib1Id, callId: 912, text: "untouched sibling peer msg",
        senderKind: "agent", senderChatId: fencedSib2Id, senderLabel: "Sibling 2",
        delegationId: "del-fs", initiatorUserId: impl.ownerId!, initiatorModelId: "test-model",
      });
      impl.markChatDeleting(fencedSib2Id);
      try {
        await expect(fakeDelClient.deleteChat(fencedSibParentId))
            .rejects.toThrow("Chat is already being deleted.");
        expect(impl.hasPendingAgentCalls(fencedSib1Id)).toBe(true);
        expect(impl.storage.chatContext.get(fencedSib1Id)?.delegationClosed).toBeUndefined();
      } finally {
        impl.unmarkChatDeleting(fencedSib2Id);
      }

      // steerRunningTurn must reject steers on a chat already fenced for deletion.
      const fencedSteerChatId = 86;
      const fencedTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: fencedSteerChatId, title: "Fenced Lane", created: fencedTs, lastActive: fencedTs,
      });
      impl.markChatDeleting(fencedSteerChatId);
      try {
        expect(() => impl.steerRunningTurn(fencedSteerChatId, USER.id, USER, "too late"))
            .toThrow(/being deleted/i);
      } finally {
        impl.unmarkChatDeleting(fencedSteerChatId);
      }

      // Legacy pre-upgrade spawner chat without human takeover: a failed 2nd callback must not
      // attach the 1st callback's reply.
      const legacyTwoCallbackId = 87;
      const legacyMultiCbTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: legacyTwoCallbackId, title: "Legacy Multi-Callback",
        created: legacyMultiCbTs, lastActive: legacyMultiCbTs,
      });
      impl.storage.chatContext.put({
        chatId: legacyTwoCallbackId,
        spawnerConfig: {
          spawnerId: 10, spawnerName: "Legacy", creatorUserId: impl.ownerId!, modelId: "m",
          bindings: {},
        },
        bindings: {},
      });
      impl.storage.chats.put({
        chatId: legacyTwoCallbackId, sequence: impl.nextChatSequence(legacyTwoCallbackId),
        timestamp: impl.getChatTimestamp(), author: { type: "gadget", id: "g", name: "App" },
        type: "agentCallback", methodName: "task1", bindingName: "task1_ARGS", argsSummary: "{}",
      });
      impl.storage.chats.put({
        chatId: legacyTwoCallbackId, sequence: impl.nextChatSequence(legacyTwoCallbackId),
        timestamp: impl.getChatTimestamp(), author: { type: "agent", id: "a", name: "Bot" },
        type: "message", message: "First callback answer.",
      });
      impl.storage.chats.put({
        chatId: legacyTwoCallbackId, sequence: impl.nextChatSequence(legacyTwoCallbackId),
        timestamp: impl.getChatTimestamp(), author: { type: "gadget", id: "g", name: "App" },
        type: "agentCallback", methodName: "task2", bindingName: "task2_ARGS", argsSummary: "{}",
      });
      impl.storage.chats.put({
        chatId: legacyTwoCallbackId, sequence: impl.nextChatSequence(legacyTwoCallbackId),
        timestamp: impl.getChatTimestamp(), author: { type: "agent", id: "a", name: "Bot" },
        type: "error", message: "Second callback failed.",
      });
      const legacyTwoOutcome = impl.getSpawnedAgentOutcome(legacyTwoCallbackId).outcome;
      expect(legacyTwoOutcome).toEqual({ status: "failed", error: "Second callback failed." });

      // SpawnedAgent.getOutcome() and stop() must fail immediately once workspace deletion clears ownerId.
      const savedOwner = impl.ownerId;
      const deletedWsHandle = impl.restore({
        type: "spawnedAgent", chatId: legacyTwoCallbackId, chatToken: "tok-deleted-ws",
        initiatorUserId: savedOwner!, initiatorModelId: null,
      }) as { getOutcome: () => Promise<unknown>; stop: () => void };
      impl.ownerId = undefined;
      try {
        await expect(deletedWsHandle.getOutcome()).rejects.toThrow(/deleted/i);
        expect(() => deletedWsHandle.stop()).toThrow(/deleted/i);
      } finally {
        impl.ownerId = savedOwner;
      }

      // SpawnedAgent.stop() drops undrained kind:"rpc" calls (not only kind:"text") so a
      // superseded callable invocation cannot restart the agent, and reports "stopped".
      const rpcStopChatId = 87;
      const rpcStopTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: rpcStopChatId, title: "Queued RPC Lane",
        created: rpcStopTs, lastActive: rpcStopTs, spawnerName: "Worker",
      });
      impl.storage.chatContext.put({
        chatId: rpcStopChatId,
        spawnerConfig: {
          spawnerId: 12, spawnerName: "Worker", creatorUserId: impl.ownerId!, modelId: "m",
          bindings: {},
        },
        lastAutomatedTaskSeq: 0,
        bindings: {},
      });
      impl.storage.chats.put({
        chatId: rpcStopChatId, sequence: impl.nextChatSequence(rpcStopChatId),
        timestamp: impl.getChatTimestamp(), author: AGENT,
        type: "message", message: "Earlier completed RPC.",
      });
      const rpcCallId = impl.storage.nextAgentCallId.get();
      impl.storage.pendingAgentCalls.put({
        kind: "rpc", chatId: rpcStopChatId, callId: rpcCallId,
        methodName: "process", args: ["stale"], argsSummary: "[\"stale\"]",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      });
      impl.storage.nextAgentCallId.put(rpcCallId + 1);
      const rpcStopHandle = impl.restore({
        type: "spawnedAgent", chatId: rpcStopChatId, chatToken: "tok-rpc-stop",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      }) as { stop: () => void };
      rpcStopHandle.stop();
      expect(Array.from(impl.storage.pendingAgentCalls.list({ prefix: chatKeyPrefix(rpcStopChatId) }))).toEqual([]);
      expect(impl.getSpawnedAgentOutcome(rpcStopChatId).outcome).toEqual({ status: "stopped" });

      // Even after a prior human takeover on a persistent Gadget spawner chat, SpawnedAgent.stop()
      // still drops undrained automated RPCs (e.g. queued while awaiting model lookup) while
      // preserving the frozen human takeover outcome.
      const postTakeoverRpcChatId = 86;
      const postTakeoverRpcTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: postTakeoverRpcChatId, title: "Post-Takeover Queued RPC",
        created: postTakeoverRpcTs, lastActive: postTakeoverRpcTs, spawnerName: "Worker",
      });
      impl.storage.chatContext.put({
        chatId: postTakeoverRpcChatId,
        spawnerConfig: {
          spawnerId: 12, spawnerName: "Worker", creatorUserId: impl.ownerId!, modelId: "m",
          bindings: {},
        },
        humanTakeoverOutcome: { frozenAtSeq: 2, outcome: { status: "idle", lastReply: "Before human." } },
        bindings: {},
      });
      const postTakeoverRpcId = impl.storage.nextAgentCallId.get();
      impl.storage.pendingAgentCalls.put({
        kind: "rpc", chatId: postTakeoverRpcChatId, callId: postTakeoverRpcId,
        methodName: "process", args: ["post-takeover"], argsSummary: "[\"post-takeover\"]",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      });
      impl.storage.nextAgentCallId.put(postTakeoverRpcId + 1);
      const postTakeoverRpcHandle = impl.restore({
        type: "spawnedAgent", chatId: postTakeoverRpcChatId, chatToken: "tok-pt-rpc",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      }) as { stop: () => void };
      postTakeoverRpcHandle.stop();
      expect(Array.from(impl.storage.pendingAgentCalls.list({ prefix: chatKeyPrefix(postTakeoverRpcChatId) }))).toEqual([]);
      expect(impl.getSpawnedAgentOutcome(postTakeoverRpcChatId).outcome).toEqual({
        status: "idle",
        lastReply: "Before human.",
      });

      // Stopping a chat that only has a queued kind:"text" task (during idle-wake lookup) must
      // stamp stoppedAtSeq so getOutcome() reports "stopped" instead of "idle".
      const queuedStopChatId = 88;
      const queuedStopTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: queuedStopChatId, title: "Queued Text Lane",
        created: queuedStopTs, lastActive: queuedStopTs,
      });
      impl.storage.chatContext.put({
        chatId: queuedStopChatId,
        spawnerConfig: {
          spawnerId: 11, spawnerName: "Queued", creatorUserId: impl.ownerId!, modelId: "m",
          bindings: {},
        },
        // Point lastAutomatedTaskSeq at the finished first task (seq 0) to prove cancelling an
        // unstarted queued second task does NOT leak the first task's reply.
        lastAutomatedTaskSeq: 0,
        bindings: {},
      });
      impl.storage.chats.put({
        chatId: queuedStopChatId, sequence: impl.nextChatSequence(queuedStopChatId),
        timestamp: impl.getChatTimestamp(), author: { type: "agent", id: "a", name: "Bot" },
        type: "message", message: "Previous finished reply.",
      });
      const queuedCallId = impl.storage.nextAgentCallId.get();
      impl.storage.pendingAgentCalls.put({
        kind: "text", chatId: queuedStopChatId, callId: queuedCallId,
        text: "Next task waiting on model lookup", senderKind: "gadget", senderLabel: "App",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      });
      impl.storage.nextAgentCallId.put(queuedCallId + 1);
      expect(impl.getSpawnedAgentOutcome(queuedStopChatId).outcome).toEqual({ status: "running" });
      impl.cancelAgent(queuedStopChatId);
      expect(impl.getSpawnedAgentOutcome(queuedStopChatId).outcome).toEqual({
        status: "stopped",
      });

      // Fresh empty callable chat (sequence 0, no messages): cancelling its first queued text task
      // must return "stopped" (not "idle"), and a subsequent failing task must supersede stoppedAtSeq.
      const emptyCallableId = 90;
      const emptyTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: emptyCallableId, title: "Empty Callable", created: emptyTs, lastActive: emptyTs,
        spawnerName: "Triage",
      });
      impl.storage.chatContext.put({
        chatId: emptyCallableId,
        spawnerConfig: { modelId: null, creatorUserId: impl.ownerId! },
      });
      impl.storage.pendingAgentCalls.put({
        chatId: emptyCallableId, callId: 1, kind: "text",
        senderKind: "gadget", senderLabel: "Triage", text: "First queued task",
        initiatorUserId: impl.ownerId!, initiatorModelId: null,
      });
      impl.cancelAgent(emptyCallableId);
      expect(impl.getSpawnedAgentOutcome(emptyCallableId).outcome).toEqual({ status: "stopped" });

      // Subsequent automated task clears stoppedAtSeq; if it fails without a reply, status is "failed".
      impl.storage.chats.put({
        chatId: emptyCallableId, sequence: impl.nextChatSequence(emptyCallableId),
        timestamp: impl.getChatTimestamp(), author: { type: "gadget", id: USER.id, name: "Triage" },
        type: "message", message: "Second task", fromAgent: { label: "Triage" },
      });
      impl.storage.chats.put({
        chatId: emptyCallableId, sequence: impl.nextChatSequence(emptyCallableId),
        timestamp: impl.getChatTimestamp(), author: AGENT,
        type: "error", message: "Second task failed",
      });
      const { stoppedAtSeq: _oldStop, ...emptyRest } = impl.storage.chatContext.get(emptyCallableId)!;
      impl.storage.chatContext.put({ ...emptyRest, lastAutomatedTaskSeq: 0 });
      expect(impl.getSpawnedAgentOutcome(emptyCallableId).outcome).toEqual({
        status: "failed", error: "Second task failed",
      });

      // A Gadget spawner task with lastAutomatedTaskSeq must keep its earlier partial reply
      // across an approval-resumption agentNudge when the resumed request later fails.
      const approvalFailChatId = 89;
      const approvalFailTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: approvalFailChatId, title: "Approval Resume Fail",
        created: approvalFailTs, lastActive: approvalFailTs,
      });
      const firstCbSeq = impl.nextChatSequence(approvalFailChatId);
      impl.storage.chatContext.put({
        chatId: approvalFailChatId,
        spawnerConfig: {
          spawnerId: 12, spawnerName: "ApproveFail", creatorUserId: impl.ownerId!, modelId: "m",
          bindings: {},
        },
        lastAutomatedTaskSeq: firstCbSeq,
        bindings: {},
      });
      impl.storage.chats.put({
        chatId: approvalFailChatId, sequence: firstCbSeq,
        timestamp: impl.getChatTimestamp(), author: { type: "gadget", id: "g", name: "App" },
        type: "agentCallback", methodName: "run", bindingName: "run_ARGS", argsSummary: "{}",
      });
      impl.storage.chats.put({
        chatId: approvalFailChatId, sequence: impl.nextChatSequence(approvalFailChatId),
        timestamp: impl.getChatTimestamp(), author: { type: "agent", id: "a", name: "Bot" },
        type: "message", message: "Partial reply before approval pause.",
      });
      impl.storage.chats.put({
        chatId: approvalFailChatId, sequence: impl.nextChatSequence(approvalFailChatId),
        timestamp: impl.getChatTimestamp(), author: { type: "agent", id: "a", name: "Bot" },
        type: "agentNudge",
      });
      impl.storage.chats.put({
        chatId: approvalFailChatId, sequence: impl.nextChatSequence(approvalFailChatId),
        timestamp: impl.getChatTimestamp(), author: { type: "agent", id: "a", name: "Bot" },
        type: "error", message: "Upstream failed after approval.",
      });
      expect(impl.getSpawnedAgentOutcome(approvalFailChatId).outcome).toEqual({
        status: "failed",
        error: "Upstream failed after approval.",
        lastReply: "Partial reply before approval pause.",
      });

      // Deleting an individual child lane removes its stale entry from parent's pendingSpawnedTasks.
      await fakeDelClient.deleteChat(fencedSib1Id);
      expect(impl.storage.chatMeta.get(fencedSib1Id)).toBeUndefined();
      expect(impl.storage.chatContext.get(fencedSibParentId)?.pendingSpawnedTasks?.map(t => t.chatId))
          .toEqual([fencedSib2Id]);

      impl.markChatDeleting(deletingHookChatId);
      try {
        expect(impl.isHookTargetDeleting(fakeHookRecord)).toBe(true);
        expect(() => impl.enableHookRecord(fakeHookRecord)).toThrow(/removed|deleted/i);
        expect(impl.storage.boundHooks.get(88)?.enabled).toBe(false);
        expect(compensatedDisable).toBe(1);
      } finally {
        impl.unmarkChatDeleting(deletingHookChatId);
      }



      // Human takeover on a long multi-turn delegated lane must bound persisted humanTakeoverOutcome
      // well below DO storage's 2 MB single-value limit so follow-up sends never roll back.
      const hugeChatId = impl.nextChatId();
      const hugeTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: hugeChatId, title: "Long History Lane", started: hugeTs, lastActive: hugeTs,
        parentChatId: 1, mode: "review",
      });
      const hugeStart = impl.nextChatSequence(hugeChatId);
      impl.storage.chatContext.put({
        chatId: hugeChatId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: 1, delegationId: "del-huge",
          initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
          initiatorModelId: "test-model", depth: 1,
        },
        lastAutomatedTaskSeq: hugeStart,
      });
      impl.storage.chats.put({
        chatId: hugeChatId, sequence: hugeStart, timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" }, type: "message", message: "Start",
      });
      for (let i = 0; i < 6; i++) {
        impl.storage.chats.put({
          chatId: hugeChatId, sequence: impl.nextChatSequence(hugeChatId), timestamp: impl.getChatTimestamp(),
          author: AGENT, type: "message", message: `Turn ${i}: ${"A".repeat(12_000)}`,
        });
      }
      impl.freezeOutcomeForHumanTakeover(hugeChatId);
      const frozenHuge = impl.getChatAgentContext(hugeChatId).humanTakeoverOutcome;
      expect(frozenHuge).toBeDefined();
      const hugeReply = frozenHuge?.outcome.status === "idle" ? frozenHuge.outcome.lastReply ?? "" : "";
      expect(hugeReply.length).toBeLessThanOrEqual(32 * 1024);
      expect(hugeReply).toContain("Turn 0:");
      expect(hugeReply).toContain("truncated");

      // Two successive bounded waitForAgents calls over many settled lanes must emit observations
      // ONLY for unobserved transitions, so Wait 2 prioritizes remaining lanes instead of starving them.
      const paginateParentId = impl.nextChatId();
      const pagTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: paginateParentId, title: "Paginate Parent", started: pagTs, lastActive: pagTs, mode: "review",
      });
      const trackedMany = [];
      for (let i = 0; i < 6; i++) {
        const cid = impl.nextChatId();
        const cidTs = impl.getChatTimestamp();
        impl.storage.chatMeta.put({
          id: cid, title: `Paginate Lane ${i}`, started: cidTs, lastActive: cidTs,
          parentChatId: paginateParentId, chatToken: `pag-tok-${i}`, mode: "review",
        });
        const startSeq = impl.nextChatSequence(cid);
        impl.storage.chatContext.put({
          chatId: cid, bindings: {}, alwaysAvailableCapsuleIds: [],
          delegation: {
            parentChatId: paginateParentId, delegationId: "del-pag",
            initiatorUserId: impl.ownerId!, initiatorProfileId: USER.id,
            initiatorModelId: "test-model", depth: 1,
          },
          lastAutomatedTaskSeq: startSeq,
        });
        impl.storage.chats.put({
          chatId: cid, sequence: startSeq, timestamp: impl.getChatTimestamp(),
          author: { type: "gadget", id: USER.id, name: "Parent" }, type: "message", message: "Go",
        });
        impl.storage.chats.put({
          chatId: cid, sequence: impl.nextChatSequence(cid), timestamp: impl.getChatTimestamp(),
          author: AGENT, type: "message", message: `Reply ${i}: ${"Z".repeat(400)}`,
        });
        trackedMany.push({ chatId: cid, token: `pag-tok-${i}`, title: `Paginate Lane ${i}`, taskStartSeq: startSeq });
      }
      impl.storage.chatContext.put({
        chatId: paginateParentId, bindings: {}, alwaysAvailableCapsuleIds: [],
        pendingSpawnedTasks: trackedMany,
      });
      const ac = new AbortController();
      const wait1 = await impl.waitForAgents(paginateParentId, undefined, "all", ac.signal);
      expect(wait1.observations.length).toBe(6);
      const b1 = boundWaitForAgentsOutput(wait1.output, 350, new Set(wait1.output.agents.map(a => a.token)));
      expect(b1.output.agents.length).toBeGreaterThan(0);
      expect(b1.output.agents.length).toBeLessThan(6);
      // Mark Wait 1's included lanes as observed (simulating commitAgentStep advancing cursors).
      const included1 = new Set(b1.output.agents.map(a => a.chatId));
      const obsById1 = new Map(wait1.observations.map(o => [o.chatId, o]));
      impl.storage.chatContext.put({
        chatId: paginateParentId, bindings: {}, alwaysAvailableCapsuleIds: [],
        pendingSpawnedTasks: trackedMany.map(t => included1.has(t.chatId)
          ? { ...t, lastObserved: { sequence: obsById1.get(t.chatId)!.sequence, disposition: obsById1.get(t.chatId)!.disposition } }
          : t),
      });
      // Wait 2 must emit observations ONLY for the still-unobserved lanes, prioritizing them first!
      const wait2 = await impl.waitForAgents(paginateParentId, undefined, "all", ac.signal);
      expect(wait2.observations.length).toBe(6 - included1.size);
      const waking2 = new Set(wait2.observations.map(o => o.chatId));
      const priority2 = new Set(wait2.output.agents.filter(a => waking2.has(a.chatId)).map(a => a.token));
      const b2 = boundWaitForAgentsOutput(wait2.output, 350, priority2);
      expect(b2.output.agents.length).toBeGreaterThan(0);
      expect(included1.has(b2.output.agents[0]!.chatId)).toBe(false);




      // Chat-delegated worker with multi-turn replies (initial findings + short peer follow-up
      // revision) must retain BOTH replies in chronological order in getOutcome().lastReply.
      const multiReplyId = impl.nextChatId();


      const multiTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: multiReplyId, title: "Billing Lane", started: multiTs, lastActive: multiTs,
        parentChatId: 1, mode: "review",
      });
      const multiStart = impl.nextChatSequence(multiReplyId);
      impl.storage.chatContext.put({
        chatId: multiReplyId,
        bindings: {},
        alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: 1,
          delegationId: "del-multi",
          initiatorUserId: "owner-user-do",
          initiatorProfileId: USER.id,
          initiatorModelId: AGENT.id,
        },
        lastAutomatedTaskSeq: multiStart,
      });
      impl.storage.chats.put({
        chatId: multiReplyId, sequence: multiStart, timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" }, type: "message", message: "Inspect billing",
      });
      impl.storage.chats.put({
        chatId: multiReplyId, sequence: impl.nextChatSequence(multiReplyId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Batch BATCH-2026-Q4-0819, invoices INV-77101, INV-77104, INV-77109, gross $4,820.50.",
      });
      impl.storage.chats.put({
        chatId: multiReplyId, sequence: impl.nextChatSequence(multiReplyId), timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Ledger" }, type: "message",
        message: "CRN-3302 offsets $630.00", fromAgent: { chatId: 99, label: "Ledger" },
      });
      impl.storage.chats.put({
        chatId: multiReplyId, sequence: impl.nextChatSequence(multiReplyId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Revised net refund to $4,190.50.",
      });
      expect(impl.getSpawnedAgentOutcome(multiReplyId).outcome).toEqual({
        status: "idle",
        lastReply:
          "Batch BATCH-2026-Q4-0819, invoices INV-77101, INV-77104, INV-77109, gross $4,820.50.\n\n" +
          "Revised net refund to $4,190.50.",
      });


      // Stopping a Gadget spawner chat paused on a decision must report "stopped" (not "idle"),
      // and starting a later automated task supersedes stoppedAtSeq cleanly.
      const pausedChatId = impl.nextChatId();
      const pausedTs = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: pausedChatId, title: "Paused Spawner Run", started: pausedTs, lastActive: pausedTs,
        spawnerId: 1, spawnerName: "Spawner", mode: "review",
      });
      const pausedStartSeq = impl.nextChatSequence(pausedChatId);
      impl.storage.chatContext.put({
        chatId: pausedChatId,
        bindings: {},
        spawnerConfig: { modelId: AGENT.id, env: {}, creatorUserId: "owner-user-do" },
        lastAutomatedTaskSeq: pausedStartSeq,
      });
      impl.storage.chats.put({
        chatId: pausedChatId, sequence: pausedStartSeq, timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Spawner" }, type: "message", message: "Fetch external page",
      });
      impl.storage.chats.put({
        chatId: pausedChatId, sequence: impl.nextChatSequence(pausedChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "webFetchRequest", requestId: "wf-paused",
        url: "https://example.com/status", reason: "Check status", state: "pending",
      });
      impl.storage.activeAgents.put({
        chatId: pausedChatId, initiatorUserId: "owner-user-do", modelId: AGENT.id,
        initiator: { type: "gadget", id: USER.id, name: "Spawner" }, callbackInitiated: false,
      });
      expect(impl.getSpawnedAgentOutcome(pausedChatId).outcome.status).toBe("awaiting_decision");
      impl.cancelAgent(pausedChatId);
      expect(impl.getSpawnedAgentOutcome(pausedChatId).outcome).toEqual({ status: "stopped" });
      // A newer automated task at a higher sequence supersedes stoppedAtSeq.
      const nextTaskSeq = impl.nextChatSequence(pausedChatId);
      impl.storage.chatContext.put({
        ...impl.getChatAgentContext(pausedChatId),
        lastAutomatedTaskSeq: nextTaskSeq,
      });
      impl.storage.chats.put({
        chatId: pausedChatId, sequence: nextTaskSeq, timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Spawner" }, type: "message", message: "Second task",
      });
      impl.storage.chats.put({
        chatId: pausedChatId, sequence: impl.nextChatSequence(pausedChatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Second task completed",
      });
      expect(impl.getSpawnedAgentOutcome(pausedChatId).outcome)
          .toEqual({ status: "idle", lastReply: "Second task completed" });
    });
  });

  it("drops peer-dependent lanes transitively when a granted gatekeeper becomes unavailable before commit", async () => {
    const id = env.TEST_OVERSEER.newUniqueId();
    const stub = env.TEST_OVERSEER.get(id);

    await runInDurableObject(stub, async (instance) => {
      const { impl } = initWorkspace(instance);
      const parentChatId = impl.nextChatId();
      const now = new Date("2026-12-15T10:00:00Z");
      impl.storage.chatMeta.put({
        id: parentChatId, title: "Parent", started: now, lastActive: now,
        activeAgent: AGENT, mode: "review",
      });
      impl.storage.activeAgents.put({
        chatId: parentChatId, initiatorUserId: "owner-user-do",
        modelId: AGENT.id, initiator: USER, callbackInitiated: false,
      });

      const liveGrants = new Map<string, ResolvedGrantDescriptor>([
        ["tok-gone", { kind: "gatekeeper", gatekeeperId: 999 }],
      ]);
      const { batch } = impl.resolveDelegationBatchFromExecution(parentChatId, liveGrants, true, {
        spawns: [
          { provisionalId: 1, title: "Lane A", prompt: "Uses missing gatekeeper", grants: { CTX: { kind: "grantToken", token: "tok-gone" } } },
          { provisionalId: 2, title: "Lane B", prompt: "Talks to A", grants: { a: { kind: "provisionalSender", provisionalId: 1 } } },
          { provisionalId: 3, title: "Lane C", prompt: "Talks to B", grants: { b: { kind: "provisionalSender", provisionalId: 2 } } },
        ],
        sends: [],
      });
      impl.mergeStagedDelegationBatch(parentChatId, batch);
      await impl.commitAgentStep(parentChatId, AGENT, [
        { type: "message", message: "Spawning...", toolCalls: [] },
      ], {
        changes: [],
        createdGadgets: [],
        createdWorktrees: [],
        addedBindings: [],
        worktreeCommits: [],
        blueprintMerges: [],
        reRoots: [],
      });

      const children = Array.from(impl.storage.chatMeta.byListing.get(chatListingParentKey(parentChatId)));
      expect(children).toHaveLength(0);
      // Admission failure note is queued as a durable kind:"text" call so the live loop consumes
      // it immediately via takeSteers() and persists it once as steered:true + fromAgent.
      const drained = impl.takeSteers(parentChatId, () => false);
      expect(drained).toHaveLength(1);
      expect(drained[0]!.fromAgent).toEqual({ label: "Workspace", sentAt: expect.any(Date) });
      expect(drained[0]!.text).toContain("Lane A");
      expect(drained[0]!.text).toContain("Lane B");
      expect(drained[0]!.text).toContain("Lane C");
      const msgs = [...impl.storage.chats.list({ prefix: chatKeyPrefix(parentChatId) })];
      const note = msgs.find(m => m.type === "message" && m.fromAgent?.label === "Workspace");
      expect(note?.type === "message" && note.steered).toBe(true);

      // A pre-existing chat that already has a binding named AGENTS keeps it untouched in
      // prepareChatBindings (matching env.GIT's legacy-binding precedence).
      const legacyBindingChatId = impl.nextChatId();
      const legacyTs = impl.getChatTimestamp();
      const legacyGadgetId = impl.allocateWorkpieceId();
      impl.storage.gadgets.put({
        type: "gadget", id: legacyGadgetId, title: "Legacy Agents",
        created: legacyTs, commitId: "0".repeat(40),
      });
      impl.storage.chatMeta.put({
        id: legacyBindingChatId, title: "Legacy Binding Chat",
        started: legacyTs, lastActive: legacyTs, mode: "review",
      });
      impl.storage.chatContext.put({
        chatId: legacyBindingChatId,
        bindings: { AGENTS: legacyGadgetId },
        alwaysAvailableCapsuleIds: [],
      });
      const prepared = await impl.prepareChatBindings(legacyBindingChatId, []);
      expect(prepared.find(entry => entry.name === "AGENTS")).toEqual({
        name: "AGENTS",
        target: legacyGadgetId,
        title: "Legacy Agents",
        isGadget: true,
      });
    });
  });


  it("fences staged spawns when the parent turn was aborted before commitAgentStep", async () => {
    const id = env.TEST_OVERSEER.newUniqueId();
    const stub = env.TEST_OVERSEER.get(id);

    await runInDurableObject(stub, async (instance) => {
      const { impl } = initWorkspace(instance);
      const parentChatId = impl.nextChatId();
      const now = new Date("2026-12-15T10:00:00Z");
      impl.storage.chatMeta.put({
        id: parentChatId,
        title: "Aborted Parent",
        started: now,
        lastActive: now,
        mode: "review",
        activeAgent: AGENT,
      });
      impl.storage.activeAgents.put({
        chatId: parentChatId,
        initiatorUserId: impl.users.idFromName(USER.id).toString(),
        modelId: AGENT.id,
        initiator: USER,
        callbackInitiated: false,
      });

      const { batch } = impl.resolveDelegationBatchFromExecution(parentChatId, new Map(), true, {
        spawns: [{ provisionalId: 1, title: "Should Not Spawn", prompt: "Work", grants: {} }],
        sends: [],
      });
      impl.mergeStagedDelegationBatch(parentChatId, batch);

      impl.cancelAgent(parentChatId);

      // Committing the interrupted step must keep the message but create zero children.
      await impl.commitAgentStep(parentChatId, AGENT, [{ type: "message", message: "Interrupted step" }], {
        changes: [],
        createdGadgets: [],
        createdWorktrees: [],
        addedBindings: [],
        worktreeCommits: [],
        blueprintMerges: [],
      });
      expect([...impl.storage.chatMeta.byListing.get(chatListingParentKey(parentChatId))]).toHaveLength(0);
    });
  });

  it("reports stopped immediately when SpawnedAgent.stop() runs while a queued RPC drain awaits model lookup", async () => {
    const id = env.TEST_OVERSEER.newUniqueId();
    const stub = env.TEST_OVERSEER.get(id);

    await runInDurableObject(stub, async (instance) => {
      const { impl } = initWorkspace(instance);
      const chatId = impl.nextChatId();
      const now = new Date("2026-12-15T10:00:00Z");
      impl.storage.chatMeta.put({
        id: chatId, title: "Pending Lookup RPC", started: now, lastActive: now,
        spawnerId: 9, spawnerName: "Worker", mode: "auto",
      });
      impl.storage.chatContext.put({
        chatId, bindings: {}, alwaysAvailableCapsuleIds: [],
        spawnerConfig: {
          spawnerId: 9, spawnerName: "Worker", creatorUserId: impl.ownerId!, modelId: "m", env: {},
        },
        lastAutomatedTaskSeq: 0,
      });
      impl.storage.chats.put({
        chatId, sequence: impl.nextChatSequence(chatId), timestamp: now,
        author: AGENT, type: "message", message: "Prior reply.",
      });
      const callId = impl.storage.nextAgentCallId.get();
      impl.storage.pendingAgentCalls.put({
        kind: "rpc", chatId, callId, methodName: "process", args: ["doc"], argsSummary: "[\"doc\"]",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      });
      impl.storage.nextAgentCallId.put(callId + 1);

      let releaseLookup!: () => void;
      const lookupGate = new Promise<void>(resolve => { releaseLookup = resolve; });
      const origWrapUserDo = impl.wrapUserDo.bind(impl);
      impl.wrapUserDo = ((rawUser: unknown) => {
        const wrapped = origWrapUserDo(rawUser as Parameters<typeof origWrapUserDo>[0]);
        return {
          ...wrapped,
          getChatContext: async () => {
            await lookupGate;
            return {
              profile: USER,
              aiModel: { id: "m", profile: AGENT, provider: "test", model: "m" },
            };
          },
        } as unknown as ReturnType<typeof origWrapUserDo>;
      }) as typeof impl.wrapUserDo;

      const drainPromise = impl.drainPendingAgentCalls(chatId);
      // Let drain enter the awaited getChatContext lookup while the RPC is still queued.
      await Promise.resolve();
      expect(impl.getSpawnedAgentOutcome(chatId).outcome).toEqual({ status: "running" });

      const handle = impl.restore({
        type: "spawnedAgent", chatId, chatToken: "tok-inflight-drain",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      }) as { stop: () => void };
      handle.stop();

      // Even while the old model lookup is still pending, getOutcome() must report "stopped".
      expect(impl.getSpawnedAgentOutcome(chatId).outcome).toEqual({ status: "stopped" });
      releaseLookup();
      await drainPromise;
      expect(impl.getSpawnedAgentOutcome(chatId).outcome).toEqual({ status: "stopped" });
    });
  });

  it("records stopped for a queued gadget task discarded during /compact without aborting compaction", async () => {
    const id = env.TEST_OVERSEER.newUniqueId();
    const stub = env.TEST_OVERSEER.get(id);

    await runInDurableObject(stub, async (instance) => {
      const { impl } = initWorkspace(instance);
      const chatId = impl.nextChatId();
      const t0 = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: chatId, title: "Compact Queued Stop", started: t0, lastActive: t0,
        spawnerId: 9, spawnerName: "Worker", mode: "auto", activeAgent: AGENT,
      });
      impl.storage.chatContext.put({
        chatId, bindings: {}, alwaysAvailableCapsuleIds: [],
        spawnerConfig: {
          spawnerId: 9, spawnerName: "Worker", creatorUserId: impl.ownerId!, modelId: "m", env: {},
        },
        lastAutomatedTaskSeq: 0,
      });
      impl.storage.chats.put({
        chatId, sequence: impl.nextChatSequence(chatId), timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Worker" }, type: "message",
        message: "Task 1", fromAgent: { label: "Worker" },
      });
      impl.storage.chats.put({
        chatId, sequence: impl.nextChatSequence(chatId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Task 1 finished.",
      });
      // Human triggers /compact (no humanTakeoverOutcome) while Gadget queues Task 2.
      impl.storage.chats.put({
        chatId, sequence: impl.nextChatSequence(chatId), timestamp: impl.getChatTimestamp(),
        author: USER, type: "slashCommand",
        request: { id: { builtin: true, commandId: "compact" }, args: "" },
      });
      impl.storage.activeAgents.put({
        chatId, initiator: USER, initiatorUserId: impl.ownerId!,
        modelId: "m", mode: "auto", callbackInitiated: false,
      });
      const callId = impl.storage.nextAgentCallId.get();
      impl.storage.pendingAgentCalls.put({
        kind: "text", chatId, callId, text: "Task 2",
        senderKind: "gadget", senderLabel: "Worker",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      });
      impl.storage.nextAgentCallId.put(callId + 1);

      expect(impl.getSpawnedAgentOutcome(chatId).outcome).toEqual({ status: "running" });
      const handle = impl.restore({
        type: "spawnedAgent", chatId, chatToken: "tok-compact-stop",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      }) as { stop: () => void };
      handle.stop();

      // Compaction must remain active, queued Task 2 must be discarded, and getOutcome() must
      // report "stopped" (not "idle" with Task 1's reply).
      expect(impl.storage.chatMeta.get(chatId)?.activeAgent).toBeDefined();
      expect(Array.from(impl.storage.pendingAgentCalls.list({ prefix: chatKeyPrefix(chatId) }))).toEqual([]);
      expect(impl.getSpawnedAgentOutcome(chatId).outcome).toEqual({ status: "stopped" });

      // Parent Stop cascading onto a delegated child running `/compact` with a queued peer message
      // must leave `/compact` running, discard the queued peer message, close delegation, and
      // report "stopped".
      const parentId = impl.nextChatId();
      const tParent = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: parentId, title: "Parent Stop Compact Child", started: tParent, lastActive: tParent,
        mode: "auto", activeAgent: AGENT,
      });
      const childId = impl.nextChatId();
      const tChild = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: childId, title: "Compacting Delegated Lane", started: tChild, lastActive: tChild,
        parentChatId: parentId, mode: "auto", activeAgent: AGENT,
      });
      impl.storage.chatContext.put({
        chatId: childId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: parentId, delegationId: "del-compact-stop",
          initiatorUserId: impl.ownerId!, initiatorModelId: "m",
        },
        lastAutomatedTaskSeq: 0,
      });
      impl.storage.chats.put({
        chatId: childId, sequence: impl.nextChatSequence(childId), timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Initial child result.",
      });
      impl.storage.chats.put({
        chatId: childId, sequence: impl.nextChatSequence(childId), timestamp: impl.getChatTimestamp(),
        author: USER, type: "slashCommand",
        request: { id: { builtin: true, commandId: "compact" }, args: "" },
      });
      impl.storage.activeAgents.put({
        chatId: childId, initiator: USER, initiatorUserId: impl.ownerId!,
        modelId: "m", mode: "auto", callbackInitiated: false,
      });
      const peerCallId = impl.storage.nextAgentCallId.get();
      impl.storage.pendingAgentCalls.put({
        kind: "text", chatId: childId, callId: peerCallId, text: "Queued sibling message",
        senderKind: "agent", senderChatId: 999, senderLabel: "Sibling",
        delegationId: "del-compact-stop", initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      });
      impl.storage.nextAgentCallId.put(peerCallId + 1);

      impl.cancelAgent(parentId);
      expect(impl.storage.chatMeta.get(childId)?.activeAgent).toBeDefined();
      expect(Array.from(impl.storage.pendingAgentCalls.list({ prefix: chatKeyPrefix(childId) }))).toEqual([]);
      expect(impl.storage.chatContext.get(childId)?.delegationClosed).toBe(true);
      expect(impl.getSpawnedAgentOutcome(childId).outcome).toEqual({
        status: "stopped",
        lastReply: "Initial child result.",
      });

      // Running `/compact` on an already-idle lane (even if compaction fails with an error) must
      // NOT advance the task-relevant observation sequence or trigger hasUnobservedTaskTransition().
      const idleCompactId = impl.nextChatId();
      const tIdle = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: idleCompactId, title: "Idle Compact Watermark", started: tIdle, lastActive: tIdle,
        parentChatId: parentId, mode: "auto",
      });
      impl.storage.chatContext.put({
        chatId: idleCompactId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: parentId, delegationId: "del-idle-compact",
          initiatorUserId: impl.ownerId!, initiatorModelId: "m",
        },
        lastAutomatedTaskSeq: 0,
      });
      impl.storage.chats.put({
        chatId: idleCompactId, sequence: impl.nextChatSequence(idleCompactId),
        timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" },
        type: "message", message: "Do work.", fromAgent: { label: "Parent" },
      });
      const replySeq = impl.nextChatSequence(idleCompactId);
      impl.storage.chats.put({
        chatId: idleCompactId, sequence: replySeq, timestamp: impl.getChatTimestamp(),
        author: AGENT, type: "message", message: "Completed work.",
      });
      const beforeCompact = impl.getSpawnedAgentOutcome(idleCompactId);
      expect(beforeCompact).toEqual({
        outcome: { status: "idle", lastReply: "Completed work." },
        sequence: replySeq,
      });

      impl.storage.chats.put({
        chatId: idleCompactId, sequence: impl.nextChatSequence(idleCompactId),
        timestamp: impl.getChatTimestamp(), author: USER, type: "slashCommand",
        request: { id: { builtin: true, commandId: "compact" }, args: "" },
      });
      const afterCompactCmd = impl.getSpawnedAgentOutcome(idleCompactId);
      expect(afterCompactCmd).toEqual(beforeCompact);
      expect(hasUnobservedTaskTransition({
        chatId: idleCompactId, token: "tok-idle-compact", title: "Idle Compact Watermark",
        taskStartSeq: 0,
        lastObserved: {
          sequence: beforeCompact.sequence,
          disposition: beforeCompact.outcome.status,
        },
      }, afterCompactCmd)).toBe(false);

      impl.storage.chats.put({
        chatId: idleCompactId, sequence: impl.nextChatSequence(idleCompactId),
        timestamp: impl.getChatTimestamp(), author: AGENT, type: "error",
        message: "Compaction failed.",
      });
      expect(impl.getSpawnedAgentOutcome(idleCompactId)).toEqual(beforeCompact);

      // A subsequent peer wake that fails AFTER an older `/compact` must NOT have its failure or
      // observation watermark erased by the earlier `/compact`.
      impl.storage.chats.put({
        chatId: idleCompactId, sequence: impl.nextChatSequence(idleCompactId),
        timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Sibling" },
        type: "message", message: "Peer follow-up", fromAgent: { chatId: 999, label: "Sibling" },
      });
      const peerFailSeq = impl.nextChatSequence(idleCompactId);
      impl.storage.chats.put({
        chatId: idleCompactId, sequence: peerFailSeq,
        timestamp: impl.getChatTimestamp(), author: AGENT, type: "error",
        message: "Peer wake model lookup failed.",
      });
      expect(impl.getSpawnedAgentOutcome(idleCompactId)).toEqual({
        outcome: {
          status: "failed",
          error: "Peer wake model lookup failed.",
          lastReply: "Completed work.",
        },
        sequence: peerFailSeq,
      });

      // When a delegated peer wake exhausts lookup retries AFTER `/compact`, drain exhaustion must
      // materialize the queued peer prompt before posting `resume_exhausted` so the failure stays
      // visible past `/compact` instead of falling back to the pre-compact `idle` reply.
      const wakeExhaustId = impl.nextChatId();
      const tExhaust = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: wakeExhaustId, title: "Post-Compact Exhaust", started: tExhaust, lastActive: tExhaust,
        parentChatId: parentId, mode: "auto",
      });
      impl.storage.chatContext.put({
        chatId: wakeExhaustId, bindings: {}, alwaysAvailableCapsuleIds: [],
        delegation: {
          parentChatId: parentId, delegationId: "del-post-compact-exhaust",
          initiatorUserId: impl.ownerId!, initiatorModelId: "m",
        },
        lastAutomatedTaskSeq: 0,
      });
      impl.storage.chats.put({
        chatId: wakeExhaustId, sequence: impl.nextChatSequence(wakeExhaustId),
        timestamp: impl.getChatTimestamp(),
        author: { type: "gadget", id: USER.id, name: "Parent" },
        type: "message", message: "First pass", fromAgent: { label: "Parent" },
      });
      impl.storage.chats.put({
        chatId: wakeExhaustId, sequence: impl.nextChatSequence(wakeExhaustId),
        timestamp: impl.getChatTimestamp(), author: AGENT, type: "message",
        message: "First pass done.",
      });
      impl.storage.chats.put({
        chatId: wakeExhaustId, sequence: impl.nextChatSequence(wakeExhaustId),
        timestamp: impl.getChatTimestamp(), author: USER, type: "slashCommand",
        request: { id: { builtin: true, commandId: "compact" }, args: "" },
      });
      // Queue a peer message and force getChatContext() to fail past AGENT_RESUME_MAX_ATTEMPTS.
      impl.storage.pendingAgentCalls.put({
        chatId: wakeExhaustId,
        callId: 1,
        kind: "text",
        text: "Follow-up after compact",
        senderKind: "agent",
        senderChatId: 999,
        senderLabel: "Sibling",
        sentAt: impl.getChatTimestamp(),
        initiatorUserId: impl.ownerId!,
        initiatorModelId: "m",
      });
      const origGetUserStub = (impl as unknown as {
        users: { idFromString: (id: string) => unknown; get: (id: unknown) => unknown };
      }).users.get;
      (impl as unknown as {
        users: { get: (id: unknown) => unknown };
      }).users.get = () => ({
        getChatContext: async () => { throw new Error("User DO unavailable"); },
      });
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          await impl.drainPendingAgentCalls(wakeExhaustId);
        }
      } finally {
        (impl as unknown as { users: { get: typeof origGetUserStub } }).users.get = origGetUserStub;
      }
      const afterExhaust = impl.getSpawnedAgentOutcome(wakeExhaustId);
      expect(afterExhaust.outcome).toEqual({
        status: "failed",
        error: expect.stringContaining("Failed to wake delegated agent after 4 attempts"),
        lastReply: "First pass done.",
      });
      const exhaustMessages = Array.from(
          impl.storage.chats.list({ prefix: chatKeyPrefix(wakeExhaustId) }));
      expect(exhaustMessages.some(
          m => m.type === "message" && m.message === "Follow-up after compact")).toBe(true);
    });
  });

  it("skips deletion-fenced chats in alarm recovery (#resumeInterruptedAgents) and runnable call checks", async () => {
    const id = env.TEST_OVERSEER.newUniqueId();
    const stub = env.TEST_OVERSEER.get(id);

    await runInDurableObject(stub, async (instance) => {
      const { impl } = initWorkspace(instance);
      const fencedActiveId = impl.nextChatId();
      const fencedLegacyId = impl.nextChatId();
      const fencedQueuedId = impl.nextChatId();
      const t1 = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: fencedActiveId, title: "Fenced Active", started: t1, lastActive: t1,
        mode: "auto", activeAgent: AGENT,
      });
      impl.storage.activeAgents.put({
        chatId: fencedActiveId, initiator: USER, initiatorUserId: impl.ownerId!,
        modelId: "m", mode: "auto", callbackInitiated: false,
      });
      const t2 = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: fencedLegacyId, title: "Fenced Legacy", started: t2, lastActive: t2,
        mode: "auto", activeAgent: AGENT,
      });
      const t3 = impl.getChatTimestamp();
      impl.storage.chatMeta.put({
        id: fencedQueuedId, title: "Fenced Queued", started: t3, lastActive: t3, mode: "auto",
      });
      impl.storage.pendingAgentCalls.put({
        kind: "text", chatId: fencedQueuedId, callId: 1, text: "Queued",
        senderKind: "gadget", senderLabel: "Worker",
        initiatorUserId: impl.ownerId!, initiatorModelId: "m",
      });

      impl.markChatDeleting(fencedActiveId);
      impl.markChatDeleting(fencedLegacyId);
      impl.markChatDeleting(fencedQueuedId);
      try {
        expect(impl.hasRunnablePendingAgentCalls(fencedQueuedId)).toBe(false);
        await impl.runAlarmTasks();
        // Neither fenced chat may be resumed or have its activeAgent cleared with a restart error.
        expect(impl.storage.chatMeta.get(fencedActiveId)?.activeAgent).toBeDefined();
        expect(impl.storage.chatMeta.get(fencedLegacyId)?.activeAgent).toBeDefined();
        expect(Array.from(impl.storage.chats.list({ prefix: chatKeyPrefix(fencedLegacyId) }))).toEqual([]);
        expect(Array.from(impl.storage.pendingAgentCalls.list({ prefix: chatKeyPrefix(fencedQueuedId) }))).toHaveLength(1);
      } finally {
        impl.unmarkChatDeleting(fencedActiveId);
        impl.unmarkChatDeleting(fencedLegacyId);
        impl.unmarkChatDeleting(fencedQueuedId);
      }
    });
  });
});
