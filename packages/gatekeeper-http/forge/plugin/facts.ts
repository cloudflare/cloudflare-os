/** What the compiler tells the plugin of one route, in its `x-gate`. */
export type GateFacts = {
  /** The session's name, and the provider's: Forge hands a plugin neither title nor options. */
  session: string;
  provider: string;
  /** `METHOD /path`, as the policy names it. */
  route: string;
  kind: "read" | "change";
  /** Some success has no body, which reads as `undefined`. */
  empty?: true;
  /** Answers with text, not JSON. */
  text?: true;
  /** Response headers the policy passes on. */
  headers?: readonly string[];
  /** Its body is a form, and these of its fields are files. */
  files?: string[];
  /** Those of `files` that a request has to have. */
  needs?: string[];
  /** The form can be left out, though not in part. */
  optional?: true;
  /** Which of the binding's names a part of the request has to equal, by its source, such as `path:owner`. */
  fixed?: Readonly<Record<string, readonly string[]>>;
  /** Can show a waiting change beside what is live. */
  compare?: true;
};
