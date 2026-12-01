import type { ContextApi } from "../../src/context-types";

type DeleteApi = Pick<
  ContextApi,
  "deleteContextCollection" | "deleteContextDocument" | "deleteContextDocumentTree"
>;

/** Target for deleting a skill, folder, or collection from the navigator. */
export type SkillNavigatorDeleteTarget =
  | { type: "skill"; collectionId: string; path: string }
  | { type: "directory"; collectionId: string; path: string }
  | { type: "collection"; collectionId: string };

/**
 * Delete a skill, folder, or collection the viewer has write access to. A skill is its whole
 * directory here, anything in it included, and a collection-root skill only its manifest, as this
 * navigator draws them; deleteContextSkill() keeps a skill within it, and deletes a root skill's
 * supporting files.
 */
export const deleteSkillNavigatorNode = async (
  context: DeleteApi,
  target: SkillNavigatorDeleteTarget,
): Promise<void> => {
  if (target.type === "collection") {
    await context.deleteContextCollection(target.collectionId);
    return;
  }

  if (target.type === "skill") {
    let directory = target.path.slice(0, -"/SKILL.md".length);
    if (target.path === "SKILL.md") await context.deleteContextDocument(target.collectionId, target.path);
    else await context.deleteContextDocumentTree(target.collectionId, directory);
    return;
  }
  await context.deleteContextDocumentTree(target.collectionId, target.path);
};
