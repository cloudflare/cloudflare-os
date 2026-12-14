import { useLayoutEffect, type RefObject } from "react";

/**
 * When a render removes the control that had focus (a Button whose step is over, such as Convert
 * once the copy is made), hands focus to the first control left in the form rather than dropping it
 * to the body, where the next Tab starts again from the host. Only when a control inside this form
 * owned focus immediately before commit, and focus stays in this frame (the user may have moved on
 * to the host while the step finished).
 *
 * Called by the form's root, so it checks after every render of the module's tree, including a
 * click landing before the first passive effects ran.
 */
export const useKeepFocusInForm = (form: RefObject<HTMLElement | null>): void => {
  const activeBeforeRender = form.current?.contains(document.activeElement)
    ? document.activeElement
    : null;

  useLayoutEffect(() => {
    if (!activeBeforeRender || activeBeforeRender.isConnected || document.activeElement !== document.body || !document.hasFocus()) {
      return;
    }
    for (const control of form.current?.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]") ?? []) {
      if (control.tabIndex < 0) continue;
      control.focus();
      // Hidden and disabled controls refuse focus.
      if (document.activeElement === control) return;
    }
  });
};
