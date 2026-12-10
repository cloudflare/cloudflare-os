/// <reference types="node" />

import { readlinkSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import bigqueryDeclared from "../src/bigquery-types.d.ts?raw";
import bigqueryShipped from "../src/bigquery-types.txt?raw";
import calendarDeclared from "../src/calendar-types.d.ts?raw";
import calendarShipped from "../src/calendar-types.txt?raw";
import chatDeclared from "../src/chat-types.d.ts?raw";
import chatShipped from "../src/chat-types.txt?raw";
import commentDeclared from "../src/comment-types.d.ts?raw";
import commentShipped from "../src/comment-types.txt?raw";
import docsReadDeclared from "../src/docs-read-types.d.ts?raw";
import docsReadShipped from "../src/docs-read-types.txt?raw";
import docsRenderingDeclared from "../src/docs-rendering-types.d.ts?raw";
import docsRenderingShipped from "../src/docs-rendering-types.txt?raw";
import docsDeclared from "../src/docs-types.d.ts?raw";
import docsShipped from "../src/docs-types.txt?raw";
import driveReadDeclared from "../src/drive-read-types.d.ts?raw";
import driveReadShipped from "../src/drive-read-types.txt?raw";
import driveDeclared from "../src/drive-types.d.ts?raw";
import driveShipped from "../src/drive-types.txt?raw";
import sheetsReadDeclared from "../src/sheets-read-types.d.ts?raw";
import sheetsReadShipped from "../src/sheets-read-types.txt?raw";
import sheetsRenderingDeclared from "../src/sheets-rendering-types.d.ts?raw";
import sheetsRenderingShipped from "../src/sheets-rendering-types.txt?raw";
import sheetsDeclared from "../src/sheets-types.d.ts?raw";
import sheetsShipped from "../src/sheets-types.txt?raw";
import slidesReadDeclared from "../src/slides-read-types.d.ts?raw";
import slidesReadShipped from "../src/slides-read-types.txt?raw";
import slidesRenderingDeclared from "../src/slides-rendering-types.d.ts?raw";
import slidesRenderingShipped from "../src/slides-rendering-types.txt?raw";
import slidesDeclared from "../src/slides-types.d.ts?raw";
import slidesShipped from "../src/slides-types.txt?raw";
import gmailDeclared from "../src/types.d.ts?raw";
import gmailShipped from "../src/types.txt?raw";
import groupsDeclared from "../src/groups-types.d.ts?raw";
import groupsShipped from "../src/groups-types.txt?raw";
import googleGroupDeclared from "../src/google-group-types.d.ts?raw";
import googleGroupShipped from "../src/google-group-types.txt?raw";

// Every agent-facing type surface has one authoritative `.d.ts`. Wrangler consumes the symlinked
// `.txt` path as a Text module and getTypeScriptTypes() returns it verbatim as the contract the model
// codes against. A broken symlink would keep the server type-checking while dropping or freezing the
// shipped contract.
describe("agent-facing TypeScript type modules", () => {
  it.each([
    ["types", gmailShipped, gmailDeclared],
    ["docs-read-types", docsReadShipped, docsReadDeclared],
    ["docs-types", docsShipped, docsDeclared],
    ["docs-rendering-types", docsRenderingShipped, docsRenderingDeclared],
    ["sheets-read-types", sheetsReadShipped, sheetsReadDeclared],
    ["sheets-types", sheetsShipped, sheetsDeclared],
    ["sheets-rendering-types", sheetsRenderingShipped, sheetsRenderingDeclared],
    ["slides-read-types", slidesReadShipped, slidesReadDeclared],
    ["slides-types", slidesShipped, slidesDeclared],
    ["slides-rendering-types", slidesRenderingShipped, slidesRenderingDeclared],
    ["calendar-types", calendarShipped, calendarDeclared],
    ["bigquery-types", bigqueryShipped, bigqueryDeclared],
    ["drive-read-types", driveReadShipped, driveReadDeclared],
    ["drive-types", driveShipped, driveDeclared],
    ["chat-types", chatShipped, chatDeclared],
    ["comment-types", commentShipped, commentDeclared],
    ["groups-types", groupsShipped, groupsDeclared],
    ["google-group-types", googleGroupShipped, googleGroupDeclared],
  ])("keeps %s.txt identical to its .d.ts", (name, shipped, declared) => {
    expect(shipped, `${name}.txt drifted from ${name}.d.ts; restore the .txt symlink to the .d.ts`)
      .toBe(declared);
  });

  it.each([
    "types", "docs-read-types", "docs-types", "sheets-read-types", "sheets-types",
    "slides-read-types", "slides-types", "calendar-types", "bigquery-types", "drive-read-types",
    "drive-types", "chat-types", "comment-types", "sheets-rendering-types", "slides-rendering-types",
    "docs-rendering-types", "groups-types", "google-group-types",
  ])("ships %s.txt as a symlink to its authoritative declaration", name => {
    expect(readlinkSync(new URL(`../src/${name}.txt`, import.meta.url))).toBe(`${name}.d.ts`);
  });
});
