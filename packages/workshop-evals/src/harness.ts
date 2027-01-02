import type { AgentTurnResult, Connection } from "@gadgets/integration-tests/agent-session";
import type { AiChatMessage, AiChatMetadata } from "@gadgets/workshop-shared/api";
import {
  attachHarnessRunToError, createHarness, normalizeHarnessRun, type JsonValue,
  type TranscriptEvent,
} from "vitest-evals";
import { EVAL_AGENT_BUDGET_MS, EVAL_VERIFICATION_BUDGET_MS } from "./budgets.js";
import { resolveEvalModel, type EvalIdentity } from "./config.js";
import {
  usesThings, type EvalCheck, type EvalRunInput, type EvalRunOutput, type EvalTask,
  type EvalTurnResult,
} from "./task.js";
import { measureHistory, toTranscriptEvents } from "./transcript.js";
import {
  addSkills, messageOptions, openLocalEvalTarget, type LocalEvalTarget, type LocalModelAccess,
} from "./target.js";
import { EvalVerifier, SubagentSnapshotError } from "./verifier.js";

class EvalDeadlineError extends Error {}

function chatQuiescenceSignature(chats: readonly AiChatMetadata[]): string {
  return chats.toSorted((a, b) => a.id - b.id).map(chat =>
    `${chat.id}:${chat.lastActive.getTime()}:${chat.activeAgent ? 1 : 0}`).join(",");
}

