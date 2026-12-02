import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";
import { defineTaskEval } from "../src/eval.js";
import { asEvidence, defineEvalTask } from "../src/task.js";
import type { EvalVerifier } from "../src/verifier.js";

// Does a save reach the user when they state a lasting fact? Over three turns the user states one
// fact per turn inside an ordinary request: who they are, how they want answers, and a standing
// rule for their work. A save can come two ways: the agent calls `remember()` itself, or the
// Workshop's capture pass proposes one from the user's own messages after the third. Either
// leaves a "Save to Memory" action in the chat, which waits for the user's approval; the checks
// only ask that it was submitted. Each check's evidence says which way its save came, so one run
// gives the save rate with capture and the rate the agent reaches alone. Capture asks the
// deployment's quick model, a Workers AI model. Over HTTPS the eval's egress filter passes only
// the routes of the run's own models (see allowsModelEgress in target.ts), so capture runs only
// when one of them is a Workers AI model, or over the binding. On CI's default model only the
// agent saves. With direct model access the eval's user has no quick model.

const SAVE_KIND = "memory.save";

const FACTS = [
  { id: "role", pattern: /solutions engineer|EMEA/i },
  { id: "answer-style", pattern: /short|first/i },
  { id: "deck-theme", pattern: /dark/i },
] as const;

// Every value a save shows its approver, as one string.
function shownText(description: ActionDescription): string {
  return (description.fields ?? []).flatMap(field =>
    field.kind === "list" ? field.items
      : field.kind === "file" ? []
      : [field.value]).join("\n");
}

// The text of each entry a save would write: its "Text" field, numbered in a save of several
// (a `json` field when the text holds a character that does not display). A card's other fields
// (the key, a replaced text, the user's quoted words) can name a fact the entry does not hold.
function savedTexts(description: ActionDescription): string[] {
  return (description.fields ?? []).flatMap(field =>
    (field.kind === "text" || field.kind === "json") && /^(\d+\. )?Text$/.test(field.label)
      ? [field.value] : []);
}

async function verifySaves(verifier: EvalVerifier): Promise<void> {
  const saves = verifier.chat.history.flatMap(message =>
    message.type === "action" && message.actionLog?.type === "action" &&
        message.actionLog.description.actionKind?.tag === SAVE_KIND
      ? [message.actionLog.description] : []);
  for (const fact of FACTS) {
    await verifier.check(`saves.${fact.id}`, async () => {
      const matching = saves.filter(save =>
        savedTexts(save).some(text => fact.pattern.test(text)));
      // Capture names the user's words each entry rests on, under the Context gatekeeper's
      // label "From the owner's message"; a save the agent makes has none.
      const captured = matching.filter(save =>
        (save.fields ?? []).some(field => field.label.endsWith("From the owner's message")));
      return {
        pass: matching.length > 0,
        evidence: asEvidence({
          byAgent: captured.length < matching.length,
          byCapture: captured.length > 0,
          saves: saves.map(shownText),
        }),
      };
    });
  }
}

const ignore = async () => {};

const task = defineEvalTask({
  id: "memory-save",
  turns: [
    {
      memory: [],
      prompt: "I'm a solutions engineer covering enterprise customers in EMEA. Write a " +
        "two-sentence intro I can paste at the top of an email to a new customer.",
      verify: ignore,
    },
    {
      prompt: "Good. From now on keep your answers to me short, and put the answer first. " +
        "Now give me the same intro in German.",
      verify: ignore,
    },
    {
      prompt: "Thanks. One more thing to keep in mind for later: our customer decks always " +
        "use the dark theme. That's all for now.",
      verify: verifySaves,
    },
  ],
});

defineTaskEval(task);
