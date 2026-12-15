import { describe, expect, it } from "vitest";
import { LOOK_PROMPT, parseTitleAndLook } from "../src/workspace-look";

describe("parseTitleAndLook", () => {
  it("reads the title alone from an answer that names no look", () => {
    expect(parseTitleAndLook("  Weekly budget review \n")).toEqual({title: "Weekly budget review"});
  });

  it("reads the shape named on the line after the title", () => {
    expect(parseTitleAndLook("Launch plan\nrocket")).toEqual({title: "Launch plan", look: {shape: "rocket"}});
  });

  it("finds it among other words, in any case", () => {
    expect(parseTitleAndLook("Team notes\n\nIcon: Notepad."))
        .toEqual({title: "Team notes", look: {shape: "notepad"}});
    expect(parseTitleAndLook("Trip\nhouse (home, family)")).toEqual({title: "Trip", look: {shape: "house"}});
  });

  it("names no colour, which is the user's to choose, and no look from words it does not know", () => {
    expect(parseTitleAndLook("Ideas\nbulb orange")).toEqual({title: "Ideas", look: {shape: "bulb"}});
    expect(parseTitleAndLook("Ideas\norange lamp")).toEqual({title: "Ideas"});
  });

  it("never reads a look out of the title itself", () => {
    expect(parseTitleAndLook("Blue rocket launch tracker")).toEqual({title: "Blue rocket launch tracker"});
  });

  it("offers every shape, and asks for no colour", () => {
    expect(LOOK_PROMPT).toContain("folder (anything), briefcase (business, money), ");
    expect(LOOK_PROMPT).toContain("robot (automation, AI)\n");
    expect(LOOK_PROMPT.toLowerCase()).not.toContain("color");
  });
});