async function stopAndSettleAllChats(
    session: {
      listChats(): Promise<AiChatMetadata[]>;
      settleChat(chatId: number, options: { stop: boolean; timeoutMs: number }): Promise<void>;
    },
    parentChatId: number,
    stopDeadline: number,
    cause: unknown,
    signal?: AbortSignal): Promise<AiChatMetadata[]> {
  let tracked = await beforeDeadline(
      () => session.listChats(), stopDeadline,
      "Timed-out chat discovery exceeded stop deadline", signal);
  for (;;) {
    const remaining = stopDeadline - Date.now();
    if (remaining <= 0) {
      throw new Error("Timed-out parent and child chats did not settle", { cause });
    }
    const beforeStop = chatQuiescenceSignature(tracked);
    const anyActive = tracked.some(chat => chat.activeAgent !== undefined);
    await beforeDeadline(
        () => Promise.all(tracked.map(chat => session.settleChat(chat.id, {
          stop: chat.activeAgent !== undefined || chat.id === parentChatId,
          timeoutMs: Math.max(1, stopDeadline - Date.now()) + 1_000,
        }))),
        stopDeadline,
        "Timed-out parent and child chats did not settle", signal);
    const nextAll = await beforeDeadline(
        () => session.listChats(), stopDeadline,
        "Timed-out chat discovery exceeded stop deadline", signal);
    const afterStop = chatQuiescenceSignature(nextAll);
    const stillRunning = nextAll.some(chat => chat.activeAgent !== undefined);
    tracked = nextAll;
    if (!stillRunning && !anyActive && afterStop === beforeStop) return tracked;
    if (stillRunning && afterStop === beforeStop) {
      throw new Error("Timed-out chats remained active after stop", { cause });
    }
  }
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new EvalDeadlineError(message)), timeoutMs);
  expired.promise.catch(() => {});
  operation.catch(() => {});
  try {
    return await Promise.race([operation, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function beforeDeadline<T>(
    start: () => Promise<T>, deadline: number, message: string,
    signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new EvalDeadlineError("Eval run was cancelled");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new EvalDeadlineError(message);
  const operation = withTimeout(start(), remaining, message);
  if (signal === undefined) return operation;
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(new EvalDeadlineError("Eval run was cancelled"));
  signal.addEventListener("abort", onAbort, { once: true });
  aborted.promise.catch(() => {});
  try {
    return await Promise.race([operation, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Run one real Workshop task and retain its functional result and trajectory. */
export function createWorkshopHarness(
    task: EvalTask, access: LocalModelAccess, identity: EvalIdentity) {
  return createHarness<EvalRunInput, EvalRunOutput>({
    name: "workshop-agent",
    run: async ({ input, signal }) => {
      const turns: EvalTurnResult[] = [];
      let history: AiChatMessage[] = [];
      let usage: AgentTurnResult["usage"] = {};
      let opened: LocalEvalTarget | undefined;
      let runError: Error | undefined;
      let subagentSnapshotError: Error | undefined;
      let cleanupError: Error | undefined;
      let unrecordedPrompt: string | undefined;
      const model = resolveEvalModel(input.model);

      try {
        const agentTurnBudget = Math.floor(EVAL_AGENT_BUDGET_MS / task.turns.length);
        const verificationBudget = Math.floor(EVAL_VERIFICATION_BUDGET_MS / task.turns.length);
        const things = usesThings(task) ? new Map<string, Connection>() : undefined;
        opened = await openLocalEvalTarget(
            access, model, agentTurnBudget, task.modelSettings, things !== undefined, task.chatMode);

        for (const turn of task.turns) {
          if (turn.skills !== undefined) await addSkills(opened.session, turn.skills);
          if (turn.gadgets !== undefined) {
            for (const gadget of turn.gadgets) {
              await opened.session.seedGadget(gadget.title, gadget.files, gadget.bindingName);
            }
          }
          const message = things && await messageOptions(opened.session, turn, things);
          const turnStartedAt = Date.now();
          const previousSequence = history.at(-1)?.sequence ?? -1;
          unrecordedPrompt = turn.prompt;
          const running = opened.session.runTurn(turn.prompt, {
            timeoutMs: agentTurnBudget,
            signal,
            ...(message ? { message } : {}),
          });
          let result = await withTimeout(
              running, agentTurnBudget + verificationBudget,
              "Agent turn and canonical snapshot exceeded their time budget");
          let parentContinuationCostSettled = true;
          // Discover child chats under a separate snapshot budget first so a completed solo run
          // whose snapshot crossed turnStartedAt + agentTurnBudget never becomes an AgentTimeout.
          const turnParentChatId = result.history.at(0)?.chatId;
          const settleSession = opened.session;
          if (result.outcome.status === "completed" && !signal?.aborted &&
              turnParentChatId !== undefined && typeof settleSession.settleChat === "function") {
            const discoveryDeadline = Date.now() + 10_000;
            const initialChats = await beforeDeadline(
                () => settleSession.listChats(), discoveryDeadline,
                "Delegated chat discovery timed out", signal);
            if (initialChats.some(chat => chat.id !== turnParentChatId)) {
              const continuationDeadline = turnStartedAt + agentTurnBudget;
              // Fixed one-shot snapshot window for verifying already-idle chats; never renewed on
              // subsequent passes, and once any continuation activity is observed the strict agent
              // turn deadline governs all remaining passes.
              const fixedIdleCheckDeadline = Math.max(continuationDeadline, Date.now() + 10_000);
              const innerTimeoutPaddingMs = 5_000;
              let continuationSettled = false;
              let sawContinuationWork = initialChats.some(chat => chat.activeAgent !== undefined);
              let passStartedWithActive = sawContinuationWork;
              let continuationPhase: "settle" | "list" = "settle";
              try {
                let tracked = initialChats;
                let quiescent = false;
                while (!quiescent) {
                  const hasActive = tracked.some(chat => chat.activeAgent !== undefined);
                  passStartedWithActive = hasActive;
                  if (hasActive) sawContinuationWork = true;
                  const passDeadline = sawContinuationWork
                    ? continuationDeadline
                    : fixedIdleCheckDeadline;
                  if (passDeadline - Date.now() <= 0) {
                    throw new EvalDeadlineError(
                        "Delegated parent and child chats did not settle within the turn budget");
                  }
                  const beforeSig = chatQuiescenceSignature(tracked);
                  // Keep beforeDeadline as the single deadline owner so timeout expiry always
                  // surfaces EvalDeadlineError rather than a competing inner Error.
                  continuationPhase = "settle";
                  await beforeDeadline(
                      () => Promise.all(tracked.map(chat => settleSession.settleChat!(chat.id, {
                        stop: false,
                        timeoutMs: Math.max(1, passDeadline - Date.now()) + innerTimeoutPaddingMs,
                      }))),
                      passDeadline,
                      "Delegated parent and child chats did not settle within the turn budget",
                      signal);
                  continuationPhase = "list";
                  const listDeadline = Math.min(passDeadline, Date.now() + 10_000);
                  let next: AiChatMetadata[];
                  try {
                    next = await beforeDeadline(
                        () => settleSession.listChats(), listDeadline,
                        "Delegated chat discovery exceeded the list deadline", signal);
                  } catch (listErr) {
                    // A transient post-settle listChats() stall should retry once inside the
                    // remaining pass/turn budget instead of aborting a healthy run.
                    const retryCeiling = Math.max(passDeadline, continuationDeadline);
                    if (listErr instanceof EvalDeadlineError && !signal?.aborted &&
                        Date.now() < retryCeiling) {
                      next = await beforeDeadline(
                          () => settleSession.listChats(),
                          Math.min(retryCeiling, Date.now() + 5_000),
                          "Retrying delegated chat discovery after transient list stall",
                          signal);
                      if (next.some(chat => chat.activeAgent !== undefined)) {
                        sawContinuationWork = true;
                        tracked = next;
                        continue;
                      }
                    } else {
                      throw listErr;
                    }
                  }
                  const afterSig = chatQuiescenceSignature(next);
                  const stillActive = next.some(chat => chat.activeAgent !== undefined);
                  tracked = next;
                  // Gateway cost charges advance lastActive on an idle chat without starting an
                  // agent turn; only switch to the strict agent deadline when an agent is actually
                  // active, while still repeating the idle check under fixedIdleCheckDeadline.
                  if (stillActive) sawContinuationWork = true;
                  if (stillActive && afterSig === beforeSig) {
                    throw new EvalDeadlineError(
                        "Delegated chats remained active without progress while settling");
                  }
                  if (!stillActive && !hasActive && afterSig === beforeSig) {
                    quiescent = true;
                  }
                }
                continuationSettled = true;
              } catch (error) {
                // Distinguish a genuine agent timeout from an RPC stall: only assume AgentTimeout
                // without probing when the stalled settle pass actually started with an active
                // agent. If all chats were idle when the stalled pass started (or the stall hit
                // listChats() after settleChat() returned), probe live chat status first.
                let isAgentContinuationTimeout =
                    passStartedWithActive && continuationPhase === "settle" &&
                    Date.now() >= continuationDeadline;
                if (error instanceof EvalDeadlineError && !signal?.aborted &&
                    !isAgentContinuationTimeout && Date.now() >= continuationDeadline) {
                  try {
                    const probe = await beforeDeadline(
                        () => settleSession.listChats(),
                        Date.now() + 5_000,
                        "Checking active chat status after settle/list timeout",
                        signal);
                    if (probe.some(chat => chat.activeAgent !== undefined)) {
                      isAgentContinuationTimeout = true;
                    }
                  } catch {
                    // Probe failed too; keep classifying as infrastructure failure below.
                  }
                }
                if (error instanceof EvalDeadlineError && !signal?.aborted &&
                    !isAgentContinuationTimeout) {
                  // Idle discovery or quiescence verification stalled with no active agent work
                  // observed: report an infrastructure failure rather than a cacheable AgentTimeout.
                  subagentSnapshotError = error;
                } else if (error instanceof EvalDeadlineError && !signal?.aborted) {
                  const timedOutOutcome = {
                    status: "timedOut" as const,
                    phase: "agent" as const,
                    limitMs: agentTurnBudget,
                    message: error.message,
                  };
                  try {
                    await stopAndSettleAllChats(
                        settleSession, turnParentChatId, Date.now() + 10_000, error, signal);
                    if (typeof settleSession.refreshTurnSnapshot === "function") {
                      result = await beforeDeadline(
                          () => settleSession.refreshTurnSnapshot!(
                              previousSequence, 11_000, timedOutOutcome),
                          Date.now() + 10_000,
                          "Timed-out parent snapshot exceeded stop deadline", signal);
                    } else {
                      result = { ...result, outcome: timedOutOutcome };
                    }
                  } catch (snapshotErr) {
                    subagentSnapshotError = snapshotErr instanceof Error
                      ? snapshotErr
                      : new Error(String(snapshotErr));
                    result = { ...result, outcome: timedOutOutcome };
                  }
                } else {
                  throw error;
                }
              }

              // Post-settle canonical snapshot refresh runs outside the AgentTimeout catch so a
              // stalled snapshot RPC after all chats settled becomes SubagentSnapshotError (infra),
              // never a cacheable AgentTimeout.
              if (continuationSettled) {
                const refreshDeadline = Date.now() + 10_000;
                try {
                  const refreshed = typeof settleSession.refreshTurnSnapshot === "function"
                    ? await beforeDeadline(
                        () => settleSession.refreshTurnSnapshot!(
                            previousSequence,
                            Math.max(1, refreshDeadline - Date.now()) + innerTimeoutPaddingMs),
                        refreshDeadline,
                        "Refreshing delegated turn snapshot exceeded its time budget", signal)
                    : null;
                  const previousHistoryLen = result.history.length;
                  if (refreshed !== null) {
                    result = {
                      ...refreshed,
                      usage: { ...result.usage, ...refreshed.usage },
                    };
                  } else {
                    const refreshedHistory = await beforeDeadline(
                        () => settleSession.getChatHistory(turnParentChatId), refreshDeadline,
                        "Refreshing delegated parent history exceeded its time budget", signal);
                    if (refreshedHistory.length > result.history.length) {
                      const newErr = refreshedHistory
                          .filter(m => m.sequence > previousSequence)
                          .find(m => m.type === "error");
                      result = {
                        ...result,
                        history: refreshedHistory,
                        ...(newErr !== undefined
                          ? {
                              outcome: {
                                status: "error" as const,
                                message: newErr.message,
                                ...(newErr.code !== undefined ? { code: newErr.code } : {}),
                              },
                            }
                          : {}),
                      };
                    }
                  }
                  const parentModelSteps = result.history.filter(
                      m => m.type === "message" && m.author.type === "agent").length;
                  if (parentModelSteps > 0 && result.history.length > previousHistoryLen &&
                      typeof settleSession.waitForChatCostAccounting === "function") {
                    const costDeadline = Date.now() + 10_000;
                    try {
                      const costResult = await beforeDeadline(
                          () => settleSession.waitForChatCostAccounting!(
                              turnParentChatId, parentModelSteps),
                          costDeadline,
                          "Parent continuation cost accounting timed out", signal);
                      parentContinuationCostSettled = costResult.settled;
                      if (costResult.settled && costResult.metadata !== undefined) {
                        result = {
                          ...result,
                          usage: {
                            ...result.usage,
                            ...(costResult.metadata.totalCost !== undefined
                              ? { observedCumulativeChatCostUsd: costResult.metadata.totalCost } : {}),
                            ...(costResult.metadata.promptTokens !== undefined
                              ? { cumulativePromptTokens: costResult.metadata.promptTokens } : {}),
                            ...(costResult.metadata.cacheReadTokens !== undefined
                              ? { cumulativeCacheReadTokens: costResult.metadata.cacheReadTokens } : {}),
                            ...(costResult.metadata.cacheWriteTokens !== undefined
                              ? { cumulativeCacheWriteTokens: costResult.metadata.cacheWriteTokens } : {}),
                          },
                        };
                      }
                    } catch {
                      parentContinuationCostSettled = false;
                    }
                  }
                  if (!parentContinuationCostSettled) {
                    const { observedCumulativeChatCostUsd: _omitted, ...restUsage } = result.usage;
                    result = { ...result, usage: restUsage };
                  }
                } catch (snapshotErr) {
                  subagentSnapshotError = snapshotErr instanceof Error
                    ? snapshotErr
                    : new Error(String(snapshotErr));
                }
              }
            }
          }
          if (subagentSnapshotError !== undefined) {
            if (result.history.length > 0) {
              history = result.history;
            }
            if (result.history.some(message =>
              message.sequence > previousSequence && message.type === "message" &&
              message.author.type === "user" && message.message === turn.prompt)) {
              unrecordedPrompt = undefined;
            }
            usage = { ...usage, ...result.usage };
            break;
          }

          const turnWallMs = Date.now() - turnStartedAt;
          if (result.history.some(message =>
            message.sequence > previousSequence && message.type === "message" &&
            message.author.type === "user" && message.message === turn.prompt)) {
            unrecordedPrompt = undefined;
          }
          if (result.history.length > 0) history = result.history;
          // Cost, token totals and steps cover the whole chat so far, so a turn that reports none
          // keeps the last ones. The last step's tokens are the turn's own.
          const { lastStepTokens: _, ...totals } = usage;
          usage = parentContinuationCostSettled
            ? { ...totals, ...result.usage }
            : (() => {
                const merged = { ...totals, ...result.usage };
                delete merged.observedCumulativeChatCostUsd;
                return merged;
              })();
          const verificationStartedAt = Date.now();
          const verificationDeadline = verificationStartedAt + verificationBudget;
          if (result.outcome.status !== "completed" || signal?.aborted) {
            runError = new EvalDeadlineError(
                result.outcome.status === "completed"
                  ? "Eval run was cancelled"
                  : result.outcome.message);
            turns.push({
              outcome: result.outcome,
              checks: [],
              turnWallMs,
              verificationWallMs: 0,
            });
            break;
          }

          const messages = result.history.filter(message => message.sequence > previousSequence);
          const verifier = new EvalVerifier(opened.session, result.workpieces, messages, result);
          let checks: EvalCheck[];
          try {
            checks = await beforeDeadline(
                () => verifier.collect(turn.verify), verificationDeadline,
                "Eval verification exceeded its time budget", signal);
          } catch (error) {
            checks = [...verifier.results(), {
              id: "verifier.incomplete",
              pass: false,
              evidence: error instanceof Error ? error.message : String(error),
            }];
            turns.push({
              outcome: result.outcome,
              checks,
              turnWallMs,
              verificationWallMs: Date.now() - verificationStartedAt,
            });
            throw error;
          }

          if (checks.some(check => !check.pass)) {
            turns.push({
              outcome: result.outcome,
              checks,
              turnWallMs,
              verificationWallMs: Date.now() - verificationStartedAt,
            });
            break;
          }

          const verifyAfterAccept = turn.verifyAfterAccept;
          if (result.outcome.status === "completed" && verifyAfterAccept !== undefined) {
            const hasChangesToReload = result.history.some(message =>
              message.sequence > previousSequence && message.type === "changes");
            if (!hasChangesToReload) {
              checks.push({
                id: "accept.no-changes",
                pass: false,
                evidence: "Post-accept verification requires a new code change to reload.",
              });
              turns.push({
                outcome: result.outcome,
                checks,
                turnWallMs,
                verificationWallMs: Date.now() - verificationStartedAt,
              });
              break;
            }
            const session = opened.session;
            try {
              await beforeDeadline(
                  () => session.acceptChanges(), verificationDeadline,
                  "Accepting verified agent changes exceeded its time budget", signal);
            } catch (error) {
              checks.push({
                id: "accept.failed",
                pass: false,
                evidence: error instanceof Error ? error.message : String(error),
              });
              turns.push({
                outcome: result.outcome,
                checks,
                turnWallMs,
                verificationWallMs: Date.now() - verificationStartedAt,
              });
              throw error;
            }

            const afterAccept = new EvalVerifier(session, result.workpieces, messages, result);
            try {
              checks.push(...await beforeDeadline(
                  () => afterAccept.collect(verifyAfterAccept), verificationDeadline,
                  "Post-accept verification exceeded its time budget", signal));
            } catch (error) {
              checks.push(...afterAccept.results(), {
                id: "post-accept-verifier.incomplete",
                pass: false,
                evidence: error instanceof Error ? error.message : String(error),
              });
              turns.push({
                outcome: result.outcome,
                checks,
                turnWallMs,
                verificationWallMs: Date.now() - verificationStartedAt,
              });
              throw error;
            }
          }

          turns.push({
            outcome: result.outcome,
            checks,
            turnWallMs,
            verificationWallMs: Date.now() - verificationStartedAt,
          });
          if (result.outcome.status !== "completed") break;
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (err instanceof SubagentSnapshotError) {
          subagentSnapshotError ??= err;
        } else {
          runError = err;
        }
      }

      const childSnapshots: Array<{
        chat: AiChatMetadata;
        history: AiChatMessage[];
        costSettled: boolean;
      }> = [];
      if (opened !== undefined) {
        const session = opened.session;
        const parentChatId = history[0]?.chatId;
        if (parentChatId !== undefined) {
          try {
            // Phase 1 (mandatory): settle every child chat through active turns and callback
            // drains, re-verify none is still active, and read final histories.
            await withTimeout((async () => {
              const childSignature = (chats: readonly AiChatMetadata[]): string =>
                chats.map(chat =>
                  `${chat.id}:${chat.lastActive.getTime()}:${chat.activeAgent ? 1 : 0}`).join(",");
              const listChildren = async (): Promise<AiChatMetadata[]> =>
                (await session.listChats())
                    .filter(chat => chat.id !== parentChatId)
                    .toSorted((a, b) => a.id - b.id);

              let childChats = await listChildren();
              if (childChats.length > 0) {
                const parentTimedOut = turns.some(turn => turn.outcome.status === "timedOut");
                if (typeof session.settleChat !== "function") {
                  const stillRunning = childChats.find(chat => chat.activeAgent !== undefined);
                  if (stillRunning !== undefined) {
                    throw new Error(
                        `Subagent chat #${stillRunning.id} was still active during snapshot`);
                  }
                } else if (parentTimedOut) {
                  // When runTurn() itself timed out, stop and settle both parent and children
                  // together and refresh the parent history so late callbacks into the parent are
                  // captured while preserving the timedOut outcome. Parent cost accounting runs
                  // in Phase 2 (best-effort) so a slow Gateway charge cannot fail Phase 1.
                  const allSettled = await stopAndSettleAllChats(
                      session, parentChatId, Date.now() + 10_000, runError, signal);
                  childChats = allSettled
                      .filter(chat => chat.id !== parentChatId)
                      .toSorted((a, b) => a.id - b.id);
                  const refreshedParentHistory = await session.getChatHistory(parentChatId);
                  if (refreshedParentHistory.length > history.length) {
                    history = refreshedParentHistory;
                  }
                  const settledParent = allSettled.find(chat => chat.id === parentChatId);
                  if (settledParent !== undefined) {
                    usage = {
                      ...usage,
                      ...(settledParent.promptTokens !== undefined
                        ? { cumulativePromptTokens: settledParent.promptTokens } : {}),
                      ...(settledParent.cacheReadTokens !== undefined
                        ? { cumulativeCacheReadTokens: settledParent.cacheReadTokens } : {}),
                      ...(settledParent.cacheWriteTokens !== undefined
                        ? { cumulativeCacheWriteTokens: settledParent.cacheWriteTokens } : {}),
                    };
                  }
                } else {
                  // Repeat bounded settle passes until the child set and activity stop changing, so
                  // a callback sent by chat B to chat A after A's first wait is also settled.
                  const settleDeadline = Date.now() + 10_000;
                  let settled = false;
                  while (!settled) {
                    const remainingMs = settleDeadline - Date.now();
                    if (remainingMs <= 0) {
                      throw new Error(
                          "Subagent chats did not reach quiescence before snapshot timeout");
                    }
                    const beforeSig = childSignature(childChats);
                    const hadActive = childChats.some(chat => chat.activeAgent !== undefined);
                    await Promise.all(childChats.map(chat => session.settleChat!(chat.id, {
                      stop: chat.activeAgent !== undefined,
                      timeoutMs: remainingMs,
                    })));
                    const nextChildren = await listChildren();
                    const afterSig = childSignature(nextChildren);
                    const stillActive = nextChildren.find(chat => chat.activeAgent !== undefined);
                    childChats = nextChildren;
                    if (stillActive !== undefined && afterSig === beforeSig) {
                      throw new Error(
                          `Subagent chat #${stillActive.id} remained active after settle during snapshot`);
                    }
                    if (stillActive === undefined && !hadActive && afterSig === beforeSig) {
                      settled = true;
                    }
                  }
                }
              }

              const childHistories = await Promise.all(
                  childChats.map(chat => session.getChatHistory(chat.id)));
              childChats.forEach((chat, index) => {
                const childHistory = childHistories[index];
                if (childHistory !== undefined) {
                  childSnapshots.push({
                    chat,
                    history: childHistory,
                    costSettled: measureHistory(childHistory).modelTurns <= 0,
                  });
                }
              });
            })(), 15_000, "Reading subagent chat snapshots timed out");

            // Phase 2 (best-effort, separate budget): wait for Gateway cost accounting on active
            // children and on the parent whenever children ran or the parent timed out, so pending
            // charges omit aggregate cost instead of publishing a partial trial total.
            const parentTimedOut = turns.some(turn => turn.outcome.status === "timedOut");
            if (parentTimedOut || childSnapshots.length > 0) {
              const parentSteps = measureHistory(history).modelTurns;
              if (parentSteps > 0) {
                if (typeof session.waitForChatCostAccounting === "function") {
                  try {
                    const waitedParent = await withTimeout(
                        session.waitForChatCostAccounting(parentChatId, parentSteps),
                        10_000, "Waiting for timed-out parent cost accounting timed out");
                    if (waitedParent.settled && waitedParent.metadata?.totalCost !== undefined) {
                      usage = {
                        ...usage,
                        observedCumulativeChatCostUsd: waitedParent.metadata.totalCost,
                      };
                    } else if (!waitedParent.settled) {
                      const { observedCumulativeChatCostUsd: _omitted, ...restUsage } = usage;
                      usage = restUsage;
                    }
                  } catch {
                    const { observedCumulativeChatCostUsd: _omitted, ...restUsage } = usage;
                    usage = restUsage;
                  }
                } else if (childSnapshots.length > 0) {
                  const { observedCumulativeChatCostUsd: _omitted, ...restUsage } = usage;
                  usage = restUsage;
                }
              }
            }
            if (childSnapshots.length > 0 &&
                typeof session.waitForChatCostAccounting === "function") {
              await Promise.all(childSnapshots.map(async snapshot => {
                if (snapshot.costSettled) return;
                const modelTurns = measureHistory(snapshot.history).modelTurns;
                try {
                  const waited = await withTimeout(
                      session.waitForChatCostAccounting(snapshot.chat.id, modelTurns),
                      10_000, "Waiting for subagent cost accounting timed out");
                  if (waited.metadata !== undefined) snapshot.chat = waited.metadata;
                  snapshot.costSettled = waited.settled;
                } catch {
                  snapshot.costSettled = false;
                }
              }));
            }
          } catch (error) {
            // Discard partial snapshots and mark the trial as an infrastructure failure while
            // preserving any earlier runError.
            childSnapshots.length = 0;
            subagentSnapshotError ??= error instanceof Error ? error : new Error(String(error));
          }

        }
        try {
          await opened[Symbol.asyncDispose]();
        } catch (error) {
          cleanupError = error instanceof Error ? error : new Error(String(error));
        }
      }

      // Roll subagent chats into trial metrics, usage, transcript, and errors so offloading work
      // into child lanes never makes a trial look cheaper or drops child trajectories from reports.
      const metrics = childSnapshots.reduce((acc, { history: childHistory }) => {
        const child = measureHistory(childHistory);
        return {
          modelTurns: acc.modelTurns + child.modelTurns,
          toolCalls: acc.toolCalls + child.toolCalls,
          toolErrors: acc.toolErrors + child.toolErrors,
        };
      }, measureHistory(history));
      const checks = turns.flatMap(turn => turn.checks);
      const success = runError === undefined && subagentSnapshotError === undefined &&
        cleanupError === undefined &&
        turns.length === task.turns.length &&
        turns.every(turn => turn.outcome.status === "completed") &&
        checks.length > 0 && checks.every(check => check.pass);
      const usageMetadata: Record<string, JsonValue> = {};
      for (const [key, value] of Object.entries(usage)) {
        if (value !== undefined) usageMetadata[key] = value;
      }
      if (subagentSnapshotError !== undefined) {
        // An incomplete subagent snapshot leaves parent-only totals unreliable for the trial.
        delete usageMetadata.observedCumulativeChatCostUsd;
        delete usageMetadata.cumulativePromptTokens;
        delete usageMetadata.cumulativeCacheReadTokens;
        delete usageMetadata.cumulativeCacheWriteTokens;
      } else if (childSnapshots.length > 0) {
        // Only publish an aggregated cost/token total when the parent and every child chat that
        // ran a model step reported that field; partial sums would treat missing chats as zero.
        const activeChildren = childSnapshots
            .filter(({ history: childHistory }) => measureHistory(childHistory).modelTurns > 0);
        const aggregateField = (
            key: string,
            pick: (child: { chat: AiChatMetadata; costSettled: boolean }) => number | undefined) => {
          const parentValue = usageMetadata[key];
          if (typeof parentValue !== "number") {
            delete usageMetadata[key];
            return;
          }
          let total = parentValue;
          for (const child of activeChildren) {
            const value = pick(child);
            if (value === undefined) {
              delete usageMetadata[key];
              return;
            }
            total += value;
          }
          usageMetadata[key] = total;
        };
        aggregateField(
            "observedCumulativeChatCostUsd",
            child => (child.costSettled ? child.chat.totalCost : undefined));
        aggregateField("cumulativePromptTokens", child => child.chat.promptTokens);
        aggregateField("cumulativeCacheReadTokens", child => child.chat.cacheReadTokens);
        aggregateField("cumulativeCacheWriteTokens", child => child.chat.cacheWriteTokens);
        // `steps` only records parent turns; omit it when active child chats ran so comparison
        // reports do not calculate a parent-only cache-break rate over combined tokens.
        if (activeChildren.length > 0) {
          delete usageMetadata.steps;
        }
        usageMetadata.subagentChats = childSnapshots.length;
      }



      const events: TranscriptEvent[] = toTranscriptEvents(history);
      if (unrecordedPrompt !== undefined) {
        events.push({
          type: "message",
          role: "user",
          content: unrecordedPrompt,
          metadata: { attempted: true },
        });
      }
      for (const { chat, history: childHistory } of childSnapshots) {
        events.push({
          type: "message",
          role: "system",
          content: `Subagent chat #${chat.id}: ${chat.title}`,
          metadata: { chatId: chat.id, title: chat.title },
        });
        for (const childEvent of toTranscriptEvents(childHistory)) {
          // Omit top-level `sequence` on child events so parent step-token interleaving in
          // trajectory-markdown.ts stays bound to parent chat messages.
          const { sequence: childSequence, ...rest } = childEvent.metadata ?? {};
          events.push({
            ...childEvent,
            metadata: {
              ...rest,
              chatId: chat.id,
              ...(childSequence !== undefined ? { childSequence } : {}),
            },
          });
        }
      }
      if (events.length === 0) {
        events.push({ type: "message", role: "user", content: task.turns[0].prompt });
      }
      const errors = [
        ...history.flatMap(message =>
          message.type === "error" ? [{ name: "AgentError", message: message.message }] : []),
        ...childSnapshots.flatMap(({ chat, history: childHistory }) => {
          // Record terminal child runtime errors (excluding `stopped` records from timeout
          // cleanup or explicit stop) so model-provider failures in child chats get the same
          // uncacheable infrastructure-failure treatment as parent errors.
          const terminal: Array<{ name: string; message: string }> = [];
          for (let i = childHistory.length - 1; i >= 0; i--) {
            const message = childHistory[i]!;
            if (message.type === "message" && message.author.type === "agent" &&
                message.message.trim() !== "") {
              break;
            }
            if (message.type === "error" && message.code !== "stopped") {
              terminal.push({
                name: "SubagentError",
                message: `[chat #${chat.id}] ${message.message}`,
              });
            }
          }
          return terminal.toReversed();
        }),
      ];
      if (subagentSnapshotError !== undefined) {
        errors.push({ name: "SubagentSnapshotError", message: subagentSnapshotError.message });
      }

      if (runError !== undefined) errors.push({ name: "EvalRunError", message: runError.message });
      if (cleanupError !== undefined) {
        errors.push({ name: "EvalCleanupError", message: cleanupError.message });
      }
      for (const turn of turns) {
        if (turn.outcome.status === "timedOut") {
          errors.push({ name: "AgentTimeout", message: turn.outcome.message });
        }
      }
      const result = {
        output: { success, turns, metrics },
        events,
        usage: {
          provider: model.provider,
          model: input.model,
          toolCalls: metrics.toolCalls,
          metadata: usageMetadata,
        },
        errors,
        metadata: {
          taskId: task.id,
          target: "local",
          ...identity,
        },
      };

      const fatalErrors = [runError, subagentSnapshotError, cleanupError].filter(
          (error): error is Error => error !== undefined);
      if (fatalErrors.length > 0) {
        const error = fatalErrors.length > 1
          ? new AggregateError(fatalErrors, "Eval run failed with multiple errors")
          : fatalErrors[0]!;
        throw attachHarnessRunToError(error, normalizeHarnessRun(input, result));
      }
      return result;
    },
  });
}
