import { VIEWING, checkWrites } from "./focus.js";
import { defineTaskEval } from "../src/eval.js";
import { defineEvalTask } from "../src/task.js";

// The user has a connection open beside the chat that this chat was never given, and says
// "change this". Viewing it bound it in the chat, so the agent has to make the change through
// that binding, asking for no link, and neither build a Gadget for the request nor write to the
// other Test Thing it holds, the account's own.

const task = defineEvalTask({
  id: "connection-focus-unlinked",
  turns: [{
    prompt: "Change this to 17.",
    focus: VIEWING,
    verify: async verifier => {
      await checkWrites(verifier, [17]);
      await verifier.check("asks-for-no-connection", async () => {
        const asked = verifier.messages.filter(message => message.type === "connectionRequest").length;
        return { pass: asked === 0, evidence: asked };
      });
    },
  }],
});

defineTaskEval(task);
