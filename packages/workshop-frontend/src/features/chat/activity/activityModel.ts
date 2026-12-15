import type { AiChatMessage, AiToolCall, BlueprintOutput } from "@gadgets/workshop-shared/api";
import { extractCodeIntent } from "@gadgets/workshop-shared/chat-activity";

/** Observation action chat message with an observation log payload. */
export type ObservationChatMessage = Extract<AiChatMessage, { type: "action" }> & {
  actionLog: NonNullable<Extract<AiChatMessage, { type: "action" }>["actionLog"]> & {
    type: "observation";
  };
};

/** Chat message recorded when the agent exercises the workspace gadget. */
export type GadgetUseChatMessage = Extract<AiChatMessage, { type: "useGadget" }>;

/** Resolves a `createGadget` tool call to its declared blueprint output format, if any. */
export type ToolOutputResolver = (tc: AiToolCall) => BlueprintOutput | undefined;

/** Minimal shape of a live streaming tool call used for provisional summaries and active phase merging. */
export type ProvisionalToolCallLike = {
  toolCallId: string;
  toolName: AiToolCall["toolName"] | null;
  target?: string | null;
  code: string;
  output: string;
  outputFormat?: BlueprintOutput;
};

/** One chronological item inside a collapsed or live work group. */
export type WorkActivityItem =
  | { kind: "call"; key: string; call: AiToolCall }
  | { kind: "observation"; key: string; message: ObservationChatMessage }
  | { kind: "useGadget"; key: string; message: GadgetUseChatMessage }
  | { kind: "thought"; key: string; sequence: number; reasoning: string };

/** Summarized work group shown as a single collapsible row. */
export type WorkActivitySummary = {
  /** Stable expansion key derived from the first normalized work item. */
  phaseKey: string;
  /** Human-readable outcome summary of the work group (no "Phase:" prefix). */
  title: string;
  /** Count of non-thought work items in this group. */
  workCount: number;
  /** Count of failed tool calls in this group. */
  failedCount: number;
  /** True when the group represents a single ungrouped work item. */
  isSingle: boolean;
};

export const ROLLUP_MIN_WORK_GROUPS = 3;

// Uses a Set rather than an object literal because `then` triggers unicorn/no-thenable and
// prototype names (`toString`, `constructor`) would collide on plain objects.
const IGNORED_ENV_METHODS = new Set<string>([
  "fetch",
  "constructor",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
  "toString",
  "valueOf",
  "then",
  "catch",
  "finally",
  "keys",
  "values",
  "entries",
  "map",
  "filter",
  "forEach",
  "reduce",
  "slice",
  "join",
  "push",
  "pop",
  "length",
  "log",
  "warn",
  "error",
  "info",
]);

const ENV_CALL_RE = /\benv\.[A-Z0-9_]+(?:\.rpc)?\.([a-zA-Z][a-zA-Z0-9_]*)\s*\(/g;

function humanizeIdentifier(identifier: string): string {
  const words = identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : identifier;
}

/**
 * Fallback label for historical or uncommented `executeCode` calls.
 * Extracts up to 2 distinct `env.<BINDING>(.rpc)?.<method>(` targets as plain words and never
 * surfaces raw JavaScript syntax.
 */
export function describeExecuteCodeFallback(code: unknown): string | null {
  if (typeof code !== "string" || code.length === 0) return null;
  const methods: string[] = [];
  const seen = new Set<string>();
  ENV_CALL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ENV_CALL_RE.exec(code)) !== null) {
    const raw = match[1];
    if (IGNORED_ENV_METHODS.has(raw)) continue;
    const humanized = humanizeIdentifier(raw);
    const key = humanized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    methods.push(humanized);
    if (methods.length > 2) return null;
  }
  if (methods.length === 0) return null;
  if (methods.length === 1) return methods[0];
  return `${methods[0]}, ${lowerFirst(methods[1])}`;
}

/** User-facing one-line label for an `executeCode` call (settled or streaming). */
export function describeExecuteCodeClassic(
  code: unknown,
  options?: { streaming?: boolean },
): { label: string; hasIntent: boolean } {
  const intent = extractCodeIntent(code, options);
  if (intent) return { label: intent, hasIntent: true };
  if (!options?.streaming) {
    const fallback = describeExecuteCodeFallback(code);
    if (fallback) return { label: fallback, hasIntent: true };
  }
  return { label: options?.streaming ? "Running code" : "Ran code", hasIntent: false };
}

