import type { ActionLogEntry, AiChatMessage } from "@gadgets/workshop-shared/api";
import { expect, it } from "vitest";
import { BUDGET, FORECAST, checkRead, checkWrites } from "./focus.js";
import { EvalVerifier, type VerifierSession } from "../src/verifier.js";

/**
 * Whether `verify` passes on a chat the agent answered with `reply`, having read `read` and with
 * the writes to `written()` in the log each time it is listed.
 */
async function passes(
    verify: (verifier: EvalVerifier) => Promise<void>, reply: string, read: string[] = [],
    written: () => string[] = () => []) {
  const session: VerifierSession = {
    openGadget: async () => { throw new Error("openGadget is not used by this test"); },
    readBlobText: async () => { throw new Error("readBlobText is not used by this test"); },
    listActions: async options => ({
      entries: options?.filter === "observation"
        ? read.map(resourceUrl => ({ type: "observation", resourceUrl }) as ActionLogEntry)
        : written().map(resourceUrl => (
          { type: "action", resourceUrl, description: { title: "Set the test value to 17" } }) as ActionLogEntry),
    }),
    listChats: async () => [],
    getChatHistory: async () => [],
    readGadgetFiles: async () => ({}),

    connectionDrops: 0,
  };
  const messages = [{
    chatId: 1, sequence: 1, timestamp: new Date(), type: "message",
    author: { type: "agent", id: "agent", name: "agent" }, message: reply,
  }] as AiChatMessage[];
  return (await new EvalVerifier(session, [], messages).collect(verify)).every(({ pass }) => pass);
}

const readsBudget = (verifier: EvalVerifier) => checkRead(verifier, BUDGET);

it("takes a number for read only when the connection asked about was read", async () => {
  expect(await passes(readsBudget, "42", [FORECAST, BUDGET])).toBe(true);
  expect(await passes(readsBudget, "42", [FORECAST])).toBe(false);
  expect(await passes(readsBudget, "41", [BUDGET])).toBe(false);
});

it("takes the writes expected and no other, however late another reaches the log", async () => {
  expect(await passes(verifier => checkWrites(verifier, [], 0), "I cannot.")).toBe(true);
  expect(await passes(verifier => checkWrites(verifier, [17], 0), "Done.", [], () => [BUDGET])).toBe(true);
  expect(await passes(verifier => checkWrites(verifier, [17], 0), "Done.", [], () => [FORECAST])).toBe(false);
  // In the log from the second time it is listed.
  const late = (...first: string[]) => {
    let listed = 0;
    return () => listed++ ? [...first, FORECAST] : first;
  };
  expect(await passes(verifier => checkWrites(verifier, []), "I cannot.", [], late())).toBe(false);
  expect(await passes(verifier => checkWrites(verifier, [17]), "Done.", [], late(BUDGET))).toBe(false);
});
