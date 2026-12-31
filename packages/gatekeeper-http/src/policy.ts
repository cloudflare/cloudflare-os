/**
 * What a gatekeeper decides about a provider's API, beside what the API's OpenAPI description says
 * about itself: which routes are offered, whose data each one shows, and how each change is
 * approved. Anything conditional is a plain function here, not another option.
 *
 * The compiler loads the policy in Node, so this module imports types only.
 */

import type { Method, PathParams, Schema } from "@gadgets/gatekeeper-kit/http";

/** A request as the gate checked it. Path parameters are decoded; a repeated query name is a list. */
export type Input = {
  path: Readonly<Record<string, string>>;
  query: Readonly<Record<string, string | readonly string[]>>;
  body: unknown;
  files: readonly FileInfo[];
};

/** A file in a form body, by the form field that held it. */
export type FileInfo = { field: string; name: string; type: string; size: number };

/** A file as it was given. */
export type UploadedFile = FileInfo & { bytes: Uint8Array };

/** Every operation of a generated schema, or of several joined with `|`, with its method. */
type Operations<S> = S extends Schema
  ? { [M in keyof S & Method]: S[M] extends readonly (infer O)[] ? O & { method: M } : never }[keyof S & Method]
  : never;
type AnyOperation = { readonly path: `/${string}`; readonly response: unknown; readonly method: Method };
type RouteOf<O> = O extends AnyOperation ? `${Uppercase<O["method"]>} ${O["path"]}` : never;
type At<S, R extends string> = Extract<Operations<S>, { method: Lowercase<R extends `${infer M} ${string}` ? M : never>;
  path: R extends `${string} ${infer P}` ? P : never }>;
type BodyOf<O> = O extends { body: infer B } ? B : O extends { body?: infer B } ? B | undefined : undefined;
type ResponseOf<O> = O extends { response: infer R } ? R : unknown;
type InputOf<O> = Omit<Input, "body" | "path"> & {
  path: O extends AnyOperation
    ? Readonly<Record<keyof PathParams<O["path"]> & string, string>>
    : Input["path"];
  body: BodyOf<O>;
};

/**
 * Where a value is: `path:owner`, `query:team_ids[]`, `body:incident.id`, `binding:account`, or
 * `response:items[].id`, where `[]` is every entry of a list. A trailing `?` lets the value be absent;
 * without it, a response that lacks the value is withheld.
 */
export type RequestSource = `${"path" | "query" | "body" | "binding"}:${string}`;
export type Source = RequestSource | `response:${string}`;

/**
 * One kind of subresource, from its outermost resource to itself: `{ repo: "binding:repo", issue:
 * "response:[].number" }` reports `repo/12/issue/7` for each issue.
 */
export type Subresource<From extends string = Source> = Readonly<Record<string, From>>;

/**
 * Which value of a request or response has to equal the binding's. `read` names a `GET` route to ask
 * first, for a change to an item whose container only the item itself names. Its path takes the request's
 * path parameters, and `with` fills those that another part of the request holds, which has to name one
 * item: a request that names several is refused. The read goes out with its own rule's `fixedQuery`.
 */
// In a `response:` path, `[]` is a page of items, each of which has to hold the value, and `[*]` is a
// list of what one item belongs to, some entry of which has to be it: `response:items[].teams[*].id`.
type BindSource<From extends Source> = From
  | { read: `GET /${string}`; from: `response:${string}`; with?: Readonly<Record<string, Extract<From, RequestSource>>> };
export type Bind<From extends Source = Source> = Readonly<Record<string, BindSource<From> | readonly BindSource<From>[]>>;

/** Each source of a rule's `bind`, with the name it holds. All of a name's sources have to agree. */
export const bindSources = (bind: Bind = {}): (readonly [string, BindSource<Source>])[] =>
  Object.entries(bind).flatMap(([name, given]) => [given].flat().map(one => [name, one as BindSource<Source>] as const));

/** What the binding is to, by name. A name it does not limit is there as `undefined`. */
export type Binding = Readonly<Record<string, string | undefined>>;

/** A route's path. It can hold a space of its own. */
export const templateOf = (route: string): string => route.slice(route.indexOf(" ") + 1);

/** A route's method and the segments of its path. A decoded segment can hold a space of its own. */
export const partsOf = (route: string): string[] => route.replace(" ", "").split("/");

