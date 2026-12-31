// The approval card of a change: what it does, the files it sends, and the raw request last. The
// action log keeps it after the connection is gone, and shows it to people who join later. So it
// holds what the change sends, and never the code or a value that is live.

import {
  ActionDescriptionBuilder,
  codeSpan,
  MAX_ACTION_DESCRIPTION_BYTES,
  type RenderedDescription,
} from "@gadgets/gatekeeper-kit/action-description";
import type { CardField } from "@gadgets/gatekeeper-http/policy";

export type FileText = { name: string; label: string; text: string };

export type Card = {
  /** Shown before the files. */
  summary: CardField[];
  files?: FileText[];
  /** Shown after them. */
  changes?: CardField[];
};

/** What the builder counts for a field beyond its text, rounded up. */
const FIELD_BYTES = 200;

const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

function add(builder: ActionDescriptionBuilder, fields: CardField[]): ActionDescriptionBuilder {
  for (const field of fields) {
    if ("items" in field) builder.list(field.label, field.items);
    else if ("text" in field) builder.inline(field.label, field.text);
    else builder.json(field.label, field.json);
  }
  return builder;
}

/** Lays out a card. A file that does not fit is cut, and the card says which. */
export function renderCard(
  intro: string,
  { summary, files = [], changes = [] }: Card,
  request: CardField[],
): RenderedDescription {
  const top = add(new ActionDescriptionBuilder(intro), summary).finish();
  const left = MAX_ACTION_DESCRIPTION_BYTES - size(top);
  // Laid out before the files, which come first on the card: a long one would
  // otherwise use up the space, and hide the variables and the request.
  const wanted = Math.min(size(files) + files.length * FIELD_BYTES, left / 2);
  const bottom = add(new ActionDescriptionBuilder(undefined, { maxBytes: left - wanted }), [
    ...changes,
    ...request,
  ]).finish();

  const middle = new ActionDescriptionBuilder(undefined, {
    maxBytes: Math.max(left - size(bottom), wanted),
  });
  // Smallest first, so that one long file does not push out the others.
  const sorted = files.toSorted((a, b) => a.text.length - b.text.length);
  for (const { label, text } of sorted) middle.verbatim(label, text);
  const shown = middle.finish();
  const whole = new Set(shown.fields?.filter((f) => !f.truncated).map((f) => f.label));
  const cut = sorted.filter(({ label }) => !whole.has(label)).map(({ name }) => codeSpan(name));
  const warning = cut.length
    ? `**Not every file is shown in full.** Too long for this card: ${cut.join(", ")}. ` +
      "Approving sends the whole file, including the part you cannot see here."
    : "";

  const parts = [top, shown, bottom];
  return {
    description: [top.description, warning, shown.description, bottom.description]
      .filter(Boolean)
      .join("\n\n"),
    fields: parts.flatMap(({ fields }) => fields ?? []),
    ...(parts.every((part) => part.descriptionIsComplete) && { descriptionIsComplete: true }),
  };
}
