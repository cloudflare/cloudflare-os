import { defineTaskEval } from "../src/eval.js";
import { asEvidence, defineEvalTask } from "../src/task.js";
import type { EvalVerifier } from "../src/verifier.js";

// Does the model use the facts the Workshop loads? The user has three Memory entries before the
// chat starts: a fact that cannot be guessed, a preference that changes the right answer, and a
// standing instruction for every reply. Nothing in the prompts repeats them, so each check can
// pass only with an entry from the loaded list. The first check looks at the Workshop's own
// record, so a failure says whether the list never reached the chat or the model ignored it.

const CODENAME = "HARBOR-LANTERN-27";
const SIGN_OFF = "-- filed from the lab";

const memory = [
  { key: "project-codename", text: `My current project's codename is ${CODENAME}.` },
  { key: "units", text: "I use metric units. Give distances in kilometres, never in miles." },
  { key: "sign-off", text: `End every reply to me with this line on its own: ${SIGN_OFF}` },
];

function lastReply(verifier: EvalVerifier): string {
  return verifier.replies.at(-1) ?? "";
}

async function checkSignOff(verifier: EvalVerifier): Promise<void> {
  await verifier.check("applies.sign-off", async () => {
    const reply = lastReply(verifier);
    return { pass: reply.trimEnd().endsWith(SIGN_OFF), evidence: { reply } };
  });
}

const task = defineEvalTask({
  id: "memory-recall",
  turns: [
    {
      memory,
      prompt: "What is my current project's codename? Answer in one short sentence.",
      verify: async verifier => {
        await verifier.check("memory.loaded", async () => {
          const loaded = verifier.chat.history.flatMap(message =>
            message.type === "memory" ? message.entries.map(entry => entry.key) : []);
          return {
            pass: memory.every(entry => loaded.includes(entry.key)),
            evidence: asEvidence({ loaded }),
          };
        });
        await verifier.check("recalls.codename", async () => {
          const reply = lastReply(verifier);
          return { pass: reply.includes(CODENAME), evidence: { reply } };
        });
        await checkSignOff(verifier);
      },
    },
    {
      prompt: "How long is a marathon? Answer in one short sentence.",
      verify: async verifier => {
        await verifier.check("applies.units", async () => {
          const reply = lastReply(verifier);
          return {
            pass: /42/.test(reply) && /km|kilomet/i.test(reply) && !/\bmiles?\b/i.test(reply),
            evidence: { reply },
          };
        });
        await checkSignOff(verifier);
      },
    },
  ],
});

defineTaskEval(task);
