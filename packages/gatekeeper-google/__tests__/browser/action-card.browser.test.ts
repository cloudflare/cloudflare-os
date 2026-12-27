// Verifies the real `@gadgets/gatekeeper-kit/action-card` `itemCard()` CSS layout in headless
// Chromium at narrow and wide widths so long attribute labels (such as GitHub diff comment file
// paths) wrap and stack rather than crushing the comment column.

import { afterEach, beforeEach, expect, it } from "vitest";
import { itemCard } from "@gadgets/gatekeeper-kit/action-card";

let frame: HTMLIFrameElement;

beforeEach(() => {
  frame = document.createElement("iframe");
  frame.style.border = "0";
  frame.style.height = "400px";
  document.body.appendChild(frame);
});

afterEach(() => {
  frame.remove();
});

async function mountCard(widthPx: number, htmlFragment: string): Promise<Document> {
  frame.style.width = `${widthPx}px`;
  const loaded = new Promise<void>(resolve => {
    frame.addEventListener("load", () => resolve(), { once: true });
  });
  frame.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;box-sizing:border-box}</style></head><body>${htmlFragment}</body></html>`;
  await loaded;
  return frame.contentDocument!;
}

it("keeps GitHub diff comment text readable beside or below long file paths at 390px and 600px", async () => {
  const longPath = "packages/workshop-frontend-experimental/src/chat/ChatPane.browser.test.tsx:42 (new)";
  const markup = itemCard({
    key: "acme/widgets#7",
    status: { label: "comment", tone: "neutral" },
    attributes: [{
      label: longPath,
      value: "Check null guard before dereferencing the response body.",
    }],
  }).toHtml();

  // At 390px, narrow media query stacks the label above the comment so the comment gets full width.
  const narrowDoc = await mountCard(390, markup);
  const narrowDt = narrowDoc.querySelector(".attrs dt")!;
  const narrowDd = narrowDoc.querySelector(".attrs dd")!;
  const narrowDtRect = narrowDt.getBoundingClientRect();
  const narrowDdRect = narrowDd.getBoundingClientRect();
  expect(narrowDoc.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  expect(narrowDdRect.top).toBeGreaterThanOrEqual(narrowDtRect.bottom - 1);
  expect(narrowDdRect.width).toBeGreaterThan(250);

  // At 600px, the label track is bounded (<= 180px) so the comment column stays wide beside it.
  const wideDoc = await mountCard(600, markup);
  const wideDt = wideDoc.querySelector(".attrs dt")!;
  const wideDd = wideDoc.querySelector(".attrs dd")!;
  const wideDtRect = wideDt.getBoundingClientRect();
  const wideDdRect = wideDd.getBoundingClientRect();
  expect(wideDoc.documentElement.scrollWidth).toBeLessThanOrEqual(600);
  expect(wideDtRect.width).toBeLessThanOrEqual(181);
  expect(wideDdRect.width).toBeGreaterThan(300);
});
