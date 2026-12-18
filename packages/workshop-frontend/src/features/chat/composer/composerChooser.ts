// The pickers in the line under the composer (project, mode, model) read as small text that
// happens to be clickable, as in a harness, rather than as buttons: no border or fill until hover.

/** The look of a picker's trigger, or of the label shown when it can't be changed. */
export const composerChooserClass =
  "inline-flex h-6 min-w-0 items-center gap-1 rounded-md px-1.5 text-[12px] leading-4 text-kumo-subtle";

/** Added to `composerChooserClass` for a trigger that opens a popup. */
export const composerChooserTriggerClass =
  "group cursor-pointer transition-colors duration-150 ease-out hover:bg-kumo-tint hover:text-kumo-default focus-visible:bg-kumo-tint focus-visible:text-kumo-default focus-visible:outline-none data-[popup-open]:bg-kumo-tint data-[popup-open]:text-kumo-default";
