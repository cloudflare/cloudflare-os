/**
 * What the generated session classes share: a method's one request object, sorted into the parts of an
 * HTTP request and given to the gate. It decides nothing. The gate checks the outcome as it would any
 * other caller's, so a wrong sort is refused there and cannot reach further.
 */

import { Refused, type GateCall, type GateCaller } from "./gate";

export type Json = null | boolean | number | string | Json[] | { [name: string]: Json };
/** A file of a form, by the field that holds it. */
export type FormFile = { field: string; name: string; type: string; bytes: Uint8Array };
/**
 * A method's argument, as loosely as every method takes it. RPC would otherwise deliver a function, a
 * `Map` or a stub, which JSON drops without a word. The API's own schema is the gate's to check.
 */
export type CallRequest = { [name: string]: Json | undefined };
export type FormRequest = { [name: string]: Json | FormFile[] | undefined };

/** Where the plugin says each part of a method's request goes. */
export type CallShape = {
  route: string;
  /** It queues a change, so what it returns is the receipt. */
  change?: true;
  path?: readonly string[];
  query?: readonly string[];
  /** `fields`: whatever is left is the body. `whole`: the body is under `body`, as one value. */
  body?: "fields" | "whole";
  /** The API requires a body, so one with no fields is still sent. */
  required?: true;
  form?: true;
  /** The binding's names each field has to equal. One left out is filled in from the first the binding limits. */
  fixed?: Readonly<Record<string, readonly string[]>>;
  /** Which of those the API takes as a number. */
  numbers?: readonly string[];
  /** Response headers the policy passes on. */
  headers?: readonly string[];
};

/**
 * Not `async`: a promise made from the gate's own lets the gate see whether anyone waited for it,
 * where one that awaited it would count as someone who did.
 */
export function call(session: GateCaller, shape: CallShape, request: FormRequest = {}): Promise<unknown> {
  let sorted: GateCall;
  try {
    sorted = sort(session, shape, request);
  } catch (error) {
    return Promise.reject(error);
  }
  return session.request(sorted).then(({ data, headers, response }) => {
    // A session queues a change and answers with its receipt. In a custom action it was sent, and
    // this is what the provider says of it.
    if (shape.change && !response) return data;
    return {
      data,
      ...(shape.headers && { headers: Object.fromEntries(shape.headers.flatMap(name => {
        const value = headers[name.toLowerCase()];
        return value === undefined ? [] : [[name, value]];
      })) }),
    };
  });
}

function sort(session: GateCaller, shape: CallShape, request: FormRequest): GateCall {
  const left = new Map(Object.entries(request).filter(([, value]) => value !== undefined));
  for (const [name, limits] of Object.entries(shape.fixed ?? {})) {
    if (left.has(name)) continue;
    // A lookup that found nothing is not a value left out: filled in, `page_id: child?.id` would change the bound page.
    if (Object.hasOwn(request, name)) throw new Refused(`"${name}" is undefined`, 422);
    const limit = limits.map(held => session.binding[held]).find(value => value !== undefined);
    if (limit !== undefined) left.set(name, shape.numbers?.includes(name) ? Number(limit) : limit);
  }
  const absent = shape.path?.find(name => !left.has(name));
  if (absent !== undefined) throw new Refused(`this needs "${absent}"`, 422);
  const take = (name: string): unknown => {
    const value = left.get(name);
    left.delete(name);
    return value;
  };
  const part = (names: readonly string[] = []): Record<string, never> =>
    Object.fromEntries(names.filter(name => left.has(name)).map(name => [name, take(name) as never]));

  const path = part(shape.path);
  const query = part(shape.query);
  const files = shape.form ? take("files") as FormFile[] | undefined ?? [] : undefined;
  let body: unknown;
  if (shape.body === "whole") body = take("body");
  else if (shape.body === "fields" && (left.size > 0 || shape.required)) {
    body = Object.fromEntries(left);
    left.clear();
  }
  // Dropped, it would look as if it had been heeded.
  if (left.size > 0) throw new Refused(`this takes no "${[...left.keys()].join('", "')}"`, 422);

  return { route: shape.route, path, query, ...(body !== undefined && { body }), ...(files && { files }) };
}
