import { expect, test } from "vitest";
import { renderCard, type FileText } from "../../src/workers/card";

const file = (name: string, length: number): FileText => ({
  name,
  label: `File ${name}`,
  text: "x".repeat(length),
});
const REQUEST = [{ label: "Request body", json: { main_module: "a.js" } }];
const labels = (card: ReturnType<typeof renderCard>) => card.fields!.map(({ label }) => label);

test("a card that fits is complete, with the request last", () => {
  const card = renderCard(
    "Intro.",
    {
      summary: [{ label: "Message", text: "Fix" }],
      files: [file("a.js", 50_000)],
      changes: [{ label: "Variable", text: "canary" }],
    },
    REQUEST,
  );
  expect(card).toMatchObject({ description: "Intro.", descriptionIsComplete: true });
  expect(labels(card)).toEqual(["Message", "File a.js", "Variable", "Request body"]);
});

test("a file that is too long is cut and named, and hides nothing else", () => {
  const card = renderCard(
    "Intro.",
    {
      summary: [],
      files: [file("big.js", 200_000), file("small.js", 100), file("huge.js", 300_000), file("vast.js", 400_000)],
      changes: [{ label: "Variable", text: "canary" }],
    },
    REQUEST,
  );
  expect(card).not.toHaveProperty("descriptionIsComplete");
  expect(card.description).toContain("Too long for this card: `big.js`, `huge.js`, `vast.js`.");
  const field = (label: string) => card.fields!.find((f) => f.label === label);
  expect(field("File small.js")).not.toHaveProperty("truncated");
  expect(field("File big.js")).toMatchObject({ truncated: { totalBytes: 200_000 } });
  expect(field("Variable")).toMatchObject({ value: "canary" });
  expect(card.fields!.at(-1)).toEqual({
    label: "Request body",
    kind: "json",
    value: JSON.stringify(REQUEST[0]!.json, null, 2),
  });
  expect(JSON.stringify(card).length).toBeLessThan(100 * 1024);
});

test("a request that is too long is also marked as cut", () => {
  const json = { text: "y".repeat(200_000) };
  const card = renderCard("Intro.", { summary: [], files: [file("a.js", 1000)] }, [
    { label: "Request body", json },
  ]);
  expect(card).not.toHaveProperty("descriptionIsComplete");
  expect(card.description).not.toContain("a.js");
  expect(card.fields!.at(-1)).toHaveProperty("truncated");
});
