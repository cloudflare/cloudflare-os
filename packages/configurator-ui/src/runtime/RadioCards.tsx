import { useLayoutEffect, useRef } from "react";
import { Radio } from "@cloudflare/kumo/components/radio";
import { Field } from "@cloudflare/kumo/primitives/field";
import { Radio as RadioPrimitive } from "@cloudflare/kumo/primitives/radio";
import { RadioGroup } from "@cloudflare/kumo/primitives/radio-group";
import type { RadioCardsProps } from "../index.ts";
import { useFieldLabel } from "./Field.tsx";
import { radioMark } from "./radioMark.ts";

/**
 * Named after the enclosing `Field`. Base UI attaches the field's label to the compact radio group,
 * but Kumo's `Radio.Group` renders its group as a fieldset named only by its own legend, so the
 * cards carry the label again as a visually hidden legend. Base UI would also give every radio
 * that label; each `Field.Item` keeps an option named by its own text.
 */
export const RadioCards = ({ value, options, onChange, compact }: RadioCardsProps) => {
  const fieldLabel = useFieldLabel();
  const groupRef = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);

  useLayoutEffect(() => {
    const node = groupRef.current;
    if (!node) return;
    const track = (event: FocusEvent) => {
      focused.current = event.target as Element;
    };
    node.addEventListener("focusin", track);
    return () => node.removeEventListener("focusin", track);
  }, []);

  // Runs before ConfiguratorRoot's useKeepFocusInForm: when disabling an option unmounts the
  // focused radio, move focus to the checked (or first) enabled radio rather than jumping to the
  // top of the form.
  useLayoutEffect(() => {
    const lost = focused.current;
    if (!lost || lost.isConnected || document.activeElement !== document.body || !document.hasFocus()) return;
    focused.current = null;
    const group = groupRef.current;
    if (!group) return;
    const target =
      group.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]:not([aria-disabled="true"])') ??
      group.querySelector<HTMLElement>('[role="radio"]:not([aria-disabled="true"])');
    target?.focus();
  });

  const onValueChange = (next: unknown) => {
    if (typeof next === "string") onChange(next);
  };
  if (!compact) {
    return (
      <div ref={groupRef} className="contents">
        <Radio.Group appearance="card" value={value ?? null} onValueChange={onValueChange}>
          {fieldLabel && <Radio.Legend className="sr-only">{fieldLabel}</Radio.Legend>}
          {options.map(option => (
            // Keying on disabled remounts an option when it toggles disabled so Base UI's
            // CompositeRoot moves the roving Tab stop off a newly disabled item.
            <Field.Item key={`${option.value}:${Boolean(option.disabled)}`}>
              <Radio.Item
                value={option.value}
                label={option.title}
                description={option.description}
                disabled={option.disabled}
              />
            </Field.Item>
          ))}
        </Radio.Group>
      </div>
    );
  }
  // Rows in one box, as the hierarchy picker's are, with its radio, and a pixel apart so a hovered
  // row's tint doesn't run into the chosen one's. The box is as wide as it is given rather than as
  // its widest line, so a long line truncates, the description first.
  return (
    <div ref={groupRef} className="contents">
      <RadioGroup
        value={value ?? null}
        onValueChange={onValueChange}
        className="flex min-w-0 flex-col gap-px rounded-lg border border-kumo-line bg-kumo-base p-1"
      >
        {options.map(option => (
          <Field.Item key={`${option.value}:${Boolean(option.disabled)}`}>
            <label
              className={`group/choice flex items-center gap-3 rounded-md px-2 py-2 text-sm has-data-checked:bg-kumo-tint ${
                option.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-kumo-tint"
              }`}
            >
              <RadioPrimitive.Root
                value={option.value}
                disabled={option.disabled}
                className={state => `${radioMark(state.checked ? "checked" : "unchecked")} outline-none focus-visible:ring-2 focus-visible:ring-kumo-focus`}
              />
              <span className="flex min-w-0 gap-1.5">
                <span className="min-w-0 truncate font-medium">{option.title}</span>
                {option.description && <>
                  <span aria-hidden="true" className="text-kumo-subtle">·</span>
                  <span className="min-w-0 shrink-[3] truncate text-kumo-subtle">{option.description}</span>
                </>}
              </span>
            </label>
          </Field.Item>
        ))}
      </RadioGroup>
    </div>
  );
};
