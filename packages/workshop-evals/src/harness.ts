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
import { EvalVerifier } from "./verifier.js";

class EvalDeadlineError extends Error {}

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
          // If this turn completed and spawned child chats, settle callback-driven parent
          // continuations and child chats within the remaining agent turn budget before computing
          // verification deadlines, refreshing canonical state, or grading.
          const turnParentChatId = result.history.at(0)?.chatId;
          const settleSession = opened.session;
          if (result.outcome.status === "completed" && !signal?.aborted &&
              turnParentChatId !== undefined && typeof settleSession.settleChat === "function") {
            const continuationDeadline = turnStartedAt + agentTurnBudget;
            const innerTimeoutPaddingMs = 5_000;
            try {
              const initialChats = await beforeDeadline(
                  () => settleSession.listChats(), continuationDeadline,
                  "Delegated chat discovery exceeded the turn budget", signal);
              if (initialChats.some(chat => chat.id !== turnParentChatId)) {
                const allSig = (chats: readonly AiChatMetadata[]): string =>
                  chats.toSorted((a, b) => a.id - b.id).map(chat =>
                    `${chat.id}:${chat.lastActive.getTime()}:${chat.activeAgent ? 1 : 0}`).join(",");
                let tracked = initialChats;
                let quiescent = false;
                while (!quiescent) {
                  const remainingMs = continuationDeadline - Date.now();
                  if (remainingMs <= 0) {
                    throw new EvalDeadlineError(
                        "Delegated parent and child chats did not settle within the turn budget");
                  }
                  const beforeSig = allSig(tracked);
                  const hadActive = tracked.some(chat => chat.activeAgent !== undefined);
                  // Keep beforeDeadline as the single deadline owner so timeout expiry always
                  // surfaces EvalDeadlineError rather than a competing inner Error.
                  await beforeDeadline(
                      () => Promise.all(tracked.map(chat => settleSession.settleChat!(chat.id, {
                        stop: false,
                        timeoutMs: Math.max(1, continuationDeadline - Date.now()) +
                          innerTimeoutPaddingMs,
                      }))),
                      continuationDeadline,
                      "Delegated parent and child chats did not settle within the turn budget",
                      signal);
                  const next = await beforeDeadline(
                      () => settleSession.listChats(), continuationDeadline,
                      "Delegated chat discovery exceeded the turn budget", signal);
                  const afterSig = allSig(next);
                  const stillActive = next.some(chat => chat.activeAgent !== undefined);
                  tracked = next;
                  if (stillActive && afterSig === beforeSig) {
                    throw new EvalDeadlineError(
                        "Delegated chats remained active without progress while settling");
                  }
                  if (!stillActive && !hadActive && afterSig === beforeSig) {
                    quiescent = true;
                  }
                }
                // Always refresh canonical parent state once children settle so a continuation
                // that already finished between runTurn() and the first listChats() is captured.
                const refreshed = typeof settleSession.refreshTurnSnapshot === "function"
                  ? await beforeDeadline(
                      () => settleSession.refreshTurnSnapshot!(
                          previousSequence,
                          Math.max(1, continuationDeadline - Date.now()) + innerTimeoutPaddingMs),
                      continuationDeadline,
                      "Refreshing delegated turn snapshot exceeded the turn budget", signal)
                  : null;
                const previousHistoryLen = result.history.length;
                if (refreshed !== null) {
                  result = {
                    ...refreshed,
                    usage: { ...result.usage, ...refreshed.usage },
                  };
                } else {
                  const refreshedHistory = await beforeDeadline(
                      () => settleSession.getChatHistory(turnParentChatId), continuationDeadline,
                      "Refreshing delegated parent history exceeded the turn budget", signal);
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
                  const costDeadline = Math.min(continuationDeadline, Date.now() + 10_000);
                  if (costDeadline <= Date.now()) {
                    parentContinuationCostSettled = false;
                  } else {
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
                }
                if (!parentContinuationCostSettled) {
                  const { observedCumulativeChatCostUsd: _omitted, ...restUsage } = result.usage;
                  result = { ...result, usage: restUsage };
                }
              }
            } catch (error) {
              if (error instanceof EvalDeadlineError && !signal?.aborted) {
                const timedOutOutcome = {
                  status: "timedOut" as const,
                  phase: "agent" as const,
                  limitMs: agentTurnBudget,
                  message: error.message,
                };
                // Stop and settle the parent AND all children together in bounded quiescence
                // before snapshotting so no still-running child can restart the parent afterwards.
                try {
                  const stopDeadline = Date.now() + 10_000;
                  let activeAll = await settleSession.listChats();
                  for (;;) {
                    const remaining = stopDeadline - Date.now();
                    if (remaining <= 0) {
                      throw new Error("Timed-out parent and child chats did not settle", { cause: error });
                    }
                    const beforeStop = activeAll.toSorted((a, b) => a.id - b.id).map(chat =>
                      `${chat.id}:${chat.lastActive.getTime()}:${chat.activeAgent ? 1 : 0}`).join(",");
                    const anyActive = activeAll.some(chat => chat.activeAgent !== undefined);
                    await Promise.all(activeAll.map(chat => settleSession.settleChat!(chat.id, {
                      stop: chat.activeAgent !== undefined || chat.id === turnParentChatId,
                      timeoutMs: remaining,
                    })));
                    const nextAll = await settleSession.listChats();
                    const afterStop = nextAll.toSorted((a, b) => a.id - b.id).map(chat =>
                      `${chat.id}:${chat.lastActive.getTime()}:${chat.activeAgent ? 1 : 0}`).join(",");
                    const stillRunning = nextAll.some(chat => chat.activeAgent !== undefined);
                    activeAll = nextAll;
                    if (!stillRunning && !anyActive && afterStop === beforeStop) break;
                    if (stillRunning && afterStop === beforeStop) {
                      throw new Error("Timed-out chats remained active after stop", { cause: error });
                    }
                  }
                  if (typeof settleSession.refreshTurnSnapshot === "function") {
                    result = await settleSession.refreshTurnSnapshot(
                        previousSequence, 10_000, timedOutOutcome);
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
        runError = error instanceof Error ? error : new Error(String(error));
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
                if (typeof session.settleChat !== "function") {
                  const stillRunning = childChats.find(chat => chat.activeAgent !== undefined);
                  if (stillRunning !== undefined) {
                    throw new Error(
                        `Subagent chat #${stillRunning.id} was still active during snapshot`);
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
            // children so an accounting timeout omits aggregate cost instead of discarding valid
            // transcripts and tokens.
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
            subagentSnapshotError = error instanceof Error ? error : new Error(String(error));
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
        ...childSnapshots.flatMap(({ chat, history: childHistory }) =>
          childHistory.flatMap(message =>
            message.type === "error"
              ? [{ name: "SubagentError", message: `[chat #${chat.id}] ${message.message}` }]
              : [])),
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