/** Every name a policy takes from the binding. Only the ones in `bind` or `pin` can be `undefined`. */
export const bindingNames = (policy: Pick<AnyPolicy, "bind" | "pin" | "everyRead">): { name: string; required: boolean }[] => {
  const required = new Set((policy.everyRead ?? []).flatMap(rule => Object.values(rule)).map(source => source.slice("binding:".length)));
  // A pin is asked for with these, so a binding that has to give the pin has to give them too.
  for (const name of required) {
    for (const [, param] of policy.pin?.[name]?.read.matchAll(/\{([^{}]+)\}/g) ?? []) required.add(param!);
  }
  return [...new Set([...required, ...(policy.bind ?? []), ...Object.keys(policy.pin ?? {})])]
    .map(name => ({ name, required: required.has(name) }));
}

/**
 * Reads the provider with the connection's credentials, for a hook's own use: a path under the base
 * URL, with its query. Throws unless the provider answers a success with JSON.
 */
export type Read = (path: string) => Promise<unknown>;

/** One labelled value on an approval card. */
export type CardField = { label: string } & ({ text: string } | { items: readonly string[] } | { json: unknown });

/** What an approver reads. The gate adds the exact request, and any files, after it. */
export type Card = {
  title: string;
  /** What approving does, in the gatekeeper's own words. Values belong in `fields`. */
  intro?: string;
  fields?: readonly CardField[];
};

/** A change that is waiting for approval, as an overlay sees it. */
export type PendingWrite<I = Input> = {
  /** Stands for the ID of what the change creates. A request that names it is refused. */
  id: string;
  input: I;
  queuedAt: string;
};

/** What a change replaces, for the approver who opens it. Drawn from live data and never stored. */
export type Comparison = { label: string; before: string; after: string }[];
/**
 * What `compare` found, and whose data that is: an ID for every item it or `state` read that the rule's
 * own `subresources` do not name, or `[]`. The preview also says whether what `state` read has changed. Only who may see all of them is shown the comparison.
 */
export type Compared = {
  comparison: Comparison; subresources: readonly string[];
  /** Plain JSON for a page of the gatekeeper's own, such as a diff. The gate passes it on as it is. */
  details?: unknown;
};

type RouteRule = {
  /** What an agent calls it, such as `issues.list`. By default, from its tag and operation ID. */
  name?: string;
  /** Values the binding fixes that this route holds somewhere other than a path parameter of that name. */
  bind?: Bind;
  /**
   * Why a binding limited by a name may use this route though it holds the name nowhere:
   * `{ project: "Priorities are the whole account's" }`. Without it, such a binding is refused.
   */
  unbound?: Readonly<Record<string, string>>;
  /** Path parameters that can hold `/`, such as a file path. They are sent as `%2F`. */
  slashes?: readonly string[];
  /**
   * Path parameters that can hold `#`, `%` and `?`, such as a branch name. Sent percent-encoded, so
   * only for a provider that decodes a path once: one that decodes again would end the path there.
   * A percent escape within the value, such as `%2F`, is refused all the same.
   */
  symbols?: readonly string[];
  /**
   * The query parameters a caller may set. A change offers none unless they are here, since a flag can
   * skip a safety check. A read offers all of them when this is left out, except that the compiler
   * wants a list from one with a parameter that carries a credential or picks what the answer holds.
   */
  query?: readonly string[];
  /** Query parameters sent with every request, which a caller cannot set. A card shows them. */
  fixedQuery?: Readonly<Record<string, string>>;
};

/** Whose data a refusal is. There is no answer to read it from, so none is offered. */
export type RefusalScope<O> = Subresource<RequestSource> | ((input: InputOf<O>, binding: Binding) => readonly string[]);

