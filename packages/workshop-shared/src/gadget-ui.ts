// What a UI's code is: declarations the Workshop's API (api.ts, which re-exports them) and the
// gatekeeper API (gatekeeper.ts) share, kept apart from both because api.ts imports gatekeeper.ts.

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
