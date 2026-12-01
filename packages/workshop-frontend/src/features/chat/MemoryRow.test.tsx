// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import type { AiChatMessage } from "@gadgets/workshop-shared/api";
import { makeTestRoot } from "../../action-test-harness";
import { MemoryRow } from "./MemoryRow";

const testRoot = makeTestRoot();
afterEach(() => testRoot.cleanup());

type Memory = Extract<AiChatMessage, { type: "memory" }>;
const DOG = { key: "dog", text: "Their dog is called Rex.", updated: new Date(Date.UTC(2026, 10, 3)) };
const CITY = { key: "city", text: "They live in Lisbon.", updated: new Date(Date.UTC(2026, 10, 5)) };

const memory = (over: Partial<Memory> = {}): Memory => ({
  chatId: 1, sequence: 4, timestamp: new Date(0), author: { type: "agent", id: "m", name: "Model" },
  type: "memory", bindingName: "CONTEXT", revision: "7", instructions: "", entries: [DOG, CITY],
  ...over,
});

const text = () => document.body.textContent ?? "";
const toggle = () => document.body.querySelector("button");

it("keeps the entries behind one line, and opens to all of them", async () => {
  await testRoot.render(<MemoryRow memory={memory()} changed={false} />);
  expect(text()).toContain("2");
  expect(text()).not.toContain(DOG.text);
  expect(toggle()?.getAttribute("aria-expanded")).toBe("false");

  await act(async () => toggle()?.click());
  expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
  expect(text()).toContain(DOG.text);
  expect(text()).toContain(CITY.text);
  expect(text()).toContain(DOG.key);
});

it("says whether the memory was loaded or changed", async () => {
  await testRoot.render(<MemoryRow memory={memory()} changed={false} />);
  const loaded = text();
  await testRoot.render(<MemoryRow memory={memory()} changed />);
  expect(text()).not.toBe(loaded);
});

it("offers nothing to open when there is no entry to show", async () => {
  await testRoot.render(<MemoryRow memory={memory({ entries: [] })} changed={false} />);
  expect(toggle()).toBeNull();

  const gone = memory({ revision: undefined, entries: [] });
  const withEntries = text();
  await testRoot.render(<MemoryRow memory={gone} changed />);
  expect(toggle()).toBeNull();
  expect(text()).not.toBe(withEntries);
});