/** A route that only reads. Any method can be one: some searches are a `POST`. */
export type ReadRule<S, O> = RouteRule & {
  /** What was read, with path parameters in braces: `Issues of {owner}/{repo}`. */
  title: string;
  /**
   * Passes on what the provider says when it refuses, redacted. Leave it out where a refusal could
   * describe something the binding does not cover. Not allowed with a `response:` source. A change
   * has no such field: its failure stays on the action, for people no one checked can see the item.
   * `true`: a refusal is about the items the request names. `"everyRead"`: it says nothing that the
   * policy's `everyRead` does not cover, though a success can, such as a search whose hits are items.
   * Only for a route whose path is filled by values that `everyRead` names.
   * `{ subresources }` names them itself, from the request and the connection, and is recorded for a
   * 404 too: name what holds the item, not the item. Where it names nothing or throws, the gate's
   * own message stays.
   */
  providerErrors?: true | "everyRead" | { subresources: readonly [RefusalScope<O>, ...RefusalScope<O>[]] };
  /**
   * Whose access rules cover what the response shows, beside the policy's `everyRead`. `"everyRead"`
   * says those cover all of it. A function is for what no path can express, such as an ID reported only for
   * a confidential item; the response is withheld if it throws.
   */
  subresources: "everyRead"
    | readonly (Subresource | ((input: InputOf<O>, response: ResponseOf<O>, binding: Binding) => readonly string[]))[];
  /**
   * Sensitive-looking response fields to show, with the reason: `{ "[].key": "an issue key" }`, or
   * `"*.key"` for that name anywhere in this response. `"[].properties.*"` is for a map whose names
   * people choose, where a name such as "Key results" says nothing about its value.
   */
  waive?: Readonly<Record<string, string>>;
  /** Answers with text, such as a log. */
  text?: true;
  /**
   * Hosts a `text` route may redirect to, such as the storage a log is kept in: a name, or `*.` and a
   * name for any host under it. One redirect is followed, without the credentials.
   */
  redirectTo?: readonly string[];
  /** Response headers to pass on beside the usual ones, such as the `link` that pages a list. */
  headers?: readonly string[];
  /** Refuses a request the schema allows. Runs before anything is sent. */
  check?: (input: InputOf<O>, read: Read, binding: Binding) => Refusal | Promise<Refusal>;
} & { readonly __schema?: S };

/**
 * Why a request is refused, or nothing to let it through. `missing` answers as for an item that is not
 * there, which is the only answer that does not tell a caller it exists outside the binding. Once
 * the check has read what is live, `refuse` is shown only beside `subresources`: what it was read
 * from, or `[]` where the rule's own already cover that. A `response:` source or a function of the
 * rule names nothing yet at this point, so what it would name has to be listed. Without
 * `subresources` a fixed reason is given.
 */
export type Refusal = { refuse: string; subresources?: readonly string[] } | { missing: true } | undefined | void;

/** A request to send in place of the one asked for. A part left out stays as it was asked. */
export type Prepared<I = Input> = { input: Partial<Pick<I & Input, "path" | "query" | "body">>; state: unknown };

/** A route that changes something, queued until someone approves it. */
export type WriteRule<S, O> = RouteRule & {
  bind?: Bind<RequestSource>;
  /** The auto-approval rule this belongs to. A tag never changes its meaning. */
  kind: { tag: string; label: string };
  /** Whether that rule may approve it. A function decides by request, and by what `state` found. See the `write-gatekeeper` skill. */
  autoApprovable: boolean | ((input: InputOf<O>, state: unknown) => boolean);
  /**
   * `"never"` sends once. `"idempotent"` sends once more after a lost answer, for a request that
   * leaves the same result however often it arrives.
   */
  retryPolicy: "never" | "idempotent";
  /**
   * Built once from the request, and kept: it never sees live data, which not every reader may see.
   * `asked` is the request before `prepare`, and `state` what the change was prepared against: keep
   * out of it what not every reader of the approval may see, or do not show it.
   */
  card: (input: InputOf<O>, given: { asked: InputOf<O>; state: unknown }) => Card;
  /**
   * Text fields a caller adds to the body for `check` alone, each with what to put in it:
   * `{ confirm: "The name of the project to delete" }`. The card shows them as checked, and they are
   * not sent.
   */
  unsent?: Readonly<Record<string, string>>;
  /**
   * Whose access rules cover what the request says, and what `state` reads where the policy has no
   * read for it. Reported when a read would show this change, also when `state` leaves it out.
   */
  subresources?: readonly Subresource<RequestSource>[];
  check?: (input: InputOf<O>, read: Read, binding: Binding) => Refusal | Promise<Refusal>;
  /** What the change assumes is live. Read when queued and again before sending, which stops if it differs. */
  state?: (input: InputOf<O>, read: Read, binding: Binding) => Promise<unknown>;
  /**
   * Makes the request to send from the one that was asked for, such as an ID from a name. Runs once,
   * after `check`, and what it returns is checked, shown, approved and sent. It cannot change the
   * route or the files. `state` is what the `state` hook finds for the prepared request.
   */
  prepare?: (input: InputOf<O>, read: Read, binding: Binding) => Promise<Prepared<InputOf<O>> | Refusal>;
  /**
   * Writes the JSON body from the one that was asked for and its files, for an API that takes files
   * inside JSON. Has to give the same every time: it runs to check the change and again to send it.
   */
  encode?: (body: any, files: readonly UploadedFile[]) => string | number | boolean | null | (object & { then?: never });
  /**
   * Stops the agent's turn until this is decided, though an `overlay` shows it. For a change with
   * effects that no read shows while it waits, such as a deployment's logs.
   */
  awaitDecision?: true;
  /**
   * How each read looks while this waits, by route. Only reads whose path parameters agree with the
   * change's are given to it. The response is a copy to change, or replace by returning another.
   */
  overlay?: {
    [R in RouteOf<Operations<S>>]?:
      (response: ResponseOf<At<S, R>>, write: PendingWrite<InputOf<O>>, read: InputOf<At<S, R>>) => unknown;
  };
  /** Compares the change with what is live, for `preview()`, and says whose data it read to do so. */
  compare?: (input: InputOf<O>, read: Read, binding: Binding, files: readonly UploadedFile[]) => Promise<Compared>;
  /** Why a 2xx answer means the provider refused, for one that answers 200 with `ok: false`. */
  refusedBy?: (response: ResponseOf<O>) => string | undefined;
};

