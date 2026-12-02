// What a UI's code is and where in it someone is: declarations the Workshop's API (api.ts, which
// re-exports them) and the gatekeeper API (gatekeeper.ts) share, kept apart from both because
// api.ts imports gatekeeper.ts.

/**
 * A spot in a gadget's UI: where the user is focused, as the UI reported it, or where an action's
 * change shows (`ActionDescription.location`).
 */
export type GadgetFocus = {
  /**
   * Identifies the spot, in a form only the gadget interprets: a host reads nothing of it but
   * what `ActionDescription.location` says of an action's. Built from stable ids rather than
   * positions, so it still means the same thing after a reload, a code change or an edit to the
   * data around it. At most MAX_FOCUS_ANCHOR_LENGTH characters.
   */
  anchor: string;

  /**
   * A short name for the spot, shown to people: "Q3 › cell B7". At most MAX_FOCUS_LABEL_LENGTH
   * characters.
   */
  label: string;

  /**
   * What is at the spot, as text for the agent: the selected text, a row's values. At most
   * MAX_FOCUS_CONTEXT_LENGTH characters.
   */
  context?: string;
};

/** The longest `GadgetFocus.anchor` a host accepts, in characters. */
export const MAX_FOCUS_ANCHOR_LENGTH = 256;

/** The longest `GadgetFocus.label` a host accepts, in characters. */
export const MAX_FOCUS_LABEL_LENGTH = 120;

/** The longest `GadgetFocus.context` a host accepts, in characters. */
export const MAX_FOCUS_CONTEXT_LENGTH = 2000;

/** One module of a UI's code: a gadget's, or a gatekeeper's (`Gatekeeper.getGadgetUi()`). */
export type UiModule = {
  /**
   * The module's path among the UI's modules, which for a gadget is its path in the gadget's
   * file tree, with no `.` or `..` segments.
   */
  path: string;

  /**
   * The module's code: as written where a gatekeeper supplies it, and with its relative imports
   * rewritten in a `UiBundle`.
   */
  code: string;
};
