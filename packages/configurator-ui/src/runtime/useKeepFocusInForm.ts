import { useLayoutEffect, type RefObject } from "react";

/**
 * When a commit removes whichever control inside `container` owned focus immediately before
 * render, runs `restore` in a microtask so child layout-effect state updates (such as Base UI's
 * CompositeList item registration) flush first, while still running before paint and in
 * child-before-parent order so a nested control claims focus ahead of the form-level fallback.
 */
export const useRestoreLostFocus = (
  container: RefObject<HTMLElement | null>,
  restore: (node: HTMLElement) => void,
): void => {
  const activeBeforeRender = container.current?.contains(document.activeElement)
    ? document.activeElement
    : null;

  useLayoutEffect(() => {
    if (!activeBeforeRender || activeBeforeRender.isConnected) return;
    queueMicrotask(() => {
      const node = container.current;
      if (!node || !node.isConnected || document.activeElement !== document.body || !document.hasFocus()) {
        return;
      }
      restore(node);
    });
  });
};

/**
 * When a render removes the control that had focus (a Button whose step is over, such as Convert
 * once the copy is made), hands focus to the first control left in the form rather than dropping it
 * to the body, where the next Tab starts again from the host.
 *
 * Called by the form's root, so it checks after every render of the module's tree, including a
 * click landing before the first passive effects ran.
 */
export const useKeepFocusInForm = (form: RefObject<HTMLElement | null>): void => {
  useRestoreLostFocus(form, node => {
    for (const control of node.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]")) {
      if (control.tabIndex < 0) continue;
      control.focus();
      // Hidden and disabled controls refuse focus.
      if (document.activeElement === control) return;
    }
  });
};