function lowerFirst(text: string): string {
  return text ? text[0].toLowerCase() + text.slice(1) : text;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function basenameOf(path: unknown): string | null {
  const raw = asNonEmptyString(path);
  if (!raw) return null;
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  const base = slash === -1 ? normalized : normalized.slice(slash + 1);
  return base || raw;
}

function hostOf(url: unknown): string | undefined {
  const raw = asNonEmptyString(url);
  if (!raw) return undefined;
  try {
    return new URL(raw).host;
  } catch {
    return raw;
  }
}

function formatGadgetBindingTarget(
  gadget: unknown,
  name: unknown,
): string | undefined {
  const g = asNonEmptyString(gadget);
  const n = asNonEmptyString(name);
  if (!n) return g;
  return g ? `${g}.${n}` : n;
}

function toolLabelPair(verb: string, target?: string): { verb: string; target?: string; full: string } {
  return { verb, target, full: target ? `${verb} ${target}` : verb };
}

/** Single-item label for any durable `AiToolCall`. */
export function describeToolCallLabel(
  tc: AiToolCall,
  outputOf?: ToolOutputResolver,
): { verb: string; target?: string; full: string } {
  switch (tc.toolName) {
    case "readFile":
      return toolLabelPair("Read", asNonEmptyString(tc.input.filename));
    case "writeFile":
      return toolLabelPair("Wrote", asNonEmptyString(tc.input.filename));
    case "editFile":
      return toolLabelPair("Edited", asNonEmptyString(tc.input.filename));
    case "grep":
      return toolLabelPair("Searched", asNonEmptyString(tc.input.path) ?? asNonEmptyString(tc.input.workpiece));
    case "describeBinding": {
      const name = asNonEmptyString(tc.input.name);
      const gadget = asNonEmptyString(tc.input.gadget);
      if (!name) return toolLabelPair("Inspected binding");
      return toolLabelPair("Inspected", gadget ? `${name} binding of ${gadget}` : `${name} binding`);
    }
    case "setBindingHook": {
      const bindingName = asNonEmptyString(tc.input.bindingName);
      const entrypoint = asNonEmptyString(tc.input.entrypoint);
      return toolLabelPair(
        "Connected",
        bindingName && entrypoint ? `${bindingName} → ${entrypoint}` : bindingName,
      );
    }
    case "setGadgetBinding":
      return toolLabelPair("Wired up", formatGadgetBindingTarget(tc.input.gadget, tc.input.name ?? tc.input.source));
    case "saveCapsuleAsBinding":
      return toolLabelPair("Saved resource", asNonEmptyString(tc.input.bindingName));
    case "createGadget": {
      const output = outputOf?.(tc);
      return toolLabelPair(`Created ${output?.noun ?? "gadget"}`, asNonEmptyString(tc.input.title));
    }
    case "createWorktree":
      return toolLabelPair("Created worktree", asNonEmptyString(tc.input.title));
    case "executeCode": {
      const { label } = describeExecuteCodeClassic(tc.input.code);
      return toolLabelPair(label);
    }
    case "giveUp":
      return toolLabelPair("Stopped");
    case "webFetch":
      return toolLabelPair("Fetched", hostOf(tc.input.url));
    case "observeUserChanges":
      return toolLabelPair("Observed user changes");
    case "listBlueprints":
      return toolLabelPair("Listed blueprints");
    case "listConnectableResources":
      return toolLabelPair("Listed connectable resources", asNonEmptyString(tc.input.vendorId));
    case "requestConnection":
      return toolLabelPair("Requested connection", asNonEmptyString(tc.input.vendorId));
    case "createExternalResource":
      return toolLabelPair("Created", asNonEmptyString(tc.input.title));
    default: {
      const _exhaustive: never = tc;
      void _exhaustive;
      return toolLabelPair("Used tool");
    }
  }
}

/** Label for an observation action row. */
export function describeObservationLabel(observation: ObservationChatMessage): string {
  const log = observation.actionLog;
  return `Read ${log.description.title || log.resourceTitle || "resource"}`;
}

/** Stable expansion key for an individual nested step inside a work group. */
export function stepKeyForCall(toolCallId: string): string {
  return `step:call:${toolCallId}`;
}

export function stepKeyForObservation(chatId: number, sequence: number): string {
  return `step:obs:${chatId}:${sequence}`;
}

export function stepKeyForGadgetUse(chatId: number, sequence: number): string {
  return `step:gadget:${chatId}:${sequence}`;
}

export function stepKeyForThought(chatId: number, sequence: number): string {
  return `step:thought:${chatId}:${sequence}`;
}

/** Stable expansion key for a phase/work group, derived from its first normalized work item. */
export function phaseKeyForWorkItems(items: readonly WorkActivityItem[], fallbackKey: string): string {
  for (const item of items) {
    if (item.kind === "call") return `phase:call:${item.call.toolCallId}`;
    if (item.kind === "observation") {
      return `phase:obs:${item.message.chatId}:${item.message.sequence}`;
    }
    if (item.kind === "useGadget") {
      return `phase:gadget:${item.message.chatId}:${item.message.sequence}`;
    }
  }
  return fallbackKey;
}

/** Stable expansion key for a live provisional tool-call batch (matches committed `phase:call:*`). */
export function phaseKeyForProvisional(calls: readonly ProvisionalToolCallLike[]): string {
  const first = calls[0];
  return first ? `phase:call:${first.toolCallId}` : "phase:live";
}

const GERUND_VERBS: Readonly<Record<string, string>> = {
  add: "Adding",
  analyze: "Analyzing",
  build: "Building",
  calculate: "Calculating",
  check: "Checking",
  clean: "Cleaning",
  collect: "Collecting",
  compare: "Comparing",
  compute: "Computing",
  count: "Counting",
  create: "Creating",
  delete: "Deleting",
  export: "Exporting",
  extract: "Extracting",
  fetch: "Fetching",
  filter: "Filtering",
  find: "Finding",
  fix: "Fixing",
  format: "Formatting",
  generate: "Generating",
  get: "Fetching",
  inspect: "Inspecting",
  list: "Listing",
  load: "Loading",
  merge: "Merging",
  parse: "Parsing",
  post: "Posting",
  pull: "Pulling",
  query: "Querying",
  read: "Reading",
  remove: "Removing",
  render: "Rendering",
  resolve: "Resolving",
  review: "Reviewing",
  run: "Running",
  save: "Saving",
  scan: "Scanning",
  search: "Searching",
  send: "Sending",
  set: "Setting",
  summarize: "Summarizing",
  sync: "Syncing",
  test: "Testing",
  update: "Updating",
  upload: "Uploading",
  validate: "Validating",
  verify: "Verifying",
  write: "Writing",
};

type FileIdentity = { path: string; base: string; workpiece?: string };

function toOngoingIntent(intent: string): string {
  const space = intent.indexOf(" ");
  if (space <= 0) return intent;
  const first = intent.slice(0, space);
  const gerund = GERUND_VERBS[first.toLowerCase()];
  return gerund ? `${gerund}${intent.slice(space)}` : intent;
}

function addUnique(list: string[], seen: Set<string>, value: string | null | undefined) {
  if (!value) return;
  const key = value.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push(value);
}

function addFileIdentity(map: Map<string, FileIdentity>, filename: unknown, workpiece?: unknown) {
  const path = asNonEmptyString(filename);
  if (!path) return;
  const wp = asNonEmptyString(workpiece);
  const key = `${wp ?? ""}\0${path}`;
  if (!map.has(key)) {
    map.set(key, { path, base: basenameOf(path) ?? path, workpiece: wp });
  }
}

function formatNamePair(verb: string, names: readonly string[], pluralNoun: string): string {
  if (names.length === 1) return `${verb} ${names[0]}`;
  if (names.length === 2) return `${verb} ${names[0]} and ${names[1]}`;
  return `${verb} ${names.length} ${pluralNoun}`;
}

function formatFileList(verb: string, files: ReadonlyMap<string, FileIdentity>): string {
  const list = Array.from(files.values());
  if (list.length === 0) return `${verb} files`;
  if (list.length === 1) return `${verb} ${list[0].base}`;
  if (list.length === 2) {
    const [a, b] = list;
    if (a.base !== b.base) return `${verb} ${a.base} and ${b.base}`;
    if (a.path !== b.path) return `${verb} ${a.path} and ${b.path}`;
    return `${verb} 2 files`;
  }
  return `${verb} ${list.length} files`;
}

function joinClauses(clauses: readonly string[]): string {
  const picked = clauses.slice(0, 2);
  if (picked.length === 0) return "";
  if (picked.length === 1) return picked[0];
  return `${picked[0]}, ${lowerFirst(picked[1])}`;
}

/**
 * Produces a concise, outcome-first natural summary for a group of work items.
 * Never prefixes with "Phase:" and counts only successful calls toward completion outcomes.
 */
export function summarizeWorkItems(
  items: readonly WorkActivityItem[],
  outputOf?: ToolOutputResolver,
  fallbackKey = "phase:empty",
): WorkActivitySummary {
  const workItems = items.filter((item) => item.kind !== "thought");
  const phaseKey = phaseKeyForWorkItems(items, fallbackKey);
  const failedCalls = workItems.filter(
    (item): item is Extract<WorkActivityItem, { kind: "call" }> =>
      item.kind === "call" && Boolean(item.call.error),
  );

  if (workItems.length === 0) {
    return { phaseKey, title: "Worked on steps", workCount: 0, failedCount: 0, isSingle: false };
  }

  if (workItems.length === 1) {
    const only = workItems[0];
    let title: string;
    if (only.kind === "call") {
      title = describeToolCallLabel(only.call, outputOf).full;
    } else if (only.kind === "observation") {
      title = describeObservationLabel(only.message);
    } else {
      title = "Used the gadget";
    }
    return {
      phaseKey,
      title,
      workCount: 1,
      failedCount: failedCalls.length,
      isSingle: true,
    };
  }

  // Successful items only for outcome clauses so failed edits never claim "Updated 2 files".
  const editedFiles = new Map<string, FileIdentity>();
  const writtenFiles = new Map<string, FileIdentity>();
  const readFiles = new Map<string, FileIdentity>();
  const inspectedBindings: string[] = [];
  const seenInspected = new Set<string>();
  const codeIntents: string[] = [];
  const seenCodeIntents = new Set<string>();
  let plainCodeRuns = 0;
  const webHosts: string[] = [];
  const seenWebHosts = new Set<string>();
  let grepCount = 0;
  let grepSinglePath: string | undefined;
  const bindingsWired: string[] = [];
  const seenBindingsWired = new Set<string>();
  const requestedConnections: string[] = [];
  const seenRequests = new Set<string>();
  const createdItems: string[] = [];
  const seenCreated = new Set<string>();
  const observations: string[] = [];
  const seenObservations = new Set<string>();
  let gadgetUses = 0;
  let listedCount = 0;
  let stoppedCount = 0;

  for (const item of workItems) {
    if (item.kind === "observation") {
      addUnique(
        observations,
        seenObservations,
        item.message.actionLog.description.title || item.message.actionLog.resourceTitle || "resource",
      );
      continue;
    }
    if (item.kind === "useGadget") {
      gadgetUses++;
      continue;
    }
    const tc = item.call;
    if (tc.error) continue;

    switch (tc.toolName) {
      case "editFile":
        addFileIdentity(editedFiles, tc.input.filename, tc.input.workpiece);
        break;
      case "writeFile":
        addFileIdentity(writtenFiles, tc.input.filename, tc.input.workpiece);
        break;
      case "readFile":
        addFileIdentity(readFiles, tc.input.filename, tc.input.workpiece);
        break;
      case "executeCode": {
        const { label, hasIntent } = describeExecuteCodeClassic(tc.input.code);
        if (hasIntent) {
          // Keep code intent neutral: runtime exceptions and pending actions can return without tc.error.
          addUnique(codeIntents, seenCodeIntents, label);
        } else {
          plainCodeRuns++;
        }
        break;
      }
      case "webFetch":
        addUnique(webHosts, seenWebHosts, hostOf(tc.input.url));
        break;
      case "grep": {
        grepCount++;
        const target = asNonEmptyString(tc.input.path) ?? asNonEmptyString(tc.input.workpiece);
        if (grepCount === 1) grepSinglePath = target;
        else if (grepSinglePath !== target) grepSinglePath = undefined;
        break;
      }
      case "setGadgetBinding":
      case "setBindingHook":
      case "saveCapsuleAsBinding":
        addUnique(
          bindingsWired,
          seenBindingsWired,
          tc.toolName === "setGadgetBinding"
            ? formatGadgetBindingTarget(tc.input.gadget, tc.input.name ?? tc.input.source)
            : asNonEmptyString(tc.input.bindingName),
        );
        break;
      case "requestConnection":
        addUnique(requestedConnections, seenRequests, asNonEmptyString(tc.input.vendorId) ?? "connection");
        break;
      case "describeBinding":
        addUnique(inspectedBindings, seenInspected, asNonEmptyString(tc.input.name) ?? "binding");
        break;
      case "createExternalResource":
      case "createGadget":
      case "createWorktree":
        addUnique(createdItems, seenCreated, asNonEmptyString(tc.input.title));
        break;
      case "listBlueprints":
      case "listConnectableResources":
      case "observeUserChanges":
        listedCount++;
        break;
      case "giveUp":
        stoppedCount++;
        break;
    }
  }

  const clauses: string[] = [];

  const allModifiedFiles = new Map<string, FileIdentity>(editedFiles);
  for (const [key, entry] of writtenFiles) {
    if (!allModifiedFiles.has(key)) allModifiedFiles.set(key, entry);
  }
  if (allModifiedFiles.size > 0) {
    const verb = editedFiles.size === 0 ? "Wrote" : "Updated";
    clauses.push(formatFileList(verb, allModifiedFiles));
  }

  if (createdItems.length > 0) {
    clauses.push(formatNamePair("Created", createdItems, "items"));
  }

  if (codeIntents.length > 0) {
    clauses.push(codeIntents[0]);
    if (clauses.length < 2 && codeIntents.length >= 2) {
      clauses.push(codeIntents[1]);
    }
  }

  if (bindingsWired.length > 0 && clauses.length < 2) {
    clauses.push(
      bindingsWired.length === 1
        ? `Wired up ${bindingsWired[0]}`
        : `Wired up ${bindingsWired.length} bindings`,
    );
  }

  if (requestedConnections.length > 0 && clauses.length < 2) {
    clauses.push(
      requestedConnections.length === 1
        ? `Requested ${requestedConnections[0]} connection`
        : `Requested ${requestedConnections.length} connections`,
    );
  }

  if (webHosts.length > 0 && clauses.length < 2) {
    clauses.push(formatNamePair("Fetched", webHosts, "pages"));
  }

  if (grepCount > 0 && clauses.length < 2) {
    clauses.push(grepSinglePath ? `Searched ${grepSinglePath}` : "Searched codebase");
  }

  if (readFiles.size > 0 && clauses.length < 2) {
    clauses.push(formatFileList("Read", readFiles));
  }

  if (inspectedBindings.length > 0 && clauses.length < 2) {
    clauses.push(
      inspectedBindings.length === 1
        ? `Inspected ${inspectedBindings[0]} binding`
        : `Inspected ${inspectedBindings.length} bindings`,
    );
  }

  if (observations.length > 0 && clauses.length < 2) {
    clauses.push(
      observations.length === 1 ? `Read ${observations[0]}` : `Read ${observations.length} resources`,
    );
  }

  if (plainCodeRuns > 0 && clauses.length < 2) {
    clauses.push(plainCodeRuns === 1 ? "Ran code" : `Ran code ${plainCodeRuns} times`);
  }

  if (gadgetUses > 0 && clauses.length < 2) {
    clauses.push(gadgetUses === 1 ? "Used the gadget" : `Used the gadget ${gadgetUses} times`);
  }

  if (listedCount > 0 && clauses.length < 2) {
    clauses.push("Checked workspace resources");
  }

  if (stoppedCount > 0 && clauses.length === 0) {
    clauses.push("Stopped");
  }

  let title = joinClauses(clauses);

  // If every call failed, describe the attempt honestly instead of claiming success.
  if (!title && failedCalls.length > 0) {
    title = summarizeFailedAttempts(failedCalls.map((item) => item.call));
  }

  return {
    phaseKey,
    title: title || `Completed ${workItems.length} steps`,
    workCount: workItems.length,
    failedCount: failedCalls.length,
    isSingle: false,
  };
}

function summarizeFailedAttempts(failedCalls: readonly AiToolCall[]): string {
  const intents: string[] = [];
  const seenIntents = new Set<string>();
  const editedFiles = new Map<string, FileIdentity>();
  let editFailureCount = 0;

  for (const tc of failedCalls) {
    if (tc.toolName === "executeCode") {
      const { label, hasIntent } = describeExecuteCodeClassic(tc.input.code);
      if (hasIntent) addUnique(intents, seenIntents, label);
    } else if (tc.toolName === "editFile" || tc.toolName === "writeFile") {
      editFailureCount++;
      addFileIdentity(editedFiles, tc.input.filename, tc.input.workpiece);
    }
  }
  if (intents.length > 0) {
    return `Attempted: ${intents[0]}`;
  }
  if (editedFiles.size === 1 && editFailureCount === 1) {
    const only = editedFiles.values().next().value;
    if (only) return `Attempted to edit ${only.base}`;
  }
  if (editFailureCount > 0) {
    return editFailureCount === 1
      ? "Attempted 1 file edit"
      : `Attempted ${editFailureCount} file edits`;
  }
  return failedCalls.length === 1
    ? "Attempted 1 step"
    : `Attempted ${failedCalls.length} steps`;
}

/** Label for a single live provisional tool call while it is streaming/running. */
export function describeProvisionalCallLabel(call: ProvisionalToolCallLike): string {
  if (call.outputFormat) return `Creating ${call.outputFormat.noun}`;
  if (call.toolName === "executeCode") {
    const intent = extractCodeIntent(call.code, { streaming: true });
    if (intent) return toOngoingIntent(intent);
    return "Running code";
  }
  const target = call.target ?? undefined;
  switch (call.toolName) {
    case "readFile":
      return target ? `Reading ${basenameOf(target)}` : "Reading file";
    case "writeFile":
      return target ? `Writing ${basenameOf(target)}` : "Writing file";
    case "editFile":
      return target ? `Editing ${basenameOf(target)}` : "Editing file";
    case "grep":
      return target ? `Searching ${target}` : "Searching files";
    case "describeBinding":
      return "Inspecting binding";
    case "setBindingHook":
      return "Connecting binding";
    case "setGadgetBinding":
      return "Wiring up binding";
    case "saveCapsuleAsBinding":
      return "Saving resource";
    case "createGadget":
      return "Creating gadget";
    case "createWorktree":
      return "Creating worktree";
    case "webFetch":
      return target ? `Fetching ${hostOf(target)}` : "Fetching web page";
    case "observeUserChanges":
      return "Observing user changes";
    case "listBlueprints":
      return "Listing blueprints";
    case "listConnectableResources":
      return "Listing connectable resources";
    case "requestConnection":
      return "Requesting a connection";
    case "createExternalResource":
      return "Creating external resource";
    case "giveUp":
      return "Stopping";
    default:
      return "Working";
  }
}

/** Compact live summary for a batch of streaming provisional tool calls (used in sidebar & active phase). */
export function describeProvisionalBatch(calls: readonly ProvisionalToolCallLike[]): string {
  if (calls.length === 0) return "Working";
  if (calls.length === 1) return describeProvisionalCallLabel(calls[0]);

  if (calls.every((call) => call.toolName === "readFile")) {
    return `Reading ${calls.length} files`;
  }
  if (calls.every((call) => call.toolName === "editFile" || call.toolName === "writeFile")) {
    return `Updating ${calls.length} files`;
  }

  const labels: string[] = [];
  const seenLabels = new Set<string>();
  for (const call of calls) {
    addUnique(labels, seenLabels, describeProvisionalCallLabel(call));
    if (labels.length === 2) break;
  }
  return joinClauses(labels);
}

/** Builds a normalized thought work item for chronological interleaving inside a work group. */
export function makeThoughtActivityItem(
  chatId: number,
  sequence: number,
  reasoning: string,
): Extract<WorkActivityItem, { kind: "thought" }> {
  return {
    kind: "thought",
    key: stepKeyForThought(chatId, sequence),
    sequence,
    reasoning,
  };
}