export type Policy<S = Schema> = {
  /** The provider's name, as messages give it. */
  provider: string;
  /** Where paths are appended: `https://api.example.com/v2`. A connection can name another. */
  baseUrl: string;
  /** What one binding is limited to. Every route has to hold each one the binding names, or say why not. */
  bind?: readonly string[];
  /**
   * Checks that a name still leads to the resource it was bound to, by a permanent ID the binding
   * holds: `{ repoId: { read: "GET /repos/{owner}/{repo}", from: "response:id" } }`. The path is filled from
   * the binding. Asked before and after each read, and before a change is sent.
   */
  pin?: Readonly<Record<string, { read: `GET /${string}`; from: `response:${string}` }>>;
  /** What every read and refusal reports: the account, tenant or resource the binding is to. */
  everyRead: readonly [Subresource<`binding:${string}`>, ...Subresource<`binding:${string}`>[]];
  /** Response fields hidden wherever they are. */
  redact?: readonly string[];
  reads: { [R in RouteOf<Operations<S>>]?: ReadRule<S, At<S, R>> };
  writes?: { [R in RouteOf<Operations<S>>]?: WriteRule<S, At<S, R>> };
};

/** The policy as the gate reads it, where a route is any string. */
export type AnyPolicy = Omit<Policy, "reads" | "writes"> & {
  reads: Readonly<Record<string, ReadRule<unknown, unknown>>>;
  writes?: Readonly<Record<string, WriteRule<unknown, unknown>>>;
};

/** Types a policy by the schema the compiler generates: `definePolicy<Api>()({ ... })`. */
export function definePolicy<S>(): (policy: Policy<S>) => AnyPolicy {
  return policy => policy as unknown as AnyPolicy;
}

/** Field names that look like a credential. Hidden in every response unless the route waives them. */
export const SENSITIVE_NAME = /secret|token|key|password|passwd|credential/i;

/** Adds an entry to a list, first unless told otherwise. Pages after the first are left alone. */
export function addTo<T>(list: T[], entry: NoInfer<T> | object, options: {
  at?: "start" | "end"; page?: string | readonly string[]; limit?: number;
} = {}): T[] {
  if (options.page !== undefined && options.page !== "1" && options.page !== "0") return list;
  const added = options.at === "end" ? [...list, entry as T] : [entry as T, ...list];
  return options.limit === undefined ? added : added.slice(0, options.limit);
}

/** Drops the entries that match, such as what a waiting delete names. */
export function removeFrom<T>(list: T[], matches: (entry: T) => boolean): T[] {
  return list.filter(entry => !matches(entry));
}
