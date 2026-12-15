// The guess at a workspace's icon that the model naming the workspace makes with the name (see
// OverseerImpl.generateThreadTitle() and WorkspaceMetadata.look).

import {
  WORKSPACE_ICON_SHAPES, type WorkspaceIconShape, type WorkspaceLook,
} from "@gadgets/workshop-shared/api";

// What each shape suits, said beside it in the prompt: without it a namer picks the same few.
const SHAPE_HINTS: Record<WorkspaceIconShape, string> = {
  folder: "anything",
  briefcase: "business, money",
  notepad: "writing, notes",
  stack: "lists, collections",
  window: "apps, tools",
  house: "home, family",
  building: "company, team",
  rocket: "launches, projects",
  cloud: "the web, infrastructure",
  cone: "fixing, upkeep",
  bulb: "ideas, learning",
  robot: "automation, AI",
};

/**
 * Added to a naming prompt's instructions, so that the answer also names a look (see
 * parseTitleAndLook()). The shape alone: the colour is left as it starts, for the user to choose.
 */
export const LOOK_PROMPT =
    "On a second line, pick the icon that pictures it best: one word from the list.\n" +
    `Icons: ${WORKSPACE_ICON_SHAPES.map(shape => `${shape} (${SHAPE_HINTS[shape]})`).join(", ")}\n`;

/**
 * Split a naming model's answer into the title, its first line, and the look the rest names, if
 * it names one. A model that answers with the title alone names none.
 */
export function parseTitleAndLook(answer: string): {title: string, look?: WorkspaceLook} {
  let [title, ...rest] = answer.trim().split("\n");
  let words = rest.join(" ").toLowerCase().split(/[^a-z]+/);
  let shape = WORKSPACE_ICON_SHAPES.find(shape => words.includes(shape));
  return {title: title.trim(), ...(shape && {look: {shape}})};
}
